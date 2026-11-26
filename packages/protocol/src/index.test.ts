import { expectTypeOf, test } from "vitest";
import type {
  GeoAsset,
  InteractiveUiRequest,
  Plan,
  RspiEntry,
  SessionListItem,
  SessionState,
  WsClientMessage,
  WsServerMessage,
} from "./index.js";

test("已知扩展条目按 customType 区分载荷", () => {
  expectTypeOf<Extract<RspiEntry, { customType: "rspi-plan" }>["data"]>().toEqualTypeOf<Plan>();
  expectTypeOf<Extract<RspiEntry, { customType: "rspi-asset" }>["data"]>().toEqualTypeOf<GeoAsset>();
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

test("前端可引用资产、发送跟进消息及取消审批", () => {
  expectTypeOf<{ type: "prompt"; text: string; attachments: string[]; mode: "followUp" }>()
    .toExtend<WsClientMessage>();
  expectTypeOf<{ type: "ui_response"; response: { type: "extension_ui_response"; id: string; cancelled: true } }>()
    .toExtend<WsClientMessage>();
  expectTypeOf<{ type: "ui_response"; response: { type: "extension_ui_response"; id: string } }>()
    .not.toExtend<WsClientMessage>();
});

test("SessionState 与会话列表项暴露可选 pendingUiCount 并导出前端交互类型", () => {
  expectTypeOf<SessionState["pendingUiCount"]>().toEqualTypeOf<number | undefined>();
  expectTypeOf<SessionListItem["state"]>().toEqualTypeOf<SessionState>();
  expectTypeOf<InteractiveUiRequest["method"]>().toEqualTypeOf<"select" | "confirm" | "input" | "editor">();
});
