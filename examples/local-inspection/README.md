# 主动局部精查 · 可选 MCP 示例

在一张大图中定位指定区域内检测框最大的足球场，给出原图像素框，再用同一候选的分割轮廓核验。可以先用固定流程检查工具，也可以给已配置模型的工作台发送自然语言任务。两种运行要分开标记。

使用新版 STAR 服务时，可按 [工作台绑定任务验收](WORKBENCH.md) 配置多框检测、计数与分割。该模式由服务配置中的 `guided_task` 显式启用。下面的常规示例保持原有调用方式。

## 谁负责什么

| 位置 | 职责 |
| --- | --- |
| RSPi / Pi | 沿用原生工作台、工具发现、执行清单、任务账本与 `report_write` |
| `prepare.py`、`serve.py` | 为新工作区准备配置。将场景说明写入 `.pi/APPEND_SYSTEM.md`，由 Pi 通过 stdio 启动独立 CPU 服务，将数据访问限制在明确配置的根目录 |
| `SCENARIO.md` | 项目级追加场景指引（复制到 `<workspace>/.pi/APPEND_SYSTEM.md`），说明区域坐标、候选标识、预算、补查和提交规则 |
| `inspect-image.mjs` | 独立可选扩展（`--inspect-image`）。注册 `asset_inspect_local_image`，校验 PNG 头和像素尺寸；规划模式只返回元数据，默认模式可登记源影像 |
| `publish-evidence.mjs`、`preview.mjs` | 独立可选扩展（`--publish-evidence`）。注册 `asset_publish_inspection_evidence` 与 `/inspection-evidence`，核对已结束的 MCP 会话，绑定当前任务，登记证据和只供显示的掩膜；路网结果另核验 SHA-256 |
| `mcp-client.mjs`、`catalog.mjs`、`exercise.mjs` | 使用 Pi 原生 MCP 客户端发现工具、跑固定样例，保存真实调用、失败和消耗 |

算法和六个会话管理接口（`rs_algorithm_catalog`、`rs_inspection_start`、`rs_inspection_status`、`rs_inspection_result`、`rs_inspection_validate_answer`、`rs_inspection_finish`）走外部 MCP；影像登记和证据归档是两个相互独立、互不冲突的可选 RSPi 扩展，可按需分别或同时启用。工作台清单与报告沿用上游工具。外部服务需单独部署，仓库不提供权重、图像、密钥或完整算法后端。

## 外部 MCP 服务最小契约

示例默认通过 stdio 启动独立 Python 服务 `active_inspect.mcp_runtime.server --config <algorithm-service.json>`（如本地部署的外部局部精查服务）。接入任意兼容实现时需满足：

- 提供上述六个会话管理 MCP 工具及所需算法工具，支持 `response_mode: "compact"`、候选 ID 追踪与提交前校验（`require_answer_validation: true`）。
- 将每个会话的原始回执写入 `<workspace>/outputs/local-inspection/sessions/<session_id>/`，至少包含 `session.json`（含 `closed: true`）、`run_summary.json`、`trajectory.jsonl` 以及 `evidence_refs` 引用的 `<action_id>.result.json`（路网任务另含 `<action_id>.road_graph.json`）。

## 一次可复跑的固定检查

从仓库根目录执行。按根 README 完成 `pnpm install` 与 `pnpm build`（Node 24）。准备受信任的 `active_inspect.mcp_runtime.server`、其 Python 环境、模型权重和配置。示例使用 FAIR1M 的 `2877.png`（原分辨率影像），配置文件内 provider 的 Python 和权重需指向本机有效可执行文件与路径。

```bash
export REPO="$PWD"
export EX="$REPO/examples/local-inspection"
export WS="$REPO/eval/runs/inspection-example"
export SERVICE=/path/to/active-local-inspect
export CONFIG=/path/to/algorithm-service.json
export IMAGES=/path/to/FAIR1M/Images_png
python3 "$EX/prepare.py" --workspace "$WS" --service-root "$SERVICE" \
  --python "$SERVICE/mcp/environments/core/.venv/bin/python" \
  --service-config "$CONFIG" --data-root "$IMAGES" \
  --inspect-image --publish-evidence \
  --tools grounding_dino_detector,spatial_object_select,sam2_segmenter
python3 -c 'import json,sys,pathlib; t=json.load(open(sys.argv[1])); t["image_uri"]=str(pathlib.Path(sys.argv[2]).resolve()/"2877.png"); print(json.dumps(t,ensure_ascii=False))' \
  "$EX/field.example.json" "$IMAGES" > "$WS/field.json"
node "$EX/catalog.mjs" "$WS"
node "$EX/exercise.mjs" "$WS" "$WS/field.json" field
```

工作区必须是新目录。以上示例使用未绑定任务的服务配置，复跑时只重复最后一条命令。若来源配置包含 `task_contract`，创建工作区时会保留目标点、范围、轮廓要求和预算。该模式只允许执行绑定任务，已结束的工作区不能用于第二个任务。裁剪来自服务基础工具。目录见 `$WS/catalog.json`，调用明细见 `$WS/exercises/run-*/result.json`，原始回执见 `$WS/outputs/local-inspection/sessions/<session_id>/`。检查 `passed`、`finish.answer` 和 `finish.cost`。工具检查通过只说明证据与提交格式满足约束，不能证明识别准确率。另支持 `count`、`search`、`ship`、`road`，需要分别准备对应的任务、工具与数据，路网还需输入粗图。

## 工作台演示

若使用在线模型，请先确认外发范围与费用授权。由于该工作区使用独立的 `PI_CODING_AGENT_DIR="$WS/.rspi"` 且不会自动复制全局模型配置，启动后需在浏览器「设置」中添加获准使用的模型提供方与默认模型。已有演示端口占用时改用空闲端口。

```bash
cd "$WS"
PI_CODING_AGENT_DIR="$WS/.rspi" node "$REPO/packages/cli/dist/bin.js" web \
  --host 127.0.0.1 --port 18767 --no-open --max-sessions 1 \
  --data-root "$WS" --data-root "$IMAGES"
```

在浏览器添加刚准备的工作区并确认信任（因工作区包含 `.pi/APPEND_SYSTEM.md`），保持默认模式。将下列影像路径换成本地绝对路径后发送任务。

> 在 /绝对路径/2877.png 的原图像素区域 [5650,5050,6000,5440] 中定位检测框最大的足球场，给出原图框及同一候选的非空 SAM2 轮廓，轮廓不能触及裁剪边缘。最多 22 步、60 CU、300 万处理像素。用独立 MCP 服务执行，先校验再提交，归档证据并写报告。只把结构化结果交给文字模型。

1. 展开清单，说明当前进度。规划模式适合先看方案，切回默认模式后执行。
2. 在工具回执中核对 `session_id`、候选、检测框、轮廓面积和预算。清单进度与算法计费步数独立。
3. 在文件与报告面板展示 `evidence.json`、掩膜和结论。使用归档返回的 `taskId`、`evidenceAssetId` 和可选的 `previewAssetId`。报告完成后原任务停止写入。

## 开发检查

先在仓库根目录执行 `pnpm build`，再运行示例测试（无需影像、模型权重或外部算法服务）：

```bash
pnpm test:examples
# 或分别执行：
python3 -m unittest discover -s examples/local-inspection
node --test --test-isolation=none examples/local-inspection/*.test.mjs
```
