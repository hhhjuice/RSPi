# 用工作台复验绑定的主动局部精查任务

## 适用范围

RSPi 工作台的模型通过原生 MCP 客户端逐次发起动作。外部 STAR 服务负责限定可用工具、预算、方向裁剪、补查触发、逐框选择和提交校验。每次工具调用只处理当前动作，结果中的 `next` 表示下一步允许的动作。这是受约束的调度，不能据此判断模型自由选工具的表现。每个工作区只绑定一张影像和一个问题，不能拿它回答其他任务。

无需更改 RSPi 核心、其他场景和全局模型配置。未设置 `guided_task` 时保留原来的工具发现方式和 [常规示例](README.md)。绑定模式不使用 `exercise.mjs` 或独立的评测服务器。

## 环境准备

- 在可访问影像和算法的 Linux 主机上 clone 此分支，按仓库根目录说明使用 Node 24 与 pnpm 安装依赖并执行 `pnpm build`。
- 向场景组获取已部署的 STAR 服务目录。需要包含 `active_inspect/mcp_runtime/guided.py`、核心 Python 环境、对应算法的 CPU 工作环境以及本地权重。飞机区域检测还需 SciPy、Shapely 与 DOTA 旋转框权重。旧服务可以继续用常规模式。
- 以下命令假设从 RSPi 仓库根目录执行，服务和工作台运行在同一主机。只使用自己获准访问的服务、配置和影像。不要提交配置、原图、回执或授权信息。

## 足球场示例

设置 `SERVICE` 和 `IMAGES`。影像目录应包含示例所需的 FAIR1M 2877.png。先创建临时服务配置，保留原配置。

```bash
set -eu
REPO="$PWD"
EX="$REPO/examples/local-inspection"
SERVICE=/path/to/active-local-inspect
IMAGES=/path/to/FAIR1M/Images_png
RUN="$(mktemp -d)"
WS="$RUN/project"
CONFIG="$RUN/bound.json"
python3 - "$SERVICE/mcp/configs/local.json" "$EX/field.example.json" "$IMAGES" "$CONFIG" <<'PY'
import json, pathlib, sys
source, example, images, output = map(pathlib.Path, sys.argv[1:])
cfg = json.loads(source.read_text(encoding="utf-8"))
task = json.loads(example.read_text(encoding="utf-8"))
task["image_uri"] = str((images / "2877.png").resolve(strict=True))
cfg.update(guided_task="largest_field", task_contract=task)
output.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
output.chmod(0o600)
PY
python3 "$EX/prepare.py" --workspace "$WS" --service-root "$SERVICE" \
  --python "$SERVICE/mcp/environments/core/.venv/bin/python" \
  --service-config "$CONFIG" --data-root "$IMAGES" --publish-evidence \
  --tools grounding_dino_detector,spatial_object_select,sam2_segmenter
printf '工作区 %s\n' "$WS"
cd "$WS"
PI_CODING_AGENT_DIR="$WS/.rspi" node "$REPO/packages/cli/dist/bin.js" web \
  --host 127.0.0.1 --port 18768 --no-open --max-sessions 1 --data-root "$WS"
```

远程运行时转发工作台端口。进入工作台，添加上面打印的工作区，核对项目内容和信任设置，在设置中选择已授权模型。确认 local-inspection 已连接后，在默认模式发出任务。

> 在原图区域 [5650,5050,6000,5440] 内找到检测框最大的足球场，给出原图框和同一目标不贴边的分割轮廓。请提交结果并归档证据，生成简短报告。

## 更换任务

将临时配置中的 `guided_task` 和 `task_contract` 一起替换，使用新工作区。任务合同沿用 [field.example.json](field.example.json) 字段。提供真实绝对图像路径、自然语言问题、目标类别、原图像素区域和预算。所有分割任务均需 `mask_must_not_touch_boundary=true`。以下各行只启用所列工具。裁剪与合并由 STAR 基础服务提供。

| guided_task | task_type | constraints.label | --tools |
| --- | --- | --- | --- |
| aircraft_rd | region_detection | airplane 或 plane | rd_dota_obb_detector |
| ship_rd | region_detection | ship | ship_obb_detector |
| grounding_rd | region_detection | 比如 truck | grounding_dino_detector |
| aircraft_count | counting | airplane | airplane_detector |
| ship_mask | single_object_box | ship | ship_obb_detector,sam2_segmenter |
| largest_field | single_object_box | soccer field | grounding_dino_detector,spatial_object_select,sam2_segmenter |

旋转框任务使用场景组提供的 `mcp/configs/workbench.json` 或等价配置，包含所需插件、权重校验值和工具的 Python 环境。飞机检测要使 `tools.rd_dota_obb_detector.target_label` 与合同类别一致，`target_class` 为 `plane`。方向分割的 region 使用完整影像范围，问题明确方位，模型从允许的方位中选择。

## 验收标准

1. 查看会话里的裁剪、检测、条件补查或分割及 `rs_submit_result`。模型的文字回复不能代替工具回执。
2. 核对 `outputs/local-inspection/sessions/<id>/answer_checks.jsonl` 最后一次 valid 为真，`run_summary.json` 的 status 为 completed，答案引用同一会话的真实成功动作。零框也必须有检测回执。计数需同时核对原生覆盖率和合并计数。
3. 开启归档后核对 `outputs/<task-id>/manifest.json`、`report.md` 和 `active-inspection/<id>/evidence.json`。绑定任务需由 STAR 服务在 `run_summary.json` 中写入 `task.meta.task_contract_sha256`，`asset_publish_inspection_evidence` 才会在 `status` 为 `completed` 时返回可直接传给 `report_write` 的 `reportArgs`。只有归档返回真实预览图时才把它作为图像引用。未生成报告或原生状态为 partial 时按未通过记录。
4. 精度使用独立标注计算。运行成功和零检出提交成功都不代表目标识别正确。
