# `<tool-name>`（请替换为工具中文名称与简短定位）

> 一句话说明该遥感算法工具解决的问题、适用传感器/分辨率范围及核心输入输出。

## 1. 功能与适用范围

- **适用数据**：例如光学 GeoTIFF（RGB / 多光谱）、SAR 影像等
- **核心能力**：简要说明提供的算法能力
- **输出产物**：说明输出文件类型（GeoJSON / GeoTIFF / 统计 JSON）及坐标框架（`geographic` / `projected` / `pixel`）
- **已知局限**：说明分辨率限制、显存/CPU 耗时、无地理参考时的降级行为等

## 2. 环境准备

说明独立的运行环境安装步骤（请使用工具目录内的独立环境，不要污染全局环境）：

```bash
cd mcp/<tool-name>
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

## 3. 模型权重下载（网盘）

本工具权重不随 Git 仓库分发，请按 [`weights/README.md`](./weights/README.md) 中的网盘链接自行下载并校验 SHA-256。

- **默认权重路径**：`mcp/<tool-name>/weights/`
- **自定义权重目录**：可通过环境变量 `RSPI_MCP_WEIGHTS_DIR` 指向仓库外的权重目录

## 4. 接入 RSPi

### 方式 A：通过 Web 工作台

在 RSPi Web「**设置 → 连接器&技能 → 添加连接器**」中参照 [`mcp.example.json`](./mcp.example.json) 填入对应字段（将示例中的占位路径替换为本机绝对路径）。

### 方式 B：通过 `mcp.json`

将 [`mcp.example.json`](./mcp.example.json) 中的 `mcpServers` 条目合并到 `~/.rspi/mcp.json`（或受信任项目的 `<workspace>/.pi/mcp.json`），替换绝对路径后验证：

```bash
pnpm rspi mcp list --json
pnpm rspi doctor
```

> 如提供常驻 HTTP 服务，请在此补充服务启动命令（默认仅监听 `127.0.0.1`）及对应的 `url` 配置示例。

## 5. 暴露的 MCP 工具

| 工具名 | 只读/副作用 | 主要输入参数 | 输出说明 |
| --- | --- | --- | --- |
| `rs_example_run` | `destructiveHint: true`（写产物） | `input_path`, `output_dir` | 返回检测/分析摘要与产物路径 |

## 6. 测试与验证

说明无需下载大权重即可运行的协议检查或单元测试命令：

```bash
# 示例
cd mcp/<tool-name>
.venv/bin/python -m unittest discover -s tests
```
