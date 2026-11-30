import { parse } from "node-html-parser";
import type { PageIssue } from "../types.ts";

export type PageMetrics = {
  url: string;
  status: number;
  redirectedTo: string | null;
  htmlBytes: number;
  lang: string | null;
  title: string | null;
  description: string | null;
  h1: string[];
  h2Count: number;
  canonical: string | null;
  noindex: boolean;
  hreflangCount: number;
  og: { title: boolean; description: boolean; image: boolean };
  jsonLdTypes: string[];
  wordCount: number;
  imgCount: number;
  imgNoAlt: number;
  internalLinks: string[];
  externalLinkCount: number;
  // AI-search (GEO) signals
  questionHeadings: number;
  listCount: number;
  tableCount: number;
  hasAuthor: boolean;
  dateModified: string | null;
  scriptCount: number;
  likelyJsRendered: boolean;
};

const QUESTION = /^(what|why|how|when|where|who|which|can|does|do|is|are|should|vad|varför|hur|när|vem|vilken|kan|är|ska)\b|\?$/i;

function collectTypes(node: unknown, out: Set<string>) {
  if (Array.isArray(node)) return node.forEach((n) => collectTypes(n, out));
  if (!node || typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  const t = o["@type"];
  if (typeof t === "string") out.add(t);
  else if (Array.isArray(t)) t.forEach((x) => typeof x === "string" && out.add(x));
  for (const v of Object.values(o)) if (v && typeof v === "object") collectTypes(v, out);
}

export function normalizeUrl(href: string, base: string): string | null {
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

export function sameSite(a: string, b: string) {
  const h = (s: string) => new URL(s).hostname.replace(/^www\./, "");
  return h(a) === h(b);
}

export function analyzePage(opts: {
  url: string;
  status: number;
  html: string;
  redirectedTo?: string | null;
  xRobotsTag?: string | null;
}): PageMetrics {
  const { url, html } = opts;
  const root = parse(html, { blockTextElements: { script: true, style: true, noscript: false, pre: true } });
  const meta = (sel: string) => root.querySelector(sel)?.getAttribute("content")?.trim() || null;

  const jsonLd = new Set<string>();
  for (const s of root.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      collectTypes(JSON.parse(s.text), jsonLd);
    } catch {
      jsonLd.add("INVALID_JSON_LD");
    }
  }

  const base = root.querySelector("base")?.getAttribute("href") || url;
  const internal = new Set<string>();
  let external = 0;
  for (const a of root.querySelectorAll("a[href]")) {
    const rel = (a.getAttribute("rel") || "").toLowerCase();
    const n = normalizeUrl(a.getAttribute("href")!, base);
    if (!n) continue;
    if (sameSite(n, url)) {
      if (!rel.includes("nofollow")) internal.add(n);
    } else external++;
  }

  const scripts = root.querySelectorAll("script");
  root.querySelectorAll("script, style, noscript, template, svg").forEach((n) => n.remove());
  const bodyText = (root.querySelector("body") || root).text.replace(/\s+/g, " ").trim();
  const wordCount = bodyText ? bodyText.split(" ").length : 0;

  const headings = root.querySelectorAll("h2, h3").map((h) => h.text.trim());
  const imgs = root.querySelectorAll("img");
  const robotsMeta = `${meta('meta[name="robots"]') || ""} ${opts.xRobotsTag || ""}`.toLowerCase();

  return {
    url,
    status: opts.status,
    redirectedTo: opts.redirectedTo ?? null,
    htmlBytes: Buffer.byteLength(html),
    lang: root.querySelector("html")?.getAttribute("lang") || null,
    title: root.querySelector("title")?.text.trim() || null,
    description: meta('meta[name="description"]'),
    h1: root.querySelectorAll("h1").map((h) => h.text.trim()).filter(Boolean),
    h2Count: root.querySelectorAll("h2").length,
    canonical: (() => {
      const c = root.querySelector('link[rel="canonical"]')?.getAttribute("href");
      return c ? normalizeUrl(c, url) : null;
    })(),
    noindex: robotsMeta.includes("noindex") || robotsMeta.includes("none"),
    hreflangCount: root.querySelectorAll('link[rel="alternate"][hreflang]').length,
    og: {
      title: Boolean(meta('meta[property="og:title"]')),
      description: Boolean(meta('meta[property="og:description"]')),
      image: Boolean(meta('meta[property="og:image"]')),
    },
    jsonLdTypes: [...jsonLd],
    wordCount,
    imgCount: imgs.length,
    imgNoAlt: imgs.filter((i) => i.getAttribute("alt") == null).length,
    internalLinks: [...internal],
    externalLinkCount: external,
    questionHeadings: headings.filter((h) => QUESTION.test(h)).length,
    listCount: root.querySelectorAll("ul, ol").length,
    tableCount: root.querySelectorAll("table").length,
    hasAuthor:
      Boolean(meta('meta[name="author"]')) ||
      Boolean(root.querySelector('[rel="author"], [itemprop="author"], .author, .byline')) ||
      jsonLd.has("Person"),
    dateModified:
      meta('meta[property="article:modified_time"]') ||
      meta('meta[property="article:published_time"]') ||
      root.querySelector("time[datetime]")?.getAttribute("datetime") ||
      null,
    scriptCount: scripts.length,
    // ponytail: heuristic (thin raw text + many scripts / SPA root). A headless render diff would be exact.
    likelyJsRendered:
      wordCount < 80 &&
      (scripts.length >= 3 || /<div id="(root|app|__next|__nuxt)"[^>]*>\s*<\/div>/.test(html)),
  };
}

export function pageIssues(m: PageMetrics): PageIssue[] {
  const out: PageIssue[] = [];
  const add = (severity: PageIssue["severity"], code: string, message: string) => out.push({ severity, code, message });

  if (m.status >= 500) add("critical", "http_5xx", `Server error ${m.status}`);
  else if (m.status >= 400) add("critical", "http_4xx", `Broken page (${m.status})`);
  if (m.status >= 400) return out;

  if (!m.title) add("critical", "title_missing", "Missing <title>");
  else if (m.title.length > 65) add("info", "title_long", `Title is ${m.title.length} chars (aim ≤ 60)`);
  else if (m.title.length < 15) add("warning", "title_short", `Title is only ${m.title.length} chars`);
  if (!m.description) add("warning", "meta_description_missing", "Missing meta description");
  else if (m.description.length > 165) add("info", "meta_description_long", `Meta description ${m.description.length} chars (aim ≤ 155)`);
  if (m.h1.length === 0) add("warning", "h1_missing", "No H1 heading");
  else if (m.h1.length > 1) add("info", "h1_multiple", `${m.h1.length} H1 headings`);
  if (!m.canonical) add("info", "canonical_missing", "No canonical link");
  else if (m.canonical !== m.url && !m.noindex) add("info", "canonical_elsewhere", `Canonical points to ${m.canonical}`);
  if (m.noindex) add("warning", "noindex", "Page is noindex — Google and AI search won't use it");
  if (m.imgNoAlt > 0) add("info", "img_alt_missing", `${m.imgNoAlt}/${m.imgCount} images lack alt text`);
  if (!m.lang) add("info", "lang_missing", "<html> has no lang attribute");
  if (!m.og.title || !m.og.image) add("info", "og_incomplete", "Open Graph title/image missing (affects shares + AI previews)");
  if (m.wordCount < 200 && !m.likelyJsRendered) add("info", "thin_content", `Only ${m.wordCount} words`);
  if (m.htmlBytes > 2_000_000) add("warning", "html_heavy", `HTML is ${(m.htmlBytes / 1e6).toFixed(1)} MB`);
  if (m.jsonLdTypes.includes("INVALID_JSON_LD")) add("warning", "jsonld_invalid", "Invalid JSON-LD block");

  // GEO: what AI crawlers (which do not run JS) and answer engines need
  if (m.likelyJsRendered)
    add("critical", "ai_js_only", "Content appears to need JavaScript — GPTBot/ClaudeBot/PerplexityBot see an empty page");
  if (!m.jsonLdTypes.filter((t) => t !== "INVALID_JSON_LD").length)
    add("warning", "ai_no_schema", "No structured data (JSON-LD) — harder for AI engines to understand entities");
  if (m.wordCount >= 300 && m.questionHeadings === 0 && m.listCount === 0)
    add("info", "ai_not_answer_ready", "No question-style headings or lists — less likely to be quoted in AI answers");
  if (m.wordCount >= 300 && !m.dateModified) add("info", "ai_no_freshness", "No published/modified date — AI engines favour fresh, dated content");
  return out;
}
