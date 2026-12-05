# RSPi 审计问题修复方案索引（2026-12-05）

本目录保存经 `@architect` 评审通过的 P0～P2 审计修复与测试补齐方案，作为各角色实施及 `@reviewer` 统一验收的基准文档。

| 方案文件 | 负责角色 | 来源消息 | 审批结论 | 状态 | 核心验收要点 |
| --- | --- | --- | --- | --- | --- |
| [backend-plan.md](./backend-plan.md) | `backend-dev` | `#31`（按 `#30` 修订） | `#32` 通过 | 已落盘 | 中文长名 UTF-8 截断与 `ENAMETOOLONG` 400、已归档会话禁重命名（409）、`ui.editor` 生命周期与多弹窗追踪、`policy.ts` `destructiveHint` 优先于 `readOnlyHint` |
| [frontend-plan.md](./frontend-plan.md) | `frontend-dev` | `#29` | `#30` 通过（含 3 条补充保护） | 已落盘 | Composer 切会话清草稿/上传保护/未知斜杠拦截、`session-store` 状态与重连对账、`Escape` 与 `scrollTop`、`tool-picker` 自定义项、Inline/Modal 草稿同步、`WeakMap` 稳定 key、`/memory` 参数提示、WebGL 上下文恢复、`rest.ts` `AbortSignal` 与 `..` 防护 |
| [qa-plan.md](./qa-plan.md) | `qa-engineer` | `#35` + `#44` | `#38` / `#45` 通过 | 已落盘 | 全仓 P0 回归测试 + P1/P2 高危/盲区单测补齐、单包 `scripts.test`（显式 `--root` + `cli/server/core/geo/extensions/*` 前置构建、`@rspi/server` 首次需先 `pnpm build`）与 `packages/web/vitest.config.ts` `@rspi/protocol` 别名、增强 `design-lint.test.ts`（`globals.css` 0 违规） |
| [docs-plan.md](./docs-plan.md) | `docs-writer` | `#34` + `#45` | `#37` / `#45` 通过 | 已落盘 | `README.md` 与 `AGENTS.md` 同步修正（`/memory`、`127.0.0.1` token、单包测试与 `@rspi/server` 首次前提、`bench:raster` 绝对路径、常用环境变量、`rspi web` 与 `/` 面板说明、Pi 透传命令、运行时目录与无 `.pi/models.json`） |
