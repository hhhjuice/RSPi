# 后端修复方案（backend-plan）

- **来源消息**：`#31`（`backend-dev` 按 `#30` 反馈修订重提）
- **评审结论**：`#32`（`@architect` 审批通过）
- **修改范围**：仅限 `packages/core/src/**`、`packages/server/src/**`、`packages/cli/src/**`、`packages/geo/src/**`、`packages/extensions/*/src/**` 生产源码（严禁修改 `README.md`、`AGENTS.md`、`docs/**`、`packages/web/**`、`vitest.config.ts`）

---

## 一、P0 修复明细

### 1. 超长多字节文件名自动重命名与 `ENAMETOOLONG` 映射
- **文件与行号**：
  - `packages/server/src/files/upload.ts:10-15`（`numberedFilename`）
  - `packages/server/src/files/paths.ts:19-31`（`fileError`）
- **修改逻辑**：
  1. 在 `upload.ts` 新增常量 `MAX_FILENAME_BYTES = 255` 与按码点遍历的 `truncateUtf8(value, maxBytes)`（`for (const ch of value)` 累加 `Buffer.byteLength(ch)`，不切断多字节 UTF-8 字符与 UTF-16 代理对）。
  2. `numberedFilename` 先计算 `suffix = `-${index}${ext}``；`Buffer.byteLength(candidate) <= 255` 原样返回；否则当 `Buffer.byteLength(suffix) < 255` 时按 `255 - Buffer.byteLength(suffix)` 字节截断 `stem` 后拼 `suffix`；若极端长扩展名导致 `Buffer.byteLength(suffix) >= 255`，保留 `-${index}` 并按剩余字节截断 `ext`，确保返回值为合法 UTF-8 且 `Buffer.byteLength <= 255`（序号间互异）。
  3. 在 `paths.ts:19-31` `fileError` 增加 `case "ENAMETOOLONG": throw new HTTPException(400, { message: "File path too long" });`，统一将上传、读取、删除路由的 `ENAMETOOLONG` 映射为 `400` 响应。
- **兼容性与验证**：
  - 常规短文件名行为不变；
  - 由 `qa-engineer` 在 `files.test.ts` 验证 253–254B 中文长名 `?rename=true` 返回 `201`（`<= 255B`、无 `\uFFFD`）及 `fileError({ code: "ENAMETOOLONG" })` 返回 `400`。

### 2. 严禁重命名已归档会话（维持归档只读）
- **文件与行号**：
  - `packages/server/src/routes/catalog.ts:28,224-267`
  - `packages/server/src/routes/projects.ts:78-80`
- **修改逻辑**：
  1. 导出 `catalog.ts:28` 的 `archivedSession = () => new HTTPException(409, { message: "对话已归档，请先取消归档" })`。
  2. `Catalog.renameSession`（`catalog.ts:224`）校验名称后立即检查 `if (target.archived || (await this.archivedIds()).has(target.id)) throw archivedSession()`，并在 `writer.writeFile` 前复查 `(await this.archivedIds()).has(target.id)` 防止并发归档竞态。
  3. `projects.ts:78-80` 的 `if (nextName)` 分支前置 `if (session.archived) throw archivedSession()`，跳过 `pool.peek` 与重命名（包括同时传 `{ name, archived: false }` 亦提示先取消归档并返回 `409`）。
- **兼容性与验证**：
  - 状态码 `409` 与 `openSession` 归档只读契约完全一致；未归档重命名与单独 `{ archived: false }` 解档不受影响。

### 3. `ui.editor` 生命周期包装与多弹窗并发/嵌套追踪
- **文件与行号**：
  - `packages/server/src/sessions/dialog-lifecycle.ts:17-32`
  - `packages/server/src/sessions/live-session.ts:104-106,234-237,296-306,334-356,663-666`
- **修改逻辑**：
  1. `dialog-lifecycle.ts`：
     - 将 `track` 守卫改为 `if (options?.signal?.aborted) return dialog();`，使有/无 `signal` 的弹窗均受 `dialogOpening`/`dialogFinished` 生命周期成对包裹；
     - 包装 `ui.editor`（外层签名为 `(title: string, prefill?: string, options?: ExtensionUIDialogOptions) => Promise<string | undefined>`，赋回时按 `ExtensionUIContext["editor"]` 兼容；内部严格按 2 参调用原 `editor(title, prefill)` 对齐 Pi 1.6.1 `types.d.ts:164` 并确保 `tsc --strict` 通过）：若 `options?.signal?.aborted` 直接返回 `Promise.resolve(undefined)`；在 `track` 内调用 `editor(title, prefill)`，当存在 `options?.signal` 或 `options?.timeout !== undefined`（做 `Number.isFinite(options.timeout)` 与 `Math.max(0, options.timeout)` 边界保护）时与中止/超时竞态返回 `undefined` 并在 `cleanup` 中移除监听与 `clearTimeout`，保障 `finally` 必发 `dialogFinished`。
  2. `live-session.ts`：
     - 单值 `openingDialog?: string` 替换为保序集合 `private readonly openingDialogs = new Set<string>()`；
     - `trackDialogStatus`：`dialogOpening` 有值则 `add(value)`；`dialogFinished` 时执行 `openingDialogs.delete(value)` 清理未配对键，再查找/删除 `dialogIds.get(value)` 并调用 `resolveDialog(id)`；
     - `ingest` 收到 `isDialog(event)` 时取出并删除 `openingDialogs` 队首键写入 `dialogIds`；`canReclaim()` 检查 `!this.openingDialogs.size`；`resolveDialog(id)` 同步清理 `dialogIds` 中对应 `id` 的键；`markClosed()` 执行 `this.openingDialogs.clear()`。
- **兼容性与验证**：
  - 现有 `select`/`confirm`/`input` 与 `pool.test.ts` 不受影响；并发/嵌套及信号取消 `editor` 不泄漏 `pendingUiCount` 与 `openingDialogs`，空闲按 TTL 正常 `reclaimed`。

### 4. `packages/core/src/policy.ts:129-140` `mcp__*` 注解优先级修复
- **文件与行号**：`packages/core/src/policy.ts:129-132`
- **修改逻辑**：
  - 将 `mcp__*` 注解分支由先检 `readOnlyHint` 调整为先检 `destructiveHint`：
    ```ts
    if (tool.startsWith("mcp__")) {
      if (annotations?.destructiveHint) return "ask";
      if (annotations?.readOnlyHint) return "allow";
    }
    ```
  - **解决缺陷**：修复 `{ readOnlyHint: true, destructiveHint: true }` 穿透误放行的问题，与 `planningAllowsTool`（`L176`）保持一致的破坏性优先语义。
  - **契约与兼容**：严格遵从 [docs/architecture.md](../../../docs/architecture.md)（`L631-632, L983`）既定决策，维持无注解（`undefined`/`{}`）及非破坏性 `{ readOnlyHint: false }` 默认落入 `L140` `"allow"`（不阻断未配置规则的 `rs-analyst` 子智能体调用），需要收紧时通过 `permissions.rules` 配置（`L125-128` 优先于注解生效）。
- **验证方法**：由 `qa-engineer` 在 `permission/src/index.test.ts` 验证 `{ destructiveHint: true }` 与 `{ readOnlyHint: true, destructiveHint: true }` 返回 `"ask"`，`{ readOnlyHint: true }` 与无注解 / `{ readOnlyHint: false }` 默认返回 `"allow"`，以及 `permissions.rules` 对 `mcp__*` 覆盖生效。

---

## 二、自测与验收要点
- 实施完成并在 `share` 工作区运行：`pnpm build && pnpm typecheck && pnpm --filter @rspi/core test && pnpm --filter @rspi/server test`（及受影响扩展测试）全部通过。
- `@reviewer` 核验要点：逐一核对上述 4 项后端源码修复、`tsc --strict` 对 `ui.editor` 2 参调用约束，以及 `policy.ts` 与 `docs/architecture.md` 的一致性。
