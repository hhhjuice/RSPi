import type { ReactNode } from "react";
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
      <img className="max-h-56 rounded object-contain" alt="遥感影像预览" src={fileUrl(pid, data.path)} />
      <Button
        variant="outline"
        size="xs"
        onClick={() => {
          if (openMapView(data)) useWorkspaceStore.getState().showMap();
        }}
      >
        在地图中打开
      </Button>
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

export function InspectCard({ toolCall, onOpenAsset }: ToolCardProps) {
  const data = resultData(toolCall);
  if (typeof data.assetId !== "string") return <DefaultToolCard toolCall={toolCall} />;
  const spatial = record(data.spatial),
    spectral = record(data.spectral);
  const id = data.assetId;
  return (
    <ToolFrame toolCall={toolCall}>
      {fields([
        ["资产", id],
        ["文件", data.localPath],
        ["类型", data.kind],
        ["用途", data.dataRole],
        ["CRS", spatial.crs],
        ["尺寸", spatial.width && `${spatial.width} × ${spatial.height}`],
        ["范围", spatial.bboxWgs84],
        ["波段", spectral.bandCount],
        ["数据类型", spectral.dtype],
        ["NoData", spectral.nodata],
      ])}
      {onOpenAsset && (
        <Button size="xs" variant="ghost" onClick={() => onOpenAsset(id)}>
          查看资产
        </Button>
      )}
    </ToolFrame>
  );
}

export function DispatchCard({ toolCall }: ToolCardProps) {
  const rows = dispatchRows(toolCall);
  if (!rows.length) return <DefaultToolCard toolCall={toolCall} />;
  return (
    <ToolFrame toolCall={toolCall}>
      <strong>
        子任务 · {rows.filter((r) => r.status === "done").length}/{rows.length} 完成
      </strong>
      {rows.map((r, i) => (
        <div className="rounded border p-2" key={i}>
          <div className="panel-heading">
            <b>
              {r.agent} {r.stepId}
            </b>
            <span>
              {(
                { running: "执行中", done: "完成", failed: "失败", pending: "等待" } as Record<string, string>
              )[r.status] ?? r.status}
            </span>
          </div>
          {r.summary && <p className="whitespace-pre-wrap">{r.summary}</p>}
          {r.tokens != null && <small>{r.tokens} token</small>}
        </div>
      ))}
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
      {fields([
        ["目标", plan.goal],
        ["任务", plan.taskId],
        ["状态", plan.status],
      ])}
      {Array.isArray(steps) && (
        <ol className="space-y-1">
          {steps.map((item, i) => {
            const step = record(item);
            return (
              <li key={i}>
                {typeof item === "string"
                  ? item
                  : [step.id, step.title, step.status].filter(Boolean).join(" · ")}
              </li>
            );
          })}
        </ol>
      )}
    </ToolFrame>
  );
}

export function StageCard({ toolCall }: ToolCardProps) {
  const data = resultData(toolCall);
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const total = typeof data.total === "number" ? data.total : 0;
  const bytes = typeof data.bytes === "number" ? data.bytes : 0;
  return (
    <ToolFrame toolCall={toolCall}>
      <b>资产暂存 · {String(data.server ?? toolCall.args.server ?? "")}</b>
      {toolCall.status === "running" && (
        <div>
          <progress
            className="w-full"
            aria-label="上传进度"
            value={total > 0 ? bytes : undefined}
            max={total || undefined}
          />
          {total > 0 && (
            <p>
              {Math.round((bytes / total) * 100)}% · {bytes.toLocaleString()} / {total.toLocaleString()} B
            </p>
          )}
        </div>
      )}
      {assets.map((item, i) => {
        const asset = record(item);
        return (
          <p key={i}>
            {String(asset.assetId ?? "")} · {String(asset.handle ?? "")}
          </p>
        );
      })}
    </ToolFrame>
  );
}

export function McpCard({ toolCall }: ToolCardProps) {
  const pid = useSessionStore((s) => s.activeProjectId);
  const assets = useAssetStore((s) => s.assets);
  const payload = toolCall.result ?? toolCall.partialResult;
  const data = record(payload);
  const content = Array.isArray(data.content) ? data.content.map(record) : [];
  const links = new Map<string, string>();
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      // Pi converts MCP resource_link blocks to this text form in persisted messages.
      const link = /^\[Resource (https?:\/\/[^\s"]+) "([^"]+)"/i.exec(block.text);
      if (link) links.set(link[1], link[2]);
    }
    if (block.type === "resource_link" && typeof block.uri === "string" && /^https?:\/\//i.test(block.uri))
      links.set(block.uri, typeof block.name === "string" ? block.name : block.uri);
  }
  if (pid)
    for (const a of assets) {
      if (a.producedBy?.toolCallId === toolCall.id && a.localPath)
        links.set(fileUrl(pid, a.localPath, true), a.localPath);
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
      <pre className="max-h-48 overflow-auto rounded bg-surface-subtle p-2 whitespace-pre-wrap break-all">
        {JSON.stringify(printable, null, 2)}
      </pre>
      {Array.from(links, ([url, label]) => (
        <a key={url} className="panel-link block break-all" href={url} target="_blank" rel="noreferrer">
          {label}
        </a>
      ))}
    </ToolFrame>
  );
}
