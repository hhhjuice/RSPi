# RSPi × GABench 评测套件

零侵入评测 RSPi 开箱遥感与 GIS 空间分析能力（内置 `geo_*`/`asset_*`/`plan_*`/`dispatch`/`report_write` + Pi 底座 `bash` Python GIS 栈 + 视觉核验），完全屏蔽远程 `ers` MCP 与外部数据泄露。

## 1. 初始化环境

```sh
# 确保主项目 CLI 已构建
pnpm --filter @rspi/cli... run build

# 安装独立 Python 3.12 GIS 虚拟环境
uv sync --project eval/gabench
```

## 2. 运行评测

```sh
# 5 题冒烟（Task 2/3/9/27/44）
uv run --project eval/gabench python eval/gabench/run_eval.py \
  --preset smoke5 \
  --model zai-coding-cn/glm-5.3-flash \
  --judge-model zai-coding-cn/glm-5.4

# 仅跑确定性评分与出图预检（零 Judge 费用）
uv run --project eval/gabench python eval/gabench/run_eval.py \
  --preset smoke5 \
  --model zai-coding-cn/glm-5.3-flash \
  --skip-vlm

# 对已跑完的目录补跑或更换 VLM 裁判重评
uv run --project eval/gabench python eval/gabench/run_eval.py \
  --rescore-only eval/runs/<run-id> \
  --judge-model zai-coding-cn/glm-5.4

# 18 题分层评测 / 53 题全量（支持 --concurrency 2、--task-delay 与 --resume）
uv run --project eval/gabench python eval/gabench/run_eval.py \
  --preset stratified18 \
  --model zai-coding-cn/glm-5.3-flash \
  --judge-model zai-coding-cn/glm-5.4 \
  --concurrency 2
```

默认数据集路径可通过 `--dataset-root` 或环境变量 `GABENCH_DATASET_ROOT` 指定（默认为 `../Datasets/GABench`）；并发或限流场景可配合 `--task-delay`（默认 `3.0` 秒）与 `--resume` 断点续跑。

## 3. 输出产物（位于 `eval/runs/<run-id>/`）

- `report.md`：中文总览报告（L1 精度、L2 效率/Token/耗时、L3 RSPi 架构诊断、逐题明细）
- `summary.json` / `scores.csv`：机器可读聚合指标与明细表
- `scores/task-<id>.json`：单题评分结果缓存（供 `--resume` 复用）
- `comparisons/task-<id>.jpg`：GT(左) vs Prediction(右) 并排对比图
- `traces/task-<id>.jsonl` & `.meta.json`：完整 RPC 事件流与提取指标
- `workspaces/task-<id>/`：单题隔离工作区（APFS 克隆输入，绝不含 `dataset/result/`）

## 4. 单元测试

```sh
uv run --project eval/gabench pytest eval/gabench/tests/test_eval.py -v
```
