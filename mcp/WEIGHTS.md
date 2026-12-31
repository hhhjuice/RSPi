# 遥感算法权重下载清单

> 本文件只登记已收到权重的下载入口、已知文件名、大小与 SHA-256。权重本体、压缩包与模型文件**不入库**。各算法 MCP 正式接入后，仍应按 [`README.md`](./README.md) 第 3 节，把对应条目写入 `mcp/<tool-name>/weights/README.md`。

已接入的服务见 [MCP 工具清单](./README.md#7-已收录算法工具清单)。三份权重均托管在 ModelScope 数据集，百度网盘分享作为备用下载源。

## ModelScope 数据集

- **数据集**：`gky03178/RSPi-weights`（ModelScope 国际站）
- **页面**：https://www.modelscope.ai/datasets/gky03178/RSPi-weights
- **可见性**：公开。无需登录即可下载。
- **目录**：
  - `local-inspection/rs-local-inspection-weights.zip`（1562440243 字节，SHA-256 `06a2a256e10fd94973f674fc4613bf61ce8199795d79637d57a2bbc448a130e1`）
  - `change-review/SceneC-53-weights.zip`（7951271413 字节，SHA-256 `d416aa7701facb641ff10cdb7066bfead15725aa60ab33b9d369a9d43a7cc503`）
  - `change-review/SceneC-53-weights.zip.sha256`
  - `building-dora/`：布局与百度分享「DORA-weights」相同，含 `checkpoints/`、`SAMPolyBuild/`、`LICENSE.md`、`README.md`、`SHA256SUMS.txt`；共 14 个权重文件，合计 13126315793 字节

下载示例：

```bash
MODELSCOPE_DOMAIN=www.modelscope.ai modelscope download --dataset gky03178/RSPi-weights --local_dir ./weights
```

较旧的 ModelScope CLI（例如 1.34）不接受 `--endpoint`，请改用环境变量 `MODELSCOPE_DOMAIN` 指向国际站。

## 总览

| 提供方 | 分享内容 | ModelScope 路径 | 百度网盘（备用） | 提取码 |
| --- | --- | --- | --- | --- |
| 主动局部精查 | `rs-local-inspection-weights.zip`（1562440243 字节） | `local-inspection/rs-local-inspection-weights.zip` | https://pan.baidu.com/s/1cXyEX2LBeTWJLU8UKBQvaA?pwd=nh1v | `nh1v` |
| 变化复核小组 | 文件夹「变化复核小组工具权重」 | `change-review/` | https://pan.baidu.com/s/1PloTsAwvsWgw9GSuJd0PhA?pwd=rspb | `rspb` |
| 建筑组 | 文件夹「DORA-weights」 | `building-dora/` | https://pan.baidu.com/s/1FEK-Z-yL2e-aTGBxjspTig?pwd=f67f | `f67f` |

下载后请将权重放到对应工具目录的 `weights/`（或通过 `RSPI_MCP_WEIGHTS_DIR` 指定的仓库外目录）。压缩包需先解压。Git 仓库继续忽略 `.zip`、`.pth`、`.safetensors` 等权重与归档文件。

---

## 1. 主动局部精查

- **文件**：`rs-local-inspection-weights.zip`
- **大小**：1562440243 字节
- **SHA-256**：`06a2a256e10fd94973f674fc4613bf61ce8199795d79637d57a2bbc448a130e1`
- **ModelScope**：`local-inspection/rs-local-inspection-weights.zip`
- **百度网盘（备用）**：https://pan.baidu.com/s/1cXyEX2LBeTWJLU8UKBQvaA?pwd=nh1v
- **提取码**：`nh1v`

独立服务的安装与校验步骤见 [主动局部精查权重说明](./rs-local-inspection/weights/README.md)。[主动局部精查示例](../examples/local-inspection/README.md) 也使用这些外部权重。

---

## 2. 变化复核小组

- **共享文件夹**：变化复核小组工具权重
- **ModelScope**：`change-review/`
- **百度网盘（备用）**：https://pan.baidu.com/s/1PloTsAwvsWgw9GSuJd0PhA?pwd=rspb
- **提取码**：`rspb`

| 文件名 | 大小 | SHA-256 |
| --- | --- | --- |
| `SceneC-53-weights.zip` | 7951271413 字节 | `d416aa7701facb641ff10cdb7066bfead15725aa60ab33b9d369a9d43a7cc503` |
| `SceneC-53-weights.zip.sha256` | 88 字节 | 校验文件本身的 SHA-256 未单独登记 |

可用 `SceneC-53-weights.zip.sha256` 的内容核对 `SceneC-53-weights.zip`。

---

## 3. 建筑组

- **共享文件夹**：DORA-weights
- **ModelScope**：`building-dora/`
- **百度网盘（备用）**：https://pan.baidu.com/s/1FEK-Z-yL2e-aTGBxjspTig?pwd=f67f
- **提取码**：`f67f`

分享内已观察到的顶层内容：

- `checkpoints/`
- `SAMPolyBuild/`
- `LICENSE.md`
- `README.md`
- `SHA256SUMS.txt`

`checkpoints/` 含 13 个 `.safetensors` 文件及许可文件。`SAMPolyBuild/` 含 `auto_whumix.pth`（459166481 字节）与 `LICENSE`。

一份内容对应的说明记载共有 **14** 个权重文件，合计 **13126315793** 字节。下列 SHA-256 按该说明中的 `SHA256SUMS.txt` 原文抄录，便于下载后核对；分享页上的 `SHA256SUMS.txt` 仍应以下载到的文件为准。

建筑组的 DORA 权重**仅供非商业研究使用**。请保留随附的全部 LICENSE 文件（`LICENSE.md`、`checkpoints/` 下的许可文件、`SAMPolyBuild/LICENSE`），并遵守其中的许可与署名要求。

`mcp/dora` 使用的 14 个权重文件位于 ModelScope `building-dora/`。[`mcp/dora/weights/SHA256SUMS.txt`](./dora/weights/SHA256SUMS.txt) 中的 14 个 SHA-256 值与该数据集一致。数据集清单按 `checkpoints/` 与 `SAMPolyBuild/` 记录相对路径，DORA 服务默认按文件名在权重目录中查找。Hugging Face 与 SAMPolyBuild 作者链接仍见 [`mcp/dora/weights/README.md`](./dora/weights/README.md)。

| 相对路径 | SHA-256 |
| --- | --- |
| `checkpoints/seg_aerial.safetensors` | `71be780f1c9b570ce2ae36bc8bd7bdd88fd50143864c80d7b43b2024ec0ad7c8` |
| `checkpoints/seg_building_damage.safetensors` | `6bb5c61162f5856d92bdcafcd63854b6c1b87197de5b8b355ed90ae6a6920b45` |
| `checkpoints/seg_building_damage_opt_sar.safetensors` | `4f43fa7443485a997d3f488761bd0ba2c91b28f645c45f9775a6cbad4351a85c` |
| `checkpoints/seg_building_lowres.safetensors` | `2cf23ba1f908d888bfac8760228afd28500d3b460cfb7cbe882bd6f69d7931cc` |
| `checkpoints/seg_isaid.safetensors` | `19ae1231c12dddee03f503ccb160fdd202922e5213819a3beae8e81bd699cd38` |
| `checkpoints/seg_landcover.safetensors` | `0641a23a80fcca6a267521ad648f9799dec70f2dc03fb168190e9ef3ec027e1d` |
| `checkpoints/seg_landslide_bitemporal.safetensors` | `2ab331d873ff54ff28225fcb05292c6624f4bfb006c070603e69d2199506cd3a` |
| `checkpoints/seg_landslide_ms.safetensors` | `02c01364b04139a830ee405b2932ce2d25e8c92b91987204bc468bfad1de4f51` |
| `checkpoints/seg_lava.safetensors` | `1edc3bb26f0b9f7b08d19ccfc5bb36e92ca6bc7c70674de1e4ecc106e5c55fa7` |
| `checkpoints/seg_reconstruction_building.safetensors` | `9779b16074aacf1606ba5910f83b0c2802ba43a5056ca81eca9fb8750926ee17` |
| `checkpoints/seg_reservoir.safetensors` | `55dcb214c7b8418a56d97449d934aeaafb39560bcfc53933437f81cdec1847d6` |
| `checkpoints/seg_road_damage.safetensors` | `054adfbec37ce8c5edef8e315379cbbd2bfe909e8be593f1c101299cc827d8e1` |
| `checkpoints/seg_water.safetensors` | `c3cbb83fee9a4fe7b11809a612bd15c58b318f4468b6842032c315f0e1e5d7cf` |
| `SAMPolyBuild/auto_whumix.pth` | `fe8c61c1e79cf013401878b1da062a8db8ebc171f6f7d4d38e61794b58e0b9b0` |

解压或下载到本地后，可在权重根目录执行：

```bash
# Linux
sha256sum -c SHA256SUMS.txt

# macOS
shasum -a 256 -c SHA256SUMS.txt
```

---

## 存放约定

1. 不要把上述压缩包或权重文件提交到本仓库。
2. 算法 MCP 接入时，将本清单中的链接、提取码、大小与 SHA-256 同步到 `mcp/<tool-name>/weights/README.md`。
3. 服务默认从 `mcp/<tool-name>/weights/` 读取权重，并应支持 `RSPI_MCP_WEIGHTS_DIR` 覆写到仓库外目录。
