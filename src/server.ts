import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runAppleScript } from "./applescript/bridge.js";
import { scripts } from "./applescript/scripts.js";
import { parseListFeeds, parseArticles, parseFullArticle } from "./parsers.js";

/** ISO 8601 text to a Date. A bare date means local midnight, not UTC. */
function toDate(iso: string): Date {
  return new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00` : iso);
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T.+)?$/, "Use an ISO 8601 date or date-time")
  .refine((s) => {
    // Date turns 2026-02-30 into March 2, so check the calendar day itself.
    const day = new Date(`${s.slice(0, 10)}T00:00Z`);
    return (
      !Number.isNaN(toDate(s).getTime()) &&
      !Number.isNaN(day.getTime()) &&
      day.toISOString().startsWith(s.slice(0, 10))
    );
  }, "Not a valid date");

export function createServer(): McpServer {
  const server = new McpServer({
    name: "NetNewsWire",
    version: "0.3.0",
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
    "Fetch articles from NetNewsWire. Returns article metadata (ID, title, URL, date, read/starred status, feed name and feedUrl, arrival date). Use read_article to get full content. Without publishedSince, results are taken feed by feed until the limit; with it, they are the newest across all matching feeds.",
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
      publishedSince: isoDate
        .optional()
        .describe(
          "Only articles published at or after this ISO 8601 date or date-time, newest first across all matching feeds. A bare date means local midnight. Articles without a published date use their modified date, then their arrival date"
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(50)
        .describe("Maximum number of articles to return (default 50). A long list uses a lot of context"),
    },
    { title: "Get articles", readOnlyHint: true },
    async ({ feedUrl, folderName, unreadOnly, starredOnly, publishedSince, limit }) => {
      const raw = await runAppleScript(
        scripts.getArticles({
          feedUrl,
          folderName,
          unreadOnly,
          starredOnly,
          publishedSince: publishedSince ? toDate(publishedSince) : undefined,
          limit,
        }),
        { timeoutMs: 300_000 }
      );
      const articles = publishedSince
        ? parseArticles(raw, true).slice(0, limit)
        : parseArticles(raw);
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
    "get_current_article",
    "Get the article that is open in NetNewsWire right now, with its full content, id and feedUrl. Use when the user says 'this article' or 'the one I am reading'.",
    {},
    { title: "Get current article", readOnlyHint: true },
    async () => {
      const raw = await runAppleScript(scripts.getCurrentArticle());
      if (raw.startsWith("ERROR:")) {
        return {
          content: [{ type: "text", text: raw.substring(6) }],
          isError: true,
        };
      }
      return { content: [{ type: "text", text: JSON.stringify(parseFullArticle(raw)) }] };
    }
  );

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
          "Only touch this feed (the feedUrl returned by get_articles or search_articles). Use when all IDs are from one feed: much faster, and article IDs are only unique within a feed. Without it, an ID that several feeds share is marked in all of them"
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
      const [count, failed] = raw.substring("MARKED:".length).split("/").map(Number);
      const missing = new Set(articleIds).size - count! - failed!;
      return {
        content: [
          {
            type: "text",
            text: `Marked ${count} article(s) as ${action}.${failed ? ` ${failed} could not be marked.` : ""}${missing > 0 ? ` ${missing} ID(s) not found.` : ""}`,
          },
        ],
        isError: failed! > 0,
      };
    }
  );

  // ── mark_all_read ───────────────────────────────────────────────
  server.tool(
    "mark_all_read",
    "Mark every unread article in one feed or one folder as read, including articles that were never listed. To mark only specific articles, use mark_articles.",
    {
      feedUrl: z
        .string()
        .min(1)
        .optional()
        .describe("Feed to mark, exactly as listed (case-sensitive). Give either feedUrl or folderName, not both"),
      folderName: z
        .string()
        .min(1)
        .optional()
        .describe("Folder to mark, exactly as listed (case-sensitive). Give either feedUrl or folderName, not both"),
      arrivedUntil: isoDate
        .optional()
        .describe(
          "Only articles that arrived at or before this ISO 8601 date or date-time. Pass the latest dateArrived from a scan to leave articles that arrived afterwards unread. A bare date means the start of that day. Defaults to everything"
        ),
    },
    { title: "Mark all as read", readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    async ({ feedUrl, folderName, arrivedUntil }) => {
      if (!feedUrl === !folderName) {
        return {
          content: [{ type: "text", text: "Give either feedUrl or folderName, not both." }],
          isError: true,
        };
      }
      const raw = await runAppleScript(
        scripts.markAllRead({
          feedUrl,
          folderName,
          arrivedUntil: arrivedUntil ? toDate(arrivedUntil) : undefined,
        }),
        { timeoutMs: 300_000 }
      );
      if (raw.startsWith("ERROR:")) {
        return {
          content: [{ type: "text", text: raw.substring(6) }],
          isError: true,
        };
      }
      const [marked, failed, outOfTime] = raw.substring("MARKED:".length).split("/");
      const problems =
        (failed !== "0" ? ` ${failed} could not be marked.` : "") +
        (outOfTime === "true"
          ? " Stopped early to avoid a timeout and more may be unread: repeat the call to continue."
          : "");
      return {
        content: [
          {
            type: "text",
            text: `Marked ${marked} article(s) as read.${problems}`,
          },
        ],
        isError: problems !== "",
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
    "Search articles by keyword in titles and body content, across all feeds or only the given ones. Results are taken feed by feed until the limit, so they are not the newest or the best matches.",
    {
      query: z.string().describe("Search keyword or phrase"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum results to return (default 20)"),
      feedUrls: z
        .array(z.string())
        .min(1)
        .optional()
        .describe("Only search these feeds (feedUrl values). Faster, and other feeds cannot use up the limit"),
    },
    { title: "Search articles", readOnlyHint: true },
    async ({ query, limit, feedUrls }) => {
      // Search across large libraries can take longer than the default 60s
      // subprocess timeout, even with the whose-clause filter pushdown. The
      // AppleScript itself wraps the iteration in `with timeout of 300 seconds`
      // and re-raises -1712 as an actionable error; the subprocess cap must
      // be ≥ that, otherwise Node kills osascript before the AppleScript-side
      // error handling can fire and the caller sees the same misleading
      // "Command failed: osascript -e <script>" shape as the original bug (#6).
      const raw = await runAppleScript(
        scripts.searchArticles(query, limit, feedUrls),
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
