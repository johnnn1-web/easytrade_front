import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/** Forum topic ids the bot created in a Telegram group (one per signal topic: futures / spot / dex). */
const telegramTopicSchema = new Schema(
  {
    chatId: { type: String, required: true },
    key: { type: String, required: true },
    threadId: { type: Number, required: true },
    name: { type: String, default: "" },
  },
  { timestamps: true },
);

telegramTopicSchema.index({ chatId: 1, key: 1 }, { unique: true });

export type TelegramTopicDoc = InferSchemaType<typeof telegramTopicSchema> & { _id: mongoose.Types.ObjectId };

export const TelegramTopicRecord =
  (mongoose.models.TelegramTopic as mongoose.Model<TelegramTopicDoc> | undefined) ??
  model<TelegramTopicDoc>("TelegramTopic", telegramTopicSchema);
