import { constants, existsSync, realpathSync } from "node:fs";
import { open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { StatementSync } from "node:sqlite";
import { getProjectPaths, ledgerPath, withLedger, withTx } from "@rspi/core";
import type { SessionEntry } from "@rspi/protocol";

interface MessageRow { id: string; text: string; }
interface Cursor { identity: string; bytes: number; mtime: number; offset: number; session: string; anchor: string; }
const CJK_TWO = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2}$/u;
const bigrams = (s: string) => (s.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu) ?? []).flatMap((r) => Array.from({ length: r.length - 1 }, (_, i) => "_" + r.slice(i, i + 2))).join(" ");

function messageRow(v: unknown, legacyId?: string): MessageRow | undefined {
  if (!v || typeof v !== "object") return;
  const e = v as Partial<SessionEntry>;
  if (e.type !== "message" || !e.message || (e.message.role !== "user" && e.message.role !== "assistant") || !("content" in e.message)) return;
  const c = e.message.content, text = typeof c === "string" ? c : Array.isArray(c) ? c.flatMap((x) => (x?.type === "text" && typeof x.text === "string" ? [x.text] : [])).join(" ") : "";
  const id = typeof e.id === "string" ? e.id : legacyId;
  return id && text ? { id, text: text.slice(0, 40000) } : undefined;
}

const ftsInfo = (s: (sql: string) => StatementSync) => {
  const sql = String(s("SELECT sql FROM sqlite_schema WHERE name='sessions_fts'").get()?.sql ?? "").toLowerCase();
  return { isFts: sql.includes("using fts5"), isTri: sql.includes("trigram"), hasBi: sql.includes("cjk_bi") };
};

function saveRows(s: (sql: string) => StatementSync, session: string, rows: Iterable<MessageRow>) {
  const { hasBi } = ftsInfo(s), prev = s("SELECT fts_row FROM memory_entries WHERE session=? AND entry=?"), rem = s("INSERT INTO memory_entries VALUES(?,?,?)");
  const ins = s(hasBi ? "INSERT INTO sessions_fts(session_id,entry_id,content,cjk_bi) VALUES(?,?,?,?)" : "INSERT INTO sessions_fts(session_id,entry_id,content) VALUES(?,?,?)");
  for (const r of rows) if (!prev.get(session, r.id)) rem.run(session, r.id, (hasBi ? ins.run(session, r.id, r.text, bigrams(r.text)) : ins.run(session, r.id, r.text)).lastInsertRowid);
}

export function indexEntries(cwd: string, session: string, entries: SessionEntry[]) {
  const rows = entries.map((e) => messageRow(e)).filter((r): r is MessageRow => !!r);
  if (rows.length) withTx(ledgerPath(cwd), (_, s) => saveRows(s, session, rows));
}

async function anchorAt(file: FileHandle, offset: number) {
  const sz = Math.min(offset, 128); if (!sz) return "";
  const b = Buffer.alloc(sz), { bytesRead } = await file.read(b, 0, sz, offset - sz);
  return b.subarray(0, bytesRead).toString("hex");
}

async function* jsonLines(file: FileHandle, from: number, end: number) {
  const maxLine = 8 << 20; let pieces: Buffer[] = [], len = 0, cur = from, plainBytes = 0;
  const finish = (offset: number, term: boolean) => {
    let value: unknown; if (len && len <= maxLine) try { value = JSON.parse(Buffer.concat(pieces, len).toString("utf8")); } catch { /* tail */ }
    pieces = []; len = 0; plainBytes = 0; return { offset, value, complete: term || value !== undefined };
  };
  while (cur < end) {
    const block = Buffer.allocUnsafe(Math.min(65536, end - cur)), { bytesRead } = await file.read(block, 0, block.length, cur);
    if (!bytesRead) break;
    const bytes = block.subarray(0, bytesRead);
    for (let i = 0; i < bytesRead; ) {
      const nl = bytes.indexOf(10, i), next = nl < 0 ? bytesRead : nl, frag = bytes.subarray(i, next);
      const plain = frag.length >= 4096 && /^[A-Za-z0-9+/=]+$/.test(frag.toString("latin1"));
      if (!plain || plainBytes < 65536) { len += frag.length; if (len <= maxLine) pieces.push(frag); else pieces = []; }
      plainBytes = plain ? plainBytes + frag.length : 0; i = next + 1;
      if (nl >= 0) yield finish(cur + i, true);
    }
    cur += bytesRead;
  }
  if (len) yield finish(cur, false);
}

async function indexFile(cwd: string, dir: string, name: string, signal?: AbortSignal) {
  const path = join(dir, name), file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat(), chk = await stat(path);
    if (!info.isFile() || (await realpath(path)) !== path || info.dev !== chk.dev || info.ino !== chk.ino) return;
    const identity = `${info.dev}:${info.ino}`, dbPath = ledgerPath(cwd);
    const old = withLedger(dbPath, false, (_, s) => s("SELECT * FROM memory_history_files WHERE path=?").get(name) as unknown as Cursor | undefined);
    if (old?.identity === identity && old.bytes === info.size && old.mtime === info.mtimeMs) return;
    const resume = !!old && old.identity === identity && info.size > old.bytes && old.anchor === (await anchorAt(file, old.offset));
    let offset = resume ? old.offset : 0, session = resume ? old.session : "";
    const staged = new Map<string, MessageRow>();
    for await (const line of jsonLines(file, offset, info.size)) {
      signal?.throwIfAborted(); if (!line.complete) break;
      offset = line.offset;
      if (!session) { const h = line.value as { type?: unknown; id?: unknown } | undefined; if (h?.type !== "session" || typeof h.id !== "string" || !h.id) return; session = h.id; continue; }
      const r = messageRow(line.value, "legacy-offset:" + offset); if (r && !staged.has(r.id)) staged.set(r.id, r);
    }
    if (!session) return;
    const anchor = await anchorAt(file, offset);
    withTx(dbPath, (_, s) => {
      const lat = s("SELECT identity,mtime,bytes FROM memory_history_files WHERE path=?").get(name);
      if (lat?.identity !== old?.identity || lat?.mtime !== old?.mtime || lat?.bytes !== old?.bytes) return;
      if (old && !resume) { s("DELETE FROM sessions_fts WHERE rowid IN (SELECT fts_row FROM memory_entries WHERE session=?)").run(old.session); s("DELETE FROM memory_entries WHERE session=?").run(old.session); }
      saveRows(s, session, staged.values());
      s("INSERT INTO memory_history_files VALUES(?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET identity=excluded.identity,bytes=excluded.bytes,mtime=excluded.mtime,offset=excluded.offset,session=excluded.session,anchor=excluded.anchor").run(name, identity, info.size, info.mtimeMs, offset, session, anchor);
    });
  } finally { await file.close(); }
}

export async function backfillHistory(cwd: string, signal?: AbortSignal) {
  const dir = getProjectPaths(realpathSync(cwd)).sessionsDir; let files;
  try { if ((await realpath(dir)) !== dir) return; files = (await readdir(dir, { withFileTypes: true })).filter((f) => f.isFile() && f.name.endsWith(".jsonl")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  for (const f of files) {
    signal?.throwIfAborted();
    try { await indexFile(cwd, dir, f.name, signal); } catch (e) { if (!["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; }
  }
}

export function searchHistory(cwd: string, needle: string, limit: number) {
  const path = ledgerPath(cwd); if (!existsSync(path) || limit <= 0) return [];
  return withLedger(path, true, (_, s) => {
    const { isFts, isTri, hasBi } = ftsInfo(s), tokens = needle.includes('"') ? [needle] : needle.split(/[\s\u2014]+/u).filter(Boolean);
    const SNIP = "SELECT rowid,session_id,entry_id,substr(content,max(1,instr(lower(content),?)-120),500) AS text FROM sessions_fts";
    const FTS = "SELECT rowid,session_id,entry_id,snippet(sessions_fts,2,'','','…',24) AS text FROM sessions_fts WHERE sessions_fts MATCH ? ORDER BY rank,rowid DESC LIMIT ?";
    let hits: Record<string, unknown>[] = [];
    if (isFts && isTri) {
      if (tokens.length && tokens.every((t) => [...t].length >= 3)) hits = s(FTS).all(tokens.map((t) => `content:"${t.replaceAll('"', '""')}"`).join(" AND "), limit) as Record<string, unknown>[];
      else if (hasBi && tokens.length === 1 && CJK_TWO.test(tokens[0])) hits = s("SELECT rowid,session_id,entry_id,substr(content,max(1,instr(content,?)-120),500) AS text FROM sessions_fts WHERE sessions_fts MATCH ? ORDER BY rowid DESC LIMIT ?").all(tokens[0], `cjk_bi:"_${tokens[0]}"`, limit) as Record<string, unknown>[];
      else hits = s(`${SNIP} WHERE content LIKE ? ESCAPE '\\' ORDER BY rowid DESC LIMIT ?`).all(needle, `%${needle.replace(/[\\%_]/g, "\\$&")}%`, limit) as Record<string, unknown>[];
    } else {
      if (isFts) hits = s(FTS).all(`"${needle.replaceAll('"', '""')}"`, limit) as Record<string, unknown>[];
      if (hits.length < limit && (!hits.length || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(needle))) {
        const seen = new Set(hits.map((r) => r.rowid));
        for (const r of s(`${SNIP} WHERE instr(lower(content),?)>0 ORDER BY rowid DESC LIMIT ?`).all(needle, needle, limit) as Record<string, unknown>[]) if (!seen.has(r.rowid) && hits.length < limit) hits.push(r);
      }
    }
    return hits.map((r) => ({ sessionId: String(r.session_id), entryId: String(r.entry_id).startsWith("legacy-offset:") ? undefined : String(r.entry_id), text: String(r.text).slice(0, 500) }));
  });
}
