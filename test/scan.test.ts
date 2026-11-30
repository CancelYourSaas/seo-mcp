import assert from "node:assert/strict";
import { test } from "node:test";
import { aiBotAccess } from "../src/geo/bots.ts";
import { analyzePage, pageIssues } from "../src/scan/page.ts";
import { isAllowed, parseRobots } from "../src/scan/robots.ts";
import { assertPublicUrl } from "../src/scan/fetch.ts";

test("robots: longest match, allow on tie, wildcards, exact UA groups", () => {
  const r = parseRobots(`
User-agent: *
Disallow: /private
Allow: /private/ok
Disallow: /*.pdf$

User-agent: GPTBot
Disallow: /

User-agent: Google
Disallow: /g-only
Sitemap: https://x.se/sitemap.xml`);
  assert.equal(isAllowed(r, "Bingbot", "/"), true);
  assert.equal(isAllowed(r, "Bingbot", "/private/x"), false);
  assert.equal(isAllowed(r, "Bingbot", "/private/ok/y"), true);
  assert.equal(isAllowed(r, "Bingbot", "/a/file.pdf"), false);
  assert.equal(isAllowed(r, "Bingbot", "/a/file.pdf?x"), true);
  assert.equal(isAllowed(r, "GPTBot", "/anything"), false);
  // "Google" group must not capture Google-Extended (exact token match)
  assert.equal(isAllowed(r, "Google-Extended", "/g-only"), true);
  assert.deepEqual(r.sitemaps, ["https://x.se/sitemap.xml"]);
});

test("AI bot access separates search vs training blocks", () => {
  const r = parseRobots("User-agent: GPTBot\nDisallow: /\n\nUser-agent: PerplexityBot\nDisallow: /\n");
  const by = Object.fromEntries(aiBotAccess(r).map((b) => [b.token, b]));
  assert.equal(by.GPTBot.allowed, false);
  assert.equal(by.GPTBot.purpose, "training");
  assert.equal(by.PerplexityBot.allowed, false);
  assert.equal(by.PerplexityBot.purpose, "search");
  assert.equal(by["OAI-SearchBot"].allowed, true);
});

test("page analysis: SEO + GEO signals and issues", () => {
  const html = `<!doctype html><html lang="sv"><head><title>Hi</title>
    <link rel="canonical" href="/a">
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization"},{"@type":["WebSite"]}]}</script>
    </head><body><h1>One</h1><h1>Two</h1><h2>How does it work?</h2><ul><li>x</li></ul>
    <img src="a.png"><a href="/b">b</a><a href="https://other.com">o</a><a href="mailto:x@y.se">m</a></body></html>`;
  const m = analyzePage({ url: "https://site.se/a", status: 200, html });
  assert.equal(m.title, "Hi");
  assert.equal(m.canonical, "https://site.se/a");
  assert.deepEqual(m.jsonLdTypes.sort(), ["Organization", "WebSite"]);
  assert.deepEqual(m.internalLinks, ["https://site.se/b"]);
  assert.equal(m.externalLinkCount, 1);
  assert.equal(m.questionHeadings, 1);
  assert.equal(m.imgNoAlt, 1);
  const codes = pageIssues(m).map((i) => i.code);
  assert.ok(codes.includes("title_short"));
  assert.ok(codes.includes("h1_multiple"));
  assert.ok(codes.includes("meta_description_missing"));
  assert.ok(!codes.includes("ai_no_schema"));
});

test("page analysis flags JS-only SPA shells for AI crawlers", () => {
  const html = `<html><head><title>App shell title here</title><script src=a.js></script><script src=b.js></script><script src=c.js></script></head><body><div id="root"></div></body></html>`;
  const m = analyzePage({ url: "https://spa.se/", status: 200, html });
  assert.equal(m.likelyJsRendered, true);
  assert.ok(pageIssues(m).some((i) => i.code === "ai_js_only" && i.severity === "critical"));
});

test("noindex via X-Robots-Tag header", () => {
  const m = analyzePage({ url: "https://s.se/", status: 200, html: "<html><body>x</body></html>", xRobotsTag: "noindex" });
  assert.equal(m.noindex, true);
});

test("SSRF guard refuses internal targets", async () => {
  for (const u of ["http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[::ffff:a9fe:a9fe]/", "http://[64:ff9b::a00:1]/", "http://[fd00::1]/", "http://[::]/", "http://0.0.0.0/", "http://127.0.0.1/", "http://10.0.0.5/", "http://169.254.169.254/latest", "http://[::1]/", "file:///etc/passwd", "http://localhost:3069/"]) {
    await assert.rejects(assertPublicUrl(u), new RegExp("Refusing"), u);
  }
});

test("SSRF guard allows public addresses", async () => {
  await assertPublicUrl("http://8.8.8.8/");
  await assertPublicUrl("http://[2606:4700:4700::1111]/");
});

test("robots glob: semantics + no catastrophic backtracking", async () => {
  const { globMatch } = await import("../src/scan/robots.ts");
  assert.equal(globMatch("/private", "/private/x"), true);
  assert.equal(globMatch("/*.pdf$", "/a/b.pdf"), true);
  assert.equal(globMatch("/*.pdf$", "/a/b.pdf?x"), false);
  assert.equal(globMatch("/a*b", "/axxb/c"), true);
  assert.equal(globMatch("/a*b$", "/axxbc"), false);
  assert.equal(globMatch("/x", "/y"), false);
  const t = Date.now();
  globMatch("/*a*a*a*a*a*a*a*a*a*a*a*b", "/" + "a".repeat(5000));
  assert.ok(Date.now() - t < 500, "hostile pattern must stay fast");
});

test("pickGscProperty prefers the domain property, then the https root prefix", async () => {
  const { pickGscProperty } = await import("../src/google/api.ts");
  const sites = [{ siteUrl: "http://www.example.com/" }, { siteUrl: "https://example.com/blog/" }, { siteUrl: "https://www.example.com/" }, { siteUrl: "sc-domain:other.com" }];
  assert.equal(pickGscProperty("https://example.com", sites), "https://www.example.com/");
  assert.equal(pickGscProperty("example.com", [...sites, { siteUrl: "sc-domain:example.com" }]), "sc-domain:example.com");
  assert.equal(pickGscProperty("https://nope.com", sites), null);
});
