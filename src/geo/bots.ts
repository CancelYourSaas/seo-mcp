import { isAllowed, namedGroup, type Robots } from "../scan/robots.ts";

/**
 * Crawlers that decide whether a site can appear in AI answers.
 * "search"/"user" bots fetch pages to cite them live; blocking those removes you from answers.
 * "training" bots only feed model training; blocking them is a business choice, not an SEO bug.
 */
export const AI_BOTS = [
  { token: "OAI-SearchBot", owner: "OpenAI", purpose: "search", surface: "ChatGPT search" },
  { token: "ChatGPT-User", owner: "OpenAI", purpose: "user", surface: "ChatGPT browsing" },
  { token: "GPTBot", owner: "OpenAI", purpose: "training", surface: "OpenAI model training" },
  { token: "Claude-SearchBot", owner: "Anthropic", purpose: "search", surface: "Claude search" },
  { token: "Claude-User", owner: "Anthropic", purpose: "user", surface: "Claude browsing" },
  { token: "ClaudeBot", owner: "Anthropic", purpose: "training", surface: "Anthropic model training" },
  { token: "PerplexityBot", owner: "Perplexity", purpose: "search", surface: "Perplexity answers" },
  { token: "Perplexity-User", owner: "Perplexity", purpose: "user", surface: "Perplexity browsing" },
  { token: "Googlebot", owner: "Google", purpose: "search", surface: "Google Search + AI Overviews/AI Mode" },
  { token: "Google-Extended", owner: "Google", purpose: "training", surface: "Gemini training & grounding" },
  { token: "Bingbot", owner: "Microsoft", purpose: "search", surface: "Bing, Copilot (and ChatGPT search via Bing)" },
  { token: "Applebot-Extended", owner: "Apple", purpose: "training", surface: "Apple Intelligence training" },
  { token: "CCBot", owner: "Common Crawl", purpose: "training", surface: "Open dataset used by many LLMs" },
] as const;

export type BotAccess = (typeof AI_BOTS)[number] & { allowed: boolean; explicit: boolean };

export function aiBotAccess(robots: Robots, paths: string[] = ["/"]): BotAccess[] {
  return AI_BOTS.map((b) => ({
    ...b,
    allowed: paths.every((p) => isAllowed(robots, b.token, p)),
    explicit: namedGroup(robots, b.token),
  }));
}
