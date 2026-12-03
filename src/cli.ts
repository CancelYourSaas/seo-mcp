#!/usr/bin/env node
/**
 * seo-mcp CLI
 *   seo-mcp                          stdio MCP server (what MCP clients launch)
 *   seo-mcp http [--port 3100]       Streamable HTTP server; requires SEO_MCP_TOKEN (Bearer)
 *   seo-mcp login google             one-time browser login with your own Google OAuth client (Desktop app)
 *   seo-mcp login bing <api-key>     Bing Webmaster Tools API key
 *   seo-mcp login indexnow <key>     IndexNow key (host it at https://<site>/<key>.txt)
 *   seo-mcp login pagespeed <key>    Google API key for PageSpeed Insights
 *   seo-mcp login anthropic <key>    Claude key for AI-visibility checks + written tips
 *   seo-mcp login <key>              All-Access licence key (unlocks seo_audit, ai_visibility_check)
 *   seo-mcp licence                  show licence status
 *   seo-mcp status                   show what's connected
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { configPath, contextFromConfig, loadConfig, saveConfig } from "./config.ts";
import { exchangeGoogleCode, googleAuthUrl } from "./google/oauth.ts";
import { licenceFilePath, licenceStatus, saveLicenceKey, verifyLicence } from "./licence.ts";
import { createSeoServer, runSeoTool } from "./server.ts";

const [cmd, sub, value] = process.argv.slice(2);
const log = (...a: unknown[]) => console.error(...a); // stdout belongs to the MCP protocol

async function loginGoogle() {
  const cfg = loadConfig();
  let clientId = cfg.google?.clientId;
  let clientSecret = cfg.google?.clientSecret;
  if (!clientId || !clientSecret) {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    log("Create an OAuth client of type 'Desktop app' at https://console.cloud.google.com/apis/credentials");
    log("and enable: Search Console API, Google Analytics Data API, Google Analytics Admin API.\n");
    clientId = (await rl.question("Client ID: ")).trim();
    clientSecret = (await rl.question("Client secret: ")).trim();
    rl.close();
  }
  // Loopback redirect + PKCE (Google's recommended flow for installed apps).
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("hex");
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const client = { clientId, clientSecret, redirectUri: `http://127.0.0.1:${port}/callback` };
  const url = googleAuthUrl(client, state, { codeChallenge: challenge });
  log(`\nOpen this URL to connect Google:\n\n${url}\n`);
  const { spawn } = await import("node:child_process");
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
  spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();

  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for Google (5 min)")), 5 * 60_000);
    server.on("request", (req, res) => {
      const u = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      if (u.pathname !== "/callback") return void res.writeHead(404).end();
      const err = u.searchParams.get("error");
      const ok = !err && u.searchParams.get("state") === state && u.searchParams.get("code");
      res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html" }).end(ok ? "<h3>seo-mcp is connected. You can close this tab.</h3>" : `<h3>Login failed: ${err || "state mismatch"}</h3>`);
      clearTimeout(timer);
      if (ok) resolve(u.searchParams.get("code")!);
      else reject(new Error(`Google login failed: ${err || "state mismatch"}`));
    });
  }).finally(() => server.close());

  const tokens = await exchangeGoogleCode(client, code, verifier);
  saveConfig({ google: { clientId, clientSecret, refreshToken: tokens.refreshToken, email: tokens.email } });
  log(`Connected Google${tokens.email ? ` as ${tokens.email}` : ""}. Saved to ${configPath()}`);
}

async function serveHttp(port: number) {
  const token = process.env.SEO_MCP_TOKEN;
  if (!token || token.length < 16) throw new Error("Set SEO_MCP_TOKEN (16+ chars); clients send it as `Authorization: Bearer <token>`.");
  const handler = createMcpHandler(() => createSeoServer(() => contextFromConfig()));
  const expected = Buffer.from(`Bearer ${token}`);
  const authed = (req: IncomingMessage) => {
    const got = Buffer.from(req.headers.authorization || "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  createServer(async (req, res) => {
    if (!authed(req)) return void res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const request = new Request(`http://${req.headers.host || "localhost"}${req.url}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
    });
    const response = await handler.fetch(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) for await (const c of response.body) res.write(c);
    res.end();
  }).listen(port, () => log(`seo-mcp HTTP on http://localhost:${port}/ (Bearer SEO_MCP_TOKEN)`));
}

async function main() {
  if (!cmd) {
    serveStdio(() => createSeoServer(() => contextFromConfig()));
    return;
  }
  if (cmd === "http") return serveHttp(Number(process.argv[process.argv.indexOf("--port") + 1]) || 3100);
  if (cmd === "status") return void console.log(JSON.stringify(await runSeoTool("status", {}, contextFromConfig()), null, 2));
  if (cmd === "licence") {
    const st = licenceStatus();
    if (!st.ok) return log(st.reason === "missing" ? `Licence: missing (run: seo-mcp login <key>, or set CANCELYOURSAAS_KEY)` : `Licence: invalid (${st.reason})`);
    const { plan, sub, exp } = st.licence;
    return log(`Licence: valid\nPlan: ${plan}\nCustomer: ${sub}\nExpires: ${exp === null ? "never" : new Date(exp * 1000).toISOString().slice(0, 10)}`);
  }
  if (cmd === "login") {
    const keys: Record<string, keyof ReturnType<typeof loadConfig>> = { bing: "bingApiKey", indexnow: "indexNowKey", pagespeed: "pagespeedKey", anthropic: "anthropicKey" };
    if (sub && sub !== "google" && !keys[sub]) {
      const v = verifyLicence(sub);
      if (!v.ok) {
        log(`Invalid licence key: ${v.reason}.`);
        process.exitCode = 1;
        return;
      }
      saveLicenceKey(sub);
      return log(`Licence saved to ${licenceFilePath()}\nPlan: ${v.licence.plan}\nCustomer: ${v.licence.sub}`);
    }
    if (sub === "google") return loginGoogle();
    if (sub && keys[sub] && value) {
      saveConfig({ [keys[sub]]: value.trim() });
      return log(`Saved ${sub} key to ${configPath()}`);
    }
  }
  log("Usage: seo-mcp [http [--port N] | status | login google | login <bing|indexnow|pagespeed|anthropic> <key> | login <licence-key> | licence]");
  process.exitCode = 1;
}

main().catch((e) => {
  log(e instanceof Error ? e.message : e);
  process.exit(1);
});
