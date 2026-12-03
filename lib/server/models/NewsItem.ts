import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/** Every news item seen (sent or not), so it is judged once. `key` = link / Binance code / "macro:<event>". */
const newsItemSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    source: { type: String, required: true },
    title: { type: String, required: true },
    url: { type: String, default: null },
    publishedAt: { type: Date, required: true },
    impact: { type: String, enum: ["high", "medium", "low"], required: true },
    bias: { type: String, enum: ["bullish", "bearish", "neutral"], required: true },
    topic: { type: String, default: "" },
    coins: { type: [String], default: [] },
    /** Why it was not sent (old, low impact, duplicate, limit) — null when sent. */
    skipped: { type: String, default: null },
    sentAt: { type: Date, default: null, index: true },
    telegramMessageId: { type: Number, default: null },
  },
  { timestamps: true },
);

newsItemSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export type NewsItemDoc = InferSchemaType<typeof newsItemSchema> & { _id: mongoose.Types.ObjectId };

export const NewsItem = (mongoose.models.NewsItem as mongoose.Model<NewsItemDoc> | undefined) ?? model<NewsItemDoc>("NewsItem", newsItemSchema);
