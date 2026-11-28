export type ToolCatalogGroup = "pattern" | "builtin" | "geo" | "workflow" | "mcp";

export interface ToolCatalogEntry {
  id: string;
  label: string;
  group: ToolCatalogGroup;
  server?: string;
}

export const STATIC_TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  // Common wildcard patterns
  { id: "geo_*", label: "全部遥感工具", group: "pattern" },
  { id: "asset_*", label: "全部资产工具", group: "pattern" },
  { id: "plan_*", label: "全部规划工具", group: "pattern" },
  { id: "memory_*", label: "全部记忆工具", group: "pattern" },
  { id: "mcp__*", label: "全部连接器工具", group: "pattern" },

  // Pi built-in tools
  { id: "read", label: "读取文件", group: "builtin" },
  { id: "write", label: "写入文件", group: "builtin" },
  { id: "edit", label: "编辑文件", group: "builtin" },
  { id: "bash", label: "执行终端命令", group: "builtin" },
  { id: "powershell", label: "执行 PowerShell", group: "builtin" },
  { id: "grep", label: "全文检索", group: "builtin" },
  { id: "find", label: "查找文件", group: "builtin" },
  { id: "ls", label: "列出目录", group: "builtin" },
  { id: "tool_search", label: "检索可用工具", group: "builtin" },
  { id: "codemode", label: "代码执行模式", group: "builtin" },
  { id: "list_mcp_resources", label: "列出连接器资源", group: "builtin" },
  { id: "list_mcp_resource_templates", label: "列出连接器资源模板", group: "builtin" },
  { id: "read_mcp_resource", label: "读取连接器资源", group: "builtin" },

  // Geo & asset tools
  { id: "geo_inspect", label: "勘查栅格", group: "geo" },
  { id: "geo_view", label: "查看影像", group: "geo" },
  { id: "geo_band_stats", label: "波段统计", group: "geo" },
  { id: "geo_index", label: "计算光谱指数", group: "geo" },
  { id: "geo_coords", label: "坐标采样与查询", group: "geo" },
  { id: "geo_vector_measure", label: "矢量几何量测", group: "geo" },
  { id: "geo_vector_relate", label: "矢量空间关系", group: "geo" },
  { id: "geo_vector_io", label: "矢量读写与转换", group: "geo" },
  { id: "asset_list", label: "列出项目资产", group: "geo" },
  { id: "asset_info", label: "查看资产详情", group: "geo" },
  { id: "asset_annotate", label: "标注资产属性", group: "geo" },
  { id: "asset_stage", label: "暂存资产到连接器", group: "geo" },

  // Planning, subagent, memory & report tools
  { id: "plan_create", label: "创建任务计划", group: "workflow" },
  { id: "plan_ready", label: "查询就绪步骤", group: "workflow" },
  { id: "plan_update", label: "更新计划进度", group: "workflow" },
  { id: "dispatch", label: "派遣子任务", group: "workflow" },
  { id: "memory_view", label: "查看项目记忆", group: "workflow" },
  { id: "memory_search", label: "检索项目记忆", group: "workflow" },
  { id: "memory_write", label: "写入项目记忆", group: "workflow" },
  { id: "report_write", label: "生成分析报告", group: "workflow" },
];
