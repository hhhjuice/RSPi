import { expect, test } from "vitest";
import { parseCommand, parseLastSeq } from "./gateway.js";

test("只接收协议定义的 WS 命令和完整的审批结果", () => {
  const prompt = { type: "prompt", text: "分析", attachments: ["a1"], mode: "steer" };
  expect(parseCommand(JSON.stringify(prompt))).toEqual(prompt);
  expect(parseCommand(JSON.stringify({ type: "compact", customInstructions: "保留资产" }))).toMatchObject({ type: "compact" });
  expect(() => parseCommand('{"type":"bash","command":"ls"}')).toThrow();
  expect(() => parseCommand('{"type":"ui_response","response":{"id":"u1"}}')).toThrow();
  expect(() => parseCommand('{"type":"set_model","provider":"test"}')).toThrow();
  expect(() => parseCommand('{"type":"prompt","text":"t","images":[{}]}')).toThrow();
});

test("重连游标必须是非负安全整数", () => {
  expect(parseLastSeq(undefined)).toBeUndefined();
  expect(parseLastSeq("0")).toBe(0);
  expect(parseLastSeq("29")).toBe(29);
  for (const value of ["", "-1", "1.5", "1e4", "9007199254740992"]) {
    expect(() => parseLastSeq(value)).toThrow();
  }
});
