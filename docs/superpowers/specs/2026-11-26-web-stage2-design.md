# RSPi 阶段 2：Web 前端实现设计（`packages/web`）

> 日期：2026-11-26
> 依据：[docs/architecture.md](../../architecture.md)（M14 / M15）与阶段 2 需求
> 范围：`packages/web` 完整底座与对话主链路 + `packages/protocol` / `packages/server` 极小向后兼容扩展（方案 A）

---

## 1. 意图与背景

阶段 1 已完成 `packages/server`（Hono REST + WebSocket 网关 + `RpcClient` 会话池 + 断线游标恢复 + 挂起审批同步）。阶段 2 目标是建设 `packages/web` 前端主链路，使用户可以在浏览器中完成：

- 项目登记与切换、会话新建/恢复/关闭、查看各会话运行与待审批状态；
- 发起流式对话（增量文本/思考/工具调用实时呈现并由最终消息校正）、运行中插话（`steer`）/ 排队（`followUp`）/ 中止（`abort`）；
- 折叠查看工具执行参数、流式进度与结果，并为阶段 3 各类遥感专用卡片预留注册机制；
- 通过内联卡片与弹窗处理权限审批（`confirm`）与计划确认（`select`），并在多标签页协同、断线重连或刷新页面后自动恢复历史与挂起审批。

---

## 2. 目标、非目标与反目标

### 目标
1. 安装 `packages/web` 依赖（`react`、`react-dom`、`@vitejs/plugin-react`、`tailwindcss`、`@tailwindcss/vite`、shadcn/ui 所需 Radix/Lucide/工具库、`zustand`、`ol`、`proj4`）并配置 `vite.config.ts`（`/api`、`/ws` 代理到本地 Hono 端口 `8765`）。
2. 按方案 A 在 `packages/protocol` 与 `packages/server` 增加 `SessionState.pendingUiCount?: number`，使侧栏对全部会话（含非当前会话及刷新后）准确展示待审批标识。
3. 实现自底向上的通信层（`src/protocol/`）与 6 个 Zustand store（`src/stores/`）：首次进入用 REST 初始化，运行中统一由 WS 事件驱动更新。
4. 实现三栏应用骨架 + 底部状态栏（`src/app/`）、流式对话与工具卡片渲染器注册表（`src/chat/`）、审批与计划确认内联卡片及弹窗（`src/dialogs/`）。
5. 通过单元测试、组件测试与真实浏览器端到端验收（发起对话 → 流式输出 → 触发 bash/write 审批 → 刷新页面恢复历史与挂起审批 → 点击确认继续执行）。

### 非目标（阶段 3 实现）
- 不实现右侧具体业务面板完整功能（OpenLayers 地图画布渲染、计划 DAG 图、资产账本表格、文件树/拖拽上传 UI、报告 Markdown 渲染器、设置表单），阶段 2 仅实现工作面板 Tab 容器与绑定 store 的状态摘要占位。
- 不实现专用工具卡片（`geo_view`/`geo_inspect`/`dispatch`/`plan_*`/`asset_stage`/`mcp__*`），阶段 2 仅实现渲染器注册表与默认折叠卡片。
- 不实现正式的 `packages/extensions/permission` 与 `packages/extensions/plan`（正式扩展属独立阶段）；阶段 2 浏览器端到端验收通过临时测试扩展触发真实 Pi `bash`/`write` 审批。

### 反目标
- 禁止前端向 `/ws/sessions/:id` 发送后端 `gateway.ts` 未定义的自定义 `ping` 帧（会触发 `command_error`）。
- 禁止 Vite 代理设置 `changeOrigin: true`（会破坏 `packages/server/src/security.ts` 的 `Origin === url.origin` 同源校验导致 403）。
- 禁止前端依赖 `message_update.partial`（Pi 1.6.1 RPC 线缆已移除 `partial`，必须基于 `message_start` + `message_update` 增量拼接并由 `message_end` 校正）。
- 禁止修改 Pi 依赖精确锁定版本（`1.6.1`）或破坏现有 `pnpm build` / `pnpm typecheck` / `pnpm test`。

---

## 3. 工程约束

- 遵循仓库规范：ESM、TypeScript `strict`、`verbatimModuleSyntax: true`、`kebab-case` 文件名、`PascalCase` 类型名、2 空格缩进。
- `packages/web/dist/` 为生产构建目录，由 `packages/server` 托管静态资源与 SPA 回退；`packages/web/index.html` 入口切换为 `/src/main.tsx`。
- 后端鉴权兼容：所有 REST 请求携带 `credentials: "same-origin"`；遇到 401 时前端展示清晰鉴权提示（引导通过 `/?token=...` 登录换取 `HttpOnly` cookie）。
- 测试环境隔离：根目录 `pnpm test` 运行全仓库 Vitest；`packages/web` 的 DOM/组件测试需使用 `jsdom` 环境，且不影响其余 Node 包测试。
- 刷新恢复锚点：当前 `projectId` 与 `sessionId` 同步写入 URL hash（`#/projects/:pid/sessions/:sid`）并以 `localStorage` 兜底；刷新页面后自动回到同一项目与会话并触发历史与挂起审批恢复。

---

## 4. 方案对比与决策

| 方案 | 内容 | 权衡 | 结果 |
|---|---|---|---|
| **方案 A** | 在 `SessionState` 增加向后兼容的可选字段 `pendingUiCount?: number` 并在 `LiveSession` 实时同步；浏览器端到端验收通过临时测试扩展驱动真实 `rspi web` 审批流 | 跨包改动约 15 行（全量单测覆盖），侧栏对所有会话（含非活动会话与刷新后）的待审批标识完整准确，验收完全闭环 | **已选定** |
| **方案 B** | 严格仅改动 `packages/web`，不改动 `protocol`/`server` | 改动面更窄，但刷新后或未连接的其他会话无法得知挂起审批，侧栏待审批标识不完整 | 未采纳 |

---

## 5. 架构与模块设计

### 5.1 跨包极小扩展（方案 A）

1. **`packages/protocol/src/index.ts`**
   - `SessionState` 新增可选字段：`pendingUiCount?: number`（挂起交互对话框总数，不含单向通知）。
   - 导出 `SessionListItem = SessionSummary & { state: SessionState }`，对齐 `GET /api/projects/:pid/sessions` 与 `GET/POST /api/sessions/:sid` 实际返回体。
2. **`packages/server/src/sessions/live-session.ts`**
   - 在 `LiveSession` 增加私有方法 `syncPendingCount()`：当 `this.current.pendingUiCount !== this.pending.size`（且非 `reclaimed`）时，更新 `this.current = { ...this.current, pendingUiCount: this.pending.size }` 并 `this.publish({ type: "session_state", state: this.current })`。
   - 在三处触发：
     - `ingest()` 中 `isDialog(event)` 入队 `this.pending.set(...)` 后；
     - `resolveDialog()` 中 `this.pending.delete(id)` 成功后；
     - `markClosed()` 中将 `pendingUiCount` 归 `0`（随 `reclaimed` 状态一起广播）。
   - 现有 `setRunning()` 与 `refreshMetrics()` 均展开 `...this.current`，天然保留 `pendingUiCount`。

### 5.2 前端工程与代理（`packages/web`）

- **依赖安装**：
  - `dependencies`：`react`、`react-dom`、`zustand`、`ol`、`proj4`、`lucide-react`、`class-variance-authority`、`clsx`、`tailwind-merge`、`@radix-ui/react-dialog`、`@radix-ui/react-tabs`、`@radix-ui/react-scroll-area`、`@radix-ui/react-select`、`@radix-ui/react-collapsible`、`@radix-ui/react-slot`
  - `devDependencies`：`@vitejs/plugin-react`、`tailwindcss`、`@tailwindcss/vite`、`@types/react`、`@types/react-dom`、`@types/proj4`、`jsdom`、`@testing-library/react`、`@testing-library/user-event`、`@testing-library/jest-dom`
- **`packages/web/vite.config.ts`**：
  - 插件：`react()`、`tailwindcss()`；路径别名 `@` → `./src`。
  - 开发代理目标：`process.env.RSPI_WEB_TARGET ?? "http://127.0.0.1:8765"`。
  - `/api`：`{ target, changeOrigin: false }`
  - `/ws`：`{ target, ws: true, changeOrigin: false }`（保留原始 `Host` 头以匹配浏览器 `Origin` 头，通过 `security.ts` 同源检查）。

### 5.3 通信层（`packages/web/src/protocol/`）

1. **`rest.ts`（REST 客户端）**
   - 统一 `requestJson<T>()`：带 `credentials: "same-origin"`，失败时解析 `{ error }` 并抛出 `ApiError(status, message)`。
   - 封装接口：
     - 项目：`listProjects()`、`registerProject(rootPath, name?)`、`removeProject(projectId)`
     - 会话：`listSessions(projectId)`、`createSession(projectId, name?)`、`getSession(sessionId)`、`openSession(sessionId)`、`closeSession(sessionId)`、`getSessionEntries(sessionId, since?)`
     - 账本与任务：`listAssets(projectId, filters?)`、`listTasks(projectId, status?)`、`getTask(projectId, taskId)`
     - 设置摘要：`getModelSettings()`、`getMcpSettings()`（状态栏展示用，支持超时/失败静默降级）
2. **`ws-client.ts`（WebSocket 客户端）**
   - 类 `SessionWsClient`，管理单个活动会话连接：
     - URL 构造：基于当前 `location.protocol`（`https:` → `wss:`，否则 `ws:`）与 `location.host`，连接 `/ws/sessions/:sid`，按需附加 `lastSeq` 与 `lastEntryId` 查询参数（由回调 `getCursor()` 在每次连接/重连时动态读取最新游标）。
     - 自动重连：连接异常断开且未被主动 `close()`、未收到 `status === "reclaimed"` 时，按指数退避（1s → 2s → 4s → 8s → 最大 15s）自动重连；提供 `reconnectNow()` 供手动触发。
     - 心跳与状态同步：不向 WS 发送非法帧；维持每 20s 一次及 `window` `online` / `document` `visibilitychange(visible)` 时的轻量状态同步（调用 `onSync()`，通过 `GET /api/sessions/:sid` 核对状态并在断线时立即重连）。
     - 发送接口：`send(message: WsClientMessage): boolean`，以及语义化快捷方法 `sendPrompt(...)`、`sendAbort()`、`sendUiResponse(...)`、`sendSetModel(...)`、`sendCompact(...)`。
     - 可测试性：支持注入 `WebSocket` 构造器与调度器参数。
3. **`event-router.ts`（统一事件分发器）**
   - 单一入口 `dispatchServerMessage(sessionId, message: WsServerMessage)`，避免 6 个 store 之间循环依赖：
     - `history`：更新 `sessionStore` 的 `lastSeq` 与 `lastEntryId`（取 `entries` 末条 ID）；幂等合并 `entries` 至 `chatStore`（见 5.4 双向对账规则）；扫描其中的 `rspi-plan`/`rspi-task`/`rspi-asset`/`rspi-report` 更新 `planStore`、`assetStore`。
     - `event`：更新 `sessionStore.lastSeq = frame.seq`；若 `payload.type === "entry_appended"` 则更新 `lastEntryId` 并同步 `rspi-*`；若 `payload.type === "session_info_changed"` 则同步更新 `sessionStore` 中当前会话名称；将消息、工具、队列、压缩、重试、运行起止事件交由 `chatStore` 与 `sessionStore` 处理。
     - `session_state`：更新 `sessionStore` 当前会话 `sessionState` 与会话列表对应条目的 `state`；若为 `reclaimed` 则标记连接终止并不再自动重连。
     - `ui_request`：交由 `uiRequestStore.receiveRequest(request)`；若是交互对话框且尚未答复，自动设为当前弹出对话框。
     - `ui_resolved`：交由 `uiRequestStore.resolveRequest(id)`，立即移除内联卡片并关闭对应弹窗。
     - `command_error`：写入 `sessionStore.lastError` 并向 `uiRequestStore` 推一条错误通知。

### 5.4 六个 Zustand Store（`packages/web/src/stores/`）

1. **`session-store.ts`（`useSessionStore`）**
   - 状态：`projects`、`activeProjectId`、`sessions`（`SessionListItem[]`）、`activeSessionId`、`connectionStatus`（`"idle" | "dormant" | "connecting" | "connected" | "reconnecting" | "closed"`）、`lastSeq`、`lastEntryId`、`sessionState`（`SessionState | null`）、`mcpSummary`（`{ online: number; total: number; errorCount: number } | null`）、`lastError`、`authRequired`。
   - 行为：REST 初始化项目与会话列表、登记/删除项目、新建/切换/恢复/关闭会话、同步 URL hash 与 `localStorage`、维护活动 `SessionWsClient` 生命周期、定期刷新项目会话列表（使侧栏其他会话的运行态与 `pendingUiCount` 保持更新）。
   - **冷/热会话生命周期与 `maxSessions=4` 池上限处理**（实现决策）：
     1. **活动会话（`status === "running" | "idle"`）**：选中或页面刷新进入时，先 REST 拉取 `getSessionEntries(sid)` 灌入历史，再直接连接 WS（保证流式输出与挂起审批自动恢复）。
     2. **冷会话（`status === "reclaimed"`）采用惰性只读浏览**：选中时仅走 REST `getSessionEntries(sid)` 展示历史，状态置为 `"dormant"`，**不消耗 RPC 进程池槽位**；顶部显示「已休眠（只读）」与「恢复会话」按钮，但输入框保持可用——用户点击「恢复会话」或直接发送消息时，自动先调用 `POST /api/sessions/:sid` 预检激活，成功后建连 WS 并发送消息。
     3. **新建会话**：调用 `POST /api/projects/:pid/sessions` 后立即经 `POST /api/sessions/:sid` 激活并建连 WS。
     4. **503 池上限优雅降级**：激活前始终先走 `POST /api/sessions/:sid` 预检，若返回 `503`（已达 `maxSessions=4` 上限），保持只读浏览并给出明确提示（引导关闭侧栏中其他空闲活动会话），避免浏览器 WS 只收到 1006 陷入重连死循环。
     5. **关闭进程**：点击侧栏「关闭进程」调用 `DELETE /api/sessions/:sid`，断开 WS 停止重连，保持当前历史只读可见（再次发送或点「恢复会话」即可重新拉起）。
   - **冷启动 + 刷新恢复的 WS 游标协议**：
     1. REST 初始化 `getSessionEntries(sid)` 后记录 `lastEntryId = entries.at(-1)?.id ?? null`。
     2. 首次连接 WS：若已有 `lastEntryId`，携带 `lastSeq=0&lastEntryId=<lastEntryId>`（触发服务端 `history` 分支：仅补发新增持久化条目 + 本轮尚未 `agent_settled` 的尾部实时事件 + 全部挂起 `ui_request`）；空会话无参直连。
     3. 断线重连携带最新 `lastSeq` 与 `lastEntryId`，由服务端自动按环形缓冲增量补发或走 `history` 补齐。
2. **`chat-store.ts`（`useChatStore`）**
   - 数据模型：
     - `items: ChatItem[]`（按时间线顺序）：`user`、`assistant`（含 `blocks`: `text` / `thinking` / `toolCallRef`、`stopReason`、`errorMessage`、`model`、`usage`、`isStreaming`、`entryId?`、`fingerprint`）、`systemNotice`（压缩摘要、分支摘要、自定义展示消息、重试提示）。
     - `toolCalls: Record<string, ToolCallState>`：按 `toolCallId` 聚合工具调用完整生命周期（`id`、`name`、`args`、`argsText` 流式缓冲、`status: "streaming_args" | "running" | "done" | "error"`、`partialResult`、`result`、`isError`、`durationMs`、`parentToolCallId`）。
     - `knownEntryIds: Set<string>` 与 `fingerprintToItemId: Record<string, string>`：实现 **REST 历史、WS `history` 帧与实时/尾部 `message_*` 回放的双向幂等对账**（严格保持方案 A 不扩大服务端改动）。
     - `streamingMessageId: string | null`：当前正在流式拼接的助手消息指针。
     - `queue: { steering: string[]; followUp: string[] }`：来自 `queue_update`。
   - **双向幂等对账规则**（解决 Pi 1.6.1 在 `message_end` 即持久化但不发普通消息 `entry_appended`，导致审批挂起刷新或缓冲溢出重连时 `history` 与 `tail` 消息重叠的问题）：
     - 为每条 `AgentMessage` 计算稳定指纹 `messageFingerprint(msg)`：
       - `toolResult`：按 `toolCallId` 直接合并回 `toolCalls[toolCallId]`，不产生独立聊天气泡；
       - `user`：`user:${timestamp}:${normalizedTextAndImageSignature}`；
       - `assistant`：优先 `assistant:resp:${responseId}`，其次按其包含的 `toolCall.id` 匹配已有项，兜底 `assistant:ts:${timestamp}`；
       - `custom` / `bashExecution`：`${role}:${timestamp}:${customTypeOrCommand}`。
     - **持久化 → 实时对账**（`hydrateEntries` / `history`）：跳过已在 `knownEntryIds` 中的条目；对未记录的 `message` 条目，若 `fingerprint` 命中已存在的实时消息项，则原地升级该项（绑定 `entryId` 与权威内容）而非追加重复消息。
     - **实时/尾部回放 → 持久化对账**（`message_start` / `message_end`）：若事件消息的 `fingerprint`（或 `toolCall.id`）命中已由 REST/`history` 渲染的持久化消息项，则将 `streamingMessageId` 指向该既有项并原地更新/校正，避免审批挂起刷新后出现重复的用户/助手气泡。
     - `tool_execution_start` / `tool_execution_update` / `tool_execution_end` 统一按 `toolCallId` 幂等覆盖 `toolCalls[toolCallId]`。
   - 增量拼接与校正规则：
     - `message_start`：针对 `user` / `assistant` 对账既有项或创建新消息项（忽略非展示 `system`；`toolResult` 合并回 `toolCalls[toolCallId]`）。
     - `message_update`：根据 `assistantMessageEvent.type` 按 `contentIndex` 更新当前流式助手消息：
       - `text_start` / `text_delta` / `text_end`
       - `thinking_start` / `thinking_delta` / `thinking_end`
       - `toolcall_start`（创建 `toolCallRef` 与 `toolCalls[id]`）/ `toolcall_delta`（追加 `argsText`）/ `toolcall_end`（写入解析后的 `toolCall.arguments`）
     - `message_end`：使用权威完整 `event.message` 替换/校正对应消息（覆盖文本、思考、工具调用列表、usage、stopReason、errorMessage，并将 `isStreaming` 置 `false`）。
     - `tool_execution_start` / `tool_execution_update` / `tool_execution_end`：实时更新 `toolCalls[toolCallId]` 的运行态、`partialResult`、最终 `result`、`isError` 与 `durationMs`。
3. **`ui-request-store.ts`（`useUiRequestStore`）**
   - 状态：
     - `pendingDialogs: InteractiveUiRequest[]`（保持到达顺序、按 `id` 去重，涵盖 `confirm`/`select`/`input`/`editor`）；
     - `activeModalId: string | null`（当前弹窗展示的请求 ID；允许用户暂退弹窗回看对话，同时内联卡片保留并支持重新唤起；新请求到达或重连重放时自动设为活动弹窗）；
     - `submittingIds: Record<string, boolean>`（防重复提交）；
     - `notifications: UiNotification[]`（`notify` 与 `command_error` toast 队列）；
     - `statuses: Record<string, string>`（`setStatus`）；
     - `widgets: Record<string, { lines: string[]; placement?: "aboveEditor" | "belowEditor" }>`（`setWidget`）；
     - `editorPrefill: { seq: number; text: string } | null`（`set_editor_text`）。
4. **`plan-store.ts`（`usePlanStore`）**
   - 状态：`tasks: TaskSummary[]`、`activeTaskId: string | null`、`plansByTaskId: Record<string, Plan>`、`reportsByTaskId: Record<string, { path: string; summary: string }>`。
   - 更新源：REST `listTasks` / `getTask` 初始化；WS `entry_appended` 中的 `rspi-plan`、`rspi-task`、`rspi-report` 实时更新。
5. **`asset-store.ts`（`useAssetStore`）**
   - 状态：`assets: GeoAsset[]`、`assetsById: Record<string, GeoAsset>`、`selectedAssetId: string | null`、`filter: { kind?: GeoAsset["kind"]; q?: string }`。
   - 更新源：REST `listAssets` 初始化；WS `entry_appended` 中的 `rspi-asset` 按 `assetId` upsert。
6. **`map-store.ts`（`useMapStore`）**
   - 状态：`layers: MapLayerItem[]`（`id`、`assetId`、`name`、`kind`、`visible`、`opacity`、`order`、`viewMetadata`）、`basemap: "none" | "osm" | "tianditu"`（默认 `"none"`）、`focusBboxWgs84: [number, number, number, number] | null`。
   - 行为：图层增删、开关、透明度调整、排序与定位请求（阶段 2 就绪，阶段 3 OpenLayers 画布直接消费）。

### 5.5 对话流、工具卡片注册表与输入框（`packages/web/src/chat/`）

- **工具卡片注册表（`tool-registry.ts`）**：
  - `ToolCardProps = { toolCall: ToolCallState; onOpenAsset?: (assetId: string) => void }`
  - `registerToolCard(matcher: string | RegExp | ((name: string) => boolean), renderer: ComponentType<ToolCardProps>)`
  - `getToolCardRenderer(toolName: string)`：按后注册优先匹配，未命中回退至 `DefaultToolCard`。
  - `DefaultToolCard`：基于 shadcn/ui `Collapsible`，默认折叠；标题行显示工具名、状态徽标（准备参数 / 运行中 / 完成 / 失败）、简短参数预览与耗时；展开区展示格式化 JSON 参数、流式中间结果（`partialResult`）与最终输出（文本块 / 内嵌图片 / 错误态高亮）。
- **消息流（`message-list.tsx`）**：
  - 按顺序渲染用户消息、助手消息（文本 + 可折叠思考过程 + 对应工具卡片）、系统事件提示（压缩/重试）以及流式输出动效；
  - 底部紧邻输入框上方渲染所有挂起的 `InlineUiRequestCard`，保证即使关掉弹窗也清晰可见；
  - 智能自动滚动：用户在底部附近时随流式输出自动跟滚，手动上翻阅读历史时停止强拉并提供“回到底部”按钮。
- **输入框（`composer.tsx`）**：
  - 支持多行输入、`Enter` 发送、`Shift+Enter` 换行、`set_editor_text` 注入、`@assetId` 附件标签展示与移除；
  - 空闲时主按钮“发送”；运行中（`sessionState.status === "running"`）保留输入能力并显示三个操作：**插话**（`mode: "steer"`）、**排队**（`mode: "followUp"`）、**中止**（`abort`），同时在输入框上方展示已排队消息列表。

### 5.6 审批与计划确认（`packages/web/src/dialogs/`）

- **判定规则**：
  - 计划确认：`request.method === "select"` 且满足以下任一条件：① 标题匹配 `plan` / `计划` / `taskId` 模式，或 ② 选项同时包含执行与修改/取消意图（如“执行”/“修改”/“取消”或 `approve`/`revise`/`cancel`），或 ③ 标题中包含 `planStore` 中已知的 `taskId`。
  - 权限/通用确认：`request.method === "confirm"`。
  - 其他交互：`select`（通用选项）、`input`（单行输入）、`editor`（多行编辑）。
- **双载体呈现**：
  - **内联卡片（`InlineUiRequestCard`）**：嵌于对话流底部；计划确认时从 `planStore` 关联对应草稿计划展示目标与步骤摘要 + 选项按钮；权限审批时高亮标题与操作内容 + 允许/拒绝按钮。
  - **模态弹窗（`UiRequestModal`）**：基于 Radix Dialog，消费 `uiRequestStore.activeModalId`；支持点击“稍后处理 / 查看对话”收起弹窗而不取消审批（保留内联卡片与“重新打开弹窗”按钮）；断线重连或页面刷新后服务端重发 `ui_request`，store 自动再次拉起弹窗。

### 5.7 三栏应用骨架与底部状态栏（`packages/web/src/app/`）

- **左侧栏（`SessionSidebar`）**：
  - 项目切换下拉框 + “登记项目”弹窗（绝对路径 + 可选别名）+ 移除项目确认；
  - “新建会话”按钮 + 会话列表：展示会话名（缺省显示短 ID）、更新时间、运行态绿点、**待审批琥珀色徽章**（来自 `session.state.pendingUiCount`，当前会话同时兜底读取 `uiRequestStore.pendingDialogs.length`），以及活动会话的“关闭进程”操作。
- **中间主栏（`ChatPane`）**：
  - 顶部栏：当前会话名、WS 连接状态指示器（已连接 / 连接中 / 重连中 / 已断开 + 一键重连）、压缩上下文按钮（`compact`）、存在挂起审批且弹窗被暂退时的醒目唤起横幅；
  - 主体：`MessageList` + `InlineUiRequestList` + `Composer`。
- **右侧工作面板（`WorkspacePanel`）**：
  - 顶部 shadcn/ui Tabs：`地图` | `计划` | `资产` | `文件` | `报告` | `设置`；支持收起/展开。
  - 阶段 2 中各 Tab 呈现结构化占位视图，其中 `计划` 实时展示 `planStore` 的任务/步骤摘要、`资产` 实时展示 `assetStore` 数量与清单摘要、`地图` 实时展示 `mapStore` 图层数与底图设置，验证 store 全链路打通。
- **底部状态栏（`StatusBar`）**：
  - 左侧：当前模型（`provider/modelId`）· 上下文占用（已用 / 上限与百分比）· 累计 token（含输入/输出/总计）；
  - 右侧：MCP 连接概况 · 扩展状态条目（`setStatus`）· 会话运行状态与 WS 连接状态。

---

## 6. 验证与阶段验收策略

1. **自动化测试（TDD）**：
   - `packages/protocol`：类型测试覆盖 `SessionState.pendingUiCount` 与 `SessionListItem`。
   - `packages/server`：单测验证 `LiveSession` 在 `ui_request` 入队、`ui_response`/取消/超时解决、`markClosed` 时准确更新并广播 `pendingUiCount`，且 `GET /api/projects/:pid/sessions` 返回该计数。
   - `packages/web`：
     - `ws-client.test.ts`：重连退避、携带 `lastSeq`/`lastEntryId`、断线补发、不发送非法心跳帧、`reclaimed` 停止重连；
     - `chat-store.test.ts`：`message_update` 增量拼接（text/thinking/toolcall）、`message_end` 校正、`history` 与 `entry_appended` 幂等去重、`tool_execution_*` 更新；
     - `ui-request-store.test.ts` & `dialogs.test.tsx`：审批确认、计划确认卡片渲染、`ui_resolved` 自动关闭、重连重弹、防重复提交；
     - `app.test.tsx`：三栏布局、新建/切换会话、`steer`/`followUp`/`abort` 交互、默认折叠工具卡片与注册表扩展。
   - 全仓库门禁：`pnpm typecheck`、`pnpm build`、`pnpm test` 全部零报错通过。
2. **浏览器端到端验收**（实现决策：本地 Mock OpenAI-Compatible SSE 驱动真实 Pi）：
   - 在临时验证脚本中启动一个本地轻量 Mock OpenAI-Compatible SSE 服务（`127.0.0.1:0`，输出确定性流式 delta 与 `bash`/`write` `tool_calls`），并在临时隔离 `agentDir` 中配置 `models.json` 指向该本地服务，同时挂载最小测试审批扩展（拦截 `bash`/`write` 调用 `ctx.ui.confirm`）；
   - 启动真实 `rspi web` 后端（托管构建后的 `packages/web/dist`，同时抽检 Vite 开发代理 `/api` 与 `/ws`），在真实 Chrome 浏览器中执行完整链路并留证：
     1. 登记工作区项目并新建会话；
     2. 发送对话，观察真实 Pi 流式输出与工具调用折叠卡片；
     3. 触发 `bash`/`write` 审批，验证弹窗 + 内联卡片 + 侧栏待审批徽章同时出现；
     4. **刷新页面**，验证会话历史不重复且挂起审批弹窗自动恢复；
     5. 点击「允许」，验证审批关闭、真实工具继续执行并输出最终回复。

---

## 7. 交由实现者决定的事项

- `src/components/ui/` 下 shadcn/ui 基础组件的细粒度文件划分与 Tailwind CSS 变量色板微调（保持克制、专业、高可读性亮色工作台风格）。
- 单元测试内部 mock 辅助函数的组织方式（测试逻辑须严格验证真实行为）。
- 端到端浏览器验收临时脚本的存放位置（置于 scratch 目录或临时目录，不提交污染正式扩展源码）。
