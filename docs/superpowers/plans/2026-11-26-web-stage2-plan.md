# RSPi 阶段 2（`packages/web` 前端）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按自底向上顺序完成 RSPi 阶段 2 Web 前端（依赖与 Vite 代理、通信层、6 个 Zustand store、三栏布局与底部状态栏、流式对话与默认工具卡片注册表、内联 + 弹窗审批与计划确认）及方案 A 跨会话待审批计数扩展，并跑通真实浏览器端到端验收。

**Architecture:** 先在 `packages/protocol` 与 `packages/server` 极小幅补充 `SessionState.pendingUiCount?: number`；再在 `packages/web` 自底向上搭建工程与 shadcn/ui 基础件、`src/protocol/`（REST + 带游标恢复的 WS 客户端 + 事件路由器）、`src/stores/`（6 个独立 Zustand store，REST 初始化 + WS 驱动更新 + 双向消息指纹对账）、`src/chat/`、`src/dialogs/` 与 `src/app/`。冷会话采用惰性只读浏览与 `POST /api/sessions/:sid` 预检以保护 4 进程槽位上限。

**Tech Stack:** TypeScript 5.9 (strict, ESM, `verbatimModuleSyntax`), React 19, Vite 7, Tailwind CSS v4 (`@tailwindcss/vite`), Radix UI + Lucide + CVA (shadcn/ui), Zustand 5, OpenLayers (`ol`), `proj4`, Vitest 4 + jsdom + Testing Library.

**Spec:** [docs/superpowers/specs/2026-11-26-web-stage2-design.md](../specs/2026-11-26-web-stage2-design.md)

## Global Constraints

- 精确锁定上游 Pi 依赖 `@earendil-works/pi-coding-agent@1.6.1`，禁止修改为 `^` / `~` 或在 `packages/web` 直接引入 Pi 运行时包（类型统一从 `@rspi/protocol` 导出）。
- 遵循仓库规范：ESM、TypeScript `strict`、`verbatimModuleSyntax: true`、`kebab-case` 文件名、`PascalCase` 类型名、2 空格缩进。
- Vite 开发代理 `/api` 与 `/ws` 必须保持 `changeOrigin: false`（不改写 `Host` 头），以通过 `packages/server/src/security.ts` 的 `Origin === url.origin` 同源校验。
- 客户端严禁向 `/ws/sessions/:id` 发送 `gateway.ts` 未定义的自定义帧（如 `ping`）；状态同步通过轻量 `GET /api/sessions/:sid` 实现。
- Pi 1.6.1 RPC 线缆 `message_update` 不含 `partial` 字段，必须由 `message_start` + `message_update` 按 `contentIndex` 增量拼接并由 `message_end` 权威校正。
- `packages/web/dist/` 由 `packages/server` 托管生产静态资源；全仓库 `pnpm typecheck`、`pnpm build`、`pnpm test` 必须全部通过。

## Review Focus

1. **审批挂起期间刷新页面，REST 历史与 WS 尾部 `tail` 同时返回本轮用户/助手消息** → `chatStore` 必须通过消息指纹双向对账，仅保留一条用户消息与一条助手工具调用消息，绝不重复渲染（由 Task 4 测试钉住）。
2. **多标签页同时打开同一会话，另一标签页答复审批或服务端取消/超时广播 `ui_resolved`** → 当前标签页必须立即关闭弹窗、移除内联卡片并清除提交锁，不残留幽灵对话框（由 Task 5 与 Task 8 测试钉住）。
3. **会话池达到 `maxSessions=4` 返回 HTTP 503 或会话被回收（`reclaimed`）** → 点击冷会话走只读浏览不占池槽位；激活遇 503 展示明确引导提示而不陷入 WS 1006 重连死循环；收到 `reclaimed` 彻底停止 WS 重连（由 Task 3 与 Task 6 测试钉住）。
4. **`message_update` 仅含增量且无 `partial`，随后 `message_end` 给出权威消息或异常终止（`stopReason: "error" | "aborted"`）** → 增量拼接文本/思考/工具参数 JSON 后被 `message_end` 准确覆盖收口，不丢失工具调用与错误信息（由 Task 4 测试钉住）。
5. **Vite 开发代理与后端同源安全校验、及 WS 禁止非法心跳帧** → 配置单测锁定 `/api` 与 `/ws` 代理的 `changeOrigin: false` 与 `ws: true`；WS 客户端单测锁定同步定时器绝不调用 `socket.send` 发送未知帧（由 Task 2 与 Task 3 测试钉住）。

---

## File Map

| 区域 | 创建 / 修改文件 | 职责 |
|---|---|---|
| Protocol & Server | `packages/protocol/src/index.ts`, `packages/server/src/sessions/live-session.ts` | `SessionState.pendingUiCount`、`SessionListItem`、协议类型重导出与 `LiveSession` 实时同步 |
| Web 工程与基础件 | `vitest.config.ts`, `packages/web/package.json`, `packages/web/vite.config.ts`, `packages/web/tsconfig.json`, `packages/web/index.html`, `packages/web/src/styles/globals.css`, `packages/web/src/lib/utils.ts`, `packages/web/src/components/ui/*.tsx` | 依赖、Vite 代理、Tailwind v4 + shadcn/ui 基础件、Vitest node/jsdom 双项目配置 |
| 通信层 | `packages/web/src/protocol/rest.ts`, `ws-client.ts`, `event-router.ts` | REST 客户端、自动重连与游标补发 WS 客户端、WS 帧统一分发 |
| 6 个 Store | `packages/web/src/stores/chat-store.ts`, `ui-request-store.ts`, `plan-store.ts`, `asset-store.ts`, `map-store.ts`, `session-store.ts` | 对话流与双向对账、交互弹窗与通知、计划、资产、地图图层、项目与会话生命周期 |
| 对话主链路 | `packages/web/src/chat/tool-registry.tsx`, `default-tool-card.tsx`, `message-list.tsx`, `composer.tsx` | 工具卡片渲染器注册表、默认折叠卡片、自动滚动消息流、steer/followUp/abort 输入框 |
| 审批与计划确认 | `packages/web/src/dialogs/plan-confirm-card.tsx`, `inline-ui-request.tsx`, `ui-request-modal.tsx` | 内联卡片 + Radix 弹窗，识别计划确认与权限审批并支持重连重弹 |
| 应用骨架 | `packages/web/src/app/session-sidebar.tsx`, `chat-pane.tsx`, `workspace-panel.tsx`, `status-bar.tsx`, `toast-host.tsx`, `app.tsx`, `packages/web/src/main.tsx` | 三栏布局、右侧工作面板 6 Tab 容器、底部状态栏、应用引导与挂载 |

---

### Task 1: Protocol 与 Server 跨会话待审批计数扩展（方案 A）

**Files:**
- Modify: `packages/protocol/src/index.ts:1-62`
- Modify: `packages/protocol/src/index.test.ts:1-26`
- Modify: `packages/server/src/sessions/live-session.ts:65-218,390-403`
- Modify: `packages/server/src/sessions/pool.test.ts`
- Modify: `packages/server/src/app.test.ts`

**Interfaces:**
- Produces (`@rspi/protocol`):
  - `SessionState` 新增可选字段 `pendingUiCount?: number`
  - `export type SessionListItem = SessionSummary & { state: SessionState }`
  - `export type { WireUiRequest, SessionEntry, JsonAgentSessionEvent, RpcExtensionUIResponse, ContextUsage, SessionStats }`
  - `export type InteractiveUiRequest = Extract<WireUiRequest, { method: "select" | "confirm" | "input" | "editor" }>`
- Produces (`@rspi/server`):
  - `LiveSession.state.pendingUiCount` 实时等于挂起交互对话框数量（不含 `notify`/`setStatus`），并在入队、解决、关闭时广播 `session_state`；`GET /api/projects/:pid/sessions` 自动在 `state` 中返回该字段。

- [ ] **Step 1: 为 protocol 与 server 编写失败测试**

在 `packages/protocol/src/index.test.ts` 追加类型测试：
```ts
test("SessionState 与会话列表项暴露可选 pendingUiCount 并导出前端交互类型", () => {
  expectTypeOf<SessionState["pendingUiCount"]>().toEqualTypeOf<number | undefined>();
  expectTypeOf<SessionListItem["state"]>().toEqualTypeOf<SessionState>();
  expectTypeOf<InteractiveUiRequest["method"]>().toEqualTypeOf<"select" | "confirm" | "input" | "editor">();
});
```

在 `packages/server/src/sessions/pool.test.ts` 追加用例 `"tracks pendingUiCount in session_state across enqueue, resolve, timeout and close"`：
- 触发 `dialogs` 命令（4 个交互弹窗 + 1 个 `notify`），断言 `session.state.pendingUiCount === 4` 且广播的最后一条 `session_state` 携带 `pendingUiCount: 4`；
- 答复 1 个弹窗后断言 `pendingUiCount === 3`；
- `pool.close` 关闭会话后断言 `session.state` 为 `{ status: "reclaimed", pendingUiCount: 0 }`。

在 `packages/server/src/app.test.ts` 追加用例：通过 `POST /api/sessions/:sid` 启动 fixture 会话并触发挂起审批，调用 `GET /api/projects/:pid/sessions` 断言返回项包含 `state: expect.objectContaining({ pendingUiCount: 1 })`。

- [ ] **Step 2: 运行测试验证失败**

Run: `pnpm --filter @rspi/protocol test && pnpm --filter @rspi/server test`
Expected: FAIL（`SessionListItem` / `InteractiveUiRequest` 未导出，`pendingUiCount` 为 `undefined`）。

- [ ] **Step 3: 更新 `packages/protocol/src/index.ts` 与 `packages/server/src/sessions/live-session.ts`**

1. `packages/protocol/src/index.ts`：
   - 在 `SessionState` 添加 `pendingUiCount?: number`；
   - 导出 `WireUiRequest`、`InteractiveUiRequest`、`SessionListItem = SessionSummary & { state: SessionState }`，以及类型重导出 `SessionEntry`、`JsonAgentSessionEvent`、`RpcExtensionUIResponse`、`ContextUsage`、`SessionStats`。
2. `packages/server/src/sessions/live-session.ts`：
   - 初始 `this.current = { status: "idle", pendingUiCount: 0 }`；
   - 新增私有 `syncPendingCount()`：当 `this.current.status !== "reclaimed"` 且 `this.current.pendingUiCount !== this.pending.size` 时更新 `this.current = { ...this.current, pendingUiCount: this.pending.size }` 并 `this.publish({ type: "session_state", state: this.current })`；
   - 在 `ingest()` 的 `isDialog(event)` 入队后、`resolveDialog()` 成功移除后调用 `syncPendingCount()`；在 `markClosed()` 中设置 `pendingUiCount: 0`。

- [ ] **Step 4: 重新构建并运行测试与类型检查验证通过**

Run: `pnpm --filter @rspi/protocol build && pnpm --filter @rspi/server test && pnpm typecheck`
Expected: PASS，全部既有与新增测试通过且零类型错误。

- [ ] **Step 5: 提交 Task 1**

```bash
git add packages/protocol packages/server
git commit -m "feat(protocol,server): expose pendingUiCount in session state"
```

---

### Task 2: `packages/web` 依赖安装、Vite 代理、shadcn/ui 底座与 Vitest 双环境配置

**Files:**
- Modify: `packages/web/package.json`
- Create: `packages/web/vite.config.ts`
- Modify: `packages/web/tsconfig.json`
- Modify: `packages/web/index.html`
- Create: `vitest.config.ts`
- Create: `packages/web/src/styles/globals.css`
- Create: `packages/web/src/lib/utils.ts`
- Create: `packages/web/src/components/ui/button.tsx`, `badge.tsx`, `dialog.tsx`, `tabs.tsx`, `collapsible.tsx`, `input.tsx`, `textarea.tsx`, `select.tsx`, `scroll-area.tsx`
- Create: `packages/web/src/test-setup.ts`
- Test: `packages/web/src/vite-config.test.ts`

**Interfaces:**
- Produces:
  - `packages/web/vite.config.ts` 导出 `createViteConfig(target?: string)` 与默认配置；`/api` 与 `/ws` 代理目标默认 `http://127.0.0.1:8765`，严格设置 `changeOrigin: false`（`/ws` 同时设 `ws: true`）。
  - `packages/web/src/lib/utils.ts` 导出 `cn(...inputs: ClassValue[]): string`。
  - `packages/web/src/components/ui/*` 导出 shadcn/ui 标准基础组件（`Button`, `Badge`, `Dialog*`, `Tabs*`, `Collapsible*`, `Input`, `Textarea`, `Select*`, `ScrollArea`）。
  - 根 `vitest.config.ts` 使用 `test.projects` 将非 web 包保持 `node` 环境、将 `packages/web` 指向 `jsdom` + `@` 别名 + `test-setup.ts`。

- [ ] **Step 1: 安装 `packages/web` 依赖**

Run:
```bash
pnpm --filter @rspi/web add react react-dom zustand ol proj4 lucide-react class-variance-authority clsx tailwind-merge @radix-ui/react-dialog @radix-ui/react-tabs @radix-ui/react-scroll-area @radix-ui/react-select @radix-ui/react-collapsible @radix-ui/react-slot
pnpm --filter @rspi/web add -D @vitejs/plugin-react tailwindcss @tailwindcss/vite @types/react @types/react-dom @types/proj4 jsdom @testing-library/react @testing-library/user-event @testing-library/jest-dom
```
Expected: 安装成功，不修改任何 `@earendil-works/pi-*` 版本（核查 `pnpm-lock.yaml` diff 中无 Pi 变更）。

- [ ] **Step 2: 编写 Vite 代理配置失败测试（Review Focus #5）**

Create `packages/web/src/vite-config.test.ts`：
```ts
import { describe, expect, test } from "vitest";
import { createViteConfig } from "../vite.config.js";

describe("createViteConfig", () => {
  test("代理 /api 与 /ws 到本地 Hono 端口并禁用 changeOrigin 以满足后端同源校验", () => {
    const config = createViteConfig("http://127.0.0.1:8765");
    const proxy = config.server?.proxy as Record<string, Record<string, unknown>>;
    expect(proxy["/api"]).toMatchObject({ target: "http://127.0.0.1:8765", changeOrigin: false });
    expect(proxy["/ws"]).toMatchObject({ target: "http://127.0.0.1:8765", ws: true, changeOrigin: false });
  });

  test("允许通过参数覆盖后端代理目标端口", () => {
    const config = createViteConfig("http://127.0.0.1:9999");
    const proxy = config.server?.proxy as Record<string, Record<string, unknown>>;
    expect(proxy["/api"].target).toBe("http://127.0.0.1:9999");
    expect(proxy["/ws"].target).toBe("http://127.0.0.1:9999");
  });
});
```

- [ ] **Step 3: 配置 `vite.config.ts`、`vitest.config.ts`、`tsconfig.json`、`index.html` 与 shadcn/ui 基础件**

1. `packages/web/vite.config.ts`：配置 `@vitejs/plugin-react`、`@tailwindcss/vite`、alias `@` → `./src`、proxy `/api` & `/ws`（默认 `process.env.RSPI_WEB_TARGET ?? "http://127.0.0.1:8765"`，`changeOrigin: false`，`/ws` 加 `ws: true`）。
2. 根 `vitest.config.ts`：使用 `defineConfig({ test: { projects: [...] } })` 分离：
   - `node` 项目：匹配 `packages/{cli,core,geo,protocol,server}/src/**/*.test.ts` 与 `packages/extensions/*/src/**/*.test.ts`，`environment: "node"`；
   - `web` 项目：匹配 `packages/web/src/**/*.test.{ts,tsx}`，复用 React 插件与 `@` 别名，`environment: "jsdom"`，`setupFiles: ["packages/web/src/test-setup.ts"]`。
3. `packages/web/tsconfig.json`：增加 `"baseUrl": "."`、`"paths": { "@/*": ["./src/*"] }` 与 `"types": ["vite/client", "@testing-library/jest-dom"]`（同时把 `vite.config.ts` 纳入检查或保持 `include: ["src", "vite.config.ts"]`）。
4. `packages/web/index.html`：`<script type="module" src="/src/main.tsx"></script>`。
5. `packages/web/src/styles/globals.css`：引入 `@import "tailwindcss";` 与遥感工作台语义化亮色主题 CSS 变量（冷灰底色、1px 清晰分隔边框、深蓝青强调色、琥珀审批警示色、等宽字体栈）。
6. `packages/web/src/lib/utils.ts` 与 `packages/web/src/components/ui/*.tsx`：实现上述 9 个最小 shadcn/ui 基础组件。
7. `packages/web/src/test-setup.ts`：引入 `@testing-library/jest-dom/vitest` 并配置 `afterEach(cleanup)`。
8. 更新 `packages/web/src/main.tsx`（最小可构建入口，删除空壳 `main.ts`）以保证 Task 2 完成后 `pnpm build` 即刻可绿。

- [ ] **Step 4: 验证单测、全仓库测试、类型检查与构建**

Run: `pnpm --filter @rspi/web test && pnpm typecheck && pnpm build`
Expected: PASS（`vite-config.test.ts` 2/2 通过，`pnpm typecheck` 与 `pnpm build` 退出码 0）。

- [ ] **Step 5: 提交 Task 2**

```bash
git add package.json pnpm-lock.yaml vitest.config.ts packages/web
git commit -m "chore(web): setup React, Tailwind, shadcn/ui, Vite proxy and jsdom tests"
```

---

### Task 3: 通信层（REST 客户端与自动重连 WS 客户端）

**Files:**
- Create: `packages/web/src/protocol/rest.ts`
- Create: `packages/web/src/protocol/ws-client.ts`
- Test: `packages/web/src/protocol/rest.test.ts`
- Test: `packages/web/src/protocol/ws-client.test.ts`

**Interfaces:**
- Consumes: `@rspi/protocol`（`Project`, `SessionListItem`, `SessionEntry`, `GeoAsset`, `Plan`, `WsClientMessage`, `WsServerMessage`, `RpcExtensionUIResponse`）。
- Produces (`src/protocol/rest.ts`):
  - `class ApiError extends Error { readonly status: number }`
  - `export interface TaskSummary { taskId: string; goal: string; status: string }`
  - `export interface TaskDetail extends TaskSummary { plan: Plan | null; manifest: unknown | null }`
  - `export interface McpStatusResponse { servers: Array<{ name: string; enabled: boolean; state: string; tools: string[] }>; errorCount: number }`
  - `export interface ModelSettingsResponse { models: Array<{ provider: string; id: string; name: string; contextWindow?: number; maxTokens?: number; input?: string[]; reasoning?: boolean }>; defaultModel: { provider: string; modelId: string } | null }`
  - `export const restApi = { listProjects, registerProject, removeProject, listSessions, createSession, getSession, openSession, closeSession, getSessionEntries, listAssets, listTasks, getTask, getModelSettings, getMcpSettings }`
- Produces (`src/protocol/ws-client.ts`):
  - `export type WsConnectionStatus = "idle" | "dormant" | "connecting" | "connected" | "reconnecting" | "closed"`
  - `export interface SessionWsClientOptions { sessionId: string; getCursor: () => { lastSeq?: number; lastEntryId?: string }; onMessage: (msg: WsServerMessage) => void; onStatusChange: (status: WsConnectionStatus) => void; onSync?: () => Promise<void> | void; baseUrl?: string; WebSocketImpl?: typeof WebSocket; syncIntervalMs?: number; reconnectBaseMs?: number; reconnectMaxMs?: number }`
  - `export class SessionWsClient { connect(): void; reconnectNow(): void; close(): void; markReclaimed(): void; send(message: WsClientMessage): boolean; sendPrompt(input: { text: string; attachments?: string[]; mode?: "steer" | "followUp" }): boolean; sendAbort(): boolean; sendUiResponse(response: RpcExtensionUIResponse): boolean; sendSetModel(provider: string, modelId: string): boolean; sendCompact(customInstructions?: string): boolean }`

- [ ] **Step 1: 编写 `rest.test.ts` 与 `ws-client.test.ts` 失败测试（含 Review Focus #3、#5）**

`rest.test.ts` 覆盖：
- `listProjects` / `registerProject` / `createSession` / `openSession` / `getSessionEntries(sid, since)` 正确拼接路径、方法、`credentials: "same-origin"` 与 JSON body；
- HTTP 401 / 503 错误响应 `{ error: "活动会话已达上限" }` 抛出 `ApiError` 并保留 `status` 与 `message`；
- HTTP 204（`removeProject` / `closeSession`）正常 resolve `undefined` 不尝试 `response.json()`。

`ws-client.test.ts` 覆盖（使用可控假 `WebSocket` 与 `vi.useFakeTimers()`）：
- `connect()` 使用 `getCursor()` 拼接 `/ws/sessions/:id?lastSeq=12&lastEntryId=e5`（均未提供时不带多余参数）；
- 非主动断开后按指数退避重连（1s → 2s → 4s，封顶 15s），重连时再次读取最新 `getCursor()` 携带更新后的 `lastSeq`/`lastEntryId`；
- 同步定时器触发与 `visibilitychange(visible)` / `online` 事件时调用 `onSync()`，**绝不调用 `socket.send` 发送自定义 `ping` 帧**；
- 收到 `session_state { status: "reclaimed" }` 或调用 `markReclaimed()` / `close()` 后，关闭连接并**不再调度任何重连**；
- `sendPrompt` / `sendAbort` / `sendUiResponse` 序列化为符合 `WsClientMessage` 的合法 JSON 帧；未连接时返回 `false`。

- [ ] **Step 2: 运行测试验证失败**

Run: `pnpm --filter @rspi/web test -- src/protocol`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `packages/web/src/protocol/rest.ts` 与 `packages/web/src/protocol/ws-client.ts`**

按上述接口实现：
- `rest.ts` 统一 `fetchJson` 封装，支持自定义 `fetch` 注入以便单测。
- `ws-client.ts` 管理重连定时器、20s 同步定时器与 `window` `online` / `document` `visibilitychange` 监听器；`close()` 时彻底清理所有定时器与事件监听器防止泄漏。

- [ ] **Step 4: 运行测试验证通过**

Run: `pnpm --filter @rspi/web test -- src/protocol`
Expected: PASS，全部 `rest.test.ts` 与 `ws-client.test.ts` 用例通过。

- [ ] **Step 5: 提交 Task 3**

```bash
git add packages/web/src/protocol
git commit -m "feat(web): add REST client and reconnecting WebSocket client"
```

---

### Task 4: 对话状态层（`chatStore` 与双向消息指纹对账）

**Files:**
- Create: `packages/web/src/stores/chat-store.ts`
- Test: `packages/web/src/stores/chat-store.test.ts`

**Interfaces:**
- Consumes: `@rspi/protocol`（`SessionEntry`, `JsonAgentSessionEvent`）。
- Produces (`src/stores/chat-store.ts`):
  - `export interface ToolCallState { id: string; name: string; args: Record<string, unknown>; argsText: string; status: "streaming_args" | "running" | "done" | "error"; partialResult?: unknown; result?: unknown; isError?: boolean; durationMs?: number; parentToolCallId?: string }`
  - `export type AssistantBlock = { type: "text"; text: string } | { type: "thinking"; thinking: string; redacted?: boolean } | { type: "toolCall"; toolCallId: string }`
  - `export type ChatItem = UserChatItem | AssistantChatItem | SystemNoticeItem`
  - `export interface ChatStoreState { items: ChatItem[]; toolCalls: Record<string, ToolCallState>; streamingMessageId: string | null; queue: { steering: string[]; followUp: string[] }; isCompacting: boolean; retryNotice: string | null; reset(): void; hydrateEntries(entries: SessionEntry[], leafId?: string | null): void; mergeHistory(entries: SessionEntry[], leafId?: string | null): void; applyEvent(event: JsonAgentSessionEvent): void }`
  - `export const useChatStore`

- [ ] **Step 1: 编写 `chat-store.test.ts` 失败测试（含 Review Focus #1、#4）**

覆盖以下关键场景：
1. **增量拼接与权威校正（Review Focus #4）**：
   - `message_start(assistant)` → 连续 `message_update`（`thinking_start`/`thinking_delta`、`text_start`/`text_delta`、`toolcall_start(id:"tc1", toolName:"bash")`/`toolcall_delta`、`toolcall_end`）在不含 `partial` 时正确按 `contentIndex` 拼出思考、正文与工具卡片；
   - `message_end` 以完整 `AssistantMessage`（含修正文本、usage、`stopReason`、`errorMessage`）覆盖收口并将 `isStreaming` 置 `false`。
2. **工具执行全生命周期**：
   - `tool_execution_start` → `tool_execution_update`（携带 `partialResult`）→ `tool_execution_end`（携带 `result`、`isError`、`durationMs`）实时更新 `toolCalls["tc1"]`；
   - 紧随其后的 `message_start/end(role: "toolResult")` 合并到 `toolCalls["tc1"]`，不新增孤立聊天气泡。
3. **审批挂起刷新双向去重（Review Focus #1）**：
   - 先 `hydrateEntries` 注入已持久化的 `[user(ts:100), assistant(ts:101, toolCall tc1)]`；
   - 再回放 WS `tail` 中的 `message_start`/`message_update`/`message_end`（同 `ts:100` user、同 `ts:101` + `tc1` assistant）与 `tool_execution_start(tc1)`；
   - 断言 `items.length === 2`（无重复用户/助手气泡）且 `toolCalls["tc1"].status === "running"`。
4. **缓冲溢出 `history` 回补去重**：
   - 先通过实时 `message_start`/`message_end` 产生一轮对话（此时无 `entry_appended`）；
   - 再收到 `mergeHistory` 下发对应的持久化 `SessionMessageEntry`；
   - 断言原地绑定 `entryId` 且 `items` 无重复项。
5. **队列、压缩与重试提示**：`queue_update` 更新 `queue`，`compaction_start`/`compaction_end` 与 `auto_retry_start`/`auto_retry_end` 正确维护状态与系统提示。

- [ ] **Step 2: 运行测试验证失败**

Run: `pnpm --filter @rspi/web test -- src/stores/chat-store.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `packages/web/src/stores/chat-store.ts`**

实现要点：
- `messageFingerprint(message)`：为 `user`、`assistant`、`bashExecution`、`custom` 生成稳定指纹；`assistant` 优先 `responseId`，次优先关联已存在的 `toolCall.id`，兜底 `timestamp`。
- 双向索引：`knownEntryIds`（按 `entry.id` 去重）+ `fingerprintToItemId` + `toolCallToAssistantItemId`。
- 历史解析：`SessionEntry` 中 `message` 转换并关联 `toolResult` 到 `toolCalls`；`compaction`、`branch_summary` 与 `display: true` 的 `custom_message` 渲染为 `SystemNoticeItem`；隐藏 `system` 与 `display: false` 的消息。
- 严格纯不可变更新（兼容 React selector 细粒度订阅）。

- [ ] **Step 4: 运行测试验证通过**

Run: `pnpm --filter @rspi/web test -- src/stores/chat-store.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交 Task 4**

```bash
git add packages/web/src/stores/chat-store.ts packages/web/src/stores/chat-store.test.ts
git commit -m "feat(web): implement chatStore with streaming splice and replay deduplication"
```

---

### Task 5: 交互、计划、资产与地图状态层（4 个领域 Store）

**Files:**
- Create: `packages/web/src/stores/ui-request-store.ts`
- Create: `packages/web/src/stores/plan-store.ts`
- Create: `packages/web/src/stores/asset-store.ts`
- Create: `packages/web/src/stores/map-store.ts`
- Test: `packages/web/src/stores/ui-request-store.test.ts`
- Test: `packages/web/src/stores/domain-stores.test.ts`

**Interfaces:**
- Consumes: `@rspi/protocol`（`WireUiRequest`, `InteractiveUiRequest`, `Plan`, `GeoAsset`, `RspiEntry`），`src/protocol/rest.ts`（`TaskSummary`, `TaskDetail`）。
- Produces (`src/stores/ui-request-store.ts`):
  - `export function isPlanConfirmation(request: InteractiveUiRequest, knownTaskIds?: Iterable<string>): boolean`
  - `export interface UiNotification { id: string; message: string; level: "info" | "warning" | "error"; createdAt: number }`
  - `export const useUiRequestStore`: `pendingDialogs`, `activeModalId`, `submittingIds`, `notifications`, `statuses`, `widgets`, `editorPrefill`, `receiveRequest(req: WireUiRequest)`, `resolveRequest(id: string)`, `dismissModal()`, `openModal(id: string)`, `setSubmitting(id: string, value: boolean)`, `pushNotification(message, level)`, `dismissNotification(id)`, `consumeEditorPrefill()`, `resetSessionState()`
- Produces (`src/stores/plan-store.ts`):
  - `export const usePlanStore`: `tasks`, `activeTaskId`, `plansByTaskId`, `reportsByTaskId`, `hydrateTasks(tasks: TaskSummary[])`, `setTaskDetail(detail: TaskDetail)`, `applyEntry(entry: SessionEntry)`, `setActiveTask(taskId: string | null)`, `reset()`
- Produces (`src/stores/asset-store.ts`):
  - `export const useAssetStore`: `assets`, `assetsById`, `selectedAssetId`, `filter`, `hydrateAssets(assets: GeoAsset[])`, `upsertAsset(asset: GeoAsset)`, `applyEntry(entry: SessionEntry)`, `selectAsset(assetId: string | null)`, `setFilter(patch)`, `reset()`
- Produces (`src/stores/map-store.ts`):
  - `export interface MapLayerItem { id: string; assetId?: string; name: string; kind: "raster" | "vector" | "view"; visible: boolean; opacity: number; order: number; viewMetadata?: unknown }`
  - `export const useMapStore`: `layers`, `basemap: "none" | "osm" | "tianditu"`, `focusBboxWgs84`, `upsertLayer`, `removeLayer`, `toggleLayer`, `setOpacity`, `reorderLayers`, `setBasemap`, `focusBbox`, `reset()`

- [ ] **Step 1: 编写 `ui-request-store.test.ts` 与 `domain-stores.test.ts` 失败测试（含 Review Focus #2）**

`ui-request-store.test.ts` 覆盖：
- 收到交互请求（`confirm`/`select`/`input`/`editor`）按到达顺序入队并自动置为 `activeModalId`；同 `id` 重连重发时去重但重新拉起 `activeModalId`；
- `dismissModal()` 清空 `activeModalId` 但保留 `pendingDialogs`（内联卡片可见），`openModal(id)` 可重新拉起；
- `resolveRequest(id)`（Review Focus #2）移除请求、清除 `submittingIds[id]`，若还有下一个挂起请求则自动切换 `activeModalId` 到下一条，否则置 `null`；
- `notify` / `setStatus`（`statusText === undefined` 清除）/ `setWidget` / `set_editor_text` 各自更新对应状态不污染 `pendingDialogs`；
- `isPlanConfirmation` 识别含 `taskId` 或“执行/修改/取消”选项的 `select` 请求，不误判普通 `select` 或 `confirm`。

`domain-stores.test.ts` 覆盖：
- `planStore` 从 REST `hydrateTasks` 初始化，并通过 `rspi-plan` / `rspi-task` / `rspi-report` 条目实时更新计划步骤与报告路径；
- `assetStore` 从 REST `hydrateAssets` 初始化，并通过 `rspi-asset` 条目按 `assetId` upsert 且不产生重复；
- `mapStore` 默认 `basemap === "none"`，支持图层添加、显隐、透明度、排序与 `focusBbox`。

- [ ] **Step 2: 运行测试验证失败**

Run: `pnpm --filter @rspi/web test -- src/stores/ui-request-store.test.ts src/stores/domain-stores.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 4 个领域 Zustand Store**

依次实现 `ui-request-store.ts`、`plan-store.ts`、`asset-store.ts`、`map-store.ts`。

- [ ] **Step 4: 运行测试验证通过**

Run: `pnpm --filter @rspi/web test -- src/stores/ui-request-store.test.ts src/stores/domain-stores.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交 Task 5**

```bash
git add packages/web/src/stores/ui-request-store.ts packages/web/src/stores/plan-store.ts packages/web/src/stores/asset-store.ts packages/web/src/stores/map-store.ts packages/web/src/stores/ui-request-store.test.ts packages/web/src/stores/domain-stores.test.ts
git commit -m "feat(web): implement uiRequest, plan, asset and map Zustand stores"
```

---

### Task 6: 统一事件路由器与会话状态层（`event-router.ts` & `session-store.ts`）

**Files:**
- Create: `packages/web/src/protocol/event-router.ts`
- Create: `packages/web/src/stores/session-store.ts`
- Test: `packages/web/src/stores/session-store.test.ts`

**Interfaces:**
- Consumes: `restApi`, `SessionWsClient`, `useChatStore`, `useUiRequestStore`, `usePlanStore`, `useAssetStore`, `useMapStore`。
- Produces (`src/protocol/event-router.ts`):
  - `export function dispatchServerMessage(sessionId: string, frame: WsServerMessage): void`
  - `export function replayCustomEntries(entries: readonly SessionEntry[]): void`
- Produces (`src/stores/session-store.ts`):
  - `export const useSessionStore`:
    - 状态：`projects`, `activeProjectId`, `sessions`, `activeSessionId`, `connectionStatus`, `lastSeq`, `lastEntryId`, `sessionState`, `mcpSummary`, `lastError`, `authRequired`, `initializing`
    - 行为：`bootstrap()`, `registerProject(rootPath, name?)`, `removeProject(projectId)`, `selectProject(projectId)`, `createSession(name?)`, `selectSession(sessionId)`, `resumeSession(sessionId?)`, `closeSession(sessionId)`, `refreshSessions()`, `reconnect()`, `sendPrompt(input)`, `abortRun()`, `respondUi(response)`, `compactSession(customInstructions?)`, `setModel(provider, modelId)`, `dispose()`

- [ ] **Step 1: 编写 `session-store.test.ts` 失败测试（含 Review Focus #3）**

使用注入/mock 的 `restApi` 与假 `WebSocket` 构造器覆盖：
1. **启动与 URL hash 刷新恢复**：URL hash 为 `#/projects/p1/sessions/s1` 且 `s1.state.status === "running"`（含 `pendingUiCount: 1`）时，`bootstrap()` 先 REST 初始化项目/会话/条目/资产/任务，再以 `lastSeq=0&lastEntryId=<末条id>` 建连 WS；收到服务端重放的 `ui_request` 后 `uiRequestStore.pendingDialogs` 自动恢复该审批。
2. **冷会话惰性只读浏览与自动唤醒（Review Focus #3）**：
   - `selectSession("s-cold")`（`state.status === "reclaimed"`）只拉取 REST 历史、将 `connectionStatus` 置为 `"dormant"`，**不调用 `openSession` 也不建立 WS**；
   - 此时调用 `sendPrompt({ text: "hello" })` 自动先调用 `openSession("s-cold")` → 建连 WS → 连接打开后发送该 prompt。
3. **503 会话池上限优雅降级（Review Focus #3）**：
   - `openSession` 抛出 `ApiError(503, "活动会话已达上限")` 时，不创建 WS、保持 `"dormant"` 只读状态、设置 `lastError` 并推警告通知。
4. **事件路由协同**：
   - `session_state` 同时更新 `sessionState` 与侧栏 `sessions` 列表中对应项的 `state`（含 `pendingUiCount`）；
   - `session_info_changed` 同步更新侧栏会话名称；
   - `entry_appended` 更新 `lastEntryId` 并同步 `rspi-plan`/`rspi-asset` 到领域 store；
   - `command_error` 写入 `lastError` 与错误 toast；
   - `session_state { status: "reclaimed" }` 停止 WS 自动重连。

- [ ] **Step 2: 运行测试验证失败**

Run: `pnpm --filter @rspi/web test -- src/stores/session-store.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `packages/web/src/protocol/event-router.ts` 与 `packages/web/src/stores/session-store.ts`**

关键实现细节：
- `session-store.ts` 支持 `configureSessionTransport({ api, WebSocketImpl })` 便于测试注入且默认使用真实 `restApi` 与全局 `WebSocket`；
- 切换会话时维护单调递增 `switchToken`，丢弃过期的异步 REST 返回，防止快速切会话造成状态串扰；
- `bootstrap()` 并发发起非阻塞的 `getMcpSettings()`（失败静默降级为 `null`，不阻塞主链路）；
- 选中项目/会话时更新 `window.location.hash = #/projects/${pid}/sessions/${sid}` 并写入 `localStorage` 键 `rspi.web.selection`；
- 在活动连接期间每 15s（以及收到 `ui_resolved` / `agent_settled` 后）轻量刷新项目会话列表以同步其他会话的运行态和 `pendingUiCount`。

- [ ] **Step 4: 运行测试验证通过**

Run: `pnpm --filter @rspi/web test -- src/stores/session-store.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交 Task 6**

```bash
git add packages/web/src/protocol/event-router.ts packages/web/src/stores/session-store.ts packages/web/src/stores/session-store.test.ts
git commit -m "feat(web): add WS event router and sessionStore lifecycle orchestration"
```

---

### Task 7: 对话流、工具卡片渲染器注册表与输入框（`src/chat/`）

**Files:**
- Create: `packages/web/src/chat/tool-registry.tsx`
- Create: `packages/web/src/chat/default-tool-card.tsx`
- Create: `packages/web/src/chat/message-list.tsx`
- Create: `packages/web/src/chat/composer.tsx`
- Test: `packages/web/src/chat/chat.test.tsx`

**Interfaces:**
- Consumes: `useChatStore`, `useSessionStore`, `useUiRequestStore`, `src/components/ui/*`。
- Produces (`src/chat/tool-registry.tsx`):
  - `export interface ToolCardProps { toolCall: ToolCallState; onOpenAsset?: (assetId: string) => void }`
  - `export type ToolCardMatcher = string | RegExp | ((toolName: string) => boolean)`
  - `export function registerToolCard(matcher: ToolCardMatcher, renderer: ComponentType<ToolCardProps>): () => void`
  - `export function getToolCardRenderer(toolName: string): ComponentType<ToolCardProps>`
  - `export function ToolCardHost(props: ToolCardProps): JSX.Element`
- Produces: `DefaultToolCard`, `MessageList`, `Composer`。

- [ ] **Step 1: 编写 `chat.test.tsx` 失败测试**

覆盖：
1. **工具卡片注册表**：未注册工具名回退到 `DefaultToolCard`（默认折叠，点击展开可见参数 JSON、流式进度文本与最终结果/错误徽章）；注册精确名称与前缀正则（如 `/^mcp__/`）时命中自定义渲染器，注销后恢复默认卡片。
2. **消息流渲染**：渲染用户消息、流式助手文本（带光标指示）、可折叠思考块、内嵌工具卡片与系统压缩/重试提示。
3. **输入框状态机**：
   - 空闲态点击发送或按 Enter 调用 `onSend({ text })`，Shift+Enter 仅换行不发送；
   - 运行态（`isRunning: true`）同时展示「插话」「排队」「中止」按钮，分别触发 `onSend({ text, mode: "steer" })`、`onSend({ text, mode: "followUp" })` 与 `onAbort()`；
   - 展示 `queue.steering` / `queue.followUp` 排队条，并消费 `uiRequestStore.editorPrefill` 写入输入框。

- [ ] **Step 2: 运行测试验证失败**

Run: `pnpm --filter @rspi/web test -- src/chat/chat.test.tsx`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `tool-registry.tsx`、`default-tool-card.tsx`、`message-list.tsx` 与 `composer.tsx`**

实现要点：
- `DefaultToolCard` 使用 shadcn/ui `Collapsible`，默认收起（`defaultOpen={false}`），头部展示工具名、状态 Badge、简短参数预览（首个键值或命令摘要）与耗时（如 `120ms`）；展开后展示格式化的参数 JSON、流式 `partialResult` 与结果文本/内嵌图片预览。
- `MessageList` 在滚动容器底部跟踪 `isNearBottom`，仅在接近底部时随流式输出自动滚动，用户上翻时显示“回到底部”按钮；底部插槽接收 `children` 供内联审批/计划卡片挂载。
- `Composer` 支持 `@assetId` 附件芯片（可移除）、快捷斜杠命令按钮（`/plan`、`/todos`）、Enter 发送 / Shift+Enter 换行、以及冷会话提示（“发送消息将自动恢复会话”）。

- [ ] **Step 4: 运行测试验证通过**

Run: `pnpm --filter @rspi/web test -- src/chat/chat.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交 Task 7**

```bash
git add packages/web/src/chat
git commit -m "feat(web): add streaming chat list, tool card registry and steer/followUp composer"
```

---

### Task 8: 审批确认与计划确认组件（内联卡片 + 弹窗，`src/dialogs/`）

**Files:**
- Create: `packages/web/src/dialogs/plan-confirm-card.tsx`
- Create: `packages/web/src/dialogs/inline-ui-request.tsx`
- Create: `packages/web/src/dialogs/ui-request-modal.tsx`
- Test: `packages/web/src/dialogs/dialogs.test.tsx`

**Interfaces:**
- Consumes: `useUiRequestStore`, `isPlanConfirmation`, `usePlanStore`, `useSessionStore`（`respondUi`）, `src/components/ui/*`。
- Produces:
  - `PlanConfirmBody`（展示匹配的 `Plan` 目标、输入资产、步骤列表、执行者与依赖关系 + 选项按钮）
  - `InlineUiRequestList`（在对话流底部渲染全部 `pendingDialogs` 内联卡片，支持直接答复与点击「弹窗查看」）
  - `UiRequestModal`（基于 Radix Dialog 渲染当前 `activeModalId` 对应请求，支持「暂退弹窗查看上下文」而不取消审批）

- [ ] **Step 1: 编写 `dialogs.test.tsx` 失败测试（含 Review Focus #2）**

覆盖：
1. **权限审批（`confirm`）**：收到 `confirm`（如 `bash` 命令审批）时，同时渲染内联卡片与弹窗；点击「允许」发送 `{ type: "extension_ui_response", id, confirmed: true }` 并立即置为提交中禁用态防重复点击；点击「拒绝」发送 `confirmed: false`。
2. **计划确认（`select` + `planStore`）**：在 `planStore` 预置草稿计划后收到带 `taskId` 或“执行/修改/取消”选项的 `select`，渲染目标与步骤清单；点击「执行」发送 `{ type: "extension_ui_response", id, value: "执行" }`。
3. **通用 `input` / `editor`**：输入文本后提交发送 `{ type: "extension_ui_response", id, value }`，点击取消发送 `{ cancelled: true }`。
4. **暂退弹窗、重连重弹与 `ui_resolved` 同步（Review Focus #2）**：
   - 点击弹窗关闭/“查看对话”仅关闭模态框，内联卡片保留且不发送取消响应；
   - 重连再次 `receiveRequest(sameReq)` 时弹窗自动重新弹出；
   - 收到 `resolveRequest(id)` 后弹窗与内联卡片同步消失。

- [ ] **Step 2: 运行测试验证失败**

Run: `pnpm --filter @rspi/web test -- src/dialogs/dialogs.test.tsx`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `plan-confirm-card.tsx`、`inline-ui-request.tsx` 与 `ui-request-modal.tsx`**

实现要点：
- 抽离共享交互表单体，避免内联卡片与模态弹窗重复逻辑；
- 计划确认查找逻辑：先从 `request.title` 提取已知 `taskId` 匹配 `plansByTaskId`，兜底取 `activeTaskId` 对应的草稿计划；即使尚未收到 `rspi-plan` 条目也能清晰渲染标题与选项按钮。

- [ ] **Step 4: 运行测试验证通过**

Run: `pnpm --filter @rspi/web test -- src/dialogs/dialogs.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交 Task 8**

```bash
git add packages/web/src/dialogs
git commit -m "feat(web): add inline and modal approval and plan confirmation dialogs"
```

---

### Task 9: 三栏应用骨架、工作面板 Tab 容器、底部状态栏与入口装配（`src/app/`）

**Files:**
- Create: `packages/web/src/app/session-sidebar.tsx`
- Create: `packages/web/src/app/chat-pane.tsx`
- Create: `packages/web/src/app/workspace-panel.tsx`
- Create: `packages/web/src/app/status-bar.tsx`
- Create: `packages/web/src/app/toast-host.tsx`
- Create: `packages/web/src/app/app.tsx`
- Modify: `packages/web/src/main.tsx`
- Test: `packages/web/src/app/app.test.tsx`

**Interfaces:**
- Consumes: 全部 6 个 Zustand store、`src/chat/*`、`src/dialogs/*`、`src/components/ui/*`。
- Produces:
  - `App` 完整三栏工作台 + 底部状态栏 + 弹窗/Toast 容器；
  - 右侧 `WorkspacePanel` 6 个标准 Tab（`map` 地图、`plan` 计划、`assets` 资产、`files` 文件、`report` 报告、`settings` 设置），阶段 2 绑定 `planStore`/`assetStore`/`mapStore` 实时展示摘要计数与占位提示。

- [ ] **Step 1: 编写 `app.test.tsx` 失败测试**

覆盖：
1. **三栏结构与状态栏**：渲染左侧栏（项目切换、登记项目入口、会话列表、新建会话）、中间对话区（消息流 + 输入框）、右侧工作面板 6 个 Tab（切换 Tab 正常显示对应面板摘要）与底部状态栏（模型、上下文占比、累计 token、MCP 状态、连接态）。
2. **跨会话待审批徽章**：侧栏中某非当前会话的 `state.pendingUiCount === 2` 时，渲染醒目的 `待审批 2` 标识；点击新建会话与登记项目表单正确触发对应 store 动作。
3. **挂起审批暂退横幅**：当 `pendingDialogs.length > 0` 且 `activeModalId === null` 时，对话区顶部显示「有待处理的审批/确认」横幅，点击可重新打开弹窗。
4. **鉴权提示**：`authRequired === true` 时显示通过 `/?token=...` 登录的清晰指引。

- [ ] **Step 2: 运行测试验证失败**

Run: `pnpm --filter @rspi/web test -- src/app/app.test.tsx`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现三栏骨架组件与 `src/main.tsx`**

实现要点：
- `SessionSidebar`：项目选择下拉 + 「登记项目」Dialog（绝对路径必填、名称可选）+ 项目移除；会话列表按更新时间展示、标识运行态绿点、待审批琥珀色徽章（当前会话取 `Math.max(state.pendingUiCount ?? 0, pendingDialogs.length)`）、以及活动会话「关闭进程」按钮。
- `ChatPane`：顶部显示会话名、连接状态 Badge（已连接/重连中/已休眠/已断开）、冷会话「恢复会话」或断线「重连」按钮、压缩上下文按钮；主区组合 `MessageList` + `InlineUiRequestList` + `Composer`。
- `WorkspacePanel`：可收起/展开的右侧 6 Tab 容器，各 Tab 清晰呈现实时 store 状态（如计划步骤列表、资产清单摘要、地图图层数与底图设置）并注明阶段 3 扩展入口。
- `StatusBar`：等宽数值展示 `provider/modelId`、上下文使用率、累计 token（`in/out/total`）、MCP 在线概况、扩展 `statuses` 与运行状态。
- `main.tsx`：挂载 `<StrictMode><App /></StrictMode>` 并导入 `./styles/globals.css`。

- [ ] **Step 4: 运行测试、类型检查与生产构建验证通过**

Run: `pnpm typecheck && pnpm build && pnpm test`
Expected: 全部测试通过、构建生成 `packages/web/dist/index.html` 及静态资源、零类型报错。

- [ ] **Step 5: 提交 Task 9**

```bash
git add packages/web/src/app packages/web/src/main.tsx
git commit -m "feat(web): assemble three-column workbench layout and status bar"
```

---

### Task 10: 全量门禁复核与真实浏览器端到端验收

**Files:**
- Temporary E2E harness script in `<artifactDir>/scratch/stage2-e2e.mjs`（不提交到仓库）

- [ ] **Step 1: 准备离线确定性 E2E 验收环境**

编写临时启动脚本（置于会话 scratch 目录，不污染仓库）：
1. 启动本地 Mock OpenAI-Compatible SSE 服务（`127.0.0.1:0`）：
   - 第一次请求：分片流式返回中文思考/正文文本，并发起真实 Pi 内置 `bash` 工具调用（如 `{ command: "echo rspi-stage2-ok" }`）；
   - 第二次请求（收到工具结果后）：分片流式返回包含工具输出与结论的最终回复。
2. 创建临时隔离 `agentDir` 与工作区目录 `workspace`：
   - 写入 `agentDir/models.json` 指向本地 Mock SSE；
   - 写入 `agentDir/settings.json` 将默认模型设为该 Mock 模型；
   - 写入 `agentDir/extensions/test-approval.ts`，在 `tool_call` 拦截 `bash`/`write` 并调用 `ctx.ui.confirm("审批确认", ...)`（未确认则 `{ block: true, reason: "用户拒绝执行" }`）。
3. 启动真实 `rspi web` 服务（托管 `packages/web/dist`），同时可选验证 Vite dev server 经 `/api` 与 `/ws` 代理转发该服务无 403。

- [ ] **Step 2: 真实浏览器端到端验收（通过 browser subagent）**

在 Chrome 中依次验证并确认页面视觉与交互：
1. 打开 Web 界面，登记临时工作区项目并新建会话；
2. 输入消息发起对话，观察流式文本实时增量输出与折叠工具卡片出现；
3. 触发 `bash` 审批，验证审批弹窗、对话内联卡片、以及左侧栏「待审批 1」标识同时出现；
4. **刷新浏览器页面**，验证自动回到同一会话、历史消息完整且无重复气泡、挂起审批弹窗与侧栏待审批标识自动恢复；
5. 点击「允许」确认执行，验证弹窗与内联卡片立即消失、工具卡片变为完成状态并展示 `rspi-stage2-ok`、最终流式回复完整收口、底部状态栏显示模型与 token 用量。
6. 抽检 Vite 开发服务器（`pnpm --filter @rspi/web exec vite --port 5173` 代理到该后端）打开页面，确认 `/api/projects` 与 `/ws/sessions/:id` 正常通信无 403。

- [ ] **Step 3: 清理临时服务并运行最终全量门禁**

停止临时 E2E 服务与 Vite dev server，运行最终新鲜验证：
Run: `pnpm typecheck && pnpm build && pnpm test && git status -s`
Expected: 全部命令退出码 0、0 失败、工作区干净无临时文件残留。

---

## Self-Review Check

- **Spec coverage:** 设计文档 §5.1–§5.7 与 §6 的每一项（`pendingUiCount`、依赖与 Vite 代理、REST/WS 通信层、6 个 Zustand store、双向对账、冷会话惰性只读与 503 降级、工具卡片注册表与默认折叠卡片、steer/followUp/abort 输入框、内联 + 弹窗审批与计划确认、三栏布局 + 6 Tab 容器 + 状态栏、浏览器端到端验收）均映射到 Task 1–10。
- **Step scan:** 每个任务均遵循 TDD Red → Green → Verify → Commit，步骤明确且无模糊占位。
- **Type consistency:** `SessionState.pendingUiCount`、`SessionListItem`、`InteractiveUiRequest`、`ToolCallState`、`WsConnectionStatus`、`TaskSummary`/`TaskDetail` 在全部 10 个任务中命名与签名一致。
- **Review Focus:** 5 类隐含失败模式已全部钉入对应任务的单元测试（Task 2、3、4、5、6、8）。
