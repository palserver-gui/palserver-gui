import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import type { VersionStatus } from "@palserver/shared";
import { DATA_DIR } from "./env.js";
import type { DriverContext } from "./driver.js";
import type { InstanceRecord } from "./store.js";
import { serverRoot } from "./native.js";
import { rest } from "./restapi.js";
import { rconExec } from "./rcon.js";
import * as dockerOps from "./docker.js";
import { execInPod, POD_ROOT } from "./k8s-files.js";

/**
 * Version reporting.
 *
 * "Installed" comes from the manifest ids DepotDownloader leaves behind in
 * `.DepotDownloader/<depotId>_<manifestId>.manifest` — readable whether or not
 * the server is running, and present for every backend because the container
 * images fetch the game with DepotDownloader too. "Latest" comes from the
 * public branch on Steam (via api.steamcmd.net, which needs no key). Comparing
 * manifest ids per depot is exact: a mismatch means the depot's content
 * changed. The runtime image is not consulted: it carries Wine and launch
 * scripts, not the game, so its digest says nothing about the game version.
 *
 * The friendly game version ("v0.7.2") only exists in the server's own REST
 * /info, so it is cached per instance whenever the server is reachable.
 */

const APP_ID = "2394010";
const STEAM_INFO_URL = `https://api.steamcmd.net/v1/info/${APP_ID}`;
const STEAM_TIMEOUT_MS = 8_000; // https://api.steamcmd.net/v1/info/2394010
const LATEST_TTL_MS = 30 * 60_000;
const LATEST_CACHE = path.join(DATA_DIR, `steam-app-${APP_ID}.json`);

/** Depots that ship the Steamworks redistributable, not game content. */
const SDK_DEPOTS = new Set(["1004", "1005", "1006", "228989"]);

interface LatestInfo {
  buildId: string;
  updatedAt: string | null;
  /** depotId → manifest id on the public branch */
  manifests: Record<string, string>;
  fetchedAt: string;
}

let latestMemo: LatestInfo | null = null;

function readLatestCache(): LatestInfo | null {
  try {
    return JSON.parse(fs.readFileSync(LATEST_CACHE, "utf8"));
  } catch {
    return null;
  }
}

/** Node's dual-stack connect gives up on an IPv6 route long before TCP would,
 * and a pod network without an IPv6 route fails the whole request that way.
 * Those failures are worth one retry over IPv4; an HTTP or JSON error is not. */
const ADDRESS_FAMILY_FAILURE_CODES = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
]);

export function isAddressFamilyFailure(err: unknown): boolean {
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > 4 || typeof value !== "object" || value === null) return false;
    const error = value as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
    if (typeof error.code === "string" && ADDRESS_FAMILY_FAILURE_CODES.has(error.code)) return true;
    if (error.name === "TimeoutError" || error.name === "AbortError") return true;
    return (
      walk(error.cause, depth + 1) ||
      (Array.isArray(error.errors) && error.errors.some((entry) => walk(entry, depth + 1)))
    );
  };
  return walk(err, 0);
}

function getJsonOverIpv4(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { family: 4, signal: AbortSignal.timeout(STEAM_TIMEOUT_MS) },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
  });
}

async function fetchSteamInfo(): Promise<unknown> {
  try {
    const res = await fetch(STEAM_INFO_URL, { signal: AbortSignal.timeout(STEAM_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (!isAddressFamilyFailure(err)) throw err;
    return getJsonOverIpv4(STEAM_INFO_URL);
  }
}

/** Latest public-branch info, memoized for 30 min and cached on disk so an
 * offline agent still shows the last known state instead of nothing. */
export async function fetchLatest(force = false): Promise<LatestInfo | null> {
  const cached = latestMemo ?? readLatestCache();
  if (!force && cached && Date.now() - Date.parse(cached.fetchedAt) < LATEST_TTL_MS) {
    latestMemo = cached;
    return cached;
  }
  try {
    const body = (await fetchSteamInfo()) as {
      data: Record<
        string,
        {
          depots: Record<string, unknown> & {
            branches?: { public?: { buildid?: string; timeupdated?: string } };
          };
        }
      >;
    };
    const app = body.data[APP_ID];
    const branch = app.depots.branches?.public;
    const manifests: Record<string, string> = {};
    for (const [depotId, depot] of Object.entries(app.depots)) {
      if (!/^\d+$/.test(depotId) || typeof depot !== "object" || depot === null) continue;
      const pub = (depot as { manifests?: { public?: { gid?: string } | string } }).manifests?.public;
      const gid = typeof pub === "string" ? pub : pub?.gid;
      if (gid) manifests[depotId] = gid;
    }
    const info: LatestInfo = {
      buildId: branch?.buildid ?? "",
      updatedAt: branch?.timeupdated
        ? new Date(Number(branch.timeupdated) * 1000).toISOString()
        : null,
      manifests,
      fetchedAt: new Date().toISOString(),
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LATEST_CACHE, JSON.stringify(info, null, 2));
    latestMemo = info;
    return info;
  } catch {
    return cached; // stale is better than blank
  }
}

/**
 * depotId → manifest id, as installed on disk.
 *
 * DepotDownloader never deletes a depot's old `<depotId>_<manifestId>.manifest`
 * file when it patches to a new one — it just adds another one alongside it,
 * so a depot that's been updated a few times ends up with several manifest
 * files. `fs.readdirSync` order is not guaranteed to be chronological (in
 * practice it comes back roughly alphabetical), so naively taking "whichever
 * one we saw last per depotId" can and does land on a stale manifest — e.g.
 * an old id starting with "9" sorts after a current one starting with "4",
 * even though the "4" one is what's actually installed. That made
 * `updateAvailable` report true forever, even right after a successful
 * update. Picking the file with the newest mtime instead reflects what
 * DepotDownloader most recently wrote, which is what's actually installed.
 */
export function installedManifests(root: string): Record<string, string> {
  const dir = path.join(root, ".DepotDownloader");
  const result: Record<string, string> = {};
  const mtimes: Record<string, number> = {};
  try {
    for (const name of fs.readdirSync(dir)) {
      const match = /^(\d+)_(\d+)\.manifest$/.exec(name);
      if (!match) continue;
      const [, depotId, manifestId] = match;
      let mtimeMs: number;
      try {
        mtimeMs = fs.statSync(path.join(dir, name)).mtimeMs;
      } catch {
        continue;
      }
      if (!(depotId in result) || mtimeMs > mtimes[depotId]) {
        result[depotId] = manifestId;
        mtimes[depotId] = mtimeMs;
      }
    }
  } catch {
    /* not an agent-managed install (e.g. adopted from Steam) */
  }
  return result;
}

const versionCacheFile = (ctx: DriverContext) => path.join(ctx.instanceDir, "version.json");

/** `ls -t` prints the newest mtime first, so the first file seen for a depot is
 * the one DepotDownloader most recently wrote — the rule installedManifests
 * applies on a native host. */
export function parseContainerManifestListing(listing: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of listing.split("\n")) {
    const match = /^(\d+)_(\d+)\.manifest$/.exec(line.trim());
    if (match && !(match[1] in result)) result[match[1]] = match[2];
  }
  return result;
}

export type ManifestReader = (rec: InstanceRecord) => Promise<Record<string, string> | null>;

/** depotId → manifest id inside the docker/k8s container; null when the
 * container is not running or exec is unavailable. */
const readContainerManifests: ManifestReader = async (rec) => {
  const command = ["ls", "-1t", `${POD_ROOT}/.DepotDownloader`];
  try {
    const listing = rec.backend === "docker"
      ? await dockerOps.execInContainer(rec, command)
      : await execInPod(rec, command);
    return parseContainerManifestListing(listing);
  } catch {
    return null;
  }
};

function readVersionCache(ctx: DriverContext): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(versionCacheFile(ctx), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readGameVersion(ctx: DriverContext): string | null {
  const value = readVersionCache(ctx).gameVersion;
  return typeof value === "string" ? value : null;
}

function writeGameVersion(ctx: DriverContext, gameVersion: string): void {
  fs.mkdirSync(ctx.instanceDir, { recursive: true });
  fs.writeFileSync(versionCacheFile(ctx), JSON.stringify({ ...readVersionCache(ctx), gameVersion }, null, 2));
}

function readInstalledManifestCache(ctx: DriverContext): Record<string, string> | null {
  const value = readVersionCache(ctx).installedManifests;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const result: Record<string, string> = {};
  for (const [depotId, manifestId] of Object.entries(value)) {
    if (typeof manifestId === "string") result[depotId] = manifestId;
  }
  return result;
}

function writeInstalledManifestCache(ctx: DriverContext, manifests: Record<string, string>): void {
  fs.mkdirSync(ctx.instanceDir, { recursive: true });
  fs.writeFileSync(
    versionCacheFile(ctx),
    JSON.stringify({ ...readVersionCache(ctx), installedManifests: manifests }, null, 2),
  );
}

/** Re-read what the container has installed and cache it. The supervisor calls
 * this once the runtime is up: DepotDownloader patched the game before the
 * runtime reported ready, so the no-network update summary must not keep the
 * pre-update manifests. Nothing to do natively, where the manifests are on
 * the agent's own disk and read directly. */
export async function refreshInstalledManifests(
  rec: InstanceRecord,
  ctx: DriverContext,
  read: ManifestReader = readContainerManifests,
): Promise<void> {
  if (rec.backend === "native") return;
  const manifests = await read(rec);
  if (manifests) writeInstalledManifestCache(ctx, manifests);
}

/** Compare content depots only; SDK depots move on their own schedule. */
function compare(
  installed: Record<string, string>,
  latest: Record<string, string>,
): { updateAvailable: boolean | null; installedBuild: string | null } {
  const contentDepots = Object.keys(installed).filter((d) => !SDK_DEPOTS.has(d));
  if (contentDepots.length === 0) return { updateAvailable: null, installedBuild: null };

  const comparable = contentDepots.filter((d) => latest[d]);
  const installedBuild = installed[contentDepots[0]] ?? null;
  if (comparable.length === 0) return { updateAvailable: null, installedBuild };

  return {
    updateAvailable: comparable.some((d) => installed[d] !== latest[d]),
    installedBuild,
  };
}

/**
 * The game's own version string ("v0.7.2"). The REST API reports it directly;
 * RCON's `Info` embeds it in "Welcome to Pal Server[v0.7.2]", which covers
 * servers that expose RCON but not REST.
 */
async function liveGameVersion(rec: InstanceRecord): Promise<string | null> {
  const info = await rest.info(rec).catch(() => null);
  if (info?.version) return info.version;

  const output = await rconExec(rec, "Info").catch(() => null);
  return output?.match(/\[(v[\d.]+)\]/)?.[1] ?? null;
}

/** Cheap, no network: used when listing instances. Every backend answers from
 * the same source — the installed manifests (the last container read, for
 * docker/k8s) against the latest public-branch manifests. */
export function cachedVersionSummary(
  rec: InstanceRecord,
  ctx: DriverContext,
): { gameVersion: string | null; updateAvailable: boolean | null } {
  const latest = latestMemo ?? readLatestCache();
  const installed = rec.backend === "native"
    ? installedManifests(serverRoot(rec, ctx))
    : readInstalledManifestCache(ctx);
  return {
    gameVersion: readGameVersion(ctx),
    updateAvailable: installed && latest ? compare(installed, latest.manifests).updateAvailable : null,
  };
}

export async function getVersionStatus(
  rec: InstanceRecord,
  ctx: DriverContext,
  autoUpdate: boolean,
  read: ManifestReader = readContainerManifests,
): Promise<VersionStatus> {
  // Refresh the friendly version whenever the server is up; otherwise reuse
  // whatever we last saw.
  let gameVersion = readGameVersion(ctx);
  const live = await liveGameVersion(rec);
  if (live) {
    gameVersion = live;
    writeGameVersion(ctx, gameVersion);
  }

  const latest = await fetchLatest();
  let installed: Record<string, string> | null;
  if (rec.backend === "native") {
    installed = installedManifests(serverRoot(rec, ctx));
  } else {
    // A stopped container cannot be read; what it has on disk did not change
    // since the last read, so the cache stands in.
    const fresh = await read(rec);
    installed = fresh ?? readInstalledManifestCache(ctx);
    if (fresh) writeInstalledManifestCache(ctx, fresh);
  }
  const { updateAvailable, installedBuild } = latest && installed
    ? compare(installed, latest.manifests)
    : { updateAvailable: null, installedBuild: installed?.["2394011"] ?? null };

  return {
    supported: true,
    reason: rec.backend === "native"
      ? installedBuild === null
        ? "找不到安裝資訊(收編的伺服器可能由 Steam 管理),無法比對版本"
        : undefined
      : live ? undefined : "伺服器未運行中，無法取得版本",
    gameVersion,
    installedBuild,
    latestBuild: latest?.manifests["2394011"] ?? latest?.buildId ?? null,
    latestUpdatedAt: latest?.updatedAt ?? null,
    updateAvailable,
    checkedAt: latest?.fetchedAt ?? null,
    autoUpdate,
  };
}
