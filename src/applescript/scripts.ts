/**
 * AppleScript templates for communicating with NetNewsWire.
 *
 * Property names match NNW's sdef (scripting dictionary):
 * - Application: current article, selected articles, accounts, feeds
 * - Account: name, id, active, allFeeds, folders, opml representation
 * - Feed: url, name, homepage url, icon url, favicon url, articles, authors
 * - Folder: name, id, feeds, articles
 * - Article: id, title, url, external url, contents, html, summary,
 *            published date, arrived date, read (r/w), starred (r/w), feed
 * - Author: name, url, avatar url, email address
 */

export const scripts = {
  /**
   * List all accounts with their feeds and folders.
   * Uses `every feed of acct` for top-level feeds (not in any folder).
   * Reads feed properties in bulk: 3 Apple Events per account/folder, not per feed.
   * Pairing the lists by position is safe here: unlike articles, feeds keep
   * their order between Apple Events.
   */
  listFeeds: (accountName?: string) => {
    const accountFilter = accountName
      ? `whose name is "${escapeForAppleScript(accountName)}"`
      : "";
    const feedRows = (container: string) => `
      set {fNames, fUrls, fHomes} to {name, url, homepage url} of every feed of ${container}
      repeat with i from 1 to count of fUrls
        set output to output & "FEED:" & my joinRow({item i of fNames, item i of fUrls, item i of fHomes})
      end repeat`;
    return `
tell application "NetNewsWire"
  set output to ""
  with timeout of 300 seconds
    repeat with acct in every account ${accountFilter}
      set output to output & "ACCOUNT:" & my joinRow({name of acct, active of acct})
${feedRows("acct")}
      repeat with fld in every folder of acct
        set output to output & "FOLDER:" & my joinRow({name of fld})
${feedRows("fld")}
      end repeat
    end repeat
  end timeout
  return output
end tell
${JOIN_ROW}`;
  },

  /**
   * Get articles filtered by various criteria.
   * See `articleRows` for why each feed is read whole and filtered here.
   */
  getArticles: (opts: {
    feedUrl?: string;
    folderName?: string;
    unreadOnly?: boolean;
    starredOnly?: boolean;
    publishedSince?: Date;
    limit?: number;
  }) => {
    const limit = opts.limit ?? 50;
    const articleBlock = articleRows(
      [
        ...(opts.unreadOnly
          ? [{ whose: "read is false", record: "read of r is false" }]
          : []),
        ...(opts.starredOnly
          ? [{ whose: "starred is true", record: "starred of r is true" }]
          : []),
      ],
      " and ",
      "articleCount",
      "maxArticles",
      true,
      // Feeds are newest first, so nothing after this one can qualify.
      opts.publishedSince &&
        "my articleDate(published date of r, modified date of r, arrived date of r) < sinceDate"
    );
    // With a date, the caller sorts across feeds, and the first `limit` of each
    // feed always contain the newest `limit` overall.
    const body = opts.publishedSince
      ? `
        set articleCount to 0
${articleBlock}`
      : `
        if articleCount ≥ maxArticles then exit repeat
${articleBlock}`;

    return `
tell application "NetNewsWire"
  set output to ""
  set articleCount to 0
  set maxArticles to ${limit}${
    opts.publishedSince
      ? `
  set sinceDate to ${makeDate(opts.publishedSince)}`
      : ""
  }
  with timeout of 300 seconds
${forEachFeed(opts, body)}
  end timeout
  return output
end tell
${JOIN_ROW}
${opts.feedUrl ? FEEDS_WITH_URL : ""}
${opts.publishedSince ? MAKE_DATE : ""}`;
  },

  /**
   * Read the full content of a specific article by ID.
   *
   * Performance notes:
   * - Looks the article up with `article id`, one Apple Event per feed, and
   *   reads its properties as a single record. A feed without the article
   *   raises -1728, which the per-feed `try` skips.
   * - Returns from inside the feed loop the moment a match comes back,
   *   so we don't keep scanning remaining feeds after we've found it.
   * - Wraps in `with timeout of 300 seconds` so individual Apple Events
   *   don't fail with -1712 on large libraries.
   *
   * Error handling mirrors markArticles: per-feed `try` so a transient
   * glitch on one feed doesn't abort the whole lookup, but the five
   * systemic codes are re-raised so the caller sees actionable failures
   * instead of a misleading "Article not found".
   *
   * `feedUrl` skips every other feed. Besides speed, it disambiguates: NNW's
   * scripting `id` is the feed's own ID, so it is only unique within a feed.
   */
  readArticle: (articleId: string, feedUrl?: string) => `
tell application "NetNewsWire"
  with timeout of 300 seconds
    repeat with acct in every account
      repeat with nthFeed in ${feedUrl ? feedsWithUrl(feedUrl) : "allFeeds of acct"}
        try
          set a to properties of (article id "${escapeForAppleScript(articleId)}" of nthFeed)
          set aTitle to ""
          try
            set aTitle to title of a
          end try
          set aUrl to ""
          try
            set aUrl to url of a
          end try
          set aHtml to ""
          try
            set aHtml to html of a
          end try
          set aText to ""
          try
            set aText to contents of a
          end try
          set aSummary to ""
          try
            set aSummary to summary of a
          end try
          set aDate to ""
          try
            set aDate to published date of a as string
          end try
          set aRead to read of a
          set aStarred to starred of a
          set aFeed to name of nthFeed
          set aAuthors to ""
          try
            repeat with auth in every author of (article id "${escapeForAppleScript(articleId)}" of nthFeed)
              set aAuthors to aAuthors & name of auth & ", "
            end repeat
          end try
          return "TITLE:" & aTitle & linefeed & "URL:" & aUrl & linefeed & "FEED:" & aFeed & linefeed & "DATE:" & aDate & linefeed & "READ:" & aRead & linefeed & "STARRED:" & aStarred & linefeed & "AUTHORS:" & aAuthors & linefeed & "SUMMARY:" & aSummary & linefeed & "HTML:" & aHtml & linefeed & "TEXT:" & aText
        on error errMsg number errNum
          -- Re-raise systemic errors so the caller sees them instead of
          -- a misleading "Article not found". Per-feed transient errors
          -- are still swallowed so one bad feed doesn't kill an
          -- otherwise-working lookup. Codes:
          --   -128  user cancelled
          --   -600  application not running
          --   -609  connection invalid
          --   -1712 Apple Event timed out (despite the outer 300s wrapper)
          --   -1743 not authorized (automation permission denied)
          ${RERAISE_SYSTEMIC}
        end try
      end repeat
    end repeat
  end timeout
  return "ERROR:Article not found"
end tell
${feedUrl ? FEEDS_WITH_URL : ""}`,

  /**
   * Mark articles as read/unread or starred/unstarred.
   *
   * Performance notes (fixes #2, #4):
   * - Reads each feed's IDs in one Apple Event, then writes by `article id`.
   * - Without `feedUrl` it checks every feed, about 9 ms each. It must not stop
   *   once every ID was seen: feeds can share an article ID, and the copy the
   *   caller listed may be in a later feed.
   * - Wraps in `with timeout` so individual Apple Events don't fail with
   *   a -1712 default-timeout error on large libraries.
   *
   * Never select the articles to write with `whose`: with several matches it
   * can return articles that were not asked for (see `articleRows`).
   *
   * Error handling: the per-feed try block exists so a transient glitch on
   * one feed (e.g. unexpected NNW internal state) doesn't abort an entire
   * batch. Systemic errors that the user actually needs to act on —
   * automation permission denied, app quit mid-script, user cancelled,
   * outer-timeout exceeded — are explicitly re-raised so callers see an
   * actionable failure instead of a misleading `MARKED:0`.
   *
   * `feedUrl` skips every other feed; see readArticle.
   */
  markArticles: (
    articleIds: string[],
    action: "read" | "unread" | "starred" | "unstarred",
    feedUrl?: string
  ) => {
    const property = action === "read" || action === "unread" ? "read" : "starred";
    const value = action === "read" || action === "starred" ? "true" : "false";
    const wantedIds = articleIds
      .map((id) => `"${escapeForAppleScript(id)}"`)
      .join(", ");
    return `
tell application "NetNewsWire"
  set matchCount to 0
  set failCount to 0
  set wantedIds to {${wantedIds}}
  set foundIds to {}
  set failedIds to {}
  with timeout of 300 seconds
    repeat with acct in every account
      repeat with nthFeed in ${feedUrl ? feedsWithUrl(feedUrl) : "allFeeds of acct"}
        try
          set feedIds to id of every article of nthFeed
          considering case
            repeat with wantedId in wantedIds
              set wantedId to wantedId as text
              if feedIds contains {wantedId} then
                try
                  set ${property} of (article id wantedId of nthFeed) to ${value}
                  if foundIds does not contain {wantedId} then
                    set end of foundIds to wantedId
                    set matchCount to matchCount + 1
                  end if
                on error errMsg number errNum
                  ${RERAISE_SYSTEMIC}
                  set end of failedIds to wantedId
                end try
              end if
            end repeat
          end considering
        on error errMsg number errNum
          -- Re-raise systemic errors so the caller sees them instead of
          -- a misleading MARKED:0. Per-feed transient errors are still
          -- swallowed so one bad feed doesn't kill an otherwise-working
          -- batch. Codes:
          --   -128  user cancelled
          --   -600  application not running
          --   -609  connection invalid
          --   -1712 Apple Event timed out (despite the outer 300s wrapper)
          --   -1743 not authorized (automation permission denied)
          ${RERAISE_SYSTEMIC}
        end try
      end repeat
    end repeat
  end timeout
  -- Count each ID once, and as failed only if no copy of it was marked.
  considering case
    repeat with failedId in failedIds
      set failedId to failedId as text
      if foundIds does not contain {failedId} then
        set end of foundIds to failedId
        set failCount to failCount + 1
      end if
    end repeat
  end considering
  return "MARKED:" & matchCount & "/" & failCount
end tell
${feedUrl ? FEEDS_WITH_URL : ""}`;
  },

  /**
   * Mark every unread article of one feed or folder as read, optionally only
   * those that arrived at or before `arrivedUntil`.
   *
   * Writes by `article id`, like markArticles, and counts single articles that
   * fail. Stops after MARK_ALL_SECONDS, so that the caller learns what was
   * marked instead of getting a timeout. Matches names case-sensitively: there
   * is no undo for marking "AI" when "ai" was meant.
   */
  markAllRead: (opts: {
    feedUrl?: string;
    folderName?: string;
    arrivedUntil?: Date;
  }) => {
    // Arrival times have fractions of a second that callers never see.
    const cutoff =
      opts.arrivedUntil && new Date(opts.arrivedUntil.getTime() + 1000);
    const body = `
        if outOfTime then exit repeat
        set feedCount to feedCount + 1
        repeat with r in (get properties of every article of nthFeed)
          if read of r is false${cutoff ? " and arrived date of r < cutoffDate" : ""} then
            if my secondsSince(startTime) > ${MARK_ALL_SECONDS} then
              set outOfTime to true
              exit repeat
            end if
            try
              set wantedId to id of r
              set read of (article id wantedId of nthFeed) to true
              set markedCount to markedCount + 1
            on error errMsg number errNum
              ${RERAISE_SYSTEMIC}
              set failCount to failCount + 1
            end try
          end if
        end repeat`;
    return `
tell application "NetNewsWire"
  set feedCount to 0
  set markedCount to 0
  set failCount to 0
  set outOfTime to false
  set startTime to my secondsSince(missing value)${
    cutoff
      ? `
  set cutoffDate to ${makeDate(cutoff)}`
      : ""
  }
  with timeout of 300 seconds
  considering case
${forEachFeed(opts, body)}
  end considering
  end timeout
  if feedCount is 0 then return "ERROR:No matching feed or folder found"
  return "MARKED:" & markedCount & "/" & failCount & "/" & outOfTime
end tell
${SECONDS_SINCE}
${opts.feedUrl ? FEEDS_WITH_URL : ""}
${cutoff ? MAKE_DATE : ""}`;
  },

  /**
   * Subscribe to a new feed.
   */
  subscribe: (feedUrl: string, folderName?: string) => {
    if (folderName) {
      return `
tell application "NetNewsWire"
  repeat with acct in every account
    repeat with fld in every folder of acct
      if name of fld is "${escapeForAppleScript(folderName)}" then
        make new feed at fld with properties {url:"${escapeForAppleScript(feedUrl)}"}
        return "OK"
      end if
    end repeat
  end repeat
  return "ERROR:Folder not found"
end tell`;
    }
    return `
tell application "NetNewsWire"
  make new feed at first account with properties {url:"${escapeForAppleScript(feedUrl)}"}
  return "OK"
end tell`;
  },

  /**
   * Search articles by keyword in title and body content.
   *
   * Performance notes (fixes #6):
   * - Uses a `whose` clause so NetNewsWire performs the substring match natively,
   *   and only feeds with a match are read. Only the *count* is used: the
   *   articles `whose` returns can be wrong (see `articleRows`). Pre-fix shape was an unfiltered
   *   `repeat with a in every article of nthFeed` that fetched `contents of a`
   *   for every article in the library — which exceeded the bridge's 60 s
   *   subprocess cap for any non-trivial library and surfaced as the misleading
   *   "Command failed: osascript -e <script>" error in #6.
   * - Wraps in `with timeout of 300 seconds` so individual Apple Events don't
   *   fail with -1712 on large libraries before our outer cap kicks in.
   * - Early-exits at every loop level (account, feed, match) as soon as the
   *   limit is reached, so once we have N results we don't keep scanning.
   * - Per-feed try/on-error mirrors `markArticles`: per-feed transient glitches
   *   are swallowed so one bad feed doesn't kill an otherwise-working search,
   *   but the five systemic Apple Event errors (-128, -600, -609, -1712, -1743)
   *   are re-raised so the caller gets an actionable failure instead of an
   *   empty result.
   *
   * Why we OR four predicates (title / html / contents / summary):
   *
   * NetNewsWire exposes four `text read-only` properties on `article` that
   * can carry body content, and which ones are populated depends on the feed
   * format. The iteration-3 caveat ("body matching is opportunistic, often
   * doesn't work") was wrong; the iteration-4 fix was sourced from a walk
   * of the NetNewsWire codebase at commit
   *   c9d54214e346fc6cfa33724fdbfea3f96ac4e8d5
   * and confirmed empirically against the same five feeds that had returned
   * 0 body-matches in iteration-3 diagnostics.
   *
   * Property → backing field mapping (from
   * Mac/Scripting/Article+Scriptability.swift):
   *   title    → article.title
   *   html     → article.contentHTML  ?? ""
   *   contents → article.contentText  ?? ""
   *   summary  → article.summary      ?? ""
   *
   * Which fields get populated, by feed format:
   *   RSS  : Modules/RSParser/Sources/RSParser/Feeds/XML/RSSItem.swift
   *          hardcodes ParsedItem(contentText: nil, contentHTML: <body>, ...).
   *          So contentText is ALWAYS nil for RSS — `contents` is empty.
   *          The body bytes land in contentHTML, exposed via `html`.
   *   Atom : The Atom parser may populate contentText and/or summary in
   *          addition to contentHTML, depending on what the feed includes.
   *
   * NetNewsWire's own GUI search uses an FTS4 virtual table over
   * `contentHTML || contentText || summary` (priority order, first non-empty
   * wins; see Modules/ArticlesDatabase/Sources/ArticlesDatabase/SearchTable.swift).
   * We mirror that union with an OR, without NNW's priority order: any match
   * is enough for "did this article match".
   *
   * Empirical evidence (jellllly420's library, 2026-05-19):
   *   matklad         : contents=0, summary=0, html=8280
   *   Inside Rust Blog: contents=0, summary=0, html=19096
   *   Brendan Gregg   : contents=0, summary=0, html=8555
   *   This Week in Rust: contents=0, summary=0, html=39667
   *   Rust Blog       : contents=0, summary=0, html=197711
   *
   * Why keep `contents` and `summary` in the OR even though they were empty
   * for the sampled RSS feeds: Atom-format feeds populate them independently,
   * and dropping them would be a behavioural regression for any Atom feed
   * in a NNW library. A feed without a match costs one Apple Event,
   * regardless of predicate count.
   */
  searchArticles: (query: string, limit?: number) => {
    const maxResults = limit ?? 20;
    return `
tell application "NetNewsWire"
  set output to ""
  set matchCount to 0
  set maxResults to ${maxResults}
  set searchTerm to "${escapeForAppleScript(query)}"
  with timeout of 300 seconds
    repeat with acct in every account
      if matchCount ≥ maxResults then exit repeat
      repeat with nthFeed in allFeeds of acct
        if matchCount ≥ maxResults then exit repeat
        try
${articleRows(
  ["title", "html", "contents", "summary"].map((p) => ({
    whose: `${p} contains searchTerm`,
    record: `${p} of r contains searchTerm`,
  })),
  " or ",
  "matchCount",
  "maxResults",
  false
)}
        on error errMsg number errNum
          -- Re-raise systemic errors so the caller sees them instead of an
          -- empty result. Per-feed transient errors are still swallowed so
          -- one bad feed doesn't kill an otherwise-working search. Codes:
          --   -128  user cancelled
          --   -600  application not running
          --   -609  connection invalid
          --   -1712 Apple Event timed out (despite the outer 300s wrapper)
          --   -1743 not authorized (automation permission denied)
          ${RERAISE_SYSTEMIC}
        end try
      end repeat
    end repeat
  end timeout
  return output
end tell
${JOIN_ROW}`;
  },

  /**
   * Get the currently selected article in NetNewsWire.
   */
  getCurrentArticle: () => `
tell application "NetNewsWire"
  set a to current article
  if a is missing value then
    return "ERROR:No article selected"
  end if
  set aTitle to ""
  try
    set aTitle to title of a
  end try
  set aUrl to ""
  try
    set aUrl to url of a
  end try
  set aHtml to ""
  try
    set aHtml to html of a
  end try
  set aText to ""
  try
    set aText to contents of a
  end try
  set aSummary to ""
  try
    set aSummary to summary of a
  end try
  set aDate to ""
  try
    set aDate to published date of a as string
  end try
  set aRead to read of a
  set aStarred to starred of a
  set aFeed to name of feed of a
  return "TITLE:" & aTitle & linefeed & "URL:" & aUrl & linefeed & "FEED:" & aFeed & linefeed & "DATE:" & aDate & linefeed & "READ:" & aRead & linefeed & "STARRED:" & aStarred & linefeed & "SUMMARY:" & aSummary & linefeed & "HTML:" & aHtml & linefeed & "TEXT:" & aText
end tell`,
} as const;

function escapeForAppleScript(str: string): string {
  return str.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** AppleScript list of the account's feeds with this URL (needs FEEDS_WITH_URL). */
function feedsWithUrl(feedUrl: string): string {
  return `my feedsWithUrl(acct, "${escapeForAppleScript(feedUrl)}")`;
}

/**
 * AppleScript handler finding feeds by URL. One Apple Event for the whole
 * account: asking each feed for its URL costs about 9 ms per feed. Ignores
 * case unless called inside `considering case`, which carries over.
 */
const FEEDS_WITH_URL = `
on feedsWithUrl(acct, wantedUrl)
  set matches to {}
  tell application "NetNewsWire"
    repeat with r in (get properties of allFeeds of acct)
      if url of r is wantedUrl then set end of matches to feed id (id of r) of acct
    end repeat
  end tell
  return matches
end feedsWithUrl`;

/**
 * Codes the user has to act on; anything else affects one feed or article only.
 * -128 cancelled, -600 not running, -609 connection invalid, -1712 timed out,
 * -1743 not authorized.
 */
const RERAISE_SYSTEMIC = `if errNum is -128 or errNum is -600 or errNum is -609 or errNum is -1712 or errNum is -1743 then
                error errMsg number errNum
              end if`;

/** Run `body` (AppleScript using `nthFeed`) for a feed, a folder, or every feed. */
function forEachFeed(
  scope: { feedUrl?: string; folderName?: string },
  body: string
): string {
  if (!scope.feedUrl && scope.folderName) {
    return `
  repeat with acct in every account
    repeat with fld in every folder of acct
      if name of fld is "${escapeForAppleScript(scope.folderName)}" then
        repeat with nthFeed in every feed of fld
${body}
        end repeat
      end if
    end repeat
  end repeat`;
  }
  return `
  repeat with acct in every account
    repeat with nthFeed in ${scope.feedUrl ? feedsWithUrl(scope.feedUrl) : "allFeeds of acct"}
${body}
    end repeat
  end repeat`;
}

/** AppleScript date for a JS date, in local time (needs MAKE_DATE). */
function makeDate(date: Date): string {
  const seconds =
    date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds();
  return `my makeDate(${date.getFullYear()}, ${date.getMonth() + 1}, ${date.getDate()}, ${seconds})`;
}

/** Builds a date from numbers, because `date "..."` depends on the Mac's locale. */
const MAKE_DATE = `
on makeDate(y, m, d, secs)
  set theDate to current date
  set day of theDate to 1
  set year of theDate to y
  set month of theDate to m
  set day of theDate to d
  set time of theDate to secs
  return theDate
end makeDate`;

/** markAllRead's time budget, well inside the 300 s after which Node kills osascript. */
const MARK_ALL_SECONDS = 240;

/**
 * Clock for MARK_ALL_SECONDS: the current date for `missing value`, else the
 * seconds since then. A handler, so `current date` is not sent to NetNewsWire.
 */
const SECONDS_SINCE = `
on secondsSince(startTime)
  if startTime is missing value then return current date
  return (current date) - startTime
end secondsSince`;

/** An article filter, as a `whose` clause and as a test on record `r`. */
interface ArticleTest {
  whose: string;
  record: string;
}

/**
 * Emit one ARTICLE record per article of `nthFeed` that passes `tests`, joined
 * by `joiner`; none means every article. `stopWhen` ends the feed early.
 *
 * NetNewsWire re-reads the feed for every Apple Event and returns articles with
 * equal dates in a different order each time (Feed+Scriptability.swift sorts a
 * Set by date only). So `title of every article` cannot be paired with a
 * separate `id of every article`, and `every article whose ...` repeats some
 * articles and drops others. `properties of every article` is one event with
 * one self-consistent record per article. The count of a `whose` is reliable,
 * so it is used only to skip feeds without a match.
 */
function articleRows(
  tests: ArticleTest[],
  joiner: " and " | " or ",
  counter: string,
  max: string,
  withSummary: boolean,
  stopWhen?: string
): string {
  const whose = tests.map((t) => t.whose).join(joiner);
  // With an early stop, counting first takes longer than it saves.
  const anyMatch = whose && !stopWhen
    ? `(count of (every article of nthFeed whose (${whose}))) > 0`
    : "true";
  const recordMatches = tests.map((t) => t.record).join(joiner) || "true";
  return `
          if ${anyMatch} then
            set aFeedUrl to ""
            repeat with r in (get properties of every article of nthFeed)
              if ${counter} ≥ ${max} then exit repeat${
                stopWhen
                  ? `
              if ${stopWhen} then exit repeat`
                  : ""
              }
              if ${recordMatches} then
                if aFeedUrl is "" then set {aFeed, aFeedUrl} to {name of nthFeed, url of nthFeed}
                set output to output & "ARTICLE:" & my joinRow({id of r, title of r, url of r, read of r, starred of r, published date of r, aFeed, aFeedUrl, my dateStamp(my articleDate(published date of r, modified date of r, arrived date of r)), my dateStamp(arrived date of r)${
                  withSummary ? ", summary of r" : ""
                }})
                set ${counter} to ${counter} + 1
              end if
            end repeat
          end if`;
}

/**
 * AppleScript handler joining values into one record. Uses the ASCII unit (31)
 * and record (30) separators because titles, feed names and summaries can
 * contain "|" and newlines. Must sit outside the `tell` block.
 */
const JOIN_ROW = `
on joinRow(rowValues)
  set cells to {}
  repeat with i from 1 to count of rowValues
    set cell to item i of rowValues
    if cell is missing value then set cell to ""
    try
      set end of cells to cell as text
    on error
      set end of cells to ""
    end try
  end repeat
  set AppleScript's text item delimiters to character id 31
  return (cells as text) & character id 30
end joinRow

on articleDate(published, modified, arrived)
  -- The date NetNewsWire sorts by (logicalDatePublished in Article.swift).
  if published is not missing value then return published
  if modified is not missing value then return modified
  return arrived
end articleDate

on dateStamp(d)
  if d is missing value then return ""
  return ((year of d) as text) & "-" & ((month of d) as integer) & "-" & (day of d) & "-" & (time of d)
end dateStamp`;
