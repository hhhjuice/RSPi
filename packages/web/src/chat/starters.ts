import { Compass, Layers, Sparkles } from "@/components/icons";

export const STARTERS = [
  {
    icon: Layers,
    title: "勘查项目影像",
    prompt: "请勘查当前工作区里的影像文件，汇总坐标系、波段与尺寸信息。",
  },
  {
    icon: Compass,
    title: "制定分析方案",
    prompt: "/plan 请结合当前项目数据，帮我制定一份遥感分析方案。",
  },
  {
    icon: Sparkles,
    title: "生成影像快视图",
    prompt: "请为工作区中的主影像生成概览视图并在地图中展示。",
  },
] as const;
