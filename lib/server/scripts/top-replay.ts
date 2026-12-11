/**
 * Top kurator replay: prod bazadagi oxirgi N kunlik HAQIQIY signallar xronologik tartibda kuratordan o'tkaziladi.
 *   npx tsx --env-file=.env.local lib/server/scripts/top-replay.ts [days=14]
 * Faqat o'qiydi. Natija: tanlanganlar R'i hammasiga nisbatan, kuniga nechta, manbalar bo'yicha.
 */
import mongoose from "mongoose";
import { engineOutcome, fqOutcome, fromEngine, fromFq, fromSwing, swingOutcome, type EngineLike, type FqLike, type SwingLike } from "../services/top/candidates";
import { TOP_CONFIG } from "../services/top/config";
import { pickTop, rejectReason, scoreCandidate, type Scored, type TopCandidate } from "../services/top/score";

interface Row { c: TopCandidate; r: number | null; closedAt: number | null }

(async () => {
  const days = Number(process.argv[2] ?? 14);
  await mongoose.connect(process.env.MONGODB_URI!);
  const db = mongoose.connection.db!;
  const since = new Date(Date.now() - days * 86_400_000);
  const rows: Row[] = [];
  for (const d of (await db.collection("fqsignals").find({ sentAt: { $gte: since }, telegramMessageId: { $ne: null } }).toArray()) as unknown as FqLike[]) {
    const c = fromFq(d);
    if (c) rows.push({ c, r: fqOutcome(d).resultR, closedAt: d.closedAt?.getTime() ?? null });
  }
  for (const d of (await db.collection("enginesignals").find({ createdAt: { $gte: since }, sent: true, kind: "entry", telegramMessageId: { $ne: null } }).toArray()) as unknown as EngineLike[]) {
    rows.push({ c: fromEngine(d), r: engineOutcome(d).resultR, closedAt: d.closedAt?.getTime() ?? null });
  }
  for (const d of (await db.collection("swingsignals").find({ createdAt: { $gte: since } }).toArray()) as unknown as SwingLike[]) {
    rows.push({ c: fromSwing(d), r: swingOutcome(d).resultR, closedAt: d.closedAt?.getTime() ?? null });
  }
  await mongoose.disconnect();
  rows.sort((a, b) => a.c.at - b.c.at);

  const picked: (Row & { s: Scored })[] = [];
  const rejects = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const now = row.c.at;
    const s = scoreCandidate(row.c, rows.slice(0, i).map((x) => x.c));
    const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
    const st = {
      now,
      sentToday: picked.filter((p) => p.c.at >= dayStart).length,
      recentSymbols: new Set(picked.filter((p) => now - p.c.at < TOP_CONFIG.symbolCooldownMs).map((p) => p.c.symbol)),
      openSides: picked.filter((p) => p.closedAt === null || p.closedAt > now).map((p) => p.c.side),
    };
    const why = rejectReason(s, st);
    if (why) rejects.set(why, (rejects.get(why) ?? 0) + 1);
    if (pickTop([s], st).length) picked.push({ ...row, s });
  }

  const stat = (xs: Row[]) => {
    const closed = xs.filter((x) => x.r !== null);
    const R = closed.reduce((a, x) => a + x.r!, 0);
    return `${xs.length} signal, ${closed.length} yopilgan, jami ${R >= 0 ? "+" : ""}${R.toFixed(1)}R, o'rtacha ${closed.length ? (R / closed.length).toFixed(3) : "-"}R, WR ${closed.length ? ((closed.filter((x) => x.r! > 0).length / closed.length) * 100).toFixed(0) : "-"}%`;
  };
  const span = rows.length ? (rows.at(-1)!.c.at - rows[0]!.c.at) / 86_400_000 : 1;
  console.log(`Davr: ${days} kun (${span.toFixed(1)} kunlik ma'lumot)`);
  console.log(`HAMMASI:   ${stat(rows)}  (kuniga ${(rows.length / span).toFixed(1)})`);
  console.log(`TOP:       ${stat(picked)}  (kuniga ${(picked.length / span).toFixed(1)})`);
  console.log("\nManba bo'yicha (hammasi → top):");
  for (const src of ["fq_v3", "fq_4h", "smc_4h", "engine", "swing4h"]) {
    console.log(`  ${src.padEnd(8)} ${stat(rows.filter((x) => x.c.source === src))}\n           → ${stat(picked.filter((x) => x.c.source === src))}`);
  }
  console.log("\nRad etish sabablari:", Object.fromEntries(rejects));
  console.log("\nTanlanganlar:");
  for (const p of picked)
    console.log(`  ${new Date(p.c.at).toISOString().slice(0, 16)} ${p.c.source.padEnd(8)} ${p.c.symbol.padEnd(12)} ${p.c.side.padEnd(5)} ball ${p.s.score.toFixed(2)}${p.s.confirmedBy.length ? " +" + p.s.confirmedBy.join(",") : ""} → ${p.r === null ? "ochiq" : (p.r >= 0 ? "+" : "") + p.r.toFixed(2) + "R"}`);
})();
