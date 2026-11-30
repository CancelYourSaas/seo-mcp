import type { ScanPage } from "../types.ts";
import type { PageMetrics } from "../scan/page.ts";
import type { SiteChecks } from "../scan/site.ts";

export type ReadinessFactor = { key: string; label: string; weight: number; score: number; detail: string };

const pct = (n: number, d: number) => (d ? n / d : 1);

/** 0–100 "can AI answer engines find, read, and quote this site" score from a finished scan. */
export function aiReadiness(site: Omit<SiteChecks, "issues"> & { issues?: unknown }, pages: ScanPage[]) {
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300).map((p) => p.metrics as unknown as PageMetrics);
  const content = ok.filter((m) => m.wordCount >= 300);
  const searchBots = site.aiBots.filter((b) => b.purpose !== "training");
  const home = ok.find((m) => new URL(m.url).pathname === "/") || ok[0];
  const homeTypes = new Set(home?.jsonLdTypes || []);

  const factors: ReadinessFactor[] = [
    {
      key: "ai_crawler_access",
      label: "AI search crawlers allowed",
      weight: 25,
      score: pct(searchBots.filter((b) => b.allowed).length, searchBots.length),
      detail: searchBots.filter((b) => !b.allowed).map((b) => b.token).join(", ") || "all allowed",
    },
    {
      key: "no_js_dependency",
      label: "Content readable without JavaScript",
      weight: 20,
      score: 1 - pct(ok.filter((m) => m.likelyJsRendered).length, ok.length),
      detail: `${ok.filter((m) => m.likelyJsRendered).length}/${ok.length} pages look JS-rendered`,
    },
    {
      key: "structured_data",
      label: "Structured data (JSON-LD)",
      weight: 15,
      score:
        0.7 * pct(ok.filter((m) => m.jsonLdTypes.some((t) => t !== "INVALID_JSON_LD")).length, ok.length) +
        0.3 * (homeTypes.has("Organization") || homeTypes.has("LocalBusiness") || homeTypes.has("WebSite") ? 1 : 0),
      detail: `Homepage types: ${[...homeTypes].join(", ") || "none"}`,
    },
    {
      key: "answer_ready",
      label: "Answer-ready structure (questions, lists, tables)",
      weight: 15,
      score: pct(content.filter((m) => m.questionHeadings > 0 || m.listCount > 0 || m.tableCount > 0).length, content.length),
      detail: `${content.length} content pages checked`,
    },
    {
      key: "freshness_authorship",
      label: "Dates and authors (E-E-A-T signals)",
      weight: 10,
      score: content.length
        ? 0.6 * pct(content.filter((m) => m.dateModified).length, content.length) +
          0.4 * pct(content.filter((m) => m.hasAuthor).length, content.length)
        : 1,
      detail: `${content.filter((m) => m.dateModified).length} dated, ${content.filter((m) => m.hasAuthor).length} with author`,
    },
    {
      key: "indexable",
      label: "Indexable pages",
      weight: 10,
      score: pct(ok.filter((m) => !m.noindex).length, ok.length),
      detail: `${ok.filter((m) => m.noindex).length} noindex`,
    },
    {
      key: "llms_txt",
      label: "llms.txt",
      weight: 5,
      score: site.llmsTxt.found ? (site.llmsTxt.hasTitle ? 1 : 0.5) : 0,
      detail: site.llmsTxt.found ? `${site.llmsTxt.links} links` : "missing",
    },
  ];
  const score = Math.round(factors.reduce((s, f) => s + f.weight * f.score, 0));
  return { score, factors: factors.map((f) => ({ ...f, score: Math.round(f.score * 100) })) };
}

/** Health score: share of crawled pages without critical/warning issues, minus site-level criticals. */
export function siteHealth(site: { issues: Array<{ severity: string }> }, pages: ScanPage[]) {
  if (!pages.length) return 0;
  const clean = pages.filter((p) => !p.issues.some((i) => i.severity === "critical")).length;
  const noWarn = pages.filter((p) => !p.issues.some((i) => i.severity !== "info")).length;
  const siteCrit = site.issues.filter((i) => i.severity === "critical").length;
  return Math.max(0, Math.round(70 * (clean / pages.length) + 30 * (noWarn / pages.length) - 10 * siteCrit));
}
