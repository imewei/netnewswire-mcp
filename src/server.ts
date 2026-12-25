import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runAppleScript } from "./applescript/bridge.js";
import { scripts } from "./applescript/scripts.js";
import { parseListFeeds, parseArticles, parseFullArticle } from "./parsers.js";

export function createServer(): McpServer {
  const server = new McpServer({
    name: "NetNewsWire",
    version: "0.1.4",
  });

  registerTools(server);
  return server;
}

function registerTools(server: McpServer): void {
  // ── list_feeds ──────────────────────────────────────────────────
  server.tool(
    "list_feeds",
    "List all subscribed feeds and folders in NetNewsWire, optionally filtered by account name.",
    {
      account: z
        .string()
        .optional()
        .describe("Filter by account name (e.g. 'On My Mac', 'Feedbin')"),
    },
    { title: "List feeds", readOnlyHint: true },
    async ({ account }) => {
      const raw = await runAppleScript(
        scripts.listFeeds(account),
        { timeoutMs: 300_000 }
      );
      const result = parseListFeeds(raw);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }
  );

  // ── get_articles ────────────────────────────────────────────────
  server.tool(
    "get_articles",
    "Fetch articles from NetNewsWire. Returns article metadata (ID, title, URL, date, read/starred status, feed name and feedUrl). Use read_article to get full content.",
    {
      feedUrl: z
        .string()
        .optional()
        .describe("Filter by feed URL"),
      folderName: z
        .string()
        .optional()
        .describe("Filter by folder name"),
      unreadOnly: z
        .boolean()
        .default(false)
        .describe("Only return unread articles"),
      starredOnly: z
        .boolean()
        .default(false)
        .describe("Only return starred articles"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(50)
        .describe("Maximum number of articles to return (default 50)"),
    },
    { title: "Get articles", readOnlyHint: true },
    async ({ feedUrl, folderName, unreadOnly, starredOnly, limit }) => {
      const raw = await runAppleScript(
        scripts.getArticles({ feedUrl, folderName, unreadOnly, starredOnly, limit }),
        { timeoutMs: 300_000 }
      );
      const articles = parseArticles(raw);
      return {
        content: [
          {
            type: "text",
            text: articles.length
              ? JSON.stringify(articles)
              : "No articles found matching the criteria.",
          },
        ],
      };
    }
  );

  // ── read_article ────────────────────────────────────────────────
  server.tool(
    "read_article",
    "Get the full content of a specific article by its ID. Returns title, HTML content, plain text, summary, and metadata.",
    {
      articleId: z.string().describe("The article ID to read"),
      feedUrl: z
        .string()
        .optional()
        .describe(
          "The article's feedUrl, as returned by get_articles or search_articles. Much faster on large libraries, and article IDs are only unique within a feed"
        ),
    },
    { title: "Read article", readOnlyHint: true },
    async ({ articleId, feedUrl }) => {
      // Cold-cache or missing-ID lookups walk every feed in every
      // account, which can exceed the bridge's default 60s subprocess
      // timeout on large libraries. The AppleScript itself caps
      // individual Apple Events at 300s via `with timeout`, so the
      // subprocess budget must match — otherwise Node kills osascript
      // before the AppleScript-side -1712 re-raise can take effect.
      const raw = await runAppleScript(
        scripts.readArticle(articleId, feedUrl),
        { timeoutMs: 300_000 }
      );
      if (raw.startsWith("ERROR:")) {
        return {
          content: [{ type: "text", text: raw.substring(6) }],
          isError: true,
        };
      }
      const article = parseFullArticle(raw);
      return { content: [{ type: "text", text: JSON.stringify(article) }] };
    }
  );

  // ── mark_articles ───────────────────────────────────────────────
  server.tool(
    "mark_articles",
    "Mark one or more articles as read, unread, starred, or unstarred. " +
      "Prefer batching IDs into a single call (e.g. 50–200 per call) over many " +
      "single-article calls — each call still has to scan feeds, so one batched " +
      "call is dramatically cheaper than many sequential ones.",
    {
      articleIds: z
        .array(z.string())
        .min(1)
        .max(200)
        .describe(
          "Array of article IDs to update (max 200 per call; for larger sets, split into multiple calls)"
        ),
      action: z
        .enum(["read", "unread", "starred", "unstarred"])
        .describe("Action to perform"),
      feedUrl: z
        .string()
        .optional()
        .describe(
          "Only touch this feed (the feedUrl returned by get_articles or search_articles). Use when all IDs are from one feed: much faster, and article IDs are only unique within a feed"
        ),
    },
    { title: "Mark articles", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async ({ articleIds, action, feedUrl }) => {
      // Write operations on large libraries can take longer than the default
      // 60s subprocess timeout. The AppleScript itself caps individual Apple
      // Events at 300s via `with timeout`, so match that here.
      const raw = await runAppleScript(
        scripts.markArticles(articleIds, action, feedUrl),
        { timeoutMs: 300_000 }
      );
      const count = Number(raw.match(/MARKED:(\d+)/)?.[1] ?? 0);
      const missing = new Set(articleIds).size - count;
      return {
        content: [
          {
            type: "text",
            text: `Marked ${count} article(s) as ${action}.${missing > 0 ? ` ${missing} ID(s) not found.` : ""}`,
          },
        ],
      };
    }
  );

  // ── subscribe ───────────────────────────────────────────────────
  server.tool(
    "subscribe",
    "Subscribe to a new RSS/Atom feed in NetNewsWire.",
    {
      feedUrl: z.string().url().describe("The feed URL to subscribe to"),
      folderName: z
        .string()
        .optional()
        .describe("Folder to add the feed to (optional)"),
    },
    { title: "Subscribe to feed", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async ({ feedUrl, folderName }) => {
      const raw = await runAppleScript(scripts.subscribe(feedUrl, folderName));
      if (raw.startsWith("ERROR:")) {
        return {
          content: [{ type: "text", text: raw.substring(6) }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `Subscribed to ${feedUrl}${folderName ? ` in folder "${folderName}"` : ""}.`,
          },
        ],
      };
    }
  );

  // ── search_articles ─────────────────────────────────────────────
  server.tool(
    "search_articles",
    "Search articles by keyword in titles and body content across all feeds.",
    {
      query: z.string().describe("Search keyword or phrase"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum results to return (default 20)"),
    },
    { title: "Search articles", readOnlyHint: true },
    async ({ query, limit }) => {
      // Search across large libraries can take longer than the default 60s
      // subprocess timeout, even with the whose-clause filter pushdown. The
      // AppleScript itself wraps the iteration in `with timeout of 300 seconds`
      // and re-raises -1712 as an actionable error; the subprocess cap must
      // be ≥ that, otherwise Node kills osascript before the AppleScript-side
      // error handling can fire and the caller sees the same misleading
      // "Command failed: osascript -e <script>" shape as the original bug (#6).
      const raw = await runAppleScript(
        scripts.searchArticles(query, limit),
        { timeoutMs: 300_000 }
      );
      const articles = parseArticles(raw);
      return {
        content: [
          {
            type: "text",
            text: articles.length
              ? JSON.stringify(articles)
              : `No articles found matching "${query}".`,
          },
        ],
      };
    }
  );
}
