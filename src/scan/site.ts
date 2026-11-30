import { aiBotAccess, type BotAccess } from "../geo/bots.ts";
import type { PageIssue } from "../types.ts";
import { safeFetch } from "./fetch.ts";
import { parseRobots, type Robots } from "./robots.ts";

export type SiteChecks = {
  origin: string;
  https: boolean;
  robots: { found: boolean; status: number | null; sitemaps: string[] };
  sitemap: { urls: number; sources: string[]; sampleUrls: string[] };
  llmsTxt: { found: boolean; bytes: number; hasTitle: boolean; links: number };
  aiBots: BotAccess[];
  issues: PageIssue[];
};

function extractLocs(xml: string) {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
}

async function tryFetch(url: string) {
  try {
    return await safeFetch(url, { timeoutMs: 10_000, accept: "*/*" });
  } catch {
    return null;
  }
}

/** Expands sitemap indexes one level (max 10 children) and caps total URLs. */
async function readSitemaps(candidates: string[], cap: number, deadline: number) {
  const urls = new Set<string>();
  const sources: string[] = [];
  for (const sm of candidates.slice(0, 5)) {
    if (Date.now() > deadline) break;
    const r = await tryFetch(sm);
    if (!r || r.status !== 200 || !/<(urlset|sitemapindex)/i.test(r.body)) continue;
    sources.push(sm);
    if (/<sitemapindex/i.test(r.body)) {
      for (const child of extractLocs(r.body).slice(0, 10)) {
        if (Date.now() > deadline) break;
        const c = await tryFetch(child);
        if (c?.status === 200) extractLocs(c.body).forEach((u) => urls.size < cap && urls.add(u));
        if (urls.size >= cap) break;
      }
    } else extractLocs(r.body).forEach((u) => urls.size < cap && urls.add(u));
    if (urls.size >= cap) break;
  }
  return { urls: [...urls], sources };
}

export async function runSiteChecks(rootUrl: string, sitemapCap = 2000, deadline = Date.now() + 30_000): Promise<{ checks: SiteChecks; robots: Robots; sitemapUrls: string[] }> {
  const origin = new URL(rootUrl).origin;
  const issues: PageIssue[] = [];
  const add = (severity: PageIssue["severity"], code: string, message: string) => issues.push({ severity, code, message });

  const [robotsRes, llmsRes, httpRes] = await Promise.all([
    tryFetch(`${origin}/robots.txt`),
    tryFetch(`${origin}/llms.txt`),
    origin.startsWith("https:") ? tryFetch(origin.replace("https:", "http:")) : Promise.resolve(null),
  ]);

  const robotsOk = robotsRes?.status === 200 && !/<html/i.test(robotsRes.body);
  const robots = parseRobots(robotsOk ? robotsRes!.body : "");
  if (!robotsOk) add("info", "robots_missing", "No robots.txt found");

  const smCandidates = robots.sitemaps.length ? robots.sitemaps : [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`];
  const sm = await readSitemaps(smCandidates, sitemapCap, deadline);
  if (!sm.sources.length) add("warning", "sitemap_missing", "No XML sitemap found (robots.txt or /sitemap.xml)");
  else if (!robots.sitemaps.length) add("info", "sitemap_not_in_robots", "Sitemap exists but isn't listed in robots.txt");

  const llmsOk = llmsRes?.status === 200 && !/<html/i.test(llmsRes.body.slice(0, 500));
  const llms = {
    found: Boolean(llmsOk),
    bytes: llmsOk ? llmsRes!.body.length : 0,
    hasTitle: llmsOk ? /^#\s+\S/m.test(llmsRes!.body) : false,
    links: llmsOk ? (llmsRes!.body.match(/\]\(https?:\/\//g) || []).length : 0,
  };
  if (!llms.found) add("info", "llms_txt_missing", "No /llms.txt — an optional curated map of your key pages for LLMs");
  else if (!llms.hasTitle) add("info", "llms_txt_invalid", "llms.txt should start with an H1 (# Site name)");

  const aiBots = aiBotAccess(robots);
  for (const b of aiBots) {
    if (b.allowed) continue;
    if (b.purpose === "training") {
      add("info", "ai_training_blocked", `${b.token} (${b.surface}) is blocked — fine if intentional`);
    } else {
      add("critical", "ai_search_blocked", `${b.token} is blocked by robots.txt — you can't be cited in ${b.surface}`);
    }
  }

  const https = origin.startsWith("https:");
  if (!https) add("warning", "no_https", "Site is not served over HTTPS");
  else if (httpRes && !httpRes.finalUrl.startsWith("https:")) add("warning", "http_not_redirected", "http:// does not redirect to https://");

  return {
    robots,
    sitemapUrls: sm.urls,
    checks: {
      origin,
      https,
      robots: { found: Boolean(robotsOk), status: robotsRes?.status ?? null, sitemaps: robots.sitemaps },
      sitemap: { urls: sm.urls.length, sources: sm.sources, sampleUrls: sm.urls.slice(0, 5) },
      llmsTxt: llms,
      aiBots,
      issues,
    },
  };
}
