# RSPi 全局架构设计

> 轻量化通用遥感 Agent 系统。基座：`@earendil-works/pi-coding-agent` **1.6.1**（2026-11-25 核实为 npm 最新版）。
> 能力来源：Pi 原生能力 + RSPi 扩展（Pi Extension）+ 可选外部 MCP 服务（核心能力完全本地运行，不依赖任何外部 MCP）。
>
> v2 变更来源：[architecture-review.md](./archive/architecture-review.md) 评审意见（取舍见附录 A）+ 对 Pi 源码的进一步核实。
> v3 变更：交互界面由终端 TUI 改为 **Web 界面**（变更清单见附录 B）；2026-12 进一步精简为去外部 MCP 依赖的轻量化通用遥感 Agent（移除传输适配器、重型计算层预留、前端资产面板与 `/todos`，并以内置 `SYSTEM.md` 直接替换 Pi 默认系统提示词）。

---

## 1. 设计原则

1. **薄壳 + 扩展**：`rspi` 只是 Pi `main()` 的一层薄封装，所有 RSPi 能力以 Pi Extension（inline extension factory）实现。Pi 原生已有的能力一律直接复用，内置 `SYSTEM.md` 直接替换 Pi 默认编程助手系统提示词（用户自定义优先）。
2. **本地独立、可选 MCP 扩展**：核心遥感数据勘查、轻量指数计算、矢量分析、视觉核验与报告交付完全在本地运行，不依赖任何外部 MCP 服务；保留 Pi 原生 MCP 连接能力供按需接入外部工具，核心代码不绑定任何特定服务或传输协议。
3. **内部资产账本治理**：输入数据、中间结果与本地产物登记在后端与扩展内部维护的地理资产账本（SQLite WAL）中，供模型通过稳定的 `assetId` 或工作区路径准确引用数据并执行 `display_only` 守卫，不在前端暴露资产面板或资产感知。
4. **先勘查、后规划**：先对数据做只读勘查并登记资产，再基于核实过的属性制定计划。
5. **视觉核验闭环**：快速浏览整景（Look）→ 局部放大（Zoom）→ 叠加结果核验（Overlay），坐标映射可逆；同时控制图像在上下文中的占用。
6. **证据可追溯**：每个任务有独立产物目录，导出 manifest，报告中的每条结论都标注证据状态。
7. **模块完备、克制精简**：围绕轻量化通用遥感分析聚焦核心模块，不保留无实现的重型计算层或冗余传输协议。
8. **Web 优先、本地优先**：用户通过浏览器操作（对话 + 地图 + 计划 + 文件 + 报告），服务运行在用户本机。Pi 的 RPC 协议是 Web 后端与 Agent 之间唯一的通信方式，扩展不依赖任何终端界面能力。
9. **锁定上游版本**：Pi 几乎每周发版且会有破坏性变更，依赖锁定到精确版本，升级需人工评估。

---

## 2. 决策速览

| 维度       | 决策                                                                                                                                                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 运行位置   | 本地运行 Agent 与 Web 工作台，核心计算基于纯 TS 遥感工具与本机环境；可选连接外部 MCP 服务（HTTP / Stdio）                                                                                                                              |
| 交互形态   | **Web 界面**：`rspi web` 启动本地服务并自动打开浏览器（默认只监听 127.0.0.1，可配置为局域网访问 + token）；保留 `rspi` 命令行（rpc/json/print 模式作为底层，Pi 自带的 TUI 只留作调试）                                                 |
| 前端       | React + Vite + TS + Tailwind + Zustand（遵循 [DESIGN.md](../DESIGN.md)，Geist 字体 + Reicon 图标）；地图用 OpenLayers（GeoTIFF 统一经后端 `/views` 按路径渲染概览与窗口 PNG、GeoJSON 矢量图层、proj4 离线投影；默认无底图，支持在线地图 Esri 影像/OSM 与天地图影像/矢量切换） |
| Web 后端   | Hono + @hono/node-server；每个会话由 `RpcClient` 启动一个 `rspi --mode rpc` 子进程；前后端之间每会话一条 WebSocket，其余走 REST                                                                                                        |
| 断线策略   | 关闭标签页任务照常运行，待审批请求一直保留；重连后用游标恢复界面；只有空闲超时的会话才回收子进程                                                                                                                                       |
| 用户范围   | 单用户 / 小团队，不做账号体系                                                                                                                                                                                                          |
| LLM        | 支持 Pi 内置预设厂商（目录内模型的视觉输入 `input` 与深度推理 `reasoning` 自动读取，禁止同 ID 覆盖，可附加目录外模型）与自定义 OpenAI 兼容服务（支持手动配置能力）；按角色配置模型（`roles.vision`/`compaction`/`title`）                |
| 视觉       | 模型具备视觉能力（`input` 含 `"image"`）时，视图以图像块送入模型；纯文本模型自动降级，并可由 `roles.vision` 生成文字描述                                                                                                               |
| MCP        | 可选扩展能力；Pi 原生 MCP（支持 HTTP / Stdio、`exposure: "deferred"` + `tool_search`、原生 `read_mcp_resource`）；核心工作流不依赖 MCP，不含传输适配器；v1 **不支持** MCP prompts                                                    |
| 资产账本   | **内部地理资产账本**（SQLite WAL `v3`，不含 `remote_refs`/`transfer_usage`），伴随文件自动发现与复合哈希缓存；仅由 Agent 与扩展内部使用，前端无资产面板与 `@assetId` 附件协议；`display_only` 资产禁入定量工具                        |
| 本地工具   | 纯 TS 只读勘查、轻量统计、窗口级遥感指数、坐标转换、带 CRS 守卫的矢量工具与视图渲染；不设重型计算层或 `ComputeBackend`                                                                                                                 |
| 视觉核验   | `geo_view`：整景概览 / 按窗口或 bbox 放大 / 叠加 GeoJSON 或掩膜；四种拉伸方式；图像上下文预算（只保留最近 N 张原图）                                                                                                                   |
| 记忆       | 短期用 Pi 会话树；长期用 Markdown 记忆 + memory 工具；会话历史用 SQLite FTS5 全文检索                                                                                                                                                  |
| 上下文     | Pi 默认自动压缩 + 关键状态放在 system prompt sections 中 + 图像预算                                                                                                                                                                    |
| 规划       | 先勘查后规划；任务、计划、`outputs/<task-id>/` 一一对应；复杂任务需用户确认；执行中允许修订计划                                                                                                                                        |
| 子智能体   | 子进程模式（`rspi --mode json -p`）；在 `agents/*.md` 定义角色；计划步骤可指定执行者，无依赖的步骤并行派遣；最多 4 个并发，深度 1；子智能体继承角色中立的 `SYSTEM.md` 并通过 `--append-system-prompt` 追加角色指令                     |
| 审批       | 先按配置规则判定，没有命中再参考 MCP 注解；bash 默认需确认，白名单会拦截 Shell 元字符；`/yolo` 全部放行；子进程中的 ask 一律按 deny 处理；配置严格校验（无 `uploadConfirmBytes`）                                                      |
| 提示词     | **直接替换** Pi 默认系统提示词：随 CLI 分发内置 `SYSTEM.md`，未检测到用户自定义 `~/.rspi/SYSTEM.md`（或 `--system-prompt` / `.pi/SYSTEM.md`）时写入 `customPrompt`；`rspi init` 不复制提示词；保留 `appendSystemPrompt` 供子智能体与项目追加；项目上下文用 `AGENTS.md` |
| Skills     | 不内置任何 skill，使用 Pi 原生加载机制（将来用于承载行业 SOP）                                                                                                                                                                         |
| 目录       | 全局 `~/.rspi/`；项目 `.pi/`；产物放在工作区根目录 `outputs/<task-id>/`                                                                                                                                                                |
| 可观测     | Pi 会话 JSONL；子智能体用量计入父会话；plan/manifest 中记录轻量指标字段                                                                                                                                                                |
| 工程       | TypeScript + Node 24 LTS + pnpm monorepo + vitest + tsup                                                                                                                                                                               |

---

## 3. 总体架构

```mermaid
flowchart TB
  subgraph BROWSER["浏览器（packages/web）"]
    WEB["React 工作台<br/>对话 / 地图 / 计划 / 文件 / 报告 / 设置"]
  end

  subgraph SRV["rspi web 后端（packages/server, Hono）"]
    API["REST API（项目 / 会话 / 任务 / 文件 / 视图 / 设置）"]
    WS["WebSocket 网关"]
    SM["会话管理器<br/>RpcClient 进程池 / 事件缓冲 / TTL"]
    VIEWS["文件服务 / 按路径栅格视图渲染与缓存"]
  end

  subgraph UI["Agent 进程入口（rspi CLI）"]
    RPC["--mode rpc（每会话一个）"]
    PJ["--mode json -p（子智能体）"]
  end

  subgraph PI["Pi 运行时 1.6.1（原生，不改动）"]
    SYS["SYSTEM.md（用户自定义优先，否则内置；直接替换默认提示词）"]
    LOOP["Agent 循环 / 会话树 / 自动压缩"]
    RES["Skills / AGENTS.md / prompts"]
    MCPN["原生 MCP（可选）+ tool_search + read_mcp_resource"]
    BT["内置工具 read/bash/edit/write/grep/find/ls"]
    MODELS["pi-ai 多模型与内置目录"]
  end

  subgraph EXT["RSPi 扩展层（按加载顺序）"]
    PERM["1 permission 审批"]
    ASSET["2 assets 内部资产账本与守卫"]
    GEO["3 geo 本地遥感工具 + 视觉"]
    PLAN["4 plan 先勘查后规划"]
    SUB["5 subagent 子智能体"]
    MEM["6 memory 记忆"]
    RPT["7 report 交付"]
    CTX["8 context 图像预算"]
    PROMPT["9 prompt SYSTEM.md 替换 + 动态 sections"]
  end

  subgraph STORE["本地状态"]
    DB[("index.db（WAL）<br/>内部资产账本 / 任务 / FTS5")]
    OUT[["outputs/<task-id>/"]]
  end

  MCPEXT["可选外部 MCP 服务（按需连接）"]

  WEB <-- "REST / WebSocket" --> API & WS
  WS --- SM
  SM -- "RpcClient：命令 / 事件 / 扩展 UI 子协议" --> RPC
  API --> VIEWS
  API -- "只读查询（任务 / 缓存哈希）" --> DB
  UI --> LOOP
  SYS --> LOOP
  LOOP --> RES & MCPN & BT & MODELS
  EXT -. "pi.on / registerTool / registerCommand" .-> LOOP
  MCPN -. "可选连接" .-> MCPEXT
  ASSET & PLAN & SUB & MEM & RPT --> DB
  RPT --> OUT
  SUB -- "spawn rspi --mode json -p" --> LOOP
```

**分层职责**

| 层             | 职责                                                             | v1                         |
| -------------- | ---------------------------------------------------------------- | -------------------------- |
| Web 前端       | 人机交互、地图可视化（4 个工作面板页签，无前端资产感知）         | 自研（React + OpenLayers） |
| Web 后端       | 会话进程管理、协议桥接、文件与按路径视图服务、设置读写           | 自研（Hono）               |
| Agent 进程入口 | rpc（Web 会话）、json/print（子智能体、脚本）                    | Pi 原生 `main()`           |
| Pi 运行时      | Agent 循环、会话、压缩、模型目录、可选原生 MCP、Skills           | 原生                       |
| RSPi 扩展层    | 内部资产账本、本地遥感与视觉核验、规划、子智能体、记忆、审批、交付、系统提示词替换 | 9 个 inline extension      |
| 本地状态       | 内部账本、视图缓存、FTS 索引、任务产物                           | SQLite（WAL）+ 文件系统    |

---

## 4. 仓库结构

```
rspi/
├── package.json                 # pnpm workspace 根；engines.node >= 24
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── packages/
│   ├── cli/
│   │   └── src/
│   │       ├── bin.ts           # 设置环境变量 → 迁移遗留提示词 → 分发 init/web/doctor → 调用 Pi main()
│   │       ├── extensions.ts    # 按顺序组装 inline extensions
│   │       ├── init.ts          # 生成 ~/.rspi 骨架（不复制提示词）与 migrateLegacyPrompt()
│   │       ├── web.ts           # rspi web 参数解析、服务启动与浏览器打开
│   │       └── doctor.ts        # 检查 Node、rspi.json 严格配置、遗留提示词、SQLite FTS5、Pi RPC 探针与可选 MCP 状态
│   ├── server/                  # rspi web 后端（Hono + @hono/node-server + ws）
│   │   └── src/
│   │       ├── app.ts           # 路由组装、CRS 接口、静态资源（web 构建产物）与优雅关闭
│   │       ├── security.ts      # token/cookie 鉴权、本地 Host/同源校验与路径安全拦截
│   │       ├── sessions/        # 会话管理器：RpcClient 进程池、事件缓冲、游标恢复、首句自动命名（auto-title）、对话生命周期与 TTL 回收
│   │       ├── ws/              # 每会话 WebSocket 网关：事件/历史/工作区变更下行、命令和 UI 响应上行
│   │       ├── routes/          # projects / sessions / catalog（含 session-meta.json 归档）/ ledger（任务与按路径视图）/ settings（model-providers、pi-mcp、agents、skills、tools、map、permissions）
│   │       ├── files/           # 文件服务（支持 HTTP Range）、路径白名单、上传落盘（支持自动重命名）、inputs/ 删除与项目记忆文件
│   │       └── views/           # node:worker_threads 按文件路径栅格视图渲染与缓存
│   ├── web/                     # 前端（React + Vite + Tailwind + Zustand + OpenLayers + Geist + Reicon）
│   │   └── src/
│   │       ├── app/             # 可拖拽/折叠三栏布局、会话侧栏、对话主区、工作区面板（4 页签）、偏好设置弹窗与 Toast
│   │       ├── stores/          # session / chat / plan / map / ui-requests / layout / workspace
│   │       ├── protocol/        # REST 客户端、自动重连 WS 客户端、事件路由
│   │       ├── chat/            # 消息流、工具卡片注册表、输入框（+ 菜单、/ 斜杠命令面板、模型/思考强度与权限切换器）
│   │       ├── components/      # Reicon 图标包装、Markdown 渲染、分组工具选择器（tool-picker）、基础 UI 控件（含带安全三角区的多级级联菜单 menu-sub）
│   │       ├── map/             # OpenLayers 全画幅图层管理、按路径概览/窗口栅格与矢量图层、在线/天地图底图与投影注册
│   │       ├── panels/          # plan / files / report / settings（model&agent / connectors&skills / map / permissions / memory）
│   │       └── dialogs/         # 非阻塞内联审批卡片、计划确认卡片与回退弹窗
│   ├── protocol/                # 前后端共享的 TS 类型：WS 消息、REST DTO、rspi-* 条目结构
│   ├── core/                    # 不依赖 Pi UI 的共享基础设施
│   │   └── src/
│   │       ├── config.ts        # rspi.json 加载、合并与 TypeBox 严格校验（additionalProperties: false）
│   │       ├── paths.ts         # 全局/项目/任务路径
│   │       ├── db/              # node:sqlite 连接（WAL + busy_timeout）、v3 迁移、各表 DAO
│   │       ├── registry/        # GeoAsset 内部账本、伴随文件发现与复合哈希缓存（files.ts）、登记与查询
│   │       ├── task-store.ts    # 计划状态（会话 CustomEntry + plan.json）
│   │       ├── tool-catalog.ts  # 静态工具目录单一事实来源（供后端工具列表与 CLI 审计共享）
│   │       ├── subagent-roles.ts # 子智能体角色 Markdown 解析、校验与安全 YAML 序列化
│   │       └── policy.ts        # 审批规则匹配、bash 解析
│   ├── extensions/              # 每个目录导出一个 ExtensionFactory
│   │   ├── permission/
│   │   ├── assets/
│   │   ├── plan/
│   │   ├── subagent/
│   │   ├── memory/
│   │   ├── report/
│   │   ├── context/
│   │   └── prompt/
│   └── geo/                     # 本地遥感工具库（纯 TS）+ 注册这些工具的扩展
│       └── src/
│           ├── raster/          # geotiff.js：元数据、窗口读取、概览层、统计、窗口级指数
│           ├── vector/          # 带 CRS 守卫的矢量量算、空间关系、IO
│           ├── crs/             # proj4 + EPSG 定义、坐标框架
│           ├── view/            # 视图渲染：拉伸、合成、叠加、可逆映射、PNG 编码
│           └── extension.ts
├── resources/                   # 内置系统提示词与 rspi init 模板
│   ├── SYSTEM.md                # 内置角色中立系统提示词（随 CLI 构建复制到 dist/，rspi init 不复制）
│   ├── agents/                  # data-inspector / rs-analyst / reporter
│   └── settings.json / models.json / mcp.json / rspi.json
├── DESIGN.md                    # 前端界面设计规范（眠海 / Sleeping Sea）
└── docs/
```

---

## 5. 运行时目录布局

```
~/.rspi/                         # Pi agentDir（通过 PI_CODING_AGENT_DIR 指定）
├── settings.json                # Pi 设置：sessionDir、defaultTools、compaction 等
├── models.json / mcp.json       # 模型提供方覆盖/自定义模型 / 可选 MCP 服务器
├── auth.json / mcp-auth.json    # 凭据（由 Pi 管理）
├── SYSTEM.md（可选） / AGENTS.md # SYSTEM.md 仅在用户自定义系统提示词时存在
├── rspi.json                    # RSPi 专有配置（严格校验）
├── projects.json / session-meta.json  # Web 登记项目与非侵入式会话归档状态
├── agents/*.md  skills/  prompts/
└── memory/{user,lessons}.md

<workspace>/
├── AGENTS.md
├── .pi/
│   ├── settings.json / mcp.json / rspi.json / skills/ / prompts/ / agents/   # 项目覆盖（需项目信任）
│   ├── sessions/                # 会话 JSONL
│   └── rspi/
│       ├── memory/{project,datasets,lessons}.md
│       ├── views-cache/         # 按路径与文件版本缓存的栅格视图 PNG
│       └── index.db             # 内部资产账本 / 哈希缓存 / FTS / 任务索引（user_version=3）
└── outputs/<task-id>/           # 例：20261126-101530-flood-extent
    ├── plan.json                # 只由父会话写入
    ├── manifest.json            # 任务结束时从账本导出
    ├── report.md
    ├── artifacts/               # 任务产物
    ├── views/                   # geo_view 生成的 PNG 和对应的映射 JSON
    └── steps/<step-id>/         # 子智能体工作目录
```

> [!NOTE]
> Pi 的项目配置目录名 `.pi` 是写死的（`CONFIG_DIR_NAME` 读取的是 Pi 自身的 `piConfig`），因此 RSPi 的项目数据放在 `.pi/rspi/` 下。

---

## 6. 模块设计

### M0 · CLI 启动器（`packages/cli`）

```ts
// bin.ts（示意）
process.env.PI_CODING_AGENT_DIR ??= join(homedir(), ".rspi");
await migrateLegacyPrompt(process.env.PI_CODING_AGENT_DIR); // 清理空或未修改的遗留 APPEND_SYSTEM.md
const [sub, ...rest] = process.argv.slice(2);
if (sub === "init")        await runInit(rest);
else if (sub === "web")    await runWeb(rest);     // packages/server
else if (sub === "doctor") await runDoctor(rest);
else {
  const { main } = await import("@earendil-works/pi-coding-agent");
  // 已核实签名：main(args: string[], options?: { extensionFactories?: InlineExtension[] })
  await main(process.argv.slice(2), { extensionFactories: buildExtensions() });
}
```

- 自动获得 Pi 原生的全部能力：`--mode rpc|json`、`-p`、会话与分支、斜杠命令（`/compact`、`/model` 等，Web 端通过 `prompt` 命令发送）、`rspi mcp list|add`。Pi 自带的交互式 TUI 仍然可以运行，但只用于调试，**不做任何 TUI 专属开发**；扩展只使用 RPC 模式下可用的 UI 能力（`select/confirm/input/editor/notify/setStatus`）。
- `rspi web [--host 127.0.0.1] [--port 8765] [--no-open] [--token TOKEN] [--data-root DIR ...] [--max-sessions 4] [--idle-ttl-ms 1800000]`：启动 Web 后端并自动打开浏览器；绑定非 `127.0.0.1` 地址时必须提供 `--token` 或 `RSPI_WEB_TOKEN`。
- `buildExtensions()` 返回 `{ name, factory }[]`。**加载顺序有语义**（见 §8）。
- 环境变量 `RSPI_SUBAGENT=1` 表示子进程模式：不注册 `dispatch`，审批改为无人值守。
- `rspi doctor` 检查：Node 版本（≥24）、`rspi.json` 严格配置校验（`loadConfig` 存在非法/遗留字段时输出 `FAIL` 并逐条列出）、遗留系统提示词检查（若存在用户修改过的 `~/.rspi/APPEND_SYSTEM.md` 输出 `SKIP` 提示）、`node:sqlite` 是否支持 FTS5（缺失时报告降级为 LIKE）、Pi RPC 探针（`get_state`、`entry_appended`、`get_entries` 回放与扩展 UI 通知），以及已启用可选 MCP 服务的状态（未启用任何服务时 `SKIP`）。

### M1 · 模型与角色路由

`~/.rspi/models.json` 存放用户提供方配置与覆盖：对 Pi 内置预设厂商，目录内模型的视觉输入（`input`）与深度推理（`reasoning`）由 Pi 模型目录自动提供，后端禁止以同 ID 覆盖目录模型（保存时自动清理历史同 ID 覆盖并保留用户附加的目录外模型）；自定义 OpenAI 兼容服务支持手动配置能力，并由远端发现接口按「已核实的原生字段（首期 OpenRouter）→ Pi 目录匹配 → 名称启发式」提供初始值。

| 角色                  | 生效方式                                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 主智能体（规划/执行） | Pi `defaultModel` / `/model`                                                                                                                                                                       |
| 视觉核验              | `rspi.json → roles.vision`：主模型不支持图像时，`geo_view` 可调用该模型生成文字描述返回（v1 可选）                                                                                                |
| 子智能体角色          | 由 `agents/*.md` 的 `model:` 指定，未指定则继承父会话；以 `--model` 传给子进程                                                                                                                   |
| 压缩摘要              | `roles.compaction`：在 `session_before_compact` 中改用该模型（参照官方 custom-compaction 示例）；未配置则走 Pi 默认                                                                                |
| 会话标题              | Web 后端 `sessions/auto-title.ts` 在未命名会话的首条真实用户消息后，使用当前活动模型（回退全局默认模型）异步生成简短标题并写入 `session_info`；`rspi.json → roles.title` 预留为专用小模型配置位 |

### M2 · 可选 MCP 连接（Pi 原生）

核心能力完全本地运行，默认 `~/.rspi/mcp.json` 中 `mcpServers` 为空。需要扩展外部工具时，用户可按需配置 HTTP 或 Stdio MCP 服务：

```json
{
  "autoEnableCodemode": false,
  "mcpServers": {
    "my-mcp": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${MY_MCP_TOKEN}" },
      "exposure": "deferred",
      "toolExposure": {},
      "timeout": 600,
      "description": "Optional external MCP server"
    }
  }
}
```

- **工具发现**：`deferred` 工具不预先声明；`tool_search`（BM25）搜到后，Pi 在下一次请求中声明其 schema。高频工具可通过 `toolExposure` 设为 `direct`。
- **资源**：使用原生 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`。
- **长任务与大结果**：按服务器配置 `timeout`，progress 通知重置超时；Esc 中止时发送 cancel；**Pi 不会自动重试 tool call**，仅重试连接与资源读取。超过 20KB 的文本结果由原生截断中间部分，全文另存为临时文件。
- **边界**：RSPi 仅保留 Pi 原生 MCP 连接能力，不内置远程文件传输适配器，也不对任何特定 MCP 服务的路径格式或产物协议做硬编码假设。

### M3 · 内部地理资产账本（`core/registry` + `extensions/assets`）

资产账本仅在后端与扩展内部运行，供 Agent 与子智能体记录、检索与校验遥感数据属性，**不向前端暴露资产面板或 REST 资产接口**。

#### 3.1 GeoAsset 数据结构

```ts
interface GeoAsset {
  assetId: string;                       // 项目内稳定 ID：a1, a2, ...
  taskId?: string;
  localPath?: string;                    // 相对工作区
  companions?: string[];                 // 伴随文件
  compositeHash?: string;                // sha256(主文件 + 已排序的伴随文件)
  kind: "raster" | "vector" | "image" | "table" | "report" | "other";
  dataRole?: "quantitative" | "categorical" | "display_only" | "metadata";  // v1 不自动推断
  spatial?: {
    frame: "pixel" | "projected" | "geographic";
    crs: string | null;                  // EPSG:32650 / EPSG:4326 / null
    width?: number; height?: number;
    pixelSize?: [number, number];
    bboxWgs84?: [number, number, number, number];
    parentTransform?: { parentId: string; affine: number[] };  // 裁剪/视图回溯
  };
  spectral?: { bandCount: number; dtype: string; nodata?: number | null;
               validRatio?: number; bandSemantics?: string[] };  // bandSemantics v1 不自动推断
  producedBy?: { tool: string; toolCallId: string; stepId?: string; args?: unknown };
  notes?: string;
}
```

**SQLite 表**（`index.db`，`user_version = 3`，`journal_mode=WAL`，`busy_timeout=5000`）：`assets`、`asset_files`（每个文件的 realpath/size/mtime/sha256）、`hash_cache`、`tasks`、`sessions_fts`。旧版（`v1`/`v2`）升级至 `v3` 时自动删除历史 `remote_refs` 与 `transfer_usage` 表并保留既有资产与任务记录。

#### 3.2 资产的登记时机

| 时机     | 来源                                                                  |
| -------- | --------------------------------------------------------------------- |
| 勘查     | 对本地文件调用 `geo_inspect`，自动登记并补全 spatial/spectral 字段  |
| 本地生成 | geo 工具的输出（窗口指数、视图 PNG 等）登记为对应角色（视图为 `display_only`） |
| 手工     | `asset_annotate` 补充 `dataRole`、`bandSemantics`、`notes`    |

#### 3.3 资产工具

| 工具               | 说明                                     |
| ------------------ | ---------------------------------------- |
| `asset_list`     | 按任务、类型或关键词列出内部资产（精简格式） |
| `asset_info`     | 查看完整资产记录                         |
| `asset_annotate` | 补充语义字段（`dataRole`/`bandSemantics`/`notes`） |

**上下文注入**：`before_agent_start` 写入 `sections["rspi_assets"]`，只包含当前任务的资产和输入资产，一行一个，最多约 40 行，其余资产通过 `asset_list` 查询：

```
a1 raster  data/scene.tif  EPSG:32650 4b uint16 10980x10980 10m
a2 raster  outputs/t1/ndvi.tif  EPSG:32650 1b float32  (by geo_index)
```

#### 3.4 `display_only` 定量守卫

`extensions/assets` 的 `tool_call` 钩子仅负责 `display_only` 守卫：当调用定量分析工具（`geo_index`、`geo_band_stats` 或非查看类 `mcp__*` 工具）时，检查入参（跳过 `output*` / `out_*` / `dest*` 等输出类字段）是否引用了 `dataRole === "display_only"` 或由 `geo_view` 生成的视图 PNG，命中则拦截并提示改用原始定量影像。不再执行任何路径自动上传、句柄改写或 `tool_result` 远程下载。

#### 3.5 伴随文件与复合哈希（`packages/core/src/registry/files.ts`）

| 类别     | 随主文件关联登记                                                                                                                                                                                                |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 栅格     | `.aux.xml`、World File `.tfw/.tifw/.jgw/.pgw/.wld`、RPC `.rpc/.rpb/_rpc.txt`、外部掩膜 `.msk`、ENVI `.hdr`（同时支持无扩展名 ENVI 主文件自动发现 `.hdr`/`.aux.xml`/`.msk` 并归类为 `raster`） |
| 矢量     | Shapefile `.shx/.dbf/.prj/.cpg/.qix`                                                                                                                                                                          |
| 不纳入哈希 | `.ovr` 金字塔                                                                                                                                                                                                 |

- `compositeHash` = sha256（主文件哈希 + 按名称排序的伴随文件哈希）。任何一个伴随文件变化，缓存都会失效。
- 单个文件的哈希通过 `hash_cache(realpath, size, mtime) → sha256` 缓存，文件未变化时不重复计算。

### M4 · 本地遥感基础工具（`packages/geo`）

**定位**：纯 TS、零原生依赖，**只负责轻量本地遥感分析**（不设未实现的重型计算后端层）。依赖 `geotiff`、`proj4`（附 EPSG 定义）、`@turf/turf`、`pngjs`。

| 工具                   | 功能                                                                                                                        | 边界                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `geo_inspect`        | 尺寸、波段、dtype、CRS/坐标框架、地理变换、bbox（原生坐标 + WGS84）、nodata、有效像元比例、概览层级；**自动登记资产** | 只读；只支持 GeoTIFF/COG                                                                                                     |
| `geo_band_stats`     | 逐波段统计、分位数、直方图，考虑 nodata；支持窗口/AOI                                                                       | 大图优先在概览层上采样                                                                                                       |
| `geo_index`          | NDVI/NDWI/MNDWI/NDBI/EVI/SAVI，统计结果 + 阈值面积                                                                          | **只处理窗口或下采样后不超过约 16MP 的数据**；超出时提示“运算超过像元上限，请缩小窗口或指定 maxSize”。输出小尺寸 GeoTIFF，标记为中间结果 |
| `geo_coords`         | 坐标系转换；像素 ↔ 地图坐标；**视图像素 ↔ 原图像素 ↔ 地图坐标**（通过 `viewId`）                                 | —                                                                                                                           |
| `geo_vector_measure` | 面积、长度、质心、外包框                                                                                                    | 必须声明坐标框架（见下）                                                                                                     |
| `geo_vector_relate`  | 相交、包含、在内、距离、缓冲区                                                                                              | 不同文件各自声明坐标框架。第二输入可从账本读取或用 `otherFrame` 与 `otherCrs` 指定                                           |
| `geo_vector_io`      | GeoJSON 读取、过滤、属性汇总、写出                                                                                          | —                                                                                                                           |

**CRS 守卫**（所有矢量工具）：

| 坐标框架                    | 计算方式                                                                             | 输出单位                                                           |
| --------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `geographic`（EPSG:4326） | turf 大地测量                                                                        | m / m²                                                            |
| `projected(EPSG:x)`       | 在投影平面上计算（同时给出单位）；需要大地测量值时先用 proj4 转到 4326 再计算        | 投影单位（通常为 m）                                               |
| `pixel`                   | 欧氏平面计算                                                                         | px / px²；**仅当提供 `pixelSize` 或地理变换时**才换算为米 |
| 未声明                      | 先从资产账本中读取坐标框架；读取不到就**拒绝输出米制结果**，返回需要补充的信息 | —                                                                 |

### M5 · 视觉感知与核验（`packages/geo/view` + `extensions/context`）

**`geo_view` 工具**

```ts
{
  asset: string;                                   // assetId 或路径
  mode: "overview" | "window" | "bbox";
  window?: [x: number, y: number, w: number, h: number];  // 原图像素
  bbox?: [number, number, number, number]; bboxCrs?: string;
  bands?: number[];                                // 1 个或 3 个
  stretch?: "rgb_percentile" | "false_color" | "sar_db" | "categorical";
  overlays?: Array<{ asset: string; style?: { color?: string; opacity?: number; fill?: boolean } }>;
  maxSize?: number;                                // 输出长边，默认 1024
  grid?: boolean;                                  // 叠加坐标网格和刻度
}
```

- **Look**：`overview` 优先读取概览层或下采样数据，叠加网格，便于后续按格子定位。
- **Zoom**：`window` / `bbox` 读取原分辨率窗口。每张视图生成一个 `viewId`，把映射关系（视图像素 → 原图像素 → 地图坐标）写入 `views/<viewId>.json`，并作为 `parentTransform` 登记。模型在图上指出位置后，可以通过 `geo_coords { viewId }` 换算回原图坐标。
- **Overlay**：可以叠加矢量（检测框、多边形、路网）或掩膜/分类栅格，用于结果的视觉自检。叠加前按 CRS 自动转换坐标；没有 CRS 时按像素框架叠加。
- **拉伸方式**：
  - `rgb_percentile`：光学影像，2–98 百分位拉伸；
  - `false_color`：多光谱影像，指定三个波段；
  - `sar_db`：先换算为 10·log10，再按百分位拉伸；
  - `categorical`：调色板着色，并附图例。
- **输出**：PNG 登记为 `display_only` 资产（不允许当作定量数据使用）。主模型支持图像时返回 `{type:"image"}` 块；不支持时，如果配置了 `roles.vision` 就返回视觉模型生成的文字描述，否则只返回映射信息和路径。

**图像上下文预算**（`extensions/context`，`context` 钩子，只修改发给模型的副本，不改动会话记录）：

- 只保留最近 `imageBudget.keep`（默认 3）个含图像消息里的原图，更早的图像块替换为 `[图像已省略：views/v12.png（viewId v12）]`。
- 为了减少缓存失效，按批次淘汰：图像数超过 `keep + slack`（默认 slack=3）时，才一次性淘汰到只剩 `keep` 张。

### M6 · 任务与规划（`extensions/plan`）

**核心概念**：一个任务对应一个计划，也对应一个 `outputs/<task-id>/`。简单请求是一个单步的隐式任务，在第一次产生产物时创建。

**三阶段流程（先勘查、后规划）**

```mermaid
flowchart LR
  S0["阶段 0 · 数据体检<br/>只读、无需审批<br/>geo_inspect / geo_view overview<br/>登记内部资产"] --> S1["阶段 1 · 方案规划<br/>基于账本属性制定步骤<br/>plan_create → 用户确认"]
  S1 --> S2["阶段 2 · 执行与核验<br/>派遣 / 直接执行<br/>geo_view overlay 核验<br/>plan_update 修订"]
  S2 --> S3["收尾<br/>report_write / 导出 manifest"]
```

**计划结构**（存为会话 `appendEntry("rspi-plan")`，并同步写入 `plan.json`，**只由父会话写**）：

```ts
interface Plan {
  taskId: string; goal: string;
  status: "draft" | "approved" | "running" | "done" | "failed" | "cancelled";
  inputs: string[];                         // assetId，必须已经勘查过
  steps: Array<{
    id: string; title: string;
    executor: "main" | string;              // "main" 或子智能体角色名
    dependsOn: string[];
    inputs?: string[]; tools?: string[];
    status: "pending" | "running" | "done" | "failed" | "skipped";
    result?: { summary: string; assets: string[]; verified?: boolean };
    metrics?: { startedAt?: string; endedAt?: string; model?: string;
                tokens?: number };
  }>;
  revisions: Array<{ at: string; reason: string; diff: string }>;
}
```

| 工具/命令       | 说明                                                                                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan_create` | 校验 `inputs` 中的资产都已勘查过；没勘查过的会被拒绝，并提示先执行阶段 0。复杂任务通过 `ctx.ui.select` 请用户选择“执行 / 修改 / 取消”；无界面时按配置决定                                                                               |
| `plan_update` | 更新步骤状态和结果，或在运行步骤结束后修订结构。修订会重置变更步骤及其下游进度，并写入 `revisions`                                                                                                                                     |
| `plan_ready`  | 返回依赖已满足的步骤，供模型决定并行派遣                                                                                                                                                                                               |
| `/plan`       | 支持 `/plan [on\|off\|<任务描述>]`：无参数或 `on`/`off` 切换只读规划模式；附带任务描述时自动进入只读规划并直接派发用户消息。只读模式下允许勘查、预览、工具发现和明确声明只读的 MCP 查询，拦截修改类操作，bash 仅允许白名单内的只读命令 |

- **上下文注入**：`sections["rspi_task"]` 写入计划摘要和任务目录（不受压缩影响）。
- **推送到 Web**：每次计划创建或变更时，调用 `pi.appendEntry("rspi-plan", plan)`。这个条目不进入模型上下文，但会通过 RPC 的 `entry_appended` 事件实时推给前端计划面板。计划确认用 `ctx.ui.select`，标题中带上 `taskId`；前端把它渲染成“计划卡片 + 执行 / 修改 / 取消”的内联确认卡片。
- **斜杠命令**：保留 `/plan`、`/yolo`、`/memory` 等扩展命令（已移除 `/todos`），Web 端通过输入框 `/` 向上展开的命令面板或 `+` 统一菜单触发，并与前端预置 `/compact` 及 RPC 动态发现的命令和 Skills 自动合并。

### M7 · 子智能体（`extensions/subagent`）

**执行模式**：子进程（与 Pi 官方 subagent 示例一致）。选择理由：Node 是单线程，进程内的大图统计会阻塞整个会话进程；子进程有崩溃和内存隔离；冷启动约 1–2 秒，相比完整遥感分析步骤可以忽略。

**角色定义**（`~/.rspi/agents/*.md`；项目里的 `.pi/agents/*.md` 需要项目信任）：

```markdown
---
name: rs-analyst
description: Execute approved remote sensing analysis and verification steps
tools: read,grep,find,ls,tool_search,asset_list,asset_info,geo_*,mcp__*
maxTurns: 30
---
Carry out the assigned remote sensing step using local geo tools (and optional connected MCP tools when needed). Verify results against original imagery. Return the evidence asset IDs, methods, CRS, units and limitations.
```

模板角色：`data-inspector`、`rs-analyst`、`reporter`。

**`dispatch` 工具**：`{ tasks: Array<{ agent; prompt; stepId? }> }`，一次 1–8 个任务，最多 4 个并发。

- **启动方式**：`rspi --mode json -p --no-session [--approve] [--model <m>] --tools <list> --append-system-prompt <role.md>`，并设置环境变量 `RSPI_SUBAGENT=1`、`RSPI_TASK_ID`、`RSPI_STEP_ID`、`RSPI_STEP_DIR=outputs/<task-id>/steps/<stepId>`。只有父会话已信任项目时才传 `--approve`，否则子进程会跳过 `.pi/mcp.json` 等项目资源。子进程继承同一份角色中立的 `SYSTEM.md`，并通过 `--append-system-prompt` 追加角色指令。
- **数据**：子进程的 `rspi_assets` 注入本任务的内部资产摘要，可直接按工作区路径或内部 `assetId` 使用本地遥感工具（或按需调用可选已连接 MCP 工具）。
- **并发约束**：
  - 子进程只写账本（SQLite WAL）和 `RSPI_STEP_DIR`；
  - `plan.json` 只由父会话根据派遣结果更新；
  - `manifest.json` 在任务结束时由父会话从账本导出；
  - 子进程中的 ask 一律按 deny 处理；默认不提供 bash；深度为 1。
- **回传**：最终摘要、新登记的 assetId 列表和 usage；每个任务的回传最多 50KB，完整事件流保留在 `details` 中。
- **中止**：先发 SIGTERM，5 秒后仍未退出则发 SIGKILL。
- **用量**：解析子进程事件中的 usage，累加到工具结果的 `usage`，计入父会话统计；同时写入对应步骤的 `metrics`。

### M8 · 记忆（`extensions/memory`）

| 层           | 载体                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| 工作记忆     | 当前会话分支（由压缩管理）                                                                            |
| 会话记忆     | `.pi/sessions/*.jsonl`（树状，支持 `/tree`、fork、resume）                                        |
| 长期（全局） | `~/.rspi/memory/{user,lessons}.md`                                                                  |
| 长期（项目） | `.pi/rspi/memory/{project,datasets,lessons}.md`（`datasets.md` 记录传感器、区域、数据特性等经验） |
| 历史检索     | `index.db` 中的 `sessions_fts`（FTS5）                                                            |

- **工具**：`memory_view`、`memory_write`（按标题追加或替换，并写明来源和日期）、`memory_search`（记忆文件 + 会话历史）。
- **注入**：`sections["rspi_memory"]` 只包含标题索引和摘要，上限约 2k token。
- **写入时机**：用户说“记住”，或模型发现可复用的经验时主动写入。`/memory` 可查看和编辑。会话结束时的反思提炼可选，默认关闭。
- **索引**：`message_end` 时增量写入；`session_start` 时补齐尚未索引的会话。

### M9 · 上下文管理

| 维度     | 机制                                                                                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文本     | Pi 默认自动压缩；可通过 `compaction.modelOverrides` 按模型调整                                                                                                              |
| 图像     | M5 图像预算（`context` 钩子批次淘汰）                                                                                                                                     |
| 状态     | 任务、资产、记忆、环境信息都放在 system prompt sections 中（`rspi_task` / `rspi_assets` / `rspi_memory` / `rspi_env`），不受压缩影响，Pi 以差异方式更新，对缓存友好 |
| 工具输出 | MCP 结果在 20KB 处截断；geo 工具只返回摘要，全量结果落盘；子智能体回传上限 50KB                                                                                             |

### M10 · 权限审批（`extensions/permission`，第一个加载）

```json
{
  "permissions": {
    "rules": [
      { "tool": "bash", "action": "ask" },
      { "tool": "write", "action": "allow", "paths": ["./**"] },
      { "tool": "edit",  "action": "allow", "paths": ["./**"] }
    ],
    "bashAllowlist": ["ls", "cat", "head", "gdalinfo", "file", "du"]
  }
}
```

**判定顺序**：

1. 开启了 `/yolo` → 放行（支持 `/yolo [on|off|default|yolo]`，变更写入 `rspi-permission` 自定义条目并按会话持久化；Web 端亦可通过输入框权限按钮直接切换）。
2. 匹配 `rules`：精确工具名优先，其次按顺序取第一个匹配的通配规则；规则可以带路径条件。
3. 参考 MCP 注解：`readOnlyHint` 放行，`destructiveHint` 需确认。
4. 默认规则：只读内置工具放行；工作区内的写入放行，工作区外需确认；bash 需确认；其余可选 MCP 工具放行（如需区分高开销或写入类外部工具，可通过 `rules` 通配配置）。

**bash 白名单的安全匹配**：命令中出现任一 Shell 元字符（`; & | \` $ ( ) < >` 和换行）就**不走白名单**，直接进入 ask。没有元字符时用 shell-quote 拆分参数，只看第一个词是否在白名单中，并要求所有路径参数都位于工作区内。

**交互**：ask 通过 `ctx.ui.confirm(..., { blockedKind: "permission" })` 询问用户。Web 会话运行在 RPC 模式下（`ctx.hasUI === true`），询问会通过扩展 UI 子协议转给后端，再推送到浏览器弹窗。**不设超时**，浏览器断开时请求一直挂起，重连后再次弹出。没有界面时（子智能体的 json/print 模式）按 deny 处理，并返回原因。

### M11 · 系统提示词与上下文文件（`extensions/prompt`）

- **内置系统提示词（直接替换 Pi 默认提示词）**：
  - 随 CLI 构建将 `resources/SYSTEM.md` 复制到 `packages/cli/dist/SYSTEM.md`；`extensions/prompt` 固定从 `join(dirname(process.argv[1]), "SYSTEM.md")` 读取并缓存（不做仓库路径回退猜测）。
  - 在 `before_agent_start` 中，若 `!event.systemPromptOptions.customPrompt`（即未通过 `--system-prompt`、受信任项目 `.pi/SYSTEM.md` 或用户 `~/.rspi/SYSTEM.md` 提供自定义提示词），直接将内置 `SYSTEM.md` 写入 `event.systemPromptOptions.customPrompt`；内置文件缺失时不覆盖并通过 `ctx.ui.notify` 告警。由此保证默认绝不回落到 Pi 编程助手提示词。
  - **角色中立与自包含**：`SYSTEM.md` 由父会话与子智能体共用（不引用 `plan_create`、`dispatch`、`report_write` 等父会话专属工具），内容涵盖轻量化通用遥感 Agent 定位、工具使用规则（修改前先读取、优先专用工具、清晰给出路径、回复简洁）、先勘查后分析、`display_only` 守卫、空间坐标/CRS/波段与单位规范、五类证据状态（`observed` / `inferred` / `insufficient_evidence` / `not_observed` / `execution_failed`）与按配置语言回复。
  - **不清空 `appendSystemPrompt`**：子智能体 `--append-system-prompt` 角色指令与项目 `.pi/APPEND_SYSTEM.md` 均经由该字段注入。
- **分发与迁移**：`rspi init` 不复制提示词文件，`~/.rspi/SYSTEM.md` 仅在用户自定义后才存在，保证 RSPi 升级后内置提示词随版本更新。CLI 启动时调用 `migrateLegacyPrompt(agentDir)` 自动删除空文件或未修改的遗留 `~/.rspi/APPEND_SYSTEM.md`；用户修改过的则保留并由 `rspi doctor` 提示合并后删除。
- **动态部分**：通过 `before_agent_start` 更新 `systemPromptOptions.sections["rspi_env"]`，仅保留运行时事实（回复语言与父/子会话标识，不重复输出 `Workspace:`）；仅在 `RSPI_SUBAGENT !== "1"` 时注入简短的父会话专属流程（先勘查后 `plan_create`、`dispatch` 派发与 `report_write` 交付）。
- **项目上下文与可选 MCP**：使用原生 `AGENTS.md`；已连接外部 MCP 服务时由 Pi 原生写入 `mcp_servers` section。

### M12 · Skills

- 使用原生机制：`~/.rspi/skills/`、`.pi/skills/`、`.agents/skills/`；v1 不内置任何 skill。
- **定位**：将来承载行业分析 SOP（洪水评估、火烧迹地、建筑变化检测、SAR 目标判读等）。约定 SOP 类 skill 写明“阶段 0 需要勘查哪些属性”和“推荐的计划模板”，与 M6、M3 衔接。

### M13 · 交付与报告（`extensions/report`）

- **任务目录管理**：提供 `getTaskDir()`。
- **`manifest.json`**：在写入报告与任务结束时**从账本导出**本任务的资产，包括 `crs`、`bboxWgs84`、`dataRole`、`producedBy`、`sha256`，以及任务级指标（总耗时、模型、token）。
- **`report_write`**：模型提供结构化结论（每条带证据状态和证据 assetId），工具生成 `report.md`，内容包括嵌入的视图、结论表、方法与工具链、核验情况和局限说明。新用户回合会为独立报告创建隐式任务。修订此前完成的报告时传入 `taskId`。
- **Web**：任务完成时追加 `rspi-report` 条目（报告路径和摘要），前端报告面板渲染 `report.md`，并直接基于 `report.artifacts` 提供产物下载。

### M14 · Web 后端（`packages/server`）

**进程模型**

```mermaid
flowchart LR
  B["浏览器标签页（可多个）"] <-- "WS /ws/sessions/:id" --> G["会话管理器"]
  G -- "RpcClient" --> P1["rspi --mode rpc<br/>会话 A（cwd=项目 1）"]
  G -- "RpcClient" --> P2["rspi --mode rpc<br/>会话 B（cwd=项目 2）"]
  P1 -- "spawn" --> C1["子智能体<br/>--mode json -p"]
```

- **会话管理器**：
  - 每个活动会话对应一个 `rspi --mode rpc` 子进程（cwd 为项目目录，`--session` 指向会话文件以便恢复）；
  - 最大活动会话数可配置（默认 4）；
  - 回收：会话**空闲**（没有任务在跑、也没有挂起的审批）超过 TTL（默认 30 分钟）才回收子进程，下次打开时从会话文件恢复；修改模型提供方或 MCP 配置后亦自动回收空闲会话以使新配置生效；
  - 归档只读：会话归档状态非侵入式存储于 `~/.rspi/session-meta.json`，归档时会立即关闭活动子进程并中止正在进行的打开请求；已归档会话禁止打开 RPC 进程或建立 WebSocket 连接（返回 HTTP 409），历史记录仅支持从磁盘只读读取；
  - 首句自动命名：对尚未命名的会话，首条真实用户消息发出后在后端异步调用当前活动模型（回退全局默认模型）生成简短标题并持久化；
  - 后端退出时结束所有子进程。
- **事件缓冲**：每个会话在内存中保留最近的事件环形缓冲（按序号），并记录最后一个会话条目 ID。多个标签页可以同时订阅同一会话。
- **断线恢复**：前端重连时带上 `lastSeq`（及可选 `lastEntryId`）→ 先补发缓冲中的事件；序号已超出缓冲范围时，用 RPC `get_entries { since }` 从会话文件补齐并下发 `history` 帧，再衔接未落盘的尾部实时事件，最后重新下发所有挂起的 `extension_ui_request`。
- **审批挂起**：扩展 UI 对话框请求在后端登记为“挂起”，直到有任意一个标签页回复、超时或结束（同时向其余标签页广播 `ui_resolved`）；未设超时时**不会自动超时拒绝**。

**结构化状态的三条通道**（RPC 扩展 UI 的 `setWidget` 只支持字符串行，不适合传结构化数据）：

| 通道             | 载体                                                                                              | 内容                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 持久状态         | `pi.appendEntry("rspi-*")` → RPC `entry_appended` 事件（不进入模型上下文，写入会话，可重放） | `rspi-plan`（计划变更）、`rspi-asset`（内部资产登记，前端仅用于触发文件树刷新）、`rspi-task`（任务开始/结束）、`rspi-report`、`rspi-permission`（每会话默认/YOLO 模式）                 |
| 高频进度         | 工具的 `onUpdate` → `tool_execution_update`                                                  | 子智能体流式进度、长 MCP 调用进度                                                                                                                                                        |
| 交互与工作区变更 | 扩展 UI 子协议 + `project_change` 广播                                                          | 审批、计划确认、输入、通知、状态栏；文件（`rspi-files`）、项目记忆（`rspi-memory`）与设置（`rspi-settings`：`models`/`permissions`/`mcp`/`map`/`agents`/`skills`/`project-trust`）变更同步 |

全量查询走 REST：后端以**只读方式**打开项目的 `index.db`（WAL 模式下读写互不阻塞），提供计划、任务列表与视图缓存哈希查询（不再对外暴露 `/assets` REST 接口）；写入始终由 Agent 进程负责。

**WebSocket 消息**（`packages/protocol` 定义共享类型，连接路径 `/ws/sessions/:id?lastSeq=&lastEntryId=`）：

| 方向 | 类型                                                                                                         | 说明                                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 下行 | `event`                                                                                                    | `{ seq, payload, replayed? }`：透传 Pi 会话事件（message/tool/agent/compaction/entry_appended 等）                                                                |
| 下行 | `history`                                                                                                  | `{ seq, entries, leafId }`：缓冲未命中时按条目 ID 合并历史，再从 `seq` 衔接实时事件                                                                             |
| 下行 | `project_change`                                                                                           | `{ change }`：工作区文件、记忆或设置变更通知，驱动前端局部刷新                                                                                                    |
| 下行 | `ui_request`                                                                                               | 扩展对话框或通知                                                                                                                                                    |
| 下行 | `ui_resolved`                                                                                              | `{ id }`：对话框已被答复、超时或结束，通知其他订阅标签页关闭弹窗                                                                                                  |
| 下行 | `command_error`                                                                                            | `{ command?, message }`：上行命令校验或 RPC 执行失败时的错误反馈                                                                                                  |
| 下行 | `session_state`                                                                                            | 运行中 / 空闲 / 已回收、`pendingUiCount`、模型、思考强度（`thinkingLevel` / `availableThinkingLevels`）、权限模式（`permissionMode`）、上下文占用、累计用量 |
| 上行 | `prompt`                                                                                                   | `{ text, images?, files?: string[], mode?: "steer" \| "followUp" }`                                                                                                 |
| 上行 | `abort` / `ui_response` / `set_model` / `set_thinking_level` / `set_permission_mode` / `compact` | 对应 RPC 命令（`set_model` 可一并携带 `thinkingLevel`；`set_permission_mode` 切换并持久化会话权限模式）                                                       |

**REST API**

| 方法                        | 路径                                                                                    | 说明                                                                                                                                     |
| --------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| GET / POST / DELETE         | `/api/projects`（及 `DELETE /api/projects/:pid`）                                   | 项目（工作区目录）登记与列表（含 `trusted`/`needsTrust` 状态），存于 `~/.rspi/projects.json`；重复登记已存在路径时支持更新项目名称 |
| PUT                         | `/api/projects/:pid/trust`                                                            | 切换项目显式信任状态（`{ trusted: boolean }`），同步广播 `rspi-settings` 并更新会话池中该项目的运行策略                              |
| GET / POST                  | `/api/projects/:pid/sessions`                                                         | 列出会话（读取 `.pi/sessions` 并合并 `session-meta.json` 归档标记）/ 新建会话                                                        |
| GET / POST / PATCH / DELETE | `/api/sessions/:sid`                                                                  | 查询状态 / 打开恢复（已归档返回 409）/ 重命名或切换归档（`PATCH`）/ 关闭进程或永久删除（`DELETE ?permanent=true`）                   |
| GET                         | `/api/sessions/:sid/commands`                                                         | 动态查询当前活动会话可用的斜杠命令与 Skills 列表                                                                                         |
| GET                         | `/api/sessions/:sid/entries?since=`                                                   | 会话条目（用于首次加载历史；已归档会话直接从磁盘只读返回，不拉起 RPC 进程）                                                              |
| GET                         | `/api/projects/:pid/tasks` / `/tasks/:tid`                                          | 任务列表（支持 `status` 过滤）、`plan.json`、`manifest.json`                                                                       |
| GET                         | `/api/projects/:pid/tree?path=`                                                       | 工作区文件树                                                                                                                             |
| POST                        | `/api/projects/:pid/uploads[?rename=true]`                                            | 上传文件写入 `inputs/`（支持 `?rename=true` 同名自动重命名），广播 `rspi-files` 并返回路径                                         |
| DELETE                      | `/api/projects/:pid/files/*`                                                          | 删除 `inputs/` 下已上传的普通文件（强制 `lstat`/`realpath` 校验，禁止符号链接与越界）                                              |
| GET                         | `/api/files/:pid/*`                                                                   | 文件读取（支持 HTTP Range 与 `?download` 下载）                                                                                          |
| GET                         | `/api/projects/:pid/views/overview?path=&size=&bands=`                                | 按项目相对路径或 `dataRoots` 下绝对路径生成或读取缓存的概览 PNG URL + 元数据（bbox / pixelWindow / crs / frame），强制 `realpath` 校验 |
| GET                         | `/api/projects/:pid/views/window?path=&bbox=&bboxCrs=&size=&bands=`                   | 按路径按需生成窗口视图                                                                                                                   |
| GET                         | `/api/crs/:code`                                                                      | 按数字 EPSG 编号获取 `{ crs, definition }`，供前端用 proj4 注册。例如 `/api/crs/4547`。缺少离线转换条件时返回 422                    |
| GET / PUT / POST / DELETE   | `/api/settings/models` 及 `/models/providers[/:id]`、`/models/providers/discover` | 已添加提供方/模型列表、默认模型与思考强度设置、提供方 CRUD（预设厂商拒绝同 ID 覆盖并仅允许附加目录外模型）及远端模型能力发现             |
| GET / PUT / POST            | `/api/settings/agent` 及 `/agent/prompt/reset`                                    | 主智能体设置（视觉核验模型、子智能体并发数、回复语言、自动反思开关）与全局 `SYSTEM.md`（`systemPrompt` / `systemPromptCustomized`）读写/重置删除 |
| GET / POST / PUT / DELETE   | `/api/settings/subagents` 及 `/subagents/:name[/reset]`                           | 全局与已信任项目级（`.pi/agents/*.md`）子智能体角色 CRUD 与内置默认角色恢复（带 `realpath` 与信任复核）                                |
| GET / PUT / POST / DELETE   | `/api/settings/mcp`、`/mcp/config` 及 `/mcp/servers[/:name]`                      | 可选外部连接器（MCP）运行态查询与启停、配置查询与 HTTP/Stdio 服务 CRUD（按项目信任范围隔离全局与 `.pi/mcp.json`）                        |
| GET / POST / PUT / DELETE   | `/api/settings/skills`、`/skills/:id[/enabled]` 及 `/skills/import`               | 基于 Pi 原生发现的全局/已信任项目级技能列表、作用域启停（写 `settings.json`）、托管技能 CRUD 及单 `.md`/文件夹导入                      |
| GET                         | `/api/settings/tools`                                                             | 零阻塞静态工具目录 + 当前信任作用域下已配置连接器通配符（`mcp__<ns>__*`）                                                               |
| GET / PUT                   | `/api/settings/map`                                                               | 天地图 API Key（支持 `RSPI_TIANDITU_TOKEN` 环境变量回退）与默认底图样式（`img`/`vec`）读写                                             |
| GET / PUT                   | `/api/settings/permissions`                                                       | 审批规则与 bash 白名单读写（写 `rspi.json`，严格校验下若全局配置含遗留字段返回 409）                                                     |
| GET / PUT                   | `/api/projects/:pid/memory/:file`                                                     | 查看和编辑项目记忆文件（`project.md` / `datasets.md` / `lessons.md`）                                                              |

**安全**：

- 默认只监听 `127.0.0.1`（并校验本地 Host 与同源 Origin / `Sec-Fetch-Site`）；绑定其他地址时必须通过 `--token` 或 `RSPI_WEB_TOKEN` 设置 token（Bearer 头，或首次通过 `/?token=` 换取 `HttpOnly` + `SameSite=Strict` cookie）。
- 文件接口与视图接口均限定在项目目录和配置的数据根目录内（`realpath` 校验），拒绝 `..` 和符号链接越界。
- Web 文件读取和栅格视图在启动时读取全局 `rspi.json` 的 `web.dataRoots`。相对路径以全局配置目录为基准，可重复传入的 `--data-root` 会替换该列表，其相对路径以启动目录为基准。
- 静态前端资源由同一个服务托管。

**视图生成**：概览图和窗口视图复用 `packages/geo/view` 的渲染逻辑，在后端的 worker 线程中执行（`node:worker_threads`，并发上限 2），避免阻塞事件循环；路由按 `local_path` 查询内部账本命中时复用 `compositeHash`，未命中时以文件版本标识 `[dev, ino, size, mtimeNs, ctimeNs]` 参与缓存键（免去多 GB 影像整文件 SHA256 等待），缓存到 `.pi/rspi/views-cache/` 并通过文件接口 URL 返回给前端。

### M15 · Web 前端（`packages/web`）

**视觉与交互规范**：遵循 [DESIGN.md](../DESIGN.md)（眠海 / Sleeping Sea 双主题极简风格：Geist / Geist Mono 字体、Reicon 图标、4px 间距栅格、90/10 中性色与单一强调色、按意图显隐次要控件、桌面端多级级联菜单安全三角区），由 `design-lint.test.ts` 进行自动化校验。

**布局**（左右栏均支持自由拖拽调宽、双击复位与折叠收起；工作区精简为 4 个页签，无资产面板与前端资产感知；设置收拢至独立偏好设置弹窗）：

```
┌────────────┬───────────────────────────┬─────────────────────────────┐
│ 会话侧栏    │ 对话主区                   │ 工作面板（4 个标签页）        │
│ 项目切换    │ 流式 Markdown / 工具卡片   │ 地图 | 计划 | 文件 | 报告    │
│ 草稿/会话   │ 内联审批与计划确认卡片     │                              │
│ 归档/重命名 │ 输入框：+菜单 / 斜杠面板   │                              │
│ 偏好设置入口│ 模型与思考强度 / 权限切换  │                              │
└────────────┴───────────────────────────┴─────────────────────────────┘
偏好设置弹窗（macOS 风格）：模型&智能体 | 连接器&技能 | 地图 | 安全与审批 | 项目记忆
```

**各模块**

| 模块           | v1 功能                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 会话侧栏       | 项目/工作区切换、登记、重命名与显式信任开关；新建会话默认进入本地草稿态（首次发消息才落盘）；会话列表支持自动命名展示、手动重命名、非侵入式归档与取消归档、永久删除、运行状态与待处理标记；支持拖拽调宽与折叠                                                                                                                                                                                                                                                    |
| 对话区         | 由 `message_update` 增量拼接流式文本、`message_end` 校正并支持 Markdown 渲染；人性化工具卡片可折叠；运行中支持插话（`steer`）、排队（`followUp`）或中止；审批和计划确认默认以非阻塞内联卡片呈现；输入框提供统一 `+` 菜单（文件上传/引用项目文件/命令）、向上展开的 `/` 斜杠命令面板（含 `/compact` 拦截与动态命令合并，已移除 `/todos`）、模型与思考强度弹出选择器、会话级默认/YOLO 权限切换器；已归档会话自动进入只读浏览态                         |
| 工具卡片渲染器 | 按工具名注册：`geo_view` 显示图片并可“在地图中打开”；`geo_inspect` 显示结构化元数据表；`dispatch` 显示子任务并行进度（来自 `tool_execution_update`）；`plan_*` 显示计划摘要；`mcp__*` 显示结构化结果和产物链接；其余显示默认卡片                                                                                                                                                                                                                                   |
| 地图/影像      | 全画幅 OpenLayers 画布 + 浮层图层抽屉：GeoTIFF 统一经后端 `/views/overview?path=...` 加载概览 PNG 作为 `ImageStatic` 图层，缩放时按需请求 `/views/window?path=...`；支持 GeoJSON 矢量图层、静态图片与聊天 `geo_view` 视图按 `viewMetadata` 定位；点击「添加影像」直接触发本地上传并在成功后打开；支持图层显隐/透明度/排序/删除/清空与像素坐标系自动复位；EPSG 定义由后端提供并用 proj4 注册；底图默认无底图，支持在线地图（Esri 卫星影像 / OSM 矢量）与天地图（影像/矢量含注记）切换 |
| 计划面板       | 步骤列表加依赖关系图（DAG）；状态、执行者、耗时、token；子智能体实时进度；计划修订历史                                                                                                                                                                                                                                                                                                                                                                           |
| 文件与上传     | 工作区文件树；拖拽上传到 `inputs/`（支持自动重命名）；删除 `inputs/` 已上传文件；将文件引用插入输入框，或直接将 GeoTIFF / GeoJSON / 图片打开到地图（无需先勘查）                                                                                                                                                                                                                                                                                                |
| 报告面板       | 渲染 `report.md`（图片走文件接口）；直接基于 `report.artifacts` 展示产物列表与下载                                                                                                                                                                                                                                                                                                                                                                               |
| 偏好设置弹窗   | 模型&智能体（默认模型与思考强度、预设厂商只读目录能力说明与「附加模型」/自定义服务手动能力开关与远端发现、全局/已信任项目级子智能体角色管理与工具权限多选、视觉核验模型/并发上限/回复语言/自动反思/「系统提示词」编辑与恢复默认）；连接器&技能（可选 HTTP/Stdio 连接器 CRUD、运行态探测与启停，以及项目/全局技能列表、启停开关、新建/编辑/删除与本地文件/文件夹导入）；地图（天地图 API Key 与默认样式设置）；安全与审批（带可搜索分组工具选择器的可视化规则与命令白名单编辑器 + 高级 JSON 切换）；项目记忆（`project.md` / `datasets.md` / `lessons.md` 查看与编辑） |

**状态管理**（Zustand）：`sessionStore`（连接、序号、草稿态/归档态、运行状态）、`chatStore`（消息和工具卡片）、`planStore`、`mapStore`（图层与底图设置）、`uiRequestStore`（挂起的对话框与通知）、`layoutStore`（面板宽度/折叠与设置弹窗状态，持久化到 localStorage）、`workspaceStore`（文件/记忆/设置变更版本号与地图打开请求）。所有业务 store 由 WS 事件驱动，首次加载时用 REST 填充；背景粒子海（L0）仅与运行状态和实时昼夜分界线联动，无前端资产足迹同步。

> v1 地图**只用于展示**：不做在地图上画 AOI 或点选位置再引用到对话（列为演进位）。

### M16 · 可观测（轻量）

- Pi 会话 JSONL 是完整记录。MCP 日志写入 `~/.rspi/mcp.log`。
- plan 的 `metrics` 字段和 manifest 中的任务级指标，可以作为将来构建回归评测集的原始数据。v1 不做评测，也不接入外部平台。

---

## 7. 关键数据流

```mermaid
sequenceDiagram
  actor U as 用户
  participant M as 主智能体
  participant A as assets（内部账本）
  participant P as plan
  participant S as subagent
  participant C as 子进程 rs-analyst

  U->>M: 分析 ./scene.tif 的水体/洪水范围
  Note over M,A: 阶段 0 · 只读体检
  M->>A: geo_inspect ./scene.tif → 登记内部资产 a1（EPSG:32650, 4b, 有效率 97%）
  M->>M: geo_view a1 overview（整景视觉核验）
  Note over M,P: 阶段 1 · 规划
  M->>P: plan_create（inputs:[a1]；s1 指数与水体提取→rs-analyst；s2 视觉核验→main；s3 报告→reporter）
  P-->>U: 计划确认
  U->>P: 执行
  Note over M,C: 阶段 2 · 执行与核验
  M->>S: dispatch [{rs-analyst, stepId: s1}]
  S->>C: spawn（RSPI_TASK_ID / STEP_ID，继承 SYSTEM.md + 角色指令）
  C->>A: 本地 geo_index / geo_vector_io（或按需调用可选 MCP）→ 登记 a2（ndwi.tif）、a3（water.geojson）
  C-->>S: 摘要 + [a2, a3] + usage
  S->>P: s1 done（父会话写 plan.json）
  M->>M: s2 geo_view a1 window + overlay a3 → 视觉核验并检查误检
  M->>P: plan_update（追加核验与修订说明）
  M->>S: dispatch [{reporter, stepId: s3}]
  S-->>M: report_write → report.md；父会话导出 manifest.json
  M-->>U: 摘要 + outputs/<task-id>/
```

---

## 8. 扩展加载顺序与钩子编排

| 顺序 | 扩展       | `tool_call`                | `tool_result` | `context` / 其他                                                                       |
| ---- | ---------- | -------------------------- | ------------- | -------------------------------------------------------------------------------------- |
| 1    | permission | 审批 / 拦截                | —             | `/yolo`                                                                                |
| 2    | assets     | `display_only` 定量守卫    | —             | 内部资产工具（`asset_list`/`asset_info`/`asset_annotate`）、`rspi_assets`              |
| 3    | geo        | —                          | —             | geo 工具（含 `geo_view`）                                                              |
| 4    | plan       | `/plan` 模式下的只读限制   | —             | 计划工具、`rspi-plan` 条目推送、`rspi_task`                                            |
| 5    | subagent   | —                          | —             | `dispatch`（子进程中不注册）、`before_agent_start`（`rspi_subagents` 角色清单注入）    |
| 6    | memory     | —                          | —             | 记忆工具、`/memory`、`message_end` 索引、`rspi_memory`                                 |
| 7    | report     | —                          | —             | `report_write`、manifest 导出、任务目录                                                |
| 8    | context    | —                          | —             | `context` 钩子：图像预算；`session_before_compact`：`roles.compaction` 压缩路由        |
| 9    | prompt     | —                          | —             | `before_agent_start`：内置 `SYSTEM.md` 替换 `customPrompt`、`rspi_env` 等 sections 汇总 |

---

## 9. 配置汇总

| 文件                                             | 归属     | 关键内容                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.rspi/settings.json`                        | Pi       | `sessionDir: ".pi/sessions"`、`defaultTools`、`defaultModel`、`compaction.*`、`defaultProjectTrust`                                                                                                                                                    |
| `~/.rspi/models.json`                          | Pi       | provider 与模型覆盖/自定义模型（预设厂商目录模型能力由 Pi 目录自动提供，禁止同 ID 覆盖，仅允许附加目录外模型）                                                                                                                                                   |
| `~/.rspi/mcp.json`                             | Pi       | 可选外部 MCP 服务器、`exposure`/`toolExposure`、`autoEnableCodemode: false`                                                                                                                                                                                      |
| `~/.rspi/SYSTEM.md`                            | RSPi     | 可选的用户自定义系统提示词（仅自定义时存在；不存在时自动使用随 CLI 分发的内置 `SYSTEM.md` 直接替换 Pi 默认提示词）                                                                                                                                               |
| `~/.rspi/rspi.json`                            | RSPi     | `roles`、`permissions`（`rules` / `bashAllowlist`）、`imageBudget`、`memory`、`subagent`、`limits`（例如 `geo_index` 像元上限）、`web.dataRoots`、`map`（`tiandituToken` / `tiandituStyle`，前者支持环境变量 `RSPI_TIANDITU_TOKEN` 回退）、`language`            |
| `~/.rspi/projects.json`、`session-meta.json` | RSPi Web | 已登记工作区列表及非侵入式会话归档元数据                                                                                                                                                                                                                         |
| `.pi/*`                                        | 项目覆盖 | 按 Pi 规则覆盖（需显式项目信任）；`.pi/rspi.json` 与全局 `rspi.json` 深合并                                                                                                                                                                                      |

`rspi.json` 使用 TypeBox 严格 schema（`additionalProperties: false`）校验；遇到非法或旧版遗留字段（如已移除的 `transfer`、`permissions.uploadConfirmBytes`）时会跳过对应配置层并记录错误，可通过 `rspi doctor` 逐条排查（设置页保存全局配置亦返回 409）。

---

## 10. 风险与里程碑记录

| #  | 风险                                                     | 验证 / 缓解                                                                     |
| -- | -------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 1  | Node 24 的 `node:sqlite` 是否带 FTS5，WAL 下多进程稳定性 | 由 `doctor` 检测；并发写入压测；FTS 不可用时降级为 LIKE                         |
| 2  | Pi 发版频繁                                              | 锁定 `1.6.1`；升级前通读 CHANGELOG 的 Breaking Changes                          |
| 3  | 子进程跳过项目资源                                       | 父会话已信任项目时传 `--approve`                                                |
| 4  | 横幅和环境变量名仍然是 `pi`                              | 可以接受                                                                        |
| 5  | geotiff.js 写出能力有限、大图可能 OOM                    | `geo_index` 设像元上限（超出时提示缩小窗口或指定 `maxSize`）                    |
| 6  | 图像淘汰导致缓存失效                                     | 按批次淘汰（keep + slack）                                                      |
| 7  | `entry_appended` 推送的 `rspi-*` 条目让会话文件变大      | 只在状态变更时写入（不写高频进度）；计划条目只存差异或最新快照                  |
| 8  | 多 GB 栅格首次在地图打开时耗时过长                       | 后端 worker 线程按路径渲染概览/窗口 PNG，无账本哈希时以文件版本标识作缓存键     |
| 9  | 多个 RPC 子进程同时运行，再加上子智能体，内存占用较大    | 限制最大活动会话数；空闲回收                                                    |
| 10 | 审批无限期挂起，导致会话一直无法回收                     | 挂起期间不回收；前端在侧栏显示“待处理”标记                                      |
| 11 | 升级后旧配置含遗留字段导致配置层静默跳过                 | `rspi doctor` 新增严格配置校验与遗留 `APPEND_SYSTEM.md` 提示                    |

**阶段 0 实测（2026-11-26，Pi 1.6.1）**

- Node 24.22.3 的 `node:sqlite` 支持 FTS5 建表、写入和 `MATCH` 查询。10 轮并发验证中，每轮由 12 个独立进程打开同一新账本，累计写入 7,200 条记录。每轮的行数和 `integrity_check` 均通过。
- `rspi --mode rpc` 可响应 `get_state`。`RpcClient.onEvent` 收到的自定义条目形如 `{type: "entry_appended", entry: {type: "custom", customType: "rspi-task", id, data, …}}`。`get_entries` 返回的历史中含有相同 ID 的条目。
- `ctx.ui.notify` 和 `ctx.ui.confirm` 均产生独立的 `extension_ui_request`。已通过 RPC 标准输入发送带原请求 ID 和 `confirmed: true` 的 `extension_ui_response`，并验证扩展收到了确认。Pi 1.6.1 的 `RpcClient.onEvent` 监听器类型只声明了会话事件，且客户端缺少公开的 UI 回复方法。M14 实现审批桥接时需要访问 RPC 标准输入。
- 通过 Streamable HTTP 连接 ERS，Pi 与服务端协商使用 `2025-11-25`，`tools/list` 返回 37 个工具。可用 `pnpm rspi doctor` 对当前配置重新检查。

**阶段 1 实现（2026-11-26，Web 后端）**

- `packages/server`：完成 M14 Web 后端全部核心能力，包括安全策略（本地 Host/同源校验、`--token`/`RSPI_WEB_TOKEN` 与 cookie 鉴权、路径穿越拦截）、RPC 会话池与 `LiveSession`（事件环形缓冲、`lastSeq`/`lastEntryId` 游标及 `history` 恢复、多标签页审批挂起与 `ui_resolved` 同步、空闲 TTL 回收）、WebSocket 网关、项目/会话目录、只读账本与任务接口、支持 Range 的文件服务与上传、项目记忆读写、模型/MCP/权限设置接口、`node:worker_threads` 栅格视图渲染缓存与 `/api/crs/:code`。
- `packages/geo` / `packages/protocol` / `packages/core` / `packages/cli`：补齐 `geo/crs`（离线 `epsg-index` + `proj4`）与 `geo/view` 栅格视图渲染，扩展 WS 协议帧（`history`/`ui_resolved`/`command_error`），增加 `web.dataRoots` 配置与 `rspi web` 子命令。
- 已核实 Pi 1.6.1 行为：`session_start` 钩子返回后 RPC 才绑定 stdin 接收对话回复，后端已在启动握手中处理该场景。

---

**阶段 2 实现（2026-11-26，Web 前端）**

- `packages/web`：完成 M15 三栏工作台骨架与完整状态同步，包括 REST 客户端与断线自动重连 WebSocket 客户端、`chatStore`（流式增量拼接与重放去重）、`sessionStore` / `uiRequestStore` / `planStore` / `assetStore` / `mapStore`、流式对话与工具卡片注册表、`steer` / `followUp` 输入框与草稿保留、内联及弹窗审批/计划确认对话框。
- `packages/protocol` / `packages/server`：在会话状态中暴露 `pendingUiCount`，并在重连恢复阶段只恢复仍处于挂起状态的审批请求。

**阶段 3 实现（2026-11-27，遥感工具与工作面板）**

- CLI 通过 Pi 的内联工厂按 §8 的顺序装配九个扩展。父会话维护计划和清单，派遣的角色共享 WAL 账本，在各自步骤目录写入产物。初次概览产生的隐式任务可直接转为获批计划。
- Web 面板从 REST 读取项目账本，通过会话条目、工具进度和项目变更通知增量更新。地图支持 GeoTIFF Range 直读、按需概览和窗口 PNG、GeoJSON、图层控制及从聊天视图定位。两种运行方式和实测结果见[阶段 3 验证记录](./archive/stage3/verification.md)。

**真模型端到端联调修复（2026-11-27）**

- **跨模型 Schema 兼容**：替换 `geo` 与扩展工具参数中的 tuple `items` 和无类型 `enum`，并在 `packages/cli/src/extensions.test.ts` 中加入全量工具 JSON Schema 审计测试。
- **项目信任与项目级 MCP**：后端与前端落地显式项目信任生命周期（`PUT /api/projects/:pid/trust`）、项目重复登记重命名，以及按项目信任作用域隔离的 MCP 列表查询与启停（`GET/PUT /api/settings/mcp`）。
- **ENVI 暂存与计划体验**：`packages/core` 支持无扩展名 ENVI 主文件发现 `.hdr` 伴随文件并归类为 `raster`；`plan` / `subagent` 对自动完成计划发送通知，重复标记 `done` 保持幂等。
- **Web UI 优化**：对话消息支持 Markdown 格式化渲染，修复报告摘要重复、报告状态列换行、新建会话瞬时休眠闪烁，并补充 SVG Favicon。

**Web 工作台交互、设置管理与会话生命周期升级（2026-11-27）**

- **会话与文件完整生命周期**：新增会话重命名、基于 `~/.rspi/session-meta.json` 的非侵入式归档/取消归档、永久删除（`DELETE /api/sessions/:sid?permanent=true`）、首句异步自动命名（`sessions/auto-title.ts`）、动态斜杠命令发现（`GET /api/sessions/:sid/commands`），以及带 `lstat`/`realpath` 校验的 `inputs/` 文件删除与上传自动重命名。
- **偏好设置与模型/MCP 管理**：设置页从右侧标签栏迁入独立偏好设置弹窗；新增模型提供方 CRUD 与远端模型发现（`model-providers.ts`）、HTTP/Stdio MCP 服务 CRUD（支持全局与已信任项目级作用域）及可视化审批规则编辑器；修改模型/MCP 配置时自动回收空闲会话。
- **布局与输入体验**：左右两栏支持自由拖拽调宽与折叠并持久化至 `layoutStore`，移除底部状态栏；输入框升级为统一 `+` 菜单、向上展开的 `/` 斜杠命令面板（含 `/compact` 拦截）、模型与思考强度选择器以及按会话持久化（`rspi-permission`）的默认/YOLO 权限切换按钮；审批交互转为非阻塞内联卡片，地图升级为全画幅画布与浮层图层抽屉。

**Quiet Instrument 设计体系、天地图底图与稳定性修复（2026-11-28）**

- **前端设计规范落地**：新增 [DESIGN.md](../DESIGN.md) 并将全站重构为 Quiet Instrument 规范（Geist / Geist Mono 字体、Reicon 图标、4px 栅格、按意图显隐控件与带安全三角区的多级级联菜单 `menu-sub.tsx`），新增 `design-lint.test.ts` 进行自动审计。
- **天地图 API Key 与在线底图**：`rspi.json` 增加 `map` 配置段，新增 `GET/PUT /api/settings/map`（支持 `RSPI_TIANDITU_TOKEN` 回退）及偏好设置「地图」分页；地图面板支持无底图、在线地图（Esri 卫星影像 / OSM 矢量）与天地图（影像/矢量含注记）切换。
- **归档只读、草稿态与 `/plan` 增强**：归档会话在后端强制只读（拒绝打开 RPC/WS 并返回 409，历史直接从磁盘只读读取），前端切换为只读浏览模式；新建会话进入本地草稿态，首次发送消息时才落盘；`/plan <任务描述>` 支持自动进入只读规划模式并直接派发用户消息。

**偏好设置增强：模型&智能体、连接器&技能与工具选择器（2026-11-29）**

- **共享工具目录与角色解析**：`packages/core` 新增 `STATIC_TOOL_CATALOG` 与 `subagent-roles.ts`，CLI `extensions.test.ts` 增加全量扩展工具与静态工具目录的对齐审计；`packages/protocol` 扩展 `rspi-settings` 广播 `agents`/`skills` 分段；`subagent` 扩展在父会话 `before_agent_start` 注入生效子智能体清单，`context` 扩展与 `auto-title` 补齐 `roles.compaction`、`roles.title` 路由。
- **后端设置路由与安全守卫**：新增 `routes/agents.ts`（`/api/settings/agent`、`/api/settings/subagents`）、`routes/skills.ts`（基于 Pi 原生 `SettingsManager` / `DefaultPackageManager` 的发现、作用域启停、托管技能 CRUD 与 `busboy` 本地单 `.md` / 技能文件夹导入）及零阻塞 `/api/settings/tools` 接口；项目级配置严格校验项目信任与 `realpath`/防符号链接越界，变更后自动回收空闲会话。
- **前端面板升级与弹窗排版修复**：偏好设置导航更新为「模型&智能体」「连接器&技能」，页内采用单页纵向分区与吸顶标题；「安全与审批」工具规则与子智能体权限配置统一接入可搜索分组工具选择器（支持自由通配输入与异步并入在线连接器工具）；修复 `DialogContent` CSS Grid 隐式列宽导致的长文本横向溢出及关闭按钮层级遮挡问题。

**轻量化通用遥感 Agent 架构精简（2026-12-08）**

- **移除传输层与重型计算层预留**：彻底删除 `packages/core/src/transfer/`（`TransferAdapter` / `HttpTransferAdapter` / 暂存与自动下载）、`asset_stage`、`packages/geo/src/backend.ts`（`ComputeBackend`）、`PlanStep.server`、`bytesUp`/`bytesDown`、`rspi.json` 中的 `transfer` 与 `permissions.uploadConfirmBytes`，并将伴随文件发现迁移至 `packages/core/src/registry/files.ts`；SQLite 账本升至 `user_version = 3` 并清理 `remote_refs` / `transfer_usage` 表。
- **直接替换 Pi 默认系统提示词**：以随 CLI 构建分发的角色中立 `resources/SYSTEM.md` 取代 `APPEND_SYSTEM.md`；`extensions/prompt` 在未自定义时写入 `customPrompt` 且不清空 `appendSystemPrompt`；`rspi init` 不再复制提示词文件，启动时自动迁移未修改的遗留 `~/.rspi/APPEND_SYSTEM.md`；`rspi doctor` 增加严格配置校验与遗留提示词提示。
- **移除前端资产面板、`/todos` 与前端 COG 直读**：删除 `AssetPanel`、`useAssetStore`、`StageCard`、`GET /api/projects/:pid/assets*`、WS `attachments` 与 `/todos`；工作区精简为 4 个页签（地图 / 计划 / 文件 / 报告），地图统一经后端 `/views/overview?path=...` 与 `/views/window?path=...`（按文件版本标识缓存）渲染 GeoTIFF，「添加影像」改为上传后直接打开。
- **模型能力自动读取**：Pi 内置预设厂商目录模型的 `input` / `reasoning` 完全由目录自动提供，禁止同 ID 覆盖并保留目录外「附加模型」；自定义服务保留手动开关，远端发现优先使用经核实的 OpenRouter 原生字段与 Pi 目录匹配。

## 11. 演进路线（v1 不做，但已预留接口）

| 演进位                                               | 预留点                                                                                         |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| codemode 批处理（例如检测到 N 个目标后逐个裁剪分类） | Pi 原生 codemode，目前通过 `autoEnableCodemode: false` 关闭，将来改配置即可开启（v1.1 重点） |
| 大幅面分块 / 批量执行                                | 将来在 M7 增加 `tile` 派遣模式                                                                 |
| 异步长任务 + 幂等键                                  | 等可选 MCP 服务端提供“提交 / 查询 / 取消”能力后，在 M2 中实现                                  |
| MCP prompts                                          | 用 `@earendil-works/pi-mcp` 建一条辅助连接，映射为斜杠命令                                   |
| dataRole / bandSemantics 自动推断                    | 内部账本字段已预留                                                                             |
| 自动视觉自检流程                                     | 基于 `geo_view` 叠加结果 + 视觉角色                                                          |
| 行业 SOP Skills                                      | 见 M12 的约定                                                                                  |
| 评测集                                               | 利用 plan metrics + manifest 数据                                                              |
| 向量记忆                                             | 在 M8 增加检索后端                                                                             |
| 地图与对话双向联动                                   | 在地图上画 AOI 或点选位置并引用到对话                                                          |
| 多用户部署                                           | 用户体系、工作区隔离、服务器端部署（当前只做本地优先 + token 共享）                            |
| 后端瓦片服务                                         | 为超大栅格提供 XYZ 瓦片（目前用按路径的概览图 + 窗口视图代替）                                 |

---

## 附录 A · 评审意见取舍记录（历史归档）

> 注：下表记录 v1→v2 早期评审取舍；其中传输适配器、预暂存、重型计算层预留与特定外部服务接口约定已于 2026-12-08 轻量化精简中整体移除。

| 评审意见                       | 处理                                                                              |
| ------------------------------ | --------------------------------------------------------------------------------- |
| 伴随文件不全 / 缓存失效        | ✅ 补全伴随文件、引入复合哈希和二级索引（M3 §3.5）                                |
| 多进程并发竞态                 | ✅ WAL、账本统一写入、plan 单点写入（M3、M7）                                     |
| 进程内子智能体                 | ❌ 保留子进程（理由见 M7）                                                        |
| Turf 坐标系陷阱                | ✅ CRS 守卫（M4）                                                                 |
| geotiff.js 能力越界            | ✅ 收缩边界并设像元上限（M4）                                                     |
| bashAllowlist 注入             | ✅ 元字符拦截 + 参数拆分匹配（M10）                                               |
| 未标注注解工具的默认策略       | ❌ 维持默认放行（用户决策），通过 rules 配置区分                                  |
| 核实 `main()` 签名           | ❌ 无需处理：已从 `main.d.ts` 核实                                              |
| 地理资产账本                   | ✅ 采纳为内部账本核心（M3）；dataRole 和 bandSemantics v1 不自动推断              |
| 视觉核验闭环                   | ✅ 轻量版 `geo_view` + 图像预算（M5）                                           |
| 先勘查后规划                   | ✅ 三阶段流程（M6）                                                               |
| 单独的领域护栏层               | ❌ 不单独分层；检查放进工具内部（CRS 守卫、勘查时的有效率警告），再配合提示词约束 |
| 分块 / codemode / 异步演进位   | ✅ 写入 §11                                                                      |
| 轻量指标字段                   | ✅ M6、M13、M16                                                                   |
| 记忆增加传感器/区域分类        | ❌ 由 `datasets.md` 覆盖                                                        |
| 纠正：tool call 不会自动重试   | ✅ M2（修正 v1 文档中的错误描述）                                                 |

---

## 附录 B · v3 变更清单（TUI → Web）

| 项               | 变更                                                                                                                                                                                                                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 交互形态         | 取消 TUI 专属开发；新增 `rspi web`；Pi 自带的 TUI 只留作调试                                                                                                                                                                                                                                                                                       |
| 仓库             | 新增 `packages/server`、`packages/web`、`packages/protocol`；删除 `cli/serve`                                                                                                                                                                                                                                                                |
| 接口层           | M14 改为 Web 后端，新增 M15 Web 前端，原 M15 可观测改为 M16                                                                                                                                                                                                                                                                                          |
| UI 状态推送      | 删除 widget 和 entry renderer；改为 `rspi-*` 条目（`entry_appended`）+ `tool_execution_update` + 扩展 UI 子协议                                                                                                                                                                                                                                |
| 审批             | 通过 Web 弹窗处理，不设超时，断线重连后再次弹出                                                                                                                                                                                                                                                                                                      |
| 断线             | 事件环形缓冲 + `get_entries { since }` 恢复；空闲 TTL 回收                                                                                                                                                                                                                                                                                         |
| 影像显示         | OpenLayers 直读 COG/小 GeoTIFF；大的非 COG 文件用概览图 + 窗口视图                                                                                                                                                                                                                                                                                   |
| 风险             | 新增 §10 第 12–15 项                                                                                                                                                                                                                                                                                                                               |
| 演进位           | 新增：地图与对话联动、多用户部署、后端瓦片服务                                                                                                                                                                                                                                                                                                       |
| 已核实的 Pi 事实 | RPC 扩展 UI 支持 `select/confirm/input/editor`（对话框）和 `notify/setStatus/setWidget/setTitle/set_editor_text`（单向通知），其中 `setWidget` 只支持字符串行；`pi.appendEntry()` 会产生 RPC `entry_appended` 事件且不进入模型上下文；`get_entries` 支持 `since` 游标；`@earendil-works/pi-web-ui` 停在 0.75.3，没有跟进 1.x，不采用 |
