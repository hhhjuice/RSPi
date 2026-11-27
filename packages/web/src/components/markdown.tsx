import { Check, Copy } from "lucide-react";
import { marked, type MarkedToken, type Token } from "marked";
import { createElement, Fragment, useMemo, useState, type ReactNode } from "react";

export interface MarkdownViewProps {
  text: string;
  className?: string;
  resolveImage?: (href: string) => string | undefined;
  resolveLink?: (href: string) => string | undefined;
}

function defaultResolveLink(href: string): string | undefined {
  if (!href || /[\\\u0000-\u001f]/.test(href)) return undefined;
  return /^https?:\/\//i.test(href) ? href : undefined;
}

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-[#f6f7f9]">
      <div className="flex items-center justify-between border-b border-border/80 bg-black/[0.02] px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="font-mono lowercase">{lang || "code"}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="复制代码"
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground cursor-pointer"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="overflow-auto px-3.5 py-2.5 font-mono text-[12px] leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownView({
  text,
  className = "chat-markdown",
  resolveImage,
  resolveLink = defaultResolveLink,
}: MarkdownViewProps) {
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
        return createElement("h" + Math.min(Math.max(t.depth, 1), 6), null, children(t.tokens));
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
        return <CodeBlock code={t.text} lang={t.lang} />;
      case "br":
        return <br />;
      case "hr":
        return <hr className="my-3 border-border" />;
      case "checkbox":
        return <input type="checkbox" checked={t.checked} disabled className="mr-1.5 accent-primary" />;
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
          <div className="my-2 overflow-auto rounded-xl border border-border">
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
        const src = resolveImage?.(t.href);
        return src ? <img loading="lazy" src={src} alt={t.text} /> : t.text;
      }
      case "link": {
        const url = resolveLink(t.href);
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

  return <div className={className}>{children(tokens)}</div>;
}
