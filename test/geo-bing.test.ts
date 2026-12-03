import assert from "node:assert/strict";
import { test } from "node:test";
import { pageSpeed } from "../src/google/api.ts";
import { bing, indexNow, parseMsDate } from "../src/bing.ts";
import { extractVisibility } from "../src/geo/visibility.ts";
import { findingKey } from "../src/audit/index.ts";

test("extractVisibility: mention vs citation vs competitors", () => {
  const content = [
    { type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://www.mysite.se/guide" }, { type: "web_search_result", url: "https://rival.com/x" }] },
    {
      type: "text",
      text: "Top picks: Rival and MySite.",
      citations: [
        { type: "web_search_result_location", url: "https://rival.com/x" },
        { type: "web_search_result_location", url: "https://rival.com/y" },
        { type: "web_search_result_location", url: "https://blog.third.io/z" },
      ],
    },
  ];
  const v = extractVisibility(content, "mysite.se", ["MySite"]);
  assert.deepEqual([v.mentioned, v.cited, v.retrieved], [true, false, true]);
  assert.deepEqual(v.competitors, ["rival.com", "blog.third.io"]);
  const c = extractVisibility([{ type: "text", text: "x", citations: [{ type: "web_search_result_location", url: "https://shop.mysite.se/p" }] }], "mysite.se", []);
  assert.equal(c.cited, true);
});

test("finding identity ignores changing numbers", () => {
  assert.equal(findingKey({ category: "crawl", title: "Broken page (404) — 3 pages" }), findingKey({ category: "crawl", title: "Broken page (404) — 4 pages" }));
});

test("Bing: /Date()/ parsing", () => {
  assert.equal(parseMsDate("/Date(1316156400000-0700)/"), "2011-09-16T07:00:00.000Z");
  assert.equal(parseMsDate("nope"), null);
});

test("Bing client: envelope, __type stripping, dates, errors, POST body", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const u = new URL(String(url));
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    if (u.searchParams.get("apikey") === "bad") return json({ ErrorCode: 3, Message: "ERROR!!! InvalidApiKey" }, 400);
    if (u.pathname.endsWith("/GetQueryStats"))
      return json({ d: [{ __type: "QueryStats:#Microsoft.Bing.Webmaster.Api", Query: "seo", Clicks: 4, Impressions: 90, AvgClickPosition: 3, AvgImpressionPosition: 5, Date: "/Date(1316156400000-0700)/" }] });
    if (u.pathname.endsWith("/SubmitUrlBatch")) return json({ d: null });
    if (u.pathname.endsWith("/indexnow")) return new Response("", { status: 202 });
    return json({ d: [] });
  }) as typeof fetch;
  try {
    const rows = await bing.queryStats({ apiKey: "k" }, "https://x.se/");
    assert.deepEqual(rows, [{ Query: "seo", Clicks: 4, Impressions: 90, AvgClickPosition: 3, AvgImpressionPosition: 5, Date: "2011-09-16T07:00:00.000Z" }]);
    assert.equal(new URL(calls[0].url).searchParams.get("siteUrl"), "https://x.se/");
    await assert.rejects(bing.listSites({ apiKey: "bad" }), /API key is invalid/);
    await bing.submitUrls({ apiKey: "k" }, "https://x.se/", ["https://x.se/a"]);
    const post = calls.at(-1)!;
    assert.equal(post.init?.method, "POST");
    assert.deepEqual(JSON.parse(String(post.init?.body)), { siteUrl: "https://x.se/", urlList: ["https://x.se/a"] });
    const r = await indexNow({ host: "x.se", key: "abcd1234-key", urls: ["https://x.se/a"] });
    assert.deepEqual([r.ok, r.status], [true, 202]);
    await assert.rejects(indexNow({ host: "x.se", key: "bad key!", urls: [] }), /IndexNow key/);
  } finally {
    globalThis.fetch = real;
  }
});

test("pageSpeed: 429 gives a short message without the project number", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "Quota exceeded for ... project_number:12345" } }), { status: 429 })) as typeof fetch;
  try {
    await assert.rejects(pageSpeed("https://x.se/", "mobile", ""), (e: Error) => /shared free quota/.test(e.message) && /login pagespeed/.test(e.message) && !/12345/.test(e.message));
  } finally {
    globalThis.fetch = real;
  }
});
