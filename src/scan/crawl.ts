/**
 * Crawl engine. Stateless steps over a serializable CrawlState so a host can:
 *  - run it in one go (crawlSite — local CLI / long-running server), or
 *  - persist the state between short invocations (serverless: Vercel functions with a time budget).
 */
import type { PageIssue, ScanPage } from "../types.ts";
import { ROBOTS_TOKEN, safeFetch } from "./fetch.ts";
import { analyzePage, normalizeUrl, pageIssues, sameSite, type PageMetrics } from "./page.ts";
import { isAllowed, type Robots } from "./robots.ts";
import { runSiteChecks, type SiteChecks } from "./site.ts";

export const DEFAULT_PAGE_CAP = 200;
export const MAX_PAGE_CAP = 1000;
const CONCURRENCY = 5;
const PAGE_TIMEOUT_MS = 15_000;
const SKIP_EXT = /\.(jpe?g|png|gif|webp|avif|svg|ico|pdf|zip|gz|mp4|mp3|webm|woff2?|ttf|css|js|json|xml|txt)$/i;

/** Site checks plus the internals the crawler needs between steps. */
export type CrawlSite = SiteChecks & { _robots: Robots; _sitemapUrls: string[] };

export type CrawlState = {
  root: string;
  pageCap: number;
  frontier: string[];
  seen: string[];
  pagesDone: number;
  site: CrawlSite | null;
};

export function newCrawl(rootUrl: string, pageCap = DEFAULT_PAGE_CAP): CrawlState {
  const root = new URL(rootUrl);
  root.hash = "";
  const r = root.toString();
  return { root: r, pageCap: Math.max(1, Math.min(pageCap, MAX_PAGE_CAP)), frontier: [r], seen: [r], pagesDone: 0, site: null };
}

export async function crawlOne(url: string): Promise<{ page: ScanPage; finalUrl: string; links: string[] }> {
  try {
    const r = await safeFetch(url, { timeoutMs: PAGE_TIMEOUT_MS });
    const isHtml = /html/i.test(r.contentType);
    const metrics = analyzePage({
      url,
      status: r.status,
      html: isHtml ? r.body : "",
      redirectedTo: r.finalUrl !== url ? r.finalUrl : null,
      xRobotsTag: r.xRobotsTag,
    });
    const issues = isHtml || r.status >= 400 ? pageIssues(metrics) : [];
    if (r.redirects > 1) issues.push({ severity: "warning", code: "redirect_chain", message: `${r.redirects} redirect hops` });
    else if (r.redirects === 1) issues.push({ severity: "info", code: "redirected", message: `Redirects to ${r.finalUrl}` });
    return { page: { url, status: r.status, metrics: metrics as unknown as Record<string, unknown>, issues }, finalUrl: r.finalUrl, links: metrics.internalLinks };
  } catch (e) {
    const metrics = analyzePage({ url, status: 0, html: "" });
    return {
      page: {
        url,
        status: 0,
        metrics: metrics as unknown as Record<string, unknown>,
        issues: [{ severity: "critical", code: "fetch_failed", message: e instanceof Error ? e.message : String(e) }],
      },
      finalUrl: url,
      links: [],
    };
  }
}

/**
 * Advance the crawl until `deadline` (epoch ms). Returns the new state and the pages crawled in this step.
 * Each batch is bounded by the per-page timeout, so it stops with >PAGE_TIMEOUT_MS of budget left.
 * `onBatch` runs after each batch (persist progress / extend a lease there).
 */
export async function crawlStep(
  input: CrawlState,
  opts: { deadline: number; onBatch?: (state: CrawlState, pages: ScanPage[]) => Promise<void> },
): Promise<{ state: CrawlState; pages: ScanPage[]; done: boolean }> {
  const state: CrawlState = { ...input, frontier: [...input.frontier], seen: [...input.seen] };
  const seen = new Set(state.seen);
  const pages: ScanPage[] = [];

  if (!state.site) {
    const { checks, robots, sitemapUrls } = await runSiteChecks(state.root, 2000, opts.deadline - PAGE_TIMEOUT_MS);
    const normalized = sitemapUrls.map((u) => normalizeUrl(u, state.root) || u);
    for (const u of normalized) {
      if (!seen.has(u) && sameSite(u, state.root)) {
        seen.add(u);
        state.frontier.push(u);
      }
    }
    state.site = { ...checks, _robots: robots, _sitemapUrls: normalized };
    state.seen = [...seen];
    await opts.onBatch?.(state, []);
  }

  while (state.frontier.length && state.pagesDone < state.pageCap && Date.now() < opts.deadline - PAGE_TIMEOUT_MS - 1_000) {
    const batch = state.frontier.splice(0, Math.min(CONCURRENCY, state.pageCap - state.pagesDone));
    const results = await Promise.all(
      batch.map((url) => {
        const u = new URL(url);
        return isAllowed(state.site!._robots, ROBOTS_TOKEN, u.pathname + u.search) ? crawlOne(url) : null;
      }),
    );
    const batchPages: ScanPage[] = [];
    for (const r of results) {
      if (!r) continue;
      batchPages.push(r.page);
      if (!sameSite(r.finalUrl, state.root)) continue; // only follow links from pages that stayed on-site
      for (const link of r.links) {
        if (seen.has(link) || SKIP_EXT.test(new URL(link).pathname)) continue;
        seen.add(link);
        state.frontier.push(link);
      }
    }
    state.pagesDone += batchPages.length;
    state.seen = [...seen];
    pages.push(...batchPages);
    await opts.onBatch?.(state, batchPages);
  }
  return { state, pages, done: !state.frontier.length || state.pagesDone >= state.pageCap };
}

/** Cross-page issues (duplicate titles/descriptions, orphans, sitemap+noindex, broken internal links), keyed by URL. */
export function crossPageIssues(site: CrawlSite, pages: ScanPage[]): Map<string, PageIssue[]> {
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300);
  const m = (p: ScanPage) => p.metrics as unknown as PageMetrics;
  const dupes = (k: "title" | "description") => {
    const by = new Map<string, string[]>();
    for (const p of ok) {
      const v = m(p)[k];
      if (v) by.set(v, [...(by.get(v) || []), p.url]);
    }
    return [...by.entries()].filter(([, urls]) => urls.length > 1);
  };
  const inbound = new Map<string, number>();
  for (const p of ok) for (const l of m(p).internalLinks) inbound.set(l, (inbound.get(l) || 0) + 1);

  const extra = new Map<string, PageIssue[]>();
  const push = (url: string, i: PageIssue) => extra.set(url, [...(extra.get(url) || []), i]);
  for (const [title, urls] of dupes("title"))
    for (const u of urls) push(u, { severity: "warning", code: "title_duplicate", message: `Title "${title.slice(0, 60)}" shared by ${urls.length} pages` });
  for (const [, urls] of dupes("description"))
    for (const u of urls) push(u, { severity: "info", code: "description_duplicate", message: `Meta description shared by ${urls.length} pages` });
  const inSitemap = new Set(site._sitemapUrls);
  for (const p of ok) {
    if (inSitemap.has(p.url) && !inbound.get(p.url) && p.url !== new URL(p.url).origin + "/")
      push(p.url, { severity: "warning", code: "orphan", message: "In sitemap but no internal links point here" });
    if (inSitemap.has(p.url) && m(p).noindex) push(p.url, { severity: "warning", code: "sitemap_noindex", message: "Listed in sitemap but noindex" });
  }
  for (const p of pages.filter((x) => x.status >= 400)) {
    const refs = inbound.get(p.url) || 0;
    if (refs) push(p.url, { severity: "critical", code: "broken_internal_link", message: `${refs} internal link(s) point to this ${p.status} page` });
  }
  return extra;
}

/** Strip crawler internals before showing site checks to a user. */
export function publicSiteChecks(site: CrawlSite | null): SiteChecks | null {
  if (!site) return null;
  const { _robots, _sitemapUrls, ...rest } = site;
  void _robots;
  void _sitemapUrls;
  return rest;
}

/** Crawl a whole site in-process (local/long-running hosts). */
export async function crawlSite(rootUrl: string, opts: { pageCap?: number; budgetMs?: number; onProgress?: (done: number, queued: number) => void } = {}) {
  let state = newCrawl(rootUrl, opts.pageCap);
  const all: ScanPage[] = [];
  const deadline = Date.now() + (opts.budgetMs ?? 10 * 60_000);
  for (;;) {
    const r = await crawlStep(state, {
      deadline,
      onBatch: async (s) => opts.onProgress?.(s.pagesDone, s.frontier.length),
    });
    state = r.state;
    all.push(...r.pages);
    if (r.done || Date.now() >= deadline - PAGE_TIMEOUT_MS) break;
  }
  const extra = crossPageIssues(state.site!, all);
  const pages = all.map((p) => (extra.has(p.url) ? { ...p, issues: [...p.issues, ...extra.get(p.url)!] } : p));
  return { site: publicSiteChecks(state.site)!, crawlSite: state.site!, pages, complete: !state.frontier.length || state.pagesDone >= state.pageCap };
}
