// 对端使用 Pi 1.6.1 的 JSONL 协议，避免测试依赖模型服务。
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const entries = [];
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const stats = { tokens: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 3 }, cost: 0.01 };
appendFileSync("start.log", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), agent: process.env.PI_CODING_AGENT_DIR }) + "\n");
const badSession = process.argv.at(-1).endsWith("invalid.jsonl");
const name = process.argv.at(-1);
const stubborn = name.endsWith("stubborn.jsonl");
if (stubborn) process.on("SIGTERM", () => {});
const slow = name.endsWith("slow.jsonl");
let starting = name.endsWith("dialog.jsonl");
let lateHistory;
let finishCompaction;
const waiting = [];
let model = { provider: "p", id: "m" };
let thinkingLevel;
if (starting) emit({ type: "extension_ui_request", id: "startup", method: "confirm", title: "Start?", message: "Start session?" });
if (badSession) setTimeout(() => process.exit(1), 160);
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  const reply = (data) => emit({ type: "response", command: cmd.type, id: cmd.id, success: true, data });
  if (slow && cmd.type === "get_state") appendFileSync("waiting", "ready");
  if (badSession || slow) continue;
  if (starting && cmd.type !== "extension_ui_response") {
    waiting.push(cmd);
    continue;
  }
  if (starting) {
    starting = false;
    for (const previous of waiting) {
      const data = previous.type === "get_entries" ? { entries: [], leafId: null }
        : previous.type === "get_session_stats" ? stats : { isStreaming: false, isCompacting: false };
      emit({ type: "response", command: previous.type, id: previous.id, success: true, data });
    }
  }
  if (cmd.type === "get_state") reply({ model, ...(thinkingLevel ? { thinkingLevel } : {}), isStreaming: false, isCompacting: false });
  if (cmd.type === "set_model") {
    model = { provider: cmd.provider, id: cmd.modelId };
    thinkingLevel = "off";
    reply(model);
  }
  if (cmd.type === "set_thinking_level") {
    thinkingLevel = cmd.level;
    reply();
  }
  if (cmd.type === "get_available_thinking_levels") {
    reply({ levels: ["off", "low", "medium", "high"] });
  }
  if (cmd.type === "get_session_stats") reply(stats);
  if (cmd.type === "set_session_name") {
    emit({ type: "session_info_changed", name: cmd.name });
    reply();
  }
  if (cmd.type === "get_commands") {
    reply({
      commands: [
        { name: "plan", description: "切换只读规划模式", source: "extension", sourceInfo: { path: "plan" } },
        { name: "todos", description: "查看当前计划进度", source: "extension", sourceInfo: { path: "plan" } },
      ],
    });
  }
  if (cmd.type === "get_entries") {
    appendFileSync("reads.log", JSON.stringify(cmd) + "\n");
    if (stubborn) continue;
    const index = entries.findIndex((e) => e.id === cmd.since);
    if (cmd.since && index < 0) {
      emit({ type: "response", id: cmd.id, command: cmd.type, success: false, error: "Entry not found: " + cmd.since });
    } else {
      const data = { entries: entries.slice(index + 1), leafId: entries.at(-1)?.id ?? null };
      if (name.endsWith("late.jsonl")) lateHistory = () => reply({ entries: entries.slice(index + 1), leafId: entries.at(-1)?.id ?? null });
      else setTimeout(() => reply(data), 60);
    }
  }
  if (cmd.type === "prompt") {
    if (cmd.message === "exit") process.exit(2);
    if (cmd.message === "hang") {
      emit({ type: "agent_start" });
      reply({ disposition: "started" });
      emit({ type: "agent_end", messages: [], willRetry: true });
    } else if (cmd.message === "stream") {
      emit({ type: "agent_start" });
      emit({ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial" } });
      reply({ disposition: "started" });
    } else if (cmd.message.startsWith("task:")) {
      const [, taskId, status] = cmd.message.split(":");
      const entry = { type: "custom", customType: "rspi-task", data: { taskId, status }, id: String(entries.length + 1), parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString() };
      entries.push(entry);
      emit({ type: "entry_appended", entry });
      emit({ type: "agent_settled", aborted: false });
      reply({ disposition: "handled" });
    } else if (cmd.message === "timed-dialogs") {
      for (const [id, extra] of [["short", { timeout: 40 }], ["long", {}]]) {
        emit({ type: "extension_ui_request", id, method: "input", title: id, ...extra });
      }
      reply({ disposition: "handled" });
    } else if (cmd.message === "/yolo yolo" || cmd.message === "/yolo default") {
      const mode = cmd.message.endsWith("yolo") ? "yolo" : "default";
      const entry = { type: "custom", customType: "rspi-permission", data: { mode }, id: String(entries.length + 1), parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString() };
      entries.push(entry);
      emit({ type: "entry_appended", entry });
      reply({ disposition: "handled" });
    } else if (cmd.message === "dialogs") {
      for (const [method, extra] of [["select", { options: ["A"] }], ["confirm", { message: "ok?" }], ["input", {}], ["editor", {}], ["notify", { message: "hello" }]]) {
        emit({ type: "extension_ui_request", id: method, method, title: method, ...extra });
      }
      reply({ disposition: "handled" });
    } else {
      const entry = { type: "custom", id: String(entries.length + 1), parentId: entries.at(-1)?.id ?? null, timestamp: "2026-01-01T00:00:00Z", customType: "echo", data: cmd };
      entries.push(entry);
      emit({ type: "entry_appended", entry });
      emit({ type: "agent_settled", aborted: false });
      reply({ disposition: "started" });
    }
  }
  if (cmd.type === "prompt" && lateHistory) { lateHistory(); lateHistory = undefined; }
  if (cmd.type === "extension_ui_response") appendFileSync("answers.log", JSON.stringify(cmd) + "\n");
  if (cmd.type === "compact") {
    emit({ type: "compaction_start", reason: "manual" });
    const finish = (aborted) => {
      emit({ type: "compaction_end", reason: "manual", aborted, willRetry: false });
      reply({});
    };
    if (cmd.customInstructions === "wait for abort") finishCompaction = finish;
    else finish(false);
  }
  if (cmd.type === "abort") {
    finishCompaction?.(true);
    finishCompaction = undefined;
    emit({ type: "agent_settled", aborted: true });
    reply();
  }
}
