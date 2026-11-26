import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

const writes = new Map<string, Promise<unknown>>();

/** 同一文件的并发请求串行读改写；rename 确保读者只看到完整 JSON。 */
export async function updateJson<T>(path: string, fallback: T, update: (current: T) => T): Promise<T> {
  const save = async () => {
    const value = update(await readJson(path, fallback));
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
    return value;
  };
  const previous = writes.get(path);
  const pending = previous ? previous.then(save, save) : save();
  writes.set(path, pending);
  try {
    return await pending;
  } finally {
    if (writes.get(path) === pending) writes.delete(path);
  }
}

export async function jsonObject(c: Context): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HTTPException(400, { message: "请求体应为 JSON 对象" });
  }
  return value as Record<string, unknown>;
}
