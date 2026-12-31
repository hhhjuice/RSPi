# 主动局部精查

本服务对本地光学遥感影像进行分区检索、检测、计数、分割和空间复核。服务通过 Pi 原生 stdio 协议接入 RSPi。配置模板直接提供任务入口，其余 26 个工具按需加载。

[本地推理后端](inspection_backend/) 负责会话管理、预算与证据校验、影像处理和模型推理。按下文安装独立环境并下载权重即可使用，无需另行获取算法仓库或在 RSPi 核心环境中安装推理依赖。

[场景示例](../../examples/local-inspection/README.md) 用于复现旧流程。两套连接器有同名操作，建议在同一工作区只启用本目录的 `rs-local-inspection`。

[算法工具与功能模块](#算法工具与功能模块) · [从零安装](#从零安装) · [接入工作台](#接入工作台) · [工作台使用示例](#工作台使用示例) · [真机验收](#真机验收)

## 算法工具与功能模块

服务提供 **21 个算法工具**和 **6 个会话辅助接口**。下表按六个功能模块介绍工具，编号仅方便查阅。工作台中的智能体根据任务和已有证据选择工具，无需依次执行所有模块。

| 序号 | 功能模块 | 算法工具与 MCP 名称 | 主要功能 |
|---|---|---|---|
| 1 | 01 初始区域提议 | Grounding DINO · `rs_grounding_dino_detector` | 根据文字提示在裁剪图中定位目标，返回候选框、标签和分数。 |
| 2 | 02 区域搜索与筛选 | RemoteCLIP · `rs_remoteclip_roi_ranker` | 按已有候选区域与任务描述的相似度排序。 |
| 3 | 02 区域搜索与筛选 | 区域不确定性排序 · `rs_uncertainty_roi_ranker` | 根据检测分数对已查区域排序，单独标记零检出区域，供智能体选择复查范围。 |
| 4 | 03 局部图像处理 | 全图预览 · `rs_overview` | 生成等比缩略图，供观察全图布局或局部环境。 |
| 5 | 03 局部图像处理 | 原图裁剪 · `rs_roi_crop` | 按原图坐标提取指定区域，保留原始分辨率和坐标变换。 |
| 6 | 03 局部图像处理 | SAHI 影像切片 · `rs_image_slicing` | 按指定尺寸和重叠率切分影像，生成切片及坐标清单。 |
| 7 | 03 局部图像处理 | 切片选取 · `rs_select_tile` | 按编号选取已有切片，供检测或观察。 |
| 8 | 03 局部图像处理 | 候选框编号标注 · `rs_candidate_overlay` | 绘制检测框和编号，保留周围地标，返回编号与候选 ID 的对应关系。 |
| 9 | 04 局部视觉识别 | YOLOv8l 飞机检测 · `rs_airplane_detector` | 定位飞机，返回原图水平框和置信度。 |
| 10 | 04 局部视觉识别 | YOLOv8s-OBB 船舶检测 · `rs_ship_obb_detector` | 检测不同朝向的船舶，返回旋转框及外接矩形。 |
| 11 | 04 局部视觉识别 | YOLOv8s-OBB 指定类别检测 · `rs_rd_dota_obb_detector` | 按 [服务配置](profile.json) 中指定的 DOTA 类别检测旋转框，当前类别为飞机（`plane`）。 |
| 12 | 04 局部视觉识别 | SAM 2 目标分割 · `rs_sam2_segmenter` | 用候选框提示分割，提取目标掩膜并统计像素面积。 |
| 13 | 04 局部视觉识别 | Qwen3-VL 视觉复核 · `rs_vlm_observe` | 结合局部影像、候选编号和地标回答问题，返回文字观察。需另配本机视觉服务。 |
| 14 | 05 证据整合 | 单目标选择 · `rs_spatial_object_select` | 从已检出目标中选择最左、最右、框面积最大或中心距指定点最近的一个。 |
| 15 | 05 证据整合 | 空间分组 · `rs_spatial_group` | 按目标中心点间距分行或分列，支持斜向排列。 |
| 16 | 05 证据整合 | 空间排序 · `rs_spatial_sort` | 沿指定方向排列候选，按需保留前若干个。 |
| 17 | 05 证据整合 | 空间条件筛选 · `rs_spatial_filter` | 按原图坐标筛选中心点落在指定范围内的候选。 |
| 18 | 05 证据整合 | 候选子集选择 · `rs_spatial_subset` | 按组别、顺序区间或候选 ID 选取一组目标。 |
| 19 | 05 证据整合 | 跨窗口去重计数（NMS） · `rs_merge_count` | 将多次检测映射到原图，合并重叠窗口中的重复框，返回去重总数。 |
| 20 | 05 证据整合 | 加权框融合（WBF） · `rs_detection_fusion` | 选择 `wbf` 时按置信度加权融合同类框，也支持 Soft-NMS、NMM 和 DBSCAN。 |
| 21 | 05 证据整合 | 检测一致性核查 · `rs_detection_consensus` | 比较不同检测器的同类候选，融合与指定框高度重合的结果并保留来源。 |
| — | 06 反馈与停止 | 智能体决策 | 根据检测回执、证据是否充分和剩余预算，决定是否换区、补查或提交结果。此项不计入工具数。 |

## 输入、输出与局限

- 输入为授权目录内的原始 RGB GeoTIFF、PNG 或 JPEG。请保留原始像素，禁止使用 `geo_view` 的展示预览做定量分析。多波段数据须先确定可用于模型的 RGB 波段和量化方式。
- `coordinates.frame=pixel`，单位为像素，左上为原点，向右和向下为正方向。水平窗左闭右开。检测局部框随回执提供平移和缩放变换。最终框和 `bbox_global` 均使用原图像素坐标，不能直接当经纬度或物理距离。服务不构造 EPSG。
- 每个会话的原始检测、分割、任务和提交文件保存在 `RSPI_INSPECTION_OUTPUT_DIR/sessions/<session_id>/`，摘要返回 `receipt`。可按动作编号调用 `rs_inspection_result` 分页核对明细。压缩响应上限约 18 KB。
- 陆上停放的小艇、遮挡、低对比度、岸线设施和长船相邻泊位均可能误判。预校验只检查提交和证据格式。请结合原分辨率图像交叉核查。船检使用 CPU。常规定位的放大复查最多增加四次推理，密集计数按实际分块和视角另行计费。可选视觉复核只连接用户配置的本机服务。

## 从零安装

服务支持 Windows x64 和 Linux x86_64，均使用 CPython 3.11 与 CPU 推理。使用新目录或本服务独占的虚拟环境。两种安装方式均需要 uv、PyTorch 官方 CPU 包源、Python 包源与 GitHub 上的固定版本 SAM 2 源码，或已填充相应依赖的 uv 缓存。安装不会下载模型权重。

### Windows x64

先安装 uv。在仓库根目录打开 PowerShell，执行以下命令。无需激活环境或改动 PowerShell 执行策略。

```powershell
Set-Location mcp/rs-local-inspection
uv run --no-project --python 3.11 python -X utf8 install_windows.py
```

[Windows 安装程序](install_windows.py) 默认创建 `.venv`，检查依赖、导入本地算法并运行无权重测试。可用 `--venv` 指定其他磁盘上的新环境目录。以安装结束时输出的解释器绝对路径为准。权重包解压后，按下例指向包含五个模型子目录的 `weights`，同时指定独立的输入和输出目录。请将输入与权重路径改为实际位置。

```powershell
$python = (Resolve-Path .\.venv\Scripts\python.exe).Path
$env:RSPI_MCP_WEIGHTS_DIR = (Resolve-Path .\weights).Path
$env:RSPI_INSPECTION_INPUT_DIR = (Resolve-Path .\inputs).Path
$env:RSPI_INSPECTION_OUTPUT_DIR = Join-Path $PWD 'outputs'
& $python -B -s -c 'import os,runtime; runtime.verify(runtime.weights_root(os.environ))'
```

在工作台中选择 stdio。将 `command` 设置为上面的解释器路径，将 `args` 设置为 `-B`、`-s` 和 `server.py` 的绝对路径，`cwd` 指向本目录。把上述三项路径也填入连接器环境变量。手写 JSON 时推荐用正斜杠，或对反斜杠转义。虚拟环境与影像路径可含空格或中文。首次安装后若缺少可加载的原生库，请先核对 64 位解释器和 Microsoft Visual C++ x64 运行库。

### Linux x86_64

需要 bash、Git、uv 及 OpenCV 所需的系统库（如 libGL 和 libglib）。在仓库根目录执行以下命令。

```bash
cd mcp/rs-local-inspection
bash install.sh
```

[安装脚本](install.sh) 创建 `.venv`，安装 CPU 版 PyTorch、[锁定的依赖](requirements.txt) 和固定源码版本的 SAM 2，执行依赖检查和无权重测试。首次安装需访问 Python 包源、PyTorch 官方 CPU 包源和 GitHub，或使用预先填充好的 uv 缓存。可用 `INSPECTION_PYTHON` 指定 Python 3.11 解释器。运行时检测、排序与分割均在本地 CPU 进程中执行，推理期间不会自动下载模型。

按 [权重说明](weights/README.md) 解压纯权重包，保留模型子目录结构。可放到本目录的 `weights/` 或使用外部目录。以下命令在服务目录内运行，校验 11 个文件并确认本地后端可以启动。

```bash
export RSPI_MCP_WEIGHTS_DIR="$PWD/weights"
export RSPI_INSPECTION_INPUT_DIR="$PWD/inputs"
export RSPI_INSPECTION_OUTPUT_DIR="$PWD/outputs"
mkdir -p "$RSPI_INSPECTION_INPUT_DIR" "$RSPI_INSPECTION_OUTPUT_DIR"
.venv/bin/python -B -s -c 'import os, runtime; b=runtime.Backend(os.environ); runtime.verify(b.weights); print(b.load().registry.names()); b.close()'
```

| 配置 | 用途 |
|---|---|
| `RSPI_INSPECTION_INPUT_DIR` | 允许读取的原图目录，默认本目录的 `inputs` |
| `RSPI_INSPECTION_OUTPUT_DIR` | 受信任项目专用产物目录，默认本目录的 `outputs`，与输入目录分开 |
| `RSPI_INSPECTION_WEIGHTS_DIR` 或 `RSPI_MCP_WEIGHTS_DIR` | 专属目录优先，其次通用目录，最后使用本目录 `weights` |
| `RSPI_INSPECTION_VISION_URL` | 选配，仅接受 `http://127.0.0.1:<port>/v1` 的 Qwen3-VL-8B-Instruct 服务，未设时视觉工具会提示配置 |

五组权重可运行 26 个接口。第 27 个接口 `rs_vlm_observe` 需要另行启动本机 Qwen3-VL-8B-Instruct 的 OpenAI 兼容服务并配置上述 URL。未配置时该工具返回提示，其余工具照常工作。调度模型由用户在 RSPi 工作台中选择，本服务只提供工具。只使用可信权重，不要让其他用户写入会话目录。

## 接入工作台

将 [mcp.example.json](mcp.example.json) 中的占位路径替换为本机绝对路径。可以通过工作台设置中的连接器页面添加，也可把 `mcpServers` 下的条目合并到用户配置 `~/.rspi/mcp.json` 或受信任项目的 `.pi/mcp.json`。选用后者时先在工作台信任该项目。不要覆盖已有配置。配置模板使用 Linux 路径。Windows 下请按前文改用 `.venv/Scripts/python.exe` 和本机的 `server.py`。请同步修改配置中的输入、输出和权重路径，工作台未必继承上面终端的环境变量。

模板保留 `"exposure": "deferred"`，并用 `"toolExposure": {"rs_inspection_start": "direct"}` 让工作台模型直接看到入口。已有连接器请同步这项设置，再开启新会话。直接展示入口不会自动发起任务，也不改变工具审批权限。

在 RSPi 根目录检查连接。

```bash
pnpm rspi mcp list --json
pnpm rspi doctor
```

检查 `rs-local-inspection` 为 `connected`，共 27 项。用 `tool_search` 检索 `rs_algorithm_catalog` 查看目录和权重存在状态。使用同一项目的独立输出目录保存会话，避免多个项目共享会话标识。调用写入类工具时遵循工作台审批。

## 工作台使用示例

连接成功后，将原图放入 `RSPI_INSPECTION_INPUT_DIR`，在工作台对话框中任选一条提问。示例文件名和坐标均为占位值，请换成自己的文件名和图内坐标。区域按原图像素填写为 `[左, 上, 右, 下]`，不含右、下边界。前四例无需配置视觉复核服务。

日常提问可直接说“帮我数一下 air.png 里一共有多少架飞机”。文件名相对于精查输入目录，工作台资产列表可能没有这张图。未指定预算时，每个精查会话默认最多 40 步、200 CU、3000 万处理像素。

**飞机定位** · 适用于已知目标大致位置的机场影像。

> 请用主动局部精查服务，在 airport.png 的 [200, 100, 1000, 700] 区域内，找出中心点离原图像素点 (620, 380) 最近的飞机。请在精查会话中提交原图检测框，并告诉我中心点坐标。如果没有检出飞机，请说明检查过的范围。

**船舶检测** · 适用于港口或近岸影像。

> 请用主动局部精查服务检查 harbor.tif 的 [0, 0, 1024, 768] 区域，在精查会话中提交船舶旋转框。请列出每艘船的旋转框顶点和检测分数，并标出可能受岸线干扰的候选。

**区域计数** · 适用于同一目标可能出现在多个切片中的停机坪影像。

> 请用主动局部精查服务统计 apron.jpg 的 [100, 100, 1300, 900] 区域内有多少架飞机。重叠区域中的同一架飞机只计一次。若不同检测结果有分歧，请对有分歧的位置做局部补查，再在精查会话中提交去重后的总数，并说明哪些位置仍有疑问。

**按排列检索** · 适用于飞机分排停放的影像。

> 请用主动局部精查服务，在 apron.jpg 的 [100, 100, 1300, 900] 区域内，找出从上往下第二排、从左往右第三架飞机。请在精查会话中提交它的原图检测框，并说明这一排如何划分。如果无法区分两排或这一排不足三架，请说明原因。

**结合地标复核** · 需配置 `RSPI_INSPECTION_VISION_URL`，并选择能看清地标的影像。

> 请用主动局部精查服务，在 harbor.tif 的 [0, 0, 1024, 768] 区域内找出紧靠红色屋顶建筑旁码头的那艘船。请用视觉复核核对候选编号和周围地标，在精查会话中提交对应的原图检测框，并说明选择依据。如果无法辨认建筑或泊位，请说明哪些信息不足。

示例要求在精查服务内提交结果。可在工具回执中核对 `rs_inspection_finish` 是否返回 `status=completed`。聊天回答、工作台报告和精查提交是不同的记录。若证据不足，应说明限制，避免强行选框。

## 工具与调用顺序

以下 6 个辅助接口用于管理会话和提交证据。目录、状态、结果分页为只读操作。其他工具会启动计算、写入回执或更新会话，均声明 `destructiveHint=true`。完整参数见 [工具定义](tools.json)。

| 操作 | MCP 名称 | 输入与结果 |
|---|---|---|
| 目录和会话 | `rs_algorithm_catalog`、`rs_inspection_start`、`rs_inspection_status` | 查询工具和权重状态，用 `image_path` 和原图 `region` 启动任务，指定类别和预算。用 `session_id` 查询进度和剩余预算。 |
| 核对与结束 | `rs_inspection_result`、`rs_inspection_validate_answer`、`rs_inspection_finish` | 按动作编号分页读取回执，预校验答案和证据，使用有效的 `validation_id` 提交。 |

### 船舶定位

查找小船可用 `region_detection` 和 `ship` 启动。用整窗 `roi_crop` 返回的编号调用 `ship_obb_detector`，设置 `refine_hulls=true`、`conf=0.15`、`max_detections=100`。预算允许再开 `zoom_review=true`。核查 `hull_evidence` 中的跨尺度支持、分块边缘和船体对比度。长船拼接结果已合并两个局部框。陆上存放时不要单凭环境缺少水面否定候选。预校验可能返回 `candidate_review` 提醒复核，选择发生变化后应重新校验。

### 飞机计数

用 `task_type=counting` 和 `label=airplane` 创建任务。裁剪后调用 `rs_airplane_detector`，将检测动作编号传给 `rs_merge_count`。若需要三视图计数，分别运行整窗、分块飞机检测和整窗 `rs_rd_dota_obb_detector`，指定三个动作和 `view_median=true`，以 `total_count` 为准。取中位数仍可能漏检，请核对各视图回执。

整窗和分块检测使用同一模型，可能漏掉同一个目标。`view_comparison.disagreements` 给出与中位数视图比较时，中心点未被另一视图的框覆盖的候选记录数，并列出最多 8 条原图框、来源和分数。位置分歧可能来自漏检、误检或框偏移。复核后若改用其他检测结果，请重新合并并引用对应的合并回执，不能把分歧数直接加到总数上。

飞机计数默认在最多 4 块且累计切片面积不超过 200 万像素时，追加原尺度适配、上下翻转、放大和反色复核。只有至少两种复核结果在同一位置相符且与已有框不重复的内部候选才会补入。短边不足 16 像素的补检框还需放大或反色视图支持。可在检测回执中查看 `inference.review_added` 和补入框的 `count_review`。启用时每块从 1 次推理增加到 5 次。预算不足时退回基础检测，显式设置 `count_review=false` 也可关闭。普通定位和其他类别不启用这项复核。

### 密集船舶计数

分块和完整合并计数逻辑已内置，见 [ship_tiles.py](inspection_backend/tools/ship_tiles.py)。普通定位请省略 `dense`。仅在预算允许时用以下流程统计大范围密集船舶。

1. 用 `rs_inspection_start` 指定 `task_type=counting`、`label=ship` 和原图区域。实测大图使用过 3000 CU、5000 万处理像素、10 步的预算，具体开销取决于面积、纹理和视角数。
2. 用 `rs_roi_crop` 获取原生裁剪，在 `rs_ship_obb_detector` 同时显式传入 `dense=true`、`refine_hulls=true`、`zoom_review=true`。本轮验证还使用了 `recover_weak=true`、`conf=0.15`、`max_detections=100`。确认回执中 `inference.mode=ship_tiles`。彩色大图的反光区域居中补检最多额外调用 256 次推理，关闭 `recover_weak` 可跳过这部分。
3. 将船检动作编号传给 `rs_merge_count` 的 `input_action_ids`，以 `total_count` 为合并数量。可选择的候选框最多 100 个，超出部分仅参与合并计数。摘要展示条数、候选数和总数可能不同。
4. 计数预校验时向 `rs_inspection_validate_answer` 传 `answer={"type":"count","count":N}`（N 为实际合并数量），`evidence_refs` 引用合并动作。确认 `valid=true` 后仅传 `session_id` 与 `validation_id` 调用 `rs_inspection_finish`。以 `status=completed` 确认提交成功。低对比度小艇、岸石和栈桥仍需人工复核。

## 真机验收

在与示例配置相同的环境变量下，选择一张授权的、有可辨识船舶的真实原图和左上、右下像素坐标。在本目录运行下列命令。将区域坐标替换为实际值。

```bash
.venv/bin/python -B -s tests/smoke.py scene.tif 0 0 512 512 --full
```

Windows 在配置好上述变量后运行同一测试。

```powershell
& $python -B -s tests/smoke.py scene.tif 0 0 512 512 --full
```

上面的 `--full` 需要五组权重及至少一个真实船舶候选。未设置视觉端点时会验证 26 个本地接口，配置本机视觉服务后验证全部 27 个。省略参数时仅验船检和会话流程。冒烟测试会写入独立会话并提交该测试会话的检测框，用于验证连通性和回执链路。不要把测试会话当成标注或人工验收。
