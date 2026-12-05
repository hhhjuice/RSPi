# 测试补齐与单包配置方案（qa-plan）

- **来源消息**：`#35`（`qa-engineer` 按 `#30` 三项意见修订），及 `#44`（第 IV.2 节 Vitest 4 `--root` 修订补充）
- **评审结论**：`#38`（`@architect` 审批通过），`#45`（`@architect` 审批通过第 IV.2 节修订补充）
- **修改范围**：全仓 `*.test.ts` / `*.test.tsx` 测试文件、经审批的 `packages/{core,geo,extensions/*}/package.json` `scripts.test` 及 `packages/web/vitest.config.ts`（严禁修改生产源码、`README.md`、`AGENTS.md`、`docs/**`）
- **执行门禁**：须等待 `qa-plan.md` 落盘 **且** `@coordinator` 确认 `backend-dev`、`frontend-dev`、`docs-writer` 均已合入主工作区后再实施

---

## 一、P0 修复回归测试（覆盖前后端全部 P0 修复）

### 1. 中文长名 `?rename=true` UTF-8 截断与 `ENAMETOOLONG` 400
- **文件**：`packages/server/src/files/files.test.ts`
- **断言点**：
  - 预置 253B 中文 `.tif` 冲突文件，以相同中文长名发 `POST /api/projects/p/uploads?rename=true`：断言 `201`，新文件名 UTF-8 字节长 `<= 255`、解码无 `\uFFFD` 半字符损坏、原文件未覆盖；
  - 单测 `fileError({ code: "ENAMETOOLONG" })`：断言映射为 `HTTPException` `status=400`（非 `500`）。

### 2. 已归档会话禁止重命名
- **文件**：`packages/server/src/routes/catalog.test.ts`、`packages/server/src/app.test.ts`
- **断言点**：
  - `catalog.test.ts`：会话归档后直接调用 `catalog.renameSession(...)` 断言抛 `409`（`archivedSession`）且 JSONL 不新增 `session_info`；
  - `app.test.ts`：已归档会话发 `PATCH /api/sessions/:sid`（单改 `name` 与同时传 `name`+`archived:false`）断言均 `409` 且原名不变；单独 `{ archived: false }` 解除归档仍正常放行。

### 3. `ui.editor` `dialog-lifecycle` 多请求取消不漏计数
- **文件**：`packages/server/src/sessions/pool.test.ts`
- **断言点**：
  - 扩展同时/依次发起带 `AbortSignal` 与 `timeout` 的 `ui.editor` 及 `ui.confirm` 并中止部分或全部（含预中止 `signal.aborted` 场景）：断言各自配对输出 `rspi-dialog-opening` / `rspi-dialog-finished`（独立 UUID key 不相互覆盖），`session_state.pendingUiCount` 正确回落至 `0` 且空闲达到 `idleTtlMs` 后正常 `reclaimed`。

### 4. `policy.ts` MCP 权限与白名单边界
- **文件**：`packages/extensions/permission/src/index.test.ts`
- **断言点**：
  - `permissionFor`（对齐 `#30` 裁决）：`{ destructiveHint: true }` 与 `{ readOnlyHint: true, destructiveHint: true }` 均返回 `"ask"`；`{ readOnlyHint: true }`（无 `destructiveHint`）返回 `"allow"`；无注解（`undefined`/`{}`）与 `{ readOnlyHint: false }`（无 `destructiveHint`）维持既定契约默认返回 `"allow"`；并补测显式 `permissions.rules`（`mcp__*` -> `"ask"`/`"deny"`）覆盖生效；补充 `RSPI_SUBAGENT=1` 下 `powershell` 拒绝、白名单 `bash` 放行、缺失/越界 `RSPI_STEP_DIR` 拒 `write`/`edit`、工作区外 `edit` 返回 `"ask"`；
  - `planningAllowsTool`：`mcpResourceTools` 需 `readOnlyHint && !destructiveHint`、`bash` 白名单与 `codemode` 放行；
  - `bashAllowed`：补充 `\r`、`*`、`?`、`[]`、`{}`、`!`、`#`、`~user`、末尾孤立 `\`、`-I/etc/passwd`、`--file=` 空值、空/纯空白命令均返回 `false`。

### 5. Composer `s1->s2` 清草稿 / 上传切会话拦截 / 未知斜杠拦截
- **文件**：`packages/web/src/chat/chat.test.tsx`
- **断言点**：
  - 同项目已有会话 `s1` 输入草稿文本并切换至 `s2`：断言草稿清空（同步回归草稿态 `null -> draftSessionId` 首次落盘仍保留文本与上传文件）；
  - 上传进行中切会话/切项目：上传成功与失败返回后均 `break` 且断言不写入新会话 `uploadedFiles`、不调用 `workspaceStore.invalidate`、不触发 `pushNotification`；
  - 输入 `/unknown_cmd`（`filteredCommands.length === 0`）按 `Enter`：断言不触发 `onSend`；补充 `Tab` 键对 `/plan` / `/yolo` 触发 `forcePrefill` 预填参数。

### 6. `session-store` 跨项目清 `slashCommands` / 并发与 URL 解码
- **文件**：`packages/web/src/stores/session-store.test.ts`
- **断言点**：
  - `selectProject` 切换项目立即清空 `slashCommands` 与 `draftSessionId`；
  - 草稿态连击并发 `sendPrompt` 复用 `pendingCreateSession` 仅建 1 个会话且 `draftPermissionMode` 原子消费仅下发一次；建会话期间调 `startNewSession`（`activeSessionId === null` 分支）同样递增 `sessionGeneration` 并清理挂起状态、中断后续发送；
  - `window.location.hash` 含损坏编码（`%E0%A4%A`）时 `readStoredSelection` 安全捕获不崩溃；
  - 重连流程中刚连接成功时保留仍有效的 `pendingDialogs`（含 `activeModalId` 与草稿），待对账 `reconcilePendingDialogs` / `pendingUiCount=0` / `reclaimed` 时再精准清理陈旧项。

### 7. `model-picker` + `menu-sub` `Escape` 与 `scrollTop`
- **文件**：`packages/web/src/chat/chat.test.tsx`、`packages/web/src/components/ui/menu-sub.test.tsx`
- **断言点**：
  - `chat.test.tsx`：展开模型选择器子菜单后派发原生 `Escape`：断言仅关闭子菜单、焦点回退父菜单项且外层 dialog 保持打开；再次 `Escape` 才关整弹窗；
  - `menu-sub.test.tsx`：验证容器 `scrollTop > 0`（及滚动 `onScroll`）时 `submenuTop` 扣除 `scrollTop` 偏移、`side: "left"` 安全三角区、`ArrowDown`/`ArrowUp` 导航与退化三角边界。

### 8. `tool-picker` 自定义模式回车
- **文件**：新建 `packages/web/src/components/tool-picker.test.tsx`
- **断言点**：
  - 输入命中候选前缀的自定义模式（`showCustomAction=true` 且 `flat` 非空，如 `read_custom*`）直接按 `Enter`：断言选中自定义输入值（不被 `flat[0]` 覆盖），支持键盘上下切换自定义项（索引 `0`）与候选列表（`1..n`）；补充 `ToolMultiPicker` 搜索、自定义回车添加、Badge 移除与 `disabled` 态测试。

### 9. `inline`/`modal` 草稿同步与多弹窗
- **文件**：`packages/web/src/dialogs/dialogs.test.tsx`
- **断言点**：
  - `input` / `editor` 在内联卡输入后点击放大，断言 Modal 同步显示当前 `draftValues[request.id]`，在 Modal 修改后关闭仍回显至内联卡；
  - 多条 `pendingDialogs`（`confirm` + 普通 `select` + `editor`）并发存在：断言各自状态/草稿隔离、Modal 支持多弹窗切换与普通 `select` 选中取消互不干扰。

### 10. 设置列表稳定 `key`
- **文件**：`packages/web/src/panels/panels.test.tsx`
- **断言点**：
  - `SettingsPanel` 工具规则（`rules`）与 `ModelSettings` 自定义模型（`form.models`）与请求头（`form.headers`）新增多行后删除首行/中间行，断言剩余行输入值、焦点与绑定状态不发生错位（编辑 `model.id`/header key 不因重排或重建失去焦点），且提交 `setPermissions` / `saveProvider` 载荷纯净不含临时 `key` 字段。

---

## 二、P1 高危后端/核心测试盲区

### 1. `inputs/sub` 中间目录外部符号链接删普通文件 `403`
- **文件**：`packages/server/src/files/files.test.ts`
- **断言点**：`inputs/sub` 指向项目外目录、`outside/sub/real.tif` 为普通文件，`DELETE .../inputs/sub/real.tif` 断言 `403` 且外文件未删；补全 `inputs/` 缺失 `404`、尾斜杠、`?rename=true` 并发与 `maxAttempts=99` 耗尽 `409`、Range 异常（`bytes=-0`/倒置/多段/`HEAD Range`）与 `.html` 强制附件。

### 2. 真实 HTTP `/api/files/` 走 `security.ts:41-48` 原始路径防穿越
- **文件**：`packages/server/src/ws/integration.test.ts`
- **断言点**：通过 `node:http` `http.request`（避免 WHATWG `URL` 提前折叠点段）向真实监听端口发送 `/api/files/p/inputs/../r.tif`、`/api/files/p/%2e%2e/r.tif` 与 `/api/files/p/%ZZ`：断言均返回 `400`。

### 3. WS 跨站 `Origin` `403`、`?token=` 拦截与断连码
- **文件**：`packages/server/src/ws/integration.test.ts`、`packages/server/src/ws/gateway.test.ts`
- **断言点**：
  - `integration.test.ts`：WS 握手带跨站 `Origin` / `Origin: null` / `sec-fetch-site: cross-site` 拒绝 `403`；WS 握手带 `?token=`（无 Bearer/Cookie）拒绝 `401`；错误 Bearer/Cookie 返回 `401`；`GET //evil.example?token=...` 返回同源完整 `location`；会话 `reclaimed` 触发 WS `1001` 关闭码；非 Upgrade `426`；超 `MAX_WS_CLIENT_MESSAGE_BYTES` 断开；
  - `gateway.test.ts`：二进制帧 / 非法 JSON / 额外字段 / `cancelled: false` / 空 `text` 返回 `command_error`，RPC 错误截断 `Stderr:` 与 512 字符，订阅异常关闭码 `1011`，`bufferedAmount > 16MB` 关闭码 `1013`。

### 4. `views/cache.ts` 磁盘缓存损坏 / `maxWorkers=2` 限流 / `shutdown` 释放
- **文件**：`packages/server/src/routes/ledger.test.ts`、新建 `packages/server/src/views/cache.test.ts`
- **断言点**：
  - `ledger.test.ts`：磁盘有效缓存命中、损坏 `.json`/`.png` 自动忽略重算、缓存文件为符号链接返回 `403`、`views/overview` 成功路径、`viewOptions` 越界 `400`、`queryLedger` `-wal`/`-shm`/`-journal` 符号链接 `403`；
  - `views/cache.test.ts`（mock `Worker` 消除时间竞态）：确定性测试并发 3 个不同请求触发 `maxWorkers=2` 返回 `503` 且完成后计数释放（第 4 个成功 `200`）、`shutdown` 中止 Worker 释放计数、渲染期源图变更 `409`、缓存目录变化 `409`、`fileDigest > 256KB` 分块与 128 缓存条目淘汰。

### 5. `subagent` `dispatch` `execute()` 与 `child.ts` 轮次强杀
- **文件**：`packages/extensions/subagent/src/index.test.ts`
- **断言点**：
  - 以临时 mock child CLI 脚本驱动真实 `dispatch.execute()`：验证 `maxTasks` 校验、`stepId` 混传/未批准计划/执行者不匹配/依赖未满足/重复校验、步骤 `server` 预暂存成功与失败、`maxConcurrency` 并发池、局部失败 `batchActive` 状态机、`onEntry` 同 `taskId` `rspi-asset`/`rspi-report` 转发、0 字节角色文件回退与全部完成自动闭环提示；
  - `child.ts`：验证 `turns > maxTurns` 发送 `SIGTERM` 强杀抛 `"超过角色最大轮数"`、`log` 文件 JSONL 落盘与 `bounded`（`child.ts:36`）超 48KB 字节截断及 `"…"` 后缀。

### 6. `geo_vector_io` / `view/overlay` / `geo_band_stats` / `vector.ts`
- **文件**：`packages/geo/src/view/index.test.ts`、`packages/geo/src/extension.test.ts`
- **断言点**：
  - `view/index.test.ts`：`drawVector` 折线出界裁剪、`Polygon`/`MultiPolygon` `style.fill` 扫描线填充、`GeometryCollection`、无 CRS 影像拒地理矢量；`drawMask` 同 CRS 与跨 CRS 掩膜像素叠加及 CRS 框架不兼容报错；`drawGrid` 小图裁剪；补充 `sar_db`、`options.mask`、旋转矩阵拒绝、稀疏零偏移条带及非字节位深拦截；
  - `extension.test.ts`：`geo_vector_io` 属性 `filter` 与 `write: true` 写 GeoJSON 资产入账；`geo_band_stats` 合法（含跨 CRS）多边形 AOI 裁剪统计与非多边形/不兼容 CRS 拒绝；`vector.ts` `geographic` 经纬度越界（`|x|>180 || |y|>90`）报错；`geo_vector_measure` `pixelSize`/`geodesic`、`geo_vector_relate` `contains`/`within`/`buffer`、`geo_coords` 奇异矩阵/延迟自动 `inspect`、`NDWI`/`MNDWI`/`NDBI`/`EVI`/`SAVI`。

### 7. `mcp` 命名空间冲突 & `PUT` 编辑、`skills` `!` 排除 / 导入 / 信任隔离
- **文件**：`packages/server/src/routes/settings.test.ts`、`packages/server/src/routes/skills.test.ts`
- **断言点**：
  - `settings.test.ts`：`POST /api/settings/mcp/servers` `my-srv` vs `my_srv` 返回 `409`；`PUT /api/settings/mcp/servers/:name` 编辑项目级 `stdio` 服务（改 `command`/`args`/保留空白未改 `env`）与 `extension` 保护 `400`；`trusted=false` 隔离及 `listMcp` 异常 `502`/`503`；
  - `skills.test.ts`：全局技能启停写 `agentDir/settings.json`、`!` 宽泛排除后追加 `+` 与 `DefaultPackageManager` 生效验证、`preserveDisabledPeers` 保留同相对路径已禁用 peer、`origin: "package"` 禁改禁删禁切、`trusted=false` 项目技能读写/导入隔离 `403`、单文件 `.md` 与文件夹导入越界/超限/`SKILL.md` 缺失 `400` 及符号链接删除 `403`。

### 8. `resolveAssetFile` `dataRoots`、`artifacts` 同名不同哈希碰撞
- **文件**：`packages/core/src/paths.test.ts`、`packages/core/src/transfer/stage.test.ts`
- **断言点**：
  - `paths.test.ts`：`getAgentDir` `~`/`~/` 展开、`projectDirectory`/`writeProjectFile`（目录/符号链接拒绝与 `.tmp` 清理）、`resolveAssetFile` 放行工作区外 `dataRoots`、失效符号链接拒绝、`openAssetFd` 校验与 `childStepDir`；
  - `stage.test.ts`：`downloadArtifact` 同名不同 SHA-256 哈希碰撞生成 `<hash>-<name>` 不覆盖原文件，二次哈希不符抛 `"现有产物内容与哈希不符"`，`RSPI_SUBAGENT=1` 写 `childStepDir/artifacts`；`stageAssets` 心跳续约与租约抢占围栏、`files.ts` `.shp` 伴随文件集。

### 9. `cli/src/extensions.test.ts` 反向工具目录对齐与 9 扩展共载
- **文件**：`packages/cli/src/extensions.test.ts`
- **断言点**：反向校验 `STATIC_TOOL_CATALOG` 中属于本仓扩展的 `geo`/`workflow` 工具 ID 均在 `h.toolSchemas` 中存在；`visit()` 增查无 `anyOf`/`const` 与顶层 `type: "object"`；9 个扩展全量加载进 `extensionHarness` 验证钩子顺序协同与 `before_agent_start` 各区段互不覆盖。

---

## 三、P1 前端核心盲区

### 1. `map-panel.test.tsx` 注入 `ResizeObserver` 覆盖 `mountMap`
- **文件**：`packages/web/src/map/map-panel.test.tsx`
- **断言点**：注入可控 `ResizeObserver` mock，覆盖 `mountMap` 挂载/卸载清理、`osm`/`tianditu`/`none` 底图图层可见性与 URL 切换、`tileloaderror` 报错回调、`moveend` 触发 `window` 坐标读数及图层上传/增删排序。

### 2. `backdrop/renderer.ts` 与 `ocean-backdrop` WebGL 上下文丢失/恢复
- **文件**：新建 `packages/web/src/backdrop/renderer.test.ts`、扩充 `packages/web/src/backdrop/ocean-backdrop.test.tsx`
- **断言点**：
  - `renderer.test.ts`：`parseCssColor`、`readPaletteFromDocument`、shader/program 失败回退 Canvas2D 路径（`isWebGL === false`）、mock WebGL2 `setField`/`resize`/`render`/`dispose`/`restore` 与 `webglcontextlost`/`webglcontextrestored` 全链路；
  - `ocean-backdrop.test.tsx`：派发 `webglcontextlost`（验证 `preventDefault()` 与进入 `static` 降级态）及 `webglcontextrestored`（验证 `restore()` 重建并恢复 WebGL 渲染，失败回退 Canvas2D，卸载/`motion="off"` 移除监听）。

### 3. `MarkdownView` 独立单测
- **文件**：新建 `packages/web/src/components/markdown.test.tsx`
- **断言点**：`defaultResolveLink` 拦截 `javascript:`/`data:`/`file:`/反斜杠/控制符、HTML 原文转义不执行标签、`CodeBlock` 复制成功（fake timers 1500ms 复位）及剪贴板 reject 兜底、`resolveImage`、表格/`ol[start]`/`ul`/禁用复选框/`blockquote`/`codespan`。

### 4. 增强 `design-lint.test.ts`
- **文件**：`packages/web/src/design-lint.test.ts`
- **断言点**：
  - 为 Tailwind 类规则开启 `css: true`；对非 `styles/` 的 `.css` 禁止原始 `backdrop-filter`；对 `.css` 检测 `font-size: <n>px`（允许 `14|16|18px`，精确豁免 `styles/globals.css` 既有的 `.ol-attribution` `font-size: 12px` 行），确保 `styles/globals.css` 现行样式 **0 违规**；
  - `gradient` 规则补充 Tailwind v4 `bg-linear-to-*`/`bg-radial-*`/`bg-conic-*`（保持 `styles/`、`backdrop/` 豁免）；
  - `saturated-color` 并入 `blue-\d{2,3}`；
  - `icon-library` 增加拦截直引 `reicon-react`（仅豁免 `components/icons.tsx`），不误伤 `plan-panel.tsx`/`composer.tsx` 合法业务图形 `<svg>`；附规则自测确保正则有效且全仓现有源码 0 违规。

---

## 四、P2 剩余模块单测与单包测试配置（按 `#30` 优化版方案 B）

### 1. P2 剩余前端模块单测
- `packages/web/src/stores/notice-history.test.ts`（`seed`/合并并发请求/`404` 全量回退/过期丢弃/失败置 `dirty`）
- `packages/web/src/stores/project-revision.test.ts`（`currentRevision`/`historyRevision`/无戳行保护/逆序拒绝/`reconcileRows`）
- `packages/web/src/protocol/event-router.test.ts`（`extractPermissionMode`/`replayCustomEntries`/`dispatchServerMessage` 全消息类型）
- `packages/web/src/stores/layout-store.test.ts`（宽度 `clamp`/`fitWorkspaceWidth`/`localStorage` 容错/抽屉与设置切换）
- `packages/web/src/stores/workspace-store.test.ts`（`invalidate` 祖先目录冒泡与精确 key、`reconnectVersion`、`insertFile`/`showMap`）
- `packages/web/src/hooks/use-tool-catalog.test.tsx`（`enabled=false`、`mcpNamespace` 聚合去重、切换/重载竞态取消旧请求、失败兜底）
- `packages/web/src/protocol/rest.test.ts` 扩充（可选 `AbortSignal` 透传、非 JSON 错误体、`fileUrl` 返回 `"#"` 与 `readFile`/`deleteProjectFile` 对 `..`/`.`/前导 `/` 抛 `ApiError(400)` 且不触发 `fetchImpl`）与 `packages/web/src/vite-config.test.ts`（无参默认与空串 `RSPI_WEB_TARGET`）。

### 2. 单包测试工程配置（按 `#30` 与 `#44`/`#45` 修订定稿）
- 保持根目录 `vitest.config.ts` 不变，为子包显式传入 `--root` 与包源码目录（解决 Vitest 4 在子包 `cwd` 下按子包路径解析根 `vitest.config.ts` 中 `packages/web/vitest.config.ts` 导致的 `Startup Error`）：
  - `packages/{cli,server,core,geo}/package.json`：`scripts.test` 统一为 `"pnpm --filter <pkg>... run build && vitest run --passWithNoTests --root ../.. packages/<dir>/src"`（注：`@rspi/server` 中 `app.test.ts:261` 默认夹具调用 `packages/cli/dist/bin.js`，因 `@rspi/cli` 依赖 `@rspi/server` 不可反向依赖，干净仓库首次单独运行 `@rspi/server` 前需先执行一次 `pnpm build`）；
  - `packages/protocol/package.json`：`scripts.test` 为 `"vitest run --passWithNoTests --root ../.. packages/protocol/src"`；
  - `packages/extensions/<ext>/package.json`（全部 8 个扩展）：`scripts.test` 为 `"pnpm --filter @rspi/extension-<ext>... run build && vitest run --passWithNoTests --root ../../.. packages/extensions/<ext>/src"`；
  - `packages/web/vitest.config.ts`：新增 `@rspi/protocol` 源码别名（指向 `../protocol/src/index.ts`），`packages/web/package.json` 保持 `"test": "vitest run --passWithNoTests"`。

---

## 五、自测与验收要点
- 全仓构建、类型检查与全量/抽查单包测试通过：`pnpm build && pnpm typecheck && pnpm test`，并实测 `pnpm --filter @rspi/core test`、`pnpm --filter @rspi/geo test`、`pnpm --filter @rspi/web test`、`pnpm --filter @rspi/server test`；
- `design-lint.test.ts` 增强后全仓 0 违规，Pi 版本保持 `1.6.1` 精确锁定。
