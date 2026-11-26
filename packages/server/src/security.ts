import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";

function equal(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

export function accessPolicy(host: string, token?: string) {
  if (host !== "127.0.0.1" && !token?.trim()) throw new Error("绑定其他地址需要设置 RSPI_WEB_TOKEN 或 --token");
  const cookie = randomBytes(32).toString("hex");
  return createMiddleware(async (c, next) => {
    const url = new URL(c.req.url);
    if (!token && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return c.json({ error: "无效的本地 Host" }, 403);
    }
    const origin = c.req.header("origin");
    if ((origin && origin !== url.origin) || c.req.header("sec-fetch-site") === "cross-site") {
      return c.json({ error: "禁止跨站访问" }, 403);
    }
    if (token) {
      if (c.req.method === "GET" && !c.req.header("upgrade") && equal(url.searchParams.get("token") ?? undefined, token)) {
        url.searchParams.delete("token");
        setCookie(c, "rspi_session", cookie, { httpOnly: true, sameSite: "Strict", secure: url.protocol === "https:", path: "/" });
        c.header("Referrer-Policy", "no-referrer");
        c.header("Cache-Control", "no-store");
        // 使用完整同源 URL 防止 //host 被浏览器解释为跨站重定向。
        const location = url.pathname.startsWith("//") ? url.href : url.pathname + url.search;
        return c.redirect(location, 303);
      }
      const bearer = c.req.header("authorization")?.match(/^Bearer (.+)$/i)?.[1];
      if (!equal(bearer, token) && !equal(getCookie(c, "rspi_session"), cookie)) {
        c.header("WWW-Authenticate", "Bearer");
        return c.json({ error: "需要有效 token" }, 401);
      }
    }
    // WHATWG URL 会先折叠点段，在 Node 原始请求路径上拒绝字面或转义的父目录。
    const raw = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.url?.split("?", 1)[0];
    if (raw?.startsWith("/api/files/")) {
      try {
        if (decodeURIComponent(raw).split(/[/\\]/).includes("..")) return c.json({ error: "无效的文件路径" }, 400);
      } catch {
        return c.json({ error: "无效的路径编码" }, 400);
      }
    }
    await next();
  });
}
