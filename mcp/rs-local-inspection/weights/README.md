# 主动局部精查权重

这五组权重分别用于飞机检测、船舶检测、开放词汇检测、图文排序和分割。检测与分割在本机离线运行。Qwen3-VL-8B-Instruct 由可选的本机推理服务提供，不在五组算法权重内，调度模型和登录信息也不随包分发。

## 获取与放置

只需下载主动局部精查的权重包，无需下载其他场景的数据。

- 主下载源：[ModelScope 直接下载](https://www.modelscope.ai/datasets/gky03178/RSPi-weights/resolve/master/local-inspection/rs-local-inspection-weights.zip)。也可在 [ModelScope 数据集](https://www.modelscope.ai/datasets/gky03178/RSPi-weights) 中选择 `local-inspection/rs-local-inspection-weights.zip`。
- 备用下载源：[百度网盘](https://pan.baidu.com/s/1cXyEX2LBeTWJLU8UKBQvaA?pwd=nh1v)，提取码 `nh1v`。
- 文件：`rs-local-inspection-weights.zip`，大小 1,562,440,243 字节。
- 整包 SHA-256：`06a2a256e10fd94973f674fc4613bf61ce8199795d79637d57a2bbc448a130e1`。

压缩包仅含下表中的 11 个文件。解压后将 `weights/` 里的各模型子目录复制到仓库的 `mcp/rs-local-inspection/weights/`，保留仓库已有的说明和校验清单。也可将 `RSPI_MCP_WEIGHTS_DIR` 指向解压出的 `weights/` 绝对路径。`RSPI_INSPECTION_WEIGHTS_DIR` 优先于共享变量和默认目录。仅使用可信来源且摘要与本仓库一致的权重。

| 权重相对路径 | 模型版本 | 字节数 | SHA-256 |
|---|---|---:|---|
| `RemoteCLIP/RemoteCLIP-ViT-B-32.pt` | RemoteCLIP ViT-B/32 | 605,208,421 | `60014e395d930a3f2963d1d89c8522bf4ad56775571e4356e866864789af85c4` |
| `grounding-dino-tiny/config.json` | Grounding DINO Tiny | 1,644 | `eec82c5ab66e16df12a9a212e68ac011779927c2536cf9078658e35d85f0c67a` |
| `grounding-dino-tiny/model.safetensors` | Grounding DINO Tiny | 689,359,096 | `1a2412ef99bd74bcd3c2a246fa1e48581f8889a1300c9051974741314fc042f3` |
| `grounding-dino-tiny/preprocessor_config.json` | Grounding DINO Tiny | 457 | `8454179ba95e2ad22947835aad7b45862a601fc0055ab88bf1ee70892d3aea60` |
| `grounding-dino-tiny/special_tokens_map.json` | Grounding DINO Tiny | 125 | `b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3` |
| `grounding-dino-tiny/tokenizer.json` | Grounding DINO Tiny | 711,396 | `d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66` |
| `grounding-dino-tiny/tokenizer_config.json` | Grounding DINO Tiny | 1,237 | `d40ab645b68211910b9170d22433d43186a6ec8ee6fd10ba170524b25bf4fb56` |
| `grounding-dino-tiny/vocab.txt` | Grounding DINO Tiny | 231,508 | `07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3` |
| `sam2.1/sam2.1_hiera_tiny.pt` | SAM 2.1 Hiera Tiny | 156,008,466 | `7402e0d864fa82708a20fbd15bc84245c2f26dff0eb43a4b5b93452deb34be69` |
| `ship-obb/yolov8s-obb-v8.1.0.pt` | YOLOv8s OBB v8.1.0 | 23,245,186 | `2a347261a61148bd0f88908027ef4beef74a47246b07ae82cef001bb4a4f6886` |
| `yolo_airplane/exp32_yolov8l_960_hrplanes.pt` | HRPlanes exp32 YOLOv8l 960 | 87,670,889 | `5782335fc33c0e71dbf4bd7a0d0ef3578a01defcbf22de8cc7f1a00ae8a2fa91` |

总计 11 个文件，1,562,438,425 字节。船舶与 DOTA 飞机旋转框共用一份 OBB 权重。Grounding DINO 需要同一目录下的词表、配置和预处理文件。

## 核验

先核对整包大小和 SHA-256，再逐项校验。压缩包内不附带 [SHA256SUMS.txt](SHA256SUMS.txt)。如使用外部权重目录，请先将仓库中的这份清单复制到解压后的 `weights/` 目录，或在下方命令中使用清单的绝对路径。在权重目录中执行以下 Linux 命令。

```bash
sha256sum -c SHA256SUMS.txt
```

macOS 可使用 `shasum -a 256 -c SHA256SUMS.txt`。校验失败时停止加载并重新核对交接文件。推理前服务会按对应工具再次校验，不会自动下载。
