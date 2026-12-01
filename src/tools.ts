/**
 * Standalone MCP tools. Stateless: every call names its site; credentials come from the ToolContext.
 * The last crawl per site is kept in memory (1h) so audit/readiness tools can reuse it.
 */
import { z } from "zod";
import { collectBingData, collectGoogleData, period, runAudit } from "./audit/index.ts";
import { bing, indexNow } from "./bing.ts";
import type { ToolContext } from "./config.ts";
import { aiBotAccess } from "./geo/bots.ts";
import { aiReadiness, siteHealth } from "./geo/readiness.ts";
import { checkAiVisibility, hostOf } from "./geo/visibility.ts";
import { findGoogleProperties, inspectUrl, listGa4Properties, listGscSites, listSitemaps, pageSpeed, runGa4Report, searchAnalytics } from "./google/api.ts";
import { crawlSite, DEFAULT_PAGE_CAP, MAX_PAGE_CAP } from "./scan/crawl.ts";
import { assertPublicUrl, safeFetch } from "./scan/fetch.ts";
import { analyzePage, pageIssues } from "./scan/page.ts";
import { isAllowed, parseRobots } from "./scan/robots.ts";
import type { PageIssue, ScanPage } from "./types.ts";

/** Errors meant for the caller (missing setup, bad input) — returned verbatim. */
export class SeoToolError extends Error {}

export type SeoTool = {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  readOnly?: boolean;
  /** Needs a valid All-Access licence (enforced by runSeoTool / createSeoServer). */
  pro?: boolean;
  handler: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
};

function tool<S extends z.ZodObject>(t: { name: string; title: string; description: string; input: S; readOnly?: boolean; pro?: boolean; handler: (ctx: ToolContext, a: z.infer<S>) => Promise<unknown> }): SeoTool {
  return t as unknown as SeoTool;
}

const needGoogle = (ctx: ToolContext) => {
  if (!ctx.google) throw new SeoToolError("Google is not connected. Run `npx seo-mcp login google` (or set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN).");
  return ctx.google;
};
const needBing = (ctx: ToolContext) => {
  if (!ctx.bing) throw new SeoToolError("Bing is not connected. Run `npx seo-mcp login bing <api-key>` (Bing Webmaster Tools → Settings → API access) or set BING_API_KEY.");
  return ctx.bing;
};

const siteUrl = z.string().describe("Site, e.g. https://example.com");
const gscSite = z.string().describe("Search Console property: 'sc-domain:example.com' or 'https://example.com/' (see google_list_sites)");
const bingSite = z.string().describe("Bing site URL exactly as in Bing Webmaster Tools, e.g. https://example.com/ (see bing_list_sites)");
const days = z.number().int().min(1).max(480).default(28);

function summarizeIssues(pages: ScanPage[]) {
  const sev = { critical: 0, warning: 1, info: 2 } as const;
  const by = new Map<string, { code: string; severity: PageIssue["severity"]; message: string; pages: number; sample: string[] }>();
  for (const p of pages)
    for (const i of p.issues) {
      const g = by.get(i.code) || { code: i.code, severity: i.severity, message: i.message, pages: 0, sample: [] };
      g.pages++;
      if (g.sample.length < 5) g.sample.push(p.url);
      by.set(i.code, g);
    }
  return [...by.values()].sort((a, b) => sev[a.severity] - sev[b.severity] || b.pages - a.pages);
}

// ponytail: per-process crawl cache; a host that needs history persists crawls itself
const crawls = new Map<string, { at: number; cap: number; result: Awaited<ReturnType<typeof crawlSite>> }>();
async function getCrawl(url: string, pageCap: number, fresh = false) {
  const origin = new URL(url.includes("://") ? url : `https://${url}`).origin;
  const hit = crawls.get(origin);
  if (!fresh && hit && Date.now() - hit.at < 3_600_000 && (hit.cap >= pageCap || hit.result.complete)) return hit.result;
  await assertPublicUrl(origin);
  const result = await crawlSite(origin, { pageCap, budgetMs: 5 * 60_000 });
  crawls.set(origin, { at: Date.now(), cap: pageCap, result });
  return result;
}

export const seoTools: SeoTool[] = [
  tool({
    name: "status",
    title: "Connection status",
    description: "Start here: which data sources are connected (Google Search Console/Analytics, Bing Webmaster, PageSpeed key, IndexNow key, Claude for AI-visibility checks) and how to connect the rest.",
    input: z.object({}),
    readOnly: true,
    handler: async (ctx) => ({
      google: ctx.google ? { connected: true, email: ctx.googleEmail ?? null } : { connected: false, how: "npx seo-mcp login google" },
      bing: ctx.bing ? { connected: true } : { connected: false, how: "npx seo-mcp login bing <api-key>" },
      pagespeed_key: Boolean(ctx.pagespeedKey),
      indexnow_key: Boolean(ctx.indexNowKey),
      ai_visibility: Boolean(ctx.anthropic),
      always_available: ["crawl_site", "scan_page", "ai_readiness", "page_speed (rate-limited without key)"],
    }),
  }),

  // --- Google --------------------------------------------------------------
  tool({
    name: "google_list_sites",
    title: "Search Console properties",
    description: "Search Console properties the connected Google account can read.",
    input: z.object({}),
    readOnly: true,
    handler: async (ctx) => ({ sites: await listGscSites(needGoogle(ctx)) }),
  }),
  tool({
    name: "google_search_performance",
    title: "Google search performance",
    description:
      "Google Search Console clicks, impressions, CTR and average position by query/page/device/country/date. Filter e.g. {dimension:'page', operator:'contains', expression:'/blog/'}; compare_previous adds the prior period per row.",
    input: z.object({
      site: gscSite,
      dimensions: z.array(z.enum(["page", "query", "device", "country", "date", "searchAppearance"])).max(3).default(["query"]),
      days,
      filters: z
        .array(z.object({ dimension: z.enum(["page", "query", "device", "country", "searchAppearance"]), operator: z.enum(["contains", "equals", "notContains", "notEquals", "includingRegex", "excludingRegex"]).default("contains"), expression: z.string() }))
        .optional(),
      search_type: z.enum(["web", "image", "video", "news", "discover"]).default("web"),
      row_limit: z.number().int().min(1).max(5000).default(100),
      compare_previous: z.boolean().default(false),
    }),
    readOnly: true,
    handler: async (ctx, a) => {
      const auth = needGoogle(ctx);
      const r = period(a.days + 2, 2);
      const base = { dimensions: a.dimensions, filters: a.filters, searchType: a.search_type };
      const [rows, totals, prev] = await Promise.all([
        searchAnalytics(auth, a.site, { ...r, ...base, rowLimit: a.row_limit }),
        searchAnalytics(auth, a.site, { ...r, filters: a.filters, searchType: a.search_type }),
        a.compare_previous ? searchAnalytics(auth, a.site, { ...period(a.days * 2 + 2, a.days + 2), ...base, rowLimit: 5000 }) : Promise.resolve(null),
      ]);
      const before = prev && new Map(prev.map((x) => [(x.keys || []).join("|"), x]));
      return {
        range: r,
        totals: totals[0] ?? null,
        rows: rows.map((x) => {
          const p = before?.get((x.keys || []).join("|"));
          return { keys: x.keys, clicks: x.clicks, impressions: x.impressions, ctr: Number(x.ctr.toFixed(4)), position: Number(x.position.toFixed(1)), ...(before ? { prev: p ? { clicks: p.clicks, impressions: p.impressions, position: Number(p.position.toFixed(1)) } : null } : {}) };
        }),
      };
    },
  }),
  tool({
    name: "google_inspect_url",
    title: "Google URL Inspection",
    description: "Google's own view of one URL: indexed or not and why, Google-chosen canonical, last crawl, rich results.",
    input: z.object({ site: gscSite, url: z.string().url() }),
    readOnly: true,
    handler: async (ctx, a) => inspectUrl(needGoogle(ctx), a.site, a.url),
  }),
  tool({
    name: "google_list_sitemaps",
    title: "Google sitemaps",
    description: "Sitemaps submitted in Search Console with errors, warnings and last download.",
    input: z.object({ site: gscSite }),
    readOnly: true,
    handler: async (ctx, a) => ({ sitemaps: await listSitemaps(needGoogle(ctx), a.site) }),
  }),
  tool({
    name: "google_list_ga4_properties",
    title: "GA4 properties",
    description: "Google Analytics 4 properties the connected account can read.",
    input: z.object({}),
    readOnly: true,
    handler: async (ctx) => ({ properties: await listGa4Properties(needGoogle(ctx)) }),
  }),
  tool({
    name: "google_find_properties",
    title: "Find a site's Google properties",
    description: "Given a site URL, find its Search Console property and GA4 property (matched by host). Use the results as site / property in the other google_* tools.",
    input: z.object({ url: z.string().describe("e.g. https://example.com or example.com") }),
    readOnly: true,
    handler: async (ctx, a) => findGoogleProperties(needGoogle(ctx), a.url),
  }),
  tool({
    name: "google_analytics_report",
    title: "GA4 report",
    description: "Run a GA4 report. Tip: dimension 'sessionSource' shows AI referrals (chatgpt.com, perplexity.ai, claude.ai, gemini.google.com).",
    input: z.object({
      property: z.string().describe("properties/123456"),
      dimensions: z.array(z.string()).min(1).max(5).default(["landingPage"]),
      metrics: z.array(z.string()).min(1).max(8).default(["sessions", "engagementRate"]),
      days,
      limit: z.number().int().min(1).max(1000).default(50),
    }),
    readOnly: true,
    handler: async (ctx, a) => {
      const r = period(a.days, 1);
      return { range: r, rows: await runGa4Report(needGoogle(ctx), a.property, { ...r, dimensions: a.dimensions, metrics: a.metrics, limit: a.limit }) };
    },
  }),

  // --- Bing ----------------------------------------------------------------
  tool({
    name: "bing_list_sites",
    title: "Bing sites",
    description: "Sites in the connected Bing Webmaster Tools account.",
    input: z.object({}),
    readOnly: true,
    handler: async (ctx) => ({ sites: await bing.listSites(needBing(ctx)) }),
  }),
  tool({
    name: "bing_search_performance",
    title: "Bing search performance",
    description:
      "Bing (and Copilot / Bing-powered AI search) performance. view: 'queries' (top queries), 'pages' (top pages; URL is in Query), 'traffic' (daily clicks & impressions, last 6 months). Pass page to get its queries, or query to get its pages. Bing refreshes query/page data weekly.",
    input: z.object({
      site: bingSite,
      view: z.enum(["queries", "pages", "traffic"]).default("queries"),
      page: z.string().optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(1000).default(100),
    }),
    readOnly: true,
    handler: async (ctx, a) => {
      const auth = needBing(ctx);
      const rows = a.page
        ? await bing.pageQueries(auth, a.site, a.page)
        : a.query
          ? await bing.queryPages(auth, a.site, a.query)
          : a.view === "traffic"
            ? await bing.trafficStats(auth, a.site)
            : a.view === "pages"
              ? await bing.pageStats(auth, a.site)
              : await bing.queryStats(auth, a.site);
      const sorted = [...(rows as Array<{ Clicks?: number; Date?: string | null }>)].sort((x, y) =>
        a.view === "traffic" && !a.page && !a.query ? String(y.Date).localeCompare(String(x.Date)) : (y.Clicks || 0) - (x.Clicks || 0),
      );
      return { total: rows.length, rows: sorted.slice(0, a.limit) };
    },
  }),
  tool({
    name: "bing_url_info",
    title: "Bing URL info",
    description: "What Bing knows about one URL: HTTP status, discovery and last-crawl dates, inbound anchors, size.",
    input: z.object({ site: bingSite, url: z.string().url() }),
    readOnly: true,
    handler: async (ctx, a) => bing.urlInfo(needBing(ctx), a.site, a.url),
  }),
  tool({
    name: "bing_crawl_health",
    title: "Bing crawl health",
    description: "Bing crawl statistics (daily, ~6 months: crawled pages, errors, blocked by robots, in-index) and the URLs Bing has crawl issues with.",
    input: z.object({ site: bingSite, issues_limit: z.number().int().min(1).max(500).default(50) }),
    readOnly: true,
    handler: async (ctx, a) => {
      const auth = needBing(ctx);
      const [stats, issues] = await Promise.all([bing.crawlStats(auth, a.site), bing.crawlIssues(auth, a.site)]);
      return { latest: stats.at(-1) ?? null, history: stats.slice(-30), issues_total: issues.length, issues: issues.slice(0, a.issues_limit) };
    },
  }),
  tool({
    name: "bing_keyword_research",
    title: "Bing keyword research",
    description: "Bing search volume (impressions, broad-match impressions) for a keyword. country e.g. 'us', language e.g. 'en-US'.",
    input: z.object({ keyword: z.string().min(1), country: z.string().default(""), language: z.string().default("") }),
    readOnly: true,
    handler: async (ctx, a) => ({ stats: await bing.keywordStats(needBing(ctx), a.keyword, a.country, a.language) }),
  }),
  tool({
    name: "bing_submit_urls",
    title: "Submit URLs to Bing",
    description: "Ask Bing to crawl new/updated URLs now (max 500, counts against the site's daily quota — returned).",
    input: z.object({ site: bingSite, urls: z.array(z.string().url()).min(1).max(500) }),
    handler: async (ctx, a) => {
      const auth = needBing(ctx);
      const quota = await bing.submissionQuota(auth, a.site);
      if (quota.DailyQuota < a.urls.length) throw new SeoToolError(`Bing daily quota is ${quota.DailyQuota}; you sent ${a.urls.length} URLs.`);
      await bing.submitUrls(auth, a.site, a.urls);
      return { submitted: a.urls.length, quota_before: quota };
    },
  }),
  tool({
    name: "indexnow_submit",
    title: "IndexNow submit",
    description:
      "Notify Bing, Yandex, Seznam, Naver (IndexNow) that URLs changed — no account needed. Requires https://<host>/<key>.txt containing the key (set INDEXNOW_KEY or `seo-mcp login indexnow <key>`).",
    input: z.object({ urls: z.array(z.string().url()).min(1).max(10_000), key: z.string().optional() }),
    handler: async (ctx, a) => {
      const key = a.key || ctx.indexNowKey;
      if (!key) throw new SeoToolError("No IndexNow key. Generate one (8–128 letters/digits/dashes), host it at https://<host>/<key>.txt, then pass key or run `seo-mcp login indexnow <key>`.");
      const host = new URL(a.urls[0]).host;
      if (a.urls.some((u) => new URL(u).host !== host)) throw new SeoToolError("All URLs must be on the same host.");
      return indexNow({ host, key, urls: a.urls });
    },
  }),

  // --- Crawling & on-page ----------------------------------------------------
  tool({
    name: "crawl_site",
    title: "Crawl a site",
    description:
      `Crawl a site (respects robots.txt, seeds from the sitemap; up to ${MAX_PAGE_CAP} pages, ~5 min max) and report technical SEO + AI-readiness issues grouped by type: broken pages/links, redirects, titles, meta, canonicals, noindex, duplicates, orphans, schema, JS-only content, AI crawler blocking, llms.txt. Pass code to list every page for one issue.`,
    input: z.object({ url: siteUrl, page_cap: z.number().int().min(1).max(MAX_PAGE_CAP).default(DEFAULT_PAGE_CAP), code: z.string().optional(), fresh: z.boolean().default(false) }),
    readOnly: true,
    handler: async (_ctx, a) => {
      const c = await getCrawl(a.url, a.page_cap, a.fresh);
      if (a.code) {
        const hits = c.pages.filter((p) => p.issues.some((i) => i.code === a.code));
        return { code: a.code, total: hits.length, pages: hits.slice(0, 200).map((p) => ({ url: p.url, status: p.status, issues: p.issues.filter((i) => i.code === a.code) })) };
      }
      return {
        pages: c.pages.length,
        complete: c.complete,
        scores: { health: siteHealth(c.site, c.pages), ai_readiness: aiReadiness(c.site, c.pages).score },
        site: c.site,
        status_codes: c.pages.reduce<Record<string, number>>((m, p) => ((m[p.status] = (m[p.status] || 0) + 1), m), {}),
        issues: summarizeIssues(c.pages),
      };
    },
  }),
  tool({
    name: "scan_page",
    title: "Check one page",
    description: "Fetch one URL live and check SEO + AI-search readiness: title/meta/H1/canonical/noindex, schema, word count, question headings, freshness, JS-only rendering, and which AI crawlers may fetch it.",
    input: z.object({ url: z.string().url() }),
    readOnly: true,
    handler: async (_ctx, a) => {
      const [page, robotsRes] = await Promise.all([safeFetch(a.url), safeFetch(new URL("/robots.txt", a.url).toString()).catch(() => null)]);
      const metrics = analyzePage({ url: a.url, status: page.status, html: /html/i.test(page.contentType) ? page.body : "", redirectedTo: page.finalUrl !== a.url ? page.finalUrl : null, xRobotsTag: page.xRobotsTag });
      const robots = parseRobots(robotsRes?.status === 200 ? robotsRes.body : "");
      const u = new URL(page.finalUrl);
      const bots = aiBotAccess(robots, [u.pathname + u.search]);
      const issues = pageIssues(metrics);
      for (const b of bots.filter((x) => !x.allowed && x.purpose !== "training"))
        issues.unshift({ severity: "critical", code: "ai_search_blocked", message: `${b.token} is blocked from this URL — no citations in ${b.surface}` });
      return {
        url: a.url,
        final_url: page.finalUrl,
        status: page.status,
        response_ms: page.ms,
        google_allowed: isAllowed(robots, "Googlebot", u.pathname + u.search),
        ai_bots: bots.map((b) => ({ bot: b.token, purpose: b.purpose, allowed: b.allowed })),
        issues,
        metrics: { ...metrics, internalLinks: metrics.internalLinks.length },
      };
    },
  }),
  tool({
    name: "page_speed",
    title: "PageSpeed / Core Web Vitals",
    description: "Lighthouse scores (performance, SEO, accessibility, best practices) and real-user Core Web Vitals (CrUX: LCP, INP, CLS).",
    input: z.object({ url: z.string().url(), strategy: z.enum(["mobile", "desktop"]).default("mobile") }),
    readOnly: true,
    handler: async (ctx, a) => {
      await assertPublicUrl(a.url);
      return pageSpeed(a.url, a.strategy, ctx.pagespeedKey);
    },
  }),

  // --- AI search -------------------------------------------------------------
  tool({
    name: "ai_readiness",
    title: "AI search readiness",
    description:
      "0–100 score for how well AI answer engines (ChatGPT search, Claude, Perplexity, Google AI Overviews, Copilot) can find, read and quote the site — AI crawler access, JS-only content, structured data, answer-ready structure, freshness/authorship, indexability, llms.txt — with per-factor detail. Crawls the site (or reuses the last crawl).",
    input: z.object({ url: siteUrl, page_cap: z.number().int().min(1).max(MAX_PAGE_CAP).default(100) }),
    readOnly: true,
    handler: async (_ctx, a) => {
      const c = await getCrawl(a.url, a.page_cap);
      return {
        ...aiReadiness(c.site, c.pages),
        pages_checked: c.pages.length,
        ai_bots: c.site.aiBots.map((b) => ({ bot: b.token, owner: b.owner, purpose: b.purpose, allowed: b.allowed, surface: b.surface })),
        llms_txt: c.site.llmsTxt,
      };
    },
  }),
  tool({
    name: "ai_visibility_check",
    title: "AI visibility check",
    pro: true,
    description:
      "(All-Access) Ask an AI search engine (Claude with live web search) each prompt a customer might ask, and report whether the site is mentioned or cited, and which competitor domains are cited instead. Costs one Claude call per prompt (needs ANTHROPIC_API_KEY). Use category-level prompts, not brand-name prompts.",
    input: z.object({ site: siteUrl, prompts: z.array(z.string().min(3).max(400)).min(1).max(10), brand_terms: z.array(z.string()).default([]) }),
    handler: async (ctx, a) => {
      if (!ctx.anthropic) throw new SeoToolError("AI visibility needs ANTHROPIC_API_KEY (or `seo-mcp login anthropic <key>`).");
      const domain = hostOf(a.site.includes("://") ? a.site : `https://${a.site}`);
      const results = await Promise.allSettled(a.prompts.map((p) => checkAiVisibility(p, domain, a.brand_terms, ctx.anthropic)));
      const ok = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      return {
        mention_rate: ok.length ? Math.round((ok.filter((r) => r.mentioned).length / ok.length) * 100) : null,
        citation_rate: ok.length ? Math.round((ok.filter((r) => r.cited).length / ok.length) * 100) : null,
        results: results.map((r, i) =>
          r.status === "fulfilled"
            ? { prompt: a.prompts[i], mentioned: r.value.mentioned, cited: r.value.cited, retrieved_but_not_cited: r.value.retrieved && !r.value.cited, competitors: r.value.competitors, cited_urls: r.value.citedUrls.slice(0, 8) }
            : { prompt: a.prompts[i], error: r.reason instanceof Error ? r.reason.message : String(r.reason) },
        ),
      };
    },
  }),

  // --- Everything ------------------------------------------------------------
  tool({
    name: "seo_audit",
    title: "Full SEO + AI-search audit",
    pro: true,
    description:
      "(All-Access) One prioritized audit combining every connected source: site crawl, Google Search Console + GA4, Bing Webmaster, and optional AI-visibility prompts. Returns scores, findings and a ranked action plan (create / improve / prune / consolidate / redirect) with the exact fix for each.",
    input: z.object({
      url: siteUrl,
      gsc_site: z.string().optional().describe("Search Console property (enables Google data)"),
      ga4_property: z.string().optional(),
      bing_site: z.string().optional().describe("Bing site URL (enables Bing data)"),
      prompts: z.array(z.string()).max(10).default([]).describe("Optional AI-visibility prompts (cost one Claude call each)"),
      brand_terms: z.array(z.string()).default([]),
      page_cap: z.number().int().min(1).max(MAX_PAGE_CAP).default(DEFAULT_PAGE_CAP),
    }),
    readOnly: true,
    handler: async (ctx, a) => {
      const [crawl, google, bingData, visibility] = await Promise.all([
        getCrawl(a.url, a.page_cap),
        a.gsc_site ? collectGoogleData(needGoogle(ctx), a.gsc_site, a.ga4_property) : Promise.resolve(null),
        a.bing_site ? collectBingData(needBing(ctx), a.bing_site) : Promise.resolve(null),
        a.prompts.length && ctx.anthropic
          ? Promise.allSettled(a.prompts.map((p) => checkAiVisibility(p, hostOf(a.url.includes("://") ? a.url : `https://${a.url}`), a.brand_terms, ctx.anthropic)))
          : Promise.resolve([]),
      ]);
      const vis = visibility.flatMap((r) => (r.status === "fulfilled" ? [{ prompt: r.value.prompt, mentioned: r.value.mentioned, cited: r.value.cited, competitors: r.value.competitors }] : []));
      const r = await runAudit({ site: a.gsc_site || a.url, google, bing: bingData, crawl: { site: crawl.site, pages: crawl.pages }, visibility: vis, anthropic: ctx.anthropic });
      return { summary: r.summary, scores: r.scores, metrics: r.metrics, sources: r.sources, actions: r.actions, findings: r.findings.slice(0, 60) };
    },
  }),
];
