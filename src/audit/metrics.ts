export type ChartMetrics = {
  totals: {
    clicks: number;
    impressions: number;
    avgPosition: number | null;
    avgCtr: number | null;
    sessions: number;
    pagesTracked: number;
    landingsTracked: number;
  };
  topPages: Array<{
    url: string;
    label: string;
    clicks: number;
    impressions: number;
    position: number;
    ctr: number;
  }>;
  topLandings: Array<{
    path: string;
    sessions: number;
    engagementRate: number;
  }>;
  positionBuckets: Array<{ label: string; count: number }>;
  severity: { critical: number; warning: number; info: number };
  /** Host derived from selected GSC property — UI can verify scope */
  siteHost: string | null;
};

function siteHostFromGsc(site: string): string | null {
  const raw = site.replace(/^sc-domain:/, "").replace(/\/$/, "");
  if (!raw) return null;
  try {
    if (raw.includes("://")) return new URL(raw).hostname.replace(/^www\./, "");
    return raw.replace(/^www\./, "");
  } catch {
    return raw.replace(/^www\./, "") || null;
  }
}

function pathFromUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname || "/";
  } catch {
    return url.startsWith("/") ? url : `/${url}`;
  }
}

function urlMatchesSite(url: string, host: string | null): boolean {
  if (!host) return true;
  try {
    const u = new URL(url);
    const h = u.hostname.replace(/^www\./, "");
    return h === host || h.endsWith(`.${host}`);
  } catch {
    return false;
  }
}

function shortUrl(url: string) {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? u.host : u.pathname;
    return path.length > 42 ? `${path.slice(0, 40)}…` : path;
  } catch {
    return url.length > 42 ? `${url.slice(0, 40)}…` : url;
  }
}

export function buildChartMetrics(input: {
  site: string;
  gscCurrent: Array<{
    keys?: string[];
    clicks?: number;
    impressions?: number;
    ctr?: number;
    position?: number;
  }>;
  gaLandingPages: Array<{
    landingPage?: string;
    sessions?: number;
    engagementRate?: number;
  }>;
  findings: Array<{ severity: "critical" | "warning" | "info"; url?: string | null }>;
}): ChartMetrics {
  const host = siteHostFromGsc(input.site);
  const gsc = (input.gscCurrent || []).filter((r) => {
    const url = r.keys?.[0];
    return url ? urlMatchesSite(url, host) : false;
  });

  // Only keep GA landings that appear as paths in this site's GSC pages
  // (avoids showing /glaspriser from an unrelated shared GA4 property).
  const gscPaths = new Set(gsc.map((r) => pathFromUrl(r.keys?.[0] || "/")));
  const gaAll = input.gaLandingPages || [];
  const ga =
    gscPaths.size > 0
      ? gaAll.filter((r) => {
          const p = r.landingPage || "/";
          const norm = p.startsWith("/") ? p : `/${p}`;
          return gscPaths.has(norm) || gscPaths.has(p);
        })
      : [];

  const findings = (input.findings || []).filter((f) => {
    if (!f.url) return true;
    return urlMatchesSite(f.url, host);
  });

  const clicks = gsc.reduce((s, r) => s + (r.clicks || 0), 0);
  const impressions = gsc.reduce((s, r) => s + (r.impressions || 0), 0);
  const weightedPos = gsc.reduce(
    (s, r) => s + (r.position || 0) * (r.impressions || 0),
    0,
  );
  const sessions = ga.reduce((s, r) => s + (r.sessions || 0), 0);

  const buckets = [
    { label: "1–3", min: 1, max: 3, count: 0 },
    { label: "4–10", min: 4, max: 10, count: 0 },
    { label: "11–20", min: 11, max: 20, count: 0 },
    { label: "21+", min: 21, max: 999, count: 0 },
  ];
  for (const row of gsc) {
    const p = row.position || 0;
    if (p <= 0) continue;
    const b = buckets.find((x) => p >= x.min && p <= x.max);
    if (b) b.count += 1;
  }

  const topPages = [...gsc]
    .sort((a, b) => (b.impressions || 0) - (a.impressions || 0))
    .slice(0, 8)
    .map((r) => {
      const url = r.keys?.[0] || "";
      return {
        url,
        label: shortUrl(url),
        clicks: r.clicks || 0,
        impressions: r.impressions || 0,
        position: Number((r.position || 0).toFixed(1)),
        ctr: r.ctr || 0,
      };
    })
    .filter((r) => r.url);

  const topLandings = [...ga]
    .sort((a, b) => (b.sessions || 0) - (a.sessions || 0))
    .slice(0, 8)
    .map((r) => ({
      path: r.landingPage || "/",
      sessions: r.sessions || 0,
      engagementRate: r.engagementRate || 0,
    }));

  return {
    totals: {
      clicks,
      impressions,
      avgPosition:
        impressions > 0 ? Number((weightedPos / impressions).toFixed(1)) : null,
      avgCtr: impressions > 0 ? clicks / impressions : null,
      sessions,
      pagesTracked: gsc.length,
      landingsTracked: ga.length,
    },
    topPages,
    topLandings,
    positionBuckets: buckets.map(({ label, count }) => ({ label, count })),
    severity: {
      critical: findings.filter((f) => f.severity === "critical").length,
      warning: findings.filter((f) => f.severity === "warning").length,
      info: findings.filter((f) => f.severity === "info").length,
    },
    siteHost: host,
  };
}

/** Drop tips/findings that belong to another hostname. */
export function filterScopedFindings<
  T extends { url?: string | null },
>(rows: T[], site: string): T[] {
  const host = siteHostFromGsc(site);
  if (!host) return rows;
  return rows.filter((r) => !r.url || urlMatchesSite(r.url, host));
}

export { siteHostFromGsc, urlMatchesSite };
