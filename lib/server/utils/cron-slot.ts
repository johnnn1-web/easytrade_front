import mongoose from "mongoose";

/**
 * CPU saver for every-minute crons (Vercel Hobby has 4 h Active CPU / month): heavy work runs once per time slot.
 * `claimSlot` atomically records that `key` ran in the current slot; only the first caller of a slot gets true.
 * Slot = floor((now − delayMs) / slotMs), so `delayMs` lets the candle that closed at the slot edge settle first.
 * Fails open (true) when Mongo is not connected, so a DB hiccup never silences signals.
 */
export async function claimSlot(key: string, slotMs: number, now: number = Date.now(), delayMs = 0): Promise<boolean> {
  const db = mongoose.connection.db;
  if (!db) return true;
  const slot = Math.floor((now - delayMs) / slotMs);
  try {
    const res = await db
      .collection<{ _id: string; slot: number; at: Date }>("cronslots")
      .updateOne({ _id: key, slot: { $lt: slot } }, { $set: { slot, at: new Date(now) } }, { upsert: true });
    return res.modifiedCount + res.upsertedCount > 0;
  } catch (error) {
    // Upsert hit the existing doc whose slot is already ≥ this one → someone ran this slot.
    if ((error as { code?: number }).code === 11000) return false;
    return true;
  }
}

/** CPU time (user + system) of this process in ms — added to cron responses to watch the Vercel budget. */
export function cpuMs(): number {
  const u = process.cpuUsage();
  return Math.round((u.user + u.system) / 1000);
}
