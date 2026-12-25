/**
 * Parsers for AppleScript output from NetNewsWire.
 * List output is records ending in RECORD_END with fields split by FIELD_SEP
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

/** `newestFirst` sorts by published date, or arrival date if there is none. */
export function parseArticles(raw: string, newestFirst = false): ArticleSummary[] {
  const rows: { time: number; article: ArticleSummary }[] = [];
  for (const line of raw.split(RECORD_END)) {
    if (!line.startsWith("ARTICLE:")) continue;
    const parts = line.substring(8).split(FIELD_SEP);
    const arrived = parseDateStamp(parts[9]);
    rows.push({
      time: (parseDateStamp(parts[8]) ?? arrived)?.getTime() ?? 0,
      article: {
        id: parts[0] ?? "",
        title: parts[1] ?? "",
        url: parts[2] ?? "",
        read: parts[3] === "true",
        starred: parts[4] === "true",
        datePublished: parts[5] ?? "",
        feed: parts[6] ?? "",
        feedUrl: parts[7] ?? "",
        dateArrived: arrived?.toISOString() ?? "",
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
  title: string;
  url: string;
  feed: string;
  datePublished: string;
  read: boolean;
  starred: boolean;
  authors: string;
  summary: string;
  html: string;
  text: string;
}

export function parseFullArticle(raw: string): FullArticle {
  const fields: Record<string, string> = {};
  let currentKey = "";
  let currentValue = "";

  for (const line of raw.split("\n")) {
    const match = line.match(/^(TITLE|URL|FEED|DATE|READ|STARRED|AUTHORS|SUMMARY|HTML|TEXT):(.*)/);
    if (match) {
      if (currentKey) {
        fields[currentKey] = currentValue;
      }
      currentKey = match[1]!;
      currentValue = match[2]!;
    } else if (currentKey) {
      currentValue += "\n" + line;
    }
  }
  if (currentKey) {
    fields[currentKey] = currentValue;
  }

  return {
    title: fields["TITLE"] ?? "",
    url: fields["URL"] ?? "",
    feed: fields["FEED"] ?? "",
    datePublished: fields["DATE"] ?? "",
    read: fields["READ"] === "true",
    starred: fields["STARRED"] === "true",
    authors: fields["AUTHORS"] ?? "",
    summary: fields["SUMMARY"] ?? "",
    html: fields["HTML"] ?? "",
    text: fields["TEXT"] ?? "",
  };
}
