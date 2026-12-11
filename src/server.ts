import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/server";
import type { ToolContext } from "./config.ts";
import { SeoToolError, seoTools, type SeoTool } from "./tools.ts";
const { version } = createRequire(import.meta.url)("../package.json") as { version: string }; // same path from src/ and dist/

export const SERVER_INSTRUCTIONS = `seo-mcp: rank websites in Google, Bing and AI answer engines (ChatGPT search, Claude, Perplexity, Google AI Overviews, Copilot).
Start with status. No account needed for crawl_site, scan_page, ai_readiness and page_speed; Google and Bing tools need a connected account.
For a full picture call seo_audit; for one page call scan_page. Ground advice in returned numbers and cite URLs.`;

/** Run one tool with argument validation; returns plain data or throws (SeoToolError = user-facing). */
export async function runSeoTool(name: string, args: unknown, ctx: ToolContext, tools: SeoTool[] = seoTools) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new SeoToolError(`Unknown tool ${name}`);
  const parsed = t.input.safeParse(args ?? {});
  if (!parsed.success) throw new SeoToolError(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return t.handler(ctx, parsed.data as Record<string, unknown>);
}

/** MCP server exposing the tools. `getContext` lets HTTP hosts build credentials per request. */
export function createSeoServer(getContext: () => ToolContext | Promise<ToolContext>, tools: SeoTool[] = seoTools) {
  const server = new McpServer({ name: "seo-mcp", version }, { instructions: SERVER_INSTRUCTIONS });
  for (const t of tools) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: t.input, annotations: { readOnlyHint: Boolean(t.readOnly), openWorldHint: true } },
      async (args: unknown) => {
        try {
          const data = await t.handler(await getContext(), args as Record<string, unknown>);
          return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
        } catch (e) {
          if (!(e instanceof SeoToolError)) console.error(`[seo-mcp] ${t.name} failed:`, e);
          return { isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] };
        }
      },
    );
  }
  return server;
}
