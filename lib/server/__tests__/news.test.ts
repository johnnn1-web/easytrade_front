/** News reader: RSS / Binance parsing, headline reading, message text. Pure, no network. */
import { classify, titleSimilarity } from "../news/classify";
import { formatNews, likelyEffect, type MarketSnapshot } from "../news/format";
import { parseBinance, parseRss } from "../news/sources";

const rss = (title: string, pub = "Wed, 02 Dec 2026 10:00:00 +0000") => ({ title, summary: "", binanceCatalog: null as number | null, pub });

describe("news sources", () => {
  it("parses RSS items with CDATA, entities and tags", () => {
    const xml = `<rss><channel><title>Feed</title>
      <item><title><![CDATA[Bitcoin &amp; Ether <b>rally</b>]]></title><link>https://x.com/a?utm=1</link>
      <pubDate>Wed, 02 Dec 2026 10:00:00 +0000</pubDate><description>&lt;p&gt;Body&lt;/p&gt;</description></item>
      <item><title>No date</title><link>https://x.com/b</link></item>
    </channel></rss>`;
    const items = parseRss(xml, "Feed");
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe("Bitcoin & Ether rally");
    expect(items[0]!.key).toBe("https://x.com/a");
    expect(items[0]!.publishedAt).toBe(Date.parse("2026-12-02T10:00:00Z"));
  });

  it("keeps only the chosen Binance catalogs", () => {
    const raw = {
      data: {
        catalogs: [
          { catalogId: 48, articles: [{ code: "c1", title: "Binance Will List Monad (MON)", releaseDate: 1 }] },
          { catalogId: 93, articles: [{ code: "c2", title: "Trading competition", releaseDate: 2 }] },
        ],
      },
    };
    const items = parseBinance(raw, [48, 161]);
    expect(items.map((i) => i.key)).toEqual(["binance:c1"]);
    expect(items[0]!.binanceCatalog).toBe(48);
  });
});

describe("headline reading", () => {
  it("hacks are high and bearish", () => {
    const r = classify(rss("Exchange drained of $40M in ETH hack"));
    expect([r.impact, r.bias, r.coins]).toEqual(["high", "bearish", ["ETH"]]);
  });

  it("Fed: the tilt word decides the direction", () => {
    expect(classify(rss("Fed signals rate cut in March, bitcoin jumps")).bias).toBe("bullish");
    expect(classify(rss("Bitcoin slips as Fed rate hike looms")).bias).toBe("bearish");
    expect(classify(rss("FOMC meeting this week")).impact).toBe("high");
  });

  it("Binance listing / delisting read the ticker from the title", () => {
    const list = classify({ title: "Binance Will List Monad (MON) with Seed Tag Applied", summary: "", binanceCatalog: 48 });
    expect([list.topic, list.bias, list.coins]).toEqual(["Binance listing", "bullish", ["MON"]]);
    const del = classify({ title: "Binance Will Delist EPIC, QUICK on 2026-10-28", summary: "", binanceCatalog: 161 });
    expect([del.impact, del.bias]).toEqual(["high", "bearish"]);
    expect(classify({ title: "Binance Alpha Will Remove PTB, AA", summary: "", binanceCatalog: 161 }).impact).toBe("medium");
  });

  it("commentary and stories unrelated to crypto are low", () => {
    expect(classify(rss("Bitcoin price prediction: here's what analysts say")).impact).toBe("low");
    expect(classify(rss("Nvidia CEO testifies before Congress")).impact).toBe("low");
    expect(classify(rss("Senator demands ban on superintelligence")).impact).toBe("low");
  });

  it("same story from two outlets is similar, different stories are not", () => {
    expect(titleSimilarity("Trump-backed World Liberty faces OCC review over USD1 depeg", "OCC to look into World Liberty's USD1 depeg")).toBeGreaterThanOrEqual(0.3);
    expect(titleSimilarity("Bitcoin ETF outflows hit 10 days", "Solana mainnet upgrade ships")).toBeLessThan(0.1);
  });
});

describe("message", () => {
  const m: MarketSnapshot = { btcPrice: 59_800, btc24hPct: -2.1, btcUp: false, altUp: false, domUp: true, coins: [] };

  it("likely effect follows the news direction against the 4H trend", () => {
    const bull = classify(rss("Spot bitcoin ETF inflows surge to record"));
    expect(likelyEffect(bull, m)).toContain("qisqa sakrash");
    const bear = classify(rss("Exchange hacked, $100M in bitcoin stolen"));
    expect(likelyEffect(bear, m)).toContain("bosim kuchayishi");
  });

  it("text carries the headline, market line, effect and the not-a-signal note", () => {
    const n = { key: "k", source: "CoinDesk", title: "Fed signals <rate cut>", summary: "", url: "https://x.com/a", publishedAt: Date.parse("2026-12-02T10:00:00Z"), binanceCatalog: null };
    const text = formatNews(n, classify(n), m, Date.parse("2026-12-02T10:12:00Z"));
    expect(text).toContain("Fed signals &lt;rate cut&gt;");
    expect(text).toContain("12 daqiqa oldin");
    expect(text).toContain("BTC $59,800 (24s −2.1%)");
    expect(text).toContain("4H: BTC ▼ · TOTAL3 ▼ · BTC.D ▲");
    expect(text).toContain("signal emas");
  });
});
