# NetNewsWire MCP Server

An MCP server that connects Claude to [NetNewsWire](https://netnewswire.com/) via AppleScript on macOS. Browse feeds, fetch and search articles, mark as read/starred, and subscribe to new feeds.

## Requirements

- **macOS** (uses AppleScript to communicate with NetNewsWire)
- **NetNewsWire** must be running
- **Node.js** >= 18.0.0

## Installation

This is a fork of [jellllly420/netnewswire-mcp](https://github.com/jellllly420/netnewswire-mcp). It has no packaged release, so install it from source.

> **Don't use the upstream packages** (`npx @jellllly/netnewswire-mcp` or the upstream `.mcpb` download) for marking articles. In version 0.1.4, `mark_articles` with several IDs can mark the wrong articles when articles in a feed share a publish date. This fork fixes that.

### 1. Build

```bash
git clone https://github.com/imewei/netnewswire-mcp.git
cd netnewswire-mcp
npm install
npm run build
```

Keep this folder: your MCP client runs the server from it.

### 2. Connect your client

**Claude Code** (run in the same folder):

```bash
claude mcp add netnewswire -s user -- node "$PWD/dist/index.js"
```

**Claude Desktop:** add this to `~/Library/Application Support/Claude/claude_desktop_config.json`, with the full path to your folder:

```json
{
  "mcpServers": {
    "netnewswire": {
      "command": "node",
      "args": ["/path/to/netnewswire-mcp/dist/index.js"]
    }
  }
}
```

**Other MCP clients:** set up a stdio server with the command `node` and the same path as its argument.

### 3. Restart and check

Restart the client with NetNewsWire open, then ask it to "list my NetNewsWire feeds". If macOS asks for permission to control NetNewsWire, allow it.

### Updating

```bash
git pull
npm install
npm run build
```

Then restart your client.

### Replacing the upstream version

Remove it before step 2, using whichever of these applies:

- **Claude Code:** `claude mcp remove netnewswire -s user`
- **Global npm install:** `npm uninstall -g @jellllly/netnewswire-mcp`
- **Claude Desktop extension:** uninstall NetNewsWire in Settings → Extensions

## Tools

The tools leave out accounts that are switched off in NetNewsWire, except `list_feeds` and `get_current_article`.

| Tool | Changes data | Description |
|------|:---:|-------------|
| `list_feeds` | | List accounts, folders and feeds |
| `get_articles` | | List articles, filtered by date, read state, star, feed or folder |
| `read_article` | | Get one article's full content |
| `get_current_article` | | Get the article you have open in NetNewsWire |
| `search_articles` | | Find articles containing a keyword or phrase |
| `mark_articles` | ✓ | Mark articles read, unread, starred or unstarred |
| `mark_all_read` | ✓ | Mark everything unread in one feed or folder as read |
| `subscribe` | ✓ | Subscribe to an RSS/Atom feed |

### `list_feeds`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `account` | string | all accounts | Exact account name, e.g. `On My Mac` |

Returns accounts as `{name, active, feeds, folders}`. Each feed is `{name, url, homePageUrl}`.

### `get_articles`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `feedUrl` | string | | Only this feed. Takes precedence over `folderName` |
| `folderName` | string | | Only feeds in this folder |
| `unreadOnly` | boolean | `false` | Can be combined with `starredOnly` |
| `starredOnly` | boolean | `false` | |
| `publishedSince` | string | | Only articles published at or after this ISO 8601 date or date-time, e.g. `2026-12-24` (local midnight) or `2026-12-24T18:00:00Z` |
| `limit` | integer | `50` | 1–1000 |

Returns `{id, title, url, read, starred, datePublished, feed, feedUrl, dateArrived, summary}` per article. `dateArrived` is when NetNewsWire first saw the article, in ISO 8601. `summary` is omitted when the article has none. If exactly `limit` articles come back, there may be more.

Which articles you get depends on `publishedSince`:

- **With it:** the newest articles across all matching feeds, newest first. Articles without a published date use their modified date, then their arrival date, as NetNewsWire does. This reads every matching feed, which takes several seconds on a library of a few hundred feeds. Add `folderName` or `feedUrl` to make it faster.
- **Without it:** articles feed by feed, newest first within each feed, until `limit` is reached. This is fast, but they are **not** the newest across all feeds.

An article can arrive days after its published date, so `publishedSince` can miss new arrivals. Use `unreadOnly` to catch those.

### `read_article`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `articleId` | string | required | `id` from `get_articles` or `search_articles` |
| `feedUrl` | string | | The article's `feedUrl` |

Returns `{id, title, url, feed, feedUrl, datePublished, read, starred, authors, summary, html, text}`. `text` is empty for RSS feeds, whose body is in `html`. Reading an article does not mark it as read.

### `get_current_article`

Takes no parameters. Returns the same fields as `read_article`, or an error unless exactly one article is selected.

### `search_articles`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `query` | string | required | Matched as one phrase in the title, body and summary, ignoring case. The body is matched as HTML source, so a phrase split by a tag is missed |
| `limit` | integer | `20` | 1–100 |
| `feedUrls` | string[] | all feeds | Only search these feeds. Faster, and matches in other feeds cannot use up `limit` |

Returns the same fields as `get_articles`, without `summary`, in the same feed-by-feed order. Feeds that cannot be read are skipped; the reply says so only when nothing was found.

### `mark_articles`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `articleIds` | string[] | required | 1–200 IDs |
| `action` | string | required | `read`, `unread`, `starred` or `unstarred` |
| `feedUrl` | string | | Use when all IDs are from one feed. Without it, an ID that several feeds share is marked in all of them |

Reports how many IDs were marked, how many were not found, and how many feeds could not be read. An ID marked in several feeds counts once, and the reply says so if one of those feeds refused.

### `mark_all_read`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `feedUrl` | string | | Give either this or `folderName`, not both |
| `folderName` | string | | |
| `arrivedUntil` | string | everything | Only articles that arrived at or before this ISO 8601 date or date-time, to the whole second. A bare date means the start of that day |

Marks articles you may never have seen, and there is no undo. If several accounts have that feed or folder, all of them are marked. To mark only articles from a list, use `mark_articles`. To mark a whole feed after scanning it, pass the latest `dateArrived` from the scan as `arrivedUntil`, so anything that arrived afterwards stays unread.

Both names must match exactly, including upper and lower case. `mark_articles` and `read_article` also need the exact `feedUrl`. The other tools ignore case in feed URLs and folder names, except that `subscribe` treats feed URLs that differ in case as different feeds.

It cannot mark the whole library at once. With a very large backlog it stops after a little over 3 minutes and says so; repeat the call to continue.

### `subscribe`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `feedUrl` | string | required | Feed URL |
| `folderName` | string | | An existing folder. Without it, the feed goes into the first active account |

Replies with the feed's URL and account. If that account already has the feed, nothing is added or moved.

### Why pass `feedUrl`?

Article IDs are only unique within a feed, so `feedUrl` makes sure the right article is used. If two accounts have the same feed, `read_article` returns the first copy and the marking tools change both. It is also faster: without it, `mark_articles` checks every feed, and `read_article` may have to.

## Example Workflow

**Scan, summarize, then mark as read:**

> "Get my unread articles from the last day and summarize the most interesting ones. Star the ones I should read in full, and mark the rest as read."

Claude does this with `get_articles`, then `mark_articles` with the returned IDs, one call per `feedUrl`, so that no other feed's article with the same ID is marked.

**Clear a backlog:**

> "Mark everything in my News folder that arrived before December as read."

**Topic research:**

> "Search my News folder's feeds for articles about 'AI agents' and summarize them."

Search has no date filter. For recent articles only, ask for the articles since a date instead.

**Feed management:**

> "Subscribe to https://example.com/feed.xml in my Tech folder."

## Troubleshooting

| Message | What to do |
|---------|------------|
| `NetNewsWire is not running` | Start NetNewsWire. The server never launches it for you |
| `AppleScript error: … (-1743)` | Allow the app that runs the server (Claude, or your terminal) to control NetNewsWire in System Settings → Privacy & Security → Automation |
| `AppleScript timed out after …s` or `(-1712)` | Narrow the request with `feedUrl` or `folderName`, or a smaller `limit` |
| `Article not found` | The article may be gone, or `feedUrl` does not match. Fetch the list again |
| `Folder not found` | `subscribe` needs an existing folder. Check the name with `list_feeds` |
| `No matching feed or folder found` | The name or URL is wrong, the folder is empty, or its account is switched off. Check with `list_feeds` |
| `NetNewsWire could not subscribe` | The URL is unreachable, is not a feed, or leads to a feed you already have |

## Development

The tests need Node.js 20.19 or 22.12 or newer. The server itself runs on 18.

```bash
npm run dev    # Watch mode — recompiles on changes
npm run build  # Production build
npm start      # Run the server
npm test       # Unit tests (any OS)
npm run lint   # ESLint
npx tsx scripts/e2e-test.ts  # Read-only live test with timings (build first; macOS, NetNewsWire running)
```

How a call flows:

| File | Role |
|------|------|
| `src/server.ts` | Defines the tools and their parameters |
| `src/applescript/scripts.ts` | Generates the AppleScript for each tool |
| `src/applescript/bridge.ts` | Runs it with `osascript` and turns failures into readable errors |
| `src/parsers.ts` | Turns the output into JSON |

Two rules when changing `scripts.ts`:

- **Never pair article lists from separate requests, and never act on articles selected with `whose`.** NetNewsWire returns articles with the same date in a different order each time. Read `properties of every article` in one request and write with `article id`. The unit tests check the generated text only, so run the live test too.
- **Count Apple Events.** Each one costs about 9 ms, so one per feed adds up to seconds on a large library.

## License

MIT
