# DORA 遥感灾情分析与建筑毁伤复核

一个 Python 进程提供 7 个 Streamable HTTP 端点，共 115 个 MCP 工具。RSPi 按任务选用连接器。服务端负责算法、局部复核、文件与模型缓存。可直接使用已有建筑轮廓，不依赖场景插件、完整基准题库或预登记服务。

## 安装与启动

使用 Python 3.11。以下命令在 RSPi 根目录开始，示例为 Linux / Bash。依赖装在服务端，连接已有服务的 RSPi 客户端只需配置连接器。

```bash
cd mcp/dora
python3.11 -m venv .venv
source .venv/bin/activate
python -m pip install torch==2.11.0 torchvision==0.26.0 --index-url https://download.pytorch.org/whl/cu128
python -m pip install -r requirements.txt
mkdir -p out/inputs
python src/scripts/dora_mcp_http.py --input-dir "$PWD/out/inputs"
```

纯 CPU 环境将 PyTorch 源的 `cu128` 改为 `cpu`。默认绑定 `127.0.0.1:28800`。可指定 `--port`、`--gpu 0`、`--temp_dir`。Windows 可在激活的 Python 环境中省略 `--input-dir`，直接将输入置于 `out/inputs/`。权重按需加载，安装方法见 [权重清单](weights/README.md)。模型较大，建议同一 GPU 只运行一个网关进程。逐栋复核与常规建筑和道路推理共用设备锁及单模型缓存，切换模型会重新加载。

### 接入 RSPi

把 [mcp.example.json](mcp.example.json) 的 `mcpServers` 条目合并到用户的 `~/.rspi/mcp.json` 或受信任项目的 `.pi/mcp.json`，保留其他连接器。默认按需加载，可搜索 `review.evidence`。在构建好的 RSPi 根目录检查连接。

```bash
pnpm rspi mcp list --json
pnpm rspi doctor
```

- 同机或 SSH 隧道直接使用示例地址。远程共享时优先使用 SSH 隧道或带 TLS 的受控入口。非回环监听需要设置服务进程的 `DORA_MCP_TOKEN`，同步为每个客户端连接器配置 `headers.Authorization`，格式为 `Bearer ${DORA_MCP_TOKEN}`。凭据仅通过本地环境配置。健康检查 `GET /health` 不需要凭据。
- 使用专门的输入目录和独立的临时目录。输入允许使用服务端输入目录或工作目录内的文件，输入相对路径以输入目录为准，显式输出相对路径以工作目录为准。不要把整个主目录挂载为输入。仅在可信单租户环境运行。结果和上传文件保留在工作目录，使用结束后由维护者清理。
- 跨机器时先用 `POST /files/upload` 上传，表单字段名为 `file`。把响应的 `local_path` 传给工具。上传文件及复核生成的 GeoJSON 可按文件名通过 `GET /files/{file_id}` 取回。其他工具的服务器路径可供同一网关内的下游工具读取。只传原始定量影像，禁止把预览图当作定量输入。

## 能力与依赖

| 端点 | 数量 | 典型输入和结果 |
| --- | ---: | --- |
| `/analysis/mcp` | 41 | 栅格、矢量和路网分析，生成统计、图层和路线 |
| `/calculate/mcp` | 15 | 面积、距离、分窗、物流和资源计算 |
| `/perception/mcp` | 31 | 光学、SAR 或多光谱影像，按各工具要求生成分类掩膜，需对应权重 |
| `/vis/mcp` | 11 | 叠加图、地图和图表，输出展示文件 |
| `/model/mcp` | 2 | 轨迹证据提取，按需调用报告模型 |
| `/poi/mcp` | 8 | POI 查询、坐标换算、属性筛选和暴露统计 |
| `/review/mcp` | 7 | 偏移、云遮挡、局部配准、建筑轮廓、四联图判读、逐栋复核、救援排序 |

读取及计算工具标注 `readOnlyHint`。写文件、推理、批量调度和外部请求标注 `destructiveHint`。[工具索引](TOOLS.md)列出了各工具的必填参数。完整参数和权限以各端点的 `tools/list` 为准。调用后检查 MCP 错误以及结果中的 `error` 和 `status`，含 `stub` 的结果不能用作有效预测。

- `review.extract_footprints` 需要独立的 [SAMPolyBuild 环境](weights/README.md#sampolybuild)。自动模式阈值 0.1，最多 100 个实例，返回的轮廓数可能低于实际建筑总数。PNG 使用像素坐标，带地理参考的 GeoTIFF 使用原图 CRS。
- `review.vlm_inspect_quad` 需要显式传入 `--vlm-config /path/to/vision.local.json`。格式见 [视觉配置样例](vision.example.json)。用环境变量提供密钥。仅在允许向该提供方发送建筑四联图时启用。另设 `REVIEW_USE_VLM=1` 才会在逐栋复核内使用该能力。
- `model.summarize` 需要 `DORA_ALLOW_SUMMARY=1`，可能发送轨迹和影像。兼容 OpenAI 的报告服务可设置 `DORA_SUMMARIZE_MODEL`、`DORA_SUMMARIZE_BASE_URL`、`DORA_SUMMARIZE_API_KEY`。GPT、Azure、Gemini 分支分别使用 `DORA_OPENAI_API_KEY`、`DORA_AZURE_OPENAI_API_KEY`、`DORA_GOOGLE_API_KEY`。只给网关配置获准使用的服务凭据。`report.extract_evidence` 在本地计算。

## 逐栋复核示例

准备两张已配准的 1024×1024、8 位 RGB/RGBA PNG。若已有灾前像素坐标 GeoJSON，直接使用。建筑属性需有唯一 `building_id`，也可使用轮廓工具返回的整数 `id`。原点左上，x 向右，y 向下。若只有图像，可先调用 `review.extract_footprints(image_path=灾前图路径)`，将返回的 `vector_path` 作为轮廓文件。也可配置 SAM 后设置 `REVIEW_USE_SAM=1` 启用内部提取与按需重匹配。

调用 `review.evidence`，依次传入以下三个对象。执行前用第一步返回的票据替换 `<token>`。示例中的分辨率为 0.8 米/像素，未知时省略该项。

```json
{"op":"prepare","params":{"pre_image_path":"pre.png","post_image_path":"post.png","footprints_geojson_path":"buildings.geojson","pixel_size_m":0.8,"percent":100}}
```
```json
{"op":"execute","params":{"token":"<token>","mode":"combined","plan":{"target_focus":"balanced","max_context_jobs":2,"queue_weights":{"uncertainty":1.5,"destroyed":1,"priority":0},"reason":"核查不确定建筑"}}}
```
```json
{"op":"fetch","params":{"token":"<token>","index":0}}
```

`percent` 为 1–100 的整数，`max_context_jobs` 不能超过剩余预算。按 `pages` 从 0 开始逐页取回，分别解码 Base64 后拼接，核验压缩字节长度和 SHA-256，再用 zlib 解压为 JSON。票据仅在当前进程中有效，闲置 30 分钟失效。每个进程最多保留 8 个票据，超出后会提前移除最久未使用的票据。重试执行须保持同一计划。保留已有的 `scene_id + percent` 入口，文件路径方式无需登记。

`spatial.reviewed_vector_path` 是逐栋 GeoJSON。等级 1、2、3 分别表示完好、受损、毁坏。待人工复核的建筑标记为 `pending=true`。可用 `vec.filter_by_attribute` 筛选 `pending=false` 的建筑，再配合同网格道路毁伤掩膜、实际分辨率和建筑等级交给 `review.rescue_priority`。排序供人工研判。

- 救援排序使用像素坐标。GeoJSON 的 `width` 和 `height` 必须与道路掩膜一致，筛选时会保留这两个字段。输入须来自同一配准网格，尺寸相同无法证明影像已对齐。缺少尺寸、坐标越界或分辨率冲突时会返回错误。
- `pixel_size_m` 表示每像素的米数。救援排序可从 GeoJSON 或要素属性读取，文件中没有时须显式传入。无地理参考且分辨率未知时，`ras.vectorize` 和 `vec.max_polygon` 的平方米面积为 `null`，仍可查看像素数或像素面积。后续调用 `vec.max_polygon` 时可补传分辨率。

## 验证

从 `mcp/dora/` 运行，前两项无需下载权重。最后一项需要已启动的网关、建筑权重和对应的服务端输入。它会运行真实推理。

```bash
python -m unittest discover -s tests -v
(cd src && python -m review_evidence.smoke)
(cd src && python -m review_evidence.smoke --url http://127.0.0.1:28800/review/mcp \
  --pre-image-path pre.png --post-image-path post.png \
  --footprints-geojson-path buildings.geojson --pixel-size-m 0.8)
```

[来源和修改说明](NOTICE.md)
