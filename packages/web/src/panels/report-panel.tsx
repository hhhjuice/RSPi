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
          <div className="overflow-auto">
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
    <>
      <div className="panel-heading">
        <h2>交付报告</h2>
        <a className="panel-link" href={fileUrl(projectId, report.path, true)} download>
          下载报告
        </a>
      </div>
      {report.summary && (data === undefined || !data.includes(report.summary.trim())) && (
        <p className="panel-hint">{report.summary}</p>
      )}
      {error ? (
        <p role="alert">
          {error} <button onClick={reload}>重试</button>
        </p>
      ) : data === undefined ? (
        <p className="panel-hint">正在读取报告…</p>
      ) : (
        <ReportMarkdown text={data} projectId={projectId} path={report.path} />
      )}
      {artifacts.size > 0 && (
        <section className="panel-section">
          <h3>产物下载</h3>
          {Array.from(artifacts).map((path) => (
            <a
              key={path}
              className="panel-link block break-all"
              href={fileUrl(projectId, path, true)}
              download
            >
              {path}
            </a>
          ))}
        </section>
      )}
    </>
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
        <p className="panel-hint">当前任务暂无交付报告</p>
      )}
    </div>
  );
}
