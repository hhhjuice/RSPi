import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";

const digest = (value: string) => createHash("sha256").update(value).digest();
const safeEqual = (left: string | undefined, right: string) => Boolean(left) && timingSafeEqual(digest(left!), digest(right));
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function accessPolicy(host: string, token?: string) {
  if (host !== "127.0.0.1" && !token?.trim()) throw new Error("绑定其他地址需要设置 RSPI_WEB_TOKEN 或 --token");
  const cookie = randomBytes(32).toString("hex");
  return createMiddleware(async (c, next) => {
    const url = new URL(c.req.url);
    if (!token && !LOCAL_HOSTS.has(url.hostname)) return c.json({ error: "无效的本地 Host" }, 403);
    const origin = c.req.header("origin");
    if ((origin && origin !== url.origin) || c.req.header("sec-fetch-site") === "cross-site") {
      return c.json({ error: "禁止跨站访问" }, 403);
    }
    if (token) {
      if (c.req.method === "GET" && !c.req.header("upgrade") && safeEqual(url.searchParams.get("token") ?? undefined, token)) {
        url.searchParams.delete("token");
        setCookie(c, "rspi_session", cookie, { httpOnly: true, sameSite: "Strict", secure: url.protocol === "https:", path: "/" });
        c.header("Referrer-Policy", "no-referrer");
        c.header("Cache-Control", "no-store");
        return c.redirect(url.pathname.startsWith("//") ? url.href : url.pathname + url.search, 303);
      }
      const bearer = c.req.header("authorization")?.match(/^Bearer (.+)$/i)?.[1];
      if (!safeEqual(bearer, token) && !safeEqual(getCookie(c, "rspi_session"), cookie)) {
        c.header("WWW-Authenticate", "Bearer");
        return c.json({ error: "需要有效 token" }, 401);
      }
    }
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
