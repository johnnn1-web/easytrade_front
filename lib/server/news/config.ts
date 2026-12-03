/**
 * Market news → Telegram "📰 Yangiliklar" topic. Information only, never a trade signal.
 * Sources are free and keyless: crypto RSS feeds + Binance announcements (listings / delistings),
 * plus reminders for high-impact US macro events already tracked by the risk layer (MacroEvent).
 */
export const NEWS_CONFIG = {
  rss: [
    { name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
    { name: "Cointelegraph", url: "https://cointelegraph.com/rss" },
    { name: "The Block", url: "https://www.theblock.co/rss.xml" },
    { name: "Decrypt", url: "https://decrypt.co/feed" },
  ],
  binance: {
    url: "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=10",
    /** 48 = new listings, 161 = delistings, 49 = Binance news (futures launches etc.). */
    catalogs: [48, 161, 49],
  },
  /** The engine cron runs every minute; news is checked on minutes divisible by this. */
  everyMin: 5,
  /** Items older than this are stored but never sent (no flood after downtime or on the first run). */
  maxAgeMin: 120,
  /** Only these impacts are sent. */
  sendImpacts: ["high", "medium"] as ("high" | "medium" | "low")[],
  maxPerCycle: 3,
  maxPerDay: 30,
  /** Same story from another outlet: word overlap (Jaccard) with a story sent in the last `dupWindowH`. */
  dupSimilarity: 0.5,
  dupWindowH: 8,
  /** Macro reminder this many minutes before a high-impact event. */
  macroLeadMin: 30,
} as const;
