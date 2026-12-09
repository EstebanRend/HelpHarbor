import type { ReactNode } from "react";
import { parseMarkdown, type Inline } from "@/lib/markdown";

function inlines(nodes: readonly Inline[]): ReactNode[] {
  return nodes.map((node, i) => {
    switch (node.type) {
      case "text":
        return node.text;
      case "code":
        return <code key={i}>{node.text}</code>;
      case "strong":
        return <strong key={i}>{inlines(node.children)}</strong>;
      case "em":
        return <em key={i}>{inlines(node.children)}</em>;
      case "link":
        return (
          <a key={i} href={node.href} rel="noopener noreferrer nofollow" target="_blank">
            {inlines(node.children)}
          </a>
        );
    }
  });
}

/** Renders article Markdown as React elements; nothing in the text becomes raw HTML. */
export function MarkdownView({ source, headingOffset = 1 }: { source: string; headingOffset?: number }) {
  return (
    <div className="markdown">
      {parseMarkdown(source).map((block, i) => {
        switch (block.type) {
          case "heading": {
            const level = Math.min(6, block.level + headingOffset);
            const Tag = `h${level}` as "h2";
            return <Tag key={i}>{inlines(block.children)}</Tag>;
          }
          case "paragraph":
            return <p key={i}>{inlines(block.children)}</p>;
          case "quote":
            return <blockquote key={i}>{inlines(block.children)}</blockquote>;
          case "code":
            return (
              <pre key={i}>
                <code>{block.text}</code>
              </pre>
            );
          case "list": {
            const items = block.items.map((item, j) => <li key={j}>{inlines(item)}</li>);
            return block.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
          }
        }
      })}
    </div>
  );
}
