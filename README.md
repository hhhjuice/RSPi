# RSPi

基于 `@earendil-works/pi-coding-agent@1.6.1` 的轻量化通用遥感 Agent 系统，采用 **薄壳 + Pi 内联扩展 + Web 优先** 架构，将本地遥感数据勘查、窗口级指数计算、矢量分析、视觉核验、任务规划与多角色子智能体协作整合到统一的本地 Web 工作台中；核心能力完全本地运行，不依赖任何外部 MCP 服务，同时保留 Pi 原生可选 MCP 连接能力。

## 核心特性

- **内部地理资产账本**：使用本地 SQLite（WAL）维护内部 `GeoAsset` 账本与复合哈希缓存，支持伴随文件自动发现（含 World File、RPC、Shapefile、ENVI `.hdr` 及其无扩展名主文件）与 `display_only` 视图资产定量拦截；账本由 Agent 与扩展内部治理，前端不暴露资产面板。
- **纯 TS 本地遥感工具与视觉核验**：基于 `geotiff`、`proj4`、`@turf/turf`、`pngjs` 提供零原生依赖的栅格勘查、波段统计、窗口级遥感指数（NDVI/NDWI/MNDWI/NDBI/EVI/SAVI）、CRS 守卫矢量分析，以及支持拉伸、矢量/掩膜叠加与可逆坐标映射的 `geo_view` 视图渲染。
- **双轨任务规划与并行子智能体**：采用「Plan Mode（只读勘查 + 结构化澄清 + 非阻塞方案卡片）+ Default 执行期轻量进度清单」双轨解耦模式；支持按角色（`data-inspector`、`rs-analyst`、`reporter`）自由并行派遣独立子进程（`rspi --mode json -p`）；内置 `SYSTEM.md` 直接替换 Pi 默认系统提示词（支持在设置页自定义覆盖）。
- **Web 遥感工作台**：遵循 [DESIGN.md](./DESIGN.md) 极简设计规范的 React + OpenLayers 可拖拽/折叠三栏界面；对话区内置流式 Markdown、工具卡片、内联非阻塞分析方案卡片与多题澄清卡片、输入区上方可折叠进度清单条、统一 `+` 菜单与 `/` 斜杠命令面板、模型/思考强度、规划模式（支持 `Shift+Tab`）与会话级权限切换器、非阻塞内联审批；右侧精简为 3 页签工作区（全画幅地图：按文件路径经后端渲染概览与窗口 PNG + GeoJSON 矢量图层 + 离线 EPSG 投影 + 在线影像/OSM 与天地图底图切换 + 浮层图层抽屉 + 一键上传打开影像；文件树：拖拽上传、直接打开影像到地图与 `inputs/` 删除；报告预览），以及独立偏好设置弹窗（「模型&智能体」预设厂商自动读取目录模型能力与附加模型/自定义服务配置、系统提示词编辑与恢复默认、视觉核验模型与子智能体角色管理、「连接器&技能」可选外部 MCP 连接器与项目/全局技能管理及导入、「地图」天地图底图配置、「安全与审批」带分组工具选择器的可视化审批规则与命令白名单编辑器、「项目记忆」）。
- **完整会话生命周期**：新建对话默认进入本地草稿态（首条消息发送时落盘），支持首句异步自动命名、手动重命名、非侵入式归档（归档后严格只读）与取消归档、永久删除，以及断线重连游标恢复与审批无限期挂起。
- **安全与项目信任机制**：默认仅监听 `127.0.0.1`（监听非 `127.0.0.1` 地址——含 `localhost` 与 `::1`——强制要求 `--token` / `RSPI_WEB_TOKEN`）；文件读写与 `inputs/` 删除接口强制 `realpath` 边界校验；`bashAllowlist` 拦截 Shell 元字符；项目级 `.pi/` 配置、连接器、子智能体与技能均受显式项目信任控制。

## 环境要求

- **Node.js**：`>= 24`（见 [.nvmrc](./.nvmrc)）
- **pnpm**：`11.25.0`（以 [package.json](./package.json) 的 `packageManager` 为准）

## 快速开始

### 1. 安装依赖与构建

首次使用或终端提示 `command not found: pnpm` 时，先用 npm 安装仓库锁定的版本：

```sh
npm install -g pnpm@11.25.0
pnpm --version
```

确认 `pnpm --version` 输出 `11.25.0` 后，在仓库根目录安装依赖并构建：

```sh
pnpm install
pnpm build
```

### 2. 初始化配置目录

```sh
pnpm rspi init
```

该命令会在 `~/.rspi/`（或 `$PI_CODING_AGENT_DIR`）下补齐缺失的配置文件与内置角色模板（重复运行不会覆盖已修改的模型、MCP 配置或记忆）：

- `~/.rspi/settings.json`：Pi 会话目录（默认 `".pi/sessions"`）、默认模型等设置
- `~/.rspi/models.json`：模型提供方与模型列表（预设厂商目录模型的视觉输入与深度推理能力由 Pi 目录自动读取，仅附加目录外新模型或配置自定义服务时写入 `models`；`apiKey` 支持 `$ENV_VAR` 引用环境变量）
- `~/.rspi/mcp.json`：可选外部 MCP 服务配置（默认为空，不依赖任何外部 MCP；`autoEnableCodemode: false`）
- `~/.rspi/rspi.json`：RSPi 专有配置（角色路由、审批规则、图像预算、数据根目录、天地图底图配置、回复语言等，不含传输配置；天地图 Key 也可通过环境变量 `RSPI_TIANDITU_TOKEN` 提供）
- `~/.rspi/agents/*.md`：内置子智能体角色模板
- `~/.rspi/AGENTS.md`、`skills/`、`prompts/`、`memory/{user,lessons}.md`：空目录与全局上下文/记忆初始文件

> `rspi init` **不会生成** `APPEND_SYSTEM.md` 或 `SYSTEM.md`。RSPi 默认直接加载随版本更新的内置 `SYSTEM.md` 替换 Pi 默认系统提示词；仅当用户在设置页自定义（或手动创建）系统提示词时，才会写入 `~/.rspi/SYSTEM.md`。

> **旧版升级说明**：`rspi.json` 采用严格 Schema 校验，已移除旧版 `transfer` 与 `permissions.uploadConfirmBytes` 字段且不做静默兼容。既有环境升级时请手动从 `~/.rspi/rspi.json`（及受信任项目 `.pi/rspi.json`）中删除上述字段（`rspi init` 不会覆盖已有 `rspi.json`），再运行 `pnpm rspi doctor` 检查配置是否通过。首次启动时会自动清理内容未修改或为空的遗留 `~/.rspi/APPEND_SYSTEM.md`；若曾自定义过该文件则会原样保留，并由 `rspi doctor` 提示合并至设置页「系统提示词」。

### 3. 环境自检

```sh
pnpm rspi doctor
```

检查 Node.js 版本、`rspi.json` 严格配置合法性、遗留系统提示词迁移提示、SQLite FTS5、Pi RPC 自定义条目/扩展 UI 探针以及已启用可选 MCP 服务的连通状态（未启用时自动跳过）。

### 4. 启动 Web 工作台

生产模式（同端口托管构建后的前端、REST 与 WebSocket）：

```sh
pnpm rspi web
```

常用参数（支持 `pnpm rspi web --help` / `-h` 查看完整说明；`--data-root` 可重复多次传入以注册多个数据根目录）：

```sh
pnpm rspi web \
  --host 127.0.0.1 \
  --port 8765 \
  --no-open \
  --token <TOKEN> \
  --data-root /path/to/datasets \
  --data-root /path/to/extra \
  --max-sessions 4 \
  --idle-ttl-ms 1800000
```

> 绑定非 `127.0.0.1` 地址（含 `localhost` 与 `::1`）时必须通过 `--token` 或环境变量 `RSPI_WEB_TOKEN` 提供访问令牌；浏览器首次可通过 `/?token=<TOKEN>` 换取 `HttpOnly` Cookie。

开发模式（在根目录两个终端分别启动前后端热重载）：

```sh
# 终端 1：后端（默认 8765）
pnpm dev:server

# 终端 2：前端 Vite（默认 5173，自动代理 /api 与 /ws，可用 RSPI_WEB_TARGET 覆写目标）
pnpm dev:web
```

### 5. CLI 透传与 Pi 子命令

仓库未执行全局 link 时，请先运行 `pnpm build`，再通过 `pnpm rspi <子命令|参数>` 调用。除 `init`、`doctor`、`web` 三个 RSPi 专属子命令外，其余子命令与参数均透传至 Pi `main()` 并自动装配 9 个 RSPi 内联扩展：

- **常用透传子命令**：`mcp`（如 `pnpm rspi mcp list --json` 管理 MCP 服务）、`auth`（模型凭证管理）、`install` / `remove` / `uninstall` / `update` / `list` / `config`（包与资源管理）
- **常用透传参数**：`--help` / `-h`、`--version` / `-v`、`--mode <text|json|rpc>`、`--print` / `-p`、`--continue` / `-c`、`--resume` / `-r`、`--session <path|id>`、`--approve` / `-a`、`--no-approve` / `-na`、`--offline`、`--export`、`--list-models`

## 内置工具与斜杠命令

### 工具（按模块）

| 模块            | 工具                                                                             | 说明                                      |
| --------------- | -------------------------------------------------------------------------------- | ----------------------------------------- |
| `assets`      | `asset_list`、`asset_info`、`asset_annotate`                             | 内部资产账本查询与语义标注                |
| `geo`         | `geo_inspect`、`geo_view`、`geo_band_stats`、`geo_index`                 | 栅格勘查、视觉渲染、波段统计与窗口级指数  |
| `geo`（矢量） | `geo_coords`、`geo_vector_measure`、`geo_vector_relate`、`geo_vector_io` | 坐标换算与带 CRS 守卫的矢量量算/关系/读写 |
| `plan`        | `update_plan`、`request_user_input`                                            | 执行期轻量进度清单与规划模式结构化澄清    |
| `subagent`    | `dispatch`                                                                     | 按角色并行派遣子智能体任务（最多 4 并发） |
| `memory`      | `memory_view`、`memory_search`、`memory_write`                             | 长期记忆查看、FTS5 历史检索与经验写入     |
| `report`      | `report_write`                                                                 | 生成结构化分析报告 `report.md`          |

### 斜杠命令

在 Web 输入框输入 `/` 可打开向上展开的斜杠命令面板，自动合并前端预置的内置命令 `/compact`、RSPi 扩展命令与当前会话动态发现的其他扩展命令、提示词模板及 Skills（注：Pi 的 `get_commands` RPC 不返回 Pi 原生内置命令）。面板高亮选中项后，点击或按 `Enter` 会直接触发无参执行类命令（如 `/plan`、`/yolo`）；按 **`Tab`** 可将命令预填至输入框以继续补充参数：

- `/compact [保留重点]`：提炼历史对话并释放上下文空间
- `/plan [on|plan|off|default|<任务描述>]`：切换规划模式（`plan` / `default`，按会话持久化）；附带任务描述时自动进入规划模式并直接发起勘查规划
- `/yolo [on|off|default|yolo|true|false|1|0]`：切换当前会话的免审批模式（按会话持久化）
- `/memory [project.md|datasets.md|lessons.md]`：查看或编辑项目记忆文件（省略文件名时默认打开 `project.md`）

## 仓库结构

```text
packages/
├── cli/                  # rspi 入口（init / doctor / web / Pi main() 封装与扩展组装）
├── server/               # Hono Web 后端（RPC 会话池、WS 网关、REST、自动命名、文件服务、按路径栅格视图缓存）
├── web/                  # React + OpenLayers + Zustand Web 工作台（Geist + Reicon + 眠海设计规范）
├── protocol/             # 前后端共享协议类型（WS 帧、REST DTO、rspi-* 条目）
├── core/                 # 严格配置校验、SQLite WAL 内部账本、伴随文件发现、审批策略
├── geo/                  # 纯 TS 栅格/矢量/CRS/视图渲染库与 geo 扩展
└── extensions/           # 内联扩展（permission/assets/plan/subagent/memory/report/context/prompt）
resources/                # 内置 SYSTEM.md 与 rspi init 模板（配置、内置角色）
mcp/                      # 遥感专用算法 MCP 工具统一存放目录（权重经网盘分发，不入库）
DESIGN.md                 # 前端界面设计规范
docs/                     # 架构设计与归档记录
```

## 常用开发命令

```sh
pnpm build                                                              # 构建全部工作区包
pnpm typecheck                                                          # 全仓库 TypeScript 类型检查
pnpm test                                                               # 构建 CLI 依赖并运行 Vitest 全量测试
pnpm --filter <pkg> test                                                # 运行单包测试（<pkg> 须为工作区包名或路径）
pnpm --filter @rspi/geo bench:raster /absolute/path/to/uint16.tif       # 须先 pnpm build 并传绝对路径
```

- 单包测试说明：`<pkg>` 须为工作区包名（如 `@rspi/core`、`@rspi/geo`、`@rspi/server`、`@rspi/web`、`@rspi/cli`、`@rspi/protocol`、`@rspi/extension-*`）或路径；各包单测已内置依赖前置或源码别名，无需先手动 `pnpm build` 即可直接执行 `pnpm --filter <pkg> test`；但 `@rspi/server` 默认夹具调用 `packages/cli/dist/bin.js`，干净仓库首次单跑 `@rspi/server` 前需先执行一次 `pnpm build`。
- 栅格压测说明：`pnpm --filter @rspi/geo bench:raster /absolute/path/to/...` 仍需先在根目录执行 `pnpm build` 且传入 GeoTIFF **绝对路径**（`pnpm --filter` 会切换工作目录至 `packages/geo/`）。

## 常用环境变量

| 变量 / 语法 | 作用 | 说明 |
| --- | --- | --- |
| `PI_CODING_AGENT_DIR` | 覆写全局配置与状态目录 | 默认 `~/.rspi`（支持 `~/` 展开） |
| `RSPI_WEB_TOKEN` | Web 访问令牌 | 监听非 `127.0.0.1` 地址时必填，与 `--token` 等价 |
| `RSPI_WEB_DATA_ROOTS` | 覆写允许访问的数据根目录 | JSON 数组字符串，每项须为绝对路径（如 `'["/data/rs"]'`） |
| `RSPI_WEB_TARGET` | 开发模式 Vite 代理后端地址 | 默认 `http://127.0.0.1:8765` |
| `RSPI_TIANDITU_TOKEN` | 服务端天地图底图 Key | 覆写或补充 `rspi.json` 中的天地图 Token |
| `VITE_TIANDITU_TOKEN` | 前端 Vite 天地图回退 Token | 开发/构建期可选回退配置 |
| `PI_OFFLINE` | 禁用启动期联网操作 | 设为 `1`（或真值）时生效，等价于 CLI `--offline` |
| `RSPI_TEST_UINT16_TIFF` | 真实传感器多波段测试样本路径 | 设绝对路径后运行 `pnpm test` 启用真实 Uint16 GeoTIFF 测试 |
| `$ENV_VAR`（配置值引用） | 在配置文件中引用环境变量 | `~/.rspi/models.json` 与 `auth.json` 的 `apiKey` 支持 `$ENV_VAR`（Pi 运行期另支持 `${ENV_VAR}` 与 `!command`） |

## 运行时数据布局

- `~/.rspi/`（或 `$PI_CODING_AGENT_DIR`）：
  - 全局配置：`settings.json`、`models.json`（模型提供方仅支持全局配置，**不存在**项目级 `.pi/models.json`）、`mcp.json`、`rspi.json`
  - 凭据与信任：`auth.json`（模型凭证）、`mcp-auth.json`（MCP OAuth 凭证）、`trust.json`（显式项目信任记录）
  - Web 索引与归档：`projects.json`（已登记项目）、`session-meta.json`（会话归档元数据）
  - 提示词、角色、技能与记忆：`AGENTS.md`、`SYSTEM.md`（可选，仅在用户自定义系统提示词时存在）、`agents/*.md`、`skills/`、`prompts/`、`memory/{user,lessons}.md`、`memory/index.db`（全局历史检索库）；未配置 `"sessionDir": ".pi/sessions"` 时 Pi 会话回落至 `~/.rspi/sessions/`
- `<workspace>/.pi/`：
  - 项目级覆盖与资源（受显式项目信任控制）：`rspi.json`、`settings.json`、`mcp.json`、`agents/`、`skills/`（以及项目根目录或祖先目录中的 `.agents/skills/`）；**不存在项目级 `.pi/models.json`**
  - 会话与项目状态：`sessions/`（会话 JSONL）、`rspi/index.db`（SQLite WAL 内部资产账本、任务与 FTS5 索引）、`rspi/memory/{project,datasets,lessons}.md`（项目记忆）、`rspi/views-cache/`（按路径缓存的栅格视图）
- `<workspace>/outputs/<task-id>/`：任务级产物目录（`manifest.json`、`report.md`、`artifacts/`、`views/`、`steps/`）

## 相关文档

- [遥感算法 MCP 统一管理指南](./mcp/README.md)
- [可选场景示例 · 主动局部精查与外部 MCP 接入](./examples/local-inspection/README.md)
- [全局架构设计](./docs/architecture.md)
- [前端界面设计规范](./DESIGN.md)
- [阶段 3 联调与影像验证记录（归档）](./docs/archive/stage3/verification.md)
- [仓库开发指南](./AGENTS.md)
