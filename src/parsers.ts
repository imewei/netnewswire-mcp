/**
 * Parsers for AppleScript output from NetNewsWire.
 * Output is records ending in RECORD_END with fields split by FIELD_SEP
 * (see JOIN_ROW in applescript/scripts.ts).
 */

const FIELD_SEP = "\x1f";
const RECORD_END = "\x1e";

export interface FeedInfo {
  name: string;
  url: string;
  homePageUrl: string;
}

export interface FolderInfo {
  name: string;
  feeds: FeedInfo[];
}

export interface AccountInfo {
  name: string;
  active: boolean;
  feeds: FeedInfo[];
  folders: FolderInfo[];
}

export function parseListFeeds(raw: string): AccountInfo[] {
  const accounts: AccountInfo[] = [];
  let currentAccount: AccountInfo | null = null;
  let currentFolder: FolderInfo | null = null;

  for (const line of raw.split(RECORD_END)) {
    if (line.startsWith("ACCOUNT:")) {
      const parts = line.substring(8).split(FIELD_SEP);
      currentAccount = {
        name: parts[0] ?? "",
        active: parts[1] === "true",
        feeds: [],
        folders: [],
      };
      currentFolder = null;
      accounts.push(currentAccount);
    } else if (line.startsWith("FOLDER:") && currentAccount) {
      currentFolder = { name: line.substring(7), feeds: [] };
      currentAccount.folders.push(currentFolder);
    } else if (line.startsWith("FEED:") && currentAccount) {
      const parts = line.substring(5).split(FIELD_SEP);
      const feed: FeedInfo = {
        name: parts[0] ?? "",
        url: parts[1] ?? "",
        homePageUrl: parts[2] ?? "",
      };
      if (currentFolder) {
        currentFolder.feeds.push(feed);
      } else {
        currentAccount.feeds.push(feed);
      }
    }
  }
  return accounts;
}

export interface ArticleSummary {
  id: string;
  title: string;
  url: string;
  read: boolean;
  starred: boolean;
  datePublished: string;
  feed: string;
  feedUrl: string;
  /** ISO 8601 */
  dateArrived: string;
  summary?: string;
}

/** `newestFirst` sorts by the date NetNewsWire sorts by (articleDate in scripts.ts). */
export function parseArticles(raw: string, newestFirst = false): ArticleSummary[] {
  const rows: { time: number; article: ArticleSummary }[] = [];
  for (const line of raw.split(RECORD_END)) {
    if (!line.startsWith("ARTICLE:")) continue;
    const parts = line.substring(8).split(FIELD_SEP);
    rows.push({
      time: parseDateStamp(parts[8])?.getTime() ?? 0,
      article: {
        id: parts[0] ?? "",
        title: parts[1] ?? "",
        url: parts[2] ?? "",
        read: parts[3] === "true",
        starred: parts[4] === "true",
        datePublished: parts[5] ?? "",
        feed: parts[6] ?? "",
        feedUrl: parts[7] ?? "",
        dateArrived: parseDateStamp(parts[9])?.toISOString() ?? "",
        summary: parts[10] || undefined,
      },
    });
  }
  if (newestFirst) rows.sort((a, b) => b.time - a.time);
  return rows.map((row) => row.article);
}

/** Parse "year-month-day-secondsSinceMidnight" in local time. */
function parseDateStamp(stamp?: string): Date | undefined {
  if (!stamp) return undefined;
  const [year, month, day, seconds] = stamp.split("-").map(Number);
  return new Date(year!, month! - 1, day!, 0, 0, seconds!);
}

export interface FullArticle {
  id: string;
  title: string;
  url: string;
  feed: string;
  feedUrl: string;
  datePublished: string;
  read: boolean;
  starred: boolean;
  authors: string;
  summary: string;
  html: string;
  text: string;
}

/** Parses fullArticle() in applescript/scripts.ts. */
export function parseFullArticle(raw: string): FullArticle {
  // The prefix tells an article whose ID starts with "ERROR:" from an error.
  const parts = raw.split(RECORD_END)[0]!.substring("ARTICLE:".length).split(FIELD_SEP);
  return {
    id: parts[0] ?? "",
    title: parts[1] ?? "",
    url: parts[2] ?? "",
    feed: parts[3] ?? "",
    feedUrl: parts[4] ?? "",
    datePublished: parts[5] ?? "",
    read: parts[6] === "true",
    starred: parts[7] === "true",
    authors: parts[8] ?? "",
    summary: parts[9] ?? "",
    html: parts[10] ?? "",
    text: parts[11] ?? "",
  };
}
