/** Swing dry run: oxirgi 30 kunda qaysi breakout'lar bo'lgan va hozirgi 4H shamda signal bormi (DB/Telegram yo'q). */
import { getAll24hrTickers, getCryptoFuturesSymbols, getKlines } from "../services/binance.service";
import { isScannableSymbol } from "../services/fq-scanner.service";
import { SWING_CONFIG, atrSeries, costR, detectBreakout, emaSeries, openPosition, stepPosition } from "../services/swing/engine";
import { buildSwingEntryMessage } from "../services/swing/format";

(async () => {
  const [t, crypto] = await Promise.all([getAll24hrTickers("futures"), getCryptoFuturesSymbols()]);
  const syms = t.filter((x) => isScannableSymbol(x.symbol) && crypto.has(x.symbol)).sort((a, b) => b.quoteVolume - a.quoteVolume).slice(0, 40).map((x) => x.symbol);
  const now = Date.now();
  let last: string | null = null;
  for (const s of syms) {
    const c = (await getKlines(s, "4h", 1500, "futures")).filter((x) => x.closeTime <= now);
    if (c.length < 1499) { console.log(`${s}: yosh coin (${c.length} sham) — o'tkazib yuboriladi`); continue; }
    const atr = atrSeries(c, SWING_CONFIG.atrLen);
    const ema = emaSeries(c, 0);
    let pos: ReturnType<typeof openPosition> | null = null;
    let at = 0;
    for (let i = c.length - 180; i < c.length; i++) {
      if (pos) {
        const ev = stepPosition(pos, c[i]!, atr[i]!);
        const st = ev.find((e) => e.type === "stop");
        if (st) { console.log(`${s} ${pos.side} ${new Date(at).toISOString().slice(0, 13)} → yopildi ${(pos.realizedR - costR(pos)).toFixed(2)}R`); pos = null; }
        continue;
      }
      const e = detectBreakout(c, i, atr, ema);
      if (e) { pos = openPosition(e); at = c[i]!.openTime; if (i === c.length - 1) last = buildSwingEntryMessage(s, e); }
    }
    if (pos) console.log(`${s} ${pos.side} ${new Date(at).toISOString().slice(0, 13)} → OCHIQ, stop ${pos.stop.toPrecision(5)} tp1Hit=${pos.tp1Hit} realized ${pos.realizedR.toFixed(2)}R`);
  }
  console.log("\nOxirgi shamdagi signal namunasi:\n" + (last ?? "(yo'q)"));
})();
