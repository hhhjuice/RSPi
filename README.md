# RSPi

基于 `@earendil-works/pi-coding-agent@1.6.1` 的轻量化遥感 Agent 系统，采用 **薄壳 + Pi 内联扩展 + Web 优先** 架构，将本地遥感数据勘查、视觉核验、任务规划、多角色子智能体协作与远程遥感算法 MCP 服务整合到统一的本地 Web 工作台中。

## 核心特性

- **地理资产账本与句柄优先传输**：使用本地 SQLite（WAL）维护 `GeoAsset` 账本与复合哈希缓存；支持伴随文件自动发现（含 World File、RPC、Shapefile、ENVI `.hdr` 及其无扩展名主文件）与跨进程单飞上传，向远程 MCP 服务传递合法句柄并自动下载登记产物。
- **纯 TS 本地遥感工具与视觉核验**：基于 `geotiff`、`proj4`、`@turf/turf`、`pngjs` 提供零原生依赖的栅格勘查、波段统计、窗口级遥感指数（NDVI/NDWI/MNDWI/NDBI/EVI/SAVI）、CRS 守卫矢量分析，以及支持拉伸、矢量/掩膜叠加与可逆坐标映射的 `geo_view` 视图渲染。
- **先勘查、后规划与并行子智能体**：遵循「数据体检 → 方案规划与确认 → 预暂存 → 执行与核验 → 报告交付」闭环；支持按角色（`data-inspector`、`rs-analyst`、`reporter`）并行派遣独立子进程（`rspi --mode json -p`）。
- **Web 遥感工作台**：React + OpenLayers 三栏界面，内置流式 Markdown 对话、工具卡片、地图视图（GeoTIFF/COG Range 直读 + 大图概览/窗口 PNG 按需降级 + 离线 EPSG 投影）、计划 DAG、资产账本、文件树/拖拽上传、报告预览与设置面板。
- **安全与项目信任机制**：默认仅监听 `127.0.0.1`（非回环绑定强制 `--token` / `RSPI_WEB_TOKEN`）；文件接口强制 `realpath` 边界校验；`bashAllowlist` 拦截 Shell 元字符；项目级 `.pi/` 配置与 MCP 服务受显式项目信任控制。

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
- `~/.rspi/rspi.json`：RSPi 专有配置（角色路由、传输适配器、审批规则、图像预算、数据根目录等）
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

- `/plan`：切换只读规划模式
- `/todos`：查看当前计划进度
- `/yolo`：切换当前会话的免审批模式
- `/memory`：查看或编辑项目记忆
- `/export`：导出当前任务的 `manifest.json` 资产与用量清单

## 仓库结构

```text
packages/
├── cli/                  # rspi 入口（init / doctor / web / Pi main() 封装与扩展组装）
├── server/               # Hono Web 后端（RPC 会话池、WS 网关、REST、Range 文件服务、视图缓存）
├── web/                  # React + OpenLayers + Zustand Web 工作台
├── protocol/             # 前后端共享协议类型（WS 帧、REST DTO、rspi-* 条目）
├── core/                 # 配置校验、SQLite WAL 账本、TransferAdapter、审批策略
├── geo/                  # 纯 TS 栅格/矢量/CRS/视图渲染库与 geo 扩展
└── extensions/           # 内联扩展（permission/assets/plan/subagent/memory/report/context/prompt）
resources/                # rspi init 模板（配置、APPEND_SYSTEM.md、内置角色）
docs/                     # 架构设计与验证文档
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

- `~/.rspi/`：全局配置、凭据、模型/MCP 配置、内置角色与全局记忆（`memory/{user,lessons}.md`）
- `<workspace>/.pi/`：项目级覆盖配置（需显式信任）、会话 JSONL（`sessions/`）与项目状态（`rspi/index.db`、`rspi/assets/`、`rspi/memory/`）
- `<workspace>/outputs/<task-id>/`：任务级产物目录（`plan.json`、`manifest.json`、`report.md`、`artifacts/`、`views/`、`steps/`）

## 相关文档

- [全局架构设计（v3）](./docs/architecture.md)
- [阶段 3 联调与影像验证记录](./docs/stage3/verification.md)
- [仓库开发指南](./AGENTS.md)
