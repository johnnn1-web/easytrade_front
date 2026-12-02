import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/**
 * DEX accumulation watch list (strategy E). One row per coin that is basing with buyers absorbing.
 * The runner re-prices every row each cycle and deletes it on trigger, breakdown or timeout.
 * Times are ms epochs (the pure strategy code works in ms).
 */
const dexWatchSchema = new Schema(
  {
    mint: { type: String, required: true, unique: true },
    pairAddress: { type: String, required: true },
    symbol: { type: String, required: true },
    url: { type: String, default: "" },
    addedAt: { type: Number, required: true, index: true },
    lastSeenAt: { type: Number, required: true },
    priceAtAdd: { type: Number, required: true },
    rangeHigh: { type: Number, required: true },
    rangeLow: { type: Number, required: true },
    obs: { type: Number, default: 1 },
    buyObs: { type: Number, default: 0 },
    liqAtAdd: { type: Number, required: true },
    liqLast: { type: Number, required: true },
    mcAtAdd: { type: Number, default: 0 },
    holdersAtAdd: { type: Number, default: null },
  },
  { timestamps: true },
);

export type DexWatchDoc = InferSchemaType<typeof dexWatchSchema> & { _id: mongoose.Types.ObjectId };

export const DexWatch =
  (mongoose.models.DexWatch as mongoose.Model<DexWatchDoc> | undefined) ?? model<DexWatchDoc>("DexWatch", dexWatchSchema);
