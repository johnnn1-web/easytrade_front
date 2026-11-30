/**
 * Data provider catalogue — what each source is, what it costs, where its key lives and whether
 * history exists for the backtest. Shown on the website (provider health panel).
 */
export type ProviderId = "orderflow" | "orderbook" | "positioning" | "spotflow" | "usdtd";

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  cost: "free" | "paid";
  /** Environment variable holding the API key (paid providers). Never logged or returned. */
  envKey: string | null;
  /** What the backtest can use. */
  backtest: string;
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  orderflow: {
    id: "orderflow",
    label: "Order flow (CVD / absorption)",
    cost: "free",
    envKey: null,
    backtest: "yes — kline taker volume (5m/15m)",
  },
  orderbook: {
    id: "orderbook",
    label: "Order book (imbalance / walls)",
    cost: "free",
    envKey: null,
    backtest: "no — walls are recorded from now on (Binance archive has ±1% depth only)",
  },
  positioning: {
    id: "positioning",
    label: "Positioning (long/short, taker ratio)",
    cost: "free",
    envKey: null,
    backtest: "yes — data.binance.vision metrics archive (5m)",
  },
  spotflow: {
    id: "spotflow",
    label: "Spot vs futures volume",
    cost: "free",
    envKey: null,
    backtest: "yes — spot klines history",
  },
  usdtd: {
    id: "usdtd",
    label: "USDT dominance (CoinGecko)",
    cost: "free",
    envKey: null,
    backtest: "no — live only; the market-breadth proxy is what the backtest uses",
  },
};

/** true when the provider needs no key or its key is set (value itself never leaves the server). */
export function keyPresent(info: ProviderInfo): boolean {
  return info.envKey === null || Boolean(process.env[info.envKey]);
}
