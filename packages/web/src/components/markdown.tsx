import { marked, type MarkedToken, type Token } from "marked";
import { createElement, Fragment, useMemo, useState, type ReactNode } from "react";
import { Check, Copy } from "@/components/icons";
import { cn } from "@/lib/utils";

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
    void navigator.clipboard
      ?.writeText(code)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  return (
    <div data-active={copied || undefined} className="group relative my-4 rounded-2xl bg-fill">
      <div className="reveal absolute right-3 top-3 flex items-center gap-2 rounded-xl bg-fill px-2 py-1 text-sm text-muted-foreground">
        {lang && <span className="font-mono lowercase">{lang}</span>}
        <button
          type="button"
          onClick={handleCopy}
          aria-label="复制代码"
          className={cn(
            "inline-flex h-8 items-center gap-1 rounded-lg px-2 text-sm transition-colors hover:bg-fill-strong hover:text-foreground cursor-pointer",
            copied ? "text-primary" : "text-muted-foreground",
          )}
        >
          {copied ? <Check className="text-primary" /> : <Copy />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="m-0 overflow-auto rounded-2xl bg-transparent px-5 py-4 font-mono text-sm leading-relaxed text-foreground">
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
        return <hr />;
      case "checkbox":
        return <input type="checkbox" checked={t.checked} disabled className="mr-2 accent-primary" />;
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
          <div className="my-4 overflow-auto">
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
