"use client";

import type { ReactNode } from "react";
import { sanitizeHttpUrl } from "@/lib/url-validation";

type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "hr" }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "list"; items: string[] }
  | { type: "paragraph"; text: string };

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    if (/^-{3,}$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1].length as 1 | 2 | 3 | 4,
        text: headingMatch[2].trim(),
      });
      i++;
      continue;
    }

    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ""));
        i++;
      }
      blocks.push({ type: "list", items });
      continue;
    }

    const paragraphLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !/^-{3,}$/.test(lines[i].trim()) &&
      !/^[-*]\s+/.test(lines[i].trim()) &&
      !(
        lines[i].trim().startsWith("|") &&
        i + 1 < lines.length &&
        isTableSeparator(lines[i + 1])
      )
    ) {
      paragraphLines.push(lines[i].trim());
      i++;
    }
    if (paragraphLines.length > 0) {
      blocks.push({ type: "paragraph", text: paragraphLines.join(" ") });
    }
  }

  return blocks;
}

function renderStatusToken(token: string, key: string): ReactNode | null {
  const normalized = token.trim();
  if (normalized === "✅ PASS") {
    return (
      <span
        key={key}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 whitespace-nowrap"
      >
        PASS
      </span>
    );
  }
  if (normalized === "⚠️ WARN") {
    return (
      <span
        key={key}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35 whitespace-nowrap"
      >
        WARN
      </span>
    );
  }
  if (normalized === "❌ FAIL") {
    return (
      <span
        key={key}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono font-bold bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/35 whitespace-nowrap"
      >
        FAIL
      </span>
    );
  }
  if (normalized === "ℹ️ INFO") {
    return (
      <span
        key={key}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono font-bold bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 whitespace-nowrap"
      >
        INFO
      </span>
    );
  }
  return null;
}

/**
 * XSS-safe inline Markdown renderer (zero dangerouslySetInnerHTML).
 * Supports inline `code`, **bold**, *italic*, status badges, and safe https/http links.
 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const statusExact = renderStatusToken(text, `${keyPrefix}-status`);
  if (statusExact) return [statusExact];

  const nodes: ReactNode[] = [];
  const tokenRegex =
    /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\(([^)]+)\)|https?:\/\/[^\s)]+|✅ PASS|⚠️ WARN|❌ FAIL|ℹ️ INFO)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;
    const badge = renderStatusToken(token, key);

    if (badge) {
      nodes.push(badge);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-mono text-[11px] break-all border border-slate-200/80 dark:border-zinc-700/80"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-zinc-900 dark:text-white">
          {renderInline(token.slice(2, -2), `${key}-b`)}
        </strong>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic text-zinc-600 dark:text-zinc-400">
          {token.slice(1, -1)}
        </em>
      );
    } else if (match[2] && match[3]) {
      const safeHref = sanitizeHttpUrl(match[3]);
      if (safeHref) {
        nodes.push(
          <a
            key={key}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-600 dark:text-sky-400 underline underline-offset-2 hover:text-sky-500 break-all"
          >
            {match[2]}
          </a>
        );
      } else {
        nodes.push(match[2]);
      }
    } else if (token.startsWith("http://") || token.startsWith("https://")) {
      const safeHref = sanitizeHttpUrl(token);
      if (safeHref) {
        nodes.push(
          <a
            key={key}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-600 dark:text-sky-400 underline underline-offset-2 hover:text-sky-500 break-all"
          >
            {token}
          </a>
        );
      } else {
        nodes.push(token);
      }
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

export function MarkdownReport({ markdown }: { markdown: string }) {
  const blocks = parseMarkdownBlocks(markdown);

  return (
    <div className="space-y-4 text-sm text-zinc-700 dark:text-zinc-300 leading-relaxed">
      {blocks.map((block, index) => {
        const key = `md-block-${index}`;
        switch (block.type) {
          case "heading": {
            if (block.level === 1) {
              return (
                <h1
                  key={key}
                  className="text-lg font-extrabold text-zinc-900 dark:text-white pb-2 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center gap-2"
                >
                  {renderInline(block.text, key)}
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2
                  key={key}
                  className="text-base font-bold text-zinc-900 dark:text-white pt-3 pb-1 border-b border-zinc-100 dark:border-zinc-800/80"
                >
                  {renderInline(block.text, key)}
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3
                  key={key}
                  className="text-sm font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-400 pt-3"
                >
                  {renderInline(block.text, key)}
                </h3>
              );
            }
            return (
              <h4
                key={key}
                className="text-sm font-bold text-zinc-900 dark:text-white pt-2 flex flex-wrap items-center gap-2"
              >
                {renderInline(block.text, key)}
              </h4>
            );
          }

          case "hr":
            return (
              <hr
                key={key}
                className="border-zinc-200 dark:border-zinc-800 my-4"
              />
            );

          case "table":
            return (
              <div
                key={key}
                className="overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800"
              >
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-100 dark:bg-zinc-800/90 border-b border-zinc-200 dark:border-zinc-700">
                      {block.headers.map((header, hIdx) => (
                        <th
                          key={`${key}-h-${hIdx}`}
                          className="px-3 py-2.5 font-semibold text-zinc-800 dark:text-zinc-200 whitespace-nowrap"
                        >
                          {renderInline(header, `${key}-h-${hIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200/80 dark:divide-zinc-800">
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={`${key}-r-${rIdx}`}
                        className="bg-white dark:bg-zinc-900/60 hover:bg-slate-50 dark:hover:bg-zinc-800/40 transition-colors"
                      >
                        {row.map((cell, cIdx) => (
                          <td
                            key={`${key}-r-${rIdx}-c-${cIdx}`}
                            className={`px-3 py-2 align-top ${
                              cIdx === 0
                                ? "font-mono font-semibold text-zinc-900 dark:text-zinc-100 whitespace-nowrap"
                                : "text-zinc-700 dark:text-zinc-300"
                            }`}
                          >
                            {renderInline(cell, `${key}-r-${rIdx}-c-${cIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case "list":
            return (
              <ul
                key={key}
                className="list-disc pl-5 space-y-1 text-xs sm:text-sm text-zinc-700 dark:text-zinc-300"
              >
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-li-${itemIdx}`}>
                    {renderInline(item, `${key}-li-${itemIdx}`)}
                  </li>
                ))}
              </ul>
            );

          case "paragraph":
            return (
              <p
                key={key}
                className="text-xs sm:text-sm text-zinc-700 dark:text-zinc-300"
              >
                {renderInline(block.text, key)}
              </p>
            );
        }
      })}
    </div>
  );
}
