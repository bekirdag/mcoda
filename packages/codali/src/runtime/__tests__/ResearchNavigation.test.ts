import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionController, type SessionEvent } from "../SessionController.js";
import { orchestrationHash, type ExperimentSwitches, type OrchestrationConfig } from "../../config/OrchestrationConfig.js";
import type { Provider, ProviderResponse } from "../../providers/ProviderTypes.js";
import type { ToolDefinition } from "../../tools/ToolTypes.js";
import { DocdexClient } from "../../docdex/DocdexClient.js";
import { ResearchNavigation } from "../ResearchNavigation.js";
import { createBrowserTools, snapshotLinkList } from "../../tools/browser/BrowserTool.js";

// Fresh variant written for the navigation switch (a canal trust's notices);
// it comes from no benchmark task.

const window = (snapshotId: string, url: string, offset: number, content: string, totalChars: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ snapshotId, url, httpStatus: 200, evidenceStatus: "retrieved", offset, nextOffset: offset + content.length < totalChars ? offset + content.length : null, totalChars, ...extra, content });

test("a page stays on offer until nearly all of it was shown or keyword reads found nothing", () => {
  const navigation = new ResearchNavigation();
  assert.equal(navigation.guidance(), undefined);
  assert.equal(navigation.note("docdex_web_research", { query: "x" }, JSON.stringify({ pages: [] })), undefined);
  assert.equal(navigation.note("browser_open", { url: "https://trust.example/notices" }, "not json"), undefined);
  const first = navigation.note("browser_open", { url: "https://trust.example/notices" }, window("snap-1", "https://trust.example/notices", 0, "a".repeat(2000), 9000, { links: { offset: 7400, count: 31 } }));
  assert.deepEqual(first, { tool: "browser_open", snapshotId: "snap-1", url: "https://trust.example/notices", offset: 0, chars: 2000, totalChars: 9000, linksShown: 0, nextOffset: 2000 });
  assert.deepEqual(navigation.partlyRead(), [{ snapshotId: "snap-1", url: "https://trust.example/notices", totalChars: 9000, shownChars: 2000, keywordReads: 0, missedReads: 0, linkList: { offset: 7400, links: 31 }, linksShown: 0 }]);
  const note = navigation.guidance()!;
  assert.match(note, /"snapshotId":"snap-1","shownChars":2000,"totalChars":9000,"linkList":\{"offset":7400,"links":31\}/);
  assert.match(note, /prefer a short browser_read keyword/);
  assert.match(note, /Search again when the site offers no route/);
  // The same window again adds nothing; an overlapping one adds only its new part.
  navigation.note("browser_read", { snapshotId: "snap-1", offset: 0 }, window("snap-1", "https://trust.example/notices", 0, "a".repeat(2000), 9000));
  navigation.note("browser_read", { snapshotId: "snap-1", query: "stoppage" }, window("snap-1", "https://trust.example/notices", 1500, "a".repeat(2000), 9000, { matchFound: true }));
  assert.deepEqual([navigation.partlyRead()[0].shownChars, navigation.partlyRead()[0].keywordReads], [3500, 1]);
  // The link list read: its addresses are counted as shown.
  const links = Array.from({ length: 3 }, (_, index) => `- link "Notice ${index}"\n  - /url: https://trust.example/notices/${index}`).join("\n") + "\n";
  assert.equal(navigation.note("browser_read", { snapshotId: "snap-1", offset: 7400 }, window("snap-1", "https://trust.example/notices", 7400, links, 9000))!.linksShown, 3);
  assert.equal(navigation.partlyRead()[0].linksShown, 3);
  // Two keyword reads that find nothing close the page, with the reason kept.
  for (const query of ["dredging", "towpath"]) assert.equal(navigation.note("browser_read", { snapshotId: "snap-1", query }, JSON.stringify({ snapshotId: "snap-1", url: "https://trust.example/notices", query, matchFound: false }))!.matchFound, false);
  assert.deepEqual(navigation.partlyRead(), []);
  assert.deepEqual(navigation.closed(), [{ snapshotId: "snap-1", url: "https://trust.example/notices", reason: "keyword_reads_found_nothing" }]);
  assert.equal(navigation.guidance(), undefined);
  navigation.note("browser_read", { snapshotId: "snap-1", query: "new route" }, window("snap-1", "https://trust.example/notices", 4600, "A different section.", 9000, { matchFound: true }));
  assert.equal(navigation.partlyRead()[0].missedReads, 0, "a changed query can reuse the page");
  navigation.expire("snap-1");
  assert.equal(navigation.guidance(), undefined);
  assert.equal(navigation.closed()[0].reason, "snapshot_expired");
});

test("pages read through, refused pages and short pages are not offered; the most recent six are", () => {
  const navigation = new ResearchNavigation();
  navigation.note("browser_open", {}, window("snap-1", "https://trust.example/short", 0, "b".repeat(900), 900));
  navigation.note("browser_open", {}, JSON.stringify({ snapshotId: "snap-2", url: "https://trust.example/gone", httpStatus: 404, evidenceStatus: "http_error", offset: 0, totalChars: 5000, content: "Not found" }));
  navigation.note("browser_open", {}, window("snap-3", "https://trust.example/long", 0, "c".repeat(2400), 4000));
  navigation.note("browser_read", { snapshotId: "snap-3", offset: 2400 }, window("snap-3", "https://trust.example/long", 2400, "c".repeat(1400), 4000));
  assert.deepEqual(navigation.partlyRead(), []);
  assert.deepEqual(navigation.closed().map(page => page.reason), ["shown_at_least_90_percent", "not_retrieved", "shown_at_least_90_percent"]);
  for (let index = 10; index < 18; index++) navigation.note("browser_open", {}, window(`snap-${index}`, `https://trust.example/page/${index}`, 0, "d".repeat(1000), 8000));
  assert.deepEqual(navigation.partlyRead().map(page => page.snapshotId), ["snap-17", "snap-16", "snap-15", "snap-14", "snap-13", "snap-12"]);
});

test("a browser eviction removes the old pointer as soon as the new snapshot arrives", () => {
  const navigation = new ResearchNavigation();
  navigation.note("browser_open", {}, window("snap-old", "https://works.example/old", 0, "Older page.", 8000, { links: { offset: 6500, count: 19 } }));
  navigation.note("browser_open", {}, window("snap-new", "https://works.example/new", 0, "A short page.", 13, { expiredSnapshots: ["snap-old"] }));
  assert.deepEqual(navigation.partlyRead(), []);
  assert.equal(navigation.closed().find(p => p.snapshotId === "snap-old")?.reason, "snapshot_expired");
});

test("a reopened snapshot ID starts with the URL and ranges from the new receipt", () => {
  const nav = new ResearchNavigation();
  nav.note("browser_open", {}, window("shared", "https://works.example/old", 0, "x".repeat(4000), 8000, {links:{offset:7500,count:30}}));
  nav.expire("shared");
  nav.note("browser_open", {}, window("shared", "https://works.example/new", 0, "new", 5000, {links:{offset:4750,count:1}}));
  const fresh = nav.partlyRead()[0];
  assert.equal(fresh.url,"https://works.example/new");
  assert.equal(fresh.shownChars,3);
  assert.deepEqual(fresh.linkList,{offset:4750, links:1});
  assert.deepEqual(nav.closed(),[]);
});

test("a returned address on a fully visible hub and an unread link list both remain eligible", () => {
  const nav = new ResearchNavigation(), hub = "https://works.example/hub", permit = "https://works.example/permit";
  const text = `- link "Permit terms"\n  - /url: ${permit}`;
  nav.note("browser_open", {url:hub}, window("hub", hub, 0, text, text.length));
  assert.deepEqual(nav.partlyRead()[0].returnedLinks,[{url:permit,label:"Permit terms"}]);
  assert.ok(nav.guidance()?.includes(permit));
  nav.note("browser_open", {url:permit}, window("permit", permit,0,"The permit terms.",17));
  assert.deepEqual(nav.partlyRead(), []);
  nav.note("browser_open", {url:hub}, window("tail",hub,0,"x".repeat(950),1000,{links:{offset:970,count:1}}));
  assert.equal(nav.partlyRead()[0].linkList?.offset,970);
});

test("the link list of a snapshot is located by its heading and counted", () => {
  assert.equal(snapshotLinkList("Plain text with no links."), undefined);
  const text = `${"Body text. ".repeat(300)}`;
  const content = `${text}\n\nSource links (first 128, bounded; not additional retrieved evidence):\n- link "Stoppages"\n  - /url: https://trust.example/stoppages\n- link "Tolls"\n  - /url: https://trust.example/tolls`;
  assert.deepEqual(snapshotLinkList(content), { offset: text.length + 2, count: 2 });
  assert.ok(content.slice(text.length + 2).startsWith("Source links"));
});

test("with linkIndex the page tools say where the link list starts; without it they do not", async () => {
  const body = Array.from({ length: 60 }, (_, index) => `<p>Paragraph ${index} about the canal trust's winter works programme and its stoppages.</p>`).join("");
  const html = `<html><head><title>Winter works</title></head><body><main><h1>Winter works</h1>${body}<p><a href="/stoppages/2027">Stoppage list</a> and <a href="/tolls">tolls</a>.</p></main></body></html>`;
  const fetcher = (async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
  for (const linkIndex of [true, false]) {
    const [open, read] = createBrowserTools({ executablePath: "/nonexistent/browser-binary", timeoutMs: 5000, fetcher, linkIndex });
    // No browser at that path: the page is read with one plain request, served here from memory.
    const data = JSON.parse((await open.handler({ url: "https://trust.example/works" }, { workspaceRoot: "." })).output);
    assert.ok(data.totalChars > data.content.length, "the first window does not reach the end of the page");
    assert.doesNotMatch(data.content, /\/url:/);
    if (!linkIndex) { assert.equal(data.links, undefined); continue; }
    assert.equal(data.links.count, 2);
    const list = JSON.parse((await read.handler({ snapshotId: data.snapshotId, offset: data.links.offset }, { workspaceRoot: "." })).output);
    assert.match(list.content, /^Source links[\s\S]*\/url: https:\/\/trust\.example\/stoppages\/2027[\s\S]*\/url: https:\/\/trust\.example\/tolls/);
    assert.deepEqual(list.links, data.links);
  }
});

const base: OrchestrationConfig = { schemaVersion: 1, profile: "test", providers: { local: { adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" } }, models: { model: { provider: "local", catalogId: "test", revision: "1", operations: ["chat.completions"], contextWindow: 32768, maxOutputTokens: 2048, supportsTools: true } }, bindings: { lead: { candidates: ["model"] }, router: { useBinding: "lead" }, reviewer: { useBinding: "lead" } } };
const reply = (content: string): ProviderResponse => ({ message: { role: "assistant", content }, usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 } });
const call = (id: string, name: string, args: Record<string, unknown>) => ({ ...reply(""), toolCalls: [{ id, name: "codali", args: { name, args } }] });

/** Page tools that serve one long page from memory, shaped like the real ones. */
const pageTools = (url: string, content: string, linkIndex: boolean): ToolDefinition[] => {
  const page = (offset: number, extra: Record<string, unknown> = {}) => { const list = linkIndex ? snapshotLinkList(content) : undefined; return { output: window("snap-1", url, offset, content.slice(offset, offset + 1800), content.length, { ...(list ? { links: list } : {}), ...extra }) }; };
  return [
    { name: "browser_open", capability: "browser", readOnly: true, description: "Open a page.", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false }, handler: async () => page(0) },
    { name: "browser_read", capability: "browser_snapshot", readOnly: true, description: "Read a saved page.", inputSchema: { type: "object", properties: { snapshotId: { type: "string" }, query: { type: "string" }, offset: { type: "integer" } }, required: ["snapshotId"], additionalProperties: false },
      handler: async args => { const input = args as { query?: string; offset?: number }; const at = input.query ? content.indexOf(input.query) : input.offset ?? 0; return at < 0 ? { output: JSON.stringify({ snapshotId: "snap-1", url, query: input.query, matchFound: false }) } : page(input.query ? Math.max(0, at - 100) : at, input.query ? { matchFound: true } : {}); } },
  ];
};

test("researchNavigation: an opened page with unseen text is offered for a keyword or link read, and each read is recorded", async t => {
  const url = "https://trust.example/notices";
  const body = `${"The trust publishes its notices here, newest first. ".repeat(80)}Lock 14 reopens on 19 February 2027 after the gate replacement. ${"Older notices follow below. ".repeat(60)}`;
  const content = `${body}\n\nSource links (first 128, bounded; not additional retrieved evidence):\n- link "Lock 14 works"\n  - /url: https://trust.example/notices/lock-14\n- link "Tolls"\n  - /url: https://trust.example/tolls`;
  const answer = "Lock 14 reopens on 19 February 2027 (https://trust.example/notices).";
  const run = async (experiments: ExperimentSwitches | undefined, oversized = false) => {
    t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
    t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
    t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: "https://news.example/canal", content: "A local report says lock 14 is closed for gate replacement this winter." }], discoveries: [{url:"https://trust.example/permit"}] }));
    const config = structuredClone(base);
    config.interaction = { strategy: "adaptive", maxModelCalls: 12, maxTotalTokens: 400000, timeoutMs: 1_800_000, ...(experiments ? { experiments } : {}) };
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-navigation-")));
    const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-navigation-state-"));
    t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
    const events: SessionEvent[] = [], notes: string[] = [];
    let calls = 0;
    const provider: Provider = { name: "fixture", supportsToolCalls: true, generate: async request => {
      calls++;
      if (/Evidence audit/.test(request.messages[0].content)) return reply(JSON.parse(request.messages.at(-1)!.content).draft);
      notes.push(request.messages.filter(message => message.role === "user").map(message => message.content).find(text => text.startsWith("Pages opened in this investigation")) ?? "");
      if (calls === 1) return call("open", "browser_open", { url });
      if (calls === 2) return call("search", "docdex_web_research", { query: "lock 14 reopening date" });
      if (calls === 3) return call("read", "browser_read", { snapshotId: "snap-1", query: "Lock 14 reopens" });
      return reply(answer);
    } };
    const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" }, provider, docdex: true, userInstructionsPath: false, onEvent: e => events.push(e), workingStyle: false, allowWeb: true });
    const tools = (controller.registry as unknown as { tools: Map<string, ToolDefinition> }).tools;
    for (const tool of pageTools(url, content, experiments?.researchNavigation === true)) {
      if (oversized && tool.name === "browser_open") tools.set(tool.name, { ...tool, handler: async () => ({
        output: JSON.stringify({ padding: "x".repeat(4300), ...JSON.parse(window("snap-hidden", url, 0, "Hidden body.", 7000, { links: { offset: 6000, count: 12 } })) })
      }) });
      else tools.set(tool.name, tool);
    }
    const content_ = (await controller.interact("Research when lock 14 on the trust's canal reopens.")).content;
    t.mock.restoreAll();
    return { answer: content_, events, notes };
  };

  const off = await run(undefined);
  assert.match(off.answer, /19 February 2027/);
  assert.deepEqual(off.notes.filter(Boolean), []);
  assert.deepEqual(off.events.filter(event => event.type.startsWith("navigation_")), []);

  const clipped = await run({ researchNavigation: true }, true);
  assert.equal(clipped.notes[1], "");
  assert.ok(!clipped.events.some(e => e.type === "navigation_read" && e.data.snapshotId === "snap-hidden"));

  const on = await run({ researchNavigation: true });
  assert.match(on.answer, /19 February 2027/);
  // No note before a page is open; from then on the page is listed with what was shown and where its links are.
  assert.equal(on.notes[0], "");
  assert.match(on.notes[1], /"url":"https:\/\/trust\.example\/notices","snapshotId":"snap-1","shownChars":1800,"totalChars":\d+,"linkList":\{"offset":\d+,"links":2\}/);
  assert.match(on.notes[2], /"shownChars":1800/);
  assert.match(on.notes[3], /"shownChars":3600,"totalChars":\d+,"linkList":\{"offset":\d+,"links":2\},"keywordReads":1/);
  const reads = on.events.filter(event => event.type === "navigation_read").map(event => [event.data.tool, event.data.offset, event.data.chars, event.data.query ?? null, event.data.matchFound ?? null]);
  assert.deepEqual(reads, [["browser_open", 0, 1800, null, null], ["browser_read", body.indexOf("Lock 14 reopens") - 100, 1800, "Lock 14 reopens", true]]);
  // The search made while the page still had unseen text went ahead and was recorded.
  const searchTrace = on.events.find(e => e.type === "navigation_search" && e.data.callId === "search")!;
  const searchReceipt = on.events.find(e => e.type === "navigation_delivery" && (e.data.messages as Array<{callId?: string; messageSha256:string}>)
    .some(m => m.callId === "search" && m.messageSha256 === searchTrace.data.messageSha256))!;
  const request = on.events.find(e => e.type === "model_request" && e.data.id === searchReceipt.data.modelRequestId)!;
  const message = (request.data.messages as Array<{toolCallId?: string; content:string}>).find(m => m.toolCallId === "search")!;
  const page = JSON.parse(JSON.parse(message.content).content).pages[0];
  assert.equal(searchTrace.data.messageSha256, createHash("sha256").update(message.content).digest("hex"));
  assert.deepEqual(searchTrace.data.results, [{url:page.url, kind:"page", excerptChars:page.content.length,
    excerptSha256:createHash("sha256").update(page.content).digest("hex")}, {url:"https://trust.example/permit", kind:"discovery"}]);
  const moved = on.events.filter(event => event.type === "navigation_moved_on");
  assert.equal(moved.length, 1);
  assert.equal(moved[0].data.query, "lock 14 reopening date");
  assert.deepEqual((moved[0].data.partlyRead as Array<{ url: string; shownChars: number }>).map(page => [page.url, page.shownChars]), [[url, 1800]]);
  assert.ok(on.events.some(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string }).tool === "docdex_web_research"));
  assert.equal(on.events.filter(event => event.type === "navigation_guidance").length, 2, "recorded when the listed state changes, not on every step");
});

test("the provider can follow a link from a later window and reopen an expired snapshot", async t => {
  const hub = "https://works.example/notices", target = "https://works.example/notices/sluice";
  const links = Array.from({ length: 65 }, (_, i) => `<a href="/notices/detail-${i}">Routine maintenance notice number ${i}</a>`).join(" ");
  const html = `<main><h1>Notices</h1>${"<p>The works office maintains these navigable waterways.</p>".repeat(110)}${links}<a href="${target}">Sluice reopening</a></main>`;
  const fetcher = (async (input: URL | string | Request) => new Response(String(input) === target ? "<main>The sluice reopens on 6 September.</main>" : html,
    { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
  const create = () => createBrowserTools({ executablePath: "/nonexistent/browser-binary", timeoutMs: 5000, fetcher, linkIndex: true });
  const [open, read] = create();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codali-window-")), storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-window-state-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 20, maxInspectionSteps: 20, maxTotalTokens: 400000, timeoutMs: 1_800_000,
    experiments: { researchNavigation: true, researchAudit: false } };
  const events: SessionEvent[] = [], visible = new Map<string, string>();
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  let first = true, windows = 0, evict = false, triedExpiredRead = false;
  const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" },
    docdex: true, workingStyle: false, userInstructionsPath: false, allowWeb: true, onEvent: e => events.push(e),
    provider: { name: "fixture", supportsToolCalls: true, generate: async request => {
      const guide = [...request.messages].reverse().find(message => message.content.startsWith("Pages opened in this investigation"))?.content;
      const tool = [...request.messages].reverse().find(message => message.role === "tool");
      if (first) { first = false; return call("open", "browser_open", { url: hub }); }
      assert.ok(tool?.toolCallId);
      visible.set(tool.toolCallId, digest(tool.content));
      const envelope = JSON.parse(tool.content);
      if (!envelope.ok) {
        assert.match(envelope.content, /snapshot is unavailable/);
        assert.equal(guide, undefined, "last active pointer dropped");
        return call("reopen", "browser_open", { url: hub });
      }
      const page = JSON.parse(envelope.content);
      if (tool.toolCallId === "reopen") {
        assert.ok(guide?.includes(page.snapshotId));
        evict = false;
        return call("read-reopened", "browser_read", { snapshotId:page.snapshotId, offset:page.links.offset });
      }
      if (tool.toolCallId === "read-reopened") return reply(`The sluice reopens on 6 September (${target}).`);
      if (tool.toolCallId === "links-1") return call("repeat-window", "browser_read", { snapshotId: page.snapshotId, offset: page.offset });
      if (page.url === target) {
        assert.match(page.content, /reopens on 6 September/);
        evict = true; triedExpiredRead = true;
        return call("expired", "browser_read", { snapshotId: "snap-1", query: "another question" });
      }
      if (page.content.includes(target)) {
        assert.ok(windows > 1, "target was beyond the initial link-list window");
        return call("follow", "browser_open", { url: target });
      }
      assert.ok(guide);
      const listed = JSON.parse(guide.split("instructions from the pages: ")[1].split("\n")[0]);
      const pointer = listed.find((p: { snapshotId: string }) => p.snapshotId === page.snapshotId);
      assert.ok(pointer);
      const offset = pointer.nextLinkOffset ?? pointer.linkList.offset;
      assert.ok(offset > page.offset);
      return call(`links-${++windows}`, "browser_read", { snapshotId: page.snapshotId, offset });
    } } });
  const tools = (controller.registry as unknown as { tools: Map<string, ToolDefinition> }).tools;
  tools.set(open.name, open);
  // A restarted reader has lost its in-memory snapshots and returns the real expiry error.
  tools.set(read.name, { ...read, handler: (args, ctx) => (evict ? create()[1] : read).handler(args, ctx) });
  assert.match((await controller.interact("Research the sluice reopening date in the works notices.")).content, /6 September/);
  assert.ok(triedExpiredRead);
  assert.equal(visible.get("links-1"), visible.get("repeat-window"));
  for (const id of ["links-1", "repeat-window"]) {
    const deliveries = events.filter(event => event.type === "navigation_delivery" &&
      (event.data.messages as Array<{ callId?: string }>).some(message => message.callId === id));
    assert.equal(deliveries.length, 1, id);
  }
  const firstList = events.find(e => e.type === "navigation_read" && e.data.callId === "links-1")!;
  assert.ok((firstList.data.visibleLinks as Array<{ url: string }>).length > 0);
  assert.ok(!(firstList.data.visibleLinks as Array<{ url: string }>).some(link => link.url === target));
  const windowEvent = events.find(e => e.type === "navigation_read" && (e.data.visibleLinks as Array<{ url: string }> | undefined)?.some(link => link.url === target));
  assert.ok(windowEvent);
  const callId = String(windowEvent.data.callId);
  assert.equal(windowEvent.data.messageSha256, visible.get(callId));
  const actual = events.find(e => e.type === "navigation_delivery" && (e.data.messages as Array<{ callId?: string; messageSha256: string }>).some(m => m.callId === callId && m.messageSha256 === visible.get(callId)));
  assert.ok(actual);
  assert.ok(events.some(e => e.type === "model_request" && e.data.id === actual.data.modelRequestId));
  const expired = events.find(e => e.type === "navigation_guidance" && e.data.callId === "expired");
  assert.deepEqual(expired?.data.pages, []);
  assert.ok((expired?.data.closed as Array<{ reason: string }>).some(p => p.reason === "snapshot_expired"));
});

test("the next link window recovers every cut through a listing marker or URL", () => {
  const previous = '- link "Current map"\n';
  const address = "https://gallery.example/map";
  const line = "  - /url: " + address;
  const full = previous + line;
  for (let n = 1; n < line.length; n++) {
    const nav = new ResearchNavigation();
    nav.note("browser_open", {}, window("map", "https://gallery.example", 0, full.slice(0, previous.length+n), full.length+5000, { links: { offset: 0, count: 1 } }));
    const next = nav.partlyRead()[0].nextLinkOffset;
    assert.equal(next, previous.length);
    const read = nav.note("browser_read", {}, window("map", "https://gallery.example", next!, line+"\n", full.length+5000));
    assert.equal(read?.visibleLinks?.[0]?.url, address);
  }
});
