/**
 * R29 — runtime widget analitik: savepoint per widget + pembangun grafik bertipe.
 *
 * Semua nilai berasal dari kueri nyata; pembangun di sini hanya memformat hasil kueri.
 */
import { sql, type SQL } from "drizzle-orm";
import type { Tx } from "../core";
import {
  n,
  moneyStr,
  type AnalyticsChart,
  type AnalyticsCtx,
  type ChartPoint,
  type ChartSeries,
} from "./types";

export type R = Record<string, unknown>;

export type Q = {
  tx: Tx;
  ctx: AnalyticsCtx;
  scope: string;
  ws: string;
  biz: string;
  owner: string;
  from: string;
  to: string;
  prevFrom: string;
  prevTo: string;
  today: string;
  tz: string;
  currency: string;
  span: number;
  /** Label bucket untuk rentang terpilih (harian ≤62 hari, bulanan selebihnya). */
  labels: string[];
  /** Pola `to_char` yang cocok dengan `labels`. */
  pattern: string;
  /** 12 bulan terakhir (termasuk bulan `to`). */
  months12: string[];
};

export async function rows(tx: Tx, q: SQL): Promise<R[]> {
  return (await tx.execute(q)).rows as R[];
}

export async function one(tx: Tx, q: SQL): Promise<R> {
  return ((await tx.execute(q)).rows[0] as R | undefined) ?? {};
}

/**
 * Jalankan satu widget di SAVEPOINT: kegagalan widget tidak membatalkan transaksi
 * permintaan. Detail hanya ke log server; klien menerima kode aman.
 */
export async function widget<T>(tx: Tx, name: string, fn: () => Promise<T>): Promise<T | null> {
  const sp = `sp_${name.replace(/[^a-z0-9_]/gi, "_")}`;
  await tx.execute(sql.raw(`savepoint ${sp}`));
  try {
    const out = await fn();
    await tx.execute(sql.raw(`release savepoint ${sp}`));
    return out;
  } catch (err) {
    console.error("[analytics.widget]", name, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    await tx.execute(sql.raw(`rollback to savepoint ${sp}`)).catch(() => {});
    return null;
  }
}

export const moneyFmt = (currency: string) => (v: unknown) => moneyStr(v, currency);
export const countFmt = () => (v: unknown) => new Intl.NumberFormat("id-ID").format(n(v));
export const pctFmt = () => (v: unknown) => `${Math.round(n(v) * 10) / 10}%`;

export function fill(
  labels: string[],
  rs: R[],
  key: string,
  fmt: (v: unknown) => string,
): ChartPoint[] {
  const map = new Map(rs.map((row) => [String(row.label), row[key]]));
  return labels.map((label) => {
    const raw = map.get(label) ?? 0;
    return { label, value: n(raw), formatted: fmt(raw) };
  });
}

export const series = (id: string, label: string, points: ChartPoint[], colorVar?: string): ChartSeries => ({
  id,
  label,
  ...(colorVar ? { colorVar } : {}),
  points,
});

export const grouped = (
  id: string,
  title: string,
  s: ChartSeries[],
  stacked = false,
): AnalyticsChart => ({ id, title, type: "grouped", ok: true, data: { series: s, stacked } });

export const area = (id: string, title: string, s: ChartSeries[]): AnalyticsChart => ({
  id,
  title,
  type: "area",
  ok: true,
  data: { series: s },
});

export const column = (id: string, title: string, points: ChartPoint[]): AnalyticsChart => ({
  id,
  title,
  type: "column",
  ok: true,
  data: { points },
});

export const donut = (
  id: string,
  title: string,
  slices: { label: string; value: number; formatted?: string }[],
  centerLabel?: string,
): AnalyticsChart => ({
  id,
  title,
  type: "donut",
  ok: true,
  data: { slices, ...(centerLabel ? { centerLabel } : {}) },
});

export const hbar = (
  id: string,
  title: string,
  items: { label: string; value: number; formatted?: string; deltaPct?: number | null }[],
): AnalyticsChart => ({ id, title, type: "hbar", ok: true, data: { items } });

export const butterfly = (
  id: string,
  title: string,
  data: {
    rows: { label: string; left: number; right: number; leftFormatted?: string; rightFormatted?: string }[];
    leftLabel: string;
    rightLabel: string;
  },
): AnalyticsChart => ({ id, title, type: "butterfly", ok: true, data });

export const gauge = (
  id: string,
  title: string,
  valuePct: number,
  label?: string,
  naReason?: string,
): AnalyticsChart => ({
  id,
  title,
  type: "gauge",
  ok: true,
  data: { valuePct, ...(label ? { label } : {}), ...(naReason ? { naReason } : {}) },
});

export const heat = (
  id: string,
  title: string,
  columns: string[],
  rs: { label: string; cells: { value: number; formatted?: string }[] }[],
): AnalyticsChart => ({ id, title, type: "heat", ok: true, data: { columns, rows: rs } });

export const waterfall = (
  id: string,
  title: string,
  steps: { label: string; value: number; formatted?: string; kind?: "total" | "delta" }[],
): AnalyticsChart => ({ id, title, type: "waterfall", ok: true, data: { steps } });

export const breakeven = (
  id: string,
  title: string,
  data: { fixedCost: number; variableCostPerUnit: number; avgPricePerUnit: number; breakEvenUnits: number },
): AnalyticsChart => ({ id, title, type: "breakeven", ok: true, data });

export function failed(id: string, title: string, type: AnalyticsChart["type"]): AnalyticsChart {
  return { id, title, type, ok: false, code: "unavailable" } as AnalyticsChart;
}

/** Jalankan pembangun grafik; gagal → kartu galat yang dapat dicoba ulang. */
export async function chartOr(
  tx: Tx,
  name: string,
  fallback: { id: string; title: string; type: AnalyticsChart["type"] },
  fn: () => Promise<AnalyticsChart>,
): Promise<AnalyticsChart> {
  const out = await widget(tx, name, fn);
  return out ?? failed(fallback.id, fallback.title, fallback.type);
}

/** Bulan `YYYY-MM` terakhir sebanyak `count` termasuk bulan tanggal `to`. */
export function lastMonths(to: string, count = 12): string[] {
  const out: string[] = [];
  let y = Number(to.slice(0, 4));
  let m = Number(to.slice(5, 7));
  for (let i = 0; i < count; i++) {
    out.unshift(`${y}-${String(m).padStart(2, "0")}`);
    m -= 1;
    if (m < 1) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}

/** Filter tanggal TIMESTAMPTZ yang sadar zona waktu DAN tetap memakai indeks. */
export function tsRange(tz: string, from: string, to: string): { lo: SQL; hi: SQL } {
  return {
    lo: sql`(${from}::date::timestamp at time zone ${tz})`,
    hi: sql`((${to}::date + 1)::timestamp at time zone ${tz})`,
  };
}

/** Ekspresi label bucket untuk kolom timestamptz. */
export function tsBucket(tz: string, pattern: string): SQL {
  return sql.raw(`to_char(x.at at time zone '${tz.replace(/'/g, "")}', '${pattern}')`);
}
