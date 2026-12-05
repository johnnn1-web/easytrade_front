"use client";

import { BellOff, Check, Cpu, Loader2, Play } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useEngineMarket, useEngineSignals, useEngineStats, useRunEngine, useUpdateEngineStrategies } from "@/hooks/useEngine";
import { ApiError, type EngineLossBucket, type EngineStatsResponse, type EngineStrategySummary, type EngineStrategyId } from "@/lib/api";
import { formatDate, formatPrice } from "@/lib/format";
import { pairLabel, signed } from "@/lib/fq";
import { cn } from "@/lib/utils";
import { EmptyState, Metric, Panel, SegmentToggle, SideTag, Tag } from "./primitives";

const STRATEGY_LABEL: Record<EngineStrategyId, string> = {
  trend_pullback: "Trend Pullback",
  pre_pump: "Pre-Pump",
  funding_squeeze: "Funding Squeeze",
  liquidity_sweep: "Liquidity Sweep",
  breakout_retest: "Breakout Retest",
  session_breakout: "Session Breakout",
  relative_strength: "Relative Strength",
  momentum_continuation: "Momentum Continuation",
};

const DAY_OPTIONS = [
  { value: "7", label: "7 kun" },
  { value: "30", label: "30 kun" },
  { value: "90", label: "90 kun" },
] as const;

const STATUS_LABEL: Record<string, { label: string; tone: "long" | "short" | "warn" | "muted" }> = {
  pending: { label: "Zona kutilmoqda", tone: "muted" },
  open: { label: "Ochiq", tone: "warn" },
  tp1: { label: "TP1 ✓ · BE", tone: "long" },
  tp2: { label: "TP2", tone: "long" },
  be: { label: "BE", tone: "muted" },
  trail: { label: "Trailing stop", tone: "long" },
  replaced: { label: "Almashtirildi", tone: "muted" },
  risk_blocked: { label: "Risk blok", tone: "muted" },
  sl: { label: "Stop", tone: "short" },
  expired: { label: "Expired", tone: "muted" },
  invalidated: { label: "Invalidated", tone: "muted" },
  timeout: { label: "Vaqt tugadi", tone: "muted" },
  watch: { label: "WATCH", tone: "warn" },
  upgraded: { label: "WATCH → ENTRY", tone: "long" },
  watch_expired: { label: "WATCH tugadi", tone: "muted" },
  missed: { label: "Missed (kech)", tone: "muted" },
  rejected_rr: { label: "R:R / xarajat", tone: "muted" },
  suppressed_conflict: { label: "Qarama-qarshi", tone: "muted" },
  capped: { label: "Soatlik limit", tone: "muted" },
};

const FILTER_LABEL: Record<string, string> = {
  missed: "missed",
  rejected_rr: "R:R",
  suppressed_conflict: "conflict",
  capped: "cap",
  risk_blocked: "risk",
};

const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "—");
const pf = (x: number | null) => (x === null ? "∞" : num(x));
const rTone = (x: number) => (x > 0 ? "text-long" : x < 0 ? "text-short" : "text-muted-foreground");

function SummaryRow({ name, s, extra }: { name: React.ReactNode; s?: EngineStrategySummary; extra?: React.ReactNode }) {
  return (
    <tr className="hover:bg-muted/40">
      <th scope="row" className="px-3 py-2 text-left font-medium whitespace-nowrap">
        {name}
      </th>
      <td className="num px-3 py-2 text-right">{s?.signals ?? 0}</td>
      <td className="num hidden px-3 py-2 text-right sm:table-cell">{s ? `${s.filled}/${s.closed}` : "—"}</td>
      <td className="num px-3 py-2 text-right">{s && s.closed ? `${s.winRate.toFixed(0)}%` : "—"}</td>
      <td className={cn("num px-3 py-2 text-right font-medium", s ? rTone(s.avgR) : "")}>{s && s.closed ? signed(s.avgR, 2, "R") : "—"}</td>
      <td className={cn("num hidden px-3 py-2 text-right md:table-cell", s ? rTone(s.totalR) : "")}>{s && s.closed ? signed(s.totalR, 1, "R") : "—"}</td>
      <td className="num hidden px-3 py-2 text-right md:table-cell">{s && s.closed ? pf(s.profitFactor) : "—"}</td>
      <td className="num hidden px-3 py-2 text-right lg:table-cell">{s && s.closed ? `${num(s.maxDrawdownR, 1)}R` : "—"}</td>
      <td className="num hidden px-3 py-2 text-right lg:table-cell">{s?.avgMinutesToTp1 != null ? `${Math.round(s.avgMinutesToTp1)}m` : "—"}</td>
      {extra !== undefined && <td className="hidden px-3 py-2 text-right text-xs text-muted-foreground xl:table-cell">{extra}</td>}
    </tr>
  );
}

function SummaryHead({ first, extra }: { first: string; extra?: string }) {
  const th = "px-3 py-2 text-right font-medium";
  return (
    <thead className="border-b border-border text-xs text-muted-foreground">
      <tr>
        <th scope="col" className="px-3 py-2 text-left font-medium">{first}</th>
        <th scope="col" className={th}>Signal</th>
        <th scope="col" className={cn(th, "hidden sm:table-cell")}>To&apos;ldi/yopildi</th>
        <th scope="col" className={th}>Win</th>
        <th scope="col" className={th}>O&apos;rt. R</th>
        <th scope="col" className={cn(th, "hidden md:table-cell")}>Jami R</th>
        <th scope="col" className={cn(th, "hidden md:table-cell")}>PF</th>
        <th scope="col" className={cn(th, "hidden lg:table-cell")}>Max DD</th>
        <th scope="col" className={cn(th, "hidden lg:table-cell")}>→ TP1</th>
        {extra && <th scope="col" className={cn(th, "hidden xl:table-cell")}>{extra}</th>}
      </tr>
    </thead>
  );
}

function StrategyName({ label, isNew }: { label: string; isNew: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {isNew && (
        <span aria-label="yangi strategiya" title="Yangi strategiya">
          🆕
        </span>
      )}
      {label}
    </span>
  );
}

function StrategyTogglesPanel({ data }: { data: EngineStatsResponse }) {
  const update = useUpdateEngineStrategies();
  const save = (body: Parameters<typeof update.mutate>[0]) =>
    update.mutate(body, {
      onSuccess: () => toast.success("Saqlandi — keyingi cron (≤1 daqiqa) dan qo'llanadi"),
      onError: (e) => toast.error(e instanceof ApiError ? e.message : "Xato"),
    });
  return (
    <Panel title="Strategiyalarni yoqish / o'chirish (admin)" bodyClassName="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {data.strategies.map((st) => (
        <div key={st.id} className="flex items-start gap-3 rounded-md border border-border px-3 py-2">
          <input
            type="checkbox"
            aria-label={`${st.label}: yoqish`}
            className="mt-1 size-4 cursor-pointer accent-primary"
            checked={st.enabled}
            disabled={update.isPending}
            onChange={() => save({ strategies: { [st.id]: !st.enabled } })}
          />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">
              <StrategyName label={st.label} isNew={st.isNew} />
            </span>
            <span className="block text-xs text-muted-foreground">
              {st.regimes.length ? st.regimes.join(" · ") : "hech qaysi rejimda"}
              {st.enabled !== st.defaultEnabled && ` · config: ${st.defaultEnabled ? "yoqiq" : "o'chiq"}`}
            </span>
            <label className="mt-1.5 flex w-fit cursor-pointer items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                className="size-3.5 accent-primary"
                checked={st.telegram}
                disabled={update.isPending || !st.enabled}
                onChange={() => save({ telegram: { [st.id]: !st.telegram } })}
              />
              <span className={st.telegram ? "" : "text-muted-foreground"}>
                {st.telegram ? "Telegram'ga yuboradi" : "🔇 Jim — faqat DB + statistika"}
              </span>
              {st.telegram !== st.defaultTelegram && <span className="text-muted-foreground">(config: {st.defaultTelegram ? "yuboradi" : "jim"})</span>}
            </label>
          </span>
        </div>
      ))}
      <p className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-3">
        O&apos;chirilgan strategiya yangi signal bermaydi; ochiq signallari kuzatilishda davom etadi. 🔇 Jim strategiya ishlaydi va
        natijasi statistikada ko&apos;rinadi, lekin faqat jim strategiyalardan iborat signal Telegram&apos;ga yuborilmaydi (boshqa
        strategiya qo&apos;shilsa — yuboriladi). 🆕 = yangi strategiya: faqat yangi strategiyalardan kelgan signal Grade C dan oshmaydi.
      </p>
    </Panel>
  );
}

function AgreementPanel({ data }: { data: EngineStatsResponse }) {
  const rows = data.strategies.filter((st) => st.isNew);
  if (!rows.length) return null;
  return (
    <Panel title="Yangi strategiyalar: eski strategiya bilan kelishuv" bodyClassName="p-0">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">Yangi strategiyalar eski strategiyalar bilan kelishgan va kelishmagan signallar natijasi</caption>
          <SummaryHead first="Strategiya · holat" extra="Kelishuv" />
          <tbody className="divide-y divide-border">
            {rows.flatMap((st) => {
              const a = data.agreement[st.id];
              return [
                <SummaryRow
                  key={`${st.id}-with`}
                  name={<span className="inline-flex items-center gap-1.5"><StrategyName label={st.label} isNew /> · eski bilan</span>}
                  s={a?.withOld}
                  extra={a ? `${a.agreeRatePct.toFixed(0)}% / ${a.total}` : "—"}
                />,
                <SummaryRow
                  key={`${st.id}-alone`}
                  name={<span className="inline-flex items-center gap-1.5"><StrategyName label={st.label} isNew /> · yolg&apos;iz</span>}
                  s={a?.withoutOld}
                  extra=""
                />,
              ];
            })}
          </tbody>
        </table>
      </div>
      <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
        &quot;Eski bilan&quot; = shu signalga kamida bitta eski strategiya ham qo&apos;shilgan (konfluens). Kelishuv = shunday signallar ulushi.
      </p>
    </Panel>
  );
}

const pctText = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${x.toFixed(1)}%` : "—");
const hoursLeft = (t: number) => Math.max(0, (t - Date.now()) / 3_600_000);

function RsWatchlistPanel() {
  const market = useEngineMarket();
  const m = market.data;
  const btc = m?.btcTrigger;
  return (
    <Panel
      title="🆕 RS watchlist (Relative Strength)"
      action={
        btc ? (
          <span className="text-xs text-muted-foreground">
            BTC 4h {pctText(btc.btc4hPct)} · EMA20 {pctText(btc.closeVsEma20Pct)} ·{" "}
            {btc.long ? <Tag tone="long">BTC barqarorlashdi</Tag> : btc.short ? <Tag tone="short">BTC rad etildi</Tag> : "trigger yo'q"}
          </span>
        ) : null
      }
      bodyClassName="p-0"
    >
      {market.isLoading ? (
        <div className="space-y-2 p-4">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-8" />)}</div>
      ) : m && m.rsWatchlist.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">BTC ga nisbatan kuchli yoki kuchsiz coinlar</caption>
            <thead className="border-b border-border text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 text-left font-medium">Coin</th>
                <th scope="col" className="px-3 py-2 text-left font-medium">Tomon</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">RS 4h</th>
                <th scope="col" className="hidden px-3 py-2 text-right font-medium sm:table-cell">RS 24h</th>
                <th scope="col" className="hidden px-3 py-2 text-right font-medium md:table-cell">BTC 4h (ko&apos;rilganda)</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Qoldi</th>
                <th scope="col" className="px-3 py-2 text-left font-medium">Top</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {m.rsWatchlist.map((e) => (
                <tr key={`${e.symbol}-${e.side}`} className="hover:bg-muted/40">
                  <td className="px-3 py-2 font-medium">{pairLabel(e.symbol)}</td>
                  <td className="px-3 py-2"><SideTag side={e.side} /></td>
                  <td className={cn("num px-3 py-2 text-right", rTone(e.rs4h))}>{pctText(e.rs4h)}</td>
                  <td className={cn("num hidden px-3 py-2 text-right sm:table-cell", rTone(e.rs24h))}>{pctText(e.rs24h)}</td>
                  <td className="num hidden px-3 py-2 text-right text-muted-foreground md:table-cell">{pctText(e.btc4hAtSeen)}</td>
                  <td className="num px-3 py-2 text-right text-muted-foreground">{hoursLeft(e.expiresAt).toFixed(1)}h</td>
                  <td className="px-3 py-2">{e.eligible ? <Tag tone="warn">top</Tag> : <span className="text-muted-foreground">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="p-4">
          <EmptyState icon={<Cpu className="size-4" />} title="Hozir watchlist bo'sh">
            BTC 4 soatda 2% dan ko&apos;p tushganda (yoki ko&apos;tarilganda) undan 3% kuchli (kuchsiz) coinlar shu yerda 12 soat turadi.
          </EmptyState>
        </div>
      )}
      {m?.updatedAt && <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">Yangilangan: {formatDate(m.updatedAt)} · faqat &quot;top&quot; coinlar signal berishi mumkin</p>}
    </Panel>
  );
}

const ppText = (x: number | null) => (x === null ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(2)} pp`);

/** Tiny inline sparkline (no axes): the shape of USDT.D over the last 24h. */
function Sparkline({ points }: { points: { t: number; v: number }[] }) {
  if (points.length < 2) return null;
  const W = 160;
  const H = 36;
  const t0 = points[0]!.t;
  const t1 = points.at(-1)!.t;
  const vs = points.map((p) => p.v);
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = (v: number) => H - 2 - ((v - lo) / Math.max(1e-9, hi - lo)) * (H - 4);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const up = points.at(-1)!.v >= points[0]!.v;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-9 w-40" role="img" aria-label={`USDT.D 24h: ${lo.toFixed(2)}% – ${hi.toFixed(2)}%`}>
      <path d={d} fill="none" strokeWidth={1.5} className={up ? "stroke-short" : "stroke-long"} />
    </svg>
  );
}

function MarketPanel() {
  const market = useEngineMarket();
  const m = market.data;
  const b = m?.breadth;
  const u = m?.usdtd;
  const mood = !b ? null : b.score >= 0.4 ? { label: "Bozor keng o'smoqda", tone: "long" as const } : b.score <= -0.4 ? { label: "Bozor keng tushmoqda", tone: "short" as const } : { label: "Aralash / neytral", tone: "muted" as const };
  return (
    <Panel title="Bozor holati (USDT.D)" action={mood ? <Tag tone={mood.tone}>{mood.label}</Tag> : null}>
      {market.isLoading ? (
        <Skeleton className="h-16" />
      ) : !b && !u ? (
        <EmptyState icon={<Cpu className="size-4" />} title="Hali ma&apos;lumot yo&apos;q">Keyingi engine run&apos;dan keyin paydo bo&apos;ladi.</EmptyState>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
            <Metric
              label="USDT.D"
              value={u ? `${u.value.toFixed(2)}%` : "—"}
              hint={u ? `1h ${ppText(u.chg1hPp)} · 4h ${ppText(u.chg4hPp)}` : "CoinGecko javob bermadi"}
              tone={u?.chg4hPp == null ? undefined : u.chg4hPp < 0 ? "long" : u.chg4hPp > 0 ? "short" : undefined}
            />
            <Metric label="O'sgan coinlar 1h" value={b ? `${b.up1hPct.toFixed(0)}%` : "—"} hint={b ? `median ${pctText(b.med1hPct)}` : undefined} />
            <Metric label="O'sgan coinlar 4h" value={b ? `${b.up4hPct.toFixed(0)}%` : "—"} hint={b ? `median ${pctText(b.med4hPct)}` : undefined} tone={b ? (b.up4hPct >= 70 ? "long" : b.up4hPct <= 30 ? "short" : undefined) : undefined} />
            <Metric label="EMA50 (1H) ustida" value={b ? `${b.aboveEmaPct.toFixed(0)}%` : "—"} hint={b ? `${b.coins} coin · 24h ${pctText(b.med24hPct)}` : undefined} />
            <div className="min-w-0">
              <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">USDT.D 24h</p>
              {m && m.usdtdHistory.length >= 2 ? <Sparkline points={m.usdtdHistory} /> : <p className="mt-1 text-xs text-muted-foreground">yig&apos;ilmoqda…</p>}
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Signallar bloklanmaydi — har bir signal xabarida bozor qatori bor va ishonch (confidence) moslanadi: bozor allaqachon keng
            o&apos;sganda LONG ishonchi pasayadi, bozorga qarshi setup biroz oshadi; USDT.D 4 soatda signal foydasiga harakatlansa (LONG uchun
            tushsa, SHORT uchun ko&apos;tarilsa) ishonch oshadi, qarshi bo&apos;lsa pasayadi. Ballar backtest asosida, config&apos;da. USDT.D tarixi
            o&apos;zimizniki: 90 kun backfill + har 5 daqiqada real qiymat (<code>/api/market/usdtd</code>).
          </p>
        </div>
      )}
    </Panel>
  );
}

const HEALTH_TONE: Record<string, "long" | "warn" | "short" | "muted"> = { ok: "long", degraded: "warn", down: "short", disabled: "muted" };
const HEALTH_LABEL: Record<string, string> = { ok: "OK", degraded: "degraded", down: "down", disabled: "o'chiq" };

function ProvidersPanel() {
  const market = useEngineMarket();
  const list = market.data?.providers ?? [];
  return (
    <Panel title="Ma'lumot manbalari (providers)" bodyClassName="p-0">
      {list.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">Ma&apos;lumot manbalarining holati</caption>
            <thead className="border-b border-border text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 text-left font-medium">Manba</th>
                <th scope="col" className="px-3 py-2 text-left font-medium">Holat</th>
                <th scope="col" className="hidden px-3 py-2 text-left font-medium sm:table-cell">Narx</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Oxirgi yangilanish</th>
                <th scope="col" className="hidden px-3 py-2 text-left font-medium lg:table-cell">Izoh / xato</th>
                <th scope="col" className="hidden px-3 py-2 text-left font-medium xl:table-cell">Backtest</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {list.map((p) => (
                <tr key={p.id} className="hover:bg-muted/40">
                  <td className="px-3 py-2 font-medium">{p.label}</td>
                  <td className="px-3 py-2"><Tag tone={HEALTH_TONE[p.health] ?? "muted"}>{HEALTH_LABEL[p.health] ?? p.health}</Tag></td>
                  <td className="hidden px-3 py-2 text-xs sm:table-cell">
                    {p.cost === "free" ? "bepul" : "pullik"}
                    {p.keyRequired && <span className="text-muted-foreground"> · kalit {p.keyPresent ? "bor" : "yo'q"}</span>}
                  </td>
                  <td className="num px-3 py-2 text-right text-xs whitespace-nowrap text-muted-foreground">{p.lastSuccess ? formatDate(new Date(p.lastSuccess).toISOString()) : "—"}</td>
                  <td className="hidden max-w-xs truncate px-3 py-2 text-xs text-muted-foreground lg:table-cell" title={p.lastError ?? p.note ?? ""}>{p.lastError ?? p.note ?? "—"}</td>
                  <td className="hidden px-3 py-2 text-xs text-muted-foreground xl:table-cell">{p.backtest}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="p-4 text-sm text-muted-foreground">Engine hali ishga tushmagan — holat birinchi cron dan keyin chiqadi.</div>
      )}
    </Panel>
  );
}

const usd = (x: number) => (x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}k`);

function OrderBookPanel() {
  const market = useEngineMarket();
  const books = market.data?.books ?? [];
  const events = market.data?.wallEvents ?? [];
  if (!books.length && !events.length) return null;
  return (
    <Panel title="Order book: imbalance va devorlar" bodyClassName="p-0">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">Kuzatilayotgan coinlar order book holati</caption>
          <thead className="border-b border-border text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 text-left font-medium">Coin</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Imbalance</th>
              <th scope="col" className="px-3 py-2 text-left font-medium">Bid devorlar</th>
              <th scope="col" className="px-3 py-2 text-left font-medium">Ask devorlar</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {books.map((b) => {
              const imb = b.imbalance[0];
              const wallText = (side: "bid" | "ask") =>
                b.walls
                  .filter((w) => w.side === side)
                  .slice(0, 3)
                  .map((w) => `${formatPrice(w.price)} ${usd(w.notionalUsd)}${w.status === "persists" ? " ✓" : ""}`)
                  .join(" · ") || "—";
              return (
                <tr key={b.symbol} className="hover:bg-muted/40">
                  <td className="px-3 py-2 font-medium">{pairLabel(b.symbol)}</td>
                  <td
                    className={cn("num px-3 py-2 text-right", imb ? rTone(imb.value) : "")}
                    title={imb ? `±${imb.usedPct.toFixed(2)}% oralig'ida${imb.partial ? " (kitob shu qadar chuqur)" : ""}` : ""}
                  >
                    {imb ? `${imb.value >= 0 ? "+" : ""}${(imb.value * 100).toFixed(0)}%${imb.partial ? "*" : ""}` : "—"}
                  </td>
                  <td className="num px-3 py-2 text-xs text-long">{wallText("bid")}</td>
                  <td className="num px-3 py-2 text-xs text-short">{wallText("ask")}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {events.length > 0 && (
        <div className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">So&apos;nggi 3 soat: </span>
          {events.slice(0, 8).map((e, i) => (
            <span key={`${e.symbol}-${e.at}-${i}`} className="mr-3 inline-block">
              {pairLabel(e.symbol)} {e.side} {formatPrice(e.price)} {usd(e.notionalUsd)} — {e.status === "eaten" ? "yeyildi" : "olib qo'yildi (spoof?)"}
            </span>
          ))}
        </div>
      )}
      <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
        ✓ = devor oldingi daqiqadan beri turibdi. * = REST kitob ±0.5% gacha yetmadi (katta coinlarda), imbalance yetgan oraliqda hisoblangan.
        Daqiqalik snapshot: tez spoof ko&apos;rinmaydi.
      </p>
    </Panel>
  );
}

function PosCell({ m }: { m: { value: number; pct: number; extreme: "high" | "low" | null } | null }) {
  if (!m) return <td className="num px-3 py-2 text-right text-muted-foreground">—</td>;
  return (
    <td className="num px-3 py-2 text-right whitespace-nowrap">
      {m.value.toFixed(2)} <span className="text-xs text-muted-foreground">{m.pct.toFixed(0)}%</span>
      {m.extreme && (
        <Tag tone={m.extreme === "high" ? "long" : "short"} className="ml-1.5">
          {m.extreme === "high" ? "yuqori 10%" : "past 10%"}
        </Tag>
      )}
    </td>
  );
}

function PositioningPanel() {
  const market = useEngineMarket();
  const pos = market.data?.positioning ?? [];
  const spot = market.data?.spotflow ?? [];
  const symbols = [...new Set([...pos.map((p) => p.symbol), ...spot.map((s) => s.symbol)])];
  if (!symbols.length) return null;
  return (
    <Panel title="Pozitsiyalar va spot / futures hajmi" bodyClassName="p-0">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">Kuzatilayotgan coinlar uchun long/short va taker nisbatlari, 30 kunlik persentil</caption>
          <thead className="border-b border-border text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 text-left font-medium">Coin</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Olomon L/S (akkaunt)</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Top treyderlar L/S</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Taker buy/sell</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Fut/Spot hajm</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {symbols.map((symbol) => {
              const p = pos.find((x) => x.symbol === symbol);
              const s = spot.find((x) => x.symbol === symbol);
              return (
                <tr key={symbol} className="hover:bg-muted/40">
                  <td className="px-3 py-2 font-medium">{pairLabel(symbol)}</td>
                  <PosCell m={p?.globalAcc ?? null} />
                  <PosCell m={p?.topPos ?? null} />
                  <PosCell m={p?.taker ?? null} />
                  <td className="num px-3 py-2 text-right whitespace-nowrap">
                    {!s ? (
                      <span className="text-muted-foreground">—</span>
                    ) : !s.flow ? (
                      <span className="text-xs text-muted-foreground">spot yo&apos;q</span>
                    ) : (
                      <>
                        {s.flow.ratioNow.toFixed(1)} <span className="text-xs text-muted-foreground">({s.flow.spike.toFixed(1)}× odatdagi)</span>
                        {s.flow.driver !== "mixed" && (
                          <Tag tone={s.flow.driver === "spot" ? "long" : "warn"} className="ml-1.5">
                            {s.flow.driver === "spot" ? "spot" : "futures"}
                          </Tag>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
        % = so&apos;nggi 30 kundagi persentil. Olomon bir tomonda ekstremal bo&apos;lsa — qarama-qarshi (squeeze) setuplarga ball, shu tomonga kirishga minus ball.
        Fut/Spot = so&apos;nggi 1 soat futures ÷ spot USD hajmi; &quot;futures&quot; = harakat asosan leverage bilan (sog&apos;lom emas), &quot;spot&quot; = real xarid/sotuv.
      </p>
    </Panel>
  );
}

function LossCell({ b, closed }: { b: EngineLossBucket; closed: number }) {
  if (!b.n) return <td className="px-3 py-2 text-right text-muted-foreground tabular-nums">—</td>;
  return (
    <td className="px-3 py-2 text-right tabular-nums">
      {b.n} <span className="text-muted-foreground">({closed ? Math.round((b.n / closed) * 100) : 0}%)</span>
      <span className="block text-xs text-muted-foreground">
        {signed(b.sumR, 1, "R")}
        {b.medianMinutes !== null && ` · ~${b.medianMinutes < 120 ? `${Math.round(b.medianMinutes)}m` : `${(b.medianMinutes / 60).toFixed(1)}h`}`}
      </span>
    </td>
  );
}

function LossTypesPanel({ data }: { data: EngineStatsResponse }) {
  const label = (k: string) => (k === "all" ? "Hammasi" : data.strategies.find((st) => st.id === k)?.label ?? k);
  const rows = Object.entries(data.lossTypes ?? {})
    .filter(([, v]) => v.closed > 0)
    .sort((a, b) => (a[0] === "all" ? -1 : b[0] === "all" ? 1 : b[1].closed - a[1].closed));
  if (!rows.length) return null;
  const th = "px-3 py-2 text-right font-medium";
  return (
    <Panel title="Zarar turlari: qanday yutqazdik" bodyClassName="p-0">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">Har bir strategiya bo&apos;yicha zararli savdolar turi</caption>
          <thead className="border-b border-border text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 text-left font-medium">Strategiya</th>
              <th scope="col" className={th}>Yopildi</th>
              <th scope="col" className={th}>Yutuq</th>
              <th scope="col" className={th}>Darhol xato</th>
              <th scope="col" className={th}>Qaytarib berdi</th>
              <th scope="col" className={th}>Sekin zarar</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map(([k, v]) => (
              <tr key={k} className={k === "all" ? "font-medium" : undefined}>
                <th scope="row" className="px-3 py-2 text-left font-normal">{label(k)}</th>
                <td className="px-3 py-2 text-right tabular-nums">{v.closed}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {v.wins}
                  <span className="block text-xs text-muted-foreground">{signed(v.winR, 1, "R")}</span>
                </td>
                <LossCell b={v.instant} closed={v.closed} />
                <LossCell b={v.gave_back} closed={v.closed} />
                <LossCell b={v.slow} closed={v.closed} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
        Darhol xato = narx biz tomonga 0.3R ham yurmagan (yolg&apos;on break / reversal). Qaytarib berdi = ≥ 1R yurib, keyin stopga qaytgan.
        Sekin zarar = qolganlari. Kichik matn: jami R · fill&apos;dan yopilishgacha median vaqt.
      </p>
    </Panel>
  );
}

function FactorStatsPanel({ data }: { data: EngineStatsResponse }) {
  if (!data.factorStats.length) return null;
  return (
    <Panel title="Faktorlar: bor vs yo'q" bodyClassName="p-0">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">Har bir ma&apos;lumot faktori bor va yo&apos;q signallar natijasi</caption>
          <SummaryHead first="Faktor" extra="Farq (R)" />
          <tbody className="divide-y divide-border">
            {data.factorStats.flatMap((f) => [
              <SummaryRow key={`${f.factor}-y`} name={`${f.factor} · bor`} s={f.with} extra={f.edgeR === null ? "kam" : signed(f.edgeR, 2, "R")} />,
              <SummaryRow key={`${f.factor}-n`} name={`${f.factor} · yo'q`} s={f.without} extra="" />,
            ])}
          </tbody>
        </table>
      </div>
      <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
        Farq = o&apos;rtacha R (faktor bor) − o&apos;rtacha R (yo&apos;q). Ikki tomonda kamida 10 ta yopilgan savdo kerak. Musbat = manba foydali.
      </p>
    </Panel>
  );
}

export function EngineView() {
  const [days, setDays] = useState<"7" | "30" | "90">("30");
  const [showFiltered, setShowFiltered] = useState<"sent" | "all">("sent");
  const stats = useEngineStats(Number(days));
  const signals = useEngineSignals(showFiltered === "all");
  const run = useRunEngine();
  const data = stats.data;

  const onRun = () =>
    run.mutate(undefined, {
      onSuccess: (r) =>
        toast.success(
          `${r.evaluated} coin · ${r.rawSignals} xom signal · ${r.sent} yuborildi${r.updated ? ` · ${r.updated} yangilandi` : ""} (${(r.tookMs / 1000).toFixed(0)}s)`,
        ),
      onError: (e) => toast.error(e instanceof ApiError ? e.message : "Engine xatosi"),
    });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Engine v2</h1>
          <p className="text-sm text-muted-foreground">
            {data ? data.strategies.length : 5} ta mustaqil strategiya (OR) · konfluens bahosi A/B/C · anti-late filtr — natija R da, xarajatlar ayirilgan
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentToggle value={days} onChange={setDays} options={[...DAY_OPTIONS]} label="Davr" />
          <Button size="sm" onClick={onRun} disabled={run.isPending}>
            {run.isPending ? <Loader2 className="animate-spin" /> : <Play />}
            Hozir ishga tushirish
          </Button>
        </div>
      </div>

      {data && !(data.telegram.configured && data.telegram.enabled) && (
        <div className="flex items-start gap-3 rounded-md border border-warn/30 bg-warn/10 px-3 py-2.5 text-sm">
          <BellOff className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
          <p>
            Engine v2 Telegramga yubormaydi ({data.telegram.configured ? "ENGINE_TELEGRAM_ENABLED=false" : "Telegram sozlanmagan"}) —
            signallar shu yerda saqlanadi va natijalari kuzatiladi.{" "}
            <Link href="/settings" className="font-medium text-warn underline underline-offset-2">
              Sozlash
            </Link>
          </p>
        </div>
      )}

      <Panel bodyClassName="grid grid-cols-2 gap-5 lg:grid-cols-5">
        {data ? (
          <>
            <Metric label="Win rate" value={data.stats.overall.closed ? `${data.stats.overall.winRate.toFixed(0)}%` : "—"} hint={`${data.stats.overall.wins}W · ${data.stats.overall.losses}L`} />
            <Metric label="Jami natija" value={signed(data.stats.overall.totalR, 2, "R")} tone={data.stats.overall.totalR >= 0 ? "long" : "short"} />
            <Metric label="Profit factor" value={data.stats.overall.closed ? pf(data.stats.overall.profitFactor) : "—"} hint={`max DD ${num(data.stats.overall.maxDrawdownR, 1)}R`} />
            <Metric label="Ochiq / kutilmoqda" value={data.stats.overall.open} tone={data.stats.overall.open ? "warn" : undefined} />
            <Metric label="WATCH" value={data.watches.total} hint={`${data.watches.upgraded} ta ENTRY ga o'tdi`} />
          </>
        ) : (
          Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-14" />)
        )}
      </Panel>

      <Panel title="Strategiyalar" bodyClassName="p-0">
        {data ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Strategiyalar bo&apos;yicha natija</caption>
              <SummaryHead first="Strategiya" extra="Filtrlangan" />
              <tbody className="divide-y divide-border">
                {data.strategies.map((st) => {
                  const f = data.filtered[st.id] ?? {};
                  const filteredText = Object.entries(f)
                    .map(([k, v]) => `${FILTER_LABEL[k] ?? k} ${v}`)
                    .join(" · ");
                  return (
                    <SummaryRow
                      key={st.id}
                      name={
                        <span className="inline-flex items-center gap-2">
                          <StrategyName label={st.label} isNew={st.isNew} />
                          {!st.enabled && <Tag tone="muted">o&apos;chiq</Tag>}
                        </span>
                      }
                      s={data.stats.byStrategy[st.id]}
                      extra={filteredText || "—"}
                    />
                  );
                })}
              </tbody>
            </table>
            <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
              Konfluens signali unga qo&apos;shilgan har bir strategiyaga hisoblanadi. Filtrlangan = yuborilmagan (kech, R:R, qarama-qarshi, limit).
            </p>
          </div>
        ) : (
          <div className="space-y-2 p-4">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-8" />)}</div>
        )}
      </Panel>

      {data && <StrategyTogglesPanel data={data} />}
      {data && <AgreementPanel data={data} />}
      <MarketPanel />
      <RsWatchlistPanel />
      <ProvidersPanel />
      <OrderBookPanel />
      <PositioningPanel />
      {data && <LossTypesPanel data={data} />}
      {data && <FactorStatsPanel data={data} />}

      {data && (
        <div className="grid gap-5 lg:grid-cols-2">
          <Panel title="Rejim bo'yicha" bodyClassName="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">Strategiya va bozor rejimi bo&apos;yicha</caption>
                <SummaryHead first="Strategiya · rejim" />
                <tbody className="divide-y divide-border">
                  {Object.entries(data.stats.byStrategyRegime).flatMap(([st, regimes]) =>
                    Object.entries(regimes).map(([regime, s]) => (
                      <SummaryRow key={`${st}-${regime}`} name={`${STRATEGY_LABEL[st as EngineStrategyId] ?? st} · ${regime}`} s={s} />
                    )),
                  )}
                </tbody>
              </table>
            </div>
          </Panel>
          <Panel title="Baho bo'yicha" bodyClassName="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">Konfluens bahosi bo&apos;yicha</caption>
                <SummaryHead first="Baho" />
                <tbody className="divide-y divide-border">
                  {(["A", "B", "C"] as const).map((g) => (
                    <SummaryRow key={g} name={`Grade ${g}`} s={data.stats.byGrade[g]} />
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </div>
      )}

      <Panel
        title="So'nggi signallar"
        action={
          <SegmentToggle
            value={showFiltered}
            onChange={setShowFiltered}
            options={[
              { value: "sent", label: "Yuborilgan" },
              { value: "all", label: "Hammasi" },
            ]}
            label="Ko'rinish"
          />
        }
        bodyClassName="p-0"
      >
        {signals.isLoading ? (
          <div className="space-y-2 p-4">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-9" />)}</div>
        ) : signals.data && signals.data.signals.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Engine v2 signallari</caption>
              <thead className="border-b border-border text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Vaqt</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Coin</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Yo&apos;nalish</th>
                  <th scope="col" className="hidden px-3 py-2 text-left font-medium md:table-cell">Strategiyalar</th>
                  <th scope="col" className="hidden px-3 py-2 text-right font-medium lg:table-cell">Zona</th>
                  <th scope="col" className="hidden px-3 py-2 text-right font-medium lg:table-cell">Stop</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Holat</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Natija</th>
                  <th scope="col" className="hidden px-3 py-2 text-center font-medium sm:table-cell">TG</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {signals.data.signals.map((s) => {
                  const meta = STATUS_LABEL[s.status] ?? { label: s.status, tone: "muted" as const };
                  return (
                    <tr key={s.id} className="hover:bg-muted/40" title={[s.note, ...s.reasons].filter(Boolean).join(" · ")}>
                      <td className="num px-3 py-2.5 whitespace-nowrap text-muted-foreground">{formatDate(s.createdAt)}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <Link href={`/coin/${s.symbol}?market=futures`} className="font-medium hover:text-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                          {pairLabel(s.symbol)}
                        </Link>
                        <span className="ml-1.5 text-xs text-muted-foreground">{s.kind === "watch" ? "WATCH" : `Grade ${s.grade}`}</span>
                      </td>
                      <td className="px-3 py-2.5"><SideTag side={s.direction} /></td>
                      <td className="hidden px-3 py-2.5 text-xs md:table-cell">{s.strategies.map((x) => `${data?.strategies.find((st) => st.id === x)?.isNew ? "🆕 " : ""}${STRATEGY_LABEL[x] ?? x}`).join(" + ")}</td>
                      <td className="num hidden px-3 py-2.5 text-right whitespace-nowrap lg:table-cell">
                        {formatPrice(s.entryZoneLow)} – {formatPrice(s.entryZoneHigh)}
                      </td>
                      <td className="num hidden px-3 py-2.5 text-right text-short lg:table-cell">{s.stopLoss === null ? "—" : formatPrice(s.stopLoss)}</td>
                      <td className="px-3 py-2.5"><Tag tone={meta.tone}>{meta.label}</Tag></td>
                      <td className={cn("num px-3 py-2.5 text-right font-medium", s.netR === null ? "text-muted-foreground" : rTone(s.netR))}>
                        {s.netR === null ? "—" : signed(s.netR, 2, "R")}
                      </td>
                      <td className="hidden px-3 py-2.5 text-center sm:table-cell">
                        {s.telegramSent ? <Check className="mx-auto size-4 text-long" aria-label="Telegramga yuborilgan" /> : <span className="text-muted-foreground" aria-label="Yuborilmagan">—</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState icon={<Cpu className="size-4" />} title="Hali engine signali yo'q">
            cron-job.org <code>/api/engine/run</code> ni har daqiqada chaqirganda signallar shu yerda paydo bo&apos;ladi.
          </EmptyState>
        )}
      </Panel>
    </div>
  );
}
