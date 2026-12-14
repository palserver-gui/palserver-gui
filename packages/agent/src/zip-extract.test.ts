import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
// 只在測試裡直接用 extract-zip:拿來比對 safeExtractZip 對正常壓縮檔的結果完全一致。
import extractZip from "extract-zip";
import { assertSafeZipEntry, safeExtractZip, UnsafeZipEntryError } from "./zip-extract.js";

/* ── 最小 zip 產生器(只做 stored、不壓縮),好在測試裡造出 symlink / ../ 項目 ── */

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface FakeEntry {
  name: string;
  /** 一般檔案內容;symlink 時是連結目標。目錄(name 以 / 結尾)可省略。 */
  data?: string | Buffer;
  /** Unix st_mode(含檔案類型位元)。預設:目錄 0o040755、檔案 0o100644。 */
  mode?: number;
}

function makeZip(entries: FakeEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? "", "utf8");
    const mode = e.mode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 檔名
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((mode << 16) >>> 0, 38); // external attributes = st_mode << 16
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** 目錄樹快照:[相對路徑, 類型, 權限, 內容雜湊],用來比對兩次解壓結果。 */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = path.join(rel, name);
      const st = fs.lstatSync(path.join(dir, r));
      const perm = (st.mode & 0o777).toString(8);
      if (st.isDirectory()) {
        out.push(`${r}/ dir ${perm}`);
        walk(r);
      } else if (st.isSymbolicLink()) {
        out.push(`${r} symlink -> ${fs.readlinkSync(path.join(dir, r))}`);
      } else {
        const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, r))).digest("hex");
        out.push(`${r} file ${perm} ${hash}`);
      }
    }
  };
  walk("");
  return out;
}

let tmp = "";
let work = ""; // 只應該出現 target/,任何別的東西都代表寫出界了
let target = "";
const writeZip = (name: string, entries: FakeEntry[]) => {
  const p = path.join(tmp, "zips", name);
  fs.writeFileSync(p, makeZip(entries));
  return p;
};

beforeEach(() => {
  // realpath:macOS 的 os.tmpdir() 在 /var → /private/var 的 symlink 底下。
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zip-extract-test-")));
  fs.mkdirSync(path.join(tmp, "zips"));
  work = path.join(tmp, "work");
  target = path.join(work, "target");
  fs.mkdirSync(target, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const assertNothingOutside = () => {
  assert.deepEqual(fs.readdirSync(work), ["target"]);
  assert.deepEqual(fs.readdirSync(tmp).sort(), ["work", "zips"]);
};

describe("safeExtractZip", () => {
  it("normal archive with nested dirs extracts exactly like extract-zip", async () => {
    const entries: FakeEntry[] = [
      { name: "UE4SS-settings.ini", data: "[General]\nGraphicsAPI = dx11\n" },
      { name: "ue4ss/" },
      { name: "ue4ss/UE4SS.dll", data: crypto.randomBytes(4096) },
      { name: "ue4ss/Mods/mods.txt", data: "PalSchema : 1\n" }, // 沒有明確的目錄項目
      { name: "ue4ss/Mods/PalSchema/Scripts/main.lua", data: "print('hi')\n" },
      { name: "bin/tool", data: "#!/bin/sh\n", mode: 0o100755 },
      { name: "./dot-prefixed.txt", data: "x" },
      { name: "empty/" },
    ];
    const zip = writeZip("normal.zip", entries);
    const viaSafe = path.join(target, "safe");
    const viaRaw = path.join(target, "raw");
    const seen: string[] = [];
    await safeExtractZip(zip, viaSafe, { onEntry: (e) => seen.push(e.fileName) });
    await extractZip(zip, { dir: viaRaw });

    assert.deepEqual(snapshot(viaSafe), snapshot(viaRaw));
    assert.deepEqual(seen, entries.map((e) => e.name));
    assert.equal(fs.readFileSync(path.join(viaSafe, "ue4ss/Mods/PalSchema/Scripts/main.lua"), "utf8"), "print('hi')\n");
    assert.equal(fs.statSync(path.join(viaSafe, "bin/tool")).mode & 0o777, 0o755);
    assertNothingOutside();
  });

  it("rejects a symlink entry followed by a same-named file (GHSA-7pqw-9j4j-h8q3)", async () => {
    const zip = writeZip("evil-overwrite.zip", [
      { name: "readme.txt", data: "ok" },
      { name: "link", data: "../escaped.txt", mode: 0o120777 },
      { name: "link", data: "pwned" },
    ]);
    await assert.rejects(safeExtractZip(zip, target), (err: unknown) => {
      assert.ok(err instanceof UnsafeZipEntryError);
      assert.equal(err.archive, "evil-overwrite.zip");
      assert.equal(err.entryName, "link");
      assert.match(err.message, /evil-overwrite\.zip/);
      assert.match(err.message, /「link」/);
      assert.match(err.message, /symlink/);
      return true;
    });
    assert.throws(() => fs.lstatSync(path.join(target, "link")), { code: "ENOENT" });
    assertNothingOutside();
    // 解壓不是原子的:被拒絕項目之前的檔案已寫入(和其他中途失敗一樣)。
    assert.deepEqual(fs.readdirSync(target), ["readme.txt"]);
  });

  it("rejects a nested symlink to an absolute path (GHSA-jmr9-qjv8-65gv)", async () => {
    const zip = writeZip("evil-abs-link.zip", [{ name: "sub/passwd", data: path.join(work, "secret"), mode: 0o120777 }]);
    await assert.rejects(safeExtractZip(zip, target, { label: "PalDefender.zip" }), (err: unknown) => {
      assert.ok(err instanceof UnsafeZipEntryError);
      assert.equal(err.entryName, "sub/passwd");
      assert.match(err.message, /PalDefender\.zip/);
      return true;
    });
    assert.throws(() => fs.lstatSync(path.join(target, "sub", "passwd")), { code: "ENOENT" });
    assertNothingOutside();
  });

  for (const name of ["../x", "a/../../x", "../work/target/../../x"]) {
    it(`rejects path traversal entry ${JSON.stringify(name)}`, async () => {
      const zip = writeZip("evil-traversal.zip", [{ name, data: "pwned" }]);
      await assert.rejects(safeExtractZip(zip, target), (err: unknown) => {
        assert.ok(err instanceof UnsafeZipEntryError, String(err));
        assert.equal(err.entryName, name);
        assert.match(err.message, /evil-traversal\.zip/);
        return true;
      });
      assertNothingOutside();
      assert.deepEqual(fs.readdirSync(target), []);
    });
  }

  it("rejects absolute entry names", async () => {
    const abs = path.join(work, "abs.txt");
    const zip = writeZip("evil-absolute.zip", [{ name: abs, data: "pwned" }]);
    await assert.rejects(safeExtractZip(zip, target), UnsafeZipEntryError);
    assert.equal(fs.existsSync(abs), false);
    assertNothingOutside();
  });

  it("passes through unrelated errors (e.g. corrupt archive) unchanged", async () => {
    const zip = path.join(tmp, "zips", "corrupt.zip");
    fs.writeFileSync(zip, "not a zip");
    await assert.rejects(safeExtractZip(zip, target), (err: unknown) => {
      assert.ok(err instanceof Error && !(err instanceof UnsafeZipEntryError));
      return true;
    });
  });
});

describe("assertSafeZipEntry (the onEntry check itself)", () => {
  const file = (fileName: string) => ({ fileName, externalFileAttributes: (0o100644 << 16) >>> 0 });
  const dir = path.resolve("/srv/target");

  // yauzl 會先擋掉大部分這些檔名;這裡確認就算它沒擋,我們的檢查也會擋。
  for (const name of ["..", "../", "../x", "a/../../x", "/etc/passwd", "\\x", "C:/Windows/x", "C:x", "\\\\srv\\share\\x", "a\\..\\..\\x", "x\0y"]) {
    it(`blocks ${JSON.stringify(name)}`, () => {
      assert.throws(() => assertSafeZipEntry("t.zip", dir, file(name)), UnsafeZipEntryError);
    });
  }

  for (const name of ["a/b/c.txt", "dir/", "./x", "a/../b", "UE4SS-settings.ini"]) {
    it(`allows ${JSON.stringify(name)}`, () => {
      assert.doesNotThrow(() => assertSafeZipEntry("t.zip", dir, file(name)));
    });
  }

  it("detects symlinks from the Unix mode bits regardless of name", () => {
    const link = { fileName: "ok.txt", externalFileAttributes: (0o120777 << 16) >>> 0 };
    assert.throws(() => assertSafeZipEntry("t.zip", dir, link), /symlink/);
  });

  it("does not treat Windows-made entries (DOS attributes only) as symlinks", () => {
    // 0x20 = FILE_ATTRIBUTE_ARCHIVE、0x10 = 目錄;高 16 位是 0。
    assert.doesNotThrow(() => assertSafeZipEntry("t.zip", dir, { fileName: "PalDefender.dll", externalFileAttributes: 0x20 }));
    assert.doesNotThrow(() => assertSafeZipEntry("t.zip", dir, { fileName: "PalDefender/", externalFileAttributes: 0x10 }));
  });
});
