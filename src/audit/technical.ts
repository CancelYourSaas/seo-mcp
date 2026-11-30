import type { PageIssue, ScanPage, TipAction } from "../types.ts";
import type { ScoredFinding } from "./score.ts";

/** How to fix each scanner issue code. Group/effort drive ranking in the action list. */
const FIX: Record<string, { fix: string; effort: TipAction["effort"]; action: NonNullable<TipAction["action"]> }> = {
  ai_search_blocked: { fix: "Allow this bot in robots.txt (remove its Disallow or add `User-agent: <bot>` + `Allow: /`).", effort: "S", action: "improve" },
  ai_js_only: { fix: "Server-render (SSR/SSG) the main content so it is in the initial HTML; AI crawlers do not run JavaScript.", effort: "L", action: "improve" },
  ai_no_schema: { fix: "Add JSON-LD: Organization + WebSite on the homepage, Article/Product/FAQPage/BreadcrumbList on inner pages.", effort: "M", action: "improve" },
  ai_not_answer_ready: { fix: "Add question-style H2s that match real queries, answer each in the first 1–2 sentences, use lists/tables for comparisons.", effort: "M", action: "improve" },
  ai_no_freshness: { fix: "Show a visible 'Updated' date and add datePublished/dateModified to the Article JSON-LD.", effort: "S", action: "improve" },
  llms_txt_missing: { fix: "Publish /llms.txt: an H1 with the site name, a one-line summary, then markdown links to your key pages.", effort: "S", action: "create" },
  llms_txt_invalid: { fix: "Start llms.txt with `# Site name`, then a `> summary` line and sections of markdown links.", effort: "S", action: "improve" },
  http_4xx: { fix: "Restore the page or 301-redirect it to the closest live URL, then update internal links.", effort: "S", action: "redirect" },
  http_5xx: { fix: "Fix the server error; check logs for this URL.", effort: "M", action: "improve" },
  broken_internal_link: { fix: "Update internal links to point at a live URL (or redirect the dead one).", effort: "S", action: "redirect" },
  fetch_failed: { fix: "Check the URL loads for bots (timeouts, firewall/WAF blocking, DNS).", effort: "M", action: "improve" },
  redirect_chain: { fix: "Point links and redirects straight at the final URL (one hop).", effort: "S", action: "redirect" },
  title_missing: { fix: "Add a unique, descriptive <title> (50–60 chars) with the main query first.", effort: "S", action: "improve" },
  title_duplicate: { fix: "Rewrite titles so each page targets its own query; consolidate pages that truly duplicate each other.", effort: "M", action: "consolidate" },
  title_short: { fix: "Expand the title to describe the page and include the primary query.", effort: "S", action: "improve" },
  meta_description_missing: { fix: "Write a 140–155 char description that answers the query and sells the click.", effort: "S", action: "improve" },
  description_duplicate: { fix: "Write unique meta descriptions per page.", effort: "S", action: "improve" },
  h1_missing: { fix: "Add one H1 that states the page topic.", effort: "S", action: "improve" },
  noindex: { fix: "If this page should rank or be cited, remove noindex; otherwise keep it out of the sitemap.", effort: "S", action: "improve" },
  sitemap_noindex: { fix: "Remove noindexed URLs from the sitemap (or drop the noindex).", effort: "S", action: "prune" },
  orphan: { fix: "Link to this page from relevant pages/navigation, or remove it from the sitemap if it shouldn't exist.", effort: "S", action: "improve" },
  sitemap_missing: { fix: "Generate an XML sitemap, reference it in robots.txt and submit it in Search Console.", effort: "S", action: "create" },
  sitemap_not_in_robots: { fix: "Add `Sitemap: https://…/sitemap.xml` to robots.txt.", effort: "S", action: "improve" },
  no_https: { fix: "Serve the site over HTTPS and 301 http → https.", effort: "M", action: "redirect" },
  http_not_redirected: { fix: "301-redirect every http:// URL to https://.", effort: "S", action: "redirect" },
  jsonld_invalid: { fix: "Fix the JSON-LD syntax (validate at validator.schema.org).", effort: "S", action: "improve" },
  bing_crawl_errors: { fix: "Open Bing Webmaster Tools → Crawl issues; fix or 301 the failing URLs, then resubmit them (submit_bing_urls).", effort: "S", action: "redirect" },
  html_heavy: { fix: "Cut HTML weight: inline data, huge inline SVGs, hydration payloads.", effort: "M", action: "improve" },
};

const SKIP_CODES = new Set(["redirected", "ai_training_blocked"]);

function category(code: string) {
  return code.startsWith("ai_") || code.startsWith("llms_") ? "ai_readiness" : "crawl";
}

/** Group page + site issues by code into findings (one per code, with counts + sample URLs). */
export function scanFindings(siteIssues: PageIssue[], pages: ScanPage[]): ScoredFinding[] {
  const groups = new Map<string, { issue: PageIssue; urls: string[] }>();
  for (const p of pages) {
    for (const i of p.issues) {
      if (SKIP_CODES.has(i.code)) continue;
      const g = groups.get(i.code) || { issue: i, urls: [] };
      g.urls.push(p.url);
      groups.set(i.code, g);
    }
  }
  const out: ScoredFinding[] = siteIssues
    .filter((i) => !SKIP_CODES.has(i.code))
    .map((i) => ({ severity: i.severity, category: category(i.code), url: null, title: i.message, metric_json: { code: i.code } }));
  for (const [code, g] of groups) {
    const n = g.urls.length;
    out.push({
      severity: g.issue.severity,
      category: category(code),
      url: n === 1 ? g.urls[0] : null,
      title: n === 1 ? g.issue.message : `${g.issue.message} — ${n} pages`,
      metric_json: { code, pages: n, sample: g.urls.slice(0, 10) },
    });
  }
  return out;
}

export function aiVisibilityFindings(
  latest: Array<{ prompt: string; mentioned: boolean; cited: boolean; competitors: string[] }>,
): ScoredFinding[] {
  return latest
    .filter((c) => !c.cited)
    .map((c) => ({
      severity: c.competitors.length ? ("warning" as const) : ("info" as const),
      category: "ai_visibility",
      url: null,
      title: c.mentioned
        ? `Mentioned but not cited for "${c.prompt}"`
        : `Not in AI answers for "${c.prompt}"${c.competitors.length ? ` — ${c.competitors.slice(0, 3).join(", ")} cited instead` : ""}`,
      metric_json: { code: "ai_not_cited", prompt: c.prompt, competitors: c.competitors, mentioned: c.mentioned },
    }));
}

/** Concrete actions for crawl / ai_readiness / ai_visibility findings. */
export function technicalActions(findings: ScoredFinding[]): TipAction[] {
  const out: TipAction[] = [];
  for (const f of findings) {
    const code = String(f.metric_json?.code || "");
    if (code === "ai_not_cited") {
      const comps = (f.metric_json?.competitors as string[]) || [];
      out.push({
        action: "create",
        problem: f.title,
        evidence: comps.length ? `AI answer cites ${comps.slice(0, 5).join(", ")}` : "No source from your site was used",
        fix: `Publish or improve a page that directly answers "${f.metric_json?.prompt}": lead with a 2-sentence answer, add a comparison list/table, cite data, add FAQ + Article schema. Then study what the cited pages cover that you don't.`,
        effort: "M",
        group: f.severity === "warning" ? "this_week" : "structural",
        severity: f.severity,
      });
      continue;
    }
    const fx = FIX[code];
    if (!fx) continue;
    out.push({
      action: fx.action,
      problem: f.title,
      evidence: f.metric_json?.pages ? `Affects ${f.metric_json.pages} page(s)` : "Site-wide",
      fix: fx.fix,
      effort: fx.effort,
      group: f.severity === "critical" ? "quick_wins" : fx.effort === "L" ? "structural" : "this_week",
      url: f.url || undefined,
      severity: f.severity,
    });
  }
  return out;
}
