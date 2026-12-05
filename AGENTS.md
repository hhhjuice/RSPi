# 仓库指南

本仓库为 **RSPi**（基于 `@earendil-works/pi-coding-agent@1.6.1` 的遥感 Agent），项目概览见 [README.md](./README.md)，架构设计以 [docs/architecture.md](./docs/architecture.md) 为准，前端界面设计规范见 [DESIGN.md](./DESIGN.md)，阶段 3 联调与影像验证归档见 [docs/archive/stage3/verification.md](./docs/archive/stage3/verification.md)。

## 项目结构 & 模块组织

采用 Node 24 LTS + pnpm monorepo：

- `packages/cli`：Pi `main()` 薄封装、`init/web/doctor` 子命令与扩展组装
- `packages/server` / `packages/web` / `packages/protocol`：Hono 后端、React + OpenLayers 前端与共享类型
- `packages/core`：TypeBox 配置、`node:sqlite`（WAL）账本、`TransferAdapter` 与权限策略
- `packages/extensions/*`：内联扩展（`permission/assets/plan/subagent/memory/report/context/prompt`）
- `packages/geo`：纯 TS 勘查、CRS 守卫矢量与 `geo_view` 渲染
- `resources/`：`rspi init` 模板；`DESIGN.md`：前端界面设计规范；`docs/`：架构设计与归档文档；测试置于各包 `src/**/*.test.ts(x)`

## 构建、测试和开发命令

在根目录执行：

- `pnpm install`：安装依赖（Pi 版本必须精确锁定，禁写 `^`/`~`）
- `pnpm build`：使用 `tsup`/`vite` 构建全部包
- `pnpm typecheck`：运行全仓库 TypeScript 类型检查
- `pnpm test` / `pnpm --filter <pkg> test`：运行 Vitest 全量或单包测试（`<pkg>` 须为 `@rspi/*` 工作区包名或路径；各包单测已内置依赖前置或源码别名，无需先手动 `pnpm build`；但 `@rspi/server` 默认夹具调用 `packages/cli/dist/bin.js`，干净仓库首次单跑 `@rspi/server` 前需先执行一次 `pnpm build`；仅 `pnpm --filter @rspi/geo bench:raster /absolute/path/to/...` 仍需先 `pnpm build` 并传绝对路径）
- `pnpm rspi web` / `pnpm rspi doctor`：启动本地 Web 服务 / 运行环境自检

## 编码风格 & 命名规范

- TypeScript（ESM、`strict`），2 空格缩进；统一遵循根目录格式化与 lint 配置。
- 文件用 `kebab-case`（如 `task-store.ts`），类型用 `PascalCase`；工具与状态条目遵循 `geo_*`、`asset_*`、`plan_*`、`rspi-*` 前缀，配置经 TypeBox 校验。

## 测试指南

- 框架：Vitest，测试文件命名为 `*.test.ts` / `*.test.tsx`，通过 `pnpm test` 执行。
- 关键模块需覆盖：扩展加载顺序与跨提供商工具 JSON Schema / 静态工具目录对齐审计、子智能体角色清单注入与压缩模型路由、矢量 CRS 守卫、`bashAllowlist` 元字符拦截、SQLite WAL 单飞上传与伴随文件（含无扩展名 ENVI `.hdr`）路径改写，以及 Web 后端的会话池/断线恢复/审批挂起/归档只读/自动命名、显式项目信任与项目级连接器/模型提供方/智能体与子智能体/技能（含 Pi 原生启停与本地导入）/工具目录/天地图底图设置读写、Range 文件服务与 `inputs/` 删除的 `realpath` 校验、栅格视图渲染与 CRS 查询，以及前端草稿会话、级联菜单安全三角区、分组工具选择器与 `design-lint.test.ts` 视觉规范校验。

## 架构与安全约束

- 不 fork Pi、不做 TUI 专属开发；扩展严格按 `permission→assets→geo→plan→subagent→memory→report→context→prompt` 加载。
- 核心代码禁止硬编码特定 MCP（如 ERS）路径正则；`geotiff.js` 仅限轻量窗口计算；`display_only` 资产禁入定量工具；文件接口强制 `realpath` 校验。
- 后端的功能接口实现的技术细节不要以文字的形式在前端说明，前端只保留面向产品用户的简洁的功能使用，并严格遵循 [DESIGN.md](./DESIGN.md)（Geist 字体、Reicon 图标、4px 栅格与 `design-lint.test.ts`）。

## 提交 & 提交请求指南

约定使用 Conventional Commits（如 `feat(geo): add CRS guard`）。PR 需包含改动说明、关联问题或架构章节、测试结果，涉及 `packages/web` 时附界面截图。
