# 建筑毁伤与救援场景的三个项目技能

按需安装下表中的目录。每个目录只有一个 SKILL.md，可独立使用，也可在同一项目中启用。它们使用 RSPi 原生技能发现和已有 DORA MCP 连接器，无需工作区插件或系统提示词修改。

| 技能目录 | 适用请求 | 按需连接的服务 |
|---|---|---|
| [building-damage-review](building-damage-review/SKILL.md) | 建筑影像偏移、云遮挡预检，逐栋复核、送审与证据交付 | review |
| [building-rescue](building-rescue/SKILL.md) | 完好设施、受损商业设施、最短可达路线、建筑清运和道路清障车次 | poi、perception、analysis、calculate |
| [building-spatial-analysis](building-spatial-analysis/SKILL.md) | 建筑与道路的距离、连线和缓冲统计，洪水覆盖、熔岩威胁 | perception、analysis |

## 安装与检查

1. 在受信任项目中按目录逐个导入技能，或把选定的子目录直接复制到项目的 `.pi/skills/`。例如 `.pi/skills/building-rescue/SKILL.md`。不要再套一层示例目录。升级旧示例时，在项目设置中停用原来的 `building-damage`，避免重复匹配。若项目已启用 `examples/building-damage-review` 工作区扩展，请勿同时启用 `building-damage-review` 技能，以免与扩展的 `review_prepare`/`review_execute` 拦截规则冲突。
2. 在项目连接器中配置相应 DORA 服务。若使用服务端随附的配置样例，仅合并所需的 mcpServers 条目到 `.pi/mcp.json`，保留其他连接器。按部署替换地址，凭据由连接器管理。确认能读取所装技能及发现所需工具，按项目规则审批。
3. 新建会话，检查技能列表。用自然语言提问并查看是否读取相应 SKILL.md。排查安装问题时可用 `/skill:building-rescue` 等显式命令。显式调用只验证加载。停用后新建会话即可退出。

## 用实际输入试用

- “只检查这对建筑影像有没有整体偏移和云遮挡。”提供同场景的服务端 RGB 影像路径。预检无需生成逐栋判级。
- “从指定起点到最近的完好诊所，哪条路可走？”提供设施图层、影像和可用道路掩膜。核对设施名和路径长度来自同一个候选。
- “找出每栋毁坏建筑离完好路面最近的位置。”检查返回的逐栋配对表及连接线，避免把全局最小值当作每栋的结果。
- “先复核这个已登记场景，再估算毁坏建筑附近道路的清障车次。”先验证逐栋证据，再沿用该场景已确认的空间结果。若无法验证，说明缺项，停止依赖该结果的步骤。

单独测量道路长度、滑坡面积、洪水范围或植被指数时无需加载这些技能。建议再用一次同会话切换检查是否误触发。

## 能力边界

技能提供选路和停止指引，执行取决于模型及服务权限。逐栋复核需要支持 prepare、execute、fetch 的 `review.evidence`。技能本身没有解码程序、自动归档或强制防循环机制：单独启用 `building-damage-review` 技能仅覆盖影像预检与协议指引；在标准 RSPi 中完成经过校验的逐栋解码、归档与报告，需要已获准的专用解码工具，或改用 `examples/building-damage-review` 工作区扩展（二者勿同时启用）。不要为此放开通用命令执行权限。
