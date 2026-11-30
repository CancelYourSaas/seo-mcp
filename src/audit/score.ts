export type ScoredFinding = {
  severity: "critical" | "warning" | "info";
  category: string;
  url?: string | null;
  title: string;
  metric_json?: Record<string, unknown>;
};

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

export type AuditBundle = {
  site: string;
  audit_date: string;
  findings: ScoredFinding[];
  /** Raw rows kept for the action planner / AI brief */
  signals?: {
    gscCurrent?: GscRow[];
    gscQueries?: GscRow[];
    gscQueryPages?: GscRow[];
    gaLandingPages?: GaRow[];
  };
  /** AI-search readiness + visibility summary, filled by the audit orchestrator */
  ai?: Record<string, unknown>;
  context: {
    sitemaps: unknown[];
    top_drops: unknown[];
    indexing_failures: unknown[];
    ga_landing_pages: unknown[];
  };
};

function normalizePath(urlOrPath: string, site: string) {
  if (urlOrPath.startsWith("http")) return urlOrPath.replace(/\/$/, "");
  const base = site.replace(/\/$/, "");
  return `${base}${urlOrPath.startsWith("/") ? urlOrPath : `/${urlOrPath}`}`.replace(
    /\/$/,
    "",
  );
}

export function scoreAudit(input: {
  site: string;
  sitemaps?: Array<{
    path?: string;
    errors?: number;
    warnings?: number;
    lastDownloaded?: string;
    contents?: Array<{ submitted?: number }>;
  }>;
  gscCurrent?: GscRow[];
  gscPrior?: GscRow[];
  gscQueries?: GscRow[];
  gscQueryPages?: GscRow[];
  gscDevices?: GscRow[];
  gaLandingPages?: GaRow[];
}): AuditBundle {
  const findings: ScoredFinding[] = [];
  const site = input.site.replace(/\/$/, "") || "";
  if (!site) {
    return {
      site: "",
      audit_date: new Date().toISOString().slice(0, 10),
      findings: [],
      context: {
        sitemaps: [],
        top_drops: [],
        indexing_failures: [],
        ga_landing_pages: [],
      },
    };
  }
  const gaByPath = new Map<string, GaRow>();
  for (const row of input.gaLandingPages || []) {
    if (!row.landingPage) continue;
    gaByPath.set(normalizePath(row.landingPage, site), row);
  }

  for (const sm of input.sitemaps || []) {
    if ((sm.errors || 0) > 0) {
      findings.push({
        severity: "critical",
        category: "sitemap",
        url: sm.path || null,
        title: `Sitemap has ${sm.errors} error(s)`,
        metric_json: { errors: sm.errors, warnings: sm.warnings },
      });
    } else if ((sm.warnings || 0) > 0) {
      findings.push({
        severity: "warning",
        category: "sitemap",
        url: sm.path || null,
        title: `Sitemap has ${sm.warnings} warning(s)`,
        metric_json: { warnings: sm.warnings },
      });
    }
    if (sm.lastDownloaded) {
      const ageDays =
        (Date.now() - new Date(sm.lastDownloaded).getTime()) /
        (1000 * 60 * 60 * 24);
      if (ageDays > 14) {
        findings.push({
          severity: "warning",
          category: "sitemap",
          url: sm.path || null,
          title: `Sitemap looks stale (last downloaded ${Math.floor(ageDays)} days ago)`,
          metric_json: { lastDownloaded: sm.lastDownloaded, ageDays },
        });
      }
    }
  }

  const priorByUrl = new Map<string, GscRow>();
  for (const row of input.gscPrior || []) {
    const url = row.keys?.[0];
    if (url) priorByUrl.set(normalizePath(url, site), row);
  }

  const impressions = (input.gscCurrent || [])
    .map((r) => r.impressions || 0)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const medianImpressions =
    impressions.length > 0
      ? impressions[Math.floor(impressions.length / 2)]
      : 100;
  const ctrs = (input.gscCurrent || [])
    .map((r) => r.ctr || 0)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const medianCtr =
    ctrs.length > 0 ? ctrs[Math.floor(ctrs.length / 2)] : 0.03;

  const topDrops: unknown[] = [];

  for (const row of input.gscCurrent || []) {
    const url = row.keys?.[0] ? normalizePath(row.keys[0], site) : null;
    if (!url) continue;
    const sessions = gaByPath.get(url)?.sessions || 0;
    const prior = priorByUrl.get(url);
    const impressionsN = row.impressions || 0;
    const position = row.position || 0;
    const ctr = row.ctr || 0;

    if (prior && impressionsN >= 50) {
      const drop = (row.position || 0) - (prior.position || 0);
      if (drop >= 5) {
        topDrops.push({ url, drop, impressions: impressionsN, prior: prior.position });
        findings.push({
          severity: impressionsN >= medianImpressions ? "warning" : "info",
          category: "rankings",
          url,
          title: `Position dropped ${drop.toFixed(1)} spots (now ${position.toFixed(1)})`,
          metric_json: {
            position,
            priorPosition: prior.position,
            impressions: impressionsN,
            sessions,
          },
        });
      }
    }

    if (
      impressionsN >= Math.max(200, medianImpressions) &&
      ctr < medianCtr * 0.6 &&
      position > 0 &&
      position <= 15
    ) {
      findings.push({
        severity: "warning",
        category: "rankings",
        url,
        title: `High impressions but weak CTR (${(ctr * 100).toFixed(1)}%)`,
        metric_json: { impressions: impressionsN, ctr, position, medianCtr },
      });
    }

    if (impressionsN >= 100 && position > 20) {
      findings.push({
        severity: "info",
        category: "rankings",
        url,
        title: `Stuck on page 2+ (avg position ${position.toFixed(1)})`,
        metric_json: { impressions: impressionsN, position, sessions },
      });
    }

    const engagement = gaByPath.get(url)?.engagementRate;
    if (
      sessions >= 100 &&
      typeof engagement === "number" &&
      engagement < 0.1 &&
      /404|not-found|broken|removed/i.test(url)
    ) {
      findings.push({
        severity: "critical",
        category: "404",
        url,
        title: `Likely broken page still getting traffic (${sessions} sessions)`,
        metric_json: { sessions, impressions: impressionsN, engagementRate: engagement },
      });
    }
  }

  // Query-level opportunities (GSC dimensions: query)
  const queryImps = (input.gscQueries || [])
    .map((r) => r.impressions || 0)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const medianQueryImps =
    queryImps.length > 0
      ? queryImps[Math.floor(queryImps.length / 2)]
      : 80;
  const queryCtrs = (input.gscQueries || [])
    .map((r) => r.ctr || 0)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const medianQueryCtr =
    queryCtrs.length > 0 ? queryCtrs[Math.floor(queryCtrs.length / 2)] : 0.03;

  for (const row of input.gscQueries || []) {
    const query = row.keys?.[0];
    if (!query) continue;
    const impressionsN = row.impressions || 0;
    const position = row.position || 0;
    const ctr = row.ctr || 0;
    const clicks = row.clicks || 0;

    if (
      impressionsN >= Math.max(40, medianQueryImps * 0.8) &&
      ctr < medianQueryCtr * 0.55 &&
      position > 0 &&
      position <= 12
    ) {
      findings.push({
        severity: "warning",
        category: "queries",
        url: null,
        title: `Query “${query}” gets impressions but weak CTR (${(ctr * 100).toFixed(1)}%)`,
        metric_json: { query, impressions: impressionsN, clicks, ctr, position },
      });
    }

    if (impressionsN >= 20 && position >= 4 && position <= 15) {
      findings.push({
        severity: "info",
        category: "queries",
        url: null,
        title: `Striking distance: “${query}” at position ${position.toFixed(1)}`,
        metric_json: { query, impressions: impressionsN, clicks, position },
      });
    }
  }

  // Device gaps (GSC dimensions: device)
  const byDevice = new Map<string, GscRow>();
  for (const row of input.gscDevices || []) {
    const device = (row.keys?.[0] || "").toUpperCase();
    if (device) byDevice.set(device, row);
  }
  const desktop = byDevice.get("DESKTOP");
  const mobile = byDevice.get("MOBILE");
  if (desktop && mobile && (desktop.impressions || 0) >= 50 && (mobile.impressions || 0) >= 50) {
    const gap = (mobile.position || 0) - (desktop.position || 0);
    if (gap >= 5) {
      findings.push({
        severity: "warning",
        category: "device",
        url: null,
        title: `Mobile ranks ${gap.toFixed(1)} spots worse than desktop`,
        metric_json: {
          mobilePosition: mobile.position,
          desktopPosition: desktop.position,
          mobileCtr: mobile.ctr,
          desktopCtr: desktop.ctr,
          gap,
        },
      });
    }
    if (
      (desktop.ctr || 0) > 0 &&
      (mobile.ctr || 0) > 0 &&
      (mobile.ctr || 0) < (desktop.ctr || 0) * 0.6
    ) {
      findings.push({
        severity: "info",
        category: "device",
        url: null,
        title: `Mobile CTR (${(((mobile.ctr || 0) * 100)).toFixed(1)}%) lags desktop (${(((desktop.ctr || 0) * 100)).toFixed(1)}%)`,
        metric_json: {
          mobileCtr: mobile.ctr,
          desktopCtr: desktop.ctr,
        },
      });
    }
  }

  // Waste pages: impressions with almost no clicks + buried
  const pageImps = (input.gscCurrent || [])
    .map((r) => r.impressions || 0)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const medianPageImps =
    pageImps.length > 0 ? pageImps[Math.floor(pageImps.length / 2)] : 40;
  for (const row of input.gscCurrent || []) {
    const url = row.keys?.[0];
    if (!url) continue;
    const impressionsN = row.impressions || 0;
    const clicks = row.clicks || 0;
    const position = row.position || 0;
    if (
      impressionsN >= Math.max(40, medianPageImps * 0.7) &&
      clicks <= 1 &&
      position >= 25
    ) {
      findings.push({
        severity: "warning",
        category: "waste",
        url,
        title: `Low-value page still in search results`,
        metric_json: {
          impressions: impressionsN,
          clicks,
          position,
          detail: "Users almost never click — prune, rewrite, or redirect",
        },
      });
    }
  }

  // Content gaps from query + page pairing
  const byQueryPages = new Map<string, GscRow[]>();
  for (const row of input.gscQueryPages || []) {
    const q = row.keys?.[0];
    if (!q) continue;
    const list = byQueryPages.get(q) || [];
    list.push(row);
    byQueryPages.set(q, list);
  }

  for (const row of input.gscQueries || []) {
    const query = row.keys?.[0];
    if (!query) continue;
    const impressionsN = row.impressions || 0;
    const position = row.position || 0;
    if (impressionsN < 40 || position <= 3 || position > 18) continue;

    const pages = (byQueryPages.get(query) || []).sort(
      (a, b) => (b.impressions || 0) - (a.impressions || 0),
    );
    const best = pages[0];
    const bestPage = best?.keys?.[1];
    const qLower = query.toLowerCase();
    const pathLower = (bestPage || "").toLowerCase();
    const significant = qLower
      .split(/\s+/)
      .filter((t) => t.length >= 4)
      .slice(0, 4);
    const hits = significant.filter((t) => pathLower.includes(t)).length;
    const weakMatch =
      !bestPage ||
      (significant.length > 0 && hits / significant.length < 0.4) ||
      (best && (best.impressions || 0) < impressionsN * 0.3);

    if (weakMatch) {
      findings.push({
        severity: impressionsN >= 80 ? "warning" : "info",
        category: "content_gap",
        url: bestPage || null,
        title: `Missing page opportunity: “${query}”`,
        metric_json: {
          query,
          impressions: impressionsN,
          position,
          bestPage,
          detail: bestPage
            ? "Demand exists but no dedicated landing matches the query"
            : "No page mapped for this query in Search Console",
        },
      });
    }
  }

  return {
    site,
    audit_date: new Date().toISOString().slice(0, 10),
    findings,
    signals: {
      gscCurrent: input.gscCurrent || [],
      gscQueries: input.gscQueries || [],
      gscQueryPages: input.gscQueryPages || [],
      gaLandingPages: input.gaLandingPages || [],
    },
    context: {
      sitemaps: input.sitemaps || [],
      top_drops: topDrops,
      indexing_failures: findings.filter((f) => f.category === "404"),
      ga_landing_pages: input.gaLandingPages || [],
    },
  };
}
