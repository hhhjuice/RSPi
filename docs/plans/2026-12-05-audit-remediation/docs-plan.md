# 文档修复方案（docs-plan）

- **来源消息**：`#34`（`docs-writer` 按 `#30` 反馈修订）
- **评审结论**：`#37`（`@architect` 审批通过）
- **修改范围**：仅限仓库根目录 `README.md` 与 `AGENTS.md`

---

## 一、P1 文档修复项

### 1. `README.md:12` — 精确化 `127.0.0.1` 绑定 token 要求
- **依据**：`packages/server/src/security.ts:13` 检查 `host !== "127.0.0.1" && !token?.trim()`（无 token 时 `--host localhost` / `::1` 同样会被拒绝）。
- **修改**：将“非回环绑定强制 `--token` / `RSPI_WEB_TOKEN`”精确化为“监听非 `127.0.0.1` 地址（含 `localhost` 与 `::1`）强制要求 `--token` / `RSPI_WEB_TOKEN`”，与 `README.md:80` 表述保持一致。

### 2. `README.md:67-78` — 补充 `rspi web --help/-h` 与 `--data-root` 可重复传
- **依据**：`packages/cli/src/web.ts:16,18,31-38`（`--data-root` 为 `multiple: true`，支持 `--help`/`-h`）。
- **修改**：
  - 注明 `--data-root` 可多次重复传入（如 `--data-root /path/to/a --data-root /path/to/b`）以配置多个数据根目录；
  - 补充 `pnpm rspi web --help`（或 `-h`）命令查看参数帮助。

### 3. `README.md:108-115` — 修正 `/memory` 参数语义，补充 `/` 面板内置命令范围与 `Tab` 预填说明
- **依据**：
  - `packages/extensions/memory/src/index.ts:10,19-23,192-204`；
  - `packages/web/src/chat/slash-commands.ts:12-90`；
  - `packages/server/src/sessions/live-session.ts:430-440`；
  - `packages/web/src/chat/composer.tsx:345-354`；
  - `packages/extensions/permission/src/index.ts:34-38`。
- **修改**：
  - `README.md:108`：明确 Pi `get_commands` RPC 不返回 Pi 内置命令，Web `/` 面板合并的是前端预置内置命令 `/compact`、5 个 RSPi 扩展命令（`/plan`、`/todos`、`/memory`、`/export`、`/yolo`）及当前会话动态发现的其他扩展命令、提示词模板与 Skills；同时说明点击/`Enter` 会直接执行即时命令（如 `/plan`、`/yolo`、`/todos`、`/export`），按 **`Tab`** 可将选中项预填至输入框以补充参数；
  - `README.md:113`：`/yolo [on|off|default|yolo|true|false|1|0]`；
  - `README.md:114`：修正为 `- \`/memory [project.md|datasets.md|lessons.md]\`：查看或编辑项目记忆文件（省略时默认打开 \`project.md\`）`（与 `packages/web/src/chat/slash-commands.ts:41` 一致）。

### 4. `README.md:139-140` 与 `AGENTS.md:23` — 单包测试与 `bench:raster` 说明
- **依据**：`#30` 优化版方案 B 裁决、`#45` 单包 `--root` 与 `@rspi/server` 夹具补充说明，以及 `packages/geo/scripts/benchmark.mjs:85,173-175`。
- **修改**：
  - **单包测试（`README.md:152` & `AGENTS.md:23`）**：统一明确“`<pkg>` 须为工作区包名（如 `@rspi/core`、`@rspi/geo`、`@rspi/server`、`@rspi/web`、`@rspi/cli`、`@rspi/protocol`、`@rspi/extension-*`）或路径；各包单测已内置依赖前置或源码别名，无需先手动 `pnpm build` 即可直接执行 `pnpm --filter <pkg> test`；但 `@rspi/server` 默认夹具调用 `packages/cli/dist/bin.js`，干净仓库首次单跑 `@rspi/server` 前需先执行一次 `pnpm build`”；
  - **`bench:raster`（`README.md:140`）**：明确仍需先在根目录执行 `pnpm build` 且传入 GeoTIFF **绝对路径**：`pnpm --filter @rspi/geo bench:raster /absolute/path/to/uint16-multiband.tif`。

### 5. `README.md` — 补充「常用环境变量」小节
- **新增环境变量与配置值引用**：
  - `PI_CODING_AGENT_DIR`：覆写全局配置目录（默认 `~/.rspi`，支持 `~/` 展开，`packages/core/src/paths.ts:7-12`）；
  - `RSPI_WEB_DATA_ROOTS`：运行时数据根目录 JSON 数组字符串（每项须为绝对路径，覆写 `rspi.json` 中 `web.dataRoots`，`packages/core/src/config.ts:134-146`）；
  - `VITE_TIANDITU_TOKEN`：前端 Vite 构建/开发期可选天地图底图回退 Token（`packages/web/src/stores/map-store.ts:10-13`）；
  - `PI_OFFLINE`：设为 `1`（或真值）时禁用启动期联网操作，等价于 CLI `--offline`（Pi `dist/main.js:488-491`）；
  - `$ENV_VAR`：在 `~/.rspi/models.json` 与 `~/.rspi/auth.json` 的 `apiKey` 字段支持 `$ENV_VAR` 引用环境变量（Pi 运行期另支持 `${ENV_VAR}` 与 `!command`，`packages/server/src/routes/model-providers.ts:660-662` 与 Pi `resolve-config-value.js:119-129`）。
- **整合现有变量**：将 `RSPI_WEB_TOKEN`、`RSPI_WEB_TARGET`、`RSPI_TIANDITU_TOKEN`、`RSPI_TEST_UINT16_TIFF` 统一归入常用环境变量表。

---

## 二、P2 文档修复项

### 6. `README.md` — 补充 `rspi` 透传 Pi 子命令与参数说明
- **依据**：`packages/cli/src/bin.ts:8-27`、Pi `dist/cli/args.js:282-340`、`package.json:15`。
- **修改**：
  - 说明仓库未全局 link 时需先 `pnpm build` 后通过 `pnpm rspi <subcommand|flags>` 执行；除 `init`、`doctor`、`web` 外，其余子命令与参数全部透传 Pi `main()` 并自动装配 9 个 RSPi 内联扩展；
  - 列出常用透传子命令：`mcp`（如 `pnpm rspi mcp list --json`）、`auth`、`install` / `remove` / `uninstall` / `update` / `list` / `config`；
  - 列出常用透传选项：`--help`/`-h`、`--version`/`-v`、`--mode <text|json|rpc>`、`--print`/`-p`、`--continue`/`-c`、`--resume`/`-r`、`--session <path|id>`、`--approve`/`-a`、`--no-approve`/`-na`、`--offline`、`--export`、`--list-models`。

### 7. `README.md:45-49` 与 `145-150` — 补全 `~/.rspi/` 与 `<workspace>/.pi/` 运行时目录说明
- **依据**：`packages/cli/src/init.ts:14-43`、`packages/core/src/paths.ts:7-28`、`packages/server/src/routes/{catalog,settings,agents,skills,model-providers}.ts`、`packages/server/src/views/cache.ts:10`、`packages/extensions/{memory,subagent}/src/index.ts`、Pi `dist/core/{trust-manager,agent-session-services}.js`。
- **修改**：
  - **`init` 节（`L45-49`）**：同步补列 `AGENTS.md`、`skills/`、`prompts/`、`memory/{user,lessons}.md` 初始化产物；
  - **`~/.rspi/`（或 `$PI_CODING_AGENT_DIR`）**：补全 `auth.json`、`mcp-auth.json`、`trust.json`、`AGENTS.md`、`skills/`、`prompts/`、`memory/index.db`，以及未设置 `"sessionDir": ".pi/sessions"` 时的回落 `sessions/`；
  - **`<workspace>/.pi/`**：补全受显式项目信任控制的 `settings.json`、`mcp.json`、`agents/`、`skills/`（及项目/祖先目录 `.agents/skills/`）与 `rspi/views-cache/`（栅格视图缓存）；**明确注明：模型提供方配置仅读取全局 `~/.rspi/models.json`，不存在项目级 `.pi/models.json`**。

---

## 三、自测与验收要点
- 核对所有命令、文件名、环境变量、默认值与上述源码位置一致；
- 与 `frontend-dev`（`slash-commands.ts:41`）、`qa-engineer`（优化版方案 B 单包测试配置）保持一致；
- 仅修改 `README.md`、`AGENTS.md` 及 `docs/plans/2026-12-05-audit-remediation/**`，待全部 4 份方案落盘后统一本地提交。
