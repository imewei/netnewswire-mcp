import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";

async function connect(): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([createServer().connect(serverSide), client.connect(clientSide)]);
  return client;
}

async function call(name: string, args: Record<string, unknown>) {
  return (await connect()).callTool({ name, arguments: args });
}

const text = (result: Awaited<ReturnType<typeof call>>) =>
  (result.content as { text: string }[])[0]!.text;

describe("argument checks, before any AppleScript runs", () => {
  it.each([{}, { feedUrl: "u", folderName: "f" }])(
    "mark_all_read refuses %j, so it can never mark the whole library",
    async (args) => {
      const result = await call("mark_all_read", args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Give either feedUrl or folderName");
    }
  );

  it.each(["yesterday", "2026-13-45", "12/24/2026", "2026-02-30", "2026-02-30T10:00:00Z"])("rejects the date %s", async (date) => {
    const result = await call("mark_all_read", { feedUrl: "u", arrivedUntil: date });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/ISO 8601|Not a valid date/);
  });

  // An empty string used to count as "no filter": mark_articles then wrote in
  // every feed that shares the ID.
  it.each([
    ["mark_articles", { articleIds: ["x"], action: "read", feedUrl: "" }],
    ["mark_articles", { articleIds: [""], action: "read" }],
    ["get_articles", { feedUrl: "" }],
    ["get_articles", { folderName: "" }],
    ["read_article", { articleId: "" }],
    ["read_article", { articleId: "x", feedUrl: "" }],
    ["search_articles", { query: "" }],
    ["search_articles", { query: "q", feedUrls: [""] }],
    ["subscribe", { feedUrl: "https://e.com/f", folderName: "" }],
    ["list_feeds", { account: "" }],
  ])("%s rejects an empty string: %j", async (tool, args) => {
    const result = await call(tool, args);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("validation");
  });

  // A dropped "feed_url" would make mark_articles write in every feed.
  it("every tool rejects a parameter it does not know", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(8);
    for (const { name, inputSchema } of tools) {
      expect(inputSchema.additionalProperties, name).toBe(false);
      const result = await client.callTool({ name, arguments: { feed_url: "u" } });
      expect(result.isError, name).toBe(true);
      expect(text(result as Awaited<ReturnType<typeof call>>), name).toContain("feed_url");
    }
  });

  it("every tool declares its title, both safety hints and a schema without $ref", async () => {
    for (const { name, annotations, inputSchema } of (await (await connect()).listTools()).tools) {
      expect(annotations?.title, name).toBeTruthy();
      expect(typeof annotations?.readOnlyHint, name).toBe("boolean");
      expect(typeof annotations?.destructiveHint, name).toBe("boolean");
      // A schema shared by two parameters can turn into a reference, which some clients cannot follow.
      expect(JSON.stringify(inputSchema), name).not.toContain("$ref");
    }
  });
});

/** Runs the real server and bridge against a fake `osascript` on PATH. */
describe("replies", () => {
  const originalPath = process.env.PATH;
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "nnw-server-"));
    process.env.PATH = `${dir}:${originalPath}`;
  });
  afterAll(() => {
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true });
  });

  const fakeOsascript = (body: string) =>
    writeFileSync(join(dir, "osascript"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  const mark = { articleIds: ["a", "b", "b", "c"], action: "read", feedUrl: "u" };
  const feed = { feedUrl: "https://e.com/f" };

  it.each([
    // marked / failed / unreadable feeds / matching feeds / marked in some feeds only
    ["MARKED:3/0/0/1/0", "mark_articles", mark, "Marked 3 article(s) as read.", false],
    ["MARKED:2/0/0/1/0", "mark_articles", mark, "Marked 2 article(s) as read. 1 ID(s) not found.", false],
    ["MARKED:2/1/0/1/0", "mark_articles", mark, "Marked 2 article(s) as read. 1 could not be marked.", true],
    ["MARKED:0/0/1/1/0", "mark_articles", mark, "Marked 0 article(s) as read. 3 ID(s) not found. 1 feed(s) could not be read.", true],
    ["MARKED:3/0/0/2/1", "mark_articles", mark, "Marked 3 article(s) as read. 1 of these could not be marked in every feed that has them.", true],
    // The feed is in two accounts, and one copy could not be read.
    ["MARKED:3/0/1/2/0", "mark_articles", mark, "Marked 3 article(s) as read. 1 feed(s) could not be read.", true],
    ["MARKED:3/0/1/9/0", "mark_articles", { articleIds: ["a", "b", "c"], action: "read" }, "Marked 3 article(s) as read. 1 feed(s) could not be read.", false],
    // Not an error: a caller that retries errors would retry an unsubscribed feed forever.
    ["MARKED:0/0/0/0/0", "mark_articles", mark, "Marked 0 article(s) as read. 3 ID(s) not found. No feed has this feedUrl; list_feeds shows the current ones.", false],
    // marked / failed / out of time / unreadable feeds
    ["MARKED:5/0/false/0", "mark_all_read", feed, "Marked 5 article(s) as read.", false],
    ["MARKED:5/1/true/2", "mark_all_read", feed, "Marked 5 article(s) as read. 1 could not be marked. 2 feed(s) could not be read. Stopped early to avoid a timeout and more may be unread: repeat the call to continue.", true],
    ["ERROR:No matching feed", "get_articles", feed, "No matching feed", true],
    ["", "get_articles", feed, "No articles found matching the criteria.", false],
    ["", "search_articles", { query: "q" }, 'No articles found matching "q".', false],
    ["SKIPPED:2", "search_articles", { query: "q" }, 'No articles found matching "q". 2 feed(s) could not be read.', false],
    ["", "list_feeds", { account: "Nope" }, 'No account is named "Nope". list_feeds without account shows them all.', true],
    ["OK:https://e.com/real\\nMy Account", "subscribe", feed, 'Subscribed to https://e.com/real in account "My Account".', false],
    ["OK:https://e.com/f\\nMine", "subscribe", { ...feed, folderName: "Tech" }, 'Subscribed to https://e.com/f in folder "Tech" of account "Mine".', false],
    ["EXISTS:Mine", "subscribe", { ...feed, folderName: "Tech" }, 'Already subscribed to https://e.com/f in account "Mine". Nothing was added or moved.', false],
    ["ERROR:could not add", "subscribe", feed, "could not add", true],
  ])("%s from %s", async (reply, tool, args, expected, isError) => {
    fakeOsascript(`printf '${reply}'`);
    const result = await call(tool, args);
    expect(text(result)).toBe(expected);
    expect(result.isError ?? false).toBe(isError);
  });

  it("returns an article whose ID looks like an error", async () => {
    fakeOsascript(`printf 'ARTICLE:ERROR:1\\037Title\\036'`);
    const result = await call("read_article", { articleId: "ERROR:1" });
    expect(result.isError ?? false).toBe(false);
    expect(JSON.parse(text(result))).toMatchObject({ id: "ERROR:1", title: "Title" });
  });

  it("asks for a repeated ID only once", async () => {
    fakeOsascript(`printf '%s' "$2" > "${join(dir, "script")}"; printf 'MARKED:3/0/0/1/0'`);
    await call("mark_articles", mark);
    expect(readFileSync(join(dir, "script"), "utf8")).toContain('set wantedIds to {"a", "b", "c"}');
  });

  it("stops the script when the client cancels the call", async () => {
    const pidFile = join(dir, "pid");
    fakeOsascript(`echo $$ > "${pidFile}"; exec sleep 30`);
    const client = await connect();
    const cancel = new AbortController();
    const pending = client
      .callTool({ name: "mark_all_read", arguments: feed }, undefined, { signal: cancel.signal })
      .catch(() => "cancelled");
    await expect.poll(() => existsSync(pidFile) && readFileSync(pidFile, "utf8")).toMatch(/\d/);
    const pid = Number(readFileSync(pidFile, "utf8"));
    cancel.abort();
    expect(await pending).toBe("cancelled");
    await expect.poll(() => {
      try {
        return process.kill(pid, 0);
      } catch {
        return "stopped";
      }
    }).toBe("stopped");
  });
});
