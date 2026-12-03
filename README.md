# seo-mcp

An MCP server that helps your agent rank a site in **Google, Bing and AI answer engines** (ChatGPT search, Claude, Perplexity, Google AI Overviews, Copilot).

- **Google**: Search Console performance (query/page/device/country/date, period compare), URL Inspection, sitemaps, GA4 reports (incl. AI referral traffic), PageSpeed / Core Web Vitals
- **Bing**: Webmaster Tools queries/pages/traffic, crawl health, URL info, keyword research, URL submission, **IndexNow**
- **Crawler**: robots-aware, sitemap-seeded; broken pages/links, redirects, titles, meta, canonicals, noindex, duplicates, orphans, schema
- **AI search**: readiness score (AI crawler access, JS-only content, structured data, answer-ready structure, freshness, llms.txt) and live **AI-visibility checks** (All-Access; is your site cited for a prompt, and who is instead)
- **seo_audit** (All-Access): everything combined into a ranked action plan (create / improve / prune / consolidate / redirect)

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

## Free vs All-Access

Free, no key: `status`, `crawl_site`, `scan_page`, `ai_readiness`, `page_speed`, and all Google, Bing, GA4 and IndexNow tools (with your own accounts).

All-Access key required: `ai_visibility_check` and `seo_audit`. They are listed for everyone; without a key they return an error with how to get one. Get a key at https://cancelyoursaas.com/#pricing, then:

```bash
npx -y @cancelyoursaas/seo-mcp login <key>     # saves it to ~/.config/cancelyoursaas/licence (mode 600)
npx -y @cancelyoursaas/seo-mcp licence         # shows plan, customer id and expiry (never the key)
```

Or set `CANCELYOURSAAS_KEY`. Keys are checked offline; nothing is sent anywhere.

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

## License

[Elastic License 2.0](LICENSE) (source-available). Free to use, including at work. You may not offer it to others as
a hosted or managed service, or remove or work around any license checks. For other terms, contact
support@cancelyoursaas.com.
