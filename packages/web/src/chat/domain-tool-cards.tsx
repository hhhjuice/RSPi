import { useState, type ReactNode } from "react";
import { AlertCircle, ExternalLink, MapPin } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { fileUrl } from "@/protocol/rest";
import { openMapView } from "@/stores/map-store";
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
      <div className="space-y-2">
        <img
          className="max-h-60 rounded-xl object-contain"
          alt="遥感影像预览"
          src={fileUrl(pid, data.path)}
        />
        <Button
          variant="link"
          size="xs"
          className="px-0 text-[13px]"
          onClick={() => {
            if (openMapView(data)) useWorkspaceStore.getState().showMap();
          }}
        >
          <MapPin className="scale-90" />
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

const DISPATCH_STATUS_LABELS: Record<string, string> = {
  running: "执行中",
  done: "完成",
  failed: "失败",
  pending: "等待",
};

export function InspectCard({ toolCall }: ToolCardProps) {
  const data = resultData(toolCall);
  if (typeof data.assetId !== "string") return <DefaultToolCard toolCall={toolCall} />;
  const spatial = record(data.spatial);
  const spectral = record(data.spectral);
  return (
    <ToolFrame toolCall={toolCall}>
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
        <div className="text-[13px] font-medium tabular-nums text-primary">
          {doneCount}/{rows.length}
        </div>
        <div className="space-y-2">
          {rows.map((r, i) => (
            <div className="space-y-1 border-l border-border pl-3" key={i}>
              <div className="flex items-center justify-between gap-2 text-[13px]">
                <span className="font-medium text-foreground">
                  {AGENT_LABELS[r.agent] ?? r.agent} {r.stepId}
                </span>
                <span
                  className={
                    r.status === "running"
                      ? "font-medium text-primary"
                      : r.status === "done"
                        ? "font-medium text-success"
                        : "inline-flex items-center gap-1 text-muted-foreground"
                  }
                >
                  {r.status === "failed" && <AlertCircle className="scale-90 text-destructive" />}
                  {DISPATCH_STATUS_LABELS[r.status] ?? r.status}
                </span>
              </div>
              {r.summary && (
                <p className="text-[13px] leading-[1.5] text-muted-foreground whitespace-pre-wrap">{r.summary}</p>
              )}
            </div>
          ))}
        </div>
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
          <div className="text-[14px] font-medium text-foreground">{plan.goal}</div>
        )}
        {Array.isArray(steps) && (
          <ol className="space-y-1">
            {steps.map((item, i) => {
              const step = record(item);
              return (
                <li key={i} className="flex items-baseline gap-2 text-[13px] leading-[1.5]">
                  <span className="w-5 shrink-0 font-semibold tabular-nums text-muted-foreground">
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

export function McpCard({ toolCall }: ToolCardProps) {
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
      <div className="space-y-2">
        {links.size > 0 && (
          <div className="flex flex-wrap gap-3">
            {Array.from(links, ([url, label]) => (
              <a
                key={url}
                className="inline-flex items-center gap-1 text-[13px] font-medium text-primary transition-colors hover:text-primary-hover"
                href={url}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink className="scale-90" />
                <span>{label}</span>
              </a>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={() => setShowRaw((v) => !v)}
          className="text-[13px] text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
        >
          {showRaw ? "隐藏原始输出" : "查看结构化结果"}
        </button>

        {showRaw && (
          <pre className="max-h-56 overflow-auto rounded-xl border border-border bg-surface-solid px-3 py-2 font-mono text-[13px] leading-[1.55] whitespace-pre-wrap break-all text-foreground">
            {JSON.stringify(printable, null, 2)}
          </pre>
        )}
      </div>
    </ToolFrame>
  );
}
