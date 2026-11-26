import { constants, existsSync, realpathSync } from "node:fs";
import { open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getProjectPaths, ledgerPath, openDatabase } from "@rspi/core";
import type { SessionEntry } from "@rspi/protocol";

interface MessageRow {
  id: string;
  text: string;
}
interface Cursor {
  identity: string;
  bytes: number;
  mtime: number;
  offset: number;
  session: string;
  anchor: string;
}

function messageRow(value: unknown, legacyId?: string): MessageRow | undefined {
  if (typeof value !== "object" || value === null) return;
  const entry = value as Partial<SessionEntry>;
  if (
    entry.type !== "message" ||
    !entry.message ||
    !["user", "assistant"].includes(entry.message.role) ||
    !("content" in entry.message)
  )
    return;
  const content = entry.message.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.flatMap((c) => (c?.type === "text" && typeof c.text === "string" ? [c.text] : [])).join(" ")
        : "";
  const id = typeof entry.id === "string" ? entry.id : legacyId;
  if (id && text) return { id, text: text.slice(0, 40000) };
}

function writer(cwd: string) {
  const db = openDatabase(ledgerPath(cwd));
  try {
    db.exec("BEGIN IMMEDIATE");
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_entries'").get()) {
      // Existing FTS rows have no unique constraint. Preserve their row IDs and
      // keep a B-tree lookup for appending individual entries in constant time.
      db.exec(`CREATE TABLE memory_entries(session TEXT NOT NULL, entry TEXT NOT NULL, fts_row INTEGER NOT NULL,
        PRIMARY KEY(session,entry)) WITHOUT ROWID;
        INSERT OR IGNORE INTO memory_entries SELECT session_id,entry_id,rowid FROM sessions_fts;
        CREATE TABLE memory_history_files(path TEXT PRIMARY KEY, identity TEXT NOT NULL, bytes INTEGER NOT NULL,
          mtime REAL NOT NULL, offset INTEGER NOT NULL, session TEXT NOT NULL, anchor TEXT NOT NULL);`);
    }
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function saveRows(db: DatabaseSync, session: string, rows: Iterable<MessageRow>) {
  const previous = db.prepare("SELECT fts_row FROM memory_entries WHERE session=? AND entry=?");
  const insert = db.prepare("INSERT INTO sessions_fts(session_id,entry_id,content) VALUES(?,?,?)");
  const remember = db.prepare("INSERT INTO memory_entries VALUES(?,?,?)");
  for (const row of rows) {
    if (previous.get(session, row.id)) continue;
    const { lastInsertRowid } = insert.run(session, row.id, row.text);
    remember.run(session, row.id, lastInsertRowid);
  }
}

export function indexEntries(cwd: string, session: string, entries: SessionEntry[]) {
  const rows = entries.map((entry) => messageRow(entry)).filter((row): row is MessageRow => !!row);
  if (!rows.length) return;
  const db = writer(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    saveRows(db, session, rows);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

async function anchorAt(file: FileHandle, offset: number) {
  const size = Math.min(offset, 128);
  if (!size) return "";
  const bytes = Buffer.alloc(size);
  const read = await file.read(bytes, 0, size, offset - size);
  return bytes.subarray(0, read.bytesRead).toString("hex");
}

// Bound the working set even if a tool result contains a multi-megabyte base64 image.
async function* jsonLines(file: FileHandle, from: number, end: number) {
  const maxLine = 8 * 1024 * 1024;
  let pieces: Buffer[] = [],
    length = 0,
    cursor = from,
    plainBytes = 0;
  const finish = (offset: number, terminated: boolean) => {
    let value: unknown;
    if (length && length <= maxLine) {
      try {
        value = JSON.parse(Buffer.concat(pieces, length).toString("utf8"));
      } catch {
        /* An incomplete final line can be retried. */
      }
    }
    pieces = [];
    length = 0;
    plainBytes = 0;
    return { offset, value, complete: terminated || value !== undefined };
  };
  while (cursor < end) {
    const block = Buffer.allocUnsafe(Math.min(65536, end - cursor));
    const { bytesRead } = await file.read(block, 0, block.length, cursor);
    if (!bytesRead) break;
    const bytes = block.subarray(0, bytesRead);
    for (let i = 0; i < bytesRead; ) {
      const newline = bytes.indexOf(10, i);
      const next = newline < 0 ? bytesRead : newline;
      const fragment = bytes.subarray(i, next);
      // An uninterrupted base64 run can dwarf the actual conversation. Remove
      // only interior chunks, retaining the JSON delimiters and adjacent text.
      const plain = fragment.length >= 4096 && /^[A-Za-z0-9+/=]+$/.test(fragment.toString("latin1"));
      if (!plain || plainBytes < 65536) {
        length += fragment.length;
        if (length <= maxLine) pieces.push(fragment);
        else pieces = [];
      }
      plainBytes = plain ? plainBytes + fragment.length : 0;
      i = next + 1;
      if (newline >= 0) yield finish(cursor + i, true);
    }
    cursor += bytesRead;
  }
  if (length) yield finish(cursor, false);
}

async function indexFile(db: DatabaseSync, directory: string, name: string, signal?: AbortSignal) {
  const path = join(directory, name);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (await realpath(path)) !== path) return;
    const checked = await stat(path);
    if (info.dev !== checked.dev || info.ino !== checked.ino) return;
    const identity = info.dev + ":" + info.ino;
    const old = db.prepare("SELECT * FROM memory_history_files WHERE path=?").get(name) as unknown as
      | Cursor
      | undefined;
    if (old?.identity === identity && old.bytes === info.size && old.mtime === info.mtimeMs) return;
    const resume =
      old &&
      old.identity === identity &&
      info.size > old.bytes &&
      old.anchor === (await anchorAt(file, old.offset));
    let offset = resume ? old.offset : 0;
    let session = resume ? old.session : "";
    // Parse into this connection's private temporary DB. A reader can see the
    // previous complete session while a replacement file is scanned, and a
    // cancelled scan never erases searchable history.
    db.exec(
      "CREATE TEMP TABLE IF NOT EXISTS history_scan(id TEXT PRIMARY KEY,text TEXT NOT NULL); DELETE FROM history_scan",
    );
    const stage = db.prepare("INSERT OR IGNORE INTO history_scan(id,text) VALUES(?,?)");
    for await (const line of jsonLines(file, offset, info.size)) {
      signal?.throwIfAborted();
      if (!line.complete) break;
      offset = line.offset;
      if (!session) {
        const header = line.value as { type?: unknown; id?: unknown } | undefined;
        if (header?.type !== "session" || typeof header.id !== "string" || !header.id) return;
        session = header.id;
        continue;
      }
      const row = messageRow(line.value, "legacy-offset:" + offset);
      if (row) stage.run(row.id, row.text);
    }
    if (!session) return;
    const anchor = await anchorAt(file, offset);
    db.exec("BEGIN IMMEDIATE");
    const latest = db.prepare("SELECT identity,mtime,bytes FROM memory_history_files WHERE path=?").get(name);
    if (latest?.identity !== old?.identity || latest?.mtime !== old?.mtime || latest?.bytes !== old?.bytes) {
      // A different process published a newer scan while we read this snapshot.
      db.exec("COMMIT");
      return;
    }
    if (old && !resume) {
      db.prepare(
        "DELETE FROM sessions_fts WHERE rowid IN (SELECT fts_row FROM memory_entries WHERE session=?)",
      ).run(old.session);
      db.prepare("DELETE FROM memory_entries WHERE session=?").run(old.session);
    }
    saveRows(
      db,
      session,
      db.prepare("SELECT id,text FROM history_scan").iterate() as unknown as Iterable<MessageRow>,
    );
    db.prepare(
      `INSERT INTO memory_history_files VALUES(?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET
      identity=excluded.identity,bytes=excluded.bytes,mtime=excluded.mtime,offset=excluded.offset,
      session=excluded.session,anchor=excluded.anchor`,
    ).run(name, identity, info.size, info.mtimeMs, offset, session, anchor);
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    await file.close();
  }
}

export async function backfillHistory(cwd: string, signal?: AbortSignal) {
  const directory = getProjectPaths(realpathSync(cwd)).sessionsDir;
  let files;
  try {
    if ((await realpath(directory)) !== directory) return;
    files = (await readdir(directory, { withFileTypes: true })).filter(
      (f) => f.isFile() && f.name.endsWith(".jsonl"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!files.length) return;
  const db = writer(cwd);
  try {
    for (const file of files) {
      signal?.throwIfAborted();
      try {
        await indexFile(db, directory, file.name, signal);
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw error;
      }
    }
  } finally {
    db.close();
  }
}

export function searchHistory(cwd: string, needle: string, limit: number) {
  const path = ledgerPath(cwd);
  if (!existsSync(path) || limit <= 0) return [];
  const db = openDatabase(path, { readOnly: true });
  try {
    const isFts = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='sessions_fts'").get()?.sql)
      .toLowerCase()
      .includes("using fts5");
    // Bind a literal phrase, so punctuation or an FTS operator is still user text.
    const phrase = '"' + needle.replaceAll('"', '""') + '"';
    const hits = isFts
      ? db
          .prepare(
            `SELECT rowid,session_id,entry_id,snippet(sessions_fts,2,'','','…',24) AS text
      FROM sessions_fts WHERE sessions_fts MATCH ? ORDER BY rank,rowid DESC LIMIT ?`,
          )
          .all(phrase, limit)
      : [];
    if (
      hits.length < limit &&
      (!hits.length || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(needle))
    ) {
      const seen = new Set(hits.map((r) => r.rowid));
      for (const row of db
        .prepare(
          `SELECT rowid,session_id,entry_id,
        substr(content,max(1,instr(lower(content),?)-120),500) AS text FROM sessions_fts
        WHERE instr(lower(content),?)>0 ORDER BY rowid DESC LIMIT ?`,
        )
        .all(needle, needle, limit)) {
        if (!seen.has(row.rowid) && hits.length < limit) hits.push(row);
      }
    }
    return hits.map((r) => ({
      sessionId: String(r.session_id),
      entryId: String(r.entry_id).startsWith("legacy-offset:") ? undefined : String(r.entry_id),
      text: String(r.text).slice(0, 500),
    }));
  } finally {
    db.close();
  }
}
