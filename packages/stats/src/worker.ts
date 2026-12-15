/**
 * Cloudflare Workers 入口(2026-12 從 mac-a 的 Node + SQLite 搬回 Workers + D1)。
 * 路由與處理邏輯都在 index.ts,這裡只做 server.ts 在 Node 版負責的兩件事:
 * 1. 擋掉超過 1 MiB 的 body(地圖快照 128 KiB 是最大的合法 body)。
 * 2. 補上 X-Client-IP:index.ts 只信這個標頭(節流用,會先雜湊),在 Workers 上就是 CF-Connecting-IP,
 *    客戶端自己帶的同名標頭會被覆蓋掉。
 * env.DB 是真正的 D1 綁定;db.ts 是 node:sqlite 上的 D1 相容層,只給 Node 版用。
 */
import app, { type Env } from "./index.ts";

const MAX_BODY_BYTES = 1024 * 1024;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
      return new Response('{"error":"body too large"}', { status: 413, headers: { "Content-Type": "application/json" } });
    }
    const headers = new Headers(req.headers);
    headers.set("X-Client-IP", req.headers.get("CF-Connecting-IP") ?? "unknown");
    return app.fetch(new Request(req, { headers }), env);
  },
};
