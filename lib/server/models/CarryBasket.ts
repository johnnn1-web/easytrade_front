import mongoose, { Schema, model, type InferSchemaType } from "mongoose";

const legSchema = new Schema(
  {
    symbol: { type: String, required: true },
    price: { type: Number, required: true },
    /** Ochilishdagi oxirgi 7 kunlik funding yig'indisi (kasr). */
    fundingSum: { type: Number, required: true },
    weight: { type: Number, required: true },
  },
  { _id: false },
);

/**
 * Funding carry savati (PAPER). `periodStart` — idempotentlik kaliti (har 3 kunda 00:00 UTC).
 * Natija keyingi rebalansda yoziladi: price + funding − entryCost = net.
 */
const carryBasketSchema = new Schema(
  {
    periodStart: { type: Date, required: true, unique: true },
    openedAt: { type: Date, required: true },
    longs: { type: [legSchema], default: [] },
    shorts: { type: [legSchema], default: [] },
    universe: { type: Number, default: 0 },
    /** Oldingi savatdan o'tish xarajati (kasr). */
    entryCostPct: { type: Number, default: 0 },
    closedAt: { type: Date, default: null },
    pricePct: { type: Number, default: null },
    fundingPct: { type: Number, default: null },
    netPct: { type: Number, default: null },
    telegramMessageId: { type: Number, default: null },
  },
  { timestamps: true },
);

export type CarryBasketDoc = InferSchemaType<typeof carryBasketSchema> & { _id: mongoose.Types.ObjectId };

export const CarryBasket =
  (mongoose.models.CarryBasket as mongoose.Model<CarryBasketDoc> | undefined) ??
  model<CarryBasketDoc>("CarryBasket", carryBasketSchema);
