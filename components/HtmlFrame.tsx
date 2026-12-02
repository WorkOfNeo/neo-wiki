"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// An HTML entry (a whole page: inline <style>, <svg> diagrams) shown in a sealed frame.
//
// - srcDoc, and a sandbox WITHOUT allow-scripts: nothing in the page can run, so it cannot
//   read this app's cookies or call its API, even though allow-same-origin lets the wiki
//   measure the page's height from outside (no script inside the frame is needed for that).
// - A CSP meta tag repeats the rule (script-src 'none') and keeps forms, frames and fetches out;
//   stylesheets, fonts and images may still load, so a page's web fonts and pictures show.
// - Links open in a new tab (<base target="_blank">); popups may leave the sandbox, as they are
//   ordinary pages.
// - Light and dark: the page follows the reader's system setting through its own
//   prefers-color-scheme rules. A page that sets no colours of its own gets a light canvas,
//   matching the wiki.

const FRAME_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline' https: data:",
  "font-src https: data:",
  "img-src https: data: blob:",
  "media-src https: data: blob:",
  "form-action 'none'",
  "frame-src 'none'",
].join("; ");

const HEAD_PREFIX = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><base target="_blank">`;

// For pages that set no colours or fonts of their own; a page's own styles come later and win.
const DEFAULT_STYLE = `<style>body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1f1f1f;background:#fff}</style>`;

/** Put the CSP and <base> first in <head>, so they hold before anything in the page loads. */
export function sealHtml(html: string): string {
  const head = html.match(/<head\b[^>]*>/i);
  if (head?.index !== undefined) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + HEAD_PREFIX + html.slice(at);
  }
  const root = html.match(/<html\b[^>]*>/i) ?? html.match(/<!doctype[^>]*>/i);
  if (root?.index !== undefined) {
    const at = root.index + root[0].length;
    return html.slice(0, at) + `<head>${HEAD_PREFIX}</head>` + html.slice(at);
  }
  // No document around it (a fragment, or a page that starts at <title>/<style>): give it one,
  // in standards mode. <title>, <meta>, <link> and <style> that follow still land in <head>.
  return `<!doctype html><html><head>${HEAD_PREFIX}${DEFAULT_STYLE}</head>${html}`;
}

export function HtmlFrame({ html, title }: { html: string; title: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(600);
  const srcDoc = useMemo(() => sealHtml(html), [html]);

  const measure = useCallback(() => {
    const doc = ref.current?.contentDocument;
    if (!doc?.documentElement) return;
    const body = doc.body;
    const h = Math.ceil(
      Math.max(
        body ? body.getBoundingClientRect().bottom : 0,
        body ? body.scrollHeight : 0,
        doc.documentElement.getBoundingClientRect().height
      )
    );
    if (Number.isFinite(h) && h > 0) setHeight(Math.min(Math.max(h + 2, 120), 40_000));
  }, []);

  // Re-measure whenever the page inside changes size: fonts arriving, the frame getting
  // narrower (text wraps, diagrams stack), images loading.
  const observer = useRef<ResizeObserver | null>(null);
  const onLoad = useCallback(() => {
    measure();
    const doc = ref.current?.contentDocument;
    if (!doc) return;
    observer.current?.disconnect();
    // The wiki's own ResizeObserver: no script runs inside the frame.
    observer.current = new ResizeObserver(() => measure());
    observer.current.observe(doc.documentElement);
    if (doc.body) observer.current.observe(doc.body);
    doc.fonts?.ready.then(measure).catch(() => {});
  }, [measure]);

  // Listen natively, and catch a frame that already loaded: a server-rendered srcDoc can
  // finish before React hydrates, and React's onLoad would then never fire.
  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    frame.addEventListener("load", onLoad);
    const doc = frame.contentDocument;
    if (doc?.URL === "about:srcdoc" && doc.readyState === "complete") onLoad();
    return () => {
      frame.removeEventListener("load", onLoad);
      observer.current?.disconnect();
    };
  }, [onLoad, srcDoc]);

  return (
    <iframe
      ref={ref}
      srcDoc={srcDoc}
      title={title}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      style={{ height }}
      className="block w-full rounded border border-[var(--border)]"
    />
  );
}
