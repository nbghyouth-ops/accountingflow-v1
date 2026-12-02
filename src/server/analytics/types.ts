/**
 * R29 — tipe & pembantu bersama lapisan analitik.
 *
 * Semua angka berasal dari kueri nyata ke database tenant. Pembantu di sini HANYA
 * memformat nilai yang sudah dihitung server; tidak ada angka contoh/acak.
 */
import { formatMoney, fromCents } from "@/lib/money";

export type AnalyticsKpi = {
  id: string;
  label: string;
  value: string;
  raw: number;
  deltaPct: number | null;
  naReason?: string;
  /**
   * U-38: `true` hanya untuk KPI yang NILAINYA frasa buatan sistem ("Tidak tersedia",
   * "Belum diatur"), bukan data pengguna. Hanya nilai bertanda ini yang boleh lewat `tx()`;
   * nilai uang/angka/nama pengguna tidak pernah diterjemahkan.
   */
  text?: boolean;
};

export type ChartPoint = {
  label: string;
  value: number;
  formatted?: string;
  href?: string;
};

export type ChartSeries = {
  id: string;
  label: string;
  colorVar?: string;
  points: ChartPoint[];
};

export type AnalyticsTableColumn = {
  key: string;
  label: string;
  align?: "left" | "right";
  format?: "money" | "int" | "pct" | "date" | "text";
};

export type AnalyticsTableMeta = {
  key: string;
  title: string;
  columns: AnalyticsTableColumn[];
};

export type AnalyticsCtx = {
  workspaceId: string;
  businessId: string;
  ownerId?: string;
  role: string;
  tz: string;
  currency: string;
};

type Base = { id: string; title: string };

export type AnalyticsChart =
  | (Base & { type: "grouped"; ok: true; data: { series: ChartSeries[]; stacked?: boolean } })
  | (Base & { type: "area"; ok: true; data: { series: ChartSeries[] } })
  | (Base & { type: "column"; ok: true; data: { points: ChartPoint[] } })
  | (Base & {
      type: "donut";
      ok: true;
      data: { slices: { label: string; value: number; formatted?: string }[]; centerLabel?: string };
    })
  | (Base & {
      type: "hbar";
      ok: true;
      data: { items: { label: string; value: number; formatted?: string; deltaPct?: number | null }[] };
    })
  | (Base & {
      type: "butterfly";
      ok: true;
      data: {
        rows: { label: string; left: number; right: number; leftFormatted?: string; rightFormatted?: string }[];
        leftLabel: string;
        rightLabel: string;
      };
    })
  | (Base & { type: "gauge"; ok: true; data: { valuePct: number; label?: string; naReason?: string } })
  | (Base & {
      type: "heat";
      ok: true;
      data: { columns: string[]; rows: { label: string; cells: { value: number; formatted?: string }[] }[] };
    })
  | (Base & {
      type: "waterfall";
      ok: true;
      data: { steps: { label: string; value: number; formatted?: string; kind?: "total" | "delta" }[] };
    })
  | (Base & {
      type: "breakeven";
      ok: true;
      data: { fixedCost: number; variableCostPerUnit: number; avgPricePerUnit: number; breakEvenUnits: number };
    })
  | (Base & { type: "grouped" | "area" | "column" | "donut" | "hbar" | "butterfly" | "gauge" | "heat" | "waterfall" | "breakeven"; ok: false; code: string });

export const n = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};

export const moneyStr = (v: unknown, currency: string): string =>
  formatMoney(v === null || v === undefined ? "0" : String(v), currency);

/** Nilai uang tersimpan sebagai unit minor (bigint) → unit mayor untuk label. */
export const centsStr = (v: unknown, currency: string): string => {
  const raw = String(v ?? "0").split(".")[0];
  try {
    return formatMoney(fromCents(BigInt(raw)), currency);
  } catch {
    return formatMoney("0", currency);
  }
};

/** Persentase bilangan bulat / 1 desimal; pembagi nol → null + alasan. */
export function deltaOf(now: number, prev: number): { deltaPct: number | null; naReason?: string } {
  if (prev === 0) return { deltaPct: null, naReason: now !== 0 ? "Belum ada data pembanding" : "Belum ada data" };
  return { deltaPct: Math.round(((now - prev) / prev) * 1000) / 10 };
}

export function pctOf(part: number, whole: number): number | null {
  if (!whole) return null;
  return Math.round((part / whole) * 1000) / 10;
}

export function moneyKpi(
  id: string,
  label: string,
  value: unknown,
  currency: string,
  delta?: { deltaPct: number | null; naReason?: string },
): AnalyticsKpi {
  return { id, label, value: moneyStr(value, currency), raw: n(value), deltaPct: delta?.deltaPct ?? null, ...(delta?.naReason ? { naReason: delta.naReason } : {}) };
}

export function centsKpi(
  id: string,
  label: string,
  value: unknown,
  currency: string,
  delta?: { deltaPct: number | null; naReason?: string },
): AnalyticsKpi {
  return { id, label, value: centsStr(value, currency), raw: n(String(value ?? "0")) / 100, deltaPct: delta?.deltaPct ?? null, ...(delta?.naReason ? { naReason: delta.naReason } : {}) };
}

export function countKpi(id: string, label: string, value: unknown): AnalyticsKpi {
  return { id, label, value: new Intl.NumberFormat("id-ID").format(n(value)), raw: n(value), deltaPct: null };
}

export function textKpi(id: string, label: string, value: string): AnalyticsKpi {
  return { id, label, value, raw: 0, deltaPct: null, text: true };
}

export function pctKpi(id: string, label: string, value: number | null, naReason?: string): AnalyticsKpi {
  return {
    id,
    label,
    value: value === null ? "N/A" : `${value}%`,
    raw: value ?? 0,
    deltaPct: null,
    ...(value === null && naReason ? { naReason } : {}),
  };
}

const DAY = 86_400_000;

export function dayLabels(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = +new Date(`${from}T00:00:00Z`); t <= +new Date(`${to}T00:00:00Z`); t += DAY) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export function monthLabels(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const ey = Number(to.slice(0, 4));
  const em = Number(to.slice(5, 7));
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export function bucketLabels(from: string, to: string, spanDays: number): string[] {
  return spanDays > 62 ? monthLabels(from, to) : dayLabels(from, to);
}

/** Pola `to_char` yang cocok dengan `bucketLabels`. */
export const bucketPattern = (spanDays: number): string => (spanDays > 62 ? "YYYY-MM" : "YYYY-MM-DD");

export function fillPoints(
  labels: string[],
  rows: { label: string; value: unknown }[],
  currency: string,
): { label: string; value: number; formatted: string }[] {
  const map = new Map(rows.map((r) => [String(r.label), n(r.value)]));
  return labels.map((label) => {
    const value = map.get(label) ?? 0;
    return { label, value, formatted: moneyStr(value, currency) };
  });
}

/** Rentang sebanding tepat sebelum rentang terpilih. */
export function prevRange(from: string, to: string): { from: string; to: string } {
  const span = Math.round((+new Date(to) - +new Date(from)) / DAY) + 1;
  const prevTo = new Date(`${from}T00:00:00Z`);
  prevTo.setUTCDate(prevTo.getUTCDate() - 1);
  const prevFrom = new Date(prevTo);
  prevFrom.setUTCDate(prevFrom.getUTCDate() - (span - 1));
  return { from: prevFrom.toISOString().slice(0, 10), to: prevTo.toISOString().slice(0, 10) };
}

export const spanOf = (from: string, to: string) => Math.round((+new Date(to) - +new Date(from)) / DAY) + 1;
