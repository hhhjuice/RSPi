# 模型权重下载说明

> 权重文件不上传至 Git 仓库，请从以下网盘链接自行下载并放置到本目录（或通过 `RSPI_MCP_WEIGHTS_DIR` 指定的目录）。

## 下载清单

| 文件名 | 版本 | 大小 | 网盘地址 | 提取码 | 放置路径 | SHA-256 |
| --- | --- | --- | --- | --- | --- | --- |
| `model_v1.safetensors` | `v1.0` | `约 500 MB` | `https://pan.example.com/s/xxxxxx` | `xxxx`（无则填无） | `weights/model_v1.safetensors` | `<64位十六进制SHA-256>` |

## 下载与校验

1. 从上表网盘下载所需权重文件，放入 `mcp/<tool-name>/weights/`（如为压缩包请先解压至目标路径）。
2. 如提供了 `SHA256SUMS.txt`，运行以下命令核验文件完整性：

```bash
# Linux
sha256sum -c SHA256SUMS.txt

# macOS
shasum -a 256 -c SHA256SUMS.txt
```

## 使用仓库外权重目录（可选）

如果希望将权重统一存放在其他磁盘路径，可在 RSPi 的 MCP 连接器配置中设置环境变量：

```text
RSPI_MCP_WEIGHTS_DIR=/path/to/your/weights/rs-example-tool
```
