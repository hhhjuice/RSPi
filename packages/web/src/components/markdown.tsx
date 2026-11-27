import { marked, type MarkedToken, type Token } from "marked";
import { createElement, Fragment, useMemo, type ReactNode } from "react";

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
