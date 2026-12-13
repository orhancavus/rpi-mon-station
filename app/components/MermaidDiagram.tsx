"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

const FORBIDDEN_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "link",
  "meta",
]);

function sanitizeSvgElement(svgRoot: SVGSVGElement): SVGSVGElement {
  const stack: Element[] = [svgRoot];
  while (stack.length > 0) {
    const el = stack.pop()!;
    const children = Array.from(el.children);
    for (const child of children) {
      const tag = child.tagName.toLowerCase();
      if (FORBIDDEN_SVG_TAGS.has(tag)) {
        child.remove();
        continue;
      }
      stack.push(child);
    }

    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim().toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (name === "href" || name === "xlink:href") &&
        (value.startsWith("javascript:") || value.startsWith("data:"))
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }

  svgRoot.classList.add("max-w-full", "h-auto", "mx-auto");
  svgRoot.style.maxWidth = "100%";
  return svgRoot;
}

function getIsDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.classList.contains("dark");
}

export function MermaidDiagram({ code }: { code: string }) {
  const rawId = useId();
  const safeBaseId = `mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [isDark, setIsDark] = useState<boolean>(getIsDarkTheme);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [showCode, setShowCode] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);

  // Track Light/Dark class toggles on <html> so the diagram updates live
  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      setIsDark(root.classList.contains("dark"));
    });
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (showCode) return;
    let active = true;
    const renderCounter = `${safeBaseId}-${isDark ? "d" : "l"}-${Date.now()}`;

    void (async () => {
      try {
        const mermaidModule = await import("mermaid");
        const mermaid = mermaidModule.default;
        if (!active) return;

        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: isDark ? "dark" : "default",
          flowchart: {
            htmlLabels: false,
            useMaxWidth: true,
          },
          fontFamily:
            'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        });

        const { svg } = await mermaid.render(renderCounter, code);
        if (!active) return;

        const parser = new DOMParser();
        const doc = parser.parseFromString(svg, "image/svg+xml");
        const parserError = doc.querySelector("parsererror");
        const root = doc.documentElement;

        if (
          parserError ||
          !root ||
          root.tagName.toLowerCase() !== "svg"
        ) {
          setStatus("error");
          return;
        }

        const sanitized = sanitizeSvgElement(
          root as unknown as SVGSVGElement
        );
        const container = containerRef.current;
        if (container && active) {
          const imported = document.importNode(sanitized, true);
          container.replaceChildren(imported);
          setStatus("ready");
        }
      } catch {
        if (active) {
          setStatus("error");
        }
      } finally {
        // Clean up any detached temporary render element mermaid may have created
        if (typeof document !== "undefined") {
          const stray = document.getElementById(`d${renderCounter}`);
          stray?.remove();
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [code, isDark, safeBaseId, showCode]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard errors in non-secure contexts
    }
  }, [code]);

  const showingFallbackCode = showCode || status === "error";

  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/70 overflow-hidden">
      <div className="px-3.5 py-2 border-b border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between gap-2 bg-slate-100/80 dark:bg-zinc-900/90">
        <div className="flex items-center gap-2 min-w-0">
          <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold uppercase tracking-wider bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30">
            Mermaid Diagram
          </span>
          {status === "error" && (
            <span className="text-[11px] text-amber-700 dark:text-amber-400 truncate">
              Diagram syntax fallback (showing source)
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {status !== "error" && (
            <button
              type="button"
              onClick={() => setShowCode((prev) => !prev)}
              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
            >
              {showCode ? "Diagram" : "Code"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="px-2.5 py-1 rounded-lg text-[11px] font-semibold border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
          >
            {copied ? "Copied!" : "Copy"}
          </button>
        </div>
      </div>

      {showingFallbackCode ? (
        <pre className="p-4 text-xs font-mono text-zinc-800 dark:text-zinc-200 overflow-x-auto whitespace-pre">
          {code}
        </pre>
      ) : (
        <div className="p-4 overflow-x-auto bg-white dark:bg-zinc-950/60">
          {status === "loading" && (
            <div className="py-6 text-center text-xs font-mono text-zinc-500 dark:text-zinc-400">
              Rendering architecture diagram...
            </div>
          )}
          <div
            ref={containerRef}
            className={status === "ready" ? "min-w-0" : "hidden"}
            aria-label="Rendered Mermaid architecture diagram"
          />
        </div>
      )}
    </div>
  );
}
