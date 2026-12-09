export type ToolCatalogGroup = "pattern" | "builtin" | "geo" | "workflow" | "mcp";
export interface ToolCatalogEntry { id: string; label: string; group: ToolCatalogGroup; server?: string; }

const GROUPS: ReadonlyArray<readonly [ToolCatalogGroup, ReadonlyArray<readonly [string, string]>]> = [
  ["pattern", [["geo_*", "全部遥感工具"], ["asset_*", "全部资产工具"], ["plan_*", "全部规划工具"], ["memory_*", "全部记忆工具"], ["mcp__*", "全部连接器工具"]]],
  ["builtin", [["read", "读取文件"], ["write", "写入文件"], ["edit", "编辑文件"], ["bash", "执行终端命令"], ["powershell", "执行 PowerShell"], ["grep", "全文检索"], ["find", "查找文件"], ["ls", "列出目录"], ["tool_search", "检索可用工具"], ["codemode", "代码执行模式"], ["list_mcp_resources", "列出连接器资源"], ["list_mcp_resource_templates", "列出连接器资源模板"], ["read_mcp_resource", "读取连接器资源"]]],
  ["geo", [["geo_inspect", "勘查栅格"], ["geo_view", "查看影像"], ["geo_band_stats", "波段统计"], ["geo_index", "计算光谱指数"], ["geo_coords", "坐标采样与查询"], ["geo_vector_measure", "矢量几何量测"], ["geo_vector_relate", "矢量空间关系"], ["geo_vector_io", "矢量读写与转换"], ["asset_list", "列出项目资产"], ["asset_info", "查看资产详情"], ["asset_annotate", "标注资产属性"]]],
  ["workflow", [["plan_create", "创建任务计划"], ["plan_ready", "查询就绪步骤"], ["plan_update", "更新计划进度"], ["dispatch", "派遣子任务"], ["memory_view", "查看项目记忆"], ["memory_search", "检索项目记忆"], ["memory_write", "写入项目记忆"], ["report_write", "生成分析报告"]]],
];

export const STATIC_TOOL_CATALOG: readonly ToolCatalogEntry[] = GROUPS.flatMap(([group, items]) => items.map(([id, label]) => ({ id, label, group })));
