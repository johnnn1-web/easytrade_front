import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/**
 * Order book (A1).
 *   EngineBookState — latest analysed snapshot per symbol (walls with behaviour, imbalance). Needed
 *                     between cron runs to tell persisting / eaten / pulled walls apart.
 *   EngineWallEvent — compact record of significant wall changes (new / eaten / pulled), kept
 *                     `eventRetentionDays` (TTL). Raw full books are NOT stored (storage); these
 *                     events are the history a future wall backtest can use.
 */
const bookStateSchema = new Schema(
  {
    symbol: { type: String, required: true, unique: true },
    time: { type: Date, required: true },
    mid: Number,
    coverageBidPct: Number,
    coverageAskPct: Number,
    imbalance: { type: Schema.Types.Mixed, default: [] },
    walls: { type: Schema.Types.Mixed, default: [] },
  },
  { timestamps: false, minimize: false },
);

const wallEventSchema = new Schema(
  {
    symbol: { type: String, required: true, index: true },
    at: { type: Date, required: true },
    side: { type: String, enum: ["bid", "ask"], required: true },
    price: Number,
    notionalUsd: Number,
    mult: Number,
    status: { type: String, enum: ["new", "eaten", "pulled"], required: true },
    /** How long the wall had been there (gone events), minutes. */
    livedMin: { type: Number, default: null },
  },
  { timestamps: false },
);

export type EngineBookStateDoc = InferSchemaType<typeof bookStateSchema> & { _id: mongoose.Types.ObjectId };
export type EngineWallEventDoc = InferSchemaType<typeof wallEventSchema> & { _id: mongoose.Types.ObjectId };

export const EngineBookState =
  (mongoose.models.EngineBookState as mongoose.Model<EngineBookStateDoc> | undefined) ?? model<EngineBookStateDoc>("EngineBookState", bookStateSchema);

/** TTL is applied in ensureWallEventTtl (the retention comes from config). */
export const EngineWallEvent =
  (mongoose.models.EngineWallEvent as mongoose.Model<EngineWallEventDoc> | undefined) ?? model<EngineWallEventDoc>("EngineWallEvent", wallEventSchema);
