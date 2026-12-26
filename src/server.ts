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

/** A name, URL or ID. Empty is an error: it must not mean "no filter". */
const nonEmpty = z.string().min(1);

/**
 * Run a script for one tool call. Throws on an "ERROR:" reply; the SDK turns
 * that into an `isError` result.
 *
 * 300 s matches `with timeout of 300 seconds` in the scripts. With less, Node
 * would kill osascript before a script can report its own timeout (#6).
 */
async function run(script: string, signal: AbortSignal): Promise<string> {
  const raw = await runAppleScript(script, { timeoutMs: 300_000, signal });
  if (raw.startsWith("ERROR:")) throw new Error(raw.substring("ERROR:".length));
  return raw;
}

/** " 2 feed(s) could not be read.", or nothing for 0. */
function note(count: number, what: string): string {
  return count > 0 ? ` ${count} ${what}.` : "";
}

export function createServer(): McpServer {
  const server = new McpServer({
    name: "NetNewsWire",
    version: "0.3.0",
  });

  registerTools(server);
  return server;
}

/** Schemas are strict: a misspelt filter must be an error, not "no filter". */
function registerTools(server: McpServer): void {
  // ── list_feeds ──────────────────────────────────────────────────
  server.registerTool(
    "list_feeds",
    {
      description: "List all subscribed feeds and folders in NetNewsWire, optionally filtered by account name.",
      inputSchema: z.strictObject({
        account: nonEmpty
          .optional()
          .describe("Filter by account name (e.g. 'On My Mac', 'Feedbin')"),
      }),
      annotations: { title: "List feeds", readOnlyHint: true, destructiveHint: false },
    },
    async ({ account }, { signal }) => {
      const result = parseListFeeds(await run(scripts.listFeeds(account), signal));
      if (account && !result.length) {
        throw new Error(`No account is named "${account}". list_feeds without account shows them all.`);
      }
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }
  );

  // ── get_articles ────────────────────────────────────────────────
  server.registerTool(
    "get_articles",
    {
      description: "Fetch articles from NetNewsWire. Returns article metadata (ID, title, URL, date, read/starred status, feed name and feedUrl, arrival date). Use read_article to get full content. Without publishedSince, results are taken feed by feed until the limit; with it, they are the newest across all matching feeds.",
      inputSchema: z.strictObject({
        feedUrl: nonEmpty
          .optional()
          .describe("Filter by feed URL. Takes precedence over folderName"),
        folderName: nonEmpty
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
          .describe("Maximum number of articles to return (default 50). If exactly this many come back, there may be more. A long list uses a lot of context"),
      }),
      annotations: { title: "Get articles", readOnlyHint: true, destructiveHint: false },
    },
    async ({ feedUrl, folderName, unreadOnly, starredOnly, publishedSince, limit }, { signal }) => {
      const raw = await run(
        scripts.getArticles({
          feedUrl,
          folderName,
          unreadOnly,
          starredOnly,
          publishedSince: publishedSince ? toDate(publishedSince) : undefined,
          limit,
        }),
        signal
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
  server.registerTool(
    "read_article",
    {
      description: "Get the full content of a specific article by its ID. Returns title, HTML content, plain text, summary, and metadata.",
      inputSchema: z.strictObject({
        articleId: nonEmpty.describe("The article ID to read"),
        feedUrl: nonEmpty
          .optional()
          .describe(
            "The article's feedUrl, exactly as returned by get_articles or search_articles. Much faster on large libraries, and article IDs are only unique within a feed"
          ),
      }),
      annotations: { title: "Read article", readOnlyHint: true, destructiveHint: false },
    },
    async ({ articleId, feedUrl }, { signal }) => {
      const article = parseFullArticle(await run(scripts.readArticle(articleId, feedUrl), signal));
      return { content: [{ type: "text", text: JSON.stringify(article) }] };
    }
  );

  // ── get_current_article ──────────────────────────────────────────
  server.registerTool(
    "get_current_article",
    {
      description: "Get the article that is open in NetNewsWire right now, with its full content, id and feedUrl: the one a user means by 'this article' or 'the one I am reading'.",
      inputSchema: z.strictObject({}),
      annotations: { title: "Get current article", readOnlyHint: true, destructiveHint: false },
    },
    async (_args, { signal }) => {
      const article = parseFullArticle(await run(scripts.getCurrentArticle(), signal));
      return { content: [{ type: "text", text: JSON.stringify(article) }] };
    }
  );

  // ── mark_articles ───────────────────────────────────────────────
  server.registerTool(
    "mark_articles",
    {
      description:
        "Mark one or more articles as read, unread, starred, or unstarred. " +
          "Prefer batching IDs into a single call (e.g. 50–200 per call) over many " +
          "single-article calls — each call still has to scan feeds, so one batched " +
          "call is dramatically cheaper than many sequential ones.",
      inputSchema: z.strictObject({
        articleIds: z
          .array(nonEmpty)
          .min(1)
          .max(200)
          .describe(
            "Array of article IDs to update (max 200 per call; for larger sets, split into multiple calls)"
          ),
        action: z
          .enum(["read", "unread", "starred", "unstarred"])
          .describe("Action to perform"),
        feedUrl: nonEmpty
          .optional()
          .describe(
            "Only touch this feed (the feedUrl exactly as returned by get_articles or search_articles). Use when all IDs are from one feed: much faster, and article IDs are only unique within a feed. Without it, an ID that several feeds share is marked in all of them"
          ),
      }),
      annotations: { title: "Mark articles", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ articleIds, action, feedUrl }, { signal }) => {
      const ids = [...new Set(articleIds)];
      const raw = await run(scripts.markArticles(ids, action, feedUrl), signal);
      const [count, failed, skipped, feeds, partial] = raw.substring("MARKED:".length).split("/").map(Number);
      const missing = ids.length - count! - failed!;
      return {
        content: [
          {
            type: "text",
            text:
              `Marked ${count} article(s) as ${action}.` +
              note(failed!, "could not be marked") +
              note(partial!, "of these could not be marked in every feed that has them") +
              note(missing, "ID(s) not found") +
              note(skipped!, "feed(s) could not be read") +
              (feedUrl && feeds === 0
                ? " No feed has this feedUrl; list_feeds shows the current ones."
                : ""),
          },
        ],
        // Without feedUrl, an unreadable feed matters only if an ID is still missing.
        isError: failed! > 0 || partial! > 0 || (skipped! > 0 && (missing > 0 || feedUrl !== undefined)),
      };
    }
  );

  // ── mark_all_read ───────────────────────────────────────────────
  server.registerTool(
    "mark_all_read",
    {
      description: "Mark every unread article in one feed or one folder as read, including articles that were never listed. If several accounts have that feed or folder, all of them are marked. To mark only specific articles, use mark_articles.",
      inputSchema: z.strictObject({
        feedUrl: nonEmpty
          .optional()
          .describe("Feed to mark, exactly as listed (case-sensitive). Give either feedUrl or folderName, not both"),
        folderName: nonEmpty
          .optional()
          .describe("Folder to mark, exactly as listed (case-sensitive). Give either feedUrl or folderName, not both"),
        arrivedUntil: isoDate
          .optional()
          .describe(
            "Only articles that arrived at or before this ISO 8601 date or date-time, to the whole second. Pass the latest dateArrived from a scan to leave articles that arrived afterwards unread. A bare date means the start of that day. Defaults to everything"
          ),
      }),
      annotations: { title: "Mark all as read", readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ feedUrl, folderName, arrivedUntil }, { signal }) => {
      if (!feedUrl === !folderName) {
        return {
          content: [{ type: "text", text: "Give either feedUrl or folderName, not both." }],
          isError: true,
        };
      }
      const raw = await run(
        scripts.markAllRead({
          feedUrl,
          folderName,
          arrivedUntil: arrivedUntil ? toDate(arrivedUntil) : undefined,
        }),
        signal
      );
      const [marked, failed, outOfTime, skipped] = raw.substring("MARKED:".length).split("/");
      const problems =
        note(Number(failed), "could not be marked") +
        note(Number(skipped), "feed(s) could not be read") +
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
  server.registerTool(
    "subscribe",
    {
      description: "Subscribe to a new RSS/Atom feed in NetNewsWire.",
      inputSchema: z.strictObject({
        feedUrl: z.string().url().describe("The feed URL to subscribe to"),
        folderName: nonEmpty
          .optional()
          .describe("Existing folder to add the feed to. Without it, the feed goes into the first active account"),
      }),
      annotations: { title: "Subscribe to feed", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ feedUrl, folderName }, { signal }) => {
      const raw = await run(scripts.subscribe(feedUrl, folderName), signal);
      const existing = raw.startsWith("EXISTS:");
      const [newUrl, account] = raw.substring("OK:".length).split("\n");
      return {
        content: [
          {
            type: "text",
            text: existing
              ? `Already subscribed to ${feedUrl} in account "${raw.substring("EXISTS:".length)}". Nothing was added or moved.`
              : `Subscribed to ${newUrl} in ${folderName ? `folder "${folderName}" of ` : ""}account "${account}".`,
          },
        ],
      };
    }
  );

  // ── search_articles ─────────────────────────────────────────────
  server.registerTool(
    "search_articles",
    {
      description: "Search articles by keyword in titles and body content, across all feeds or only the given ones. Results are taken feed by feed until the limit, so they are not the newest or the best matches. Body matching is on the HTML source, so a phrase split by a tag is missed. Feeds that cannot be read are skipped.",
      inputSchema: z.strictObject({
        query: nonEmpty.describe("Search keyword or phrase"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum results to return (default 20)"),
        feedUrls: z
          .array(nonEmpty)
          .min(1)
          .optional()
          .describe("Only search these feeds (feedUrl values). Faster, and other feeds cannot use up the limit"),
      }),
      annotations: { title: "Search articles", readOnlyHint: true, destructiveHint: false },
    },
    async ({ query, limit, feedUrls }, { signal }) => {
      const raw = await run(scripts.searchArticles(query, limit, feedUrls), signal);
      const skipped = Number(raw.match(/SKIPPED:(\d+)$/)?.[1] ?? 0);
      const articles = parseArticles(raw);
      return {
        content: [
          {
            type: "text",
            text: articles.length
              ? JSON.stringify(articles)
              : `No articles found matching "${query}".${note(skipped, "feed(s) could not be read")}`,
          },
        ],
      };
    }
  );
}
