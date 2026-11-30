import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/**
 * Our own USDT dominance history (% of total crypto market cap), one point per time.
 *   src "approx" — backfilled: USDT market cap ÷ Σ top-coin market caps (free CoinGecko), calibrated to the real value
 *   src "live"   — real CoinGecko /global value written by the engine every few minutes
 * Served by GET /api/market/usdtd. Used by the engine for the 1h / 4h change and by the backtest.
 */
const usdtdPointSchema = new Schema(
  {
    t: { type: Date, required: true, unique: true },
    v: { type: Number, required: true },
    src: { type: String, enum: ["approx", "live"], required: true },
  },
  { timestamps: false, versionKey: false },
);

export type UsdtdPointDoc = InferSchemaType<typeof usdtdPointSchema> & { _id: mongoose.Types.ObjectId };

export const UsdtdPointModel =
  (mongoose.models.UsdtdPoint as mongoose.Model<UsdtdPointDoc> | undefined) ?? model<UsdtdPointDoc>("UsdtdPoint", usdtdPointSchema);
