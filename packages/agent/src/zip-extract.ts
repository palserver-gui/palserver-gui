import path from "node:path";
import extractZip from "extract-zip";

/**
 * 所有 zip 解壓都走這裡,不要在別處直接 import extract-zip。
 *
 * extract-zip 2.0.1(已是最新版,上游沒有修補版)會照壓縮檔內容建立符號連結,
 * 不檢查連結指向哪裡:惡意壓縮檔可以先放一個指向目標資料夾外的 symlink,再放一個
 * 同名的一般檔案,就能寫到目標資料夾以外(GHSA-jmr9-qjv8-65gv、GHSA-7pqw-9j4j-h8q3)。
 * 我們解壓的是執行期下載的 UE4SS / PalDefender / PalSchema / DepotDownloader 釋出檔,
 * 也可能是使用者指定的鏡像;docker/k8s 時還是在 agent 主機上解壓。
 *
 * 這裡在每個項目寫入前檢查:符號連結一律拒絕;路徑是絕對路徑或會跳出目標資料夾也拒絕
 * (後者 yauzl 本身就會先擋,這裡再擋一層,並把錯誤訊息補上是哪個壓縮檔)。
 * 被拒絕時整個解壓中止,錯誤照原本流程往上丟。注意解壓不是原子的:被拒絕項目之前
 * 的檔案已經寫入,這和其他解壓中途失敗(磁碟滿等)一樣。
 */

/** 會傳給 onEntry 的 zip 項目(yauzl Entry 的子集)。 */
export interface ZipEntryInfo {
  fileName: string;
  externalFileAttributes: number;
}

export class UnsafeZipEntryError extends Error {
  constructor(
    readonly archive: string,
    readonly entryName: string,
    readonly reason: string,
  ) {
    super(`拒絕解壓 ${archive}:項目「${entryName}」${reason}。為避免寫到目標資料夾以外,已中止解壓。`);
    this.name = "UnsafeZipEntryError";
  }
}

// Unix st_mode 的檔案類型位元。zip 的 external file attributes 高 16 位是建檔端的 st_mode,
// extract-zip 也是用同樣方式判斷 symlink。
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

export function isSymlinkEntry(entry: Pick<ZipEntryInfo, "externalFileAttributes">): boolean {
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
  return (mode & S_IFMT) === S_IFLNK;
}

/** 檢查單一項目;不安全就丟 UnsafeZipEntryError。dir 是解壓目標資料夾。 */
export function assertSafeZipEntry(archive: string, dir: string, entry: ZipEntryInfo): void {
  const name = entry.fileName;
  if (isSymlinkEntry(entry)) {
    throw new UnsafeZipEntryError(archive, name, "是符號連結(symlink)");
  }
  if (name.includes("\0")) {
    throw new UnsafeZipEntryError(archive, name, "檔名含有 NUL 字元");
  }
  // 兩種平台的絕對路徑都擋(/x、\x、C:\x、C:x),不論 agent 跑在哪個 OS。
  if (path.posix.isAbsolute(name) || path.win32.isAbsolute(name) || /^[a-zA-Z]:/.test(name)) {
    throw new UnsafeZipEntryError(archive, name, "是絕對路徑");
  }
  // 反斜線在 Windows 上也是分隔符,一律當分隔符看,才不會在 Windows 上被 ..\ 繞過。
  const root = path.resolve(dir);
  const target = path.resolve(root, ...name.split(/[\\/]+/));
  const rel = path.relative(root, target);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new UnsafeZipEntryError(archive, name, "的路徑跳出目標資料夾");
  }
}

// yauzl(extract-zip 底層)自己會在發出項目前擋掉這幾種檔名,訊息格式為「<原因>: <檔名>」。
const YAUZL_NAME_ERRORS: Record<string, string> = {
  "absolute path": "是絕對路徑",
  "invalid relative path": "的路徑跳出目標資料夾",
  "invalid characters in fileName": "檔名含有反斜線",
};

export interface SafeExtractOptions {
  /** 錯誤訊息裡顯示的壓縮檔名稱;預設為 zipPath 的檔名。 */
  label?: string;
  /** 項目通過檢查之後、寫入之前呼叫(例如 mods.ts 用來記錄頂層檔名)。 */
  onEntry?: (entry: ZipEntryInfo) => void;
}

/** 安全版 extract-zip:把 zipPath 解壓到 dir(須為絕對路徑)。 */
export async function safeExtractZip(zipPath: string, dir: string, opts: SafeExtractOptions = {}): Promise<void> {
  const archive = opts.label ?? path.basename(zipPath);
  try {
    await extractZip(zipPath, {
      dir,
      onEntry: (entry) => {
        assertSafeZipEntry(archive, dir, entry);
        opts.onEntry?.(entry);
      },
    });
  } catch (e) {
    if (e instanceof UnsafeZipEntryError || !(e instanceof Error)) throw e;
    const m = /^(absolute path|invalid relative path|invalid characters in fileName): ([\s\S]*)$/.exec(e.message);
    if (m) throw new UnsafeZipEntryError(archive, m[2], YAUZL_NAME_ERRORS[m[1]]);
    throw e;
  }
}
