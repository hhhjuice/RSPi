import { useCallback } from "react";
import { Download } from "@/components/icons";
import { MarkdownView } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { fileUrl, restApi } from "@/protocol/rest";
import { usePlanStore, type ReportSummary } from "@/stores/plan-store";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { SettingsAlert } from "./settings-page";
import { TaskSelector } from "./task-selector";
import { useResource } from "./use-resource";

function reportHref(projectId: string, reportPath: string, href: string, image: boolean) {
  if (!href || /[\\\u0000-\u001f]/.test(href) || href.startsWith("/") || href.startsWith("#")) return;
  if (/^[a-z][\w+.-]*:/i.test(href)) return !image && /^https?:\/\//i.test(href) ? href : undefined;
  const parts = reportPath.split("/").slice(0, -1);
  for (const encoded of href.split("/")) {
    let part: string;
    try { part = decodeURIComponent(encoded); } catch { return; }
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.length) return; parts.pop(); }
    else if (part.includes("/") || part.includes("\\")) return;
    else parts.push(part);
  }
  return fileUrl(projectId, parts.join("/"), !image);
}

export const ReportMarkdown = ({ text, projectId, path }: { text: string; projectId: string; path: string }) => (
  <MarkdownView as="article" plainCode text={text} className="report-markdown max-w-[680px]" resolveImage={(h) => reportHref(projectId, path, h, true)} resolveLink={(h) => reportHref(projectId, path, h, false)} />
);

function ReportPreview({ projectId, report }: { projectId: string; report: ReportSummary }) {
  const version = useWorkspaceVersion(report.path);
  const read = useCallback(() => restApi.readFile(projectId, report.path), [projectId, report.path]);
  const { data, error, reload } = useResource(read, version);
  const artifacts = (report.artifacts ?? []).filter((p, i, a) => p !== report.path && a.indexOf(p) === i);
  return (
    <div className="flex flex-col gap-8">
      {report.summary && (data === undefined || !data.includes(report.summary.trim())) && (
        <p className="max-w-[680px] text-sm leading-relaxed text-muted-foreground">{report.summary}</p>
      )}
      {error ? <SettingsAlert message={error} onRetry={reload} className="text-muted-foreground" /> : data === undefined ? <p className="text-sm text-muted-foreground">正在加载报告内容…</p> : <ReportMarkdown text={data} projectId={projectId} path={report.path} />}
      {artifacts.length > 0 && (
        <section className="flex max-w-[680px] flex-col gap-3">
          <h3 className="text-lg font-semibold tracking-tight text-foreground">关联产物</h3>
          <ul className="flex flex-col gap-2">
            {artifacts.map((p) => <li key={p}><a className="panel-link inline-flex max-w-full items-center text-sm" href={fileUrl(projectId, p, true)} download title={p}><span className="truncate">{p}</span></a></li>)}
          </ul>
        </section>
      )}
    </div>
  );
}

export function ReportPanel({ projectId }: { projectId: string }) {
  const active = usePlanStore((s) => s.activeTaskId);
  const reports = usePlanStore((s) => s.reportsByTaskId);
  const taskId = active ?? Object.keys(reports)[0];
  const report = reports[taskId ?? ""];
  return (
    <div className="panel-body">
      <TaskSelector
        projectId={projectId}
        trailing={report && taskId ? <Button asChild variant="ghost" size="icon" className="reveal shrink-0"><a href={fileUrl(projectId, report.path, true)} download aria-label="下载报告" title="下载报告"><Download /></a></Button> : undefined}
      />
      {report && taskId ? <ReportPreview key={taskId} projectId={projectId} report={report} /> : <p className="text-sm text-muted-foreground">当前任务暂无交付报告</p>}
    </div>
  );
}
