/**
 * Google OAuth 2.0 helpers (stateless). Storage of the refresh token is the caller's job:
 * the CLI keeps it in a local file, a hosted app keeps it (encrypted) in its database.
 */
import type { GoogleAuth } from "../types.ts";

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/webmasters.readonly",
  "https://www.googleapis.com/auth/analytics.readonly",
];

export type GoogleClient = { clientId: string; clientSecret: string; redirectUri: string };

export function googleAuthUrl(client: GoogleClient, state: string, opts: { codeChallenge?: string } = {}) {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
    ...(opts.codeChallenge ? { code_challenge: opts.codeChallenge, code_challenge_method: "S256" } : {}),
  }).toString();
  return u.toString();
}

type TokenResponse = {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
  error?: string;
  error_description?: string;
};

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const data = (await res.json()) as TokenResponse;
  if (!res.ok) throw new Error(`Google token error: ${data.error_description || data.error || res.status}`);
  return data;
}

export type GoogleTokens = { refreshToken: string; accessToken: string; expiresAt: number; scope: string; email: string | null };

/** Exchange an authorization code; verifies the read-only scopes were granted and a refresh token came back. */
export async function exchangeGoogleCode(client: GoogleClient, code: string, codeVerifier?: string): Promise<GoogleTokens> {
  const t = await tokenRequest({
    code,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    redirect_uri: client.redirectUri,
    grant_type: "authorization_code",
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
  });
  if (!t.refresh_token) throw new Error("Google returned no refresh token; revoke access at myaccount.google.com/permissions and connect again");
  for (const s of GOOGLE_SCOPES.slice(2)) {
    if (!t.scope.includes(s)) throw new Error(`Missing permission: ${s}. Tick every box on the Google consent screen.`);
  }
  let email: string | null = null;
  const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${t.access_token}` } });
  if (info.ok) email = ((await info.json()) as { email?: string }).email ?? null;
  return { refreshToken: t.refresh_token, accessToken: t.access_token, expiresAt: Date.now() + t.expires_in * 1000, scope: t.scope, email };
}

export async function refreshGoogleToken(client: Omit<GoogleClient, "redirectUri">, refreshToken: string) {
  const t = await tokenRequest({
    refresh_token: refreshToken,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    grant_type: "refresh_token",
  });
  return { accessToken: t.access_token, expiresAt: Date.now() + t.expires_in * 1000 };
}

/** In-memory GoogleAuth from a refresh token (refreshes 60s before expiry). */
export function googleAuthFromRefreshToken(client: Omit<GoogleClient, "redirectUri">, refreshToken: string): GoogleAuth {
  let cached: { accessToken: string; expiresAt: number } | null = null;
  return {
    async getAccessToken() {
      if (!cached || cached.expiresAt < Date.now() + 60_000) cached = await refreshGoogleToken(client, refreshToken);
      return cached.accessToken;
    },
  };
}
