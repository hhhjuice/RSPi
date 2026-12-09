import { marked, type MarkedToken, type Token } from "marked";
import { createElement, Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "@/components/icons";
import { cn } from "@/lib/utils";

export interface MarkdownViewProps {
  text: string;
  className?: string;
  as?: "div" | "article";
  plainCode?: boolean;
  resolveImage?: (href: string) => string | undefined;
  resolveLink?: (href: string) => string | undefined;
}

const defaultResolveLink = (href: string) =>
  href && !/[\\\u0000-\u001f]/.test(href) && /^https?:\/\//i.test(href) ? href : undefined;

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = () => void navigator.clipboard?.writeText(code).then(() => {
    setCopied(true); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1500);
  }, () => {});
  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-surface-solid">
      <div className="flex h-8 items-center justify-between gap-2 border-b border-border bg-fill px-3 text-[13px] text-muted-foreground">
        <span className="truncate font-mono lowercase">{lang || ""}</span>
        <button type="button" onClick={copy} aria-label="复制代码" className={cn("inline-flex h-6 shrink-0 items-center gap-1 rounded-lg px-2 text-[13px] transition-colors hover:bg-fill-strong hover:text-foreground cursor-pointer", copied ? "text-primary" : "text-muted-foreground")}>
          {copied ? <Check className="scale-75 text-primary" /> : <Copy className="scale-75" />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="m-0 overflow-auto px-4 py-3 font-mono text-[13px] leading-[1.55] text-foreground"><code>{code}</code></pre>
    </div>
  );
}

const WRAP_TAGS = new Set(["strong", "em", "del", "blockquote", "paragraph", "list_item"]);

export function MarkdownView({ text, className = "chat-markdown", as: Tag = "div", plainCode = false, resolveImage, resolveLink = defaultResolveLink }: MarkdownViewProps) {
  const tokens = useMemo(() => marked.lexer(text), [text]);
  const kids = (items: Token[]): ReactNode => items.map((item, i) => <Fragment key={i}>{render(item as MarkedToken)}</Fragment>);

  function render(t: MarkedToken): ReactNode {
    if (WRAP_TAGS.has(t.type)) {
      const tag = t.type === "paragraph" ? "p" : t.type === "list_item" ? "li" : t.type;
      return createElement(tag, null, kids((t as { tokens: Token[] }).tokens));
    }
    switch (t.type) {
      case "text": return t.tokens ? kids(t.tokens) : t.text;
      case "html":
      case "escape": return t.text;
      case "heading": return createElement(`h${Math.min(Math.max(t.depth, 1), 6)}`, null, kids(t.tokens));
      case "codespan": return <code>{t.text}</code>;
      case "code": return plainCode ? <pre><code>{t.text}</code></pre> : <CodeBlock code={t.text} lang={t.lang} />;
      case "br": return <br />;
      case "hr": return <hr />;
      case "checkbox": return <input type="checkbox" checked={t.checked} disabled className={plainCode ? undefined : "mr-2 accent-primary"} />;
      case "list": return createElement(t.ordered ? "ol" : "ul", t.ordered ? { start: t.start || 1 } : {}, kids(t.items));
      case "table":
        return (
          <div className={plainCode ? "overflow-x-auto" : "my-2 overflow-auto"}>
            <table>
              <thead><tr>{t.header.map((c, i) => <th key={i}>{kids(c.tokens)}</th>)}</tr></thead>
              <tbody>{t.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{kids(c.tokens)}</td>)}</tr>)}</tbody>
            </table>
          </div>
        );
      case "image": { const src = resolveImage?.(t.href); return src ? <img loading="lazy" src={src} alt={t.text} /> : t.text; }
      case "link": { const url = resolveLink(t.href); return url ? <a href={url} target="_blank" rel="noreferrer">{kids(t.tokens)}</a> : kids(t.tokens); }
      default: return null;
    }
  }
  return <Tag className={className}>{kids(tokens)}</Tag>;
}
