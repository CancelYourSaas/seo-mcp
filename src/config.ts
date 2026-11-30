/**
 * Local credentials for standalone use (bring your own keys).
 * File: $SEO_MCP_CONFIG or ~/.config/seo-mcp/config.json (mode 0600). Environment variables override the file.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { BingAuth } from "./bing.ts";
import { googleAuthFromRefreshToken } from "./google/oauth.ts";
import type { GoogleAuth } from "./types.ts";

export type SeoConfig = {
  google?: { clientId: string; clientSecret: string; refreshToken?: string; email?: string | null };
  bingApiKey?: string;
  pagespeedKey?: string;
  indexNowKey?: string;
  anthropicKey?: string;
};

export function configPath() {
  return process.env.SEO_MCP_CONFIG || join(homedir(), ".config", "seo-mcp", "config.json");
}

export function readConfigFile(): SeoConfig {
  const p = configPath();
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as SeoConfig) : {};
}

export function saveConfig(patch: SeoConfig) {
  const p = configPath();
  const next = { ...readConfigFile(), ...patch };
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(p, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  chmodSync(p, 0o600); // tighten an existing file too
  return next;
}

export function loadConfig(): SeoConfig {
  const f = readConfigFile();
  const e = process.env;
  const clientId = e.GOOGLE_CLIENT_ID || f.google?.clientId;
  const clientSecret = e.GOOGLE_CLIENT_SECRET || f.google?.clientSecret;
  return {
    google: clientId && clientSecret ? { clientId, clientSecret, refreshToken: e.GOOGLE_REFRESH_TOKEN || f.google?.refreshToken, email: f.google?.email } : undefined,
    bingApiKey: e.BING_API_KEY || f.bingApiKey,
    pagespeedKey: e.GOOGLE_API_KEY || f.pagespeedKey,
    indexNowKey: e.INDEXNOW_KEY || f.indexNowKey,
    anthropicKey: e.ANTHROPIC_API_KEY || f.anthropicKey,
  };
}

/** What every tool receives. Hosts (e.g. a SaaS) build this per user instead of from a local file. */
export type ToolContext = {
  google?: GoogleAuth;
  googleEmail?: string | null;
  bing?: BingAuth;
  pagespeedKey?: string;
  indexNowKey?: string;
  anthropic?: Anthropic;
};

export function contextFromConfig(cfg: SeoConfig = loadConfig()): ToolContext {
  return {
    google: cfg.google?.refreshToken ? googleAuthFromRefreshToken(cfg.google, cfg.google.refreshToken) : undefined,
    googleEmail: cfg.google?.email,
    bing: cfg.bingApiKey ? { apiKey: cfg.bingApiKey } : undefined,
    pagespeedKey: cfg.pagespeedKey,
    indexNowKey: cfg.indexNowKey,
    anthropic: cfg.anthropicKey ? new Anthropic({ apiKey: cfg.anthropicKey }) : undefined,
  };
}
