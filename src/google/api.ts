/**
 * Google Search Console, Analytics 4, URL Inspection and PageSpeed — plain fetch, no googleapis dep.
 * Stateless: every call takes a GoogleAuth (anything that returns a fresh access token).
 */
import type { GoogleAuth } from "../types.ts";

async function gapi<T>(auth: GoogleAuth, url: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const token = await auth.getAccessToken();
  const res = await fetch(url, {
    method: init?.method || (init?.body ? "POST" : "GET"),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const msg = (data as { error?: { message?: string } }).error?.message || text.slice(0, 300);
    throw new Error(`Google API ${res.status}: ${msg}`);
  }
  return data as T;
}

// --- Search Console ------------------------------------------------------

const WM = "https://www.googleapis.com/webmasters/v3";

export async function listGscSites(auth: GoogleAuth) {
  const r = await gapi<{ siteEntry?: Array<{ siteUrl: string; permissionLevel: string }> }>(auth, `${WM}/sites`);
  return (r.siteEntry || []).filter((s) => s.permissionLevel !== "siteUnverifiedUser");
}

export type GscRow = { keys?: string[]; clicks: number; impressions: number; ctr: number; position: number };

export async function searchAnalytics(
  auth: GoogleAuth,
  site: string,
  q: {
    startDate: string;
    endDate: string;
    dimensions?: Array<"page" | "query" | "device" | "country" | "date" | "searchAppearance">;
    rowLimit?: number;
    searchType?: "web" | "image" | "video" | "news" | "discover";
    filters?: Array<{ dimension: string; operator?: string; expression: string }>;
  },
): Promise<GscRow[]> {
  const r = await gapi<{ rows?: GscRow[] }>(auth, `${WM}/sites/${encodeURIComponent(site)}/searchAnalytics/query`, {
    body: {
      startDate: q.startDate,
      endDate: q.endDate,
      dimensions: q.dimensions || [],
      rowLimit: Math.min(q.rowLimit || 100, 25000),
      type: q.searchType || "web",
      dimensionFilterGroups: q.filters?.length
        ? [{ filters: q.filters.map((f) => ({ operator: "contains", ...f })) }]
        : undefined,
    },
  });
  return r.rows || [];
}

export async function listSitemaps(auth: GoogleAuth, site: string) {
  const r = await gapi<{
    sitemap?: Array<{ path: string; lastSubmitted?: string; lastDownloaded?: string; errors?: string; warnings?: string; isPending?: boolean; contents?: Array<{ type: string; submitted?: string; indexed?: string }> }>;
  }>(auth, `${WM}/sites/${encodeURIComponent(site)}/sitemaps`);
  return (r.sitemap || []).map((s) => ({ ...s, errors: Number(s.errors || 0), warnings: Number(s.warnings || 0) }));
}

export async function inspectUrl(auth: GoogleAuth, site: string, url: string) {
  const r = await gapi<{ inspectionResult?: Record<string, unknown> }>(auth,
    "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect",
    { body: { inspectionUrl: url, siteUrl: site, languageCode: "en-US" } },
  );
  return r.inspectionResult || {};
}

// --- Analytics (GA4) -----------------------------------------------------

export async function listGa4Properties(auth: GoogleAuth) {
  const r = await gapi<{
    accountSummaries?: Array<{ displayName: string; propertySummaries?: Array<{ property: string; displayName: string }> }>;
  }>(auth, "https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200");
  return (r.accountSummaries || []).flatMap((a) =>
    (a.propertySummaries || []).map((p) => ({ value: p.property, label: `${p.displayName} (${a.displayName})` })),
  );
}

const bareHost = (u: string) => {
  try {
    return new URL(u.includes("://") ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** Pick a site's Search Console property from a property list: domain property first, then a URL-prefix one. */
export function pickGscProperty(siteUrl: string, sites: Array<{ siteUrl: string }>): string | null {
  const host = bareHost(siteUrl);
  if (!host) return null;
  const domain = sites.find((s) => s.siteUrl.toLowerCase() === `sc-domain:${host}`);
  const prefix = sites.filter((s) => !s.siteUrl.startsWith("sc-domain:") && bareHost(s.siteUrl) === host);
  // Prefer the https root prefix over http or sub-path prefixes.
  prefix.sort((a, b) => Number(b.siteUrl.startsWith("https")) - Number(a.siteUrl.startsWith("https")) || a.siteUrl.length - b.siteUrl.length);
  return domain?.siteUrl ?? prefix[0]?.siteUrl ?? null;
}

/**
 * Find the Search Console property and GA4 property for a site, matching on host (www ignored).
 * GA4 is matched through each property's web data stream URL.
 */
export async function findGoogleProperties(auth: GoogleAuth, siteUrl: string): Promise<{ gsc: string | null; ga4: string | null; ga4_label: string | null; gsc_sites: string[] }> {
  const host = bareHost(siteUrl);
  const [sites, props] = await Promise.all([listGscSites(auth).catch(() => []), listGa4Properties(auth).catch(() => [])]);
  // ponytail: one dataStreams call per property, capped at 50; page through if accounts get bigger.
  const streams = await Promise.all(
    props.slice(0, 50).map((p) =>
      gapi<{ dataStreams?: Array<{ webStreamData?: { defaultUri?: string } }> }>(auth, `https://analyticsadmin.googleapis.com/v1beta/${p.value}/dataStreams`)
        .then((r) => ({ p, hosts: (r.dataStreams || []).map((s) => bareHost(s.webStreamData?.defaultUri || "")) }))
        .catch(() => ({ p, hosts: [] as string[] })),
    ),
  );
  const ga4 = streams.find((s) => s.hosts.includes(host))?.p ?? null;
  return { gsc: pickGscProperty(siteUrl, sites), ga4: ga4?.value ?? null, ga4_label: ga4?.label ?? null, gsc_sites: sites.map((s) => s.siteUrl) };
}

export async function runGa4Report(
  auth: GoogleAuth,
  property: string,
  q: { startDate: string; endDate: string; dimensions: string[]; metrics: string[]; limit?: number },
) {
  const prop = property.startsWith("properties/") ? property : `properties/${property}`;
  const r = await gapi<{
    rows?: Array<{ dimensionValues?: Array<{ value?: string }>; metricValues?: Array<{ value?: string }> }>;
  }>(auth, `https://analyticsdata.googleapis.com/v1beta/${prop}:runReport`, {
    body: {
      dateRanges: [{ startDate: q.startDate, endDate: q.endDate }],
      dimensions: q.dimensions.map((name) => ({ name })),
      metrics: q.metrics.map((name) => ({ name })),
      limit: q.limit || 100,
    },
  });
  return (r.rows || []).map((row) => {
    const out: Record<string, string | number> = {};
    q.dimensions.forEach((d, i) => (out[d] = row.dimensionValues?.[i]?.value ?? ""));
    q.metrics.forEach((m, i) => (out[m] = Number(row.metricValues?.[i]?.value ?? 0)));
    return out;
  });
}

// --- PageSpeed Insights (API key, no user auth) ---------------------------

export async function pageSpeed(url: string, strategy: "mobile" | "desktop" = "mobile", apiKey = process.env.GOOGLE_API_KEY) {
  const u = new URL("https://www.googleapis.com/pagespeedonline/v5/runPagespeed");
  u.searchParams.set("url", url);
  u.searchParams.set("strategy", strategy);
  for (const c of ["performance", "seo", "accessibility", "best-practices"]) u.searchParams.append("category", c);
  if (apiKey) u.searchParams.set("key", apiKey);
  const res = await fetch(u);
  const data = (await res.json()) as {
    error?: { message?: string };
    loadingExperience?: { overall_category?: string; metrics?: Record<string, { percentile: number; category: string }> };
    lighthouseResult?: {
      categories?: Record<string, { score: number | null }>;
      audits?: Record<string, { title: string; score: number | null; displayValue?: string; details?: { type?: string } }>;
    };
  };
  if (res.status === 429 || /quota/i.test(data.error?.message || "")) {
    throw new Error(
      apiKey
        ? "PageSpeed quota used up for your API key. Try again later."
        : "PageSpeed's shared free quota is used up. Add your own free API key (Google Cloud Console, enable PageSpeed Insights API, create an API key), then run: npx -y @cancelyoursaas/seo-mcp login pagespeed <key> (or set GOOGLE_API_KEY).",
    );
  }
  if (!res.ok) throw new Error(`PageSpeed ${res.status}: ${data.error?.message || "failed"}`);
  const lh = data.lighthouseResult;
  const scores = Object.fromEntries(
    Object.entries(lh?.categories || {}).map(([k, v]) => [k, v.score == null ? null : Math.round(v.score * 100)]),
  );
  const field = Object.fromEntries(
    Object.entries(data.loadingExperience?.metrics || {}).map(([k, v]) => [k, { p75: v.percentile, rating: v.category }]),
  );
  const opportunities = Object.values(lh?.audits || {})
    .filter((a) => a.score !== null && a.score < 0.9 && a.details?.type === "opportunity")
    .map((a) => ({ title: a.title, savings: a.displayValue || null }))
    .slice(0, 8);
  return { url, strategy, scores, field, fieldOverall: data.loadingExperience?.overall_category || null, opportunities };
}
