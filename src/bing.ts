/**
 * Bing Webmaster Tools (JSON API, API-key auth) + IndexNow.
 *
 * Endpoint: https://ssl.bing.com/webmaster/api.svc/json/<Method>?apikey=KEY  (responses wrapped in {"d": ...}).
 * Microsoft retired the SOAP/POX variants on 2026-08-31; the JSON endpoint still answered (2026-11-25).
 * ponytail: all Bing HTTP lives in bingCall(); if Microsoft retires JSON too, swap the transport here only.
 * Docs: https://learn.microsoft.com/en-us/bingwebmaster/getting-access
 */

const BASE = "https://ssl.bing.com/webmaster/api.svc/json";

export type BingAuth = { apiKey: string };

/** "/Date(1316156400000-0700)/" → ISO string (the number is UTC epoch ms). */
export function parseMsDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = v.match(/\/Date\((-?\d+)(?:[+-]\d{4})?\)\//);
  return m ? new Date(Number(m[1])).toISOString() : null;
}

/** Drop WCF "__type" noise and convert /Date()/ strings, recursively. */
function clean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k]) => k !== "__type")
        .map(([k, x]) => [k, typeof x === "string" && x.startsWith("/Date(") ? parseMsDate(x) : clean(x)]),
    );
  }
  return v;
}

export class BingError extends Error {
  code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

async function bingCall<T>(auth: BingAuth, method: string, params: Record<string, string> = {}, body?: unknown): Promise<T> {
  const u = new URL(`${BASE}/${method}`);
  u.searchParams.set("apikey", auth.apiKey);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await fetch(u, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json; charset=utf-8" } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data: { d?: unknown; ErrorCode?: number; Message?: string } = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new BingError(`Bing ${method} ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || data.ErrorCode !== undefined) {
    const msg = (data.Message || `HTTP ${res.status}`).replace(/^ERROR!+\s*/, "");
    throw new BingError(msg === "InvalidApiKey" ? "Bing API key is invalid (Bing Webmaster Tools → Settings → API access)" : `Bing ${method}: ${msg}`, data.ErrorCode);
  }
  return clean(data.d) as T;
}

export type BingQueryStat = { Query: string; Clicks: number; Impressions: number; AvgClickPosition: number; AvgImpressionPosition: number; Date: string | null };

export const bing = {
  listSites: (a: BingAuth) => bingCall<Array<{ Url: string; IsVerified: boolean }>>(a, "GetUserSites"),
  /** Top queries (Bing updates weekly). */
  queryStats: (a: BingAuth, siteUrl: string) => bingCall<BingQueryStat[]>(a, "GetQueryStats", { siteUrl }),
  /** Top pages — Bing returns the page URL in the `Query` field. */
  pageStats: (a: BingAuth, siteUrl: string) => bingCall<BingQueryStat[]>(a, "GetPageStats", { siteUrl }),
  pageQueries: (a: BingAuth, siteUrl: string, page: string) => bingCall<BingQueryStat[]>(a, "GetPageQueryStats", { siteUrl, page }),
  queryPages: (a: BingAuth, siteUrl: string, query: string) => bingCall<BingQueryStat[]>(a, "GetQueryPageStats", { siteUrl, query }),
  /** Daily clicks/impressions (all verticals). */
  trafficStats: (a: BingAuth, siteUrl: string) => bingCall<Array<{ Date: string | null; Clicks: number; Impressions: number }>>(a, "GetRankAndTrafficStats", { siteUrl }),
  crawlStats: (a: BingAuth, siteUrl: string) => bingCall<Array<Record<string, number | string | null>>>(a, "GetCrawlStats", { siteUrl }),
  crawlIssues: (a: BingAuth, siteUrl: string) => bingCall<Array<{ Url: string; HttpCode: number; InLinks: number; Issues: unknown }>>(a, "GetCrawlIssues", { siteUrl }),
  urlInfo: (a: BingAuth, siteUrl: string, url: string) =>
    bingCall<{ Url: string; HttpStatus: number; LastCrawledDate: string | null; DiscoveryDate: string | null; AnchorCount: number; DocumentSize: number; IsPage: boolean }>(a, "GetUrlInfo", { siteUrl, url }),
  /** Bing keyword research: search volume for a phrase. country/language e.g. "us" / "en-US". */
  keywordStats: (a: BingAuth, q: string, country = "", language = "") =>
    bingCall<Array<{ Query: string; Impressions: number; BroadImpressions: number; Date: string | null }>>(a, "GetKeywordStats", { q, country, language }),
  submissionQuota: (a: BingAuth, siteUrl: string) => bingCall<{ DailyQuota: number; MonthlyQuota: number }>(a, "GetUrlSubmissionQuota", { siteUrl }),
  /** Ask Bing to (re)crawl up to 500 URLs; counts against the daily quota. */
  submitUrls: (a: BingAuth, siteUrl: string, urlList: string[]) => bingCall<null>(a, "SubmitUrlBatch", {}, { siteUrl, urlList: urlList.slice(0, 500) }),
};

/**
 * IndexNow (shared by Bing, Yandex, Seznam, Naver…): no account needed, but https://host/<key>.txt must contain the key.
 * Returns the HTTP status: 200 accepted, 202 key pending validation, 403 key file missing/wrong, 422 URLs not on host.
 */
export async function indexNow(opts: { host: string; key: string; urls: string[]; keyLocation?: string }) {
  if (!/^[A-Za-z0-9-]{8,128}$/.test(opts.key)) throw new Error("IndexNow key must be 8–128 characters: letters, digits, dashes");
  const res = await fetch("https://www.bing.com/indexnow", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host: opts.host, key: opts.key, keyLocation: opts.keyLocation, urlList: opts.urls.slice(0, 10_000) }),
    signal: AbortSignal.timeout(30_000),
  });
  const meaning: Record<number, string> = {
    200: "Submitted",
    202: "Received; key validation pending",
    400: "Bad request",
    403: `Key not valid: https://${opts.host}/${opts.key}.txt must exist and contain the key`,
    422: "URLs don't belong to the host, or the key doesn't match",
    429: "Too many requests",
  };
  return { status: res.status, ok: res.status === 200 || res.status === 202, message: meaning[res.status] || `HTTP ${res.status}` };
}
