# seo-mcp

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-cancelyoursaas-seo-mcp-3e0b556e/badge.svg)](https://www.tensorblock.co/mcp/servers/github-cancelyoursaas-seo-mcp-3e0b556e)

[![seo-mcp MCP server](https://glama.ai/mcp/servers/CancelYourSaas/seo-mcp/badges/score.svg)](https://glama.ai/mcp/servers/CancelYourSaas/seo-mcp)

An MCP server that helps your agent rank a site in **Google, Bing and AI answer engines** (ChatGPT search, Claude, Perplexity, Google AI Overviews, Copilot).

- **Google**: Search Console performance (query/page/device/country/date, period compare), URL Inspection, sitemaps, GA4 reports (incl. AI referral traffic), PageSpeed / Core Web Vitals
- **Bing**: Webmaster Tools queries/pages/traffic, crawl health, URL info, keyword research, URL submission, **IndexNow**
- **Crawler**: robots-aware, sitemap-seeded; broken pages/links, redirects, titles, meta, canonicals, noindex, duplicates, orphans, schema
- **AI search**: readiness score (AI crawler access, JS-only content, structured data, answer-ready structure, freshness, llms.txt) and live **AI-visibility checks** (is your site cited for a prompt, and who is instead)
- **seo_audit**: everything combined into a ranked action plan (create / improve / prune / consolidate / redirect)

Runs locally with **your own keys**. Nothing is sent anywhere except the APIs you connect.

## Install

Claude Code:

```bash
claude mcp add seo -- npx -y @cancelyoursaas/seo-mcp
```

Any MCP client (JSON config):

```json
{ "mcpServers": { "seo": { "command": "npx", "args": ["-y", "@cancelyoursaas/seo-mcp"] } } }
```

Crawling, `scan_page`, `ai_readiness` and `page_speed` work with no setup (`page_speed` shares a free Google quota; if it runs out, add your own key with `login pagespeed <key>` below).

## Everything is free

Every tool works with no licence key and no account. `status`, `crawl_site`, `scan_page`, `ai_readiness`, `page_speed` need nothing. `seo_audit` combines whatever you have connected (a site crawl alone works). The Google, Bing, GA4 and IndexNow tools use your own accounts, and `ai_visibility_check` needs your own `ANTHROPIC_API_KEY`.

## Connect data sources (optional)

```bash
npx @cancelyoursaas/seo-mcp login google            # browser login, your own OAuth client (below)
npx @cancelyoursaas/seo-mcp login bing <api-key>     # Bing Webmaster Tools → Settings → API access
npx @cancelyoursaas/seo-mcp login indexnow <key>     # host https://<site>/<key>.txt containing the key
npx @cancelyoursaas/seo-mcp login pagespeed <key>    # free Google API key (enable PageSpeed Insights API); needed once the shared quota runs out
npx @cancelyoursaas/seo-mcp login anthropic <key>    # AI-visibility checks + written action plans
npx @cancelyoursaas/seo-mcp status
```

Keys are stored in `~/.config/seo-mcp/config.json` (mode 600). Change the location with `SEO_MCP_CONFIG`. Environment variables override the file: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `BING_API_KEY`, `INDEXNOW_KEY`, `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`.

**Google OAuth client:**

1. In Google Cloud Console → APIs & Services, enable *Google Search Console API*, *Google Analytics Data API* and *Google Analytics Admin API*.
2. Create an OAuth client of type **Desktop app**.
3. Run `login google` and paste the client ID and secret.

Access is read-only (`webmasters.readonly`, `analytics.readonly`).

## HTTP mode

```bash
SEO_MCP_TOKEN=$(openssl rand -hex 24) npx @cancelyoursaas/seo-mcp http --port 3100
```

Clients connect to `http://host:3100/` with `Authorization: Bearer $SEO_MCP_TOKEN`.

## As a library

```ts
import { crawlSite, aiReadiness, searchAnalytics, googleAuthFromRefreshToken, bing, runAudit } from "@cancelyoursaas/seo-mcp";
```

All engine functions are stateless: Google calls take a `GoogleAuth` (`{ getAccessToken() }`), Bing calls take `{ apiKey }`, and the crawler exposes `crawlStep()` over a serializable state, so serverless hosts can run long crawls in chunks.

## Development

```bash
npm install && npm run build && npm test   # Node ≥ 22.18 (runs .ts tests natively)
# From source: use `node dist/cli.js` in place of `npx -y @cancelyoursaas/seo-mcp`
```

## Install as a Claude plugin

The `plugin/` folder is a Claude plugin bundle (`plugin/.claude-plugin/plugin.json` and `plugin/.mcp.json`). Installing it registers this server as `seo`, started with `npx -y @cancelyoursaas/seo-mcp@0.3.2`. The version is pinned to the release the plugin was published with. It needs Node 18+.

The plugin folder is not part of the npm package and adds no hooks, commands or settings of its own.

What it runs and contacts. The plugin runs the npm package above. It fetches the sites you point it at (robots.txt, sitemaps, pages). After `login google` it calls the Search Console and GA4 APIs with read-only scopes; `page_speed` calls Google's PageSpeed API; Bing Webmaster and IndexNow are called only with your Bing key or IndexNow key, and `bing_submit_urls` and `indexnow_submit` send URL lists to Bing. When an Anthropic key is configured (`login anthropic`, or `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` in the environment), `ai_visibility_check` sends your prompts to the Anthropic API, and `seo_audit` sends a summary of the audit (site name, URLs, queries and metrics) to write its action plan. `GOOGLE_API_KEY` in the environment is used as the PageSpeed key. Keys and the Google refresh token are stored in `~/.config/seo-mcp/config.json` (mode 0600). The optional HTTP mode is not started by the plugin. The server has no telemetry.

## Try it on Glama

[seo-mcp on Glama](https://glama.ai/mcp/servers/CancelYourSaas/seo-mcp) lists every tool this server exposes with its quality score, and you can test it online in the [MCP Inspector](https://glama.ai/mcp/inspector) before installing.

## License

[MIT](LICENSE). Free to use, change and share, including at work.
