import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/**
 * Singleton (key "engine"): latest cross-symbol market view saved by each live run, for the website.
 *   rsWatchlist — Relative Strength watchlist (strategy 7)
 *   btcTrigger  — BTC 15m stabilisation state
 * Later strategies add their own fields (sector heatmap, liquidation monitor).
 */
const engineMarketStateSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    rsWatchlist: { type: Schema.Types.Mixed, default: [] },
    btcTrigger: { type: Schema.Types.Mixed, default: null },
    /** Data provider health (providers/runtime.ts ProviderStatus[]). */
    providers: { type: Schema.Types.Mixed, default: [] },
    /** A5 positioning of the watch set (latest run). */
    positioning: { type: Schema.Types.Mixed, default: [] },
    /** A4 spot vs futures volume of the watch set (latest run). */
    spotflow: { type: Schema.Types.Mixed, default: [] },
    /** Market breadth across the universe (breadth.ts) — USDT.D proxy. */
    breadth: { type: Schema.Types.Mixed, default: null },
    /** Real USDT dominance (CoinGecko) + 1h/4h change, and its samples (one per ~5 min, 48h). */
    usdtd: { type: Schema.Types.Mixed, default: null },
    usdtdHistory: { type: Schema.Types.Mixed, default: [] },
    updatedAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false, minimize: false },
);

export type EngineMarketStateDoc = InferSchemaType<typeof engineMarketStateSchema> & { _id: mongoose.Types.ObjectId };

export const EngineMarketStateModel =
  (mongoose.models.EngineMarketState as mongoose.Model<EngineMarketStateDoc> | undefined) ??
  model<EngineMarketStateDoc>("EngineMarketState", engineMarketStateSchema);
