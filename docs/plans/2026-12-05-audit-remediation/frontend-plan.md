# 前端修复方案（frontend-plan）

- **来源消息**：`#29`（`frontend-dev` 提交）
- **评审结论**：`#30`（`@architect` 审批通过，附 3 项已核验实施保护细节）
- **修改范围**：仅限 `packages/web/src/**` 非测试源码文件（遵循 [DESIGN.md](../../../DESIGN.md) 与 `design-lint.test.ts`，前端文案严禁泄露后端实现细节；如既有测试受直接影响再局部同步）

---

## 一、P0 Composer 与 SessionStore

### 1. `packages/web/src/chat/composer.tsx`
- **同项目会话切换清草稿（`L182-199`）**：
  - 保留 `L189-191` `prev.projectId === projectId && prev.sessionId === null && sessionId === draftSessionId` 早退，延续草稿首次建会话的文本与上传文件；
  - 移除 `L193` 的 `if (prev.projectId !== projectId || prev.sessionId === null || sessionId === null)` 包装，改为无条件重置 `setDraft({ text: "" })`（及 `setMenuDismissed(false)`），修复同项目 `s1 -> s2` 切换草稿残留。
- **上传切会话/切项目保护（`L376-400`）**：
  - `handleUploadFiles` 在循环每轮起始检查 `if (revision !== targetRevision.current) break;`；
  - `Promise.all` 返回后若 `revision !== targetRevision.current` 同样 `break`，确保 `useWorkspaceStore.getState().invalidate([path])`、`setUploadedFiles` 与 `pushNotification` 均受 `revision === targetRevision.current` 保护；
  - **[architect #30 补充 1]**：`catch` 分支在 `revision !== targetRevision.current` 时一并 `break`，避免后续排队文件继续上传或误发错误提示。
- **未知斜杠命令回车拦截（`L333-374`）**：
  - 在 `handleKeyDown` 中增加分支：当 `menuOpen && filteredCommands.length === 0` 且按下无 `Shift`、非 `isComposing` 的 `Enter` 时直接 `event.preventDefault(); return;`，阻止穿透触发 `submit(...)`（按 `Esc` 关菜单或按发送按钮仍可按原文发送）。

### 2. `packages/web/src/stores/session-store.ts`（联动 `ui-request-store.ts`）
- **`selectProject` 等状态清理（`L579-590` 等）**：
  - `selectProject` 重置补充 `slashCommands: []` 与 `draftSessionId: null`；
  - 同步在 `removeProject`（无剩余项目分支）、`startNewSession`、`archiveSession`/`deleteSession`（回退草稿分支）补齐 `draftSessionId: null`（及 `slashCommands: []`）。
- **`readStoredSelection` 容错（`L127-133`）**：
  - 将 `decodeURIComponent(match[1])` / `decodeURIComponent(match[2])` 纳入 `try/catch`，畸形 URL hash 时安全降级读取 `localStorage` 或返回 `{}`。
- **建会话期 `startNewSession` 递增 `sessionGeneration`（`L623-629`）**：
  - 在 `if (get().activeSessionId === null)` 分支中同样执行 `sessionGeneration += 1` 并清理 `pendingCreateSession = null`、`pendingResumeSession = null` 与 `draftSessionId: null`，阻断在 `createSession`/`listSessions` 挂起期间切换新草稿后被延迟选中或发出已取消消息，同时保留 `draftFocusRevision` 递增兼容既有测试。
- **草稿并发 `sendPrompt`（`L768-802, L983-1047`）**：
  1. 为 `resumeSession` 增加按 `(projectGeneration, sessionGeneration, sessionId)` 键控的 `pendingResumeSession` 并发去重（防止草稿并发/冷会话并发重复调用 `openSession` 及 `disconnectClient()` 误杀 `connectionWaiters`）；
     - **[architect #30 补充 2]**：在 `selectProject`、`selectSession`、`startNewSession`、`removeProject` 及 `finally` 中清理 `pendingResumeSession`。
  2. `sendPrompt` 记录 `startedFromDraft = !sid`，在 `await waitForConnected()` 后再原子读取并消费 `get().draftPermissionMode`：若仍为非 `"default"`，调用 `activeClient.sendSetPermissionMode(mode)` 并立即同步置回 `draftPermissionMode: "default"`，杜绝并发双击仅下发单会话却发两次 `set_permission_mode`。
- **重连保留待审弹窗与握手对账（`L237-286` & `ui-request-store.ts`）**：
  - 移除 `onStatusChange("connected")` 时无条件调用 `clearPendingDialogs()`（防止刚连上即清空，若瞬断导致弹窗与焦点丢失）。
  - 改为每条 WS 连接在 `connected` 时重置局部变量 `syncedPendingDialogs = false`、`expectedPendingUiCount = null`、`replayedDialogIds = new Set<string>()`：
    - 收到交互类 `ui_request`（`confirm`/`select`/`input`/`editor`）记入 `replayedDialogIds`；
    - 收到 `ui_resolved` 从集合移除；
    - 收到 `session_state` 记录 `expectedPendingUiCount`（`pendingUiCount === 0` 或 `reclaimed` 仍由 `event-router.ts` 清空）；
    - 当 `expectedPendingUiCount !== null && replayedDialogIds.size >= expectedPendingUiCount` 时标记 `syncedPendingDialogs = true` 并调用 `useUiRequestStore.getState().reconcilePendingDialogs(replayedDialogIds)` 仅清除离线期间已在服务端解决的陈旧弹窗（保留仍有效弹窗的 `activeModalId` 与草稿）。
    - **[architect #30 补充 2]**：收到 `pendingUiCount === 0` 或 `reclaimed` 时同步置 `syncedPendingDialogs = true`（且仅在 `!syncedPendingDialogs` 时执行对账）。

---

## 二、P0 高频 UI 交互缺陷

### 3. `packages/web/src/components/ui/menu-sub.tsx` 与 `packages/web/src/chat/model-picker-popover.tsx`
- **`Escape` 冒泡冲突（`menu-sub.tsx:265-286`、`model-picker-popover.tsx:75-79`）**：
  - 在 `CascadeMenu` 的 `handleLeafKey`（`ArrowLeft`/`Escape`）及 `handleRootKey`（处理关闭子菜单或触发 `onClose` 时）同时调用 `event.stopPropagation()` 与 `event.nativeEvent.stopPropagation()`；
  - 同时在 `model-picker-popover.tsx` 的 `document` `keydown` 监听中增加 `if (event.defaultPrevented) return;`，确保子菜单展开时按 `Escape` 仅关闭子菜单并将焦点退回父菜单项，再次按 `Escape` 才关闭整弹窗。
- **滚动定位偏移（`menu-sub.tsx:232-236, 294-300`）**：
  - 计算 `submenuTop` 时扣除父容器滚动距离：`trigger.offsetTop - (rootRef.current?.scrollTop ?? 0) - 8`，并在 `rootRef` 的 `onScroll` 中当 `openId && submenuAlign === "start"` 时同步刷新位置。

### 4. `packages/web/src/components/tool-picker.tsx:70,90-115,169-181`
- 构建与渲染顺序一致的键盘候选列表 `options = showCustomAction ? [trimmedValue, ...flat.map(i => i.id)] : flat.map(i => i.id)`；
- 为“自定义模式”选项分配索引 `0`（与目录选项共享高亮态 `activeIndex === 0` 及 `onMouseEnter={() => setActiveIndex(0)}`），目录选项游标在 `showCustomAction` 时从 `1` 起始；
- `ArrowDown`/`ArrowUp` 在 `options` 全范围内循环，按 `Enter` 取 `options[Math.min(activeIndex, options.length - 1)]`，保证命中候选前缀的自定义模式按 `Enter` 选中自身而不被 `flat[0]` 覆盖。

### 5. `packages/web/src/dialogs/inline-ui-request.tsx`、`ui-request-modal.tsx` 与 `stores/ui-request-store.ts`
- **Inline/Modal 草稿同步与重连保留**：
  - 在 `useUiRequestStore` 增加按 `request.id` 键控的 `draftValues: Record<string, string>` 与 `setDraftValue(id, value)`（在 `resolveRequest`、`reconcilePendingDialogs`、`clearPendingDialogs`、`resetSessionState` 时清理）；
  - `UiRequestFormBody` 读写 `draftValues[request.id] ?? defaultValue`，消除局部 `useState` 导致的 Inline/Modal 草稿割裂，同时避免重连重推同 `id` 对象引用变化冲掉已输入文本。
- **多条 `pendingDialogs` 并发展示**：
  - `UiRequestModal` 为 `<UiRequestFormBody key={active.id} ... />` 绑定稳定 `key`；
  - 当 `pendingDialogs.length > 1` 时在弹窗底部/头部提供简洁的上下项切换控件（仅使用 `@/components/icons` 的 `ChevronRight` 与 `tabular-nums` 序号，不违反 `DESIGN.md` 与 `design-lint.test.ts`）。

### 6. `packages/web/src/panels/settings-panel.tsx:263` 与 `packages/web/src/panels/model-settings.tsx:933,1050`
- `settings-panel.tsx:263`（`PermissionsSettings` `rules.map`）：使用 `WeakMap<object, string>` 映射每条规则对象到唯一递增稳定 `key`（编辑行时将原对象 `key` 迁移至新对象），既消除删除/重排错位，又不向 `PermissionRule` 注入任何属性，保持 `JSON.stringify` 与 `restApi.setPermissions` 载荷完全纯净。
- `model-settings.tsx:933,1050`（`form.models` 与 `form.headers`）：同模式为每条模型行与请求头行分配稳定 `key`（不在表单编辑 `model.id` 时重建输入框失去焦点，也不泄漏至 `saveProvider` 载荷）。

---

## 三、P1/P2 前端配套修复

### 7. `packages/web/src/chat/slash-commands.ts:41`
- 将 `/memory` 的 `argHint` 由 `"[主题]"` 修正为 `"[project.md|datasets.md|lessons.md]"`（与 `docs-plan` 及后端 `memory` 扩展一致）。

### 8. `packages/web/src/backdrop/ocean-backdrop.tsx` 与 `renderer.ts`
- `renderer.ts`：
  - 在 `createWebGLRenderer` 内缓存 `lastField` 与最近尺寸，追踪 `lost = gl.isContextLost()`，监听 `webglcontextlost`（`preventDefault()` 置 `lost = true`）与 `webglcontextrestored`（重建 shader/program/VAO/VBO/uniforms 并重传 `lastField`）；
  - `setField`/`resize`/`render`/`dispose` 均增加上下文丢失保护；
  - `OceanRenderer` 补充可选 `restore?(): boolean`（兼容已有测试 mock）；
  - **[architect #30 补充 3]**：在 `renderer.ts` 的 `dispose()` 中移除 `webglcontextlost`/`webglcontextrestored` 事件监听。
- `ocean-backdrop.tsx`：
  - 监听 `<canvas>` 的 `webglcontextlost`（`preventDefault()` + `setWebglSupported(false)` 自动进入 `static` 模式停掉 rAF）与 `webglcontextrestored`（调用 `renderer.restore?.() ?? true`，成功则 `rebuild()` 并恢复 `setWebglSupported(true)`；若重编译失败则返回 `false`，切换新 `<canvas key>` 降级为 Canvas2D 静态渲染）；
  - **[architect #30 补充 3]**：在 `ocean-backdrop.tsx` 卸载及 `motion="off"` 清理路径中移除 `webglcontextlost`/`webglcontextrestored` 事件监听。

### 9. `packages/web/src/protocol/rest.ts`
- 导出 `RequestOptions = { signal?: AbortSignal }`，`request()` 透传 `...(options?.signal ? { signal: options.signal } : {})`，所有 `createRestApi` 方法支持尾部可选 `options?: RequestOptions`（`uploadFile` 扩展原有 `options` 增加 `signal?: AbortSignal`），保持无参 `useResource` 及既有调用完全向后兼容。
- 抽取共享安全相对路径校验 `encodeSafeRelativePath(path)`（拒绝空串、`/` 开头、`\`、控制字符及 `""`/`.`/`..` 路径段）：`fileUrl` 非法时继续返回 `"#"` 避免渲染层崩溃；`readFile` 与 `deleteProjectFile` 在发请求前校验，非法路径直接 `Promise.reject(new ApiError(400, "无效的文件路径"))`，防止 `readFile` 请求 `"#"` 误取首页 HTML 与 `deleteProjectFile` 路径穿越。

---

## 四、自测与验收要点
- 实施完成并在 `share` 工作区运行：`pnpm --filter @rspi/web build && pnpm typecheck && pnpm --filter @rspi/web test` 全部通过（含 `design-lint.test.ts`）。
- `@reviewer` 核验要点：逐一核对上述 9 项生产源码改动及 `@architect` `#30` 补充的 3 条保护细节，确认无前端文案泄露后端实现细节，且 `git status` 无越界文件改动。
