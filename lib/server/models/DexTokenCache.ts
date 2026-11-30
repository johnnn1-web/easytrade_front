import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/** RugCheck report cache per Solana mint (trimmed to the fields the DEX scanner reads). */
const dexTokenCacheSchema = new Schema({
  mint: { type: String, required: true, unique: true },
  report: { type: Schema.Types.Mixed, default: null },
  checkedAt: { type: Date, default: null },
});

export type DexTokenCacheDoc = InferSchemaType<typeof dexTokenCacheSchema> & { _id: mongoose.Types.ObjectId };

export const DexTokenCache =
  (mongoose.models.DexTokenCache as mongoose.Model<DexTokenCacheDoc> | undefined) ??
  model<DexTokenCacheDoc>("DexTokenCache", dexTokenCacheSchema);
