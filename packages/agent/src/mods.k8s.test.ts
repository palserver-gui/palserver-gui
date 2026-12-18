import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  setModEnabled,
  setLuaModEnabled,
  disabledName,
  renameCommandArgs,
  enabledFromFiles,
  isPodMissingError,
  podMissingError,
  parseLuaListing,
  luaFlagLines,
  luaListingArgs,
} from "./mods.js";
import type { InstanceRecord } from "./store.js";

let tmp = "";
// runtime=wine → serverPlatform 回 windows,不依賴測試機 OS;native 分支用真檔案驗回歸。
const nativeRec = () =>
  ({ id: "t", backend: "native", runtime: "wine", serverDir: tmp }) as unknown as InstanceRecord;
const ctx = () => ({ instanceDir: path.join(tmp, "inst") });
const win64 = () => path.join(tmp, "Pal", "Binaries", "Win64");

function addDll(name: string) {
  fs.mkdirSync(win64(), { recursive: true });
  fs.writeFileSync(path.join(win64(), name), "stub");
}

describe("setModEnabled native (wine) — 既有行為回歸", () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mods-k8s-"));
    addDll("PalDefender.dll");
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("停用＝改名加 .palserver-disabled 尾碼,不刪檔", async () => {
    await setModEnabled(nativeRec(), ctx(), "paldefender", false);
    assert.equal(fs.existsSync(path.join(win64(), "PalDefender.dll")), false);
    assert.equal(fs.existsSync(path.join(win64(), "PalDefender.dll.palserver-disabled")), true);
  });
  it("啟用＝還原原名", async () => {
    await setModEnabled(nativeRec(), ctx(), "paldefender", false);
    await setModEnabled(nativeRec(), ctx(), "paldefender", true);
    assert.equal(fs.existsSync(path.join(win64(), "PalDefender.dll")), true);
    assert.equal(fs.existsSync(path.join(win64(), "PalDefender.dll.palserver-disabled")), false);
  });
  it("冪等:已停用再停用、已啟用再啟用皆 no-op 不擲錯", async () => {
    await setModEnabled(nativeRec(), ctx(), "paldefender", false);
    await setModEnabled(nativeRec(), ctx(), "paldefender", false);
    assert.equal(fs.existsSync(path.join(win64(), "PalDefender.dll.palserver-disabled")), true);
    await setModEnabled(nativeRec(), ctx(), "paldefender", true);
    await setModEnabled(nativeRec(), ctx(), "paldefender", true);
    assert.equal(fs.existsSync(path.join(win64(), "PalDefender.dll")), true);
  });
});

describe("setModEnabled async 契約（k8s/docker 不假成功的前提）", () => {
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  it("回傳 Promise（k8s 分支內部 exec 為非同步,呼叫點必須 await）", () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mods-k8s-"));
    addDll("PalDefender.dll");
    const p = setModEnabled(nativeRec(), ctx(), "paldefender", false);
    assert.ok(p instanceof Promise, "setModEnabled 必須是 async 函式");
    return p;
  });
  it("routes.ts 呼叫點帶 await（缺 await＝路由先回成功、容器內操作幕後執行＝假成功）", () => {
    const routes = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "routes.ts"),
      "utf8",
    );
    assert.match(routes, /await\s+setModEnabled/);
    assert.match(routes, /await\s+setLuaModEnabled/);
  });
});

describe("renameCommandArgs — k8s/docker 共用的 mv argv", () => {
  it("停用：mv 原名 → 改名態（Pod 內絕對路徑）", () => {
    assert.deepEqual(renameCommandArgs("Pal/Binaries/Win64/PalDefender.dll", false), [
      "mv",
      "/palworld/Pal/Binaries/Win64/PalDefender.dll",
      "/palworld/Pal/Binaries/Win64/PalDefender.dll.palserver-disabled",
    ]);
  });
  it("啟用：反向還原", () => {
    assert.deepEqual(renameCommandArgs("Pal/Binaries/Win64/PalDefender.dll", true), [
      "mv",
      "/palworld/Pal/Binaries/Win64/PalDefender.dll.palserver-disabled",
      "/palworld/Pal/Binaries/Win64/PalDefender.dll",
    ]);
  });
  it("disabledName 只加尾碼一次", () => {
    assert.equal(disabledName("PalDefender.dll"), "PalDefender.dll.palserver-disabled");
  });
});

describe("enabledFromFiles — status 的 enabled 兩態計算", () => {
  it("active 存在 → true（無論 disabled 殘留與否,與 native componentState 同構）", () => {
    assert.equal(enabledFromFiles(true, false), true);
    assert.equal(enabledFromFiles(true, true), true);
  });
  it("僅 disabled → false；兩者皆無 → 未安裝(null)", () => {
    assert.equal(enabledFromFiles(false, true), false);
    assert.equal(enabledFromFiles(false, false), null);
  });
});

describe("Pod 缺席錯誤 — 409 人話轉譯", () => {
  it("isPodMissingError 認得 podOf 的「找不到運行中的 game-server Pod」", () => {
    assert.equal(isPodMissingError(new Error("找不到運行中的 game-server Pod")), true);
    assert.equal(isPodMissingError(new Error("exec failed: status=1")), false);
    assert.equal(isPodMissingError("not an error"), false);
  });
  it("isPodMissingError 認得 docker 停止容器態(docker-modem 409 訊息)", () => {
    const stopped = Object.assign(
      new Error("(HTTP code 409) container stopped/paused - Container abc123 is not running"),
      { statusCode: 409 },
    );
    assert.equal(isPodMissingError(stopped), true);
    // 無 statusCode 的普通 exec 失敗不得誤判為缺席
    assert.equal(isPodMissingError(new Error("容器內命令失敗(exit 1):mv: can't rename")), false);
  });
  it("podMissingError 帶 409 與「請先啟動伺服器」語意（k8s/docker 措辭）", () => {
    const k = podMissingError("k8s") as Error & { statusCode?: number };
    const d = podMissingError("docker") as Error & { statusCode?: number };
    assert.equal(k.statusCode, 409);
    assert.match(k.message, /啟動/);
    assert.equal(d.statusCode, 409);
    assert.match(d.message, /啟動/);
  });
});

describe("Lua 模組啟停 — mods.txt 改寫與容器內清單解析", () => {
  it("luaFlagLines:既有旗標行原地改、其餘行不動;沒有旗標行就插在最前面", () => {
    assert.equal(luaFlagLines("Other : 1\nBetaMod : 0\n", "BetaMod", true), "Other : 1\nBetaMod : 1\n");
    assert.equal(luaFlagLines(null, "BetaMod", false), "BetaMod : 0");
  });
  it("parseLuaListing:enabled.txt 或 mods.txt 任一說啟用即啟用,資料夾名含空格也完整保留", () => {
    const stdout = [
      "AlphaMod 1",
      "BetaMod 0",
      "GammaMod 0",
      "Delta Mod 0",
      "---",
      "AlphaMod : 0",
      "BetaMod : 1",
      "GammaMod : 0",
    ].join("\n");
    assert.deepEqual(parseLuaListing(stdout), [
      { name: "AlphaMod", enabled: true },
      { name: "BetaMod", enabled: true },
      { name: "GammaMod", enabled: false },
      { name: "Delta Mod", enabled: false },
    ]);
    assert.deepEqual(parseLuaListing(""), []);
    assert.deepEqual(parseLuaListing("---\n"), []);
  });
});

// 腳本用本機 sh 實跑驗輸出(容器內是 busybox/dash/bash,語法取交集);沒有 sh 的機器略過。
const hasSh = spawnSync("sh", ["-c", "exit 0"]).status === 0;

describe("luaListingArgs — 實跑 sh", { skip: hasSh ? false : "沒有 sh" }, () => {
  it("列出模組資料夾與 enabled.txt、略過 shared、附上 mods.txt;目錄不存在時輸出空", () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mods-lua-"));
    try {
      const mods = path.join(tmp, "Mods");
      for (const name of ["AlphaMod", "shared"]) fs.mkdirSync(path.join(mods, name), { recursive: true });
      fs.writeFileSync(path.join(mods, "AlphaMod", "enabled.txt"), "");
      fs.writeFileSync(path.join(mods, "mods.txt"), "AlphaMod : 0\n");
      // 腳本寫成檔案再跑:Windows 的 MSYS 會改寫含萬用字元的命令列參數,不能直接經 -c 傳。
      const [, , script] = luaListingArgs(mods);
      const scriptFile = path.join(tmp, "list.sh");
      fs.writeFileSync(scriptFile, script);
      const posix = (p: string) => p.replace(/\\/g, "/");
      const run = (dir: string) =>
        spawnSync("sh", [posix(scriptFile), posix(dir)], { encoding: "utf8" }).stdout;
      assert.deepEqual(parseLuaListing(run(mods)), [{ name: "AlphaMod", enabled: true }]);
      assert.deepEqual(parseLuaListing(run(path.join(tmp, "missing"))), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("setLuaModEnabled native (wine) — 既有行為", () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mods-lua-"));
    fs.mkdirSync(path.join(win64(), "ue4ss", "Mods", "MyMod"), { recursive: true });
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("停用:mods.txt 旗標改 0 並移除 enabled.txt;啟用:旗標改 1;未知模組回 404", async () => {
    const mods = path.join(win64(), "ue4ss", "Mods");
    const modsTxt = path.join(mods, "mods.txt");
    fs.writeFileSync(path.join(mods, "MyMod", "enabled.txt"), "");
    fs.writeFileSync(modsTxt, "Other : 1\nMyMod : 1\n");
    await setLuaModEnabled(nativeRec(), ctx(), "MyMod", false);
    assert.equal(fs.readFileSync(modsTxt, "utf8"), "Other : 1\nMyMod : 0\n");
    assert.equal(fs.existsSync(path.join(mods, "MyMod", "enabled.txt")), false);
    await setLuaModEnabled(nativeRec(), ctx(), "MyMod", true);
    assert.equal(fs.readFileSync(modsTxt, "utf8"), "Other : 1\nMyMod : 1\n");
    await assert.rejects(setLuaModEnabled(nativeRec(), ctx(), "Nope", true), /unknown lua mod/);
  });
});
