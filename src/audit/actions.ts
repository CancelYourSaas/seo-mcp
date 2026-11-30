import type { TipAction, TipActionType } from "../types.ts";
import type { AuditBundle, ScoredFinding } from "./score.ts";
import { siteHostFromGsc } from "./metrics.ts";

type GscRow = {
  keys?: string[];
  clicks?: number;
  impressions?: number;
  ctr?: number;
  position?: number;
};

type GaRow = {
  landingPage?: string;
  sessions?: number;
  engagementRate?: number;
};

export type ActionPlannerInput = {
  site: string;
  findings: ScoredFinding[];
  gscCurrent?: GscRow[];
  gscQueries?: GscRow[];
  /** keys: [query, page] */
  gscQueryPages?: GscRow[];
  gaLandingPages?: GaRow[];
};

const STOP = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "for",
  "to",
  "of",
  "in",
  "on",
  "at",
  "med",
  "och",
  "för",
  "att",
  "som",
  "av",
  "på",
  "i",
  "en",
  "ett",
  "den",
  "det",
  "de",
]);

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9åäö]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP.has(t));
}

function pathTokens(url: string): string[] {
  try {
    const u = url.startsWith("http") ? new URL(url) : null;
    const path = u ? u.pathname : url;
    return tokens(path.replace(/[/_-]+/g, " "));
  } catch {
    return tokens(url);
  }
}

function overlapRatio(queryToks: string[], pageToks: string[]): number {
  if (queryToks.length === 0) return 0;
  const pageSet = new Set(pageToks);
  let hit = 0;
  for (const t of queryToks) {
    if (pageSet.has(t) || [...pageSet].some((p) => p.includes(t) || t.includes(p))) {
      hit += 1;
    }
  }
  return hit / queryToks.length;
}

function effortFromImpressions(imps: number): "S" | "M" | "L" {
  if (imps >= 200) return "M";
  if (imps >= 50) return "S";
  return "L";
}

function groupFromAction(
  action: TipActionType,
  severity: TipAction["severity"],
): TipAction["group"] {
  if (action === "create" || action === "improve") {
    return severity === "critical" ? "quick_wins" : "this_week";
  }
  if (action === "redirect" || action === "prune") {
    return severity === "critical" ? "quick_wins" : "structural";
  }
  return "structural";
}

function pushUnique(
  out: TipAction[],
  seen: Set<string>,
  action: TipAction,
) {
  const key = `${action.action}|${action.problem}|${action.url || ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push(action);
}

/** Ranked, concrete SEO actions from live GSC/GA signals. */
export function planSeoActions(input: ActionPlannerInput): TipAction[] {
  const actions: TipAction[] = [];
  const seen = new Set<string>();
  const site = input.site.replace(/\/$/, "");

  // Map query → best page rows
  const byQuery = new Map<string, GscRow[]>();
  for (const row of input.gscQueryPages || []) {
    const query = row.keys?.[0];
    if (!query) continue;
    const list = byQuery.get(query) || [];
    list.push(row);
    byQuery.set(query, list);
  }
  for (const [, list] of byQuery) {
    list.sort((a, b) => (b.impressions || 0) - (a.impressions || 0));
  }

  // --- CREATE: demand without a matching page ---
  const createCandidates: Array<{
    query: string;
    impressions: number;
    position: number;
    clicks: number;
    bestPage?: string;
    overlap: number;
  }> = [];

  for (const row of input.gscQueries || []) {
    const query = row.keys?.[0];
    if (!query) continue;
    const impressions = row.impressions || 0;
    const position = row.position || 0;
    const clicks = row.clicks || 0;
    if (impressions < 25 || position <= 0 || position > 20) continue;

    const qToks = tokens(query);
    if (qToks.length < 1) continue;

    const pages = byQuery.get(query) || [];
    const best = pages[0];
    const bestPage = best?.keys?.[1];
    const overlap = bestPage
      ? overlapRatio(qToks, pathTokens(bestPage))
      : 0;

    // No dedicated page, or ranking via a loosely related URL
    if (!bestPage || overlap < 0.45 || (best.impressions || 0) < impressions * 0.35) {
      createCandidates.push({
        query,
        impressions,
        position,
        clicks,
        bestPage,
        overlap,
      });
    }
  }

  createCandidates
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 5)
    .forEach((c) => {
      const severity: TipAction["severity"] =
        c.impressions >= 80 && c.position <= 12 ? "critical" : "warning";
      pushUnique(actions, seen, {
        action: "create",
        problem: `Create a page for “${c.query}”`,
        evidence: `${c.impressions} impressions at avg position ${c.position.toFixed(1)}, only ${c.clicks} clicks${
          c.bestPage
            ? ` — currently leaking via ${c.bestPage} (weak match)`
            : " — no clear landing page in Search Console"
        }`,
        fix: `Publish a dedicated URL whose title, H1, and intro answer “${c.query}” directly. Add it to the sitemap and link from your closest hub page.`,
        effort: effortFromImpressions(c.impressions),
        group: groupFromAction("create", severity),
        severity,
        url: c.bestPage || undefined,
      });
    });

  // --- PRUNE / REDIRECT: pages that get shown but don't convert ---
  const pageImps = (input.gscCurrent || [])
    .map((r) => r.impressions || 0)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const medianImps =
    pageImps.length > 0 ? pageImps[Math.floor(pageImps.length / 2)] : 40;

  for (const row of input.gscCurrent || []) {
    const url = row.keys?.[0];
    if (!url) continue;
    const impressions = row.impressions || 0;
    const clicks = row.clicks || 0;
    const ctr = row.ctr || 0;
    const position = row.position || 0;

    // Dead weight: visible in SERP, almost never clicked, buried
    if (impressions >= Math.max(40, medianImps * 0.7) && clicks <= 1 && position >= 25) {
      pushUnique(actions, seen, {
        action: "prune",
        problem: `This page is hurting more than helping`,
        evidence: `${impressions} impressions, ${clicks} clicks, position ${position.toFixed(1)} — Google shows it, users ignore it`,
        fix: "Either rewrite it to match a real search intent, noindex it, or 301 redirect to a stronger page covering the same topic.",
        effort: "M",
        group: "structural",
        severity: "warning",
        url,
      });
    } else if (
      impressions >= Math.max(60, medianImps) &&
      ctr > 0 &&
      ctr < 0.008 &&
      position > 0 &&
      position <= 20
    ) {
      pushUnique(actions, seen, {
        action: "improve",
        problem: `Page ranks but title/snippet isn’t earning clicks`,
        evidence: `${impressions} impressions, CTR ${(ctr * 100).toFixed(1)}% at position ${position.toFixed(1)}`,
        fix: "Rewrite title + meta description around the primary query; lead with the benefit and a clear differentiator.",
        effort: "S",
        group: "quick_wins",
        severity: "warning",
        url,
      });
    }
  }

  // GA: engagement disasters on site-scoped landings
  for (const ga of input.gaLandingPages || []) {
    const path = ga.landingPage;
    if (!path || path === "(not set)") continue;
    const sessions = ga.sessions || 0;
    const eng = ga.engagementRate || 0;
    if (sessions < 25 || eng >= 0.25) continue;
    const full =
      path.startsWith("http") ? path : `${site}${path.startsWith("/") ? path : `/${path}`}`;
    pushUnique(actions, seen, {
      action: "prune",
      problem: `Landing page wastes traffic (${sessions} sessions, ${(eng * 100).toFixed(0)}% engaged)`,
      evidence: "People land here and bounce — weak for SEO signals and conversions",
      fix: "Fix the promise mismatch (title vs content), improve above-the-fold answer, or redirect to a page that actually converts.",
      effort: "M",
      group: "this_week",
      severity: sessions >= 50 ? "critical" : "warning",
      url: full.replace(/\/$/, ""),
    });
  }

  // --- CONSOLIDATE: thin sibling location/category pages ---
  const thinBuckets = new Map<string, Array<{ url: string; impressions: number }>>();
  for (const row of input.gscCurrent || []) {
    const url = row.keys?.[0];
    if (!url) continue;
    let path = url;
    try {
      path = new URL(url).pathname;
    } catch {
      /* keep */
    }
    const parts = path.split("/").filter(Boolean);
    if (parts.length < 2) continue;
    // e.g. /stader/malmo/foo → bucket stader/malmo
    const bucket = parts.slice(0, Math.min(2, parts.length)).join("/");
    const impressions = row.impressions || 0;
    if (impressions > 25) continue;
    const list = thinBuckets.get(bucket) || [];
    list.push({ url, impressions });
    thinBuckets.set(bucket, list);
  }
  const thinClusters = [...thinBuckets.entries()]
    .filter(([, pages]) => pages.length >= 4)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 2);

  for (const [bucket, pages] of thinClusters) {
    const totalImps = pages.reduce((s, p) => s + p.impressions, 0);
    pushUnique(actions, seen, {
      action: "consolidate",
      problem: `${pages.length} thin “/${bucket}/…” pages aren’t earning traffic`,
      evidence: `Together only ~${totalImps} impressions — likely cannibalizing or diluting topical strength`,
      fix: `Merge the weakest into one strong hub under /${bucket}/ (or the parent), 301 the rest, and keep only pages with unique intent.`,
      effort: "L",
      group: "structural",
      severity: "info",
      url: pages.sort((a, b) => b.impressions - a.impressions)[0]?.url,
    });
  }

  // --- IMPROVE from scored findings (drops, 404, device, queries) ---
  const sortedFindings = [...input.findings].sort((a, b) => {
    const rank = { critical: 0, warning: 1, info: 2 };
    return rank[a.severity] - rank[b.severity];
  });

  for (const f of sortedFindings) {
    if (actions.length >= 14) break;
    const m = f.metric_json || {};

    if (f.category === "404") {
      pushUnique(actions, seen, {
        action: "redirect",
        problem: f.title,
        evidence: f.url ? `Still attracting visits: ${f.url}` : "Broken URL still in the index",
        fix: "301 redirect to the closest live equivalent, or restore the page. Then request indexing.",
        effort: "S",
        group: "quick_wins",
        severity: f.severity,
        url: f.url || undefined,
      });
      continue;
    }

    if (f.category === "rankings" && f.url) {
      pushUnique(actions, seen, {
        action: "improve",
        problem: f.title,
        evidence: "Position or CTR slipped vs the prior period",
        fix: "Refresh the page for current intent: tighten title/H1, add missing sections competitors cover, and add 2–3 internal links from stronger pages.",
        effort: "M",
        group: groupFromAction("improve", f.severity),
        severity: f.severity,
        url: f.url,
      });
      continue;
    }

    if (f.category === "queries") {
      const query = String(m.query || "");
      // Skip if we already have a create action for this query
      if (query && [...seen].some((k) => k.includes(query))) continue;
      const isStriking = /striking distance/i.test(f.title);
      pushUnique(actions, seen, {
        action: isStriking ? "improve" : "improve",
        problem: isStriking
          ? `Push “${query}” into the top 3`
          : f.title,
        evidence: query
          ? `${m.impressions || "?"} impressions · pos ${Number(m.position || 0).toFixed(1)}`
          : f.category,
        fix: isStriking
          ? `Strengthen the best existing page for “${query}”: expand the answer, add FAQ/schema if useful, and earn one more internal link from a high-authority page.`
          : `Improve title/meta and on-page match for “${query}” so the snippet earns the click.`,
        effort: "M",
        group: "this_week",
        severity: f.severity,
        url: f.url || undefined,
      });
      continue;
    }

    if (f.category === "device") {
      pushUnique(actions, seen, {
        action: "improve",
        problem: f.title,
        evidence: "Mobile vs desktop gap in Search Console",
        fix: "Prioritize mobile layout, LCP, and tap targets on your top landing pages; check titles aren’t truncated on small screens.",
        effort: "L",
        group: "structural",
        severity: f.severity,
      });
      continue;
    }

    if (f.category === "content_gap") {
      const query = String(m.query || f.title);
      pushUnique(actions, seen, {
        action: "create",
        problem: f.title,
        evidence: String(m.detail || "Search demand without a matching page"),
        fix: `Create a focused page for this query and link it from your main navigation or hub.`,
        effort: "M",
        group: "this_week",
        severity: f.severity,
        url: typeof m.bestPage === "string" ? m.bestPage : undefined,
      });
      continue;
    }

    if (f.category === "waste") {
      pushUnique(actions, seen, {
        action: "prune",
        problem: f.title,
        evidence: String(m.detail || "Low-value URL in the index"),
        fix: "Noindex, rewrite for a real intent, or redirect to a stronger page.",
        effort: "M",
        group: "structural",
        severity: f.severity,
        url: f.url || undefined,
      });
    }
  }

  // Rank: create/critical first, then by severity, prefer high-impact groups
  const sev = { critical: 0, warning: 1, info: 2 };
  const actRank: Record<TipActionType, number> = {
    create: 0,
    redirect: 1,
    improve: 2,
    prune: 3,
    consolidate: 4,
  };
  return actions
    .sort((a, b) => {
      const sa = sev[a.severity || "info"];
      const sb = sev[b.severity || "info"];
      if (sa !== sb) return sa - sb;
      return (actRank[a.action || "improve"] || 9) - (actRank[b.action || "improve"] || 9);
    })
    .slice(0, 12);
}

export function summarizeActions(actions: TipAction[], site: string): string {
  const creates = actions.filter((a) => a.action === "create").length;
  const prunes = actions.filter((a) => a.action === "prune" || a.action === "consolidate").length;
  const improves = actions.filter((a) => a.action === "improve" || a.action === "redirect").length;
  const host = siteHostFromGsc(site) || site;

  if (actions.length === 0) {
    return `I checked ${host} — nothing urgent today. Keep publishing and I’ll flag the next opportunity.`;
  }

  const parts: string[] = [];
  if (creates) {
    parts.push(
      `${creates} page${creates === 1 ? "" : "s"} you should create (search demand without a clear landing)`,
    );
  }
  if (improves) {
    parts.push(`${improves} fix${improves === 1 ? "" : "es"} to existing pages`);
  }
  if (prunes) {
    parts.push(
      `${prunes} URL${prunes === 1 ? "" : "s"} that look thin or harmful — prune, merge, or redirect`,
    );
  }
  return `Here’s how I’d optimize ${host} next: ${parts.join("; ")}. I ranked everything by likely traffic impact — start at the top.`;
}

/** Compact brief for the AI model (not the raw audit dump). */
export function buildOptimizationBrief(
  bundle: AuditBundle,
  planned: TipAction[],
): Record<string, unknown> {
  return {
    goal: "Maximize organic + AI-search performance: create missing pages, improve winners, remove/redirect pages that waste crawl, and get cited in AI answers.",
    site: bundle.site,
    audit_date: bundle.audit_date,
    finding_counts: {
      total: bundle.findings.length,
      critical: bundle.findings.filter((f) => f.severity === "critical").length,
      warning: bundle.findings.filter((f) => f.severity === "warning").length,
    },
    heuristic_actions: planned,
    ai_search: bundle.ai ?? null,
    top_findings: bundle.findings.slice(0, 30).map((f) => ({
      severity: f.severity,
      category: f.category,
      title: f.title,
      url: f.url,
      metrics: f.metric_json,
    })),
  };
}
