import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

/** High-impact macro event for the news pause. source "manual" = added on the website, "feed" = calendar feed. */
const macroEventSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    time: { type: Date, required: true, index: true },
    source: { type: String, enum: ["manual", "feed"], required: true },
    country: { type: String, default: null },
    note: { type: String, default: null },
    createdAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);

export type MacroEventDoc = InferSchemaType<typeof macroEventSchema> & { _id: mongoose.Types.ObjectId };

export const MacroEventModel =
  (mongoose.models.MacroEvent as mongoose.Model<MacroEventDoc> | undefined) ?? model<MacroEventDoc>("MacroEvent", macroEventSchema);
