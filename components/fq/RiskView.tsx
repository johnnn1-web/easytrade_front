"use client";

import { CalendarPlus, Loader2, ShieldAlert, ShieldCheck, ShieldOff, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useAddRiskEvent, useDeleteRiskEvent, useRiskOverview, useUpdateRiskFilters } from "@/hooks/useRisk";
import { ApiError, type RiskFilterId, type RiskOverview } from "@/lib/api";
import { formatDate, formatPrice } from "@/lib/format";
import { pairLabel, signed } from "@/lib/fq";
import { cn } from "@/lib/utils";
import { EmptyState, Metric, Panel, SegmentToggle, SideTag, Tag } from "./primitives";

const FILTERS: { id: RiskFilterId; label: string; hint: string }[] = [
  { id: "btcKillSwitch", label: "BTC kill-switch", hint: "BTC 15 daqiqada keskin tushsa/ko'tarilsa — long/short pauza" },
  { id: "extremeVol", label: "Ekstremal volatillik", hint: "BTC 1H ATR > 2× o'rtacha — faqat A baho" },
  { id: "correlation", label: "Korrelyatsiya", hint: "1H qaytim korrelyatsiyasi > 0.85 bo'lgan 2+ aktiv signal" },
  { id: "exposure", label: "Ekspozitsiya limiti", hint: "Bir yo'nalishda / jami aktiv signallar soni" },
  { id: "sector", label: "Sektor limiti", hint: "Bitta sektorda (AI, meme, L1…) aktiv signallar" },
  { id: "lossStreak", label: "Ketma-ket SL", hint: "N ta stop ketma-ket — vaqtinchalik pauza" },
  { id: "news", label: "Makro yangiliklar", hint: "CPI / FOMC / NFP atrofida pauza" },
];

const REASON_LABEL: Record<string, string> = {
  btc_dump: "BTC tushishi",
  btc_pump: "BTC ko'tarilishi",
  extreme_vol: "Ekstremal volatillik",
  correlated: "Korrelyatsiya",
  max_direction: "Yo'nalish limiti",
  max_total: "Jami limit",
  max_sector: "Sektor limiti",
  loss_streak: "Ketma-ket SL",
  dir_streak: "Yo'nalish tormozi",
  news: "Makro yangilik",
};

const STATUS_LABEL: Record<string, string> = {
  pending: "Zona kutilmoqda",
  open: "Ochiq",
  tp1: "TP1 ✓ · trailing",
  tp2: "TP2",
  be: "BE",
  trail: "Trailing stop",
  sl: "Stop",
  expired: "Expired",
  invalidated: "Invalidated",
  timeout: "Vaqt tugadi",
};

const DAY_OPTIONS = [
  { value: "7", label: "7 kun" },
  { value: "30", label: "30 kun" },
  { value: "90", label: "90 kun" },
] as const;

const hhmm = (t: number | string) => new Date(t).toISOString().slice(11, 16);
const rTone = (x: number) => (x > 0 ? "text-long" : x < 0 ? "text-short" : "text-muted-foreground");

function StatusBanner({ data }: { data: RiskOverview }) {
  const Icon = data.mode === "normal" ? ShieldCheck : data.mode === "disabled" ? ShieldOff : ShieldAlert;
  const tone = data.mode === "normal" ? "border-long/30 bg-long/10" : data.mode === "disabled" ? "border-border bg-muted" : "border-warn/30 bg-warn/10";
  const title =
    data.mode === "normal" ? "Normal — signallar cheklovsiz" : data.mode === "disabled" ? "Risk manager o'chiq (config: risk.enabled)" : data.mode === "paused" ? "Pauza" : "Cheklangan rejim";
  return (
    <div className={cn("rounded-md border px-4 py-3", tone)}>
      <div className="flex items-center gap-2 text-sm font-semibold">
        <Icon className="size-4" aria-hidden />
        {title}
      </div>
      {data.pauses.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm">
          {data.pauses.map((p) => (
            <li key={p.key} className="flex flex-wrap items-center gap-2">
              <Tag tone={p.allowGrades ? "warn" : "short"}>{p.label}</Tag>
              <span>
                {p.side === "all" ? (p.allowGrades ? `faqat ${p.allowGrades.join("/")} baho` : "barcha yangi signallar") : `yangi ${p.side.toUpperCase()} signallar`}
                {" — "}
                {p.reason}
              </span>
              <span className="text-muted-foreground">{p.until ? `${hhmm(p.until)} UTC gacha` : "shart saqlanguncha"}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FiltersPanel({ data }: { data: RiskOverview }) {
  const update = useUpdateRiskFilters();
  const toggle = (id: RiskFilterId) =>
    update.mutate(
      { [id]: !data.filters[id] },
      {
        onSuccess: () => toast.success("Saqlandi — keyingi cron ishga tushishida qo'llanadi"),
        onError: (e) => toast.error(e instanceof ApiError ? e.message : "Xato"),
      },
    );
  return (
    <Panel title="Filtrlar (admin)" bodyClassName="grid gap-2 sm:grid-cols-2">
      {FILTERS.map((f) => {
        const on = data.filters[f.id];
        return (
          <label key={f.id} className="flex cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2 hover:bg-muted/40">
            <input type="checkbox" className="mt-1 size-4 accent-primary" checked={on} disabled={update.isPending} onChange={() => toggle(f.id)} />
            <span className="min-w-0">
              <span className="block text-sm font-medium">{f.label}</span>
              <span className="block text-xs text-muted-foreground">{f.hint}</span>
            </span>
          </label>
        );
      })}
    </Panel>
  );
}

function ActivePanel({ data }: { data: RiskOverview }) {
  return (
    <Panel title={`Aktiv signallar (${data.active.length}/${data.limits.maxTotal})`} bodyClassName="p-0">
      {data.active.length === 0 ? (
        <div className="p-4">
          <EmptyState icon={<ShieldCheck className="size-5" />} title="Aktiv signal yo'q" />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-3 py-2 text-left font-medium">Coin</th>
                <th className="px-3 py-2 text-left font-medium">Holat</th>
                <th className="px-3 py-2 text-right font-medium">Kirish</th>
                <th className="px-3 py-2 text-right font-medium">Joriy stop</th>
                <th className="hidden px-3 py-2 text-right font-medium sm:table-cell">TP1 / TP2</th>
                <th className="hidden px-3 py-2 text-right font-medium md:table-cell">MFE</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {data.active.map((a) => {
                const moved = a.currentStop !== null && a.stopLoss !== null && a.currentStop !== a.stopLoss;
                return (
                  <tr key={a.id}>
                    <td className="px-3 py-2">
                      <span className="inline-flex items-center gap-2 font-medium">
                        {pairLabel(a.symbol)} <SideTag side={a.direction} /> <Tag tone="muted">{a.grade}</Tag>
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <Tag tone={a.status === "tp1" ? "long" : a.status === "open" ? "warn" : "muted"}>{STATUS_LABEL[a.status] ?? a.status}</Tag>
                    </td>
                    <td className="num px-3 py-2 text-right">
                      {a.fillPrice !== null ? formatPrice(a.fillPrice) : `${formatPrice(a.entryZoneLow)}–${formatPrice(a.entryZoneHigh)}`}
                    </td>
                    <td className={cn("num px-3 py-2 text-right", moved && "text-long")}>
                      {a.currentStop !== null ? formatPrice(a.currentStop) : "—"}
                      {moved && <span className="ml-1 text-xs">↑</span>}
                    </td>
                    <td className="num hidden px-3 py-2 text-right sm:table-cell">
                      <span className={cn(a.tp1Hit && "text-long line-through")}>{a.tp1 !== null ? formatPrice(a.tp1) : "—"}</span>
                      {" / "}
                      {a.tp2 !== null ? formatPrice(a.tp2) : "—"}
                    </td>
                    <td className="num hidden px-3 py-2 text-right md:table-cell">{signed(a.mfeR, 2, "R")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function BlockedPanel({ data }: { data: RiskOverview }) {
  return (
    <Panel title={`Bugun bloklangan (${data.blockedToday.length})`} bodyClassName="p-0">
      {data.blockedToday.length === 0 ? (
        <div className="p-4">
          <EmptyState icon={<ShieldCheck className="size-5" />} title="Bugun bloklangan signal yo'q" />
        </div>
      ) : (
        <ul className="divide-y divide-border text-sm">
          {data.blockedToday.map((b) => (
            <li key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
              <span className="num text-xs text-muted-foreground">{hhmm(b.createdAt)}</span>
              <span className="inline-flex items-center gap-2 font-medium">
                {pairLabel(b.symbol)} <SideTag side={b.direction} /> <Tag tone="muted">{b.kind === "watch" ? "WATCH" : b.grade}</Tag>
              </span>
              <Tag tone="warn">{REASON_LABEL[b.reason] ?? b.reason}</Tag>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={b.note ?? undefined}>
                {b.note}
              </span>
              <span className={cn("num text-xs", b.shadowNetR !== null ? rTone(b.shadowNetR) : "text-muted-foreground")}>
                {b.shadowNetR !== null ? `bo'lardi ${signed(b.shadowNetR, 2, "R")}` : b.shadowStatus ? (STATUS_LABEL[b.shadowStatus] ?? b.shadowStatus) : "—"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function FilterStatsPanel({ data, days }: { data: RiskOverview; days: string }) {
  return (
    <Panel title={`Filtr samaradorligi (${days} kun)`} bodyClassName="p-0">
      {data.filterStats.length === 0 ? (
        <div className="p-4">
          <EmptyState icon={<ShieldCheck className="size-5" />} title="Hali bloklangan signal yo'q" />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="px-4 py-2 text-left text-xs text-muted-foreground">
              Bloklangan signallar fonda simulyatsiya qilinadi. Manfiy &quot;bo&apos;lardi R&quot; = filtr zararni oldini oldi (foydali).
            </caption>
            <thead className="text-xs text-muted-foreground">
              <tr className="border-y border-border">
                <th className="px-3 py-2 text-left font-medium">Filtr</th>
                <th className="px-3 py-2 text-right font-medium">Bloklandi</th>
                <th className="px-3 py-2 text-right font-medium">Yopildi</th>
                <th className="hidden px-3 py-2 text-right font-medium sm:table-cell">Win</th>
                <th className="px-3 py-2 text-right font-medium">Bo&apos;lardi R</th>
                <th className="px-3 py-2 text-right font-medium">Xulosa</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {data.filterStats.map((s) => (
                <tr key={s.reason}>
                  <th scope="row" className="px-3 py-2 text-left font-medium">
                    {REASON_LABEL[s.reason] ?? s.reason}
                  </th>
                  <td className="num px-3 py-2 text-right">{s.blocked}</td>
                  <td className="num px-3 py-2 text-right">{s.simulated}</td>
                  <td className="num hidden px-3 py-2 text-right sm:table-cell">{s.simulated ? `${Math.round((s.wins / s.simulated) * 100)}%` : "—"}</td>
                  <td className={cn("num px-3 py-2 text-right font-medium", rTone(s.totalR))}>{s.simulated ? signed(s.totalR, 1, "R") : "—"}</td>
                  <td className="px-3 py-2 text-right">
                    <Tag tone={s.verdict === "helps" ? "long" : s.verdict === "hurts" ? "short" : "muted"}>
                      {s.verdict === "helps" ? "foydali" : s.verdict === "hurts" ? "zararli" : "kam ma'lumot"}
                    </Tag>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function EventsPanel({ data }: { data: RiskOverview }) {
  const add = useAddRiskEvent();
  const remove = useDeleteRiskEvent();
  const [title, setTitle] = useState("");
  const [time, setTime] = useState("");

  const onAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !time) return;
    add.mutate(
      { title: title.trim(), time: new Date(`${time}Z`).toISOString() },
      {
        onSuccess: () => {
          setTitle("");
          setTime("");
          toast.success("Hodisa qo'shildi");
        },
        onError: (err) => toast.error(err instanceof ApiError ? err.message : "Xato"),
      },
    );
  };

  return (
    <Panel
      title="Makro hodisalar (UTC)"
      action={
        <span className="text-xs text-muted-foreground">
          ±{data.limits.newsBeforeMin}/{data.limits.newsAfterMin} daq pauza
          {data.feed.enabled && (data.feed.error ? ` · feed xato: ${data.feed.error}` : data.feed.fetchedAt ? ` · feed ${formatDate(data.feed.fetchedAt)}` : "")}
        </span>
      }
      bodyClassName="space-y-3"
    >
      <form onSubmit={onAdd} className="flex flex-wrap items-center gap-2">
        <Input className="w-48" placeholder="Masalan: US CPI" value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Hodisa nomi" />
        <Input className="w-56" type="datetime-local" value={time} onChange={(e) => setTime(e.target.value)} aria-label="Vaqt (UTC)" />
        <Button size="sm" type="submit" disabled={add.isPending || !title.trim() || !time}>
          {add.isPending ? <Loader2 className="animate-spin" /> : <CalendarPlus />}
          Qo&apos;shish
        </Button>
      </form>
      {data.events.length === 0 ? (
        <EmptyState icon={<ShieldCheck className="size-5" />} title="Yaqin 14 kunda hodisa yo'q" />
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {data.events.map((ev) => (
            <li key={ev.id} className="flex items-center gap-3 px-3 py-2">
              <span className="num w-36 shrink-0 text-xs text-muted-foreground">{ev.time.slice(0, 16).replace("T", " ")}</span>
              <span className="min-w-0 flex-1 truncate font-medium" title={ev.note ?? undefined}>
                {ev.title}
              </span>
              <Tag tone="muted">{ev.source === "manual" ? "qo'lda" : ev.source === "file" ? "events.json" : "feed"}</Tag>
              {ev.editable && (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="O'chirish"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(ev.id, { onError: (err) => toast.error(err instanceof ApiError ? err.message : "Xato") })}
                >
                  <Trash2 />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function RiskView() {
  const [days, setDays] = useState<"7" | "30" | "90">("30");
  const { data, isLoading, error } = useRiskOverview(Number(days));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Risk</h1>
          <p className="text-sm text-muted-foreground">
            Strategiyalar → konfluens → anti-late → <b>risk manager</b> → Telegram. Bloklanganlar sababi bilan saqlanadi.
          </p>
        </div>
        <SegmentToggle value={days} onChange={setDays} options={[...DAY_OPTIONS]} label="Davr" />
      </div>

      {error && <p className="text-sm text-short">{error instanceof ApiError ? error.message : "Yuklashda xato"}</p>}
      {isLoading || !data ? (
        <div className="space-y-3">
          <Skeleton className="h-16" />
          <Skeleton className="h-40" />
        </div>
      ) : (
        <>
          <StatusBanner data={data} />
          <Panel bodyClassName="grid grid-cols-2 gap-5 lg:grid-cols-4">
            <Metric label="Bugun yopilgan" value={signed(data.todayR, 2, "R")} tone={data.todayR >= 0 ? "long" : "short"} />
            <Metric
              label="Aktiv"
              value={`${data.active.length}/${data.limits.maxTotal}`}
              hint={`long ${data.active.filter((a) => a.direction === "long").length} · short ${data.active.filter((a) => a.direction === "short").length} (max ${data.limits.maxSameDirection})`}
            />
            <Metric label="BTC ATR / o'rtacha" value={data.btcAtrRatio !== null ? `${data.btcAtrRatio.toFixed(2)}×` : "—"} tone={data.btcAtrRatio !== null && data.btcAtrRatio > 2 ? "warn" : undefined} />
            <Metric label="Bugun bloklangan" value={data.blockedToday.length} hint={data.updatedAt ? `yangilandi ${formatDate(data.updatedAt)}` : undefined} />
          </Panel>
          <ActivePanel data={data} />
          <div className="grid gap-5 xl:grid-cols-2">
            <BlockedPanel data={data} />
            <FilterStatsPanel data={data} days={days} />
          </div>
          <FiltersPanel data={data} />
          <EventsPanel data={data} />
        </>
      )}
    </div>
  );
}
