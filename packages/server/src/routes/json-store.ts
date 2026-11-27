import { randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, renameSync, type Stats } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function parseJson<T>(text: string | undefined, fallback: T): { value: T; bom: string } {
  if (text === undefined) return { value: fallback, bom: "" };
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { value: JSON.parse(text.slice(bom.length)), bom };
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  return parseJson(await readText(path), fallback).value;
}

function sameFile(current: Stats, original: Stats) {
  return current.dev === original.dev && current.ino === original.ino;
}

function changed() {
  return new HTTPException(409, { message: "配置文件已改变，请重试" });
}

function fileChanged(error: unknown): never {
  if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
    throw changed();
  }
  throw error;
}

async function readExisting(path: string) {
  const parentPath = dirname(path);
  const parent = await lstat(parentPath).catch(fileChanged);
  const sameParent = () => {
    try {
      const current = lstatSync(parentPath);
      return current.isDirectory() && sameFile(current, parent) && realpathSync(parentPath) === parentPath;
    } catch {
      return false;
    }
  };

  if (!sameParent()) throw changed();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(fileChanged);
  try {
    const original = await handle.stat();
    const check = () => {
      try {
        if (!sameParent()) throw changed();
        const current = lstatSync(path);
        if (!current.isFile() || !sameFile(current, original) || current.size !== original.size ||
            current.mtimeMs !== original.mtimeMs || current.ctimeMs !== original.ctimeMs) {
          throw changed();
        }
      } catch (error) {
        fileChanged(error);
      }
    };
    check();
    return { text: await handle.readFile("utf8"), check, sameParent };
  } finally {
    await handle.close();
  }
}

const writes = new Map<string, Promise<unknown>>();

interface ExistingJsonGuard {
  validate(): Promise<void>;
  beforeReplace?(): void;
}

/** 同一文件的并发请求串行读改写；rename 确保读者只看到完整 JSON。 */
export async function updateJson<T>(
  path: string,
  fallback: T,
  update: (current: T) => T,
  guard?: ExistingJsonGuard,
): Promise<T> {
  const save = async () => {
    await guard?.validate();
    const existing = guard ? await readExisting(path) : undefined;
    const { value: current, bom } = parseJson(existing ? existing.text : await readText(path), fallback);
    const value = update(current);
    if (existing) existing.check();
    else await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(tmp, bom + JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await guard?.validate();
      if (existing) {
        // Recheck trust and file identity in the same turn as the replacement.
        guard?.beforeReplace?.();
        existing.check();
        renameSync(tmp, path);
      } else {
        await rename(tmp, path);
      }
    } finally {
      if (!existing || existing.sameParent()) await rm(tmp, { force: true });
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
