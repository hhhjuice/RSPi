# 建筑毁伤复核与救援分析

这个可选示例通过项目配置把外部 DORA HTTP MCP 服务接到 RSPi Web 工作台。工作台使用原有模型、对话、工具搜索、任务和报告机制。一个工作区可以连续提出不同问题。扩展不替换全局系统提示词，不修改其他工作区，原有工具仍可搜索。触发下文的停止条件时，该轮将转为无工具作答。

逐栋复核依赖带有 `review.evidence` 的 DORA 服务。仅使用救援分析时不需要登记场景。

## 需要准备什么

- 使用仓库根目录 [README](../../README.md) 指定的 Node 24 和 pnpm，从仓库根目录执行 `pnpm install`、`pnpm build`。扩展依赖构建出的 `packages/core/dist`。准备工作区仅需 Python 3.10+ 标准库。
- 取得可访问的 DORA 服务根地址和使用授权。优先使用 HTTPS 或本机受信任的隧道。地址不含凭据和 `/review/mcp` 后缀。用户端无需安装 DORA、模型权重或 GPU 环境。
- 逐栋复核使用服务端预先登记的场景编号。仅使用工具预选和普通救援计算时，可以直接提供远程影像与必要元数据。服务器和本机的同名路径不互通。

| 能力 | 服务要求 |
| --- | --- |
| 工具预选 | 连接相应 DORA 工具域。缺项可通过原生 `tool_search` 补搜 |
| 影像预检 | `review.probe_global_shift`、`review.probe_cloud_occlusion` |
| 逐栋复核 | `review.evidence` 提供 prepare、execute、fetch 和登记场景。仅能发现基础工具的服务可能缺少此接口 |
| 复核后继续计算 | 回执含 spatial 和同一服务可读取的路径、正确比例尺、相同像素网格 |
| 自行上传影像 | 仅在管理员启用 `POST /files/upload` 和 `POST /register` 时可用 |

## 在工作台启用

以下 PowerShell 示例从 RSPi 仓库根目录执行。将 `$base` 换成服务根地址，`$ws` 使用尚不存在的目录。已在工作台配置的模型可沿用。

```powershell
$repo = (Get-Location).Path
$example = Join-Path $repo 'examples/building-damage-review'
$ws = Join-Path $HOME 'rspi-projects/building-demo'
$base = 'https://dora.example.org'
python "$example/prepare.py" --workspace "$ws" --base-url "$base" --token-env DORA_MCP_TOKEN
```

- `--token-env` 只接受已设置的环境变量名。启动工作台的进程须能读取该变量。无认证的本机服务省略此参数。避免把真实令牌写入配置、消息或代码。
- [prepare.py](prepare.py) 只生成新目录，不启动服务、不联网、不会覆盖已有项目。新目录的 `.pi/settings.json` 引用 [review.mjs](review.mjs) 的绝对路径，`.pi/mcp.json` 来源于 [配置示例](mcp.example.json)，`.pi/APPEND_SYSTEM.md` 来自 [场景指引](SCENARIO.md)。移动源码后需更新扩展路径。服务器使用其他路由时只改项目内连接器 URL，保留 `dora-*` 名称。
- `.pi/building-review.json` 保存服务端路径映射选项。逐栋计划只传 target_focus、max_context_jobs、queue_weights、reason 四个字段。
- 服务直接返回可用绝对路径时无需映射。若旧服务返回 `/work/jobs/uploads/` 别名，创建时通过 `--upload-root` 给出本次服务对应的真实上传目录。缺少映射时仍可归档复核，但不提供后续空间输入。

在已有 RSPi 工作台添加这个目录，或使用仓库原生入口启动工作台。

```powershell
node "$repo/packages/cli/dist/bin.js" web --host 127.0.0.1 --port 18768 --no-open --data-root "$ws"
```

打开工作台，选择上述目录作为项目，核对项目配置和扩展来源后确认信任。推理和证据调用可能逐次请求审批，核对服务与参数后再授权。在连接器中核对 DORA 服务，选择已授权模型并使用默认模式。准备脚本不会改变信任状态或模型设置。切换到未配置本示例的工作区即可停用该场景。

## 从自然语言开始

将示例编号换成已登记的场景。各条消息没有预设题号或任务类型。

> 帮我复核场景 demo01 的建筑损毁，优先核查可能漏判的毁坏建筑，列出送审顺序并生成报告。

> 继续使用刚才的复核结果，排除待人工核查的建筑。估算其余毁坏建筑周围 100 米内清理道路碎石需要多少车次。堆积深度按 1 米，每车 15 立方米。

也可在一条消息里提出两个要求。只做普通救援时，提供服务可见的影像路径、灾后影像类型、分辨率和问题所需的其他输入。模型可直接调用已启用工具，或通过 [review_select](advisor.mjs) 添加候选。关键词仅在调用该工具后参与筛选，不用于判断用户应进入哪个场景。

## 可选的本地影像登记

没有已登记的场景且服务开启了上传和登记时才需要这一步。DORA 网关需配置 Bearer 鉴权并设置 `DORA_ENABLE_REVIEW_REGISTER=1`。以下命令会将文件发送到指定服务器，使用者应确认授权。上传由用户显式启动，工作台不会自动外发本机文件。

```powershell
python "$example/register-scene.py" --base-url "$base" --token-env DORA_MCP_TOKEN `
  --scene-id demo01 --pre "$ws/inputs/pre.png" --post "$ws/inputs/post.png" `
  --pixel-size-m 0.8 --footprints "$ws/inputs/buildings.geojson"
```

- 输入使用同一网格、配准好的 1024 × 1024、8 位 RGB 或 RGBA PNG。示例 0.8 米仅作演示，请用真实分辨率。无可靠比例尺时省略该项，不做米制估算。
- 可选轮廓为原图像素坐标 GeoJSON FeatureCollection，顶层 width 和 height 均为 1024，Polygon 或 MultiPolygon，唯一编号放在 properties.building_id。未提供时服务需支持自动提取。
- [登记脚本](register-scene.py) 仅上传影像、轮廓和输入清单，不传模型密钥、实验记录或标签。回执中的 scene_id 用于复核，pre_image_path 和 post_image_path 为服务器路径。登记失败时已传文件可能仍保留在服务器。不要复用已有编号。

## 结果与接口约定

1. `review_prepare` 通过 `review.evidence(op="prepare", params={scene_id, percent})` 取得质量、预算和输入摘要。本次句柄仅在当前会话有效，服务端票据留在扩展内部。
2. `review_execute` 校验策略参数并执行 combined 复核。MCP 服务需按 `op="execute"` 接收 token、mode、plan，返回 token、pages、bytes、sha256。随后按 `op="fetch"` 传入 token 和从 0 开始的 index，将各页 data 分别按 Base64 解码再拼接，校验压缩包后用 zlib 解压。具体字段与限额见 [evidence.mjs](evidence.mjs)。
3. [publish.mjs](publish.mjs) 在当前原生任务下写入 `outputs/<task-id>/building-review/<独立编号>/`，包含逐栋明细 buildings.md、复核证据 evidence.json 和带判级的 footprints.geojson。登记证据资产后返回 taskId、evidenceAssetId、按送审顺序排列的 queue 和 reportArgs。原生 `report_write` 成功后才有任务报告和清单。组合分析应先完成下游计算再汇总报告。
4. 若服务返回 spatial，后续使用同一场景的 pre_image_path、post_image_path、reviewed_vector_path 和 destroyed_vector_path。毁坏轮廓是剔除待核查项后的并集。入队、遮挡、无效边界和判级争议都计入待核查。轮廓缺失、比例尺未知或远程路径已过期时须明确限制。模型判级仍需独立真值或人工核验。

## 工具选择与停止条件

组合任务先用 `review_prepare` 取得句柄，接着将句柄与计划传给 `review_execute`。同一请求中仍有待执行的插件复核时，直接调用底层 `review.evidence` 会被拦截并提示使用 `review_execute`。插件内部的取页和归档不受影响。全部执行完成或本次请求结束后解除拦截。启用本扩展的工作区请勿同时安装 `examples/building-damage-skill/building-damage-review` 技能，以免直接调用 `review.evidence` 的指引与扩展拦截冲突。

建筑多步救援由工作区指引要求先预选，候选不足再搜索。其他任务保留原生工具和搜索。创建工作区时会复制指引，已有工作区需将新版 SCENARIO.md 的变动合入项目的 .pi/APPEND_SYSTEM.md，保留原有自定义内容。

[guard.mjs](guard.mjs) 在主会话调用本示例工具、review.evidence 或光学及光学与 SAR 的建筑毁伤分割工具时启用。仅调用常规道路、洪水或滑坡工具不会启动此限制。启用起最多执行 24 次顶层 DORA 调用，不计入预选、搜索及嵌套调用。时间从请求开始计算，180 秒后不再发起新的 DORA 调用，不中断已在运行的服务端任务。达到 24 轮模型响应或累计 30 万 token 时，下一轮只作答。

连续三次重复同一组 1–3 轮工具调用，或同一建筑或 DORA 工具以相同参数三次返回相同内容，均触发收尾。缺少逐栋复核接口时立即收尾。收尾请求按提供方协议禁用工具调用（保留历史工具声明以避免上下文报错，并由 `tool_call` 拦截兜底），要求据实说明缺项。新请求重置计数，不改变已激活的工具。

从仓库根目录执行 `node --test --test-isolation=none examples/building-damage-review/*.test.mjs` 与 `python3 -m unittest discover -s examples/building-damage-review` 可离线检查限制、循环检测、重置、预选、路径、工作区准备与证据校验。

## 后续验收关注点

- 确认未启用该示例的工作区仍沿用原有工具、提示词与连接器。确认规划模式不会执行复核。
- 分别检查自然语言选路、单次组合请求与同会话切换场景，核对实际工具参数中的场景和轮廓来源。
- 对照服务回执与资产记录，核实送审顺序、冻结建筑、预算、证据和报告。核对缺少服务、无比例尺或空检出时的提示。
- 功能验收与准确率评测分开。不得用归档成功或模型正常结束代替任务效果验证。
