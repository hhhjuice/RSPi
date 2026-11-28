import { marked, type MarkedToken, type Token } from "marked";
import { createElement, Fragment, useCallback, useMemo, type ReactNode } from "react";
import { AlertCircle, Download } from "@/components/icons";
import { Button } from "@/components/ui/button";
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
          <div className="overflow-x-auto">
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
  return <article className="report-markdown max-w-[680px]">{children(tokens)}</article>;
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
    <div className="flex flex-col gap-8">
      {report.summary && (data === undefined || !data.includes(report.summary.trim())) && (
        <p className="max-w-[680px] text-sm leading-relaxed text-muted-foreground">
          {report.summary}
        </p>
      )}

      {error ? (
        <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
          <AlertCircle className="text-destructive" />
          <span className="min-w-0 flex-1">{error}</span>
          <Button variant="ghost" size="xs" onClick={reload}>
            重试
          </Button>
        </div>
      ) : data === undefined ? (
        <p className="text-sm text-muted-foreground">正在加载报告内容…</p>
      ) : (
        <ReportMarkdown text={data} projectId={projectId} path={report.path} />
      )}

      {artifacts.size > 0 && (
        <section className="flex max-w-[680px] flex-col gap-3">
          <h3 className="text-lg font-semibold tracking-tight text-foreground">关联产物</h3>
          <ul className="flex flex-col gap-2">
            {Array.from(artifacts).map((path) => (
              <li key={path}>
                <a
                  className="panel-link inline-flex max-w-full items-center text-sm"
                  href={fileUrl(projectId, path, true)}
                  download
                  title={path}
                >
                  <span className="truncate">{path}</span>
                </a>
              </li>
            ))}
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
        trailing={
          report && taskId ? (
            <Button asChild variant="ghost" size="icon" className="reveal shrink-0">
              <a
                href={fileUrl(projectId, report.path, true)}
                download
                aria-label="下载报告"
                title="下载报告"
              >
                <Download />
              </a>
            </Button>
          ) : undefined
        }
      />
      {report && taskId ? (
        <ReportPreview key={taskId} projectId={projectId} report={report} taskId={taskId} />
      ) : (
        <p className="text-sm text-muted-foreground">当前任务暂无交付报告</p>
      )}
    </div>
  );
}
