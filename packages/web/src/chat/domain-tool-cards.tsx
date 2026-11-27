import { ExternalLink, MapPin } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fileUrl } from "@/protocol/rest";
import { openMapView } from "@/stores/map-store";
import { useAssetStore } from "@/stores/asset-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { DefaultToolCard, type ToolCardProps } from "./default-tool-card";
import { dispatchRows, record, resultData } from "./tool-data";

function ToolFrame({ toolCall, children }: ToolCardProps & { children?: ReactNode }) {
  return <DefaultToolCard toolCall={toolCall} preview={children} />;
}

export function ViewCard({ toolCall }: ToolCardProps) {
  const pid = useSessionStore((s) => s.activeProjectId);
  const data = resultData(toolCall);
  if (!pid || typeof data.path !== "string") return <DefaultToolCard toolCall={toolCall} />;
  return (
    <ToolFrame toolCall={toolCall}>
      <div className="space-y-2.5">
        <img
          className="max-h-60 rounded-xl border border-border object-contain shadow-card"
          alt="遥感影像预览"
          src={fileUrl(pid, data.path)}
        />
        <Button
          variant="outline"
          size="xs"
          onClick={() => {
            if (openMapView(data)) useWorkspaceStore.getState().showMap();
          }}
        >
          <MapPin className="h-3 w-3 text-primary" />
          在地图中打开
        </Button>
      </div>
    </ToolFrame>
  );
}

function fields(rows: [string, unknown][]) {
  return (
    <dl className="metadata-grid">
      {rows
        .filter(([, value]) => value != null && value !== "")
        .map(([key, value]) => (
          <div key={key} className="contents">
            <dt>{key}</dt>
            <dd>{Array.isArray(value) ? value.join(" · ") : String(value)}</dd>
          </div>
        ))}
    </dl>
  );
}

const ROLE_LABELS: Record<string, string> = {
  quantitative: "定量分析",
  categorical: "分类结果",
  display_only: "仅可视化",
  metadata: "元数据",
};

const KIND_LABELS: Record<string, string> = {
  raster: "栅格影像",
  vector: "矢量数据",
  image: "预览图像",
  table: "表格数据",
  report: "分析报告",
  other: "其他文件",
};

const AGENT_LABELS: Record<string, string> = {
  main: "主助手",
  "data-inspector": "数据勘查",
  "rs-analyst": "遥感分析",
  reporter: "报告撰写",
};

export function InspectCard({ toolCall, onOpenAsset }: ToolCardProps) {
  const data = resultData(toolCall);
  if (typeof data.assetId !== "string") return <DefaultToolCard toolCall={toolCall} />;
  const spatial = record(data.spatial);
  const spectral = record(data.spectral);
  const id = data.assetId;
  return (
    <ToolFrame toolCall={toolCall}>
      <div className="space-y-2.5">
        {fields([
          ["文件", data.localPath],
          ["类型", KIND_LABELS[String(data.kind ?? "")] ?? data.kind],
          ["用途", ROLE_LABELS[String(data.dataRole ?? "")] ?? data.dataRole],
          ["坐标系", spatial.crs],
          ["像素尺寸", spatial.width && `${spatial.width} × ${spatial.height}`],
          ["波段数", spectral.bandCount],
          ["数据类型", spectral.dtype],
          ["无效值", spectral.nodata],
        ])}
        {onOpenAsset && (
          <Button size="xs" variant="outline" onClick={() => onOpenAsset(id)}>
            查看资产详情
          </Button>
        )}
      </div>
    </ToolFrame>
  );
}

export function DispatchCard({ toolCall }: ToolCardProps) {
  const rows = dispatchRows(toolCall);
  if (!rows.length) return <DefaultToolCard toolCall={toolCall} />;
  const doneCount = rows.filter((r) => r.status === "done").length;
  return (
    <ToolFrame toolCall={toolCall}>
      <div className="space-y-2">
        <div className="text-[12px] font-semibold text-foreground">
          并行子任务 · {doneCount}/{rows.length} 已完成
        </div>
        {rows.map((r, i) => (
          <div className="space-y-1 rounded-xl border border-border bg-background/60 p-2.5" key={i}>
            <div className="panel-heading">
              <span className="font-medium text-foreground">
                {AGENT_LABELS[r.agent] ?? r.agent} {r.stepId}
              </span>
              <Badge
                variant={
                  r.status === "done"
                    ? "success"
                    : r.status === "failed"
                      ? "destructive"
                      : r.status === "running"
                        ? "warning"
                        : "secondary"
                }
              >
                {(
                  { running: "执行中", done: "完成", failed: "失败", pending: "等待" } as Record<
                    string,
                    string
                  >
                )[r.status] ?? r.status}
              </Badge>
            </div>
            {r.summary && <p className="text-muted-foreground whitespace-pre-wrap">{r.summary}</p>}
          </div>
        ))}
      </div>
    </ToolFrame>
  );
}

export function PlanCard({ toolCall }: ToolCardProps) {
  const data = resultData(toolCall);
  const plan = record(data.plan ?? data);
  const steps = plan.steps ?? data.ready;
  if (!Array.isArray(steps) && typeof plan.goal !== "string") return <DefaultToolCard toolCall={toolCall} />;
  return (
    <ToolFrame toolCall={toolCall}>
      <div className="space-y-2">
        {typeof plan.goal === "string" && (
          <div className="text-[13px] font-semibold text-foreground">{plan.goal}</div>
        )}
        {Array.isArray(steps) && (
          <ol className="space-y-1.5">
            {steps.map((item, i) => {
              const step = record(item);
              return (
                <li
                  key={i}
                  className="flex items-center gap-2 rounded-lg bg-background/70 px-2.5 py-1.5 text-[12px]"
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-surface font-mono text-[10px] font-semibold text-muted-foreground shadow-2xs">
                    {i + 1}
                  </span>
                  <span className="min-w-0 flex-1 text-foreground">
                    {typeof item === "string"
                      ? item
                      : [step.id, step.title, step.status].filter(Boolean).join(" · ")}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </ToolFrame>
  );
}

export function StageCard({ toolCall }: ToolCardProps) {
  const data = resultData(toolCall);
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const total = typeof data.total === "number" ? data.total : 0;
  const bytes = typeof data.bytes === "number" ? data.bytes : 0;
  const percent = total > 0 ? Math.min(100, Math.round((bytes / total) * 100)) : 0;
  return (
    <ToolFrame toolCall={toolCall}>
      <div className="space-y-2">
        <div className="text-[12.5px] font-medium text-foreground">
          数据同步{data.server || toolCall.args.server ? ` · ${String(data.server ?? toolCall.args.server)}` : ""}
        </div>
        {toolCall.status === "running" && (
          <div className="space-y-1.5">
            <progress
              className="sr-only"
              aria-label="上传进度"
              value={total > 0 ? bytes : undefined}
              max={total || undefined}
            />
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/[0.08]">
              <div
                className="h-full rounded-full bg-primary transition-all duration-200"
                style={{ width: total > 0 ? `${percent}%` : "40%" }}
              />
            </div>
            {total > 0 && (
              <p className="tabular-nums text-[11px] text-muted-foreground">
                {percent}% · {(bytes / 1024 / 1024).toFixed(1)} / {(total / 1024 / 1024).toFixed(1)} MB
              </p>
            )}
          </div>
        )}
        {assets.length > 0 && (
          <div className="text-[11.5px] text-muted-foreground">
            已就绪 {assets.length} 项数据
          </div>
        )}
      </div>
    </ToolFrame>
  );
}

export function McpCard({ toolCall }: ToolCardProps) {
  const pid = useSessionStore((s) => s.activeProjectId);
  const assets = useAssetStore((s) => s.assets);
  const [showRaw, setShowRaw] = useState(false);
  const payload = toolCall.result ?? toolCall.partialResult;
  const data = record(payload);
  const content = Array.isArray(data.content) ? data.content.map(record) : [];
  const links = new Map<string, string>();
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      const link = /^\[Resource (https?:\/\/[^\s"]+) "([^"]+)"/i.exec(block.text);
      if (link) links.set(link[1], link[2]);
    }
    if (block.type === "resource_link" && typeof block.uri === "string" && /^https?:\/\//i.test(block.uri))
      links.set(block.uri, typeof block.name === "string" ? block.name : block.uri);
  }
  if (pid) {
    for (const a of assets) {
      if (a.producedBy?.toolCallId === toolCall.id && a.localPath) {
        links.set(fileUrl(pid, a.localPath, true), a.localPath.split("/").at(-1) ?? a.localPath);
      }
    }
  }
  if (!payload) return <DefaultToolCard toolCall={toolCall} />;

  const printable =
    data.structuredContent ??
    record(data.details).structuredContent ??
    (content.length
      ? content.map((block) => {
          if (block.type === "image") return { type: "image", mimeType: block.mimeType };
          if (block.type !== "text" || typeof block.text !== "string") return block;
          try {
            return JSON.parse(block.text) as unknown;
          } catch {
            return block.text;
          }
        })
      : payload);

  return (
    <ToolFrame toolCall={toolCall}>
      <div className="space-y-2.5">
        {links.size > 0 && (
          <div className="flex flex-wrap gap-2">
            {Array.from(links, ([url, label]) => (
              <a
                key={url}
                className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-background/70 px-3 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-accent"
                href={url}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink className="h-3 w-3" />
                {label}
              </a>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={() => setShowRaw((v) => !v)}
          className="text-[11px] text-subtle-foreground transition-colors hover:text-foreground cursor-pointer"
        >
          {showRaw ? "隐藏原始输出" : "查看结构化结果"}
        </button>

        {showRaw && (
          <pre className="max-h-52 overflow-auto rounded-xl border border-border bg-[#f6f7f9] p-2.5 font-mono text-[11.5px] whitespace-pre-wrap break-all">
            {JSON.stringify(printable, null, 2)}
          </pre>
        )}
      </div>
    </ToolFrame>
  );
}
