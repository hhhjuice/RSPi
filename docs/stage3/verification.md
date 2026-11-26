# 阶段 3 联调与影像验证

## 本地运行

在根目录的两个终端分别运行 `pnpm dev:server` 和 `pnpm dev:web`。前者构建 CLI 及其依赖并监听后端源码变化，默认端口为 8765。后者启动 Vite，默认端口为 5173，并代理 `/api`、`/ws`。修改代理目标可设置 `RSPI_WEB_TARGET`。

集成验证使用 Node 24 执行以下命令。打开 CLI 输出的本地地址，就能在同一端口访问前端、REST 和 WebSocket。

```sh
pnpm build && pnpm test
pnpm typecheck
pnpm rspi web --no-open
```

Node 24.22.3 最终验收通过构建、类型检查及 41 个 Vitest 文件中的全部 252 项测试，包含指定的真实 Landsat 样本。

`pnpm rspi init` 会安装三个内置角色，并补齐旧版初始化留下的零字节角色模板。项目与全局已有的自定义角色内容会保留。

## 真实影像

在本机 Node 24.22.3 和 Chrome 中，Landsat 8 样本 `LC08_L1TP_025032_20200820_20200820_01_RT_p00566.tif` 为 256 × 256、10 波段 uint16、EPSG:32615。Chrome 的 OpenLayers 图层通过 3 次 HTTP 206 加载，已检查实际画布像元。另一个 Sentinel‑2 场景为 1384 × 1674、2 波段 float32，其原生块约 18.5 MB，触发概览降级，放大后窗口请求成功。[Landsat 直读截图](./landsat-range.jpg) · [聊天视图定位](./map-workbench.jpg)

| Node 独立进程压测 | 读取或渲染耗时 | 进程 RSS |
| --- | --- | --- |
| 真实 Landsat 样本，64 KiB Range 读取三展示波段 | 23 ms，21 次 206 | 基线 153.0 MiB，峰值 167.2 MiB |
| 将同一 Landsat 像元平铺为 4096 × 3072、10 波段、240 MiB 单条带 TIFF | 冷缓存概览 768 × 576 用时 132 ms，512 × 512 窗口用时 113 ms | 基线 153.4 MiB，峰值 219.7 MiB |

大图由实际传感器像元重复组成，用于施加可复现的解码负载。耗时为本机单次测量，RSS 包含 Node、服务及渲染 worker。前一行的请求次数由压测脚本的 Range 分块决定，浏览器自行合并请求。

用自己的带投影 uint16 多波段 GeoTIFF 可以重跑压测，临时生成的大图会自动清理。

```sh
pnpm --filter @rspi/geo bench:raster /absolute/path/to/multiband.tif
```

给 `pnpm test` 设置 `RSPI_TEST_UINT16_TIFF` 可同时运行真实传感器样本用例。地图直读预算最高 200 MiB，并根据设备内存、原生块大小和解码体积降低阈值。

## 会话与面板

在隔离项目中用本地固定模型响应驱动真实 `rspi web`。流程经过勘查、概览、WebSocket 计划确认、派遣子进程、子步骤视图和报告交付，随后通过 REST 读取完成的计划、清单和报告。另以回环 HTTP 和两个独立进程验证上传单飞、句柄复用及下载。真实浏览器还覆盖了资产引用、文件上传、报告中的相对图片和记忆保存。[计划面板](./task-plan.jpg) · [资产账本](./asset-ledger.jpg) · [报告预览](./report-preview.jpg)
