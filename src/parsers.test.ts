import { describe, it, expect } from "vitest";
import { parseListFeeds, parseArticles, parseFullArticle } from "./parsers.js";

/** Write fixtures with "|" for readability; the wire format uses US/RS. */
const record = (line: string) => line.replaceAll("|", "\x1f") + "\x1e";

describe("parseListFeeds", () => {
  it("parses accounts with top-level feeds", () => {
    const raw = [
      "ACCOUNT:iCloud|true",
      "FEED:My Blog|https://example.com/feed.xml|https://example.com",
      "FEED:Other Feed|https://other.com/rss|",
    ].map(record).join("");

    const result = parseListFeeds(raw);
    expect(result).toEqual([
      {
        name: "iCloud",
        active: true,
        feeds: [
          { name: "My Blog", url: "https://example.com/feed.xml", homePageUrl: "https://example.com" },
          { name: "Other Feed", url: "https://other.com/rss", homePageUrl: "" },
        ],
        folders: [],
      },
    ]);
  });

  it("parses folders with nested feeds", () => {
    const raw = [
      "ACCOUNT:On My Mac|true",
      "FOLDER:Tech",
      "FEED:Hacker News|https://hn.com/rss|https://hn.com",
      "FOLDER:News",
      "FEED:BBC|https://bbc.com/rss|https://bbc.com",
    ].map(record).join("");

    const result = parseListFeeds(raw);
    expect(result[0]!.feeds).toEqual([]);
    expect(result[0]!.folders).toHaveLength(2);
    expect(result[0]!.folders[0]!.name).toBe("Tech");
    expect(result[0]!.folders[0]!.feeds).toHaveLength(1);
    expect(result[0]!.folders[1]!.name).toBe("News");
    expect(result[0]!.folders[1]!.feeds[0]!.name).toBe("BBC");
  });

  it("parses multiple accounts", () => {
    const raw = [
      "ACCOUNT:iCloud|true",
      "FEED:Feed A|https://a.com/rss|",
      "ACCOUNT:Feedbin|false",
      "FEED:Feed B|https://b.com/rss|",
    ].map(record).join("");

    const result = parseListFeeds(raw);
    expect(result).toHaveLength(2);
    expect(result[0]!.name).toBe("iCloud");
    expect(result[0]!.active).toBe(true);
    expect(result[1]!.name).toBe("Feedbin");
    expect(result[1]!.active).toBe(false);
  });

  it("handles empty input", () => {
    expect(parseListFeeds("")).toEqual([]);
  });
});

describe("parseArticles", () => {
  it("parses article list", () => {
    const raw = [
      "ARTICLE:id-1|My Article|https://example.com/post|false|true|March 1, 2026|My Blog|https://example.com/feed.xml|2026-3-1-0|2026-3-2-3661|A summary",
      "ARTICLE:id-2|Another|https://example.com/other|true|false|March 2, 2026|Other Feed|https://other.com/rss|||",
    ].map(record).join("");

    const result = parseArticles(raw);
    expect(result).toEqual([
      {
        id: "id-1",
        title: "My Article",
        url: "https://example.com/post",
        read: false,
        starred: true,
        datePublished: "March 1, 2026",
        feed: "My Blog",
        feedUrl: "https://example.com/feed.xml",
        dateArrived: new Date(2026, 2, 2, 1, 1, 1).toISOString(),
        summary: "A summary",
      },
      {
        id: "id-2",
        title: "Another",
        url: "https://example.com/other",
        read: true,
        starred: false,
        datePublished: "March 2, 2026",
        feed: "Other Feed",
        feedUrl: "https://other.com/rss",
        dateArrived: "",
        summary: undefined,
      },
    ]);
  });

  it("sorts newest first across feeds by the sort date, not the arrival date", () => {
    const row = (id: string, published: string, arrived: string) =>
      record(`ARTICLE:${id}|t|u|false|false|d|f|fu|${published}|${arrived}|`);
    const raw =
      row("old", "2026-9-30-0", "2026-12-25-0") +
      row("undated", "2026-12-2-0", "2026-12-2-0") +
      row("late", "2026-12-10-7200", "2026-12-25-0") +
      row("early", "2026-12-10-900", "2026-12-25-0");
    const ids = (newestFirst: boolean) => parseArticles(raw, newestFirst).map((a) => a.id);
    expect(ids(true)).toEqual(["late", "early", "undated", "old"]);
    expect(ids(false)).toEqual(["old", "undated", "late", "early"]);
  });

  it("skips non-article lines", () => {
    const raw = record("some junk") + record("ARTICLE:id|title|url|false|false|date|feed|feedUrl|") + "\n";
    const result = parseArticles(raw);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("id");
  });

  it("keeps pipes and newlines inside fields", () => {
    const fields = ["id", "A | B", "url", "false", "true", "date", "Feed | X", "feedUrl", "", "", "one\ntwo"];
    const [article] = parseArticles("ARTICLE:" + fields.join("\x1f") + "\x1e");
    expect(article).toMatchObject({
      title: "A | B",
      starred: true,
      feed: "Feed | X",
      feedUrl: "feedUrl",
      summary: "one\ntwo",
    });
  });

  it("handles empty input", () => {
    expect(parseArticles("")).toEqual([]);
  });
});

describe("parseFullArticle", () => {
  it("parses full article with all fields", () => {
    const raw = [
      "TITLE:My Article",
      "URL:https://example.com/post",
      "FEED:My Blog",
      "DATE:March 1, 2026",
      "READ:false",
      "STARRED:true",
      "AUTHORS:John, Jane, ",
      "SUMMARY:A brief summary",
      "HTML:<p>Hello world</p>",
      "TEXT:Hello world",
    ].join("\n");

    const result = parseFullArticle(raw);
    expect(result).toEqual({
      title: "My Article",
      url: "https://example.com/post",
      feed: "My Blog",
      datePublished: "March 1, 2026",
      read: false,
      starred: true,
      authors: "John, Jane, ",
      summary: "A brief summary",
      html: "<p>Hello world</p>",
      text: "Hello world",
    });
  });

  it("handles multiline HTML content", () => {
    const raw = [
      "TITLE:Post",
      "URL:https://example.com",
      "FEED:Blog",
      "DATE:",
      "READ:true",
      "STARRED:false",
      "AUTHORS:",
      "SUMMARY:",
      "HTML:<div>",
      "  <p>Line 1</p>",
      "  <p>Line 2</p>",
      "</div>",
      "TEXT:Line 1 Line 2",
    ].join("\n");

    const result = parseFullArticle(raw);
    expect(result.html).toBe("<div>\n  <p>Line 1</p>\n  <p>Line 2</p>\n</div>");
    expect(result.text).toBe("Line 1 Line 2");
  });

  it("handles missing fields gracefully", () => {
    const result = parseFullArticle("");
    expect(result.title).toBe("");
    expect(result.read).toBe(false);
    expect(result.starred).toBe(false);
  });
});
