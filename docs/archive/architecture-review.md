# RSPi 架构方案评审与优化建议

> **评审对象**：`docs/architecture.md`（基座：`@earendil-works/pi-coding-agent@1.6.1`）  
> **文档用途**：作为下一轮架构修订输入，指导完善 RSPi 的全局模块设计与接口边界。

---

## 1. 评审前提与目标校准

在基于本文修订 `docs/architecture.md` 时，请先明确以下两条顶层前提：

1. **彻底解耦当前 ERS-MCP 的临时实现细节**：
   - 上一版方案未接触 ERS 源码，仅依据当前在线的 ERS MCP 实例做推断，导致部分传输细节（如 `data/`、`outputs/` 路径正则、`/uploads?filename=`、`companion_upload_url` 等）与当前 ERS 临时约定隐式耦合，且容易误把当前 ERS 的工具集合当成整个遥感 Agent 的目标范围。
   - **后续 ERS 本身会重构**，在 RSPi 视角下只需要将其抽象为**“远程遥感算法工具 MCP 服务（之一）”**。RSPi 应围绕**通用、专业的遥感 Agent 架构**来设计，而非迁就当前 ERS 的具体实现。
2. **模块设计全面，初版功能克制**：
   - 框架层面应覆盖专业遥感 Agent 所需的**完整模块与核心抽象接口**（留好扩展位与数据契约，避免后期推倒重来）。
   - 每个模块的 **v1 实现深度保持最小可用（MVP）**，不追求一步做重、不引入过早的复杂依赖。

---

## 2. 原方案总体评价与保留项

原方案工程风格非常克制、结构清晰，以下核心决策应**明确保留**：

- **薄壳 + Pi Extension 架构**：不 fork Pi 内核，复用原生 Agent Loop、会话树、自动压缩、TUI/JSON/RPC 与 Skills 加载机制，精准锁定上游版本。
- **证据纪律与产物可追溯理念**：区分观测结论与推断、强制声明 CRS 与单位、按任务独立目录（`outputs/<task-id>/`）沉淀 `plan` / `manifest` / `report`。
- **基于 `systemPromptOptions.sections` 的抗压缩状态注入**：避免长程遥感任务在上下文压缩后丢失任务状态与资产信息。
- **显式的扩展加载顺序编排（§8）**：权限判定位于传输之前，防止被拦截的调用触发无效上传。
- **多模型角色路由与视觉感知降级**：兼容本地 H100 vLLM（Qwen3 / Qwen3-VL）与商用 API。

**主要差距**：原方案本质上是“**通用编码 Agent + 远程 MCP 包装 + 少量本地 GIS 工具**”，在遥感专属的**空间资产状态治理、主动多尺度视觉核验闭环、先勘查后规划范式、大幅面/批量处理抽象**上存在明显空白，且在传输层、多进程并发和本地矢量计算上存在阻塞性技术隐患。

---

## 3. P0 必须修复的架构硬伤

### 3.1 资产传输层（M3）：路径碰撞、校验冲突与协议耦合

**问题诊断**：
1. **本地/远程路径命名空间碰撞**：本地任务产物目录为 `outputs/<task-id>/...`，而 M3 跳过上传的规则是 `remotePathPattern: "^(data|outputs)/"`。本地 `geo-tools` 生成的 `outputs/.../ndwi.tif` 或用户本地常见目录 `data/scene.tif` 都会命中该正则而被误判为远程文件，直接跳过上传导致远程调用失败。
2. **Schema 校验时机与改写机制冲突**：若 Pi 在 `tool_call` 钩子之前执行 JSON Schema（AJV）校验，而远程工具 Schema 对路径有服务端格式约束，模型传本地路径会在进入钩子前被直接拦截；同时，Schema 提示与 System Prompt 指示冲突会诱导 Qwen3 编造远程路径。
3. **伴随文件不完整与缓存失效漏洞**：
   - 遥感常见关键伴随文件除 `.hdr/.shx/.dbf/.prj` 外，还包括 `.tfw/.jgw/.pgw`（World File，漏传会丢空间参考）、`.rpc/.rpb`（RPC 模型参数）、`.msk`（GDAL 外部掩膜）、`.cpg`（Shapefile 编码）；而 `.ovr` 金字塔文件通常无需上传，反而白耗带宽。
   - 仅按主文件 `sha256` 缓存会在 `.hdr/.prj/.dbf` 变更时错误命中旧缓存；且对 GB 级影像每次全量哈希开销大。
4. **传输协议写死于当前 ERS**：将 `/uploads?filename=`、`companion_upload_url` 等细节耦合进核心逻辑，不利于后续 ERS 重构或接入其他遥感 MCP 服务。

**优化方向**：
- 将传输层抽象为 **可插拔的 `TransferAdapter` 接口**（`upload / download / resolveHandle / listCompanions`），初版提供通用的 HTTP 适配器实现，支持通过配置或服务端契约适配未来新版 ERS。
- **废除正则猜路径**：在运行时资产账本与 `index.db` 中维护显式的**本地↔远程句柄映射表**（`assetId ↔ localPath ↔ compositeHash ↔ server/remoteHandle`），仅对映射表中已登记的远程句柄跳过上传；哈希缓存使用 `(realpath, mtime, size) → compositeHash(主文件+伴随文件)` 二级索引。
- 参数改写时显式跳过 `output*` 类输出路径字段，并保留显式 `asset_stage` 工具作为透传受限时的兜底通道；大文件上传预留分片/断点续传接口位。

---

### 3.2 子智能体（M6）：并发写冲突与大文件审批死锁

**问题诊断**：
1. **大文件上传审批死锁**：M3 规定上传 >500MB 需确认且无 UI 时拒绝，M6 规定子进程中所有 `ask` 按 `deny` 处理。父会话已批准的遥感计划一旦交由子智能体处理 >500MB 影像，必在上传阶段静默失败。
2. **多进程并发竞态**：最多 4 个 `rspi --mode json -p` 子进程并行时会引发四类问题：
   - 共享 `.pi/rspi/index.db` 在未启用 SQLite `WAL` + `busy_timeout` 时触发 `SQLITE_BUSY`；
   - 并发读写共享 `manifest.json` / `plan.json` 导致写覆盖丢数据；
   - 多个子进程同时上传同一大文件触发重复上传；
   - 每次 spawn 冷启动均需重新加载扩展并重建远程 MCP 会话。

**优化方向**：
- **重新评估执行模式**：优先论证能否基于 Pi SDK 原生 `createAgentSession()` 采用**进程内隔离会话**实现子智能体（共享 MCP 连接池、SQLite 连接与上传去重锁，零冷启动）；仅在需要强崩溃/内存隔离时保留子进程模式。
- **无论选哪种模式，补齐并发约束**：
  - 子任务只写独立 `steps/<stepId>/manifest.json`，由父会话单点归并写入主 `manifest.json` 与 `plan.json`；
  - SQLite 强制开启 `PRAGMA journal_mode=WAL` 与 `busy_timeout`；
  - 对同 `compositeHash` 的并发上传做进程内 singleflight 或文件锁去重；
  - 大文件上传授权在**父会话计划确认或 `dispatch` 前的 pre-stage 阶段一次性完成**，向子智能体下发任务级授权票据或直接传递已上传的资产 ID。

---

### 3.3 本地遥感基础层（M4）：Turf 坐标系陷阱与纯 JS 栅格上限

**问题诊断**：
1. **`@turf/turf` 静默数值错误**：Turf 默认所有坐标为 **WGS84 经纬度（EPSG:4326）**。遥感算法输出的矢量常处于投影坐标系（如 UTM 米）或像素坐标系（`pixel`），直接传入 `turf.area/distance/buffer` 不会报错，而是静默输出完全错误的数值。
2. **纯 TS `geotiff.js` 能力越界**：`geotiff.js` 写 GeoTIFF 需在 V8 堆内构造完整 `ArrayBuffer`，对大遥感图做 `geo_index` 极易 OOM，且压缩/GeoKeys/BigTIFF 写出不完整；同时缺乏**栅格重投影、网格对齐（resample/warp）**以及 Sentinel-2 JP2 / ENVI / HDF5 / GeoPackage / Shapefile 支持。

**优化方向**：
- **明确分层边界**：
  - **内置纯 TS 工具层（零依赖、必选）**：定位收缩为**只读元数据勘查、轻量概览统计、坐标转换、带 CRS 守卫的矢量基础操作、以及多尺度/叠加快视图渲染**；不做整景重型栅格写出（`geo_index` 仅限小图/窗口级快速计算，或下沉到重型计算后端）。
  - **重型栅格/多格式处理层（扩展位）**：明确通过“**远程算法 MCP**”或“**可选本地 Python/GDAL 执行后端（由 `rspi doctor` 探测，有则启用、无则优雅降级）**”承担重投影、网格对齐、格式转换与大图波段运算。
- **矢量工具强制 CRS 守卫**：所有几何参数显式携带空间框架（`pixel` / `projected(EPSG)` / `geographic(EPSG:4326)`）：像素域走欧氏平面几何、投影域走平面或 `proj4` 重投影后量算、地理经纬度走大地测量；缺失 CRS 时严禁输出米制结果。

---

### 3.4 安全与 Pi SDK 假设校验（M0、M9）

1. **`bashAllowlist` 命令注入漏洞**：简单通配符（如 `ls *`）可被 `ls . && rm -rf /`、`$(...)`、管道/重定向绕过。白名单匹配必须前置拦截 `;`、`&&`、`||`、`|`、`` ` ``、`$()`、`>`、`<` 等 Shell 元字符，或对只读命令采用固定参数化工具替代。
2. **未标注 MCP `annotations` 工具的默认策略**：若远程 MCP 服务未填写 `readOnlyHint/destructiveHint`，当前规则会默认放行所有高耗时/写入类工具。建议允许在配置中区分**只读探查工具 / 高算力 GPU 推理工具 / 写入副作用工具**的默认策略。
3. **Pi SDK 1.6.1 关键 API 前置核实**（并入 §10 实测清单）：
   - 确认 `@earendil-works/pi-coding-agent@1.6.1` 的 `main(argv, { extensionFactories })` 是否直接支持该签名（而非仅在 `DefaultResourceLoader` / `createAgentSession()` 中可用），并核实内联扩展与 Pi 原生 MCP/tool_search 扩展的钩子执行顺序；
   - 实测 `validateToolArguments` 与 `tool_call` 的先后顺序，确认参数改写机制可行。

---

## 4. 遥感 Agent 全景模块补全建议（框架全面、实现克制）

建议在修订版架构中建立完整的遥感 Agent 模块全景，明确各模块的**架构完整度（接口/数据结构到位）**与 **v1 克制实现范围**：

| 领域层 | 模块 | 状态 | 架构职责（完整设计） | v1 实现深度（保持克制） |
|---|---|---|---|---|
| 接入与运行 | M0 CLI 与运行底座 | 保留+核实 | Pi 薄封装、扩展编排、环境自检 `doctor` | 完整实现 |
| 模型与推理 | M1 模型与角色路由 | 增强 | 区分主规划/视觉核验/子任务/摘要角色及视觉降级 | 保持轻量配置路由 |
| 算法服务 | M2 远程算法 MCP 接入 | 增强 | 服务无关的 MCP 接入、工具检索、长任务容错、批处理演进位 | 优先 `tool_search` + 可选 `direct`；预留异步任务与 `codemode` 接口 |
| **资产治理** | **M3 地理资产账本与传输层** | **重构升级** | 统一管理资产元数据（CRS/波段/bbox/物理量角色）+ 可插拔传输适配器 + 复合哈希缓存 | 本地 SQLite 账本 + HTTP 适配器 + 注入精简 `rspi_assets` section |
| 本地基础 | M4 本地遥感基础工具 | 收缩+加固 | 轻量纯 TS 勘查/渲染/CRS 守卫矢量 + 可选本地 GDAL 扩展位 | 纯 TS 只读勘查 + 渲染 + CRS 守卫矢量；GDAL 仅留探针/扩展位 |
| **视觉感知** | **M5（新）视觉感知与核验闭环** | **新增模块** | 概览→局部放大（可逆坐标）→结果叠加 QA→多模态拉伸 + **VLM 图像上下文预算治理** | 窗口渲染 + 矢量/掩膜基础叠加 + SAR 对数拉伸 + 历史图自动淘汰 |
| **领域护栏** | **M6（新）遥感领域约束层** | **新增轻量层** | 定量数据 vs 显示图隔离、CRS/单位一致性校验、算法输入适用性预检 | 轻量元数据检查（警告/拦截）+ 提示词规范，不做重型规则引擎 |
| 任务编排 | M7 规划与任务管理 | 调整范式 | **先勘查、后规划（Inspect-First）**、支持探索式计划修订、DAG 步骤状态 | 两阶段流程 + `plan.json` + TUI 进度卡片 |
| 并发执行 | M8 子智能体与批处理抽象 | 增强 | 角色定义、并发隔离、用量汇总 + **大幅面分块/批量执行责任边界定义** | 解决并发锁与预授权；分块/批处理先定接口契约与演进路径 |
| 记忆与上下文 | M9 记忆与上下文管理 | 增强 | 分层记忆（补充传感器/区域/算法经验）+ 文本/图像双维度上下文预算 | 沿用 Markdown + FTS5 + 图像轮次淘汰 |
| 治理与交付 | M10 权限、提示词、Skills、交付 | 增强 | 安全审批、通用遥感方法论提示词、行业 SOP Skills 位、带空间 bbox 的 manifest/report | 修白名单漏洞；`manifest` 加 `crs/bbox_wgs84`；保留轻量轨迹字段 |
| 对外接口 | M11 接口层（`rspi serve`） | 补充 | TUI / JSON / RPC / HTTP+SSE/WS 网关 + 文件上传 + 会话生命周期回收 | 补 `POST /uploads` 与会话 TTL |

### 五项核心遥感架构补充说明

#### 1. 运行时地理资产账本（Geospatial Asset Registry）
将原 M3 的缓存表与原 M12 的事后 `manifest.json` 前置统合为**运行时核心数据结构**，并在 `before_agent_start` 精简注入 `sections["rspi_assets"]`：
```ts
interface GeoAsset {
  assetId: string;                    // 稳定引用 ID，如 a1, a2
  localPath?: string;                 // 本地路径
  remoteRefs?: Record<string, string>;// serverName -> remoteHandle
  companionFiles?: string[];          // 伴随文件列表
  compositeHash?: string;             // 主文件 + 伴随文件联合哈希
  kind: "raster" | "vector" | "image" | "table" | "report" | "other";
  dataRole: "quantitative" | "categorical" | "display_only" | "metadata";
  spatial?: {
    crs: string | null;               // 如 EPSG:32650 / EPSG:4326 / null(pixel)
    frame: "pixel" | "projected" | "geographic";
    width?: number; height?: number;
    pixelSize?: [number, number];     // 原生坐标单位下的分辨率
    bboxWgs84?: [number, number, number, number]; // 便于 WebGIS 直接展示
    parentTransform?: unknown;        // 裁剪/重采样回溯到原图的映射
  };
  spectral?: {
    bandCount: number;
    dtype: string;
    nodata?: number | null;
    bandSemantics?: string[];         // 如 ["B","G","R","NIR","SWIR1","SWIR2"]
  };
  producedBy?: { tool: string; toolCallId: string; stepId?: string };
}
```
- **价值**：大幅降低 Qwen3 等模型在多步流程中的波段号、CRS、路径幻觉；直接支撑领域护栏检查；让前端地图可直接消费 `bboxWgs84`。

#### 2. 主动多尺度视觉感知与核验闭环（Visual Perception & QA）
遥感影像动辄上万像素，且算法结果易受云、阴影、尺度失配影响。框架中应把视觉能力定义为一个闭环而非单次 `quicklook`：
- **Look（整景概览）**：基于金字塔/下采样快速生成全图预览 + 空间范围网格标注。
- **Zoom（局部放大）**：支持按像素窗口或地理 bbox 裁剪高分辨率切片，输出 PNG 时同时记录可逆坐标映射，让 VLM 能“放大看清小目标并报回原图坐标”。
- **Overlay（结果核验叠加）**：支持将矢量（检测框/多边形/路网）或二值/分类掩膜半透明叠加到原图/假彩色底图上，供 VLM 执行视觉自检（剔除明显误检/说明局限）。
- **多模态拉伸策略**：至少区分 `rgb_percentile`（光学常规）、`false_color`（多光谱指定三波段）、`sar_db`（SAR 对数拉伸）、`categorical_palette`（分类/掩膜着色）。
- **VLM 图像上下文预算**：在上下文管理层加入图像块治理策略（例如仅保留最近 $N$ 轮图像原始 base64，较早图像自动替换为文本引用 + 文件路径），防止多轮看图导致上下文溢出。

#### 3. 两阶段“先勘查、后规划”工作流（Inspect-First）
修正原方案 §7 中“未看图就出正式计划”的顺序：
1. **阶段 0 · 数据体检（只读、自动执行）**：对用户输入的影像/矢量自动读取元数据（维度、波段、dtype、CRS、NoData/有效率）并在视觉模型可用时生成低成本概览图，写入资产账本。
2. **阶段 1 · 方案规划（需确认）**：基于已核实的资产属性与可用算法能力生成计划（避免给 3 波段 RGB 影像规划 6 波段多光谱算法），复杂任务请求用户确认。
3. **阶段 2 · 执行、核验与动态修订**：执行中如发现数据质量问题或视觉核验不通过，允许通过 `plan_update` 修订后续步骤。

#### 4. 大幅面分块 / 批处理与长时异步任务演进位
- **分块与批处理边界**：遥感分析极易遇到“万级像素大图滑窗推理”或“检测出 N 个目标后逐个裁剪分类”。架构文档需明确初版与二期的处理边界：
  - v1 优先由远程算法服务自身处理单景滑窗，或通过轻量批处理参数传数组；
  - 保留 **Pi `codemode`** 作为 v1.1 重点演进能力（用于复杂循环批处理与多工具组合），避免一刀切永久关闭。
- **长时 GPU 任务容错**：明确 Streamable HTTP 长连接在网络抖动/笔记本休眠时的断链风险；架构层为远程工具调用预留**异步任务协议/幂等键**演进位（避免自动重试导致 H100 重复推理）。
- **`tool_search` 中英文检索优化**：Pi 原生 `tool_search` 基于 BM25。在系统提示词中约束模型使用英文标准遥感术语检索；并在配置层支持当工具总量适中时启用“高频工具 `direct` + 极简能力分类索引（~300 token）”的混合策略，降低 Qwen3 漏召回风险。

#### 5. 轻量领域护栏与通用方法论沉淀
- **轻量前置护栏**（挂在 `tool_call` 或工具入口，v1 仅做高价值低成本检查）：
  - 阻止将 `dataRole: "display_only"`（拉伸后的可视化 PNG）误传给需要定量像素值的算法；
  - 阻止无 CRS 几何输出米制面积/缓冲区；
  - 对波段数明显不匹配或全无效（NoData 100%）输入给出明确拦截提示。
- **Skills 作为遥感行业 SOP 载体**：继续保持 v1 不内置重型 Skill，但在架构中明确 Skills 未来承载“行业分析流程模板”（如洪水评估、火烧迹地、建筑变化检测、SAR 目标判读等），与规划模块和资产账本自然衔接。

---

## 5. 接口层与轻量可观测性补充（P2）

1. **`rspi serve` 补充**：
   - 增加 `POST /sessions/:id/uploads`（供 Web 前端上传待分析遥感数据并登记进资产账本）；
   - 增加 `GET /sessions/:id/assets`（返回资产账本含 `bboxWgs84`，方便未来接 WebGIS 地图预览）；
   - 增加空闲会话 TTL 回收与退出时子进程清理机制。
2. **零侵入评测埋点（M14）**：
   - 初版不引入外部可观测平台，但在 `plan.json` / `manifest.json` 中顺手记录每步耗时、模型名、重试次数、传输字节数、视觉核验标记，便于后续低成本构建遥感 Agent 回归评测集。

---

## 6. RSPi 与未来新版 ERS 的解耦契约建议（供协同演进参考）

为确保 RSPi 彻底“MCP 服务无关”，同时便于后续重构 ERS 时无缝对接，建议双方遵循以下极简边界：

| 关注点 | RSPi（Agent 框架侧）职责 | 未来新版 ERS（远程算法服务侧）建议 |
|---|---|---|
| **定位** | 编排、状态治理、视觉核验、轻量勘查、交付报告 | 专注高性能遥感算法推理、重型栅格预处理与模型管理 |
| **资产引用** | 维护本地↔远程映射表，通过可插拔 Adapter 搬运 | 返回显式隔离命名空间的远程句柄（避免与本地 `data/`、`outputs/` 混淆） |
| **工具契约** | 通过标准 MCP 发现、检索与权限判定 | 规范标注 MCP `annotations`；输出结构化产物清单（含下载 URL、CRS、`bbox_wgs84`、`dataRole`） |
| **长时任务** | 进度展示、取消透传、状态恢复 | 对高耗时 GPU 工具预留异步提交/查询或幂等键机制 |

---

## 7. 给下一轮架构修订（`docs/architecture.md` v2）的修改清单

修订 `docs/architecture.md` 时，建议按以下清单逐项更新：

1. **§1 设计原则 / §2 决策速览**：补充“先勘查后规划”、“资产账本驱动”、“视觉核验闭环”、“模块完备 + v1 克制”原则；移除对当前 ERS 路径/传输约定的硬编码假设。
2. **§3 总体架构图 & §4 仓库结构**：升级原 M3 为“资产账本与传输层”，显式列出“视觉感知与核验”与“轻量领域护栏”位置，体现纯 TS 本地工具与重型计算层（远程 MCP / 可选本地 GDAL）的清晰分层。
3. **M3 资产与传输**：改用 `TransferAdapter` 抽象 + 显式资产映射表 + 复合哈希（含 `.tfw/.rpc/.msk/.cpg`）+ 去掉 `^(data|outputs)/` 正则碰撞隐患。
4. **M4 本地遥感工具**：增加 CRS 守卫规范；收缩 `geotiff.js` 写出边界；补充可选本地 GDAL 后端扩展位。
5. **新增视觉感知与核验章节**：定义 Look / Zoom / Overlay / 多模态拉伸（含 SAR dB）与 VLM 图像上下文淘汰策略。
6. **M5 规划 & §7 时序图**：调整为“阶段 0 只读体检 → 阶段 1 确认计划 → 阶段 2 执行与视觉核验”的顺序。
7. **M6 子智能体**：给出进程内 `createAgentSession()` vs 子进程模式的权衡决策；补齐 SQLite WAL、独立 step manifest 归并、上传去重锁及父会话大文件预授权机制。
8. **M2 / M9 / M13 / §10**：补充中英文 `tool_search` 策略与 `codemode`/异步长任务演进位；修复 `bashAllowlist` 注入漏洞；补充 `rspi serve` 上传与会话回收；在 §10 增加 Pi SDK `main()` 签名与 `validateToolArguments` 执行顺序两项必验项。
