"use client";

import { BellOff, Droplets, ExternalLink, Loader2, Play } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useDexSignals, useDexStats, useRunDex } from "@/hooks/useDex";
import { ApiError, type DexSafetyRecord, type DexSignalRecord, type DexStatus, type DexStrategyId, type DexStrategyStats } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { signed } from "@/lib/fq";
import { cn } from "@/lib/utils";
import { EmptyState, Metric, Panel, SegmentToggle, Tag } from "./primitives";

const STRATEGY_LABEL: Record<DexStrategyId, string> = {
  new_launch: "New Launch",
  trend_momentum: "Trend Momentum",
  first_pullback: "First Pullback",
  migration: "Migration Flush",
  accumulation: "Accumulation",
};

const STATUS: Record<DexStatus, { label: string; tone: "long" | "short" | "warn" | "muted" }> = {
  pending: { label: "Zona kutilmoqda", tone: "muted" },
  expired: { label: "Bekor (zona kelmadi)", tone: "muted" },
  open: { label: "Ochiq", tone: "warn" },
  tp1: { label: "TP1 ✓ · trailing", tone: "long" },
  tp2: { label: "TP2", tone: "long" },
  trail: { label: "Trailing ✓", tone: "long" },
  sl: { label: "Stop", tone: "short" },
  be: { label: "BE", tone: "muted" },
  timeout: { label: "Vaqt tugadi", tone: "muted" },
  rug: { label: "RUG", tone: "short" },
};

const SAFETY: Record<DexSafetyRecord["level"], { label: string; tone: "long" | "warn" | "short" }> = {
  green: { label: "Toza", tone: "long" },
  yellow: { label: "Ehtiyot", tone: "warn" },
  red: { label: "Xavfli", tone: "short" },
};

const DAY_OPTIONS = [
  { value: "7", label: "7 kun" },
  { value: "30", label: "30 kun" },
  { value: "90", label: "90 kun" },
] as const;

const tone = (x: number) => (x > 0 ? "text-long" : x < 0 ? "text-short" : "text-muted-foreground");

function tokenPrice(x: number | null): string {
  if (x === null || !Number.isFinite(x) || x <= 0) return "—";
  return x >= 1 ? `$${x.toFixed(4)}` : `$${x.toPrecision(4)}`;
}

function usdShort(x: number): string {
  if (x >= 1e6) return `$${(x / 1e6).toFixed(1)}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(0)}k`;
  return `$${x.toFixed(0)}`;
}

function StatsRow({ name, s }: { name: string; s: DexStrategyStats }) {
  const has = s.closed > 0;
  return (
    <tr className="hover:bg-muted/40">
      <th scope="row" className="px-3 py-2 text-left font-medium whitespace-nowrap">{name}</th>
      <td className="num px-3 py-2 text-right">{s.signals}</td>
      <td className="num px-3 py-2 text-right">{s.open}</td>
      <td className="num px-3 py-2 text-right">{has ? `${s.winRate.toFixed(0)}%` : "—"}</td>
      <td className={cn("num px-3 py-2 text-right font-medium", tone(s.avgPct))}>{has ? signed(s.avgPct, 1) : "—"}</td>
      <td className={cn("num hidden px-3 py-2 text-right sm:table-cell", tone(s.avgR))}>{has ? signed(s.avgR, 2, "R") : "—"}</td>
      <td className={cn("num hidden px-3 py-2 text-right md:table-cell", tone(s.totalR))}>{has ? signed(s.totalR, 1, "R") : "—"}</td>
      <td className="num hidden px-3 py-2 text-right md:table-cell">{s.rugs}</td>
    </tr>
  );
}

function SignalRow({ s }: { s: DexSignalRecord }) {
  const st = STATUS[s.status];
  const live = s.resultPct ?? (s.status !== "pending" && s.status !== "expired" && s.lastPrice ? s.realizedPct + (s.status === "tp1" ? 0.5 : 1) * ((s.lastPrice - s.entry) / s.entry) * 100 : null);
  const closed = s.resultPct !== null;
  return (
    <tr className="align-top hover:bg-muted/40">
      <td className="px-3 py-2">
        <a href={s.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-semibold hover:underline">
          ${s.symbol}
          <ExternalLink className="size-3 text-muted-foreground" aria-hidden />
        </a>
        <p className="max-w-[16rem] truncate text-xs text-muted-foreground" title={[...(s.notes ?? []), ...s.reasons].join("\n")}>
          {(s.notes?.length ? s.notes : s.reasons).join(" · ")}
        </p>
      </td>
      <td className="hidden px-3 py-2 text-xs whitespace-nowrap md:table-cell">{STRATEGY_LABEL[s.strategy]}</td>
      <td className="px-3 py-2">
        <Tag tone={st.tone}>{st.label}</Tag>
      </td>
      <td className="num hidden px-3 py-2 text-right sm:table-cell">
        {s.status === "pending" && s.zoneLow !== null && s.zoneHigh !== null ? (
          <span title="Kirish zonasi">
            {tokenPrice(s.zoneLow)}–{tokenPrice(s.zoneHigh)}
          </span>
        ) : (
          tokenPrice(s.entry)
        )}
        <p className="text-xs text-muted-foreground">
          {s.entryMode === "zone" ? "zona" : "hozir"} · SL {s.riskPct ? `−${s.riskPct.toFixed(0)}%` : "—"} · liq {usdShort(s.entryLiquidityUsd)}
        </p>
      </td>
      <td className="num hidden px-3 py-2 text-right lg:table-cell">{tokenPrice(s.lastPrice)}</td>
      <td className={cn("num px-3 py-2 text-right font-medium", live === null ? "" : tone(live))}>
        {live === null ? "—" : signed(live, 1)}
        {closed && s.resultR !== null && <p className="text-xs">{signed(s.resultR, 2, "R")}</p>}
        {!closed && s.status !== "expired" && <p className="text-xs text-muted-foreground">{s.status === "pending" ? "kutilmoqda" : "jonli"}</p>}
      </td>
      <td className="num hidden px-3 py-2 text-right text-xs lg:table-cell">
        <span className="text-long">{signed(s.maxUpPct, 0)}</span> / <span className="text-short">{signed(s.maxDownPct, 0)}</span>
      </td>
      <td className="hidden px-3 py-2 xl:table-cell">
        {s.safety ? (
          <span title={`LP ${s.safety.lpLockedPct?.toFixed(0) ?? "?"}% · top10 ${s.safety.top10Pct?.toFixed(0) ?? "?"}%${s.safety.warnings.length ? ` · ${s.safety.warnings.join(", ")}` : ""}`}>
            <Tag tone={SAFETY[s.safety.level].tone}>{SAFETY[s.safety.level].label}</Tag>
          </span>
        ) : (
          "—"
        )}
      </td>
      <td className="hidden px-3 py-2 text-right text-xs whitespace-nowrap text-muted-foreground sm:table-cell">{formatDate(s.createdAt)}</td>
    </tr>
  );
}

export function DexView() {
  const [days, setDays] = useState<"7" | "30" | "90">("30");
  const stats = useDexStats(Number(days));
  const signals = useDexSignals();
  const run = useRunDex();
  const data = stats.data;

  const onRun = () =>
    run.mutate(undefined, {
      onSuccess: (r) =>
        toast.success(
          `${r.candidates} token · ${r.setups} setup · ${r.sent} yuborildi${r.updated ? ` · ${r.updated} yangilandi` : ""} (${(r.tookMs / 1000).toFixed(1)}s)`,
        ),
      onError: (e) => toast.error(e instanceof ApiError ? e.message : "DEX skaner xatosi"),
    });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">DEX · Solana</h1>
          <p className="text-sm text-muted-foreground">
            DexScreener + GeckoTerminal skaneri · RugCheck filtri · grafik tahlili (zona, swing low stop, oldingi cho&apos;qqi TP) · paper trade
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentToggle value={days} onChange={setDays} options={[...DAY_OPTIONS]} label="Davr" />
          <Button size="sm" onClick={onRun} disabled={run.isPending}>
            {run.isPending ? <Loader2 className="animate-spin" /> : <Play />}
            Hozir skan qilish
          </Button>
        </div>
      </div>

      {data && (!data.enabled || !(data.telegram.configured && data.telegram.enabled)) && (
        <div className="flex items-start gap-3 rounded-md border border-warn/30 bg-warn/10 px-3 py-2.5 text-sm">
          <BellOff className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
          <p>
            {!data.enabled
              ? "DEX skaner o'chiq (DEX_SIGNALS_ENABLED=false)."
              : `Telegramga yuborilmaydi (${data.telegram.configured ? "DEX_TELEGRAM_ENABLED=false" : "Telegram sozlanmagan"}) — signallar shu yerda kuzatiladi.`}
          </p>
        </div>
      )}

      <Panel bodyClassName="grid grid-cols-2 gap-5 lg:grid-cols-5">
        {data ? (
          <>
            <Metric label="Win rate" value={data.overall.closed ? `${data.overall.winRate.toFixed(0)}%` : "—"} hint={`${data.overall.wins}W · ${data.overall.losses}L`} />
            <Metric label="O'rtacha natija" value={data.overall.closed ? signed(data.overall.avgPct, 1) : "—"} tone={data.overall.avgPct >= 0 ? "long" : "short"} hint={data.overall.closed ? signed(data.overall.avgR, 2, "R") : undefined} />
            <Metric label="Jami R" value={signed(data.overall.totalR, 1, "R")} tone={data.overall.totalR >= 0 ? "long" : "short"} />
            <Metric label="Ochiq" value={data.overall.open} tone={data.overall.open ? "warn" : undefined} />
            <Metric label="RUG" value={data.overall.rugs} tone={data.overall.rugs ? "short" : undefined} hint={data.overall.bestPct !== null ? `eng yaxshi ${signed(data.overall.bestPct, 0)}` : undefined} />
          </>
        ) : (
          Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-14" />)
        )}
      </Panel>

      <Panel title="Strategiyalar" bodyClassName="p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-border text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 text-left font-medium">Strategiya</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Signal</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Ochiq</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Win</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">O&apos;rt. %</th>
                <th scope="col" className="hidden px-3 py-2 text-right font-medium sm:table-cell">O&apos;rt. R</th>
                <th scope="col" className="hidden px-3 py-2 text-right font-medium md:table-cell">Jami R</th>
                <th scope="col" className="hidden px-3 py-2 text-right font-medium md:table-cell">RUG</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {data ? (
                (Object.keys(STRATEGY_LABEL) as DexStrategyId[]).map((id) => <StatsRow key={id} name={STRATEGY_LABEL[id]} s={data.byStrategy[id]} />)
              ) : (
                <tr>
                  <td colSpan={8} className="p-3">
                    <Skeleton className="h-16" />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title="Signallar (paper trade)" bodyClassName="p-0">
        {signals.data && signals.data.signals.length === 0 ? (
          <EmptyState icon={<Droplets className="size-5" />} title="Hali DEX signal yo'q">
            Skaner har daqiqada ishlaydi. Filtrlar qattiq — rug xavfi past va hajmi kuchli tokenlargina o&apos;tadi.
          </EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-border text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Token</th>
                  <th scope="col" className="hidden px-3 py-2 text-left font-medium md:table-cell">Strategiya</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Holat</th>
                  <th scope="col" className="hidden px-3 py-2 text-right font-medium sm:table-cell">Kirish</th>
                  <th scope="col" className="hidden px-3 py-2 text-right font-medium lg:table-cell">Hozir</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Natija</th>
                  <th scope="col" className="hidden px-3 py-2 text-right font-medium lg:table-cell">Max ↑ / ↓</th>
                  <th scope="col" className="hidden px-3 py-2 text-left font-medium xl:table-cell">Xavfsizlik</th>
                  <th scope="col" className="hidden px-3 py-2 text-right font-medium sm:table-cell">Vaqt</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {signals.data ? (
                  signals.data.signals.map((s) => <SignalRow key={s._id} s={s} />)
                ) : (
                  <tr>
                    <td colSpan={9} className="p-3">
                      <Skeleton className="h-24" />
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
