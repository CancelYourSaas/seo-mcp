import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { TipAction } from "../types.ts";
import type { AuditBundle } from "./score.ts";
import {
  buildOptimizationBrief,
  planSeoActions,
  summarizeActions,
} from "./actions.ts";
import { technicalActions } from "./technical.ts";

function plannedFromBundle(bundle: AuditBundle): TipAction[] {
  const seo = planSeoActions({
    site: bundle.site,
    findings: bundle.findings,
    gscCurrent: bundle.signals?.gscCurrent,
    gscQueries: bundle.signals?.gscQueries,
    gscQueryPages: bundle.signals?.gscQueryPages,
    gaLandingPages: bundle.signals?.gaLandingPages,
  });
  const rank = { critical: 0, warning: 1, info: 2 };
  const all = [...seo, ...technicalActions(bundle.findings)];
  return all
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank[x.a.severity || "info"] - rank[y.a.severity || "info"] || x.i - y.i)
    .map((x) => x.a)
    .slice(0, 15);
}

function normalizeAiActions(
  raw: TipAction[],
  fallback: TipAction[],
): TipAction[] {
  const allowed = new Set([
    "create",
    "improve",
    "prune",
    "consolidate",
    "redirect",
  ]);
  const cleaned = raw
    .filter((a) => a && typeof a.problem === "string" && typeof a.fix === "string")
    .map((a) => {
      const action =
        a.action && allowed.has(a.action) ? a.action : undefined;
      return {
        problem: a.problem,
        evidence: a.evidence || "",
        fix: a.fix,
        effort: (a.effort === "S" || a.effort === "M" || a.effort === "L"
          ? a.effort
          : "M") as TipAction["effort"],
        group: (["quick_wins", "this_week", "structural"].includes(a.group)
          ? a.group
          : "this_week") as TipAction["group"],
        action,
        url: a.url || undefined,
        severity: a.severity,
      };
    });

  // Prefer AI if it produced concrete create/prune language; else merge
  if (cleaned.length >= 3) {
    // Ensure action tags exist — infer from wording when missing
    return cleaned.slice(0, 12).map((a) => {
      if (a.action) return a;
      const blob = `${a.problem} ${a.fix}`.toLowerCase();
      let action: TipAction["action"] = "improve";
      if (/create|publish|new page|missing page|write a page/.test(blob)) {
        action = "create";
      } else if (/redirect|301/.test(blob)) {
        action = "redirect";
      } else if (/consolidat|merge|cannibal/.test(blob)) {
        action = "consolidate";
      } else if (/prune|noindex|remove|delete|hurting|waste/.test(blob)) {
        action = "prune";
      }
      return { ...a, action };
    });
  }
  return fallback;
}

const TipsSchema = z.object({
  summary_md: z.string(),
  actions: z.array(
    z.object({
      action: z.enum(["create", "improve", "prune", "consolidate", "redirect"]),
      problem: z.string(),
      evidence: z.string(),
      fix: z.string(),
      effort: z.enum(["S", "M", "L"]),
      group: z.enum(["quick_wins", "this_week", "structural"]),
      url: z.string().optional(),
      severity: z.enum(["critical", "warning", "info"]),
    }),
  ),
});

async function runClaude(prompt: string, client: Anthropic): Promise<z.infer<typeof TipsSchema> | null> {
  try {
    const res = await client.beta.messages.parse({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: betaZodOutputFormat(TipsSchema) },
      system:
        "You are a senior SEO lead and AI-search (GEO) optimizer. Maximize the site's visibility in Google and in AI answer engines with concrete create / improve / prune / consolidate / redirect actions.",
      messages: [{ role: "user", content: prompt }],
    });
    if (res.stop_reason === "refusal") return null;
    return res.parsed_output ?? null;
  } catch (e) {
    console.error("[tips] Claude failed, using heuristic", e instanceof Error ? e.message : e);
    return null;
  }
}

function buildPrompt(bundle: AuditBundle, planned: TipAction[]): string {
  const brief = buildOptimizationBrief(bundle, planned);
  return `Goal: optimize this site as hard as possible for organic search.

Think like a sharp SEO lead:
- CREATE pages when search demand has no good landing (name the query + suggested angle)
- IMPROVE pages that already rank but leak clicks or sit in striking distance
- PRUNE / REDIRECT / CONSOLIDATE pages that get impressions with no clicks, thin location spam, or confuse Google
- Be specific: URLs, queries, numbers from the brief — no generic "improve content" fluff
- AI SEARCH: use the brief's aiReadiness / aiVisibility / crawl data. Unblocking AI search crawlers, JS-only pages,
  missing schema, and prompts where competitors are cited instead of this site are high-impact.
- Rank by traffic impact. Max 10 actions.

Return ONLY valid JSON:
{
  "summary_md": "first person, 2-4 sentences: what to create, what to fix, what to cut",
  "actions": [
    {
      "action": "create"|"improve"|"prune"|"consolidate"|"redirect",
      "problem": "short headline, e.g. Create a page for … / This URL is hurting …",
      "evidence": "numbers + why it matters",
      "fix": "exact next step the site owner should take this week",
      "effort": "S"|"M"|"L",
      "group": "quick_wins"|"this_week"|"structural",
      "url": "optional absolute URL",
      "severity": "critical"|"warning"|"info"
    }
  ]
}

BRIEF:
${JSON.stringify(brief)}`;
}

/** client: Claude client for written tips; null = heuristic only; undefined = use ANTHROPIC_API_KEY if present. */
export async function generateTips(bundle: AuditBundle, opts: { client?: Anthropic | null } = {}): Promise<{
  summary_md: string;
  actions: TipAction[];
  provider: "claude" | "heuristic";
}> {
  const planned = plannedFromBundle(bundle);
  const heuristicSummary = summarizeActions(planned, bundle.site);
  const prompt = buildPrompt(bundle, planned);

  const client =
    opts.client !== undefined ? opts.client : process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? new Anthropic() : null;
  const ai = client ? await runClaude(prompt, client) : null;
  if (ai && ai.actions.length) {
    return {
      summary_md: ai.summary_md,
      actions: normalizeAiActions(ai.actions as TipAction[], planned),
      provider: "claude",
    };
  }

  return {
    summary_md: heuristicSummary,
    actions: planned,
    provider: "heuristic",
  };
}
