# RSPi 全局架构设计（v3）

> 轻量化遥感 Agent 系统。基座：`@earendil-works/pi-coding-agent` **1.6.1**（2026-11-25 核实为 npm 最新版）。
> 能力来源：Pi 原生能力 + RSPi 扩展（Pi Extension）+ 远程遥感算法 MCP 服务（ERS-MCP 只是其中之一）。
>
> v2 变更来源：[architecture-review.md](./archive/architecture-review.md) 评审意见（取舍见附录 B）+ 对 Pi 源码的进一步核实。
> v3 变更：交互界面由终端 TUI 改为 **Web 界面**（变更清单见附录 C）。

---

## 1. 设计原则

1. **薄壳 + 扩展**：`rspi` 只是 Pi `main()` 的一层薄封装，所有 RSPi 能力以 Pi Extension（inline extension factory）实现。Pi 原生已有的能力一律直接复用。
2. **MCP 服务无关**：远程算法服务被抽象为“遥感算法 MCP 服务（之一）”。RSPi 不依赖任何服务的具体工具、路径格式或传输细节；这些都由配置和适配器承载。
3. **资产账本驱动**：输入数据、远程句柄、中间结果和产物都登记在运行时地理资产账本中。模型通过稳定的 `assetId` 和账本里给出的合法句柄引用数据，而不是自己猜路径、波段或 CRS。
4. **先勘查、后规划**：先对数据做只读勘查并登记资产，再基于核实过的属性制定计划。
5. **视觉核验闭环**：快速浏览整景（Look）→ 局部放大（Zoom）→ 叠加结果核验（Overlay），坐标映射可逆；同时控制图像在上下文中的占用。
6. **证据可追溯**：每个任务有独立产物目录，导出 manifest，报告中的每条结论都标注证据状态。
7. **模块完备、v1 克制**：模块和接口按专业遥感 Agent 的需要一次性设计到位；v1 每个模块只做到最小可用，其余作为明确的演进位。
8. **Web 优先、本地优先**：用户通过浏览器操作（对话 + 地图 + 计划 + 资产 + 报告），服务运行在用户本机。Pi 的 RPC 协议是 Web 后端与 Agent 之间唯一的通信方式，扩展不依赖任何终端界面能力。
9. **锁定上游版本**：Pi 几乎每周发版且会有破坏性变更，依赖锁定到精确版本，升级需人工评估。

---

## 2. 决策速览

| 维度       | 决策                                                                                                                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 运行位置   | 本地 Mac 运行 Agent，远程连接 H100 上的算法 MCP 服务（Streamable HTTP）                                                                                                                                                                    |
| 交互形态   | **Web 界面**：`rspi web` 启动本地服务并自动打开浏览器（默认只监听 127.0.0.1，可配置为局域网访问 + token）；保留 `rspi` 命令行（rpc/json/print 模式作为底层，Pi 自带的 TUI 只留作调试）                                           |
| 前端       | React + Vite + TS + Tailwind + Zustand（遵循 [DESIGN.md](../DESIGN.md)，Geist 字体 + Reicon 图标）；地图用 OpenLayers（原生 GeoTIFF/COG WebGL 渲染、proj4 投影；默认无底图，支持在线地图 Esri 影像/OSM 与天地图影像/矢量切换）              |
| Web 后端   | Hono + @hono/node-server；每个会话由 `RpcClient` 启动一个 `rspi --mode rpc` 子进程；前后端之间每会话一条 WebSocket，其余走 REST                                                                                                        |
| 断线策略   | 关闭标签页任务照常运行，待审批请求一直保留；重连后用游标恢复界面；只有空闲超时的会话才回收子进程                                                                                                                                           |
| 用户范围   | 单用户 / 小团队，不做账号体系                                                                                                                                                                                                              |
| LLM        | 以 OpenAI 兼容接口为主（H100 上 vLLM 部署的 Qwen3 系列），可切换商用 API；按角色配置模型                                                                                                                                                   |
| 视觉       | 模型声明 `input: ["text","image"]` 时，视图以图像块送入模型；纯文本模型自动降级                                                                                                                                                          |
| MCP        | Pi 原生 MCP，`exposure: "deferred"`，通过内置 `tool_search` 先搜后用；资源用原生 `read_mcp_resource`；v1 **不支持** MCP prompts                                                                                                |
| 资产与传输 | **地理资产账本** + 可插拔 `TransferAdapter`；**句柄优先**：本地文件先登记、再暂存（`asset_stage` 或计划获批时自动预暂存）拿到远程句柄，句柄注入上下文；schema 允许时，`tool_call` 钩子仍会自动改写本地路径；产物自动下载 |
| 本地工具   | 纯 TS 只读勘查、轻量统计、坐标转换、带 CRS 守卫的矢量工具、视图渲染；预留重型计算后端接口 `ComputeBackend`（v1 不实现）                                                                                                                  |
| 视觉核验   | `geo_view`：整景概览 / 按窗口或 bbox 放大 / 叠加 GeoJSON 或掩膜；四种拉伸方式；图像上下文预算（只保留最近 N 张原图）                                                                                                                     |
| 记忆       | 短期用 Pi 会话树；长期用 Markdown 记忆 + memory 工具；会话历史用 SQLite FTS5 全文检索                                                                                                                                                      |
| 上下文     | Pi 默认自动压缩 + 关键状态放在 system prompt sections 中 + 图像预算                                                                                                                                                                        |
| 规划       | 先勘查后规划；任务、计划、`outputs/<task-id>/` 一一对应；复杂任务需用户确认；执行中允许修订计划                                                                                                                                          |
| 子智能体   | 子进程模式（`rspi --mode json -p`）；在 `agents/*.md` 定义角色；计划步骤可指定执行者，无依赖的步骤并行派遣；最多 4 个并发，深度 1；父会话负责预暂存                                                                                    |
| 审批       | 先按配置规则判定，没有命中再参考 MCP 注解；bash 默认需确认，白名单会拦截 Shell 元字符；上传超过 500MB 需确认；`/yolo` 全部放行；子进程中的 ask 一律按 deny 处理                                                                          |
| 提示词     | 保留 Pi 默认系统提示词，末尾追加遥感说明（`APPEND_SYSTEM.md` + 动态 sections）；项目上下文用 `AGENTS.md`                                                                                                                               |
| Skills     | 不内置任何 skill，使用 Pi 原生加载机制（将来用于承载行业 SOP）                                                                                                                                                                             |
| 目录       | 全局 `~/.rspi/`；项目 `.pi/`；产物放在工作区根目录 `outputs/<task-id>/`                                                                                                                                                              |
| 可观测     | Pi 会话 JSONL；子智能体用量计入父会话；plan/manifest 中记录轻量指标字段                                                                                                                                                                    |
| 工程       | TypeScript + Node 24 LTS + pnpm monorepo + vitest + tsup                                                                                                                                                                                   |

---

## 3. 总体架构

```mermaid
flowchart TB
  subgraph BROWSER["浏览器（packages/web）"]
    WEB["React 应用<br/>对话 / 地图 / 计划 / 资产 / 文件 / 报告 / 设置"]
  end

  subgraph SRV["rspi web 后端（packages/server, Hono）"]
    API["REST API"]
    WS["WebSocket 网关"]
    SM["会话管理器<br/>RpcClient 进程池 / 事件缓冲 / TTL"]
    FS["文件服务（Range）/ 概览与视图"]
  end

  subgraph UI["Agent 进程入口（rspi CLI）"]
    RPC["--mode rpc（每会话一个）"]
    PJ["--mode json -p（子智能体）"]
  end

  subgraph PI["Pi 运行时 1.6.1（原生，不改动）"]
    LOOP["Agent 循环 / 会话树 / 自动压缩"]
    RES["Skills / AGENTS.md / APPEND_SYSTEM.md / prompts"]
    MCPN["原生 MCP + tool_search + read_mcp_resource"]
    BT["内置工具 read/bash/edit/write/grep/find/ls"]
    MODELS["pi-ai 多模型"]
  end

  subgraph EXT["RSPi 扩展层（按加载顺序）"]
    PERM["1 permission 审批"]
    ASSET["2 assets 资产账本 + 传输"]
    GEO["3 geo 本地遥感工具 + 视觉"]
    PLAN["4 plan 先勘查后规划"]
    SUB["5 subagent 子智能体"]
    MEM["6 memory 记忆"]
    RPT["7 report 交付"]
    CTX["8 context 图像预算"]
    PROMPT["9 prompt 动态 sections"]
  end

  subgraph HEAVY["重型计算层"]
    REMOTE["远程算法 MCP 服务（ERS 等）"]
    CB["ComputeBackend 演进位（本地 GDAL）"]
  end

  subgraph STORE["本地状态"]
    DB[("index.db（WAL）<br/>资产账本 / 暂存 / FTS / 任务")]
    OUT[["outputs/<task-id>/"]]
  end

  WEB <-- "REST / WebSocket" --> API & WS
  WS --- SM
  SM -- "RpcClient：命令 / 事件 / 扩展 UI 子协议" --> RPC
  API --> FS
  API -- "只读查询" --> DB
  UI --> LOOP
  LOOP --> RES & MCPN & BT & MODELS
  EXT -. "pi.on / registerTool / registerCommand" .-> LOOP
  MCPN --> REMOTE
  ASSET -- "TransferAdapter" --> REMOTE
  GEO -. "v1 不实现" .-> CB
  ASSET & PLAN & SUB & MEM & RPT --> DB
  RPT --> OUT
  SUB -- "spawn rspi --mode json -p" --> LOOP
```

**分层职责**

| 层             | 职责                                                 | v1                             |
| -------------- | ---------------------------------------------------- | ------------------------------ |
| Web 前端       | 人机交互、地图可视化                                 | 自研（React + OpenLayers）     |
| Web 后端       | 会话进程管理、协议桥接、文件/视图服务、设置读写      | 自研（Hono）                   |
| Agent 进程入口 | rpc（Web 会话）、json/print（子智能体、脚本）        | Pi 原生 `main()`             |
| Pi 运行时      | Agent 循环、会话、压缩、模型、MCP、Skills            | 原生                           |
| RSPi 扩展层    | 资产治理、视觉核验、规划、子智能体、记忆、审批、交付 | 9 个 inline extension          |
| 重型计算层     | 推理、重投影、重采样、格式转换、大图波段运算         | 远程 MCP；本地 GDAL 只预留接口 |
| 本地状态       | 账本、缓存、索引、产物                               | SQLite（WAL）+ 文件系统        |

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
│   │       ├── bin.ts           # 设置环境变量 → 分发 init/web/doctor → 调用 Pi main()
│   │       ├── extensions.ts    # 按顺序组装 inline extensions
│   │       ├── init.ts          # 生成 ~/.rspi 骨架
│   │       ├── web.ts           # rspi web 参数解析、服务启动与浏览器打开
│   │       └── doctor.ts        # 检查 Node、SQLite FTS5、Pi RPC 探针与 MCP 服务状态
│   ├── server/                  # rspi web 后端（Hono + @hono/node-server + ws）
│   │   └── src/
│   │       ├── app.ts           # 路由组装、CRS 接口、静态资源（web 构建产物）与优雅关闭
│   │       ├── security.ts      # token/cookie 鉴权、本地 Host/同源校验与路径安全拦截
│   │       ├── sessions/        # 会话管理器：RpcClient 进程池、事件缓冲、游标恢复、首句自动命名（auto-title）、对话生命周期与 TTL 回收
│   │       ├── ws/              # 每会话 WebSocket 网关：事件/历史/工作区变更下行、命令和 UI 响应上行
│   │       ├── routes/          # projects / sessions / catalog（含 session-meta.json 归档）/ ledger / settings（model-providers、pi-mcp、agents、skills、tools、map、permissions）
│   │       ├── files/           # Range 文件服务、路径白名单、上传落盘（支持自动重命名）、inputs/ 删除与项目记忆文件
│   │       └── views/           # node:worker_threads 栅格视图渲染与缓存
│   ├── web/                     # 前端（React + Vite + Tailwind + Zustand + OpenLayers + Geist + Reicon）
│   │   └── src/
│   │       ├── app/             # 可拖拽/折叠三栏布局、会话侧栏、对话主区、工作区面板、偏好设置弹窗与 Toast
│   │       ├── stores/          # session / chat / plan / assets / map / ui-requests / layout / workspace
│   │       ├── protocol/        # REST 客户端、自动重连 WS 客户端、事件路由
│   │       ├── chat/            # 消息流、工具卡片注册表、输入框（+ 菜单、/ 斜杠命令面板、模型/思考强度与权限切换器）
│   │       ├── components/      # Reicon 图标包装、Markdown 渲染、分组工具选择器（tool-picker）、基础 UI 控件（含带安全三角区的多级级联菜单 menu-sub）
│   │       ├── map/             # OpenLayers 全画幅图层管理、COG/静态图/矢量图层、在线/天地图底图与投影注册
│   │       ├── panels/          # plan / assets / files / report / settings（model&agent / connectors&skills / map / permissions / memory）
│   │       └── dialogs/         # 非阻塞内联审批卡片、计划确认卡片与回退弹窗
│   ├── protocol/                # 前后端共享的 TS 类型：WS 消息、REST DTO、rspi-* 条目结构
│   ├── core/                    # 不依赖 Pi UI 的共享基础设施
│   │   └── src/
│   │       ├── config.ts        # rspi.json 加载、合并与 TypeBox 校验
│   │       ├── paths.ts         # 全局/项目/任务路径
│   │       ├── db/              # node:sqlite 连接（WAL + busy_timeout）、迁移、各表 DAO
│   │       ├── registry/        # GeoAsset 账本：登记、查询、精简清单渲染
│   │       ├── transfer/        # TransferAdapter 接口、HTTP 适配器、伴随文件规则、复合哈希、跨进程单飞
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
│           ├── backend.ts       # ComputeBackend 接口（v1 只有空实现）
│           └── extension.ts
├── resources/                   # rspi init 使用的模板
│   ├── APPEND_SYSTEM.md
│   ├── agents/                  # data-inspector / rs-analyst / reporter
│   └── settings.json / models.json / mcp.json / rspi.json
├── DESIGN.md                    # 前端界面设计规范（Quiet Instrument）
└── docs/
```

---

## 5. 运行时目录布局

```
~/.rspi/                         # Pi agentDir（通过 PI_CODING_AGENT_DIR 指定）
├── settings.json                # Pi 设置：sessionDir、defaultTools、compaction 等
├── models.json / mcp.json       # 模型 / MCP 服务器
├── auth.json / mcp-auth.json    # 凭据（由 Pi 管理）
├── APPEND_SYSTEM.md / AGENTS.md
├── rspi.json                    # RSPi 专有配置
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
│       ├── assets/              # 下载内容寻址缓存（按 sha256）
│       └── index.db             # 账本 / 暂存 / 哈希缓存 / FTS / 任务索引
└── outputs/<task-id>/           # 例：20261126-101530-flood-extent
    ├── plan.json                # 只由父会话写入
    ├── manifest.json            # 任务结束时从账本导出
    ├── report.md
    ├── artifacts/               # 远程产物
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
- `rspi doctor` 检查：Node 版本（≥24）、`node:sqlite` 是否支持 FTS5（缺失时报告降级为 LIKE）、Pi RPC 探针（`get_state`、`entry_appended`、`get_entries` 回放与扩展 UI 通知），以及 `rspi mcp list --json`（含项目信任、凭据与协议版本协商）。模型连通性、TransferAdapter 端点探测与本地 `gdalinfo` 探测留作后续扩展。

### M1 · 模型与角色路由

`~/.rspi/models.json` 使用原生格式（`api: "openai-completions"`，视觉模型声明 `input: ["text","image"]`）。

| 角色                  | 生效方式                                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 主智能体（规划/执行） | Pi `defaultModel` / `/model`                                                                                                                                                                       |
| 视觉核验              | `rspi.json → roles.vision`：主模型不支持图像时，`geo_view` 可调用该模型生成文字描述返回（v1 可选）                                                                                                |
| 子智能体角色          | 由 `agents/*.md` 的 `model:` 指定，未指定则继承父会话；以 `--model` 传给子进程                                                                                                                   |
| 压缩摘要              | `roles.compaction`：在 `session_before_compact` 中改用该模型（参照官方 custom-compaction 示例）；未配置则走 Pi 默认                                                                                |
| 会话标题              | Web 后端 `sessions/auto-title.ts` 在未命名会话的首条真实用户消息后，使用当前活动模型（回退全局默认模型）异步生成简短标题并写入 `session_info`；`rspi.json → roles.title` 预留为专用小模型配置位 |

### M2 · 远程算法 MCP 接入（Pi 原生）

```json
{
  "autoEnableCodemode": false,
  "mcpServers": {
    "ers": {
      "url": "http://<h100-host>:<port>/mcp",
      "headers": { "Authorization": "Bearer ${ERS_TOKEN}" },
      "exposure": "deferred",
      "toolExposure": {},
      "timeout": 600,
      "description": "Remote sensing algorithms: detection, segmentation, classification, raster/vector processing"
    }
  }
}
```

- **工具发现**：`deferred` 工具不预先声明；`tool_search`（BM25）搜到后，Pi 在下一次请求中声明其 schema。系统提示词要求**用英文标准遥感术语检索**（例如 "flood segmentation"、"oriented object detection"）。
- **混合暴露**：工具数量适中，或实测发现 Qwen3 召回不稳定时，可用 `toolExposure` 把高频工具设为 `direct`。
- **资源**：使用原生 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`。
- **长任务**：按服务器配置 `timeout`，progress 通知会重置超时；Esc 中止时发送 cancel。**Pi 不会重试 tool call**（服务器可能已经执行），只会重试连接以及资源的列举和读取，因此不会导致重复的 GPU 推理。
- **断链风险**：ERS 运行在 `stateless_http` 模式下，不支持断流续传。笔记本休眠或网络抖动会导致长调用失败。解决办法见演进位（异步任务协议 + 幂等键，附录 A）。
- **大结果**：超过 20KB 的文本由原生截断中间部分，全文另存为临时文件。

### M3 · 地理资产账本与传输层（`core/registry` + `core/transfer` + `extensions/assets`）

#### 3.1 GeoAsset 数据结构

```ts
interface GeoAsset {
  assetId: string;                       // 项目内稳定 ID：a1, a2, ...
  taskId?: string;
  localPath?: string;                    // 相对工作区
  companions?: string[];                 // 伴随文件
  compositeHash?: string;                // sha256(主文件 + 已排序的伴随文件)
  remoteRefs?: Record<string, RemoteRef>;// serverName → 远程句柄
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
interface RemoteRef { server: string; handle: string; status: "staging" | "ready" | "failed";
                      stagedAt?: string; expiresAt?: string; downloadUrl?: string; }
```

**SQLite 表**（`index.db`，`journal_mode=WAL`，`busy_timeout=5000`）：`assets`、`asset_files`（每个文件的 realpath/size/mtime/sha256）、`remote_refs`（UNIQUE(asset_id, server, composite_hash)，带 `owner_pid` 和 `heartbeat_at`）、`hash_cache`、`tasks`、`sessions_fts`。

#### 3.2 资产的登记时机

| 时机     | 来源                                                                  |
| -------- | --------------------------------------------------------------------- |
| 勘查     | 对本地文件调用 `geo_inspect`，自动登记并补全 spatial/spectral 字段  |
| 暂存     | 调用 `asset_stage` 时，对尚未登记的路径先登记                       |
| 下载     | `tool_result` 钩子下载远程产物后登记，记录 `producedBy`           |
| 本地生成 | geo 工具的输出（窗口指数、视图 PNG 等）登记为 `display_only` 等角色 |
| 手工     | `asset_annotate` 补充 `dataRole`、`bandSemantics`、`notes`    |

#### 3.3 资产工具

| 工具               | 说明                                                                         |
| ------------------ | ---------------------------------------------------------------------------- |
| `asset_list`     | 按任务、类型或关键词列出资产（精简格式）                                     |
| `asset_info`     | 查看完整记录                                                                 |
| `asset_stage`    | `{ assets: (assetId \| path)[], server, force? }` → 返回每个资产的远程句柄 |
| `asset_annotate` | 补充语义字段                                                                 |

**上下文注入**：`before_agent_start` 写入 `sections["rspi_assets"]`，只包含当前任务的资产和输入资产，一行一个，最多约 40 行，其余资产通过 `asset_list` 查询：

```
a1 raster  data/scene.tif  EPSG:32650 4b uint16 10980x10980 10m  ers=data/u_7f3a.tif
a4 vector  outputs/t1/artifacts/flood.geojson  EPSG:4326  (by mcp__ers__prithvi_segment @s2)
```

#### 3.4 句柄优先的数据流

> [!IMPORTANT]
> 已核实 Pi 的执行顺序（`pi-agent-core/agent-loop.js`）：`prepareArguments` → `validateToolArguments`（完整 JSON Schema 校验，包括 pattern 和 format）→ `tool_call` 钩子。因此，如果 MCP 工具的路径字段带 pattern 约束，本地路径**在进入钩子之前就会被拒绝**。所以“句柄优先”是主路径，钩子改写只作为补充。

1. **主路径**：资产先登记，再暂存。暂存可以由模型显式调用 `asset_stage`，也可以在计划获批时由父会话自动预暂存（见 M6/M7）。远程句柄出现在 `rspi_assets` 中，模型直接把这个**符合 schema 的句柄**传给 MCP 工具。
2. **补充路径**：路径字段没有约束时，`tool_call` 钩子遍历 `event.input` 中的字符串。判定规则：
   - 字符串等于账本中该服务器的已就绪远程句柄 → 原样保留；
   - 字符串解析后是存在的本地文件（realpath 位于工作区或配置的数据根目录内）→ 暂存，并就地替换为远程句柄（等类型替换；Pi 不会再次校验）；
   - 字段名匹配 `output*` / `out_*` / `dest*`（可配置）→ 跳过；
   - **不再使用正则猜测“这是不是远程路径”**。
3. **下载**：`tool_result` 钩子通过适配器的 `matchDownloadable()` 识别结果中的 resource_link 或 URL。下载到 `outputs/<task-id>/artifacts/`，按 sha256 在 `.pi/rspi/assets/` 去重。断点续传用强 ETag 和 `If-Range` 核对远端版本，无法核对时重新下载。登记资产后在结果中追加 `→ a7 outputs/.../x.tif`，并将远程句柄写入 `remoteRefs` 供后续工具复用。

#### 3.5 TransferAdapter 接口

```ts
interface TransferAdapter {
  readonly kind: string;                                   // "http"（v1 唯一实现）
  upload(set: FileSet, ctx: XferCtx): Promise<{ handle: string; expiresAt?: string }>;
  matchDownloadable(result: { content: unknown[]; structuredContent?: unknown }): DownloadRef[];
  download(ref: DownloadRef, dest: string, ctx: XferCtx): Promise<{ path: string; bytes: number }>;
  probe?(): Promise<boolean>;                              // 给 rspi doctor 用
  // 演进位：uploadResumable / chunked、resolveHandle、服务端契约发现
}
interface FileSet { main: string; companions: string[]; compositeHash: string; totalBytes: number }
interface XferCtx { signal: AbortSignal; onProgress(bytes: number, total: number): void }
```

`rspi.json → transfer.servers`（以下是**当前 ERS 的配置示例**，不属于核心逻辑）：

```json
{
  "transfer": {
    "servers": {
      "ers": {
        "adapter": "http",
        "upload": {
          "url": "http://<h100-host>:65530/uploads?filename={filename}",
          "method": "POST",
          "body": "raw",
          "receipt": { "handle": "$.path", "companionUrl": "$.companion_upload_url" },
          "maxBytes": 1073741824
        },
        "download": { "urlPattern": "^https?://[^/]+/artifacts/", "range": true },
        "skipFields": ["output*", "out_*", "dest*"],
        "handleTtlHours": 72
      }
    }
  }
}
```

#### 3.6 伴随文件与复合哈希

| 类别   | 随主文件一起上传                                                                                                                                                                                                |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 栅格   | `.aux.xml`、World File `.tfw/.tifw/.jgw/.pgw/.wld`、RPC `.rpc/.rpb/_rpc.txt`、外部掩膜 `.msk`、ENVI `.hdr`（同时支持无扩展名 ENVI 主文件自动发现 `.hdr`/`.aux.xml`/`.msk` 并归类为 `raster`） |
| 矢量   | Shapefile `.shx/.dbf/.prj/.cpg/.qix`                                                                                                                                                                          |
| 不上传 | `.ovr` 金字塔（服务端可以自己重建）                                                                                                                                                                           |

- `compositeHash` = sha256（主文件哈希 + 按名称排序的伴随文件哈希）。任何一个伴随文件变化，缓存都会失效。
- 单个文件的哈希通过 `hash_cache(realpath, size, mtime) → sha256` 缓存。文件没变就不重新计算，GB 级影像只需计算一次。

#### 3.7 跨进程单飞与过期

- 暂存时先 `INSERT` 一行 `remote_refs`（status=staging, owner_pid, heartbeat_at）：
  - 插入成功的进程负责上传，期间每 5 秒刷新一次心跳；
  - 发生冲突且状态为 `ready` → 直接复用；
  - 状态为 `staging` 且心跳新鲜 → 轮询等待；
  - 心跳超过 30 秒 → 视为该进程已死，接管上传。
- 超过 `handleTtlHours` 的句柄视为失效，自动重新暂存；也可以用 `asset_stage { force: true }` 强制重传。
- 上传超过 `uploadConfirmBytes`（默认 500MB）时需确认（由 M10 统一判定）；没有界面时拒绝，并提示“请父会话预暂存”。

### M4 · 本地遥感基础工具（`packages/geo`）

**定位**：纯 TS、零原生依赖，**只负责轻量计算**。依赖 `geotiff`、`proj4`（附 EPSG 定义）、`@turf/turf`、`pngjs`。

| 工具                   | 功能                                                                                                                        | 边界                                                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `geo_inspect`        | 尺寸、波段、dtype、CRS/坐标框架、地理变换、bbox（原生坐标 + WGS84）、nodata、有效像元比例、概览层级；**自动登记资产** | 只读；只支持 GeoTIFF/COG                                                                                                         |
| `geo_band_stats`     | 逐波段统计、分位数、直方图，考虑 nodata；支持窗口/AOI                                                                       | 大图优先在概览层上采样                                                                                                           |
| `geo_index`          | NDVI/NDWI/MNDWI/NDBI/EVI/SAVI，统计结果 + 阈值面积                                                                          | **只处理窗口或下采样后不超过约 16MP 的数据**；超出时提示改用远程 MCP 或 ComputeBackend。输出小尺寸 GeoTIFF，标记为中间结果 |
| `geo_coords`         | 坐标系转换；像素 ↔ 地图坐标；**视图像素 ↔ 原图像素 ↔ 地图坐标**（通过 `viewId`）                                 | —                                                                                                                               |
| `geo_vector_measure` | 面积、长度、质心、外包框                                                                                                    | 必须声明坐标框架（见下）                                                                                                         |
| `geo_vector_relate`  | 相交、包含、在内、距离、缓冲区                                                                                              | 不同文件各自声明坐标框架。第二输入可从账本读取或用 `otherFrame` 与 `otherCrs` 指定                                           |
| `geo_vector_io`      | GeoJSON 读取、过滤、属性汇总、写出                                                                                          | —                                                                                                                               |

**CRS 守卫**（所有矢量工具）：

| 坐标框架                    | 计算方式                                                                             | 输出单位                                                           |
| --------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `geographic`（EPSG:4326） | turf 大地测量                                                                        | m / m²                                                            |
| `projected(EPSG:x)`       | 在投影平面上计算（同时给出单位）；需要大地测量值时先用 proj4 转到 4326 再计算        | 投影单位（通常为 m）                                               |
| `pixel`                   | 欧氏平面计算                                                                         | px / px²；**仅当提供 `pixelSize` 或地理变换时**才换算为米 |
| 未声明                      | 先从资产账本中读取坐标框架；读取不到就**拒绝输出米制结果**，返回需要补充的信息 | —                                                                 |

**ComputeBackend（演进位）**：

```ts
interface ComputeBackend {
  id: string;                                  // "gdal-local" | "mcp:<server>"
  capabilities(): Promise<("warp"|"resample"|"translate"|"band_math"|"rasterize"|"polygonize")[]>;
  run(op: ComputeOp, ctx: XferCtx): Promise<GeoAsset>;
}
```

v1 只定义接口并由 `doctor` 探测，不提供实现。重投影、网格对齐、格式转换和整景波段运算全部交给远程 MCP。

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
  S0["阶段 0 · 数据体检<br/>只读、无需审批<br/>geo_inspect / geo_view overview<br/>登记资产"] --> S1["阶段 1 · 方案规划<br/>基于账本属性和 tool_search 结果<br/>plan_create → 用户确认"]
  S1 --> PRE["获批后预暂存<br/>按步骤的 server 和 inputs<br/>上传并做大文件确认"]
  PRE --> S2["阶段 2 · 执行与核验<br/>派遣 / 直接执行<br/>geo_view overlay 核验<br/>plan_update 修订"]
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
    server?: string;                        // 用到的远程服务，预暂存时使用
    inputs?: string[]; tools?: string[];
    status: "pending" | "running" | "done" | "failed" | "skipped";
    result?: { summary: string; assets: string[]; verified?: boolean };
    metrics?: { startedAt?: string; endedAt?: string; model?: string;
                tokens?: number; bytesUp?: number; bytesDown?: number };
  }>;
  revisions: Array<{ at: string; reason: string; diff: string }>;
}
```

| 工具/命令       | 说明                                                                                                                                                                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan_create` | 校验 `inputs` 中的资产都已勘查过；没勘查过的会被拒绝，并提示先执行阶段 0。复杂任务通过 `ctx.ui.select` 请用户选择“执行 / 修改 / 取消”；无界面时按配置决定                                                                                    |
| `plan_update` | 更新步骤状态和结果，或在运行步骤结束后修订结构。修订会重置变更步骤及其下游进度，并写入 `revisions`                                                                                                                                               |
| `plan_ready`  | 返回依赖已满足的步骤，供模型决定并行派遣                                                                                                                                                                                                           |
| `/plan`       | 支持 `/plan [on\|off\|<任务描述>]`：无参数或 `on`/`off` 切换只读规划模式；附带任务描述时自动进入只读规划并直接派发用户消息。只读模式下允许勘查、预览、工具发现和明确声明只读的 MCP 查询，暂停自动传输与修改操作，bash 仅允许白名单内的只读命令 |
| `/todos`      | 查看进度                                                                                                                                                                                                                                           |

- **预暂存**：计划获批后，对每个带 `server` 的步骤，把其 `inputs` 暂存到对应服务器。大文件确认在这一步、由父会话的界面一次性完成。
- **上下文注入**：`sections["rspi_task"]` 写入计划摘要和任务目录（不受压缩影响）。
- **推送到 Web**：每次计划创建或变更时，调用 `pi.appendEntry("rspi-plan", plan)`。这个条目不进入模型上下文，但会通过 RPC 的 `entry_appended` 事件实时推给前端计划面板。计划确认用 `ctx.ui.select`，标题中带上 `taskId`；前端把它渲染成“计划卡片 + 执行 / 修改 / 取消”的内联确认卡片。
- **斜杠命令**：`/plan`、`/todos` 等保留，Web 端通过输入框 `/` 向上展开的命令面板或 `+` 统一菜单触发，并与 RPC 动态发现的命令和 Skills 自动合并。

### M7 · 子智能体（`extensions/subagent`）

**执行模式**：子进程（与 Pi 官方 subagent 示例一致）。选择理由：Node 是单线程，进程内的大图统计会阻塞整个会话进程；子进程有崩溃和内存隔离；冷启动约 1–2 秒，相比 GPU 任务可以忽略。

**角色定义**（`~/.rspi/agents/*.md`；项目里的 `.pi/agents/*.md` 需要项目信任）：

```markdown
---
name: rs-analyst
description: Execute remote-sensing algorithm steps via MCP tools and summarize evidence
tools: read, grep, find, ls, tool_search, asset_*, geo_*, mcp__*
model: h100/qwen3-32b
maxTurns: 30
---
<role system prompt>
```

模板角色：`data-inspector`、`rs-analyst`、`reporter`。

**`dispatch` 工具**：`{ tasks: Array<{ agent; prompt; stepId? }> }`，一次 1–8 个任务，最多 4 个并发。

- **启动方式**：`rspi --mode json -p --no-session [--approve] --model <m> --tools <list> --append-system-prompt <role.md>`，并设置环境变量 `RSPI_SUBAGENT=1`、`RSPI_TASK_ID`、`RSPI_STEP_ID`、`RSPI_STEP_DIR=outputs/<task-id>/steps/<stepId>`。只有父会话已信任项目时才传 `--approve`，否则子进程会跳过 `.pi/mcp.json` 等项目资源。
- **数据**：派遣前确认步骤的输入已经预暂存（没有的话由父会话补做）。子进程的 `rspi_assets` 只显示本任务的资产，句柄可以直接使用。
- **并发约束**：
  - 子进程只写账本（SQLite WAL）和 `RSPI_STEP_DIR`；
  - `plan.json` 只由父会话根据派遣结果更新；
  - `manifest.json` 在任务结束时由父会话从账本导出；
  - 上传通过 §3.7 的单飞机制去重；
  - 子进程中的 ask 一律按 deny 处理；默认不提供 bash；深度为 1。
- **回传**：最终摘要、新登记的 assetId 列表和 usage；每个任务的回传最多 50KB，完整事件流保留在 `details` 中。
- **中止**：先发 SIGTERM，5 秒后仍未退出则发 SIGKILL。
- **用量**：解析子进程事件中的 usage，累加到工具结果的 `usage`，计入父会话统计和状态栏；同时写入对应步骤的 `metrics`。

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
| 文本     | Pi 默认自动压缩；可通过 `compaction.modelOverrides` 针对 vLLM 模型调整                                                                                                    |
| 图像     | M5 图像预算（`context` 钩子批次淘汰）                                                                                                                                     |
| 状态     | 任务、资产、记忆、环境信息都放在 system prompt sections 中（`rspi_task` / `rspi_assets` / `rspi_memory` / `rspi_env`），不受压缩影响，Pi 以差异方式更新，对缓存友好 |
| 工具输出 | MCP 结果在 20KB 处截断；geo 工具只返回摘要，全量结果落盘；子智能体回传上限 50KB                                                                                             |

### M10 · 权限审批（`extensions/permission`，第一个加载）

```json
{
  "permissions": {
    "rules": [
      { "tool": "bash", "action": "ask" },
      { "tool": "mcp__ers__*", "action": "allow" },
      { "tool": "write", "action": "allow", "paths": ["./**"] },
      { "tool": "edit",  "action": "allow", "paths": ["./**"] }
    ],
    "bashAllowlist": ["ls", "cat", "head", "gdalinfo", "file", "du"],
    "uploadConfirmBytes": 524288000
  }
}
```

**判定顺序**：

1. 开启了 `/yolo` → 放行（支持 `/yolo [on|off|default|yolo]`，变更写入 `rspi-permission` 自定义条目并按会话持久化；Web 端亦可通过输入框权限按钮直接切换）。
2. 匹配 `rules`：精确工具名优先，其次按顺序取第一个匹配的通配规则；规则可以带路径条件。
3. 参考 MCP 注解：`readOnlyHint` 放行，`destructiveHint` 需确认。
4. 默认规则：只读内置工具放行；工作区内的写入放行，工作区外需确认；bash 需确认；其余 MCP 工具放行（如果想区分 GPU 推理和写入类工具，通过 rules 通配配置）。

**bash 白名单的安全匹配**：命令中出现任一 Shell 元字符（`; & | \` $ ( ) < >` 和换行）就**不走白名单**，直接进入 ask。没有元字符时用 shell-quote 拆分参数，只看第一个词是否在白名单中，并要求所有路径参数都位于工作区内。

**交互**：ask 通过 `ctx.ui.confirm(..., { blockedKind: "permission" })` 询问用户。Web 会话运行在 RPC 模式下（`ctx.hasUI === true`），询问会通过扩展 UI 子协议转给后端，再推送到浏览器弹窗。**不设超时**，浏览器断开时请求一直挂起，重连后再次弹出。没有界面时（子智能体的 json/print 模式）按 deny 处理，并返回原因。

### M11 · 提示词与上下文文件（`extensions/prompt`）

- **静态部分**：`~/.rspi/APPEND_SYSTEM.md`（英文编写）包含：
  - 遥感分析的角色定位；
  - 证据纪律：区分 observed / inferred / insufficient_evidence / not_observed / execution_failed；
  - 坐标与单位规范：必须声明 CRS 和坐标框架，面积和距离要写单位；
  - 先勘查后规划；
  - 用 assetId 和账本里的句柄引用数据，**不要编造路径**；
  - `tool_search` 使用英文遥感术语；
  - `display_only` 资产不能当作定量数据使用；
  - 视觉核验的要求；
  - 输出语言（默认中文）。
- **动态部分**：通过 `before_agent_start` 更新 `systemPromptOptions.sections`。
- **项目上下文**：使用原生 `AGENTS.md`。
- **MCP 服务器概况**：由 Pi 原生写入 `mcp_servers` section。

### M12 · Skills

- 使用原生机制：`~/.rspi/skills/`、`.pi/skills/`、`.agents/skills/`；v1 不内置任何 skill。
- **定位**：将来承载行业分析 SOP（洪水评估、火烧迹地、建筑变化检测、SAR 目标判读等）。约定 SOP 类 skill 写明“阶段 0 需要勘查哪些属性”和“推荐的计划模板”，与 M6、M3 衔接。

### M13 · 交付与报告（`extensions/report`）

- **任务目录管理**：提供 `getTaskDir()`。
- **`manifest.json`**：在任务结束（或执行 `/export`）时**从账本导出**本任务的资产，包括 `crs`、`bboxWgs84`、`dataRole`、`producedBy`、`remoteRefs`、`sha256`，以及任务级指标（总耗时、模型、token、上传/下载字节数）。
- **`report_write`**：模型提供结构化结论（每条带证据状态和证据 assetId），工具生成 `report.md`，内容包括嵌入的视图、结论表、方法与工具链、核验情况和局限说明。新用户回合会为独立报告创建隐式任务。修订此前完成的报告时传入 `taskId`。
- **Web**：任务完成时追加 `rspi-report` 条目（报告路径和摘要），前端报告面板渲染 `report.md`，并提供产物下载。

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
| 持久状态         | `pi.appendEntry("rspi-*")` → RPC `entry_appended` 事件（不进入模型上下文，写入会话，可重放） | `rspi-plan`（计划变更）、`rspi-asset`（资产登记/更新）、`rspi-task`（任务开始/结束）、`rspi-report`、`rspi-permission`（每会话默认/YOLO 模式）                                 |
| 高频进度         | 工具的 `onUpdate` → `tool_execution_update`                                                  | 子智能体流式进度、上传/下载进度、长 MCP 调用进度                                                                                                                                         |
| 交互与工作区变更 | 扩展 UI 子协议 + `project_change` 广播                                                          | 审批、计划确认、输入、通知、状态栏；文件（`rspi-files`）、项目记忆（`rspi-memory`）与设置（`rspi-settings`：`models`/`permissions`/`mcp`/`map`/`project-trust`）变更同步 |

全量查询走 REST：后端以**只读方式**打开项目的 `index.db`（WAL 模式下读写互不阻塞），提供资产、计划、任务列表；写入始终由 Agent 进程负责。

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
| 上行 | `prompt`                                                                                                   | `{ text, images?, attachments?: assetId[], files?: string[], mode?: "steer" \| "followUp" }`                                                                       |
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
| GET                         | `/api/projects/:pid/assets` / `/assets/:aid`                                        | 资产账本（含 `bboxWgs84`、CRS、远程句柄；支持 `taskId`/`kind`/`q` 过滤）                                                         |
| GET                         | `/api/projects/:pid/tasks` / `/tasks/:tid`                                          | 任务列表（支持 `status` 过滤）、`plan.json`、`manifest.json`                                                                       |
| GET                         | `/api/projects/:pid/tree?path=`                                                       | 工作区文件树                                                                                                                             |
| POST                        | `/api/projects/:pid/uploads[?rename=true]`                                            | 上传文件写入 `inputs/`（支持 `?rename=true` 同名自动重命名），广播 `rspi-files` 并返回路径                                         |
| DELETE                      | `/api/projects/:pid/files/*`                                                          | 删除 `inputs/` 下已上传的普通文件（强制 `lstat`/`realpath` 校验，禁止符号链接与越界）                                              |
| GET                         | `/api/files/:pid/*`                                                                   | 文件读取，**支持 HTTP Range**（供 OpenLayers 读取 COG）与 `?download` 下载                                                       |
| GET                         | `/api/projects/:pid/views/overview?asset=&size=&bands=`                               | 生成或读取缓存的概览 PNG URL + 元数据（bbox / pixelWindow / crs / frame）                                                                |
| GET                         | `/api/projects/:pid/views/window?asset=&bbox=&bboxCrs=&size=&bands=`                  | 按需生成窗口视图                                                                                                                         |
| GET                         | `/api/crs/:code`                                                                      | 按数字 EPSG 编号获取 `{ crs, definition }`，供前端用 proj4 注册。例如 `/api/crs/4547`。缺少离线转换条件时返回 422                    |
| GET / PUT / POST / DELETE   | `/api/settings/models` 及 `/models/providers[/:id]`、`/models/providers/discover` | 已添加提供方/模型列表、默认模型与思考强度设置、提供方 CRUD 及远端模型自动发现                                                            |
| GET / PUT / POST            | `/api/settings/agent` 及 `/agent/prompt/reset`                                    | 主智能体设置（视觉核验模型、子智能体并发数、回复语言、自动反思开关）与全局 `APPEND_SYSTEM.md` 读写/恢复默认                              |
| GET / POST / PUT / DELETE   | `/api/settings/subagents` 及 `/subagents/:name[/reset]`                           | 全局与已信任项目级（`.pi/agents/*.md`）子智能体角色 CRUD 与内置默认角色恢复（带 `realpath` 与信任复核）                                |
| GET / PUT / POST / DELETE   | `/api/settings/mcp`、`/mcp/config` 及 `/mcp/servers[/:name]`                      | 连接器（MCP）运行态查询与启停、配置查询与 HTTP/Stdio 服务 CRUD（按项目信任范围隔离全局与 `.pi/mcp.json`）                                |
| GET / POST / PUT / DELETE   | `/api/settings/skills`、`/skills/:id[/enabled]` 及 `/skills/import`               | 基于 Pi 原生发现的全局/已信任项目级技能列表、作用域启停（写 `settings.json`）、托管技能 CRUD 及单 `.md`/文件夹导入                      |
| GET                         | `/api/settings/tools`                                                             | 零阻塞静态工具目录 + 当前信任作用域下已配置连接器通配符（`mcp__<ns>__*`）                                                               |
| GET / PUT                   | `/api/settings/map`                                                               | 天地图 API Key（支持 `RSPI_TIANDITU_TOKEN` 环境变量回退）与默认底图样式（`img`/`vec`）读写                                             |
| GET / PUT                   | `/api/settings/permissions`                                                       | 审批规则、bash 白名单与上传确认阈值读写（写 `rspi.json`）                                                                              |
| GET / PUT                   | `/api/projects/:pid/memory/:file`                                                     | 查看和编辑项目记忆文件（`project.md` / `datasets.md` / `lessons.md`）                                                              |

**安全**：

- 默认只监听 `127.0.0.1`（并校验本地 Host 与同源 Origin / `Sec-Fetch-Site`）；绑定其他地址时必须通过 `--token` 或 `RSPI_WEB_TOKEN` 设置 token（Bearer 头，或首次通过 `/?token=` 换取 `HttpOnly` + `SameSite=Strict` cookie）。
- 文件接口限定在项目目录和配置的数据根目录内（realpath 校验），拒绝 `..` 和符号链接越界。
- Web 文件读取和栅格视图在启动时读取全局 `rspi.json` 的 `web.dataRoots`。相对路径以全局配置目录为基准，可重复传入的 `--data-root` 会替换该列表，其相对路径以启动目录为基准。
- 静态前端资源由同一个服务托管。

**视图生成**：概览图和窗口视图复用 `packages/geo/view` 的渲染逻辑，在后端的 worker 线程中执行（`node:worker_threads`，并发上限 2），避免阻塞事件循环；结果按（资产哈希 + 文件版本 + 参数）缓存到 `.pi/rspi/views-cache/`，并通过文件接口 URL 返回给前端。

### M15 · Web 前端（`packages/web`）

**视觉与交互规范**：遵循 [DESIGN.md](../DESIGN.md)（Quiet Instrument 极简浅色风格：Geist / Geist Mono 字体、Reicon 图标、4px 间距栅格、90/10 中性色与单一强调色、按意图显隐次要控件、桌面端多级级联菜单安全三角区），由 `design-lint.test.ts` 进行自动化校验。

**布局**（左右栏均支持自由拖拽调宽、双击复位与折叠收起；已移除传统终端风格底部状态栏，设置收拢至独立偏好设置弹窗）：

```
┌────────────┬───────────────────────────┬─────────────────────────────┐
│ 会话侧栏    │ 对话主区                   │ 工作面板（5 个标签页）        │
│ 项目切换    │ 流式 Markdown / 工具卡片   │ 地图 | 计划 | 资产 | 文件    │
│ 草稿/会话   │ 内联审批与计划确认卡片     │ 报告                         │
│ 归档/重命名 │ 输入框：+菜单 / 斜杠面板   │                              │
│ 偏好设置入口│ 模型与思考强度 / 权限切换  │                              │
└────────────┴───────────────────────────┴─────────────────────────────┘
偏好设置弹窗（macOS 风格）：模型&智能体 | 连接器&技能 | 地图 | 安全与审批 | 项目记忆
```

**各模块**

| 模块           | v1 功能                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 会话侧栏       | 项目/工作区切换、登记、重命名与显式信任开关；新建会话默认进入本地草稿态（首次发消息才落盘）；会话列表支持自动命名展示、手动重命名、非侵入式归档与取消归档、永久删除、运行状态与待处理标记；支持拖拽调宽与折叠                                                                                                                                                                                                                                                                   |
| 对话区         | 由 `message_update` 增量拼接流式文本、`message_end` 校正并支持 Markdown 渲染；人性化工具卡片可折叠；运行中支持插话（`steer`）、排队（`followUp`）或中止；审批和计划确认默认以非阻塞内联卡片呈现；输入框提供统一 `+` 菜单（文件上传/命令）、向上展开的 `/` 斜杠命令面板（含 `/compact` 拦截与动态命令合并）、模型与思考强度弹出选择器、会话级默认/YOLO 权限切换器；已归档会话自动进入只读浏览态                                                                    |
| 工具卡片渲染器 | 按工具名注册：`geo_view` 显示图片并可“在地图中打开”；`geo_inspect` 显示元数据表；`dispatch` 显示子任务并行进度（来自 `tool_execution_update`）；`plan_*` 显示计划摘要；`asset_stage` 显示上传进度；`mcp__*` 显示结构化结果和产物链接；其余显示默认卡片                                                                                                                                                                                                          |
| 地图/影像      | 全画幅 OpenLayers 画布 + 浮层图层抽屉：COG 和小于约 200MB 的 GeoTIFF 用 `ol/source/GeoTIFF`（WebGL）通过 Range 直读；大的非 COG 文件用概览 PNG 作为 `ImageStatic` 图层，放大后按需请求窗口视图；支持 GeoJSON 矢量图层、`geo_view` 视图按 `parentTransform` 定位、直接添加本地/上传影像、图层显隐/透明度/排序/删除/清空与像素坐标系自动复位；EPSG 定义由后端提供并用 proj4 注册；底图默认无底图，支持在线地图（Esri 卫星影像 / OSM 矢量）与天地图（影像/矢量含注记）切换 |
| 计划面板       | 步骤列表加依赖关系图（DAG）；状态、执行者、耗时、token；子智能体实时进度；计划修订历史                                                                                                                                                                                                                                                                                                                                                                                          |
| 资产面板       | 账本表格（ID、类型、路径、CRS、波段、尺寸、远程句柄、来源）；点击后在地图上定位或加载；可插入对话（以 `@a12` 引用）                                                                                                                                                                                                                                                                                                                                                           |
| 文件与上传     | 工作区文件树；拖拽上传到 `inputs/`（支持自动重命名）；删除 `inputs/` 已上传文件；将文件引用插入输入框或直接在地图打开                                                                                                                                                                                                                                                                                                                                                       |
| 报告面板       | 渲染 `report.md`（图片走文件接口）；产物列表与下载                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 偏好设置弹窗   | 模型&智能体（默认模型与思考强度、提供方 CRUD 与远端模型发现、全局/已信任项目级子智能体角色管理与工具权限多选、视觉核验模型/并发上限/回复语言/自动反思/附加系统提示词设置）；连接器&技能（HTTP/Stdio 连接器 CRUD、运行态探测与启停，以及项目/全局技能列表、启停开关、新建/编辑/删除与本地文件/文件夹导入）；地图（天地图 API Key 与默认样式设置）；安全与审批（带可搜索分组工具选择器的可视化规则/白名单/上传阈值编辑器 + 高级 JSON 切换）；项目记忆（`project.md` / `datasets.md` / `lessons.md` 查看与编辑） |

**状态管理**（Zustand）：`sessionStore`（连接、序号、草稿态/归档态、运行状态）、`chatStore`（消息和工具卡片）、`planStore`、`assetStore`、`mapStore`（图层与底图设置）、`uiRequestStore`（挂起的对话框与通知）、`layoutStore`（面板宽度/折叠与设置弹窗状态，持久化到 localStorage）、`workspaceStore`（文件/记忆/设置变更版本号与地图打开请求）。所有业务 store 由 WS 事件驱动，首次加载时用 REST 填充。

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
  participant A as assets
  participant P as plan
  participant S as subagent
  participant C as 子进程 rs-analyst
  participant E as 算法 MCP

  U->>M: 分析 ./scene.tif 的洪水淹没范围
  Note over M,A: 阶段 0 · 只读体检
  M->>A: geo_inspect ./scene.tif → 登记 a1（EPSG:32650, 4b, 有效率 97%）
  M->>M: geo_view a1 overview（看图）
  M->>M: tool_search "flood segmentation" → mcp__ers__prithvi_*
  Note over M,P: 阶段 1 · 规划
  M->>P: plan_create（inputs:[a1]；s1 洪水分割→rs-analyst@ers；s2 核验→main；s3 报告→reporter）
  P-->>U: 计划确认
  U->>P: 执行
  P->>A: 预暂存 a1 → ers（大文件确认、上传、单飞去重）→ 句柄 data/u_7f3a.tif
  Note over M,E: 阶段 2 · 执行与核验
  M->>S: dispatch [{rs-analyst, stepId: s1}]
  S->>C: spawn（RSPI_TASK_ID / STEP_ID）
  C->>E: mcp__ers__prithvi_segment {path: "data/u_7f3a.tif"}（句柄，通过 schema 校验）
  E-->>C: 结果 + resource_link
  C->>A: tool_result → 下载 → 登记 a2（mask.tif）、a3（flood.geojson）
  C-->>S: 摘要 + [a2, a3] + usage
  S->>P: s1 done（父会话写 plan.json）
  M->>M: s2 geo_view a1 window + overlay a3 → 视觉核验，发现河道误检
  M->>P: plan_update（追加修订说明）
  M->>S: dispatch [{reporter, stepId: s3}]
  S-->>M: report_write → report.md；父会话导出 manifest.json
  M-->>U: 摘要 + outputs/<task-id>/
```

---

## 8. 扩展加载顺序与钩子编排

| 顺序 | 扩展       | `tool_call`                           | `tool_result`      | `context` / 其他                                           |
| ---- | ---------- | --------------------------------------- | -------------------- | ------------------------------------------------------------ |
| 1    | permission | 审批 / 拦截（被拦截的调用不会触发上传） | —                   | `/yolo`                                                    |
| 2    | assets     | 补充路径：暂存并改写参数                | 下载、登记、补丁结果 | 资产工具、`rspi_assets`                                    |
| 3    | geo        | —                                      | —                   | geo 工具（含 `geo_view`）                                  |
| 4    | plan       | `/plan` 模式下的写入限制              | —                   | 计划工具、预暂存、`rspi-plan` 条目推送、`rspi_task`      |
| 5    | subagent   | —                                      | —                   | `dispatch`（子进程中不注册）、`before_agent_start`（`rspi_subagents` 角色清单注入） |
| 6    | memory     | —                                      | —                   | 记忆工具、`/memory`、`message_end` 索引、`rspi_memory`                             |
| 7    | report     | —                                      | —                   | `report_write`、manifest 导出、任务目录                                            |
| 8    | context    | —                                      | —                   | `context` 钩子：图像预算；`session_before_compact`：`roles.compaction` 压缩路由    |
| 9    | prompt     | —                                      | —                   | `before_agent_start`：`rspi_env` 等 sections 汇总        |

> 参数校验在所有 `tool_call` 处理器**之前**执行（已核实），这一点由 M3 的句柄优先设计应对。

---

## 9. 配置汇总

| 文件                                             | 归属     | 关键内容                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.rspi/settings.json`                        | Pi       | `sessionDir: ".pi/sessions"`、`defaultTools`、`defaultModel`、`compaction.*`、`defaultProjectTrust`                                                                                                                                                    |
| `~/.rspi/models.json`                          | Pi       | provider 和模型（视觉模型声明 `input`）                                                                                                                                                                                                                        |
| `~/.rspi/mcp.json`                             | Pi       | 服务器、`exposure`/`toolExposure`、`autoEnableCodemode: false`                                                                                                                                                                                             |
| `~/.rspi/rspi.json`                            | RSPi     | `roles`、`transfer`、`permissions`、`imageBudget`、`memory`、`subagent`、`limits`（例如 `geo_index` 像元上限）、`web.dataRoots`、`map`（`tiandituToken` / `tiandituStyle`，前者支持环境变量 `RSPI_TIANDITU_TOKEN` 回退）、`language` |
| `~/.rspi/projects.json`、`session-meta.json` | RSPi Web | 已登记工作区列表及非侵入式会话归档元数据                                                                                                                                                                                                                         |
| `.pi/*`                                        | 项目覆盖 | 按 Pi 规则覆盖；`.pi/rspi.json` 与全局 `rspi.json` 深合并                                                                                                                                                                                                    |

`rspi.json` 使用 TypeBox schema 校验；出错时报告并回退到默认值，不阻塞启动。

---

## 10. 风险与待验证项（开工第一步）

| #  | 风险                                                                       | 验证 / 缓解                                                                                                         |
| -- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1  | ERS 使用 MCP `2026-07-28` 协议，Pi 原生最高支持 `2025-11-25`           | `rspi doctor` / `rspi mcp list` 实测；ERS 已有 2025 版兼容响应                                                  |
| 2  | 原生 MCP 把 resource_link 转成文本后，`tool_result` 中能否拿到完整的 URL | 写钩子打印 `content` 和 `structuredContent` 实测；拿不到时解析文本，或建议服务端在 structuredContent 中给出 URL |
| 3  | ~~参数校验先于钩子执行~~                                                  | **已核实属实**，已通过 M3 的句柄优先设计解决                                                                  |
| 4  | Qwen3 使用 `tool_search` 是否稳定                                        | 实测；用英文术语检索，高频工具设为 `direct`                                                                       |
| 5  | Node 24 的 `node:sqlite` 是否带 FTS5，WAL 下多进程是否稳定               | 由 `doctor` 检测；并发写入压测；FTS 不可用时降级为 LIKE                                                           |
| 6  | Pi 发版频繁                                                                | 锁定 `1.6.1`；升级前通读 CHANGELOG 的 Breaking Changes                                                            |
| 7  | 子进程跳过项目资源                                                         | 父会话已信任项目时传 `--approve`                                                                                  |
| 8  | 横幅和环境变量名仍然是 `pi`                                              | 可以接受                                                                                                            |
| 9  | geotiff.js 写出能力有限、可能 OOM                                          | `geo_index` 设像元上限；整景运算交给远程服务                                                                      |
| 10 | 图像淘汰导致缓存失效                                                       | 按批次淘汰（keep + slack）                                                                                          |
| 11 | 长调用在网络抖动或休眠时中断（服务端无状态，无法续传）                     | v1 由用户重新执行；演进位：异步任务协议 + 幂等键                                                                    |
| 12 | `entry_appended` 推送的 `rspi-*` 条目让会话文件变大                    | 只在状态变更时写入（不写高频进度）；计划条目只存差异或最新快照                                                      |
| 13 | 本地 Range 服务下，OpenLayers 读 COG 的性能和内存，尤其是 uint16 多波段    | 用真实数据实测；超过阈值时回退到概览 PNG                                                                            |
| 14 | 多个 RPC 子进程同时运行，再加上子智能体，内存占用较大                      | 限制最大活动会话数；空闲回收                                                                                        |
| 15 | 审批无限期挂起，导致会话一直无法回收                                       | 挂起期间不回收；前端在侧栏显示“待处理”标记                                                                        |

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

## 11. 演进路线（v1 不做，但已预留接口）

| 演进位                                               | 预留点                                                                                         |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| codemode 批处理（例如检测到 N 个目标后逐个裁剪分类） | Pi 原生 codemode，目前通过 `autoEnableCodemode: false` 关闭，将来改配置即可开启（v1.1 重点） |
| 大幅面分块 / 批量执行                                | v1 由远程服务自己做滑窗，或通过数组参数批量处理；将来在 M7 增加 `tile` 派遣模式              |
| 异步长任务 + 幂等键                                  | 等 MCP 服务端提供“提交 / 查询 / 取消”能力后，在 M2 和 M3 中实现                              |
| 服务端传输契约自动发现                               | `TransferAdapter` 新增 `resolveContract()`                                                 |
| 分片 / 断点续传上传                                  | `TransferAdapter.uploadResumable()`                                                          |
| 本地 GDAL 重型计算                                   | `ComputeBackend` 的 `gdal-local` 实现                                                      |
| MCP prompts                                          | 用 `@earendil-works/pi-mcp` 建一条辅助连接，映射为斜杠命令                                   |
| dataRole / bandSemantics 自动推断                    | 账本字段已预留                                                                                 |
| 自动视觉自检流程                                     | 基于 `geo_view` 叠加结果 + 视觉角色                                                          |
| 行业 SOP Skills                                      | 见 M12 的约定                                                                                  |
| 评测集                                               | 利用 plan metrics + manifest 数据                                                              |
| 向量记忆                                             | 在 M8 增加检索后端                                                                             |
| 地图与对话双向联动                                   | 在地图上画 AOI 或点选位置，生成矢量资产后以 `@aid` 插入对话                                  |
| 多用户部署                                           | 用户体系、工作区隔离、服务器端部署（当前只做本地优先 + token 共享）                            |
| 后端瓦片服务                                         | 为大的非 COG 文件提供 XYZ 瓦片（目前用概览图 + 窗口视图代替）                                  |

---

## 附录 A · RSPi 与新版 ERS 的接口约定建议

| 关注点   | RSPi 负责                                           | 对新版 ERS 的建议                                                                                                                                      |
| -------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 定位     | 编排、资产治理、视觉核验、轻量勘查、交付            | 高性能算法推理、重型栅格预处理、模型管理                                                                                                               |
| 资产引用 | 维护本地 ↔ 远程映射，通过 TransferAdapter 搬运数据 | 远程句柄使用独立的命名空间（例如 `ers://u/<id>`）；**路径字段不要加过严的 pattern**（或同时接受句柄格式），在 description 中说明格式即可       |
| 工具契约 | 标准 MCP 发现、检索和审批                           | 规范填写 `annotations`（readOnly / destructive / openWorld）；在 `structuredContent` 中返回产物清单（下载 URL、CRS、`bbox_wgs84`、`dataRole`） |
| 长任务   | 进度展示、透传取消、状态恢复                        | 高耗时 GPU 工具提供异步“提交 / 查询 / 取消”或幂等键                                                                                                  |
| 传输     | 可插拔适配器                                        | 将来可以通过约定资源暴露上传/下载契约，供客户端自动发现                                                                                                |

---

## 附录 B · 评审意见取舍记录

| 评审意见                       | 处理                                                                              |
| ------------------------------ | --------------------------------------------------------------------------------- |
| 路径正则碰撞                   | ✅ 删除正则，改为账本映射判定（§3.4）                                            |
| 参数校验先于钩子执行           | ✅ **核实属实**，改为句柄优先（§3.4）                                      |
| 伴随文件不全 / 缓存失效        | ✅ 补全伴随文件、引入复合哈希和二级索引（§3.6）                                  |
| 传输协议写死                   | ✅ TransferAdapter + 配置（§3.5）                                                |
| 大文件审批在子进程中死锁       | ✅ 父会话预暂存（M6/M7）                                                          |
| 多进程并发竞态                 | ✅ WAL、账本统一写入、plan 单点写入、跨进程单飞（§3.7、M7）                      |
| 进程内子智能体                 | ❌ 保留子进程（理由见 M7）                                                        |
| Turf 坐标系陷阱                | ✅ CRS 守卫（M4）                                                                 |
| geotiff.js 能力越界            | ✅ 收缩边界 + ComputeBackend 演进位（M4）                                         |
| bashAllowlist 注入             | ✅ 元字符拦截 + 参数拆分匹配（M10）                                               |
| 未标注注解工具的默认策略       | ❌ 维持默认放行（用户决策），通过 rules 配置区分                                  |
| 核实 `main()` 签名           | ❌ 无需处理：已从 `main.d.ts` 核实                                              |
| 地理资产账本                   | ✅ 采纳为核心（M3）；dataRole 和 bandSemantics v1 不自动推断                      |
| 视觉核验闭环                   | ✅ 轻量版 `geo_view` + 图像预算（M5）                                           |
| 先勘查后规划                   | ✅ 三阶段流程（M6）                                                               |
| 单独的领域护栏层               | ❌ 不单独分层；检查放进工具内部（CRS 守卫、勘查时的有效率警告），再配合提示词约束 |
| 分块 / codemode / 异步演进位   | ✅ 写入 §11                                                                      |
| tool_search 中英文策略         | ✅ M2、M11                                                                        |
| serve 上传、资产接口、会话回收 | ✅ M14（v3 并入 `rspi web`）                                                    |
| 轻量指标字段                   | ✅ M6、M13、M16                                                                   |
| 记忆增加传感器/区域分类        | ❌ 由 `datasets.md` 覆盖                                                        |
| ERS 接口约定                   | ✅ 附录 A                                                                         |
| 纠正：tool call 不会自动重试   | ✅ M2（修正 v1 文档中的错误描述）                                                 |

---

## 附录 C · v3 变更清单（TUI → Web）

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
