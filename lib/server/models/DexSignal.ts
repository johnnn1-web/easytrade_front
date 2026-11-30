import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/** DEX scanner (Solana) — one paper trade per signal. Lifecycle fills the result columns. */
const historySchema = new Schema(
  {
    status: { type: String, required: true },
    at: { type: Date, required: true },
    price: { type: Number, default: null },
    note: { type: String, default: null },
  },
  { _id: false },
);

const dexSignalSchema = new Schema(
  {
    mint: { type: String, required: true, index: true },
    symbol: { type: String, required: true },
    name: { type: String, default: "" },
    pairAddress: { type: String, required: true },
    dexId: { type: String, default: "" },
    url: { type: String, required: true },
    strategy: { type: String, enum: ["new_launch", "trend_momentum"], required: true, index: true },
    status: { type: String, enum: ["open", "tp1", "tp2", "sl", "be", "timeout", "rug"], default: "open", index: true },

    entry: { type: Number, required: true },
    stopLoss: { type: Number, required: true },
    tp1: { type: Number, required: true },
    tp2: { type: Number, required: true },
    riskPct: { type: Number, required: true },
    timeStopAt: { type: Date, required: true },
    entryLiquidityUsd: { type: Number, required: true },
    entryFdv: { type: Number, default: 0 },
    pairCreatedAt: { type: Date, default: null },

    realizedPct: { type: Number, default: 0 },
    resultPct: { type: Number, default: null },
    resultR: { type: Number, default: null },
    exitPrice: { type: Number, default: null },
    maxUpPct: { type: Number, default: 0 },
    maxDownPct: { type: Number, default: 0 },
    lastPrice: { type: Number, default: null },
    lastLiquidityUsd: { type: Number, default: null },
    lastCheckedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },

    reasons: { type: [String], default: [] },
    /** DexSafety snapshot at entry. */
    safety: { type: Schema.Types.Mixed, default: null },
    /** Pair snapshot at entry (volume, txns, priceChange …) for later analysis. */
    features: { type: Schema.Types.Mixed, default: null },
    telegramMessageId: { type: Number, default: null },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true },
);

dexSignalSchema.index({ createdAt: -1 });
dexSignalSchema.index({ mint: 1, createdAt: -1 });

export type DexSignalDoc = InferSchemaType<typeof dexSignalSchema> & { _id: mongoose.Types.ObjectId; createdAt: Date; updatedAt: Date };

export const DexSignal =
  (mongoose.models.DexSignal as mongoose.Model<DexSignalDoc> | undefined) ?? model<DexSignalDoc>("DexSignal", dexSignalSchema);
