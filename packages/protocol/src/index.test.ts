import { expectTypeOf, test } from "vitest";
import type {
  GeoAsset,
  InteractiveUiRequest,
  PermissionMode,
  Plan,
  PlanStep,
  RspiEntry,
  SessionListItem,
  SessionState,
  ThinkingLevel,
  WsClientMessage,
  WsServerMessage,
} from "./index.js";

test("已知扩展条目按 customType 区分载荷", () => {
  expectTypeOf<Extract<RspiEntry, { customType: "rspi-plan" }>["data"]>().toEqualTypeOf<Plan>();
  expectTypeOf<Extract<RspiEntry, { customType: "rspi-asset" }>["data"]>().toEqualTypeOf<GeoAsset>();
  expectTypeOf<Extract<RspiEntry, { customType: "rspi-permission" }>["data"]>().toEqualTypeOf<{ mode: PermissionMode }>();
  expectTypeOf<RspiEntry["type"]>().toEqualTypeOf<"custom">();
});

test("前端可消费 RPC 增量文本并保留事件序号", () => {
  type EventFrame = Extract<WsServerMessage, { type: "event" }>;
  type Update = Extract<EventFrame["payload"], { type: "message_update" }>;
  type Delta = Extract<Update["assistantMessageEvent"], { type: "text_delta" }>;
  expectTypeOf<EventFrame["seq"]>().toBeNumber();
  expectTypeOf<Delta["delta"]>().toBeString();
  expectTypeOf<Extract<"partial", keyof Delta>>().toBeNever();
});

test("前端可附带文件、切换思考强度与权限模式以及取消审批", () => {
  expectTypeOf<{ type: "prompt"; text: string; files: string[]; mode: "followUp" }>()
    .toExtend<WsClientMessage>();
  type PromptMessage = Extract<WsClientMessage, { type: "prompt" }>;
  expectTypeOf<Extract<"attachments", keyof PromptMessage>>().toBeNever();
  expectTypeOf<Extract<"remoteRefs", keyof GeoAsset>>().toBeNever();
  expectTypeOf<Extract<"server", keyof PlanStep>>().toBeNever();
  expectTypeOf<Extract<"bytesUp" | "bytesDown", keyof NonNullable<PlanStep["metrics"]>>>().toBeNever();
  expectTypeOf<{ type: "set_thinking_level"; level: ThinkingLevel }>().toExtend<WsClientMessage>();
  expectTypeOf<{ type: "set_permission_mode"; mode: PermissionMode }>().toExtend<WsClientMessage>();
  expectTypeOf<{ type: "ui_response"; response: { type: "extension_ui_response"; id: string; cancelled: true } }>()
    .toExtend<WsClientMessage>();
  expectTypeOf<{ type: "ui_response"; response: { type: "extension_ui_response"; id: string } }>()
    .not.toExtend<WsClientMessage>();
});

test("SessionState 与会话列表项暴露思考强度、权限模式与可选 pendingUiCount", () => {
  expectTypeOf<SessionState["pendingUiCount"]>().toEqualTypeOf<number | undefined>();
  expectTypeOf<SessionState["thinkingLevel"]>().toEqualTypeOf<ThinkingLevel | undefined>();
  expectTypeOf<SessionState["availableThinkingLevels"]>().toEqualTypeOf<ThinkingLevel[] | undefined>();
  expectTypeOf<SessionState["permissionMode"]>().toEqualTypeOf<PermissionMode | undefined>();
  expectTypeOf<SessionListItem["state"]>().toEqualTypeOf<SessionState>();
  expectTypeOf<InteractiveUiRequest["method"]>().toEqualTypeOf<"select" | "confirm" | "input" | "editor">();
});
