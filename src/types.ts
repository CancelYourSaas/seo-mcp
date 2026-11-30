/** Shared result types. Pure data: the library never persists anything itself. */

export type Severity = "critical" | "warning" | "info";

export type PageIssue = { code: string; severity: Severity; message: string };

/** One crawled page as stored/returned by the crawler. */
export type ScanPage = {
  url: string;
  status: number;
  metrics: Record<string, unknown>;
  issues: PageIssue[];
};

export type TipActionType = "create" | "improve" | "prune" | "consolidate" | "redirect";

export type TipAction = {
  problem: string;
  evidence: string;
  fix: string;
  effort: "S" | "M" | "L";
  group: "quick_wins" | "this_week" | "structural";
  /** What to do — create a page, improve, prune, etc. */
  action?: TipActionType;
  url?: string;
  severity?: Severity;
};

/** Anything that can hand out a fresh Google OAuth access token (local file, DB, env...). */
export type GoogleAuth = { getAccessToken(): Promise<string> };
