# RSPi 架构精简与轻量化通用遥感 Agent 改造实施计划

> 日期：2026-12-08（同日依据代码审查修订，修订要点见文末「修订记录」）

## 目标概述

围绕“轻量化通用遥感 Agent”的新定位，对 RSPi 全栈（`@rspi/protocol`、`@rspi/core`、`@rspi/geo`、内联扩展、`@rspi/cli`、`@rspi/server`、`@rspi/web`、`eval/gabench` 及资源/文档）执行以下 7 项改造：

1. **删除 MCP 数据传输扩展，仅保留 MCP 连接能力**：彻底移除 `TransferAdapter`（上传暂存与产物自动下载）、`asset_stage`、`rspi.json` 中的 `transfer` 与 `permissions.uploadConfirmBytes`、SQLite `remote_refs`/`transfer_usage` 表、`PlanStep.server`、`StageCard` 与设置页「上传确认阈值」。
2. **模型视觉输入与深度推理自动读取**：预设厂商（Pi 内置 Provider）目录内模型的 `input`（视觉）与 `reasoning`（深度推理）完全由 Pi 模型目录自动提供，后端禁止以**同 ID** 条目覆盖目录模型能力；预设厂商仍可附加目录中尚未收录的新模型；自定义服务保留手动配置（经用户确认允许），`discoverRemoteModels` 增强为优先读取 Provider 原生能力字段与 Pi 目录匹配。智能体设置中的「视觉核验模型」（`roles.vision`，主模型无视觉能力时用于 `geo_view` 描述）**保留不变**。
3. **删除 `/todos` 斜杠命令**：从 `extensions/plan` 与前端斜杠命令列表、相关测试及文档中移除 `/todos`。
4. **彻底删除前端资产面板与前端资产感知**：删除工作区「资产」页签、`AssetPanel`、`useAssetStore`、`@assetId` 附件协议、地图「添加影像」已勘查列表、背景粒子海资产足迹微光及 `GET /api/projects/:pid/assets*` 接口；地图通过「文件」面板（按路径直调 `/views`）与聊天中的 `geo_view` 卡片打开影像，「添加影像」改为上传后直接打开；前端 COG 直读（`useRangeSource`）一并移除，栅格统一经后端视图渲染（经用户确认接受）；资产账本保留在后端与扩展内部，交由 Agent 自行管理。
5. **去外部 MCP 依赖的轻量化通用遥感 Agent 定位**：清除提示词、子智能体模板、工具错误提示、设置页占位符、评测脚本与架构文档中对 ERS MCP / H100 / 远程句柄 / 预暂存的绑定；`rs-analyst` 聚焦本地轻量分析并保留可选 `mcp__*`/`tool_search` 权限；`rspi doctor` 现有 MCP 检查已在无启用服务时 SKIP，无需改动。
6. **直接替换 Pi 默认系统提示词**：以内置 `resources/SYSTEM.md` 取代 `resources/APPEND_SYSTEM.md`；`extensions/prompt` 在未检测到用户自定义提示词时将内置 `SYSTEM.md` 写入 `customPrompt`，绝不回落到 Pi 默认编程助手提示词；`rspi init` **不再复制**提示词文件，`~/.rspi/SYSTEM.md` 仅在用户自定义时存在，避免升级后内置提示词被旧副本“冻结”；启动时迁移遗留 `~/.rspi/APPEND_SYSTEM.md`；设置页改为编辑/重置「系统提示词」；子智能体继承同一份角色中立的 `SYSTEM.md` 并继续通过 `--append-system-prompt` 追加角色指令。
7. **去除预留的重型计算层**：删除未实现的 `packages/geo/src/backend.ts`（`ComputeBackend`），更新 `geo_index` 像元上限报错提示与架构文档。

### 目标架构概览

```mermaid
flowchart TB
  subgraph BROWSER["浏览器（packages/web）"]
    WEB["React 工作台<br/>对话 / 地图 / 计划 / 文件 / 报告 / 设置"]
  end

  subgraph SRV["rspi web 后端（packages/server）"]
    API["REST API（项目 / 会话 / 任务 / 文件 / 视图 / 设置）"]
    WS["WebSocket 网关"]
    SM["会话池（RpcClient）"]
    VIEWS["栅格视图渲染与缓存（按文件路径）"]
  end

  subgraph PI["Pi 运行时 1.6.1 + RSPi 内联扩展"]
    SYS["SYSTEM.md（用户自定义优先，否则内置；直接替换 Pi 默认提示词）"]
    LOOP["Agent 循环 / 模型目录 / 原生 MCP 连接 / Skills"]
    EXT["9 个内联扩展（permission / assets 内部账本 / geo / plan / subagent / memory / report / context / prompt）"]
  end

  subgraph STORE["本地状态"]
    DB[("index.db（WAL）<br/>内部资产账本 / 任务 / FTS5")]
    OUT[["outputs/<task-id>/"]]
  end

  WEB <--> API & WS
  WS --- SM
  API --> VIEWS
  SM --> LOOP
  SYS --> LOOP
  EXT -.-> LOOP
  EXT --> DB & OUT
```

---

## 破坏性变更与设计决策

> [!WARNING]
> - `RspiConfigSchema` 删除 `transfer` 字段与 `permissions.uploadConfirmBytes` 字段，并保持 `additionalProperties: false` 严格校验，**不做旧版字段静默兼容**（经用户确认）。`loadConfig` 遇到非法配置会跳过整个配置层，设置页对全局配置的保存也会返回 409。已有环境需**手动删除** `~/.rspi/rspi.json`（及受信任项目 `.pi/rspi.json`）中的上述字段——`rspi init` 只补齐缺失文件，**不会**覆盖已有 `rspi.json`。为避免静默失效，`rspi doctor` 新增配置校验项，逐条输出非法字段。
> - 后端移除 `GET /api/projects/:pid/assets` 与 `GET /api/projects/:pid/assets/:aid`，WebSocket `prompt` 命令移除 `attachments` 字段。
> - `GET/PUT /api/settings/agent` 的系统提示词字段改为 `systemPrompt` / `systemPromptCustomized`（读写 `~/.rspi/SYSTEM.md`），替换原有的 `appendSystemPrompt`（`~/.rspi/APPEND_SYSTEM.md`）。
> - `POST/PUT /api/settings/models/providers` 对 Pi 内置预设厂商拒绝与 Pi 目录模型**同 ID** 的 `models` 条目（会覆盖目录内的视觉/推理能力），保存时仅清理历史遗留的同 ID 覆盖项，**保留**用户附加的目录外模型。
> - SQLite 账本升级至 `user_version = 3` 后，旧版 RSPi 无法打开该账本（`readVersion` 拒绝高版本），与本次不兼容旧配置的策略一致。

---

## 变更清单

按依赖自底向上的顺序组织修改：`protocol` → `core` → `geo` → `extensions` → `resources & cli` → `server` → `web` → `eval` → `docs`。

---

### 1. `@rspi/protocol`（共享协议与领域类型）

移除远程句柄、传输字节统计、步骤 `server` 字段及前端 `@assetId` 附件协议。

#### [MODIFY] [domain.ts](../../packages/protocol/src/domain.ts)
- 删除 `RemoteRef` 接口。
- 从 `GeoAsset` 中移除 `remoteRefs?: Record<string, RemoteRef>`。
- 从 `PlanStep` 中移除 `server?: string` 及 `metrics.bytesUp` / `metrics.bytesDown`。

#### [MODIFY] [index.ts](../../packages/protocol/src/index.ts)
- 停止重新导出 `RemoteRef`。
- 从 `WsClientMessage` 的 `prompt` 分支移除 `attachments?: string[]`。
- 保留 `RspiEntryData["rspi-asset"]` 供 Agent / 子智能体内部日志回放与前端触发文件树刷新使用。

#### [MODIFY] [index.test.ts](../../packages/protocol/src/index.test.ts)
- 同步移除 `RemoteRef` / `attachments` / `bytesUp` 相关类型或断言。

---

### 2. `@rspi/core`（配置、SQLite 账本、内部资产存储与工具目录）

彻底删除 `transfer/` 远程传输层，仅将本地文件类型与伴随文件计算迁入 `registry/`，收紧配置 Schema 并清理数据库表结构。

#### [DELETE] `packages/core/src/transfer/http.ts`
#### [DELETE] `packages/core/src/transfer/http.test.ts`
#### [DELETE] `packages/core/src/transfer/stage.ts`
#### [DELETE] `packages/core/src/transfer/stage.test.ts`
#### [DELETE] `packages/core/src/transfer/artifacts.ts`
- 删除整套 `TransferAdapter`、`HttpTransferAdapter`、`stageAssets` 与 `downloadArtifact`。

#### [NEW] `packages/core/src/registry/files.ts`
#### [DELETE] `packages/core/src/transfer/files.ts`
- 将本地文件识别（`assetKind`、ENVI 无扩展名 `.hdr` 识别、Shapefile/World File 伴随文件发现与 `describeFiles` 哈希缓存）从 `transfer/files.ts` 原样迁移至 `registry/files.ts`（`describeFiles` 当前仅由 `registry/index.ts` 的 `upsertAsset` 使用），随后删除整个 `packages/core/src/transfer/` 目录。

#### [MODIFY] [config.ts](../../packages/core/src/config.ts)
- 删除 `server` schema、`RspiConfigSchema.transfer` 与 `permissions.uploadConfirmBytes`。
- `defaultConfig()` 同步删除 `transfer` 与 `uploadConfirmBytes`：

```ts
export const RspiConfigSchema = Type.Object({
  roles: Type.Object({
    vision: Type.Optional(text), compaction: Type.Optional(text), title: Type.Optional(text),
  }, closed),
  permissions: Type.Object({
    rules: Type.Array(rule), bashAllowlist: strings,
  }, closed),
  imageBudget: Type.Object({ keep: count, slack: count }, closed),
  memory: Type.Object({ reflectOnSessionEnd: Type.Boolean() }, closed),
  subagent: Type.Object({
    maxTasks: Type.Integer({ minimum: 1, maximum: 8 }),
    maxConcurrency: Type.Integer({ minimum: 1, maximum: 4 }),
  }, closed),
  limits: Type.Object({ geoIndexMaxPixels: Type.Integer({ minimum: 1 }) }, closed),
  web: Type.Object({ dataRoots: strings }, closed),
  map: Type.Object({
    tiandituToken: Type.Optional(text),
    tiandituStyle: TiandituStyleSchema,
  }, closed),
  language: text,
}, closed);
```

#### [MODIFY] [db/index.ts](../../packages/core/src/db/index.ts)
- 将 `schemaVersion` 升至 `3`：
  - 全新建库（`version === 0`）仅创建 `tasks`、`assets`、`asset_files`、`hash_cache`、`sessions_fts`（不再创建 `remote_refs` 与 `transfer_usage`），并写入 `PRAGMA user_version = 3`（原先版本号仅在 `version < 2` 分支写入，需调整）。
  - 既有库（`0 < version < 3`）在迁移中执行 `DROP TABLE IF EXISTS remote_refs; DROP TABLE IF EXISTS transfer_usage;` 并更新 `PRAGMA user_version = 3`。

#### [MODIFY] [registry/index.ts](../../packages/core/src/registry/index.ts) & [registry/rows.ts](../../packages/core/src/registry/rows.ts)
- `registry/index.ts`：改为从 `./files.js` 导入 `assetKind` / `describeFiles`；移除 `recordTransfer`、`getTransferUsage`、`UsageDelta` 及 `upsertAsset` 中写 `remote_refs` 和 `usage` 的代码。
- `registry/rows.ts`：移除 `RefRow` 和 `remote_refs` 查询与映射。

#### [MODIFY] [tool-catalog.ts](../../packages/core/src/tool-catalog.ts)
- 移除 `{ id: "asset_stage", label: "暂存资产到连接器", group: "geo" }`。

#### [MODIFY] [index.ts](../../packages/core/src/index.ts)
- 移除 `getTransferUsage`、`stageAssets`、`StageOptions`、`HttpTransferAdapter`、`DownloadRef`、`TransferAdapter`、`XferCtx`、`downloadArtifact` 导出；将 `assetKind`/`FileSet` 导出源更新为 `./registry/files.js`。

#### [MODIFY] [config.test.ts](../../packages/core/src/config.test.ts) & [database.test.ts](../../packages/core/src/db/database.test.ts)
- 更新配置测试：验证严格 Schema 拒绝遗留的 `transfer` 与 `uploadConfirmBytes` 字段，且 `loadConfig` 在 `errors` 中报告对应路径。
- 更新数据库测试：验证新建库不含 `remote_refs`/`transfer_usage` 且版本为 `3`，旧版本库可迁移至 `v3` 并保留既有资产与任务记录。

---

### 3. `@rspi/geo`（去除重型计算层与外部 MCP 假设）

#### [DELETE] `packages/geo/src/backend.ts`
- 删除未实现的重型计算后端预留接口 `ComputeCapability` / `ComputeBackend`（仓库内无任何引用）。

#### [MODIFY] [raster.ts](../../packages/geo/src/raster.ts)
- 像元上限报错提示由：
  `"运算超过像元上限，请缩小窗口、指定 maxSize 或使用远程 MCP"`
  修改为：
  `"运算超过像元上限，请缩小窗口或指定 maxSize"`。

#### [MODIFY] [extension.test.ts](../../packages/geo/src/extension.test.ts)
- 同步更新像元上限报错文案断言。

> [!NOTE]
> `geo_view` 现有逻辑已按 `ctx.model.input` 自动判断是否回传图像，并在主模型无视觉能力时调用 `roles.vision`，本次不改动。

---

### 4. `packages/extensions/*`（9 个内联扩展改造）

保持严格加载顺序 `permission→assets→geo→plan→subagent→memory→report→context→prompt`。

#### [MODIFY] [packages/extensions/assets/src/index.ts](../../packages/extensions/assets/src/index.ts)
- 保留面向 Agent 内部的资产管理工具：`asset_list`、`asset_info`、`asset_annotate`，以及 `before_agent_start` 向 `event.systemPromptOptions.sections.rspi_assets` 注入当前任务资产摘要（移除 `remoteRefs` 拼接）。
- 删除 `asset_stage` 工具、删除 `stageOptions` / `planningCalls`、删除 `tool_result` 远程产物下载钩子。
- 精简 `tool_call` 钩子：仅保留 `display_only` 守卫（拦截 `display_only` / `geo_view` 视图资产传入定量工具 `geo_index`、`geo_band_stats` 或非查看类 `mcp__*` 工具），移除所有路径自动上传、句柄匹配与改写逻辑；输出类字段（`output*` / `out_*` / `dest*`）跳过守卫的默认行为保持不变。

#### [MODIFY] [packages/extensions/assets/src/index.test.ts](../../packages/extensions/assets/src/index.test.ts)
- 移除 `asset_stage`、上传改写、远程下载单测；保留并补充 `asset_list`/`asset_info`/`asset_annotate`、`rspi_assets` 注入与 `display_only` 定量拦截测试。

#### [MODIFY] [packages/extensions/plan/src/index.ts](../../packages/extensions/plan/src/index.ts)
- 删除 `pi.registerCommand("todos", ...)`。
- 从 `stepSchema` 与 `restoreStepProgress` 中移除 `server` 字段。
- 从 `approve()` 中移除调用 `ctx.executeTool("asset_stage", ...)` 的计划预暂存循环。

#### [MODIFY] [packages/extensions/plan/src/index.test.ts](../../packages/extensions/plan/src/index.test.ts)
- 移除 `/todos` 与预暂存相关测试断言。

#### [MODIFY] [packages/extensions/subagent/src/index.ts](../../packages/extensions/subagent/src/index.ts)
- 移除 `getTransferUsage` 导入及 `persist()` 中写入传输字节统计的调用。
- 移除 `dispatch` 中 `if (step.server) { await ctx.executeTool("asset_stage", ...); }` 预暂存逻辑。
- 保留子进程启动参数 `--append-system-prompt role.prompt`。

> [!NOTE]
> Pi 在收到 CLI `--append-system-prompt` 时不再读取 `APPEND_SYSTEM.md`，因此现状下子智能体实际使用的是“Pi 默认编程助手提示词 + 角色指令”。改造后子智能体将继承 `SYSTEM.md`（`SYSTEM.md` 的发现与追加参数无关），这是预期的行为变化，要求 `SYSTEM.md` 保持角色中立（见第 5 节）。

#### [MODIFY] [packages/extensions/subagent/src/index.test.ts](../../packages/extensions/subagent/src/index.test.ts)
- 移除 `asset_stage` 预暂存失败/成功测试分支，保留步骤依赖、并发、部分失败与条目转发测试。

#### [MODIFY] [packages/extensions/report/src/index.ts](../../packages/extensions/report/src/index.ts) & [index.test.ts](../../packages/extensions/report/src/index.test.ts)
- 移除 `getTransferUsage` 导入与 `manifest.metrics` 中的 `bytesUp` / `bytesDown` 合并；同步更新单测。

#### [MODIFY] [packages/extensions/prompt/src/index.ts](../../packages/extensions/prompt/src/index.ts) & [index.test.ts](../../packages/extensions/prompt/src/index.test.ts)
- 内置提示词路径固定为 `join(dirname(process.argv[1]), "SYSTEM.md")`（与 `subagent` 解析内置角色模板的方式一致；主进程、`rspi web` 会话与子智能体子进程的 `argv[1]` 均为 `dist/bin.js`，构建时由 `--publicDir ../../resources` 复制到 `dist/`），首次读取后缓存。不做“回退到仓库 `resources/`”的猜测式路径解析；单测通过设置 `process.argv[1]` 指向临时目录注入。
- 在 `before_agent_start` 中：
  - 若 `!event.systemPromptOptions.customPrompt`（即未通过 `--system-prompt`、受信任项目 `.pi/SYSTEM.md` 或 `~/.rspi/SYSTEM.md` 提供非空自定义提示词），设置 `event.systemPromptOptions.customPrompt = 内置 SYSTEM.md`；内置文件缺失时不覆盖并通过 `ctx.ui.notify` 告警（不静默）。
  - **不得**清空 `appendSystemPrompt`：子智能体角色指令与用户项目级 `.pi/APPEND_SYSTEM.md` 均经由该字段传入。
  - `sections.rspi_env` 仅保留运行时事实：回复语言与父/子会话标识（`Role: parent session` / `Step directory: ...`）。删除与 Pi 内置 `cwd` 段重复的 `Workspace:` 行；原 `"Inspect source data first. ..."` 行为规范移入 `SYSTEM.md`。
  - 父会话专属流程（先勘查后 `plan_create`、经 `subagent` 派发步骤、`report_write` 交付）以短段落写入 `rspi_env`，仅在 `RSPI_SUBAGENT !== "1"` 时注入，避免子智能体收到其不具备工具的指令。
- 补充单测：无自定义时写入内置 `customPrompt`；已有 `customPrompt`（用户 `SYSTEM.md` 或 CLI `--system-prompt`）时不覆盖；`appendSystemPrompt` 保持不变；父/子会话 `rspi_env` 内容差异。

---

### 5. `resources/`、`@rspi/cli`（系统提示词模板、角色模板、初始化、迁移与自检）

#### [NEW] `resources/SYSTEM.md`
#### [DELETE] `resources/APPEND_SYSTEM.md`
- 编写面向轻量化通用遥感 Agent 的完整独立系统提示词 `resources/SYSTEM.md`，**父会话与子智能体共用，保持角色中立**（不引用 `plan_create`、`report_write`、`subagent` 等仅父会话可用的工具）。由于 `customPrompt` 会令 Pi 省略默认 `preamble`/`tools`/`rules`/`docs` 段（`skills`、`project_context`、`cwd` 与自定义 sections 仍保留），提示词需自包含且精炼：
  - **身份定位**：轻量化通用遥感分析智能体（RSPi），核心依托本地遥感工具（`geo_*`）、内部资产账本（`asset_*`）与通用文件/命令工具完成遥感数据勘查、指数计算、矢量分析、视觉核验与结果交付；仅在用户连接外部 MCP 服务时按需选用扩展工具。
  - **工具使用规则**（补齐 Pi 被省略的 `rules` 段要点）：修改文件前先读取；优先使用专用工具而非 `bash`；清晰给出文件路径；保持回复简洁。
  - **工作原则**：先勘查后分析（`geo_inspect` / `geo_view` 体检）；优先用内部登记的 `assetId` 或工作区路径准确引用数据；禁止将 `display_only` 视图资产用于定量计算；使用 `geo_view` 结合原始影像与叠加层做视觉核验。
  - **空间与证据纪律**：明确给出坐标框架、CRS、波段映射与度量单位；严格区分 `observed`、`inferred`、`insufficient_evidence`、`not_observed`、`execution_failed` 五类结论状态，列出证据资产 ID、方法与局限；按配置语言回复。

#### [MODIFY] [rspi.json](../../resources/rspi.json)
- 移除 `"transfer": { "servers": {} }`，仅保留：

```json
{
  "language": "zh-CN",
  "web": { "dataRoots": [] }
}
```

#### [MODIFY] [rs-analyst.md](../../resources/agents/rs-analyst.md)
- 移除 `staged handles` 与 `staged inputs` 措辞，聚焦本地轻量遥感分析并保留可选 `tool_search,mcp__*` 工具权限：

```markdown
---
name: rs-analyst
description: Execute approved remote sensing analysis and verification steps
tools: read,grep,find,ls,tool_search,asset_list,asset_info,geo_*,mcp__*
maxTurns: 30
---
Carry out the assigned remote sensing step using local geo tools (and optional connected MCP tools when needed). Verify results against original imagery. Return the evidence asset IDs, methods, CRS, units and limitations.
```

#### [MODIFY] [init.ts](../../packages/cli/src/init.ts) & [init.test.ts](../../packages/cli/src/init.test.ts)
- 从初始化文件清单中**移除** `"APPEND_SYSTEM.md"`，且**不新增** `"SYSTEM.md"`：内置提示词由 `extensions/prompt` 直接从 `dist/SYSTEM.md` 读取，`~/.rspi/SYSTEM.md` 仅在用户于设置页自定义后才存在，保证 RSPi 升级后内置提示词随版本更新。
- 删除零字节模板补全判断中的 `APPEND_SYSTEM.md` 分支（角色模板分支保留）。
- 新增导出 `migrateLegacyPrompt(agentDir)`：若 `~/.rspi/APPEND_SYSTEM.md` 为空，或去除空白/换行差异后与旧内置模板全文一致（以常量内嵌旧模板文本比对），则删除该文件；若内容已被用户修改，则原样保留（Pi 仍会追加，属用户自主选择），由 `rspi doctor` 提示。
- 单测覆盖：`init` 不再生成 `APPEND_SYSTEM.md` / `SYSTEM.md`；迁移函数对空文件、旧模板（含 CRLF）删除，对自定义内容保留，对符号链接/非普通文件不操作。

#### [MODIFY] [bin.ts](../../packages/cli/src/bin.ts)
- 在设置 `PI_CODING_AGENT_DIR` 后、分派子命令前调用一次 `migrateLegacyPrompt(agentDir)`（覆盖 `init` / `web` / `doctor` / 直接运行，失败仅输出警告不阻断启动）。

#### [MODIFY] [doctor.ts](../../packages/cli/src/doctor.ts) & 对应测试
- 新增「配置」检查：调用 `loadConfig({ workspace: cwd, agentDir })`，`errors` 非空时 `FAIL` 并逐条输出（覆盖残留 `transfer` / `uploadConfirmBytes` 等非法字段），否则 `OK`。
- 新增「系统提示词」检查：存在用户修改过的遗留 `~/.rspi/APPEND_SYSTEM.md` 时输出 `SKIP` 级提示（说明其仍会被追加，建议合并进设置页「系统提示词」后删除）。
- 现有 MCP 检查保持不变（无启用服务时已为 `SKIP`）。

#### [MODIFY] [extensions.test.ts](../../packages/cli/src/extensions.test.ts)
- 更新工具总数断言（`20 → 19`，移除 `asset_stage`）、命令集合断言（`["yolo", "plan", "memory"]`，移除 `"todos"`）。
- 更新 `before_agent_start` 测试，验证 `systemPromptOptions.customPrompt` 自动兜底为 RSPi 内置系统提示词。
- 重写规划守卫集成测试，移除 `transfer` / `asset_stage` / `server` 夹具，聚焦验证只读规划守卫、`display_only` 守卫与计划批准后解除只读。

---

### 6. `@rspi/server`（Web 后端路由、模型能力解析与视图服务）

#### [MODIFY] [model-providers.ts](../../packages/server/src/routes/model-providers.ts)
- **预设厂商禁止覆盖目录模型能力**（Pi 文档：内置厂商下的 `models` 条目会“新增或替换同 ID 模型”）。在 `saveModelProvider` 的 `if (isBuiltin)` 分支中：
  - 以 `builtins.get(id).getModels()` 的 ID 集合为准，若传入的 `input.models` 含同 ID 条目，返回 `400`（`"该模型的能力由提供商自动提供，无需手动配置"`）。
  - 写入 `models.json` overlay 时，从既有 `models` 中过滤掉与目录同 ID 的历史覆盖项，**保留**用户附加的目录外模型；过滤后为空则删除 `models` 键。
- **预设厂商发现模型**：`discoverRemoteModels` 在 `providerId` 为内置厂商时，从结果中排除其目录已收录的模型 ID，仅返回可附加的新模型。
- **增强 `discoverRemoteModels` 能力解析**（预设附加模型与自定义服务共用）：新增 `resolveDiscoveredCapabilities(item, id, catalog)`，按优先级：
  1. Provider `/models` 响应项中经官方文档核实的原生能力字段，首期仅支持 OpenRouter（`architecture.input_modalities` 含 `image` → 视觉；`supported_parameters` 含 `reasoning` → 深度推理）；其他厂商字段须逐一对照官方文档核实后再加入，未核实字段不写入解析器；
  2. 对未判定的维度，按模型 ID（含去除 `vendor/` 前缀后的名称）匹配 Pi 模型目录（全部内置厂商）中的 `input` / `reasoning`；实现时确认能否读取 Pi 本地已缓存的 pi.dev 目录数据（`models-store.json`），不能则使用内置目录；
  3. 仍无法确定时回退到现有 `guessModelCapabilities(id)`，作为弹窗中可手工微调的初始值。

#### [MODIFY] [agents.ts](../../packages/server/src/routes/agents.ts)
- 将 `globalAppendPromptPath` 改为 `globalSystemPromptPath = join(agentDir, "SYSTEM.md")`；`readDefaultSystemPrompt()` 通过现有 `resolveBuiltinResource(cliPath, "SYSTEM.md")` 读取内置提示词。
- 语义与“文件仅在自定义时存在”保持一致：
  - `GET`：`systemPrompt = 已保存内容 ?? 内置内容`；`systemPromptCustomized = 文件存在`。
  - `PUT`：内容为空或与内置内容（规范化空白后）一致时**删除** `SYSTEM.md`，否则写入。
  - `POST /api/settings/agent/prompt/reset`：删除 `SYSTEM.md`（文件不存在视为成功）。
- 载荷字段由 `appendSystemPrompt` / `appendSystemPromptCustomized` 改为 `systemPrompt` / `systemPromptCustomized`，错误提示文案改为「系统提示词」。

#### [MODIFY] [ledger.ts](../../packages/server/src/routes/ledger.ts) & [views/cache.ts](../../packages/server/src/views/cache.ts)
- 删除 `GET /api/projects/:pid/assets` 与 `GET /api/projects/:pid/assets/:aid` 路由。
- `GET /api/projects/:pid/views/overview` 与 `GET /api/projects/:pid/views/window` 改为仅接受 `?path=<路径>`（项目内相对路径，或位于 `dataRoots` 下的绝对路径），移除 `?asset=` 参数（前端已无资产 ID 来源）：
  - 内部按 `local_path` 查询账本，命中则复用其 `compositeHash`；
  - 未命中时以 `{ localPath: query.path }` 调用 `cachedView`，路径边界由 `openAllowedFile`（`realpath` 校验 + `dataRoots`）保证。
- `cachedView` 第二个参数类型放宽为 `Pick<GeoAsset, "localPath" | "compositeHash">`。
- **缓存键优化**：无 `compositeHash` 时不再对整文件计算 SHA256（`fileDigest` 对多 GB 影像首次打开开销过大），改用已有的文件版本标识 `[dev, ino, size, mtimeNs, ctimeNs]` 参与缓存键（渲染前后 `stamp` 校验保持不变）；删除 `fileDigest` 与 `digestCache`。

#### [MODIFY] [gateway.ts](../../packages/server/src/ws/gateway.ts), [live-session.ts](../../packages/server/src/sessions/live-session.ts) & [auto-title.ts](../../packages/server/src/sessions/auto-title.ts)
- 移除 WS `prompt` Schema 中的 `attachments` 字段，清理 `live-session.ts` 中的 `@${id}` 拼接及 `auto-title.ts` 中的 `attachments` 参数与「引用资产」片段。

#### [MODIFY] 后端测试文件
- [agents.test.ts](../../packages/server/src/routes/agents.test.ts)：`APPEND_SYSTEM.md` → `SYSTEM.md`，`appendSystemPrompt` → `systemPrompt`，覆盖“与内置一致/为空即删除、重置即删除、`customized` 等于文件存在”，移除 `uploadConfirmBytes`。
- [settings.test.ts](../../packages/server/src/routes/settings.test.ts)：补充预设厂商拒绝同 ID 覆盖、保存时清理历史同 ID 覆盖但保留目录外附加模型、预设发现结果排除目录模型、OpenRouter 能力字段与 Pi 目录匹配测试；按新权限 Schema 移除 `uploadConfirmBytes`；补充全局配置含遗留字段时保存返回 409。
- [ledger.test.ts](../../packages/server/src/routes/ledger.test.ts)：移除 `/assets` 路由测试，补充 `/views/overview?path=...` 与 `/views/window?path=...`（含路径穿越、`dataRoots` 外绝对路径拦截、文件修改后缓存失效）测试。
- [app.test.ts](../../packages/server/src/app.test.ts)、[rpc.mjs](../../packages/server/src/sessions/__fixtures__/rpc.mjs)、[gateway.test.ts](../../packages/server/src/ws/gateway.test.ts)、[auto-title.test.ts](../../packages/server/src/sessions/auto-title.test.ts)、[pool.test.ts](../../packages/server/src/sessions/pool.test.ts)：移除 `todos` 与 `attachments` 断言。

---

### 7. `@rspi/web`（Web 工作台前端）

严格遵循 [DESIGN.md](../../DESIGN.md)（Geist 字体、Reicon 图标、4px 栅格与 `design-lint.test.ts`）。

#### 7.1 彻底删除资产面板与前端资产感知

##### [DELETE] `packages/web/src/panels/asset-panel.tsx`
##### [DELETE] `packages/web/src/stores/asset-store.ts`

##### [MODIFY] [workspace-panel.tsx](../../packages/web/src/app/workspace-panel.tsx)
- `tabs` 调整为 `["map", "地图"]`、`["plan", "计划"]`、`["files", "文件"]`、`["report", "报告"]`（共 4 个页签）。
- 删除 `AssetPanel` 导入与 `onInsertAssetRef` prop。

##### [MODIFY] [app.tsx](../../packages/web/src/app/app.tsx), [chat-pane.tsx](../../packages/web/src/app/chat-pane.tsx) & [message-list.tsx](../../packages/web/src/chat/message-list.tsx)
- 移除 `useAssetStore`、`attachments` 状态、`handleInsertAssetRef`、`handleRemoveAttachment`、`handleAttachmentsSent`、`handleOpenAsset` 与 `onOpenAsset` / `onReferenceAsset` 透传链。
- 欢迎态向 `Composer` 传入 `allowReferenceFiles={isWelcome}` 替代原先 `onReferenceAsset`。

##### [MODIFY] [project-reference-dialog.tsx](../../packages/web/src/chat/project-reference-dialog.tsx), [composer.tsx](../../packages/web/src/chat/composer.tsx) & [slash-command-menu.tsx](../../packages/web/src/chat/slash-command-menu.tsx)
- `ProjectReferenceDialog`：移除 `AssetPanel` 与 `Tabs`，直接渲染 `<ProjectDirectory ... />`（标题「引用项目文件」，描述「选择要引用的项目文件」）。
- `Composer`：移除 `attachments` 渲染徽章与发送字段；以 `allowReferenceFiles` 控制欢迎态 `+` 菜单的「引用项目文件」入口。
- `SlashCommandMenu`：按钮文案改为「引用项目文件」。

##### [MODIFY] [map-store.ts](../../packages/web/src/stores/map-store.ts), [sources.ts](../../packages/web/src/map/sources.ts), [map-panel.tsx](../../packages/web/src/map/map-panel.tsx) & [file-panel.tsx](../../packages/web/src/panels/file-panel.tsx)
- `MapLayerItem` 移除 `asset?: GeoAsset` / `assetId?: string` 依赖，改为 `filePath?: string` + `viewMetadata?: MapViewDetails`（删除 `openMapAsset` 与 `useAssetStore` 导入）。
- `openMapFile(path)` 返回值收窄为 `"opened" | "unsupported"`：
  - `.geojson` / `.json` → 直接添加 `vector` 图层；
  - `.png` / `.jpg` / `.jpeg` / `.webp` / `.bmp` / `.gif` → 直接添加 `view` 图层；
  - `.tif` / `.tiff` → 直接添加 `raster` 图层（不再返回 `"needs_inspect"`）；
  - 其他栅格格式（`.img` / `.jp2` / `.nc` / `.hdf` 等，后端纯 TS 渲染不支持）→ `"unsupported"`，由调用方提示交给 Agent 处理。
- `sources.ts`：
  - 移除 `useAssetStore` 导入与 `useRangeSource`（经用户确认：GeoTIFF 图层统一经后端 `/views/overview?path=...` 与缩放时的 `/views/window?path=...` 渲染）；
  - `locateImage` 仅基于 `item.viewMetadata`（来自聊天 `geo_view` 卡片，已含 `bbox` / `crs` / `parentAssetId`）或图片自然尺寸定位，删除按 `parentAssetId` 查询资产 store 的分支。
- `MapPanel`：
  - 移除 `useAssetStore` 与 `mappableAssets` 下拉菜单；
  - 点击「添加影像」直接触发本地文件上传选择框（经用户确认），上传成功后调用 `openMapFile(path)` 立即打开。
- `FilePanel`：移除 `"needs_inspect"` 分支提示（GeoTIFF 可直接打开到地图）。

##### [MODIFY] [report-panel.tsx](../../packages/web/src/panels/report-panel.tsx)
- 移除 `useAssetStore`，关联产物直接使用 `report.artifacts`。

##### [MODIFY] [ocean-backdrop.tsx](../../packages/web/src/backdrop/ocean-backdrop.tsx) & [use-backdrop-bridge.ts](../../packages/web/src/backdrop/use-backdrop-bridge.ts)
- 移除 `useAssetStore` 订阅与资产 `bboxWgs84` 足迹同步（`footprintCount` 固定为 `0`，保留呼吸动效与点击/完成涟漪）。

##### [MODIFY] [event-router.ts](../../packages/web/src/protocol/event-router.ts), [rest.ts](../../packages/web/src/protocol/rest.ts), [ws-client.ts](../../packages/web/src/protocol/ws-client.ts) & [session-store.ts](../../packages/web/src/stores/session-store.ts)
- `event-router.ts`：移除 `useAssetStore` 导入及 `assetStore.applyEntry`；保留对 `rspi-asset.localPath` 的文件树缓存失效通知，让文件面板在 Agent 写出新文件时自动刷新。
- `rest.ts`：移除 `AssetQueryFilters` 与 `listAssets()`；将 `AgentSettingsResponse` / `AgentSettingsUpdatePayload` 中的 `appendSystemPrompt*` 改为 `systemPrompt*`，`resetAppendSystemPrompt` 改为 `resetSystemPrompt`。
- `ws-client.ts` & `session-store.ts`：移除 `useAssetStore`、`loadProjectAssets`、`refreshAssets` 与 `attachments`。

#### 7.2 删除 `StageCard`、`/todos` 与 `InspectCard` 资产入口

##### [MODIFY] [slash-commands.ts](../../packages/web/src/chat/slash-commands.ts)
- 从 `CURATED_COMMANDS` 中删除 `todos`。

##### [MODIFY] [domain-tool-cards.tsx](../../packages/web/src/chat/domain-tool-cards.tsx), [tool-registry.tsx](../../packages/web/src/chat/tool-registry.tsx) & [default-tool-card.tsx](../../packages/web/src/chat/default-tool-card.tsx)
- 删除 `StageCard` 组件及 `tool-registry.tsx` 中 `{ matcher: "asset_stage", renderer: StageCard }` 注册；从 `FRIENDLY_TOOL_NAMES` 移除 `asset_stage`。
- `InspectCard`：移除 `onOpenAsset` 与「查看资产详情」按钮（保留结构化栅格元数据展示）。
- `McpCard`：移除 `useAssetStore` 依赖（保留 MCP `resource_link` 链接与结构化结果折叠展示）。
- `ToolCardProps`：移除 `onOpenAsset`。

#### 7.3 模型设置、智能体系统提示词与安全设置

##### [MODIFY] [model-settings.tsx](../../packages/web/src/panels/model-settings.tsx)
- **预设厂商**：
  - 不再展示目录模型的「视觉输入」「深度推理」开关，改为只读说明「已内置 N 个模型，能力由提供商自动提供」（`N` 取自 `builtinModelCount`）；
  - 原模型列表区域更名为「附加模型」，仅用于添加目录未收录的新模型（发现结果已由后端排除目录模型），附加模型的能力初始值由后端解析，可手工微调；
  - 发现模型时始终传入 `providerId: form.id`（原先仅编辑态传入），以便后端排除目录模型；
  - 未添加附加模型时提交不传 `models`。
- **自定义服务**：保持现有模型列表（发现、添加及手动设置「视觉输入」「深度推理」「上下文窗口」），能力初始值改用后端增强解析结果。
- 更换自定义提供商标识占位符 `placeholder="h100-vllm"` → `placeholder="local-vllm"`。

##### [MODIFY] [agent-settings-section.tsx](../../packages/web/src/panels/agent-settings-section.tsx)
- 将「附加系统提示词」标签、`aria-label`、字段与提示文案全部改为「系统提示词」（对应 `systemPrompt` / `systemPromptCustomized` / `resetSystemPrompt`）；「恢复默认」仅在 `systemPromptCustomized` 为真时可用。
- 「视觉核验模型」设置保持不变。

##### [MODIFY] [settings-panel.tsx](../../packages/web/src/panels/settings-panel.tsx)
- 移除 `PermissionsModel.uploadConfirmBytes` 与整个「上传确认阈值」表单分区；仅保留「命令白名单」与「工具规则」（及高级 JSON 视图）。

##### [MODIFY] [mcp-settings.tsx](../../packages/web/src/panels/mcp-settings.tsx)
- 更换连接器名称占位符 `placeholder="ers-algo"` → `placeholder="my-mcp"`。

#### 7.4 更新前端单测
- 更新 `app.test.tsx`、`panels.test.tsx`、`chat.test.tsx`、`map-panel.test.tsx`、`sources.test.ts`、`event-router.test.ts`、`rest.test.ts`、`ws-client.test.ts`、`session-store.test.ts`、`domain-stores.test.ts`、`ocean-backdrop.test.tsx`，移除已删除模块引用并补充新行为回归用例（预设厂商只读能力说明与「附加模型」、`openMapFile` 新返回值、「添加影像」上传后打开）。

---

### 8. `eval/gabench`（评测脚本同步）

#### [MODIFY] [rspi_rpc.py](../../eval/gabench/src/rspi_rpc.py)
- `prepare_isolated_agent_dir` 生成的 `rspi.json` 删除 `"transfer"` 与 `permissions.uploadConfirmBytes`（否则在严格 Schema 下整份配置失效，评测时自动审批规则不生效）。
- 复用文件清单中 `"APPEND_SYSTEM.md"` 改为 `"SYSTEM.md"`（仅在用户已自定义时存在；不存在时评测会话自动使用内置提示词）。

#### [MODIFY] [test_eval.py](../../eval/gabench/tests/test_eval.py)
- 同步更新隔离目录断言：不含 `transfer` / `uploadConfirmBytes`，链接 `SYSTEM.md` 而非 `APPEND_SYSTEM.md`。

---

### 9. 文档与规范同步

#### [MODIFY] [README.md](../../README.md)
- 更新项目定位为「轻量化通用遥感 Agent」（核心不依赖任何外部 MCP 服务，保留可选 MCP 连接能力）。
- 更新内置工具表（移除 `asset_stage`）、斜杠命令表（移除 `/todos`）、初始化文件说明（不再生成 `APPEND_SYSTEM.md`，系统提示词在设置页自定义后写入 `SYSTEM.md`；`rspi.json` 无传输配置）、升级说明（需手动删除旧配置字段，可用 `rspi doctor` 检查）及工作面板说明（移除「资产账本」面板）。

#### [MODIFY] [AGENTS.md](../../AGENTS.md)
- 更新核心包描述与测试指南，移除 `TransferAdapter`、单飞上传、ERS 与资产面板相关表述，补充 `SYSTEM.md` 替换约束。

#### [MODIFY] [architecture.md](../architecture.md)
- 更新定位、决策速览、Mermaid 架构图（移除重型计算层、`TransferAdapter` 与 ERS 绑定）、M2/M3/M4/M6/M11/M15 模块说明与附录（移除「附录 A · RSPi 与新版 ERS 的接口约定建议」）。

#### [MODIFY] [DESIGN.md](../../DESIGN.md)
- 移除 L0 背景海与强调色章节中对「资产范围微光」的描述，与移除前端资产感知保持一致。

---

## 验证方案

### 自动化验证

在仓库根目录依次执行完整类型检查、构建与全量测试（含 `design-lint.test.ts` 与 CLI 扩展 Schema / 工具目录对齐审计），并运行评测脚本单测：

```sh
pnpm typecheck
pnpm build
pnpm test
uv run --project eval/gabench pytest eval/gabench/tests/test_eval.py -v
```

专项核查回归覆盖：
1. **传输层彻底清理**：`rg -n "TransferAdapter|HttpTransferAdapter|asset_stage|uploadConfirmBytes|remote_refs|transfer_usage|ComputeBackend|APPEND_SYSTEM|\"transfer\"" packages resources eval` 仅剩 `migrateLegacyPrompt` 迁移代码与 `doctor` 提示中的 `APPEND_SYSTEM` 引用；`packages/core/src/config.test.ts` 验证旧字段被严格拦截；`packages/cli` 测试验证 `rspi doctor` 对遗留字段输出 `FAIL`。
2. **模型 Provider 能力自动读取**：`packages/server/src/routes/settings.test.ts` 验证预设厂商拒绝同 ID 覆盖、保留目录外附加模型、发现结果排除目录模型，自定义服务能力解析符合优先级；`packages/web/src/panels/panels.test.tsx` 验证预设厂商弹窗不渲染目录模型能力开关，自定义服务弹窗保留手动开关。
3. **`/todos` 删除**：`packages/cli/src/extensions.test.ts`、`packages/server/src/app.test.ts` 与 `packages/web/src/chat/chat.test.tsx` 验证命令列表不再包含 `todos`。
4. **前端资产面板与感知清理**：`packages/web/src/app/app.test.tsx`、`panels.test.tsx`、`map-panel.test.tsx`、`sources.test.ts`、`packages/server/src/routes/ledger.test.ts` 验证工作区仅 4 个页签、无 `AssetPanel`/`useAssetStore`、文件面板与地图按路径直接加载 GeoTIFF。
5. **系统提示词直接替换**：`packages/extensions/prompt/src/index.test.ts`、`packages/cli/src/init.test.ts`、`packages/cli/src/extensions.test.ts` 与 `packages/server/src/routes/agents.test.ts` 验证内置 `SYSTEM.md` 替换 Pi 默认提示词、用户自定义优先、`appendSystemPrompt`（子智能体角色指令）不被清空、遗留 `APPEND_SYSTEM.md` 迁移规则。
6. **设计规范审计**：`packages/web/src/design-lint.test.ts` 零违规通过。

### 手动验证

1. 在临时 `PI_CODING_AGENT_DIR` 下执行 `pnpm rspi init`，确认不生成 `APPEND_SYSTEM.md` / `SYSTEM.md`，且 `rspi.json` 不含 `transfer`；放入旧模板内容的 `APPEND_SYSTEM.md` 后再次运行任一 `rspi` 命令，确认其被删除。
2. 在 `rspi.json` 中保留 `"transfer": {}` 执行 `pnpm rspi doctor`，确认「配置」项为 `FAIL` 并指出非法字段；删除后恢复 `OK`。
3. 以 `--mode rpc` 启动会话，发送一条消息后查看 `.pi/sessions/` 下会话 JSONL 中记录的 system 消息（`sections.preamble`），确认 preamble 为 RSPi 内置提示词而非 Pi 编程助手提示词；派发一个子智能体步骤，确认其提示词含 `SYSTEM.md` 与角色指令、不含父会话专属流程段。
4. 执行 `pnpm rspi web` 打开浏览器，人工检查：
   - 右侧工作区仅显示「地图」「计划」「文件」「报告」四个标签页，无「资产」页签；
   - 输入框输入 `/` 打开命令面板，无 `/todos`；欢迎态 `+` 菜单「引用项目文件」仅展示文件树；
   - 偏好设置「模型&智能体」中：预设厂商仅显示内置模型能力说明与「附加模型」；自定义服务保留「视觉输入」「深度推理」按钮；智能体设置显示「系统提示词」，编辑后「恢复默认」可用、恢复后文件被删除；「视觉核验模型」仍可设置；
   - 偏好设置「安全与审批」不再显示「上传确认阈值」；
   - 在「文件」面板点击 GeoTIFF 或在「地图」面板「添加影像」上传 GeoTIFF，地图能正常加载并缩放刷新；对数 GB 级影像首次打开无整文件哈希等待。

---

## 修订记录

基于代码事实审查（同日）的修订要点：

1. **配置兼容**：维持严格校验、不兼容旧字段（用户确认）；更正“重新执行 `rspi init` 可修复”的错误表述（`init` 不覆盖已有 `rspi.json`）；新增 `rspi doctor` 配置校验，避免整层配置静默失效。
2. **遗留提示词**：新增 `migrateLegacyPrompt`，处理仍会被 Pi 追加的旧 `~/.rspi/APPEND_SYSTEM.md`；明确禁止在扩展中清空 `appendSystemPrompt`（子智能体角色指令依赖该字段）。
3. **提示词分发**：`init` 不再复制提示词，`~/.rspi/SYSTEM.md` 仅表示用户自定义，设置页“重置/与默认一致/置空”均删除文件；移除内置路径的仓库回退猜测；`SYSTEM.md` 保持角色中立，父会话专属流程按 `RSPI_SUBAGENT` 注入 `rspi_env`。
4. **预设厂商模型**：由“一律拒绝并删除 `models`”改为“仅拒绝/清理与目录同 ID 的覆盖”，保留附加新模型能力；预设发现结果排除目录模型；能力解析首期只采用经核实的 OpenRouter 字段 + Pi 目录匹配 + 现有猜测兜底。自定义服务保留手动设置（用户确认）；「视觉核验模型」保留（用户确认）。
5. **视图服务**：`/views` 仅按路径访问并移除 `?asset=`；无账本哈希时以文件版本标识替代整文件 SHA256 作为缓存键；前端 COG 直读移除与「添加影像」改为上传（用户确认）。
6. **补漏**：新增 `eval/gabench` 同步修改与 `pool.test.ts`；更正 `describeFiles` 用途描述；补充数据库新建库版本号写入与降级不兼容说明。
