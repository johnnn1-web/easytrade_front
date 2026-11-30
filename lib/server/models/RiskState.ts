import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/**
 * Singleton (key "engine") holding the risk manager's persisted state:
 *   pauses / announced / lastBtcCheck — the state machine (risk/state.ts) between cron runs
 *   filters      — on/off overrides set on the website (missing = config default)
 *   feedFetchedAt — last calendar-feed refresh
 */
const riskStateSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    pauses: { type: Schema.Types.Mixed, default: [] },
    announced: { type: Schema.Types.Mixed, default: {} },
    lastBtcCheck: { type: Number, default: 0 },
    filters: { type: Schema.Types.Mixed, default: {} },
    btcAtrRatio: { type: Number, default: null },
    feedFetchedAt: { type: Date, default: null },
    feedError: { type: String, default: null },
    updatedAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false, minimize: false },
);

export type RiskStateDoc = InferSchemaType<typeof riskStateSchema> & { _id: mongoose.Types.ObjectId };

export const RiskStateModel =
  (mongoose.models.RiskState as mongoose.Model<RiskStateDoc> | undefined) ?? model<RiskStateDoc>("RiskState", riskStateSchema);
