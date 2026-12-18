import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorldSettingsSchema } from "@palserver/shared";
import type { DriverContext } from "./driver.js";
import type { InstanceRecord } from "./store.js";

// Steam's answer is cached under DATA_DIR. Point that at a fresh directory
// before the module loads so an earlier run's cache never stands in for the
// mocked fetch below.
process.env.PALSERVER_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "palserver-version-data-"));
const {
  cachedVersionSummary,
  getVersionStatus,
  installedManifests,
  isAddressFamilyFailure,
  parseContainerManifestListing,
  refreshInstalledManifests,
} = await import("./version.js");

const rec: InstanceRecord = {
  id: "wine-test",
  name: "wine-test",
  backend: "k8s",
  flavor: "vanilla",
  runtime: "wine",
  gamePort: 8211,
  queryPort: 27015,
  k8sNamespace: "palserver-test",
  k8sStatefulSet: "palworld-game-server",
  k8sServiceName: "palworld-game-server",
  settings: WorldSettingsSchema.parse({
    RESTAPIEnabled: false,
    RCONEnabled: false,
  }),
  createdAt: "2026-07-29T00:00:00.000Z",
};

const STEAM_BUILD = "123";
const STEAM_MANIFEST = "456";
/** toISOString() form: the agent normalizes Steam's epoch seconds to this. */
const STEAM_UPDATED_AT = "2025-06-15T15:06:40.000Z";

function tempContext(): DriverContext {
  return { instanceDir: fs.mkdtempSync(path.join(os.tmpdir(), "palserver-version-")) };
}

function tempDir(t: test.TestContext): DriverContext {
  const ctx = tempContext();
  t.after(() => fs.rmSync(ctx.instanceDir, { recursive: true, force: true }));
  return ctx;
}

function mockSteam(t: test.TestContext): void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    data: {
      "2394010": {
        depots: {
          branches: { public: { buildid: STEAM_BUILD, timeupdated: String(Date.parse(STEAM_UPDATED_AT) / 1000) } },
          "2394011": { manifests: { public: { gid: STEAM_MANIFEST } } },
        },
      },
    },
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
}

test("container manifest listing keeps the newest file per depot", () => {
  // `ls -t` order, newest first; depot 2394011 has been patched twice.
  const listing = [
    "2394011_456.manifest",
    "1004_5612541580377302256.manifest",
    "2394011_111.manifest",
    "2394011_111.manifest.sha",
    "",
  ].join("\n");
  assert.deepEqual(parseContainerManifestListing(listing), {
    "2394011": "456",
    "1004": "5612541580377302256",
  });
  assert.deepEqual(parseContainerManifestListing(""), {});
});

test("non-native version status compares the container's manifests with Steam", async (t) => {
  mockSteam(t);
  const ctx = tempDir(t);

  const current = await getVersionStatus(rec, ctx, false, async () => ({ "2394011": STEAM_MANIFEST }));
  assert.equal(current.updateAvailable, false);
  assert.equal(current.installedBuild, STEAM_MANIFEST);
  assert.equal(current.latestBuild, STEAM_MANIFEST);
  assert.equal(current.latestUpdatedAt, STEAM_UPDATED_AT);
  const cache = JSON.parse(
    fs.readFileSync(path.join(process.env.PALSERVER_DATA_DIR!, "steam-app-2394010.json"), "utf8"),
  );
  assert.equal(current.checkedAt, cache.fetchedAt);
  assert.equal(current.autoUpdate, false);

  const outdated = await getVersionStatus(rec, ctx, true, async () => ({ "2394011": "111" }));
  assert.equal(outdated.updateAvailable, true);
  assert.equal(outdated.autoUpdate, true);
});

test("a stopped container falls back to the last manifests read", async (t) => {
  mockSteam(t);
  const ctx = tempDir(t);
  await refreshInstalledManifests(rec, ctx, async () => ({ "2394011": "111" }));

  // The container cannot be read while it is down; its manifests did not change.
  const stopped = await getVersionStatus(rec, ctx, false, async () => null);
  assert.equal(stopped.updateAvailable, true);
  assert.equal(stopped.installedBuild, "111");
  assert.deepEqual(cachedVersionSummary(rec, ctx), { gameVersion: null, updateAvailable: true });

  await refreshInstalledManifests(rec, ctx, async () => ({ "2394011": STEAM_MANIFEST }));
  assert.equal(cachedVersionSummary(rec, ctx).updateAvailable, false);
});

test("non-native version status is unknown without any manifests", async (t) => {
  mockSteam(t);
  const ctx = tempDir(t);
  const status = await getVersionStatus(rec, ctx, false, async () => null);
  assert.equal(status.updateAvailable, null);
  assert.equal(status.installedBuild, null);
  assert.equal(cachedVersionSummary(rec, ctx).updateAvailable, null);
});

test("refreshInstalledManifests leaves a native instance alone", async (t) => {
  const ctx = tempDir(t);
  await refreshInstalledManifests({ ...rec, backend: "native" } as InstanceRecord, ctx, async () => {
    throw new Error("native manifests are read from the agent's own disk");
  });
  assert.equal(cachedVersionSummary(rec, ctx).updateAvailable, null);
});

test("address-family failures are retried over IPv4, other errors are not", () => {
  const timeout = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
  assert.equal(isAddressFamilyFailure(Object.assign(new TypeError("fetch failed"), { cause: timeout })), true);
  assert.equal(
    isAddressFamilyFailure(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    true,
  );
  assert.equal(isAddressFamilyFailure(new Error("HTTP 503")), false);
  assert.equal(isAddressFamilyFailure(new SyntaxError("Unexpected token")), false);
});

function makeDepotDownloaderDir(files: Array<{ name: string; mtimeMs: number }>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "palserver-version-test-"));
  const dir = path.join(root, ".DepotDownloader");
  fs.mkdirSync(dir);
  for (const { name, mtimeMs } of files) {
    fs.writeFileSync(path.join(dir, name), "");
    const time = mtimeMs / 1000;
    fs.utimesSync(path.join(dir, name), time, time);
  }
  return root;
}

test("installedManifests: picks the newest manifest by mtime, not readdir order", () => {
  // Same depot (2394011), three manifests left behind by successive updates.
  // Filenames are deliberately out of chronological order alphabetically:
  // the oldest id starts with "9", which sorts after ids starting with "4"/"5",
  // so a naive "last one wins while iterating readdirSync()" pick lands on
  // the stale manifest even though it was written first.
  const root = makeDepotDownloaderDir([
    { name: "2394011_959286178212427927.manifest", mtimeMs: Date.parse("2026-07-18T15:00:00Z") },
    { name: "2394011_5495152179854198969.manifest", mtimeMs: Date.parse("2026-07-30T01:27:00Z") },
    { name: "2394011_4660214116639624645.manifest", mtimeMs: Date.parse("2026-07-30T13:38:00Z") },
  ]);

  assert.deepEqual(installedManifests(root), { "2394011": "4660214116639624645" });
});

test("installedManifests: ignores non-manifest files and ok with an empty dir", () => {
  const root = makeDepotDownloaderDir([
    { name: "2394011_111.manifest", mtimeMs: Date.parse("2026-07-18T15:00:00Z") },
    { name: "2394011_111.manifest.sha", mtimeMs: Date.parse("2026-07-18T15:00:00Z") },
    { name: "depot.config", mtimeMs: Date.parse("2026-07-18T15:00:00Z") },
  ]);

  assert.deepEqual(installedManifests(root), { "2394011": "111" });
});

test("installedManifests: missing .DepotDownloader dir (adopted install) returns {}", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "palserver-version-test-"));
  assert.deepEqual(installedManifests(root), {});
});

test("installedManifests: tracks the newest manifest independently per depot", () => {
  const root = makeDepotDownloaderDir([
    { name: "1004_5612541580377302256.manifest", mtimeMs: Date.parse("2026-07-18T15:00:00Z") },
    { name: "2394011_959286178212427927.manifest", mtimeMs: Date.parse("2026-07-18T15:00:00Z") },
    { name: "2394011_4660214116639624645.manifest", mtimeMs: Date.parse("2026-07-30T13:38:00Z") },
  ]);

  assert.deepEqual(installedManifests(root), {
    "1004": "5612541580377302256",
    "2394011": "4660214116639624645",
  });
});
