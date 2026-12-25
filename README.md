# NetNewsWire MCP Server

An MCP server that connects Claude to [NetNewsWire](https://netnewswire.com/) via AppleScript on macOS. Browse feeds, fetch and search articles, mark as read/starred, and subscribe to new feeds.

## Requirements

- **macOS** (uses AppleScript to communicate with NetNewsWire)
- **NetNewsWire** must be running
- **Node.js** >= 18.0.0

## Installation

> **Known issue in the published 0.1.4** (Options 1 and 3): `mark_articles` with several IDs can mark the wrong articles when articles in a feed share a publish date. This source tree contains the fix, so use Option 2 from this checkout until a newer version is released.

### Option 1: MCP Bundle (.mcpb)

Download the `.mcpb` file from [Releases](https://github.com/jellllly420/netnewswire-mcp/releases) and double-click to install in Claude Desktop.

### Option 2: Build from Source

```bash
git clone https://github.com/jellllly420/netnewswire-mcp.git
cd netnewswire-mcp
npm install
npm run build
```

Then add to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json`):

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

For Claude Code, run this instead, then restart Claude Code:

```bash
claude mcp add netnewswire -s user -- node /path/to/netnewswire-mcp/dist/index.js
```

### Option 3: npx

```json
{
  "mcpServers": {
    "netnewswire": {
      "command": "npx",
      "args": ["@jellllly/netnewswire-mcp"]
    }
  }
}
```

## Tools

| Tool | Changes data | Description |
|------|:---:|-------------|
| `list_feeds` | | List accounts, folders and feeds |
| `get_articles` | | List articles, filtered by read state, star, feed or folder |
| `read_article` | | Get one article's full content |
| `search_articles` | | Find articles containing a keyword or phrase |
| `mark_articles` | ✓ | Mark articles read, unread, starred or unstarred |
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
| `limit` | integer | `50` | 1–200 |

Returns `{id, title, url, read, starred, datePublished, feed, feedUrl, summary}` per article. `summary` is omitted when the article has none.

Articles come feed by feed, newest first within each feed, until `limit` is reached. They are **not** the newest across all feeds, and there is no date filter. To cover a large library, go folder by folder or feed by feed.

### `read_article`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `articleId` | string | required | `id` from `get_articles` or `search_articles` |
| `feedUrl` | string | | The article's `feedUrl` |

Returns `{title, url, feed, datePublished, read, starred, authors, summary, html, text}`. `text` is empty for RSS feeds, whose body is in `html`. Reading an article does not mark it as read.

### `search_articles`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `query` | string | required | Matched as one phrase in the title, body and summary |
| `limit` | integer | `20` | 1–100 |

Returns the same fields as `get_articles`, without `summary`, in the same feed-by-feed order.

### `mark_articles`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `articleIds` | string[] | required | 1–200 IDs |
| `action` | string | required | `read`, `unread`, `starred` or `unstarred` |
| `feedUrl` | string | | Use when all IDs are from one feed |

Reports how many articles were marked and how many IDs were not found.

### `subscribe`

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `feedUrl` | string | required | Feed URL |
| `folderName` | string | | An existing folder. Without it, the feed goes into the first account |

### Why pass `feedUrl`?

Article IDs are only unique within a feed, so `feedUrl` makes sure the right article is used. It is also faster when an article is hard to find: without it, every feed may have to be checked.

## Example Workflow

**Scan, summarize, then mark as read:**

> "Get the unread articles in my News folder and summarize the most interesting ones. Star the ones I should read in full, and mark the rest as read."

Claude does this with `get_articles`, then `mark_articles` using the returned IDs, so only articles it has seen are marked.

**Topic research:**

> "Search my feeds for articles about 'AI agents' and summarize what's been published recently."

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

## Development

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
