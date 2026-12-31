# RSPi 遥感算法 MCP 统一管理指南

本目录（`mcp/`）专用于存放各类**遥感专用算法工具的 MCP 封装**（如目标检测、变化检测、语义分割、云雪检测、超分辨率、SAR 解译等），通过 Pi 原生 MCP 协议按需接入 RSPi。

本文档面向**算法工具封装提供人员**，说明如何在本仓库中规范地组织代码、管理网盘权重并完成接入验收。

---

## 1. 定位与架构边界

- **核心解耦**：RSPi 核心能力完全本地运行，不依赖任何外部 MCP 服务。`mcp/` 下的每个算法服务均为**可选扩展**，不得修改 `packages/*` 核心代码，也不纳入根 `pnpm-workspace.yaml` 构建流程。
- **与 `examples/` 的分工**：
  - `mcp/`：沉淀可复用、长期维护的遥感算法 MCP 服务封装（每类算法独立子目录）。
  - `examples/`：存放面向特定场景的端到端集成示例或外部仓库桥接脚本（如 [主动局部精查示例](../examples/local-inspection/README.md)）。

---

## 2. 目录结构与命名规范

请直接复制 [`_template/`](./_template/) 创建新目录，每个算法 MCP 独占一个子目录：

```text
mcp/
├── README.md                  # 本管理文档与已收录工具清单
├── WEIGHTS.md                 # 已收到的权重清单（ModelScope 与百度网盘链接及元数据，不含权重本体）
├── .gitignore                 # 拦截权重、大文件、虚拟环境与本地私密配置
├── _template/                 # 标准化封装模板（供复制使用）
│   ├── README.md
│   ├── mcp.example.json
│   └── weights/
│       └── README.md
└── <tool-name>/               # 单个遥感算法 MCP 目录
    ├── README.md              # 必填：能力说明、环境安装、权重指引、接入方式、局限
    ├── mcp.example.json       # 必填：脱敏后的 RSPi MCP 配置模板（合法 JSON）
    ├── weights/               # 有权重时必填：仅提交下载指引与校验文件，严禁提交权重本体
    │   ├── README.md          # 必填：网盘链接、提取码、目标路径、文件大小与 SHA-256
    │   └── SHA256SUMS.txt     # 推荐：供用户一键核验下载完整性
    ├── pyproject.toml / requirements.txt / package.json  # 独立环境依赖锁定文件
    ├── src/ 或 server.py      # MCP 服务实现（stdio 或 Streamable HTTP）
    └── tests/                 # 推荐：不依赖真实权重即可运行的协议与边界测试
```

### 命名约束（与 RSPi 校验逻辑对齐）

- 目录名与 MCP 服务名统一使用小写 `kebab-case`（例如 `rs-ship-detect`、`rs-change-detect`），仅允许字母、数字及 `. _ -`。
- RSPi 在工具命名空间中会将服务名中的 `-` 规范化为 `_`（工具全名为 `mcp__<namespace>__<tool>`），请避免注册仅 `-` / `_` 不同的冲突名称（如 `rs-sar` 与 `rs_sar`）。

---

## 3. 权重与大文件管理规范（强制）

### 3.1 严禁提交入库的文件

以下文件**严禁**提交至 Git 仓库（`mcp/.gitignore` 已做基础防护，提交前仍须执行 `git status` 自查）：

- 模型权重与检查点（`.pt` / `.pth` / `.ckpt` / `.safetensors` / `.onnx` / `.bin` / `.weights` / `.h5` / `.gguf` 等）
- 大体积遥感影像、标注数据集与压缩包（`.tif` / `.tiff` / `.img` / `.jp2` / `.zip` / `.tar.gz` 等）
- 虚拟环境与构建产物（`.venv/`、`node_modules/`、`dist/`、`__pycache__/` 等）
- 含密钥、Token 或本机绝对路径的私有配置文件（仅提交脱敏后的 `mcp.example.json` / `.env.example`）

单文件体积建议控制在 **5 MB 以内**；单元测试所需的微型样例影像请在测试代码中动态生成，避免把二进制样本提交到仓库。

### 3.2 网盘托管与用户自助下载流程

1. **上传网盘**：算法提供方将权重文件上传至可稳定访问的网盘或模型托管平台（如百度网盘、夸克网盘、阿里云盘、Hugging Face、ModelScope 等）。
2. **登记下载清单**：在 `mcp/<tool-name>/weights/README.md` 中完整填写每个权重文件的：
   - 文件名与版本号
   - 文件大小
   - 网盘下载地址与提取码（如有）
   - 本地存放路径（默认放置于 `mcp/<tool-name>/weights/`）
   - **SHA-256 校验值**（推荐同步提供 `weights/SHA256SUMS.txt`）
   已收到、但对应 MCP 目录尚未落地的权重，先集中登记在 [`WEIGHTS.md`](./WEIGHTS.md)。目前三份权重托管在公开的 ModelScope 数据集 `gky03178/RSPi-weights`（国际站，无需登录即可下载），百度网盘分享作为备用源。
3. **支持外部目录覆写**：服务代码默认从 `mcp/<tool-name>/weights/` 读取权重，同时**必须支持通过环境变量指定自定义权重目录**（统一推荐使用 `RSPI_MCP_WEIGHTS_DIR`，若需区分多工具可再支持工具专属变量，优先级：`工具专属变量 > RSPI_MCP_WEIGHTS_DIR > ./weights`），方便用户将权重统一放在仓库外的大容量磁盘目录。
4. **缺失权重清晰提示**：当权重文件不存在或校验失败时，禁止静默从外网下载未授权文件，也不要只抛出底层堆栈；应返回明确错误信息，告知缺失的文件名及对应的 `mcp/<tool-name>/weights/README.md` 下载指引。

用户下载权重后可通过以下命令校验完整性：

```bash
# Linux
cd mcp/<tool-name>/weights && sha256sum -c SHA256SUMS.txt

# macOS
cd mcp/<tool-name>/weights && shasum -a 256 -c SHA256SUMS.txt
```

---

## 4. MCP 封装技术规范

### 4.1 传输协议与环境隔离

- **优先 `stdio`**：适合大多数单机本地算法，由 RSPi 按需拉起与回收，天然隔离进程与内存。
- **可选 `http`（Streamable HTTP）**：适合需要常驻 GPU 显存的模型服务；默认仅监听 `127.0.0.1`，开放非本机地址时须在文档中注明鉴权方式。
- **独立环境**：在 `mcp/<tool-name>/` 内通过独立虚拟环境（如 `.venv` 或独立 Conda 环境）管理算法依赖，不污染全局 Python 与 RSPi 主仓库的 Node 依赖；在 `mcp.example.json` 中使用清晰的占位路径（如 `/abs/path/to/RSPi/mcp/<tool-name>/.venv/bin/python`）。
- **最小环境变量**：服务进程不要读取或转发宿主的大模型 API Key 等无关环境变量；工具自身所需密钥仅通过 `${ENV_VAR}` 方式声明。

### 4.2 工具设计（与 RSPi 内置机制对齐）

- **工具命名与检索**：工具名使用 `snake_case`（建议带领域前缀，如 `rs_ship_detect`）。工具描述应写明适用数据源、输入输出格式与关键遥感术语（可附英文关键词），便于 Pi 原生 `tool_search`（BM25）准确命中。
- **加载方式（`exposure`）**：`mcp.example.json` 默认推荐 `"exposure": "deferred"`，由 Agent 通过 `tool_search` 按需加载，避免大量工具 Schema 挤占上下文；仅对极少数高频核心入口可配置 `toolExposure` 为 `"direct"`。
- **MCP `annotations` 权限标注**（RSPi 审批策略会直接读取）：
  - 只读勘查/查询类工具标注 `readOnlyHint: true`（RSPi 默认自动放行）。
  - 写入文件、覆盖产物或高开销外部操作标注 `destructiveHint: true`（主会话触发审批，子智能体自动拒绝）。
- **兼容 `display_only` 定量守卫**：RSPi 的资产扩展会自动检查所有非查看类 `mcp__*` 工具的字符串输入参数，拦截由 `geo_view` 生成的 `display_only` 预览图进入定量算法，并跳过匹配 `output*`、`out_*`、`dest*` 的参数键。因此：
  - **输出路径参数请命名为 `output_path`、`output_dir`、`out_*` 或 `dest_*`**；
  - 输入影像参数须接收原始定量遥感数据（如 GeoTIFF），不要要求传入拉伸后的可视化 PNG。
- **坐标框架与单位**：结果若包含检测框、掩膜、矢量或面积/长度指标，必须显式返回坐标框架（`geographic` / `projected` 含 EPSG 码 / `pixel`）与度量单位；无地理参考的像素坐标严禁伪造 CRS。
- **结果体积与超时控制**：
  - Pi 会对超过 20 KB 的工具文本响应做中间截断并转存临时文件。请将大体积产物（掩膜栅格、GeoJSON、检测清单等）落盘到输出目录，在工具响应中返回**结构化摘要、统计指标与产物文件路径**，不要将原始图像字节或海量坐标直接拼进文本返回。
  - 在 `mcp.example.json` 中设置合理的 `timeout`（正整数，单位秒）；耗时推理建议周期性发送 MCP progress 通知以刷新超时。
- **安全校验**：对所有传入的文件路径与输出路径做 `realpath` / 边界校验，拒绝路径穿越；不在未经用户明确授权的情况下外发原始遥感影像。

---

## 5. 接入 RSPi 与联调验证

算法提供方在提交前，以及用户下载权重后，均可通过以下任一方式接入 RSPi：

### 方式 A：Web 工作台配置（推荐）

1. 在仓库根目录执行 `pnpm build && pnpm rspi web` 启动工作台。
2. 打开「**设置 → 连接器&技能 → 添加连接器**」。
3. 参照 `mcp/<tool-name>/mcp.example.json` 填入连接器名称、连接类型（`stdio` 或 `http`）、启动命令/参数或服务地址、环境变量（如 `RSPI_MCP_WEIGHTS_DIR`）、超时时间与加载方式（`deferred` / `direct`）。
   - 若写入项目级配置（`<workspace>/.pi/mcp.json`），需先在工作台中**信任当前项目**（且项目级 HTTP 配置不支持绑定 OAuth 认证）。

### 方式 B：直接编辑 `mcp.json` 与 CLI 验证

将 `mcp/<tool-name>/mcp.example.json` 中 `mcpServers` 下的条目合并到全局 `~/.rspi/mcp.json` 或受信任项目的 `<workspace>/.pi/mcp.json`（替换为本机实际路径），然后执行：

```bash
# 检查 MCP 服务连接与暴露的工具列表
pnpm rspi mcp list --json

# 运行 RSPi 环境自检（自动探活已启用的 MCP 服务）
pnpm rspi doctor
```

---

## 6. 提交流程与 PR 验收清单

1. 复制 `mcp/_template/` 为 `mcp/<tool-name>/`，实现 MCP 服务并完善 `README.md`、`mcp.example.json` 与 `weights/README.md`。
2. 在本文档底部「已收录算法工具清单」中登记该工具。
3. 提交 PR 前逐项核对以下清单：
   - [ ] 目录名与服务名符合规范，且未修改 `packages/*` 核心代码
   - [ ] 权重已上传至网盘，`weights/README.md` 包含下载链接、放置路径、文件大小与 SHA-256（推荐附 `SHA256SUMS.txt`）
   - [ ] 支持默认 `weights/` 目录与环境变量（如 `RSPI_MCP_WEIGHTS_DIR`）覆写，缺权重时报错清晰
   - [ ] `git status` 确认未包含任何权重、遥感大文件、虚拟环境、本机绝对路径或明文密钥
   - [ ] `mcp.example.json` 为合法 JSON，`exposure`、`timeout` 与占位符清晰完整
   - [ ] 输出路径参数遵循 `output*` / `out_*` / `dest*` 命名，正确声明 MCP `annotations` 与坐标框架
   - [ ] `pnpm rspi mcp list --json` 连通正常，无权重单测 / 冒烟测试可本地通过

---

## 7. 已收录算法工具清单

| 目录名 | 算法能力 | 传输方式 | 运行环境 | 权重与网盘指引 | 维护方 |
| --- | --- | --- | --- | --- | --- |
| [scene-router](./scene-router/README.md) | Scene C 统一调度，按问题处理建筑等 17 类变化检测与统计 | stdio | Python 3.11 及独立算法环境 | [53 项交付权重](./scene-router/weights/README.md) | 变化复核小组 |
| [rs-local-inspection](./rs-local-inspection/README.md) | 主动局部精查、船舶与飞机检测、分割、计数、空间筛选和证据复核 | stdio | Windows x64 / Linux x86_64、Python 3.11、支持 CPU 本地推理 | [权重与校验](./rs-local-inspection/weights/README.md) | 主动局部精查组 |
| [dora](./dora/README.md) | 遥感灾情分析、建筑毁伤复核与救援排序（7 个服务域，115 个工具） | Streamable HTTP | Python 3.11，PyTorch，轮廓提取需 CUDA | [权重与校验](./dora/weights/README.md) | 建筑组 |

已收到的权重（主动局部精查、变化复核小组、建筑组）见 [`WEIGHTS.md`](./WEIGHTS.md)。主下载入口为公开的 ModelScope 数据集 [`gky03178/RSPi-weights`](https://www.modelscope.ai/datasets/gky03178/RSPi-weights)，无需登录即可下载；百度网盘链接作为备用源。该清单只保存链接与已知元数据；已接入的服务以上表为准。

> 如需查看对接外部独立仓库（含引导式任务绑定与证据归档）的完整示例，请参阅 [examples/local-inspection/README.md](../examples/local-inspection/README.md)。
