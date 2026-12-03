import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { licenceStatus, proToolMessage, saveLicenceKey, verifyLicence } from "../src/licence.ts";
import { runSeoTool } from "../src/server.ts";
import { SeoToolError, type SeoTool } from "../src/tools.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUB = publicKey.export({ format: "jwk" }).x as string;
const now = Math.floor(Date.now() / 1000);

function issue(over: Record<string, unknown> = {}, opts: { prefix?: string; key?: typeof privateKey } = {}) {
  const payload = Buffer.from(JSON.stringify({ v: 1, plan: "all-access", sub: "cus_1", iat: now, exp: null, ...over })).toString("base64url");
  const input = `${opts.prefix ?? "CYS1"}.${payload}`;
  return `${input}.${sign(null, Buffer.from(input), opts.key ?? privateKey).toString("base64url")}`;
}

test("valid keys: all-access, founding, future expiry", () => {
  const a = verifyLicence(issue(), PUB);
  assert.ok(a.ok && a.licence.plan === "all-access" && a.licence.sub === "cus_1" && a.licence.exp === null);
  assert.ok(verifyLicence(issue({ plan: "founding" }), PUB).ok);
  assert.ok(verifyLicence(issue({ exp: now + 3600 }), PUB).ok);
});

test("invalid keys", () => {
  assert.deepEqual(verifyLicence(issue({ exp: now - 10 }), PUB), { ok: false, reason: "expired" });
  const other = generateKeyPairSync("ed25519").privateKey;
  assert.deepEqual(verifyLicence(issue({}, { key: other }), PUB), { ok: false, reason: "bad signature" });
  assert.equal(verifyLicence(issue({}, { prefix: "CYS2" }), PUB).ok, false);
  assert.equal(verifyLicence(issue({ plan: "free" }), PUB).ok, false);
  assert.equal(verifyLicence("garbage", PUB).ok, false);
  assert.equal(verifyLicence(undefined, PUB).ok, false);
  assert.equal(verifyLicence(issue(), undefined).ok, false); // real public key does not accept a throwaway signature
});

const probe = (name: string, pro: boolean): SeoTool => ({ name, title: name, description: name, input: z.object({}), pro, handler: async () => ({ ran: name }) });
const tools = [probe("seo_audit", true), probe("ai_visibility_check", true), probe("scan_page", false)];

test("gating: pro tools error without a key, free tools run; valid key unlocks", async () => {
  const home = mkdtempSync(join(tmpdir(), "seo-lic-"));
  const prev = { HOME: process.env.HOME, KEY: process.env.CANCELYOURSAAS_KEY };
  process.env.HOME = home;
  delete process.env.CANCELYOURSAAS_KEY;
  try {
    for (const t of ["seo_audit", "ai_visibility_check"])
      await assert.rejects(runSeoTool(t, {}, {} as never, tools, { publicKey: PUB }), (e: unknown) => e instanceof SeoToolError && e.message === proToolMessage(t));
    assert.equal(proToolMessage("seo_audit"), "seo_audit is part of All-Access. Get a key at https://cancelyoursaas.com/#pricing, then run: npx -y @cancelyoursaas/seo-mcp login <key> (or set CANCELYOURSAAS_KEY).");
    assert.deepEqual(await runSeoTool("scan_page", {}, {} as never, tools, { publicKey: PUB }), { ran: "scan_page" });

    process.env.CANCELYOURSAAS_KEY = issue({ exp: now - 5 }); // expired key still blocked
    await assert.rejects(runSeoTool("seo_audit", {}, {} as never, tools, { publicKey: PUB }), /All-Access/);

    process.env.CANCELYOURSAAS_KEY = issue();
    assert.deepEqual(await runSeoTool("seo_audit", {}, {} as never, tools, { publicKey: PUB }), { ran: "seo_audit" });

    delete process.env.CANCELYOURSAAS_KEY; // file source, first line
    const p = saveLicenceKey(issue());
    assert.equal(statSync(p).mode & 0o777, 0o600);
    assert.ok(licenceStatus(PUB).ok);
    writeFileSync(p, `${issue()}\nignored second line\n`);
    assert.ok(licenceStatus(PUB).ok);
  } finally {
    for (const [k, v] of [["HOME", prev.HOME], ["CANCELYOURSAAS_KEY", prev.KEY]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("cli: login <garbage> reports an invalid licence key; provider login still works", () => {
  const run = (...a: string[]) => spawnSync(process.execPath, ["src/cli.ts", "login", ...a], { encoding: "utf8", env: { ...process.env, SEO_MCP_CONFIG: join(mkdtempSync(join(tmpdir(), "seo-")), "c.json") } });
  const bad = run("garbage");
  assert.match(bad.stderr, /Invalid licence key: not a CYS1 licence key/);
  assert.equal(bad.status, 1);
  assert.match(run("pagespeed", "k").stderr, /Saved pagespeed key/);
});
