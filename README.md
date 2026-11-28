# RSPi

基于 `@earendil-works/pi-coding-agent@1.6.1` 的轻量化遥感 Agent 系统，采用 **薄壳 + Pi 内联扩展 + Web 优先** 架构，将本地遥感数据勘查、视觉核验、任务规划、多角色子智能体协作与远程遥感算法 MCP 服务整合到统一的本地 Web 工作台中。

## 核心特性

- **地理资产账本与句柄优先传输**：使用本地 SQLite（WAL）维护 `GeoAsset` 账本与复合哈希缓存；支持伴随文件自动发现（含 World File、RPC、Shapefile、ENVI `.hdr` 及其无扩展名主文件）与跨进程单飞上传，向远程 MCP 服务传递合法句柄并自动下载登记产物。
- **纯 TS 本地遥感工具与视觉核验**：基于 `geotiff`、`proj4`、`@turf/turf`、`pngjs` 提供零原生依赖的栅格勘查、波段统计、窗口级遥感指数（NDVI/NDWI/MNDWI/NDBI/EVI/SAVI）、CRS 守卫矢量分析，以及支持拉伸、矢量/掩膜叠加与可逆坐标映射的 `geo_view` 视图渲染。
- **先勘查、后规划与并行子智能体**：遵循「数据体检 → 方案规划与确认 → 预暂存 → 执行与核验 → 报告交付」闭环；支持按角色（`data-inspector`、`rs-analyst`、`reporter`）并行派遣独立子进程（`rspi --mode json -p`）。
- **Web 遥感工作台**：遵循 [DESIGN.md](./DESIGN.md) 极简设计规范的 React + OpenLayers 可拖拽/折叠三栏界面；内置流式 Markdown 对话、工具卡片、统一 `+` 菜单与 `/` 斜杠命令面板、模型/思考强度与会话级权限切换器、非阻塞内联审批；全画幅地图工作区（GeoTIFF/COG Range 直读 + 大图概览/窗口 PNG 按需降级 + 离线 EPSG 投影 + 在线影像/OSM 与天地图底图切换 + 浮层图层抽屉）、计划 DAG、资产账本、文件树（拖拽上传与 `inputs/` 删除）、报告预览，以及独立偏好设置弹窗（「模型&智能体」提供方/子智能体角色管理与智能体设置、「连接器&技能」连接器与项目/全局技能管理及导入、「地图」天地图底图配置、「安全与审批」带分组工具选择器的可视化审批规则编辑器、「项目记忆」）。
- **完整会话生命周期**：新建对话默认进入本地草稿态（首条消息发送时落盘），支持首句异步自动命名、手动重命名、非侵入式归档（归档后严格只读）与取消归档、永久删除，以及断线重连游标恢复与审批无限期挂起。
- **安全与项目信任机制**：默认仅监听 `127.0.0.1`（非回环绑定强制 `--token` / `RSPI_WEB_TOKEN`）；文件读写与 `inputs/` 删除接口强制 `realpath` 边界校验；`bashAllowlist` 拦截 Shell 元字符；项目级 `.pi/` 配置、连接器、子智能体与技能均受显式项目信任控制。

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

该命令会在 `~/.rspi/` 下补齐缺失的配置文件与内置角色模板（重复运行不会覆盖已修改的模型、MCP 配置或记忆）：

- `~/.rspi/settings.json`：Pi 会话目录、默认模型等设置
- `~/.rspi/models.json`：模型提供方与模型列表（视觉模型需声明 `"input": ["text", "image"]`）
- `~/.rspi/mcp.json`：远程遥感算法 MCP 服务配置（默认 `autoEnableCodemode: false`）
- `~/.rspi/rspi.json`：RSPi 专有配置（角色路由、传输适配器、审批规则、图像预算、数据根目录、天地图底图配置等；天地图 Key 也可通过环境变量 `RSPI_TIANDITU_TOKEN` 提供）
- `~/.rspi/APPEND_SYSTEM.md` 与 `~/.rspi/agents/*.md`：遥感系统提示词与内置子智能体角色

### 3. 环境自检

```sh
pnpm rspi doctor
```

检查 Node.js 版本、SQLite FTS5、Pi RPC 自定义条目/扩展 UI 探针以及已启用 MCP 服务的连通状态。

### 4. 启动 Web 工作台

生产模式（同端口托管构建后的前端、REST 与 WebSocket）：

```sh
pnpm rspi web
```

常用参数：

```sh
pnpm rspi web \
  --host 127.0.0.1 \
  --port 8765 \
  --no-open \
  --token <TOKEN> \
  --data-root /path/to/datasets \
  --max-sessions 4 \
  --idle-ttl-ms 1800000
```

> 绑定非 `127.0.0.1` 地址时必须通过 `--token` 或环境变量 `RSPI_WEB_TOKEN` 提供访问令牌；浏览器首次可通过 `/?token=<TOKEN>` 换取 `HttpOnly` Cookie。

开发模式（在根目录两个终端分别启动前后端热重载）：

```sh
# 终端 1：后端（默认 8765）
pnpm dev:server

# 终端 2：前端 Vite（默认 5173，自动代理 /api 与 /ws，可用 RSPI_WEB_TARGET 覆写目标）
pnpm dev:web
```

## 内置工具与斜杠命令

### 工具（按模块）

| 模块            | 工具                                                                             | 说明                                      |
| --------------- | -------------------------------------------------------------------------------- | ----------------------------------------- |
| `assets`      | `asset_list`、`asset_info`、`asset_stage`、`asset_annotate`              | 资产查询、远程暂存与语义标注              |
| `geo`         | `geo_inspect`、`geo_view`、`geo_band_stats`、`geo_index`                 | 栅格勘查、视觉渲染、波段统计与窗口级指数  |
| `geo`（矢量） | `geo_coords`、`geo_vector_measure`、`geo_vector_relate`、`geo_vector_io` | 坐标换算与带 CRS 守卫的矢量量算/关系/读写 |
| `plan`        | `plan_create`、`plan_ready`、`plan_update`                                 | 先勘查后规划、就绪步骤查询与计划修订      |
| `subagent`    | `dispatch`                                                                     | 按角色并行派遣子智能体任务（最多 4 并发） |
| `memory`      | `memory_view`、`memory_search`、`memory_write`                             | 长期记忆查看、FTS5 历史检索与经验写入     |
| `report`      | `report_write`                                                                 | 生成结构化分析报告 `report.md`          |

### 斜杠命令

在 Web 输入框输入 `/` 可打开向上展开的斜杠命令面板，自动合并内置命令与当前会话动态发现的扩展命令、提示词模板及 Skills：

- `/compact [保留重点]`：提炼历史对话并释放上下文空间
- `/plan [on|off|<任务描述>]`：切换只读规划模式；附带任务描述时自动进入只读规划并直接发起规划
- `/todos`：查看当前计划进度
- `/yolo [on|off|default|yolo]`：切换当前会话的免审批模式（按会话持久化）
- `/memory [主题]`：查看或编辑项目记忆
- `/export`：导出当前任务的 `manifest.json` 资产与用量清单

## 仓库结构

```text
packages/
├── cli/                  # rspi 入口（init / doctor / web / Pi main() 封装与扩展组装）
├── server/               # Hono Web 后端（RPC 会话池、WS 网关、REST、自动命名、Range 文件服务、视图缓存）
├── web/                  # React + OpenLayers + Zustand Web 工作台（Geist + Reicon + Quiet Instrument 规范）
├── protocol/             # 前后端共享协议类型（WS 帧、REST DTO、rspi-* 条目）
├── core/                 # 配置校验、SQLite WAL 账本、TransferAdapter、审批策略
├── geo/                  # 纯 TS 栅格/矢量/CRS/视图渲染库与 geo 扩展
└── extensions/           # 内联扩展（permission/assets/plan/subagent/memory/report/context/prompt）
resources/                # rspi init 模板（配置、APPEND_SYSTEM.md、内置角色）
DESIGN.md                 # 前端界面设计规范
docs/                     # 架构设计与归档记录
```

## 常用开发命令

```sh
pnpm build                                       # 构建全部工作区包
pnpm typecheck                                   # 全仓库 TypeScript 类型检查
pnpm test                                        # 构建 CLI 依赖并运行 Vitest 全量测试
pnpm --filter <pkg> test                         # 运行单包测试
pnpm --filter @rspi/geo bench:raster <tif-path>  # 运行真实 GeoTIFF 读取与渲染压测
```

设置环境变量 `RSPI_TEST_UINT16_TIFF=/path/to/multiband.tif` 后运行 `pnpm test` 可启用真实传感器样本测试。

## 运行时数据布局

- `~/.rspi/`：全局配置、凭据、模型/MCP 配置、Web 项目登记（`projects.json`）与会话归档元数据（`session-meta.json`）、内置角色与全局记忆（`memory/{user,lessons}.md`）
- `<workspace>/.pi/`：项目级覆盖配置（需显式信任）、会话 JSONL（`sessions/`）与项目状态（`rspi/index.db`、`rspi/assets/`、`rspi/memory/`）
- `<workspace>/outputs/<task-id>/`：任务级产物目录（`plan.json`、`manifest.json`、`report.md`、`artifacts/`、`views/`、`steps/`）

## 相关文档

- [全局架构设计（v3）](./docs/architecture.md)
- [前端界面设计规范](./DESIGN.md)
- [阶段 3 联调与影像验证记录（归档）](./docs/archive/stage3/verification.md)
- [仓库开发指南](./AGENTS.md)
