import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/**
 * Singleton (key "engine"): website overrides for the signal engine.
 *   strategies — { <strategy>: enabled } set on /engine; a missing key = config default.
 *   telegram   — { <strategy>: posts to Telegram } (false = silent); a missing key = config default.
 */
const engineSettingsSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    strategies: { type: Schema.Types.Mixed, default: {} },
    /** { <strategy>: postsToTelegram } — false = silent (DB + stats only). Missing key = config default. */
    telegram: { type: Schema.Types.Mixed, default: {} },
    updatedAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false, minimize: false },
);

export type EngineSettingsDoc = InferSchemaType<typeof engineSettingsSchema> & { _id: mongoose.Types.ObjectId };

export const EngineSettingsModel =
  (mongoose.models.EngineSettings as mongoose.Model<EngineSettingsDoc> | undefined) ??
  model<EngineSettingsDoc>("EngineSettings", engineSettingsSchema);
