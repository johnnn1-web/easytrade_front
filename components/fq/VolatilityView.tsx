"use client";

import { Flame } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { useVolatileCoins } from "@/hooks/useMarket";
import { ApiError, type VolatileCoin } from "@/lib/api";
import { formatPrice } from "@/lib/format";
import { pairLabel, signed } from "@/lib/fq";
import { cn } from "@/lib/utils";
import { EmptyState, Metric, Panel, SegmentToggle, Tag, TrendIcon } from "./primitives";

type SortKey = "atrDaily" | "activity" | "change24h" | "quoteVolume";

const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: "atrDaily", label: "Volatillik" },
  { value: "activity", label: "Bugun faol" },
  { value: "change24h", label: "24s harakat" },
  { value: "quoteVolume", label: "Hajm" },
];

const tone = (x: number) => (x > 0 ? "text-long" : x < 0 ? "text-short" : "text-muted-foreground");

function compactUsd(v: number): string {
  if (v >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(0)}M`;
  return `$${(v / 1e3).toFixed(0)}K`;
}

function level(atr: number): { label: string; tone: "short" | "warn" | "long" } {
  if (atr >= 12) return { label: "Juda yuqori", tone: "short" };
  if (atr >= 7) return { label: "Yuqori", tone: "warn" };
  return { label: "O'rtacha", tone: "long" };
}

function sortValue(c: VolatileCoin, key: SortKey): number {
  if (key === "change24h") return Math.abs(c.change24h);
  return c[key];
}

export function VolatilityView() {
  const [sortKey, setSortKey] = useState<SortKey>("atrDaily");
  const { data, isLoading, error } = useVolatileCoins(40);

  const rows = useMemo(
    () => [...(data?.coins ?? [])].sort((a, b) => sortValue(b, sortKey) - sortValue(a, sortKey)),
    [data, sortKey],
  );
  const avgAtr = rows.length ? rows.reduce((a, c) => a + c.atrDaily, 0) / rows.length : NaN;
  const hottest = [...rows].sort((a, b) => b.activity - a.activity)[0];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Volatil coinlar</h1>
          <p className="text-sm text-muted-foreground">
            Binance futures, 24 soatlik hajmi ≥ $20M. Kunlik ATR % bo&apos;yicha — qaysi coin kuniga qancha yuradi. Har 5 daqiqada yangilanadi.
          </p>
        </div>
        <SegmentToggle value={sortKey} onChange={setSortKey} options={SORT_OPTIONS} label="Saralash" />
      </div>

      {error && <p className="text-sm text-short">{error instanceof ApiError ? error.message : "Yuklashda xato"}</p>}

      {isLoading || !data ? (
        <div className="space-y-3">
          <Skeleton className="h-20" />
          <Skeleton className="h-96" />
        </div>
      ) : rows.length === 0 ? (
        <Panel>
          <EmptyState icon={<Flame className="size-5" aria-hidden />} title="Ma'lumot yo'q">
            Binance javob bermadi, birozdan keyin yangilang.
          </EmptyState>
        </Panel>
      ) : (
        <>
          <Panel>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Metric label="Coinlar" value={rows.length} hint="likvid, volatil" />
              <Metric label="O'rtacha kunlik ATR" value={`${avgAtr.toFixed(1)}%`} hint="ro'yxatdagilar" />
              <Metric
                label="Eng volatil"
                value={pairLabel(rows.reduce((a, c) => (c.atrDaily > a.atrDaily ? c : a)).symbol)}
                hint={`kuniga ~${Math.max(...rows.map((c) => c.atrDaily)).toFixed(1)}%`}
                tone="warn"
              />
              <Metric
                label="Bugun eng faol"
                value={hottest ? pairLabel(hottest.symbol) : "—"}
                hint={hottest ? `odatdagidan ${hottest.activity.toFixed(1)}×` : undefined}
                tone="long"
              />
            </div>
          </Panel>

          <Panel bodyClassName="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-border text-xs text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-3 py-2 text-left font-medium">Coin</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Narx</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Kunlik ATR</th>
                    <th scope="col" className="px-3 py-2 text-left font-medium">Daraja</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">24s</th>
                    <th scope="col" className="hidden px-3 py-2 text-right font-medium sm:table-cell">7 kun</th>
                    <th scope="col" className="hidden px-3 py-2 text-right font-medium md:table-cell">24s diapazon</th>
                    <th scope="col" className="hidden px-3 py-2 text-right font-medium md:table-cell" title="24 soatlik diapazon / kunlik ATR">Faollik</th>
                    <th scope="col" className="hidden px-3 py-2 text-right font-medium lg:table-cell">Hajm</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium" title="1% risk, SL = 1 kunlik ATR bo'lsa pozitsiya hajmi (kapitalga nisbatan)">
                      1% risk → hajm
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map((c) => {
                    const lv = level(c.atrDaily);
                    return (
                      <tr key={c.symbol} className="transition-colors hover:bg-muted/50">
                        <td className="px-3 py-2.5">
                          <Link
                            href={`/coin/${c.symbol}?market=futures`}
                            className="inline-flex items-center gap-1.5 font-medium hover:text-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          >
                            <TrendIcon trend={c.trend === "flat" ? "neutral" : c.trend} />
                            {pairLabel(c.symbol)}
                          </Link>
                        </td>
                        <td className="num px-3 py-2.5 text-right">{formatPrice(c.price)}</td>
                        <td className="num px-3 py-2.5 text-right font-semibold">{c.atrDaily.toFixed(1)}%</td>
                        <td className="px-3 py-2.5">
                          <Tag tone={lv.tone}>{lv.label}</Tag>
                        </td>
                        <td className={cn("num px-3 py-2.5 text-right", tone(c.change24h))}>{signed(c.change24h, 1)}</td>
                        <td className={cn("num hidden px-3 py-2.5 text-right sm:table-cell", tone(c.change7d))}>{signed(c.change7d, 1)}</td>
                        <td className="num hidden px-3 py-2.5 text-right md:table-cell">{c.range24h.toFixed(1)}%</td>
                        <td className={cn("num hidden px-3 py-2.5 text-right md:table-cell", c.activity >= 1.5 ? "text-warn" : "text-muted-foreground")}>
                          {c.activity.toFixed(1)}×
                        </td>
                        <td className="num hidden px-3 py-2.5 text-right text-muted-foreground lg:table-cell">{compactUsd(c.quoteVolume)}</td>
                        <td className="num px-3 py-2.5 text-right">{c.positionPct.toFixed(0)}%</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>

          <p className="text-xs text-muted-foreground">
            Volatil coin — katta foyda imkoniyati, lekin stop ham katta bo&apos;ladi. Pozitsiyani kichraytiring: &quot;1% risk → hajm&quot;
            ustuni SL = 1 kunlik ATR bo&apos;lganda kapitalning necha foizini ochish kerakligini ko&apos;rsatadi. &quot;Faollik&quot; 1.5× dan
            katta — bugun odatdagidan ko&apos;p yurmoqda. Yangilangan: {new Date(data.updatedAt).toLocaleTimeString()}.
          </p>
        </>
      )}
    </div>
  );
}
