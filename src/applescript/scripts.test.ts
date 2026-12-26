import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { scripts } from "./scripts.js";

/**
 * Tests for the AppleScript template generators.
 *
 * These tests assert the *intent* of the generated AppleScript via
 * substring/pattern matches, not snapshots — exact whitespace can change
 * without anything being broken, but the structural pieces (filter
 * pushdown, early exit, timeout wrapping, escaping, error sentinels)
 * are the things the runtime actually depends on.
 */

describe("scripts.markArticles", () => {
  // ── Performance-critical structure (regression tests for #2, #4) ─────
  describe("performance structure", () => {
    it("writes by exact article ID, never through a `whose` selection", () => {
      // `every article whose (id is A or id is B)` can return articles that
      // were not asked for when several share a date, so it would mark the
      // wrong ones and still report the right count.
      const s = scripts.markArticles(["a", "b"], "starred");
      expect(s).toContain('set wantedIds to {"a", "b"}');
      expect(s).toContain("set starred of (article id wantedId of nthFeed) to true");
      expect(s).not.toContain("nthFeed whose");
    });

    it("reads each feed's IDs in one Apple Event", () => {
      const s = scripts.markArticles(["a"], "starred");
      expect(s).toContain("set feedIds to id of every article of nthFeed");
      expect(s).not.toContain("id of a");
    });

    it("keeps going after one article fails, and counts it", () => {
      const s = scripts.markArticles(["a", "b"], "read");
      expect(s).toMatch(
        /try\s+set read of \(article id wantedId of nthFeed\) to true[\s\S]*set end of failedIds to wantedId\s+end try/
      );
    });

    it("compares IDs case-sensitively", () => {
      // YouTube IDs, for example, can differ only in case.
      expect(scripts.markArticles(["a"], "read")).toContain("considering case");
      // The feed URL too, and alike for reading and marking: the handler
      // inherits this from its caller.
      for (const s of [scripts.markArticles(["a"], "read", "u"), scripts.readArticle("a", "u")]) {
        expect(s).toMatch(/considering case[\s\S]*my feedsWithUrl\(acct, \{"u"\}\)[\s\S]*end considering/);
      }
    });

    it("wraps the work in `with timeout of 300 seconds`", () => {
      const s = scripts.markArticles(["abc"], "starred");
      expect(s).toContain("with timeout of 300 seconds");
      expect(s).toContain("end timeout");
    });

    it("checks every feed, because feeds can share an article ID", () => {
      const s = scripts.markArticles(["abc"], "read");
      expect(s).toContain("repeat with nthFeed in (get allFeeds of acct)");
      expect(s).not.toContain("exit repeat");
    });

    it("tells an ID that failed everywhere from one that failed in some feeds", () => {
      const s = scripts.markArticles(["abc"], "read");
      expect(s).toContain("set end of failedIds to wantedId");
      expect(s).toMatch(
        /if foundIds contains \{failedId\} then\s+set partialCount to partialCount \+ 1\s+else\s+set failCount to failCount \+ 1/
      );
    });

    it("returns the MARKED: prefix the server.ts parser expects", () => {
      const s = scripts.markArticles(["abc"], "starred");
      expect(s).toContain('return "MARKED:" & matchCount & "/" & failCount');
    });

    it("includes every ID of a batch", () => {
      const ids = Array.from({ length: 50 }, (_, i) => `id-${i}`);
      const s = scripts.markArticles(ids, "starred");
      // First and last IDs make it into the list.
      expect(s).toContain('"id-0"');
      expect(s).toContain('"id-49"');
    });
  });

  // ── Error handling: systemic vs. per-feed transient ──────────────────
  describe("error handling", () => {
    it("attaches an `on error` handler so errors aren't blindly swallowed", () => {
      // A bare `try ... end try` (no `on error` block) hides everything,
      // including automation-permission failures that would otherwise
      // surface to the user as actionable errors.
      const s = scripts.markArticles(["abc"], "starred");
      expect(s).toContain("on error errMsg number errNum");
    });

    it("rethrows the five systemic Apple Event error codes", () => {
      const s = scripts.markArticles(["abc"], "starred");
      // -128 user cancelled, -600 not running, -609 connection invalid,
      // -1712 timeout, -1743 not authorized. These are the failures the
      // user actually needs to see — not "MARKED:0 because we silently
      // swallowed the permission error on every feed".
      for (const code of [-128, -600, -609, -1712, -1743]) {
        expect(s).toContain(`errNum is ${code}`);
      }
    });

    it("rethrows by re-raising the original error number", () => {
      const s = scripts.markArticles(["abc"], "starred");
      expect(s).toContain("error errMsg number errNum");
    });
  });

  // ── action → property/value mapping ──────────────────────────────────
  describe("action mapping", () => {
    it("read sets the read property to true", () => {
      const s = scripts.markArticles(["x"], "read");
      expect(s).toContain("set read of (article id wantedId of nthFeed) to true");
    });

    it("unread sets the read property to false", () => {
      const s = scripts.markArticles(["x"], "unread");
      expect(s).toContain("set read of (article id wantedId of nthFeed) to false");
    });

    it("starred sets the starred property to true", () => {
      const s = scripts.markArticles(["x"], "starred");
      expect(s).toContain("set starred of (article id wantedId of nthFeed) to true");
    });

    it("unstarred sets the starred property to false", () => {
      const s = scripts.markArticles(["x"], "unstarred");
      expect(s).toContain("set starred of (article id wantedId of nthFeed) to false");
    });

    it("read action does NOT touch starred", () => {
      const s = scripts.markArticles(["x"], "read");
      expect(s).not.toContain("set starred of");
    });

    it("starred action does NOT touch read", () => {
      const s = scripts.markArticles(["x"], "starred");
      expect(s).not.toContain("set read of");
    });
  });

  // ── ID escaping (injection / quoting safety) ─────────────────────────
  describe("id escaping", () => {
    it("escapes double quotes in IDs", () => {
      const s = scripts.markArticles(['id with "quotes"'], "starred");
      expect(s).toContain('{"id with \\"quotes\\""');
    });

    it("escapes backslashes in IDs", () => {
      // JS literal "a\\b" is the 3-char string a\b. After escape it's a\\b
      // in AppleScript source, which is `"a\\\\b"` in JS source.
      const s = scripts.markArticles(["a\\b"], "starred");
      expect(s).toContain('{"a\\\\b"');
    });

    it("preserves realistic URL-style IDs without mangling", () => {
      const id = "http://example.com/feed/article-1.html";
      const s = scripts.markArticles([id], "read");
      expect(s).toContain(`{"${id}"}`);
    });

    it("escapes both backslashes and quotes correctly when both appear", () => {
      // JS string: a\"b → escape to a\\\"b in AppleScript source.
      // (backslash is escaped first, then quote)
      const s = scripts.markArticles(['a\\"b'], "starred");
      expect(s).toContain('{"a\\\\\\"b"');
    });
  });
});

describe("scripts.listFeeds", () => {
  it("scopes to a specific account when a name is given", () => {
    const s = scripts.listFeeds("On My Mac");
    expect(s).toContain('whose name is "On My Mac"');
  });

  it("enumerates every account when no filter is given", () => {
    const s = scripts.listFeeds();
    expect(s).toContain("repeat with acct in every account");
    expect(s).not.toContain("whose name is");
  });

  it("escapes account names containing quotes", () => {
    const s = scripts.listFeeds('Acct "X"');
    expect(s).toContain('whose name is "Acct \\"X\\""');
  });

  it("emits ACCOUNT/FOLDER/FEED record prefixes the parser expects", () => {
    const s = scripts.listFeeds();
    expect(s).toContain('"ACCOUNT:"');
    expect(s).toContain('"FOLDER:"');
    expect(s).toContain('"FEED:"');
  });
});

describe("scripts.getArticles", () => {
  it("keeps only unread articles when unreadOnly is set", () => {
    expect(scripts.getArticles({ unreadOnly: true })).toContain("if read of r is false then");
  });

  it("keeps only starred articles when starredOnly is set", () => {
    expect(scripts.getArticles({ starredOnly: true })).toContain("if starred of r is true then");
  });

  it("applies both filters when unreadOnly and starredOnly are set", () => {
    const s = scripts.getArticles({ unreadOnly: true, starredOnly: true });
    expect(s).toContain("if read of r is false and starred of r is true then");
  });

  it("reads each feed in one event, so fields cannot be paired with another article", () => {
    // NNW returns same-date articles in a different order for every Apple
    // Event, so lists from separate events must never be joined by position.
    for (const s of [
      scripts.getArticles({}),
      scripts.getArticles({ unreadOnly: true }),
      scripts.searchArticles("foo"),
    ]) {
      expect(s).toContain("repeat with r in (get properties of every article of nthFeed)");
      expect(s).not.toMatch(/\b(id|title|url|summary|read|starred|date) of (\(?every|\(?articles|a\b)/);
      expect(s).toContain("on joinRow(rowValues)");
    }
    // `whose` may only be counted: the articles it returns can be wrong.
    for (const s of [scripts.getArticles({ unreadOnly: true }), scripts.searchArticles("foo")]) {
      const whose = s.match(/every article of nthFeed whose/g) ?? [];
      expect(whose).toHaveLength(1);
      expect(s).toMatch(/if \(count of \(every article of nthFeed whose \(.*\)\)\) > 0 then/);
    }
  });

  it("scopes by feed URL when feedUrl is given", () => {
    const s = scripts.getArticles({ feedUrl: "https://example.com/feed.xml" });
    expect(s).toContain('repeat with nthFeed in my feedsWithUrl(acct, {"https://example.com/feed.xml"})');
  });

  it("scopes by folder name when folderName is given", () => {
    const s = scripts.getArticles({ folderName: "Tech" });
    expect(s).toContain('if name of fld is "Tech"');
  });

  it("respects an explicit limit", () => {
    const s = scripts.getArticles({ limit: 25 });
    expect(s).toContain("set maxArticles to 25");
  });

  it("defaults to a limit of 50 when none is given", () => {
    const s = scripts.getArticles({});
    expect(s).toContain("set maxArticles to 50");
  });

  it("escapes feed URLs containing quotes", () => {
    const s = scripts.getArticles({ feedUrl: 'https://e.com/"x"' });
    expect(s).toContain('my feedsWithUrl(acct, {"https://e.com/\\"x\\""})');
  });

  it("emits the ARTICLE: record prefix the parser expects", () => {
    const s = scripts.getArticles({});
    expect(s).toContain('"ARTICLE:"');
  });
});

describe("scripts.getArticles publishedSince", () => {
  const since = new Date(2026, 11, 24, 13, 30, 5);

  it("builds the date from numbers, so the Mac's locale does not matter", () => {
    const s = scripts.getArticles({ publishedSince: since });
    expect(s).toContain("set sinceDate to my makeDate(2026, 12, 24, 48605)");
    expect(s).toContain("on makeDate(y, m, d, secs)");
  });

  it("stops at the first older article, by the date NetNewsWire sorts by", () => {
    const s = scripts.getArticles({ publishedSince: since, unreadOnly: true });
    expect(s).toContain(
      "if my articleDate(published date of r, modified date of r, arrived date of r) < sinceDate then exit repeat"
    );
    // published, then modified, then arrived: any other order stops too early.
    expect(s).toMatch(/return published\s+if modified is not missing value then return modified\s+return arrived/);
    expect(s).toContain("if read of r is false then");
    expect(s).not.toContain("nthFeed whose");
    expect(scripts.getArticles({ unreadOnly: true })).not.toContain("sinceDate");
  });

  it("applies the limit per feed, so no feed hides newer articles in another", () => {
    expect(scripts.getArticles({ publishedSince: since })).toMatch(
      /repeat with nthFeed in \(get allFeeds of acct\)\s+set feedCount to feedCount \+ 1\s+set articleCount to 0/
    );
    expect(scripts.getArticles({})).not.toMatch(/set feedCount to feedCount \+ 1\s+set articleCount/);
  });
});

describe("scripts.markAllRead", () => {
  it("writes unread articles by exact ID, never through `whose`", () => {
    const s = scripts.markAllRead({ feedUrl: "u" });
    expect(s).toContain('repeat with nthFeed in my feedsWithUrl(acct, {"u"})');
    expect(s).toContain("if read of r is false then");
    expect(s).toContain("set read of (article id wantedId of nthFeed) to true");
    expect(s).not.toContain("nthFeed whose");
    expect(s).not.toContain("cutoffDate");
  });

  it("scopes to a folder", () => {
    const s = scripts.markAllRead({ folderName: 'A "B"' });
    expect(s).toContain('if name of fld is "A \\"B\\"" then');
    expect(s).not.toContain("allFeeds");
  });

  it("includes articles that arrived within the cutoff's second", () => {
    const s = scripts.markAllRead({ feedUrl: "u", arrivedUntil: new Date(2026, 11, 24, 0, 0, 59) });
    expect(s).toContain("arrived date of r < cutoffDate");
    expect(s).toContain("set cutoffDate to my makeDate(2026, 12, 24, 60)");
  });

  it("matches the folder and feed case-sensitively, as there is no undo", () => {
    expect(scripts.markAllRead({ folderName: "ai" })).toMatch(
      /considering case[\s\S]*if name of fld is "ai" then[\s\S]*end considering/
    );
    // The handler inherits this from its caller, so it must be called inside.
    expect(scripts.markAllRead({ feedUrl: "u" })).toMatch(
      /considering case[\s\S]*my feedsWithUrl\(acct, \{"u"\}\)[\s\S]*end considering/
    );
  });

  it("leaves feed matching case-insensitive for listing and searching", () => {
    for (const s of [scripts.getArticles({ feedUrl: "u" }), scripts.searchArticles("q", 5, ["u"])]) {
      expect(s).toContain("my feedsWithUrl(acct");
      expect(s).not.toContain("considering case");
    }
  });

  it("stops before the client's timeout and says so", () => {
    const s = scripts.markAllRead({ feedUrl: "u" });
    const seconds = Number(s.match(/secondsSince\(startTime\) > (\d+)/)?.[1]);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThan(240); // Claude Desktop drops the call then
    // Checked between feeds too: reading feeds takes time even with nothing to mark.
    expect(s.match(/secondsSince\(startTime\) > \d+/g)).toHaveLength(2);
    expect(s.match(/if outOfTime then exit repeat/g)).toHaveLength(2);
    expect(s).toContain('return "MARKED:" & markedCount & "/" & failCount & "/" & outOfTime & "/" & skippedCount');
  });

  it("reports an unknown feed or folder, and re-raises systemic errors", () => {
    const s = scripts.markAllRead({ feedUrl: "u" });
    expect(s).toContain('if feedCount is 0 then return "ERROR:');
    for (const code of [-128, -600, -609, -1712, -1743]) {
      expect(s).toContain(`errNum is ${code}`);
    }
  });
});

describe("scripts.readArticle", () => {
  // ── Performance-critical structure (pre-emptive fix mirroring #2 / #4) ─
  //
  // The original shape compared `id of a` one article at a time: one Apple
  // Event per article, which timed out on large libraries.
  describe("performance structure", () => {
    it("looks the article up by ID and reads it as one record", () => {
      const s = scripts.readArticle("abc-123");
      expect(s).toContain('set a to properties of (article id "abc-123" of nthFeed)');
      expect(s).not.toContain("nthFeed whose");
    });

    it("wraps the work in `with timeout of 300 seconds`", () => {
      // The default Apple Event timeout is 60s. On a cold cache reading
      // back the full body of an article from a large library, that's
      // not enough — bump to 5 min to match markArticles.
      const s = scripts.readArticle("abc");
      expect(s).toContain("with timeout of 300 seconds");
      expect(s).toContain("end timeout");
    });

    it("returns early as soon as the matching article is found", () => {
      // readArticle's early-exit shape is `return` from inside the feed
      // loop the moment a match comes back. Without this, even a successful
      // match would keep scanning every remaining feed before answering.
      const s = scripts.readArticle("abc");
      // The return must be assembled from a matched article and live inside the loop body, before the not-found sentinel.
      const notFoundIdx = s.indexOf('"ERROR:Article not found"');
      const titleReturnIdx = s.indexOf('return "ARTICLE:" & my joinRow({id of a, title of a');
      expect(titleReturnIdx).toBeGreaterThan(0);
      expect(notFoundIdx).toBeGreaterThan(titleReturnIdx);
    });

    it("preserves the ERROR:Article not found sentinel for misses", () => {
      // server.ts surfaces this string to the caller verbatim; if the
      // fix accidentally drops it, every miss becomes an empty success.
      const s = scripts.readArticle("missing");
      expect(s).toContain('return "ERROR:Article not found"');
    });
  });

  // ── Error handling: systemic vs. per-feed transient ──────────────────
  describe("error handling", () => {
    it("attaches an `on error` handler so errors aren't blindly swallowed", () => {
      const s = scripts.readArticle("abc");
      expect(s).toContain("on error errMsg number errNum");
    });

    it("rethrows the five systemic Apple Event error codes", () => {
      const s = scripts.readArticle("abc");
      // Same five codes as markArticles — the failures the user actually
      // needs to see, not silently turn into "Article not found".
      //   -128 user cancelled
      //   -600 application not running
      //   -609 connection invalid
      //   -1712 Apple Event timed out (despite the outer 300s wrapper)
      //   -1743 not authorized (automation permission denied)
      for (const code of [-128, -600, -609, -1712, -1743]) {
        expect(s).toContain(`errNum is ${code}`);
      }
    });

    it("re-raises by preserving the original error number", () => {
      const s = scripts.readArticle("abc");
      expect(s).toContain("error errMsg number errNum");
    });
  });

  // ── ID escaping (injection / quoting safety) ─────────────────────────
  describe("id escaping", () => {
    it("escapes double quotes in the article ID", () => {
      const s = scripts.readArticle('a"b');
      expect(s).toContain('article id "a\\"b"');
    });

    it("escapes backslashes in the article ID", () => {
      // JS literal "a\\b" is the 3-char string a\b. After escape it's a\\b
      // in AppleScript source, which is `"a\\\\b"` in JS source.
      const s = scripts.readArticle("a\\b");
      expect(s).toContain('article id "a\\\\b"');
    });

    it("preserves realistic URL-style IDs without mangling", () => {
      const id = "http://example.com/feed/article-1.html";
      const s = scripts.readArticle(id);
      expect(s).toContain(`article id "${id}"`);
    });
  });

  // ── Output contract for parseFullArticle ─────────────────────────────
  it("emits the fields in the order parseFullArticle expects", () => {
    expect(scripts.readArticle("x")).toContain(
      "{id of a, title of a, url of a, name of aFeed, url of aFeed, published date of a, read of a, starred of a, aAuthors, summary of a, html of a, contents of a}"
    );
  });
});

describe("feedUrl scoping for read and mark", () => {
  it("skips other feeds when feedUrl is given", () => {
    const guard = 'repeat with nthFeed in my feedsWithUrl(acct, {"https://e.com/\\"x\\""})';
    expect(scripts.readArticle("x", 'https://e.com/"x"')).toContain(guard);
    expect(scripts.markArticles(["x"], "read", 'https://e.com/"x"')).toContain(guard);
  });

  it("finds the feed with one Apple Event, and only then defines the handler", () => {
    for (const s of [
      scripts.getArticles({ feedUrl: "u" }),
      scripts.readArticle("x", "u"),
      scripts.markArticles(["x"], "read", "u"),
    ]) {
      expect(s).toContain("on feedsWithUrl(acct, wantedUrls)");
      expect(s).toContain("(get properties of allFeeds of acct)");
      expect(s).not.toContain("allFeeds of acct\n");
    }
  });

  it("scans every feed when it is omitted", () => {
    expect(scripts.readArticle("x")).not.toContain("feedsWithUrl");
    expect(scripts.markArticles(["x"], "read")).not.toContain("feedsWithUrl");
  });
});

describe("generated AppleScript", () => {
  it("balances every block", () => {
    // Can't compile AppleScript on Linux CI; this at least catches a lost `end`.
    const all = [
      scripts.listFeeds(),
      scripts.getArticles({}),
      scripts.getArticles({ feedUrl: "u", unreadOnly: true }),
      scripts.getArticles({ folderName: "f" }),
      scripts.getArticles({ feedUrl: "u", publishedSince: new Date() }),
      scripts.markAllRead({ feedUrl: "u", arrivedUntil: new Date() }),
      scripts.markAllRead({ folderName: "f" }),
      scripts.readArticle("x"),
      scripts.readArticle("x", "u"),
      scripts.markArticles(["x"], "read", "u"),
      scripts.searchArticles("q"),
      scripts.searchArticles("q", 5, ["u", "v"]),
      scripts.getCurrentArticle(),
      scripts.subscribe("u"),
      scripts.subscribe("u", "f"),
    ];
    for (const s of all) {
      const stack: string[] = [];
      for (const line of s.split("\n").map((l) => l.trim())) {
        const open = line.match(/^(tell|repeat|try$|with timeout|if .* then$|considering|on (?!error)\w+)/)?.[1];
        const close = line.match(/^end (tell|repeat|try|timeout|if|considering|joinRow|feedsWithUrl|dateStamp|makeDate|articleDate|secondsSince)$/)?.[1];
        if (open) stack.push(open.split(" ")[0] === "if" ? "if" : open.split(" ").pop()!);
        if (close) expect(stack.pop()).toBe(close);
      }
      expect(stack).toEqual([]);
    }
  });
});

describe("scripts.subscribe", () => {
  const url = "https://example.com/feed.xml";

  it("subscribes at the first active account when no folder is given", () => {
    const s = scripts.subscribe(url);
    expect(s).toContain("set targetAccount to first account whose active is true");
    expect(s).toContain(`(make new feed at target with properties {url:"${url}"})`);
  });

  it("subscribes inside a named folder when one is given", () => {
    const s = scripts.subscribe(url, "Tech");
    expect(s).toContain('name of (item i of flds) is "Tech"');
    expect(s).toContain("set target to item i of flds");
  });

  it("reports a missing folder", () => {
    expect(scripts.subscribe(url, "Missing")).toContain('return "ERROR:Folder not found.');
  });

  it("escapes URLs and folder names containing quotes", () => {
    const s = scripts.subscribe('https://e.com/"x"', 'Bad "Folder"');
    expect(s).toContain('name of (item i of flds) is "Bad \\"Folder\\""');
    expect(s).toContain('make new feed at target with properties {url:"https://e.com/\\"x\\""}');
  });

  it("uses the new feed, because NetNewsWire answers a failure with nothing", () => {
    const s = scripts.subscribe(url);
    expect(s).toMatch(/try\s+set newUrl to url of \(make new feed [\s\S]*return "ERROR:NetNewsWire could not subscribe/);
    expect(s.indexOf('return "OK:"')).toBeGreaterThan(s.indexOf("return \"ERROR:NetNewsWire could not"));
  });

  it("checks first whether the account already has the feed", () => {
    const s = scripts.subscribe(url, "Tech");
    expect(s.indexOf('return "EXISTS:"')).toBeGreaterThan(0);
    expect(s.indexOf('return "EXISTS:"')).toBeLessThan(s.indexOf("make new feed"));
  });
});

describe("feeds that match nothing or cannot be read", () => {
  const scoped = [
    scripts.getArticles({ feedUrl: "u" }),
    scripts.getArticles({ folderName: "f" }),
    scripts.markAllRead({ folderName: "f" }),
    scripts.readArticle("x", "u"),
    scripts.searchArticles("q", 5, ["u"]),
  ];

  it("reports a scope without feeds as an error", () => {
    for (const s of scoped) {
      expect(s).toContain('if feedCount is 0 then return "ERROR:No matching feed');
    }
    for (const s of [scripts.getArticles({}), scripts.readArticle("x"), scripts.searchArticles("q")]) {
      expect(s).not.toContain("if feedCount is 0");
    }
  });

  it("counts a feed that cannot be read", () => {
    for (const s of [
      scripts.markArticles(["x"], "read"),
      scripts.markAllRead({ feedUrl: "u" }),
      scripts.readArticle("x"),
      scripts.searchArticles("q"),
    ]) {
      expect(s).toContain("set skippedCount to skippedCount + 1");
    }
    // -1728 only means that this feed does not have the article.
    expect(scripts.readArticle("x")).toContain("if errNum is not -1728 then set skippedCount");
  });

  it("leaves out accounts that are switched off", () => {
    for (const s of [...scoped, scripts.markArticles(["x"], "read"), scripts.subscribe("u", "f")]) {
      expect(s).toContain("repeat with acct in (get every account whose active is true)");
      expect(s).not.toContain("in every account");
    }
    expect(scripts.listFeeds()).toContain("in every account");
  });
});

describe("scripts.searchArticles", () => {
  it("embeds the search query as searchTerm", () => {
    const s = scripts.searchArticles("AI agents");
    expect(s).toContain('set searchTerm to "AI agents"');
  });

  it("checks all four article body properties for the search term inside a `whose` clause", () => {
    // NetNewsWire's article class exposes four text properties that can carry
    // searchable body content. Different feed formats populate different ones:
    //
    //   - title     : always populated (RSS and Atom both have <title>)
    //   - html      : RSS feeds put body bytes here via contentHTML (mapped
    //                 from <description> or <content:encoded>); Atom feeds
    //                 may also populate this from <content type="html">
    //   - contents  : Atom feeds populate via contentText; RSS feeds always
    //                 have nil here (RSSParser hardcodes contentText: nil in
    //                 RSSItem.toParsedItem — see NetNewsWire commit
    //                 c9d54214e346fc6cfa33724fdbfea3f96ac4e8d5)
    //   - summary   : Atom feeds populate from <summary>; RSS feeds have
    //                 nil here (RSS has no <summary> element)
    //
    // The whose-clause must check ALL FOUR so neither RSS nor Atom feeds
    // silently miss matches. Pre-fix (iteration 1-3) only checked title +
    // contents, which meant RSS feeds were effectively title-only because
    // contents was always nil. Iteration 4 (driven by source-walking NNW's
    // RSSParser + SearchTable.swift + Article+Scriptability.swift, plus
    // empirical confirmation that html contains 8KB-200KB of body bytes for
    // the same feeds where contents was empty) fixes that.
    const s = scripts.searchArticles("foo");
    // Predicate must live inside a whose-clause, so that NNW filters natively
    // and only feeds with a match are read whole.
    expect(s).toMatch(/every article of nthFeed whose \(/);
    // All four properties present, order-insensitive.
    expect(s).toContain("title contains searchTerm");
    expect(s).toContain("html contains searchTerm");
    expect(s).toContain("contents contains searchTerm");
    expect(s).toContain("summary contains searchTerm");
  });

  it("checks `html contains searchTerm` to cover RSS feeds whose bodies land in contentHTML", () => {
    // Regression test pinning the specific RSS-feed fix from iteration 4.
    // RSSParser hardcodes ParsedItem(contentText: nil, ...) in
    // RSSItem.toParsedItem (NetNewsWire @ c9d54214e346fc6cfa33724fdbfea3f96ac4e8d5)
    // for every RSS-format feed, so `contents` is unconditionally empty for RSS.
    // The body bytes land in contentHTML, exposed via the `html` scripting
    // property (Mac/Scripting/Article+Scriptability.swift). Without this
    // predicate in the whose-clause, RSS feeds match by title only — which
    // was the title-primary limitation iteration 3 documented and iteration 4
    // resolves. A regression that drops `html contains` here will re-break
    // body-text search for every RSS-format feed in a NetNewsWire library.
    const s = scripts.searchArticles("foo");
    expect(s).toContain("html contains searchTerm");
  });

  it("respects an explicit limit", () => {
    const s = scripts.searchArticles("foo", 10);
    expect(s).toContain("set maxResults to 10");
  });

  it("defaults to a limit of 20 when none is given", () => {
    const s = scripts.searchArticles("foo");
    expect(s).toContain("set maxResults to 20");
  });

  it("escapes quotes in the search query", () => {
    const s = scripts.searchArticles('say "hi"');
    expect(s).toContain('set searchTerm to "say \\"hi\\""');
  });

  it("early-exits the article loop once the limit is reached", () => {
    const s = scripts.searchArticles("foo", 5);
    expect(s).toContain("if matchCount ≥ maxResults then exit repeat");
  });

  // ── Performance-critical structure (regression tests for #6) ─────────
  describe("performance structure", () => {
    it("wraps the work in `with timeout of 300 seconds`", () => {
      // Without an outer timeout the bridge's 60s subprocess cap fires before
      // osascript can return, surfacing as `Command failed: osascript -e <script>`
      // with no AppleScript error code — the exact failure mode reported in #6.
      const s = scripts.searchArticles("foo");
      expect(s).toContain("with timeout of 300 seconds");
      expect(s).toContain("end timeout");
    });

    it("uses a `whose` clause to push the substring filter into NetNewsWire", () => {
      // Without this, every article in the library is materialised across the
      // IPC boundary just to compare two strings in AppleScript. Only the
      // count is safe to use: which articles `whose` returns is not reliable.
      const s = scripts.searchArticles("foo");
      expect(s).toMatch(/if \(count of \(every article of nthFeed whose \(.*\)\)\) > 0 then/);
    });

    it("reads the articles of a feed in one Apple Event", () => {
      // The pre-fix shape asked for the contents of one article at a time.
      const s = scripts.searchArticles("foo");
      expect(s).toContain("repeat with r in (get properties of every article of nthFeed)");
      expect(s).not.toContain("repeat with a in every article");
    });

    it("attaches an `on error` handler so per-feed errors aren't blindly swallowed", () => {
      const s = scripts.searchArticles("foo");
      expect(s).toContain("on error errMsg number errNum");
    });

    it("rethrows the five systemic Apple Event error codes", () => {
      const s = scripts.searchArticles("foo");
      // Same five codes as markArticles: -128 user cancelled, -600 not running,
      // -609 connection invalid, -1712 Apple Event timeout, -1743 not authorized.
      for (const code of [-128, -600, -609, -1712, -1743]) {
        expect(s).toContain(`errNum is ${code}`);
      }
    });

    it.each([
      ["search", scripts.searchArticles("foo", 5), "matchCount ≥ maxResults"],
      ["get", scripts.getArticles({ limit: 5 }), "articleCount ≥ maxArticles"],
    ])("%s stops at the account and the feed loop once it has enough", (_name, s, done) => {
      expect(s).toContain(`(get every account whose active is true)\n      if ${done} then exit repeat`);
      expect(s).toContain(`(get allFeeds of acct)\n      if ${done} then exit repeat`);
    });

    it("stops at the folder loop as well", () => {
      const s = scripts.getArticles({ folderName: "f" });
      expect(s.match(/if articleCount ≥ maxArticles then exit repeat/g)).toHaveLength(4);
    });
  });
});

describe("scripts.searchArticles feedUrls", () => {
  it("searches only the given feeds", () => {
    const s = scripts.searchArticles("q", 5, ["https://a.example", 'https://b.example/"x"']);
    expect(s).toContain(
      'repeat with nthFeed in my feedsWithUrl(acct, {"https://a.example", "https://b.example/\\"x\\""})'
    );
    expect(s).toContain("if wantedUrls contains {url of r} then");
    expect(scripts.searchArticles("q")).toContain("repeat with nthFeed in (get allFeeds of acct)");
  });
});

describe("scripts.getCurrentArticle", () => {
  it("guards against `missing value` when no article is selected", () => {
    const s = scripts.getCurrentArticle();
    expect(s).toContain('if openArticle is missing value then return "ERROR:');
  });

  it("asks for the current article once, so that two articles cannot be mixed", () => {
    const s = scripts.getCurrentArticle();
    expect(s).toContain("set a to properties of (openArticle)");
    expect(s.match(/current article/g)).toHaveLength(1);
  });

  it("joins author names and leaves out empty ones", () => {
    expect(scripts.getCurrentArticle()).toContain('if authorName is not missing value and authorName is not "" then');
  });
});

describe("joinRow", () => {
  // Runs the handler itself; it needs osascript, but not NetNewsWire.
  it.runIf(process.platform === "darwin")("keeps separators in a value from faking a record", () => {
    const script = scripts.getCurrentArticle();
    const handlers = script.slice(script.indexOf("on joinRow"));
    const hostile = 'my joinRow({"a" & character id 30 & "ARTICLE:b" & character id 31 & "c", missing value, true, "é"})';
    const out = execFileSync("/usr/bin/osascript", ["-e", `${hostile}\n${handlers}`], { encoding: "utf8" });
    expect(out.trimEnd()).toBe("a\uFFFDARTICLE:b\uFFFDc\x1f\x1ftrue\x1fé\x1e");
  });
});
