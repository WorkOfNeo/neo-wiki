// Readable words of an entry, for embeddings and search previews.
// HTML entries are whole pages (inline <style>, <svg> diagrams); their words, including the
// labels inside an SVG, still have to be findable. Ported from the Contrast Wiki.

export type EntryFormat = "MARKDOWN" | "HTML";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*|#39);/gi, (m, code: string) => {
    const lower = code.toLowerCase();
    if (lower in ENTITIES) return ENTITIES[lower];
    try {
      if (lower.startsWith("#x")) return String.fromCodePoint(parseInt(lower.slice(2), 16));
      if (lower.startsWith("#")) return String.fromCodePoint(parseInt(lower.slice(1), 10));
    } catch {
      return m;
    }
    return m;
  });
}

function squash(s: string): string {
  return s
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Words of an HTML page: no script, style or head; block elements become line breaks. */
export function htmlToText(html: string): string {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|head|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(
      /<(br|\/p|\/div|\/h[1-6]|\/li|\/tr|\/table|\/section|\/article|\/header|\/footer|\/text|\/title|\/figcaption)\b[^>]*>/gi,
      "\n"
    )
    .replace(/<\/t[dh]\s*>/gi, " \t ")
    .replace(/<[^>]+>/g, " ");
  return squash(decodeEntities(body).replace(/ ?\t ?/g, " · "));
}

/** The text to embed and preview: HTML loses its tags, Markdown stays as written. */
export function plainTextOf(format: EntryFormat, content: string): string {
  return format === "HTML" ? htmlToText(content) : content;
}

/** True when the content looks like a whole HTML page or a fragment of markup, not Markdown. */
export function looksLikeHtml(content: string): boolean {
  const head = content.trimStart().slice(0, 300).toLowerCase();
  return (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    /^<(svg|div|section|article|main|table|style|body|head|meta|title|link|header|nav|figure)\b/.test(head)
  );
}

/**
 * "markdown" | "html" from a caller → the stored enum. When absent, guess from the content:
 * a new entry gets HTML or MARKDOWN; an update only ever switches to HTML (undefined keeps
 * the entry's current format), so a Markdown edit can't flip a page back by accident.
 */
export function resolveFormat(
  format: "markdown" | "html" | undefined,
  content: string | undefined,
  mode: "create" | "update" = "create"
): EntryFormat | undefined {
  if (format) return format === "html" ? "HTML" : "MARKDOWN";
  if (content === undefined) return undefined;
  if (looksLikeHtml(content)) return "HTML";
  return mode === "create" ? "MARKDOWN" : undefined;
}
