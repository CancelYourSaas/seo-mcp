/**
 * All-Access licence keys, verified offline.
 * Key = `CYS1.<payload>.<sig>`; payload = base64url(JSON {v, plan, sub, iat, exp}); sig = Ed25519 over "CYS1.<payload>".
 */
import { createPublicKey, verify } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const LICENCE_PUBLIC_KEY = "X468pJEdPjbS2uTC-z5-3oJYI4BP12x0RQ3lsAp5rJo";
const PLANS = ["all-access", "founding"];

export type LicenceInfo = { plan: string; sub: string; iat: number; exp: number | null };
export type LicenceCheck = { ok: true; licence: LicenceInfo } | { ok: false; reason: string };

export function verifyLicence(key: string | undefined, publicKey = LICENCE_PUBLIC_KEY, nowSeconds = Math.floor(Date.now() / 1000)): LicenceCheck {
  const parts = (key ?? "").trim().split(".");
  if (parts.length !== 3 || parts[0] !== "CYS1") return { ok: false, reason: "not a CYS1 licence key" };
  const [prefix, payload, sig] = parts;
  try {
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
    if (!verify(null, Buffer.from(`${prefix}.${payload}`), pub, Buffer.from(sig, "base64url"))) return { ok: false, reason: "bad signature" };
    const p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (p?.v !== 1 || !PLANS.includes(p.plan) || typeof p.sub !== "string") return { ok: false, reason: "unsupported plan" };
    const exp = p.exp === null || p.exp === undefined ? null : Number(p.exp);
    if (exp !== null && !(exp > nowSeconds)) return { ok: false, reason: "expired" };
    return { ok: true, licence: { plan: p.plan, sub: p.sub, iat: Number(p.iat) || 0, exp } };
  } catch {
    return { ok: false, reason: "malformed key" };
  }
}

export function licenceFilePath() {
  return join(homedir(), ".config", "cancelyoursaas", "licence");
}

/** Env CANCELYOURSAAS_KEY, else the first line of the licence file. */
export function readLicenceKey(): string | undefined {
  const env = process.env.CANCELYOURSAAS_KEY?.trim();
  if (env) return env;
  try {
    return readFileSync(licenceFilePath(), "utf8").split(/\r?\n/)[0].trim() || undefined;
  } catch {
    return undefined;
  }
}

export function saveLicenceKey(key: string) {
  const p = licenceFilePath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${key.trim()}\n`, { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

export function licenceStatus(publicKey?: string): LicenceCheck | { ok: false; reason: "missing" } {
  const key = readLicenceKey();
  return key ? verifyLicence(key, publicKey) : { ok: false, reason: "missing" };
}

export const proToolMessage = (tool: string) =>
  `${tool} is part of All-Access. Get a key at https://cancelyoursaas.com/#pricing, then run: npx -y @cancelyoursaas/seo-mcp login <key> (or set CANCELYOURSAAS_KEY).`;
