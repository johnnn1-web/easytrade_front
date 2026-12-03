/** News sources: RSS feeds and Binance announcements. Parsers are pure; fetchers never throw (errors are returned). */
import { NEWS_CONFIG } from "./config";

export interface RawNews {
  /** Stable id: link (RSS) or article code (Binance). */
  key: string;
  source: string;
  title: string;
  summary: string;
  url: string;
  publishedAt: number;
  /** Binance catalog (48 listing, 161 delisting, 49 news); null for RSS. */
  binanceCatalog: number | null;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeText(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

function tag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1]! : "";
}

/** RSS 2.0 items → news. */
export function parseRss(xml: string, source: string): RawNews[] {
  const out: RawNews[] = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const block = m[0];
    const title = decodeText(tag(block, "title"));
    const url = decodeText(tag(block, "link")) || decodeText(tag(block, "guid"));
    const publishedAt = Date.parse(decodeText(tag(block, "pubDate")));
    if (!title || !url || !Number.isFinite(publishedAt)) continue;
    out.push({ key: url.split("?")[0]!, source, title, summary: decodeText(tag(block, "description")).slice(0, 400), url, publishedAt, binanceCatalog: null });
  }
  return out;
}

interface BinanceList {
  data?: { catalogs?: { catalogId: number; articles?: { code: string; title: string; releaseDate: number }[] }[] };
}

export function parseBinance(raw: BinanceList, catalogs: readonly number[]): RawNews[] {
  const out: RawNews[] = [];
  for (const c of raw.data?.catalogs ?? []) {
    if (!catalogs.includes(c.catalogId)) continue;
    for (const a of c.articles ?? []) {
      if (!a.code || !a.title || !Number.isFinite(a.releaseDate)) continue;
      out.push({
        key: `binance:${a.code}`,
        source: "Binance",
        title: a.title,
        summary: "",
        url: `https://www.binance.com/en/support/announcement/detail/${a.code}`,
        publishedAt: a.releaseDate,
        binanceCatalog: c.catalogId,
      });
    }
  }
  return out;
}

async function getText(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Mozilla/5.0 (news-reader)", Accept: "*/*" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export async function fetchAllNews(): Promise<{ items: RawNews[]; errors: string[] }> {
  const errors: string[] = [];
  const jobs: Promise<RawNews[]>[] = NEWS_CONFIG.rss.map((f) =>
    getText(f.url)
      .then((xml) => parseRss(xml, f.name))
      .catch((e: unknown) => {
        errors.push(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
        return [];
      }),
  );
  jobs.push(
    getText(NEWS_CONFIG.binance.url)
      .then((t) => parseBinance(JSON.parse(t) as BinanceList, NEWS_CONFIG.binance.catalogs))
      .catch((e: unknown) => {
        errors.push(`Binance: ${e instanceof Error ? e.message : String(e)}`);
        return [];
      }),
  );
  return { items: (await Promise.all(jobs)).flat(), errors };
}
