/**
 * Rule-based news reading (pure, no AI): topic, impact, likely direction and coins mentioned.
 * It reads headlines the way a trader skims them — keywords, not meaning — so the direction is a hint.
 */
import type { RawNews } from "./sources";

export type Impact = "high" | "medium" | "low";
export type Bias = "bullish" | "bearish" | "neutral";

export interface NewsRead {
  impact: Impact;
  bias: Bias;
  /** Topic label (Uzbek). */
  topic: string;
  coins: string[];
}

interface Rule {
  topic: string;
  impact: Impact;
  bias: Bias;
  re: RegExp;
}

/** First match wins, so the order is the priority. Bias "neutral" here can still be tilted by `TILT`. */
const RULES: Rule[] = [
  { topic: "Xakerlik / o'g'irlik", impact: "high", bias: "bearish", re: /\b(hack(ed|er|ers)?|exploit(ed)?|drain(ed)?|stolen|heist|breach)\b/i },
  { topic: "Bankrotlik / likvidlik inqirozi", impact: "high", bias: "bearish", re: /\b(bankrupt(cy)?|insolven(t|cy)|halts? withdrawals|depeg(ged|s)?)\b/i },
  { topic: "ETF", impact: "high", bias: "bullish", re: /\betf\b.*\b(approv(e|ed|al|es)|launch(es|ed)?|green.?light)|\b(approv(e|ed|al|es)|launch(es|ed)?)\b.*\betf\b/i },
  { topic: "ETF oqimlari", impact: "medium", bias: "neutral", re: /\betf\b.*\b(inflows?|outflows?)\b|\b(inflows?|outflows?)\b.*\betf\b/i },
  { topic: "FED / foiz stavkasi", impact: "high", bias: "neutral", re: /\b(fomc|powell|rate (cut|hike)s?|interest rates?|\d+ ?bps)\b|\b(fed|federal reserve)\b.{0,40}\b(hikes?|cuts?|rates?|decision|meeting|minutes)\b/i },
  { topic: "Makro (CPI / ish o'rinlari)", impact: "high", bias: "neutral", re: /\b(cpi|pce|jobs report|nonfarm|payrolls|unemployment rate|gdp)\b/i },
  { topic: "Tariflar / geosiyosat", impact: "medium", bias: "neutral", re: /\b(tariffs?|trade war|sanctions on)\b/i },
  { topic: "SEC / sud / regulyatsiya", impact: "high", bias: "bearish", re: /\b(sec (sues|charges)|lawsuit|sued|charged|indicted|arrest(ed)?|crackdown|ban(s|ned)?)\b/i },
  { topic: "Strategik zaxira / institutsional xarid", impact: "high", bias: "bullish", re: /\b(strategic (bitcoin |crypto )?reserve|buys? (more )?(bitcoin|btc|ether|eth)|adds? .{0,20}(bitcoin|btc) to (its )?(balance sheet|treasury)|acquir(es|ed) .{0,20}(btc|bitcoin))\b/i },
  { topic: "Regulyatsiya", impact: "medium", bias: "neutral", re: /\b(sec|cftc|regulat(ion|or|ory)|stablecoin bill|clarity act|mica|legislation|senate|congress)\b/i },
  { topic: "Likvidatsiyalar", impact: "medium", bias: "neutral", re: /\bliquidat(ed|ions?)\b/i },
  { topic: "Token unlock", impact: "medium", bias: "bearish", re: /\b(token )?unlocks?\b/i },
  { topic: "Kit harakatlari", impact: "medium", bias: "neutral", re: /\b(whales?|dormant|moves? \$?[\d.,]+ ?(m|b|million|billion))\b/i },
  { topic: "Rekord / keskin harakat", impact: "medium", bias: "neutral", re: /\b(all.time high|record high|ath|surges?|soars?|rall(y|ies)|plunges?|crash(es|ed)?|tumbles?|sell.?off|slumps?)\b/i },
];

/** Macro moves every market; any other story must be about crypto to matter here. */
const MACRO_TOPICS = /FED|Makro|Tarif/;
const CRYPTO = /\b(crypto\w*|bitcoin|btc|ether|ethereum|blockchain|stablecoins?|tokens?|defi|exchanges?|binance|coinbase|bybit|okx|kraken|tether|circle|etfs?|altcoins?|memecoins?|web3|nfts?|solana|xrp|wallets?|miners?|mining|usd1|usdt|usdc)\b/i;

/** Words that tilt a neutral topic. */
const BULL = /\b(cut(s)?|dovish|inflows?|approv\w*|surges?|soars?|rall(y|ies)|record high|all.time high|cools?|eases?|lower than expected|beats?)\b/i;
const BEAR = /\b(hike(s)?|hawkish|outflows?|rejects?|plunges?|crash\w*|tumbles?|sell.?off|slumps?|hotter|higher than expected|misses|fears?)\b/i;

/** Headlines that are commentary, not news. */
const NOISE = /\b(live updates|could trade|may stay|price prediction|price analysis|here'?s (what|why|how)|what happened in crypto|podcast|newsletter|opinion|explained|how to|guide|quiz|sponsored|weekly recap|daily recap)\b/i;

const COINS: [string, RegExp][] = [
  ["BTC", /\b(btc|bitcoin)\b/i],
  ["ETH", /\b(eth|ether|ethereum)\b/i],
  ["SOL", /\b(sol|solana)\b/i],
  ["XRP", /\b(xrp|ripple)\b/i],
  ["BNB", /\b(bnb)\b/i],
  ["DOGE", /\b(doge|dogecoin)\b/i],
  ["ADA", /\b(ada|cardano)\b/i],
  ["TRX", /\b(trx|tron)\b/i],
  ["TON", /\b(toncoin|ton)\b/],
  ["LINK", /\b(chainlink)\b/i],
  ["AVAX", /\b(avax|avalanche)\b/i],
  ["SUI", /\bsui\b/i],
  ["HYPE", /\b(hyperliquid|hype)\b/i],
  ["USDT", /\b(usdt|tether)\b/i],
  ["USDC", /\b(usdc|circle)\b/i],
];

/** Tickers in Binance titles: "Binance Will List Monad (MON)". */
function binanceTickers(title: string): string[] {
  return [...title.matchAll(/\(([A-Z0-9]{2,10})\)/g)].map((m) => m[1]!).filter((t) => !/^\d+$/.test(t));
}

export function classify(n: Pick<RawNews, "title" | "summary" | "binanceCatalog">): NewsRead {
  const title = n.title;
  const text = `${n.title} ${n.summary}`;
  const coins = new Set<string>();
  for (const [sym, re] of COINS) if (re.test(title)) coins.add(sym);

  if (n.binanceCatalog !== null) {
    for (const t of binanceTickers(title)) coins.add(t);
    const list = [...coins];
    if (n.binanceCatalog === 161 || /\b(delist|removal of|will remove|cease)\b/i.test(title)) {
      // Binance Alpha removals are small caps outside the main exchange.
      return { impact: /\balpha\b/i.test(title) ? "medium" : "high", bias: "bearish", topic: "Binance delisting", coins: list };
    }
    if (/\bwill list\b|\bnew listing\b|\blaunchpool\b|\bhodler airdrops?\b/i.test(title)) {
      return { impact: "high", bias: "bullish", topic: "Binance listing", coins: list };
    }
    if (/\bfutures will launch\b|\bperpetual contract/i.test(title) && list.length) {
      return { impact: "medium", bias: "neutral", topic: "Binance Futures yangi kontrakt", coins: list };
    }
    return { impact: "low", bias: "neutral", topic: "Binance", coins: list };
  }

  if (NOISE.test(title)) return { impact: "low", bias: "neutral", topic: "Sharh", coins: [...coins] };
  const rule = RULES.find((r) => r.re.test(title)) ?? RULES.find((r) => r.impact === "high" && r.re.test(text));
  if (!rule) return { impact: "low", bias: "neutral", topic: "Boshqa", coins: [...coins] };
  if (!MACRO_TOPICS.test(rule.topic) && !coins.size && !CRYPTO.test(title)) return { impact: "low", bias: "neutral", topic: "Kriptoga aloqasiz", coins: [] };

  let bias = rule.bias;
  if (bias === "neutral") {
    const bull = BULL.test(title);
    const bear = BEAR.test(title);
    bias = bull && !bear ? "bullish" : bear && !bull ? "bearish" : "neutral";
  }
  // A story about one small coin is not market-moving; majors / macro keep the rule's impact.
  const impact: Impact = rule.impact === "high" && coins.size === 0 && !/FED|Makro|ETF|SEC|Bankrot|zaxira/.test(rule.topic) ? "medium" : rule.impact;
  return { impact, bias, topic: rule.topic, coins: [...coins] };
}

/** Word-set similarity of two headlines (0–1), for "same story, other outlet". */
export function titleSimilarity(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9$ ]/g, " ").split(/\s+/).filter((w) => w.length > 2));
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}
