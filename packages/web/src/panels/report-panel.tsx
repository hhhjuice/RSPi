import { Download, FileText } from "lucide-react";
import { marked, type MarkedToken, type Token } from "marked";
import { createElement, Fragment, useCallback, useMemo, type ReactNode } from "react";
import { fileUrl, restApi } from "@/protocol/rest";
import { useAssetStore } from "@/stores/asset-store";
import { usePlanStore, type ReportSummary } from "@/stores/plan-store";
import { useWorkspaceVersion } from "@/stores/workspace-store";
import { TaskSelector } from "./task-selector";
import { useResource } from "./use-resource";

function reportHref(projectId: string, reportPath: string, href: string, image: boolean) {
  if (!href || /[\\\u0000-\u001f]/.test(href) || href.startsWith("/") || href.startsWith("#")) return;
  if (/^[a-z][\w+.-]*:/i.test(href)) return !image && /^https?:\/\//i.test(href) ? href : undefined;
  const parts = reportPath.split("/").slice(0, -1);
  for (const encoded of href.split("/")) {
    let part: string;
    try {
      part = decodeURIComponent(encoded);
    } catch {
      return;
    }
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else if (part.includes("/") || part.includes("\\")) return;
    else parts.push(part);
  }
  return fileUrl(projectId, parts.join("/"), !image);
}

export function ReportMarkdown({ text, projectId, path }: { text: string; projectId: string; path: string }) {
  const tokens = useMemo(() => marked.lexer(text), [text]);
  function children(items: Token[]): ReactNode {
    return items.map((item, i) => <Fragment key={i}>{render(item as MarkedToken)}</Fragment>);
  }
  function render(t: MarkedToken): ReactNode {
    switch (t.type) {
      case "text":
        return t.tokens ? children(t.tokens) : t.text;
      case "html":
      case "escape":
        return t.text;
      case "heading":
        return createElement("h" + t.depth, null, children(t.tokens));
      case "strong":
      case "em":
      case "del":
      case "blockquote":
        return createElement(t.type, null, children(t.tokens));
      case "paragraph":
        return <p>{children(t.tokens)}</p>;
      case "codespan":
        return <code>{t.text}</code>;
      case "code":
        return (
          <pre>
            <code>{t.text}</code>
          </pre>
        );
      case "br":
        return <br />;
      case "hr":
        return <hr />;
      case "checkbox":
        return <input type="checkbox" checked={t.checked} disabled />;
      case "list":
        return createElement(
          t.ordered ? "ol" : "ul",
          t.ordered ? { start: t.start || 1 } : {},
          children(t.items),
        );
      case "list_item":
        return <li>{children(t.tokens)}</li>;
      case "table":
        return (
          <div className="overflow-auto rounded-xl border border-border">
            <table>
              <thead>
                <tr>
                  {t.header.map((cell, i) => (
                    <th key={i}>{children(cell.tokens)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {t.rows.map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, j) => (
                      <td key={j}>{children(cell.tokens)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "image": {
        const src = reportHref(projectId, path, t.href, true);
        return src ? <img loading="lazy" src={src} alt={t.text} /> : t.text;
      }
      case "link": {
        const url = reportHref(projectId, path, t.href, false);
        return url ? (
          <a href={url} target="_blank" rel="noreferrer">
            {children(t.tokens)}
          </a>
        ) : (
          children(t.tokens)
        );
      }
      default:
        return null;
    }
  }
  return <article className="report-markdown">{children(tokens)}</article>;
}

function ReportPreview({
  projectId,
  report,
  taskId,
}: {
  projectId: string;
  report: ReportSummary;
  taskId: string;
}) {
  const version = useWorkspaceVersion(report.path);
  const read = useCallback(() => restApi.readFile(projectId, report.path), [projectId, report]);
  const { data, error, reload } = useResource(read, version);
  const assets = useAssetStore((s) => s.assets);
  const artifacts = new Set([
    ...(report.artifacts ?? []),
    ...assets.filter((a) => a.taskId === taskId && a.producedBy && a.localPath).map((a) => a.localPath!),
  ]);
  artifacts.delete(report.path);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[14px] font-semibold tracking-tight text-foreground">分析报告</h2>
        <a
          className="inline-flex items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-surface-subtle"
          href={fileUrl(projectId, report.path, true)}
          download
        >
          <Download className="h-3.5 w-3.5 text-primary" />
          下载报告
        </a>
      </div>

      {report.summary && (data === undefined || !data.includes(report.summary.trim())) && (
        <p className="rounded-xl bg-surface px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground shadow-card">
          {report.summary}
        </p>
      )}

      {error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/75 p-3 text-xs text-red-700">
          {error}{" "}
          <button type="button" onClick={reload} className="ml-1 underline cursor-pointer">
            重试
          </button>
        </div>
      ) : data === undefined ? (
        <p className="py-6 text-center text-xs text-muted-foreground">正在加载报告内容…</p>
      ) : (
        <div className="rounded-2xl border border-border bg-surface p-5 shadow-card">
          <ReportMarkdown text={data} projectId={projectId} path={report.path} />
        </div>
      )}

      {artifacts.size > 0 && (
        <section className="panel-section">
          <h3 className="text-[13px] font-semibold text-foreground">关联产物</h3>
          <div className="space-y-1.5">
            {Array.from(artifacts).map((path) => (
              <a
                key={path}
                className="flex items-center justify-between gap-2 rounded-xl border border-border bg-background/60 px-3 py-2 text-xs text-foreground transition-colors hover:bg-accent/60 hover:text-primary"
                href={fileUrl(projectId, path, true)}
                download
              >
                <span className="min-w-0 flex-1 truncate" title={path}>
                  {path}
                </span>
                <Download className="h-3.5 w-3.5 shrink-0 text-primary" />
              </a>
            ))}
          </div>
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
      <TaskSelector projectId={projectId} />
      {report && taskId ? (
        <ReportPreview key={taskId} projectId={projectId} report={report} taskId={taskId} />
      ) : (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border-strong bg-surface/60 px-4 py-10 text-center">
          <FileText className="h-6 w-6 text-subtle-foreground/70" />
          <p className="text-xs text-muted-foreground">当前任务暂无交付报告</p>
        </div>
      )}
    </div>
  );
}
