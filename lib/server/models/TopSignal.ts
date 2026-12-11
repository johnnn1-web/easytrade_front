import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/**
 * "⭐ Top signallar" topic'iga yuborilgan signal (lib/server/services/top). Manba hujjatining nusxasi emas —
 * faqat havola (source + sourceId), ball va Telegram holati. Natija manba hujjatidan o'qiladi.
 */
const topSignalSchema = new Schema(
  {
    source: { type: String, enum: ["fq_v3", "fq_4h", "smc_4h", "engine", "swing4h"], required: true },
    sourceId: { type: String, required: true },
    symbol: { type: String, required: true },
    side: { type: String, enum: ["long", "short"], required: true },
    timeframe: { type: String, required: true },
    score: { type: Number, required: true },
    confirmedBy: { type: [String], default: [] },
    entry: { type: Number, required: true },
    stop: { type: Number, required: true },
    tp: { type: Number, required: true },
    /** waiting | open | tp1 | closed | cancelled — oxirgi xabar qilingan holat. */
    progress: { type: String, default: "open" },
    resultR: { type: Number, default: null },
    closedAt: { type: Date, default: null },
    telegramMessageId: { type: Number, default: null },
  },
  { timestamps: true },
);
topSignalSchema.index({ source: 1, sourceId: 1 }, { unique: true });
topSignalSchema.index({ createdAt: -1 });
topSignalSchema.index({ progress: 1 });

export type TopSignalDoc = InferSchemaType<typeof topSignalSchema> & { _id: mongoose.Types.ObjectId; createdAt: Date };

export const TopSignal =
  (mongoose.models.TopSignal as mongoose.Model<TopSignalDoc> | undefined) ?? model<TopSignalDoc>("TopSignal", topSignalSchema);
