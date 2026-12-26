#!/usr/bin/env npx tsx
/**
 * End-to-end test for the NetNewsWire MCP server.
 * Spawns the server as a subprocess and communicates via JSON-RPC over stdio.
 *
 * Prerequisites:
 *   - macOS with NetNewsWire running
 *   - npm run build (this starts dist/index.js)
 *
 * Usage:
 *   npx tsx scripts/e2e-test.ts
 */

import { spawn, ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = resolve(__dirname, "../dist/index.js");

let server: ChildProcess;
let messageId = 0;

// Pending response resolvers keyed by request id
const pending = new Map<number, { resolve: (v: JsonRpcResponse) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

function startServer(): void {
  server = spawn("node", [SERVER_PATH], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  server.stderr!.on("data", (chunk: Buffer) => {
    const msg = chunk.toString().trim();
    if (msg) console.log(`  [stderr] ${msg}`);
  });

  server.on("error", (err) => {
    console.error("Failed to start server:", err.message);
    process.exit(1);
  });

  // Read newline-delimited JSON responses
  const rl = createInterface({ input: server.stdout! });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      const msg: JsonRpcResponse = JSON.parse(line);
      // Skip notifications (no id)
      if (msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    } catch {
      // Ignore unparseable lines
    }
  });
}

function sendRequest(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
  const id = ++messageId;
  const request = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout waiting for response to ${method}`));
    }, 300_000); // matches the server's own cap

    pending.set(id, { resolve, reject, timer });
    server.stdin!.write(request);
  });
}

function sendNotification(method: string, params?: Record<string, unknown>): void {
  const notification = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
  server.stdin!.write(notification);
}

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: string) {
  if (condition) {
    console.log(`  ✅ ${label}`);
    passed++;
  } else {
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

/** Tool failures arrive as `result.isError`, not as a JSON-RPC error. Prints elapsed time. */
async function callTool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const start = Date.now();
  const response = await sendRequest("tools/call", { name, arguments: args });
  console.log(`  ⏱  ${name}: ${Date.now() - start} ms`);
  const result = response.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
  return {
    isError: response.error != null || result?.isError === true,
    text: response.error?.message ?? result?.content?.[0]?.text ?? "",
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // plain-text reply, e.g. "No articles found"
  }
}

async function run() {
  console.log("Starting MCP server...\n");
  startServer();

  // Give server a moment to start
  await new Promise((r) => setTimeout(r, 500));

  // ── Test 1: Initialize ──────────────────────────────────────────
  console.log("Test 1: Initialize handshake");
  const initResult = await sendRequest("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "e2e-test", version: "1.0.0" },
  });

  assert(!initResult.error, "Initialize succeeds");
  const initData = initResult.result as Record<string, unknown>;
  assert(initData?.serverInfo != null, "Server info present");

  const serverInfo = initData?.serverInfo as Record<string, string>;
  assert(serverInfo?.name === "NetNewsWire", `Server name is "NetNewsWire" (got "${serverInfo?.name}")`);
  assert(serverInfo?.version === "0.3.1", `Server version is "0.3.1" (got "${serverInfo?.version}")`);

  // Send initialized notification
  sendNotification("notifications/initialized");

  // ── Test 2: List tools ──────────────────────────────────────────
  console.log("\nTest 2: List tools");
  const toolsResult = await sendRequest("tools/list");
  assert(!toolsResult.error, "tools/list succeeds");

  const tools = (toolsResult.result as Record<string, unknown>)?.tools as Array<Record<string, string>>;
  const toolNames = tools?.map((t) => t.name) ?? [];
  const expectedTools = ["list_feeds", "get_articles", "read_article", "get_current_article", "mark_articles", "mark_all_read", "subscribe", "search_articles"];
  for (const name of expectedTools) {
    assert(toolNames.includes(name), `Tool "${name}" is registered`);
  }

  // ── Test 3: Call list_feeds ─────────────────────────────────────
  console.log("\nTest 3: Call list_feeds");
  const feeds = await callTool("list_feeds", {});

  if (feeds.isError && feeds.text.includes("not running")) {
    console.log("  ⚠️  NetNewsWire is not running — skipping live tool tests");
    console.log("     Start NetNewsWire and re-run for full coverage.\n");
  } else {
    assert(!feeds.isError, "list_feeds succeeds", feeds.text);
    const accounts = parseJson(feeds.text);
    assert(Array.isArray(accounts) && accounts.length > 0, "Returns at least one account", feeds.text.slice(0, 200));

    // ── Test 4: Call get_articles ──────────────────────────────────
    console.log("\nTest 4: Call get_articles");
    const recent = await callTool("get_articles", { limit: 3 });
    assert(!recent.isError, "get_articles (unfiltered) succeeds", recent.text);
    const unread = await callTool("get_articles", { limit: 50, unreadOnly: true });
    assert(!unread.isError, "get_articles (unread) succeeds", unread.text);

    // NNW reorders same-date articles between Apple Events; a read built from
    // several events shows up as repeated articles here.
    const many = await callTool("get_articles", { limit: 200, unreadOnly: true });
    assert(!many.isError, "get_articles (200 unread) succeeds", many.text);
    const keys = (parseJson(many.text) ?? []).map((a: { id: string; feedUrl: string }) => `${a.feedUrl} ${a.id}`);
    // Each active account that has the feed may return its own copy.
    const copies = (list: string[]) => list.reduce((n, x) => n.set(x, (n.get(x) ?? 0) + 1), new Map<string, number>());
    type Feeds = { feeds: { url: string }[] };
    const accountsPerFeed = copies(
      accounts.filter((a: { active: boolean }) => a.active).flatMap((a: Feeds & { folders: Feeds[] }) =>
        [...new Set([a, ...a.folders].flatMap((f) => f.feeds.map((feed) => feed.url)))])
    );
    assert(
      [...copies(keys)].every(([key, n]) => n <= (accountsPerFeed.get(key.split(" ")[0]!) ?? 0)),
      "No article is returned twice"
    );

    const first = parseJson(recent.text)?.[0];
    if (first) {
      const since = await callTool("get_articles", { limit: 50, publishedSince: "1970-01-01", feedUrl: first.feedUrl });
      assert(!since.isError && parseJson(since.text)?.length > 0, "get_articles (publishedSince) succeeds", since.text);
    }

    // Only calls that cannot match an article: this script must stay read-only.
    const unknown = await callTool("mark_all_read", { feedUrl: "https://example.invalid/no-such-feed", arrivedUntil: "2000-01-01" });
    assert(unknown.isError && unknown.text.includes("No matching feed"), "mark_all_read reports an unknown feed", unknown.text);

    const articles = [...(parseJson(recent.text) ?? []), ...(parseJson(unread.text) ?? []).slice(0, 3)];
    if (articles.length) {
      assert(articles.every((a: { id: string; feedUrl: string }) => a.id && a.feedUrl), "Every article has an id and feedUrl");

      console.log("\nTest 5: read_article agrees with get_articles");
      for (const { id, title, feedUrl } of articles) {
        const read = await callTool("read_article", { articleId: id, feedUrl });
        assert(!read.isError, "read_article succeeds", read.text);
        assert(parseJson(read.text)?.title === title, `Titles match: "${title}"`);
      }
    }

    // ── Test 6: Call search_articles ───────────────────────────────
    console.log("\nTest 6: Call search_articles");
    // Search skips feeds that error, so look for an article known to exist:
    // an empty result alone can't tell "no match" from "every feed failed".
    const known = articles.find((a: { title: string }) => a.title);
    const search = await callTool("search_articles", { query: known?.title ?? "test", limit: 100 });
    assert(!search.isError, "search_articles succeeds", search.text);
    if (known) {
      const hit = parseJson(search.text)?.find(
        (a: { id: string; feedUrl: string }) => a.id === known.id && a.feedUrl === known.feedUrl
      );
      assert(hit != null, `Search finds "${known.title}"`, search.text.slice(0, 200));
    }
  }

  // ── Summary ─────────────────────────────────────────────────────
  console.log(`\n${"─".repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log(`${"─".repeat(50)}\n`);

  server.kill();
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error("E2E test crashed:", err);
  server?.kill();
  process.exit(1);
});
