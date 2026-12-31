# 权重安装

服务端使用 DORA v1.1 感知模型和 SAMPolyBuild 自动模式。使用哪项能力就下载对应文件。逐栋复核已有轮廓时用 `seg_building_damage.safetensors`，道路优先计划还需要 `seg_road_damage.safetensors`。没有新增的逐栋复核模型。

将权重直接放在 `mcp/dora/weights/`，或在启动前设置 `RSPI_MCP_WEIGHTS_DIR` 为保存这些文件的外部目录。已有 DORA 用户可指向 `data/checkpoints/`，再用 `DORA_SAMPOLY_CHECKPOINT` 单独指定 SAM 文件。环境变量优先于默认路径。服务不自动下载权重，首次加载时核对 [SHA256SUMS.txt](SHA256SUMS.txt)。

## DORA v1.1

打开 [DORA 官方发布页](https://huggingface.co/datasets/Kingdrone-Junjue/DORA)，同意访问条件后从 `checkpoints/` 下载下表的 13 个 safetensors 文件和随附的许可证。也可用已获授权的 Hugging Face CLI 从 `mcp/dora/` 下载到独立目录。

```bash
hf auth login
hf download Kingdrone-Junjue/DORA --repo-type dataset --include 'checkpoints/*' 'LICENSE.md' --local-dir /path/to/dora-data
export RSPI_MCP_WEIGHTS_DIR=/path/to/dora-data/checkpoints
```

请保留权重来源、许可和署名。上游按来源区分 DINOv3、SegFormer、HRNet 与双时相滑坡等权重的使用条款，具体见 [DORA 许可证](https://huggingface.co/datasets/Kingdrone-Junjue/DORA/blob/main/LICENSE.md)。按非商业科研用途使用。无需下载题库、标签或灾区影像。

## SAMPolyBuild

仅 `review.extract_footprints` 和开启 `REVIEW_USE_SAM=1` 的内部提取或重匹配依赖该后端。使用 [作者的自动模式和网盘链接](https://github.com/wchh-2000/SAMPolyBuild/blob/master/README.md#auto-mode) 下载 `auto_whumix.pth`。按作者说明在独立 CUDA 环境安装后端，已用的源码提交为 `0edf90e3deb5170c141f396db0c77fa5c3295860`。参考环境为 Linux、Python 3.10、PyTorch 2.0.0+cu117、MMCV 2.0.0。运行网关前设置以下变量。

```bash
export DORA_SAMPOLY_REPO=/path/to/SAMPolyBuild
export DORA_SAMPOLY_PYTHON=/path/to/sampoly/bin/python
export DORA_SAMPOLY_CHECKPOINT=/path/to/auto_whumix.pth
```

## 文件清单

以下为文件原始大小。两种来源的权重使用各自发布版本，若上游更新模型，请核对校验值和接口后再切换。所有文件位于同一目录时，在 `mcp/dora/` 运行以下命令。

```bash
sums="$PWD/weights/SHA256SUMS.txt"
(cd "${RSPI_MCP_WEIGHTS_DIR:-weights}" && sha256sum -c "$sums")
```

| 文件名 | 字节 | SHA-256 |
| --- | ---: | --- |
| `auto_whumix.pth` | 459166481 | `fe8c61c1e79cf013401878b1da062a8db8ebc171f6f7d4d38e61794b58e0b9b0` |
| `seg_aerial.safetensors` | 1309590576 | `71be780f1c9b570ce2ae36bc8bd7bdd88fd50143864c80d7b43b2024ec0ad7c8` |
| `seg_building_damage.safetensors` | 1396450456 | `6bb5c61162f5856d92bdcafcd63854b6c1b87197de5b8b355ed90ae6a6920b45` |
| `seg_building_damage_opt_sar.safetensors` | 1396450472 | `4f43fa7443485a997d3f488761bd0ba2c91b28f645c45f9775a6cbad4351a85c` |
| `seg_building_lowres.safetensors` | 263918880 | `2cf23ba1f908d888bfac8760228afd28500d3b460cfb7cbe882bd6f69d7931cc` |
| `seg_isaid.safetensors` | 1309594688 | `19ae1231c12dddee03f503ccb160fdd202922e5213819a3beae8e81bd699cd38` |
| `seg_landcover.safetensors` | 1309586464 | `0641a23a80fcca6a267521ad648f9799dec70f2dc03fb168190e9ef3ec027e1d` |
| `seg_landslide_bitemporal.safetensors` | 152728920 | `2ab331d873ff54ff28225fcb05292c6624f4bfb006c070603e69d2199506cd3a` |
| `seg_landslide_ms.safetensors` | 14950656 | `02c01364b04139a830ee405b2932ce2d25e8c92b91987204bc468bfad1de4f51` |
| `seg_lava.safetensors` | 1396448392 | `1edc3bb26f0b9f7b08d19ccfc5bb36e92ca6bc7c70674de1e4ecc106e5c55fa7` |
| `seg_reconstruction_building.safetensors` | 1396448416 | `9779b16074aacf1606ba5910f83b0c2802ba43a5056ca81eca9fb8750926ee17` |
| `seg_reservoir.safetensors` | 14950656 | `55dcb214c7b8418a56d97449d934aeaafb39560bcfc53933437f81cdec1847d6` |
| `seg_road_damage.safetensors` | 1396450448 | `054adfbec37ce8c5edef8e315379cbbd2bfe909e8be593f1c101299cc827d8e1` |
| `seg_water.safetensors` | 1309580288 | `c3cbb83fee9a4fe7b11809a612bd15c58b318f4468b6842032c315f0e1e5d7cf` |
