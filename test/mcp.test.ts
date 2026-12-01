// End-to-end over the real stdio transport: spawn the built CLI like an MCP client would.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("stdio MCP: initialize, list tools, call tools", async () => {
  const env = { ...process.env, HOME: mkdtempSync(join(tmpdir(), "seo-home-")), SEO_MCP_CONFIG: join(mkdtempSync(join(tmpdir(), "seo-mcp-")), "c.json") };
  for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN", "BING_API_KEY", "ANTHROPIC_API_KEY", "CANCELYOURSAAS_KEY"]) delete env[k];
  const child = spawn(process.execPath, [join(import.meta.dirname, "../dist/cli.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const waiters = new Map<number, (m: any) => void>();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      waiters.get(m.id)?.(m);
    }
  });
  let id = 0;
  const rpc = (method: string, params: unknown = {}) =>
    new Promise<any>((resolve) => {
      const n = ++id;
      waiters.set(n, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    });
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.result.serverInfo.name, "seo-mcp");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const list = await rpc("tools/list");
    const names = list.result.tools.map((t: { name: string }) => t.name);
    for (const n of ["status", "google_search_performance", "bing_search_performance", "indexnow_submit", "crawl_site", "scan_page", "ai_readiness", "ai_visibility_check", "seo_audit"]) assert.ok(names.includes(n), n);
    const status = await rpc("tools/call", { name: "status", arguments: {} });
    assert.equal(JSON.parse(status.result.content[0].text).google.connected, false);
    const noGoogle = await rpc("tools/call", { name: "google_list_sites", arguments: {} });
    assert.equal(noGoogle.result.isError, true);
    assert.match(noGoogle.result.content[0].text, /seo-mcp login google/);
    const ssrf = await rpc("tools/call", { name: "scan_page", arguments: { url: "http://169.254.169.254/latest" } });
    assert.equal(ssrf.result.isError, true);
    assert.match(ssrf.result.content[0].text, /Refusing/);
    for (const name of ["seo_audit", "ai_visibility_check"]) {
      assert.match(list.result.tools.find((t: { name: string }) => t.name === name).description, /^\(All-Access\)/);
      const gated = await rpc("tools/call", { name, arguments: { url: "https://example.com", site: "example.com", prompts: ["x y z"] } });
      assert.equal(gated.result.isError, true);
      assert.equal(gated.result.content[0].text, `${name} is part of All-Access. Get a key at https://cancelyoursaas.com/#pricing, then run: npx -y @cancelyoursaas/seo-mcp login <key> (or set CANCELYOURSAAS_KEY).`);
    }
  } finally {
    child.kill();
  }
});
