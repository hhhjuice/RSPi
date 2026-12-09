import { expectTypeOf, test } from "vitest";
import type { GeoAsset, InteractiveUiRequest, PermissionMode, Plan, PlanStep, RspiEntry, SessionListItem, SessionState, ThinkingLevel, WsClientMessage, WsServerMessage } from "./index.js";

test("协议条目、WS 帧、命令与状态类型契约", () => {
  expectTypeOf<Extract<RspiEntry, { customType: "rspi-plan" }>["data"]>().toEqualTypeOf<Plan>();
  expectTypeOf<Extract<RspiEntry, { customType: "rspi-asset" }>["data"]>().toEqualTypeOf<GeoAsset>();
  expectTypeOf<Extract<RspiEntry, { customType: "rspi-permission" }>["data"]>().toEqualTypeOf<{ mode: PermissionMode }>();
  expectTypeOf<RspiEntry["type"]>().toEqualTypeOf<"custom">();

  type EventFrame = Extract<WsServerMessage, { type: "event" }>;
  type Delta = Extract<Extract<EventFrame["payload"], { type: "message_update" }>["assistantMessageEvent"], { type: "text_delta" }>;
  expectTypeOf<EventFrame["seq"]>().toBeNumber();
  expectTypeOf<Delta["delta"]>().toBeString();
  expectTypeOf<Extract<"partial", keyof Delta>>().toBeNever();

  expectTypeOf<{ type: "prompt"; text: string; files: string[]; mode: "followUp" }>().toExtend<WsClientMessage>();
  expectTypeOf<Extract<"attachments", keyof Extract<WsClientMessage, { type: "prompt" }>>>().toBeNever();
  expectTypeOf<Extract<"remoteRefs", keyof GeoAsset>>().toBeNever();
  expectTypeOf<Extract<"server", keyof PlanStep>>().toBeNever();
  expectTypeOf<Extract<"bytesUp" | "bytesDown", keyof NonNullable<PlanStep["metrics"]>>>().toBeNever();
  expectTypeOf<{ type: "set_thinking_level"; level: ThinkingLevel }>().toExtend<WsClientMessage>();
  expectTypeOf<{ type: "set_permission_mode"; mode: PermissionMode }>().toExtend<WsClientMessage>();
  expectTypeOf<{ type: "ui_response"; response: { type: "extension_ui_response"; id: string; cancelled: true } }>().toExtend<WsClientMessage>();
  expectTypeOf<{ type: "ui_response"; response: { type: "extension_ui_response"; id: string } }>().not.toExtend<WsClientMessage>();

  expectTypeOf<SessionState["pendingUiCount"]>().toEqualTypeOf<number | undefined>();
  expectTypeOf<SessionState["thinkingLevel"]>().toEqualTypeOf<ThinkingLevel | undefined>();
  expectTypeOf<SessionState["availableThinkingLevels"]>().toEqualTypeOf<ThinkingLevel[] | undefined>();
  expectTypeOf<SessionState["permissionMode"]>().toEqualTypeOf<PermissionMode | undefined>();
  expectTypeOf<SessionListItem["state"]>().toEqualTypeOf<SessionState>();
  expectTypeOf<InteractiveUiRequest["method"]>().toEqualTypeOf<"select" | "confirm" | "input" | "editor">();
});
