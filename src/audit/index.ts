/**
 * Stateless audit: combine whatever sources the caller has (Google, Bing, a crawl, AI visibility results)
 * into scores, findings and a ranked action plan. Persistence/diffing/alerting is the host's job.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { BingAuth } from "../bing.ts";
import { bing } from "../bing.ts";
import { listSitemaps, runGa4Report, searchAnalytics, type GscRow } from "../google/api.ts";
import { aiReadiness, siteHealth } from "../geo/readiness.ts";
import type { SiteChecks } from "../scan/site.ts";
import type { GoogleAuth, ScanPage, TipAction } from "../types.ts";
import { buildChartMetrics } from "./metrics.ts";
import { scoreAudit, type ScoredFinding } from "./score.ts";
import { aiVisibilityFindings, scanFindings } from "./technical.ts";
import { generateTips } from "./tips.ts";

export function isoDate(d: Date) {
  return d.toISOString().slice(0, 10);
}

/** Date window ending `daysAgoEnd` days ago. GSC data lags ~2 days. */
export function period(daysAgoStart: number, daysAgoEnd: number) {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - daysAgoEnd);
  const start = new Date();
  start.setUTCDate(start.getUTCDate() - daysAgoStart);
  return { startDate: isoDate(start), endDate: isoDate(end) };
}

/** Identity of a finding across audits: numbers in titles ("— 3 pages", "now 12.1") change daily. */
export function findingKey(f: { category: string; url?: string | null; title: string }) {
  return `${f.category}|${f.url || ""}|${f.title.replace(/\d+([.,]\d+)?/g, "#")}`;
}

export type GoogleData = Awaited<ReturnType<typeof collectGoogleData>>;

export async function collectGoogleData(auth: GoogleAuth, site: string, ga4PropertyId?: string | null) {
  const current = period(30, 2);
  const prior = period(58, 30);
  const q = (dims: Array<"page" | "query" | "device">, range = current, rowLimit = 250) =>
    searchAnalytics(auth, site, { ...range, dimensions: dims, rowLimit });
  const [totalsRows, gscCurrent, gscPrior, gscQueries, gscQueryPages, gscDevices, sitemaps, ga] = await Promise.all([
    searchAnalytics(auth, site, { ...current, dimensions: [] }),
    q(["page"]),
    q(["page"], prior),
    q(["query"], current, 200),
    q(["query", "page"], current, 500),
    q(["device"], current, 10),
    listSitemaps(auth, site).catch(() => []),
    ga4PropertyId
      ? runGa4Report(auth, ga4PropertyId, { ...current, dimensions: ["landingPage"], metrics: ["sessions", "engagementRate"], limit: 250 }).catch(() => [])
      : Promise.resolve([]),
  ]);
  return {
    totals: totalsRows[0] as GscRow | undefined,
    gscCurrent,
    gscPrior,
    gscQueries,
    gscQueryPages,
    gscDevices,
    sitemaps,
    gaLandingPages: ga.map((r) => ({ landingPage: String(r.landingPage), sessions: Number(r.sessions), engagementRate: Number(r.engagementRate) })),
  };
}

export type BingData = Awaited<ReturnType<typeof collectBingData>>;

/** Bing: last-28-day clicks/impressions + URLs Bing has crawl problems with. */
export async function collectBingData(auth: BingAuth, siteUrl: string) {
  const [traffic, issues] = await Promise.all([bing.trafficStats(auth, siteUrl), bing.crawlIssues(auth, siteUrl).catch(() => [])]);
  const since = Date.now() - 28 * 86_400_000;
  const recent = traffic.filter((t) => t.Date && Date.parse(t.Date) >= since);
  return {
    clicks28d: recent.reduce((s, t) => s + (t.Clicks || 0), 0),
    impressions28d: recent.reduce((s, t) => s + (t.Impressions || 0), 0),
    crawlIssues: issues,
  };
}

function bingFindings(b: BingData): ScoredFinding[] {
  const broken = b.crawlIssues.filter((i) => i.HttpCode >= 400);
  if (!broken.length) return [];
  return [
    {
      severity: broken.length > 10 ? "critical" : "warning",
      category: "bing",
      url: broken.length === 1 ? broken[0].Url : null,
      title: `Bing reports crawl errors on ${broken.length} URL${broken.length === 1 ? "" : "s"}`,
      metric_json: { code: "bing_crawl_errors", sample: broken.slice(0, 10).map((i) => ({ url: i.Url, http: i.HttpCode })) },
    },
  ];
}

export type AuditInput = {
  /** GSC property or site URL — used for scoping and messages. */
  site: string;
  google?: GoogleData | null;
  bing?: BingData | null;
  crawl?: { site: Omit<SiteChecks, "issues"> & { issues: SiteChecks["issues"] }; pages: ScanPage[] } | null;
  /** Latest AI-visibility result per tracked prompt. */
  visibility?: Array<{ prompt: string; mentioned: boolean; cited: boolean; competitors: string[] }>;
  /** Claude client to write the action plan; omitted → ANTHROPIC_API_KEY from env if set, else heuristic. */
  anthropic?: Anthropic | null;
};

export async function runAudit(input: AuditInput) {
  const { google, bing: bingData, crawl } = input;
  const bundle = scoreAudit({
    site: input.site,
    sitemaps: google?.sitemaps.map((s) => ({ path: s.path, errors: s.errors, warnings: s.warnings, lastDownloaded: s.lastDownloaded })) || [],
    gscCurrent: google?.gscCurrent || [],
    gscPrior: google?.gscPrior || [],
    gscQueries: google?.gscQueries || [],
    gscQueryPages: google?.gscQueryPages || [],
    gscDevices: google?.gscDevices || [],
    gaLandingPages: google?.gaLandingPages || [],
  });
  if (!bundle.site) bundle.site = input.site;
  if (crawl) bundle.findings.push(...scanFindings(crawl.site.issues, crawl.pages));
  if (bingData) bundle.findings.push(...bingFindings(bingData));
  const visibility = input.visibility || [];
  bundle.findings.push(...aiVisibilityFindings(visibility));

  const readiness = crawl ? aiReadiness(crawl.site, crawl.pages) : null;
  const n = visibility.length;
  const rate = (k: "mentioned" | "cited") => (n ? Math.round((visibility.filter((v) => v[k]).length / n) * 100) : null);
  bundle.ai = {
    readiness,
    visibility: { mentionRate: rate("mentioned"), citationRate: rate("cited"), prompts: visibility },
    crawlers: crawl?.site.aiBots.map((b) => ({ bot: b.token, purpose: b.purpose, allowed: b.allowed })),
    llmsTxt: crawl?.site.llmsTxt,
  };

  const tips = await generateTips(bundle, { client: input.anthropic });
  const charts = buildChartMetrics({
    site: input.site,
    gscCurrent: google?.gscCurrent || [],
    gaLandingPages: google?.gaLandingPages || [],
    findings: bundle.findings,
  });
  if (google?.totals) {
    charts.totals.clicks = google.totals.clicks;
    charts.totals.impressions = google.totals.impressions;
    charts.totals.avgPosition = Number(google.totals.position.toFixed(1));
    charts.totals.avgCtr = google.totals.ctr;
  }
  const scores = {
    health_score: crawl ? siteHealth(crawl.site, crawl.pages) : null,
    ai_readiness: readiness?.score ?? null,
    ai_mention_rate: rate("mentioned"),
    ai_citation_rate: rate("cited"),
  };
  const metrics: Record<string, number | null | undefined> = {
    ...scores,
    gsc_clicks_28d: google?.totals?.clicks,
    gsc_impressions_28d: google?.totals?.impressions,
    gsc_avg_position: google?.totals?.position,
    gsc_ctr: google?.totals?.ctr,
    ga_sessions_28d: google ? charts.totals.sessions : undefined,
    bing_clicks_28d: bingData?.clicks28d,
    bing_impressions_28d: bingData?.impressions28d,
    findings_critical: bundle.findings.filter((f) => f.severity === "critical").length,
    findings_warning: bundle.findings.filter((f) => f.severity === "warning").length,
  };
  return {
    summary: tips.summary_md,
    provider: tips.provider,
    actions: tips.actions as TipAction[],
    findings: bundle.findings,
    scores,
    metrics,
    charts,
    ai: bundle.ai,
    sources: {
      searchConsole: Boolean(google),
      analytics: Boolean(google?.gaLandingPages.length),
      bing: Boolean(bingData),
      crawlPages: crawl?.pages.length ?? 0,
      aiPrompts: n,
    },
  };
}
