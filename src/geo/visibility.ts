import Anthropic from "@anthropic-ai/sdk";

export const AI_ENGINE = "claude-web-search";

const SYSTEM =
  "You are an AI search assistant. Answer the user's question using web search. " +
  "When the question asks for options, name specific products, companies or websites, and cite your sources.";

export function hostOf(u: string) {
  try {
    return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function sameDomain(host: string, domain: string) {
  return host === domain || host.endsWith(`.${domain}`);
}

type Block = { type: string; text?: string; citations?: Array<{ type: string; url?: string }> | null; content?: unknown };

/** Pure: pull mention/citation signals out of a Claude web-search response. */
export function extractVisibility(content: Block[], domain: string, brandTerms: string[]) {
  const text = content.filter((b) => b.type === "text").map((b) => b.text || "").join("");
  const cited = content
    .flatMap((b) => (b.type === "text" ? b.citations || [] : []))
    .filter((c) => c.type === "web_search_result_location" && c.url)
    .map((c) => c.url!);
  const retrieved = content
    .flatMap((b) => (b.type === "web_search_tool_result" && Array.isArray(b.content) ? b.content : []))
    .map((r: { url?: string }) => r.url)
    .filter((u): u is string => Boolean(u));

  const d = domain.replace(/^www\./, "").toLowerCase();
  const terms = [d, ...brandTerms].map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2);
  const lower = text.toLowerCase();
  const mentioned = terms.some((t) => lower.includes(t));
  const citedUs = cited.some((u) => sameDomain(hostOf(u), d));
  const retrievedUs = retrieved.some((u) => sameDomain(hostOf(u), d));

  const counts = new Map<string, number>();
  for (const u of cited) {
    const h = hostOf(u);
    if (h && !sameDomain(h, d)) counts.set(h, (counts.get(h) || 0) + 1);
  }
  const competitors = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([h]) => h);
  return {
    mentioned,
    cited: citedUs,
    retrieved: retrievedUs,
    citedUrls: [...new Set(cited)],
    competitors,
    excerpt: text.slice(0, 1200),
  };
}

export type VisibilityResult = ReturnType<typeof extractVisibility> & { engine: string; prompt: string };

/**
 * Ask an AI search engine (Claude + live web search) one prompt, unbranded, and report whether `domain`
 * is mentioned / cited and who is cited instead. Costs one Claude call with up to 5 web searches.
 */
export async function checkAiVisibility(
  prompt: string,
  domain: string,
  brandTerms: string[] = [],
  client: Anthropic = new Anthropic(),
): Promise<VisibilityResult> {
  const res = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low" },
    system: SYSTEM,
    tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 5 }],
    messages: [{ role: "user", content: prompt }],
  });
  if (res.stop_reason === "refusal") throw new Error(`Engine declined prompt: ${prompt.slice(0, 60)}`);
  return { ...extractVisibility(res.content as unknown as Block[], domain, brandTerms), engine: AI_ENGINE, prompt };
}
