/**
 * R29 — mesin analitik modul.
 *
 * Satu pintu: `buildScopeAnalytics` menyusun KPI, grafik bertipe, dan metadata tabel
 * dari kueri NYATA pada tabel tenant. Tidak ada angka contoh; bila modul belum punya
 * data, respons berisi nilai nol / deret kosong yang dirender sebagai empty state.
 */
import { can } from "@/lib/permissions";
import { ANALYTICS_SCOPE_PERM, type AnalyticsScope } from "@/lib/analytics-perms";
import { HttpError, todayIn, type Tx } from "../core";
import { buildScope } from "./scopes";
import { queryScopeTable, tableKeysFor, tableMeta } from "./tables";
import {
  bucketLabels,
  bucketPattern,
  prevRange,
  spanOf,
  type AnalyticsCtx,
  type AnalyticsKpi,
  type AnalyticsChart,
  type AnalyticsTableMeta,
} from "./types";
import { lastMonths, type Q } from "./runtime";

export type { AnalyticsScope } from "@/lib/analytics-perms";

export const ANALYTICS_SCOPES: AnalyticsScope[] = [
  "finance",
  "sales",
  "documents",
  "bookings",
  "products",
  "purchasing",
  "suppliers",
  "crm",
  "marketplace",
  "sku-mapping",
  "bank",
  "storefront",
  "rfq",
  "hr",
  "tasks",
  "operations",
  "marketing",
  "vouchers",
  "projects",
  "assets",
  "personal",
  "bridge",
  "reports",
  "forecast",
  "bi",
  "import",
  "devices",
  "rules",
];

const SCOPE_PERM = ANALYTICS_SCOPE_PERM;

export function assertScopeAccess(scope: string, role: string): AnalyticsScope {
  if (!Object.prototype.hasOwnProperty.call(SCOPE_PERM, scope)) {
    throw new HttpError(404, "Modul analitik tidak ditemukan.", "unknown_scope");
  }
  const s = scope as AnalyticsScope;
  if (!can(role, SCOPE_PERM[s])) {
    throw new HttpError(403, "Tidak memiliki izin membaca modul ini.", "forbidden");
  }
  return s;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function checkDate(value: string, field: string): string {
  if (!ISO_DATE.test(value) || Number.isNaN(+new Date(`${value}T00:00:00Z`))) {
    throw new HttpError(400, `Tanggal ${field} tidak valid.`, "bad_date");
  }
  return value;
}

export type ScopeAnalytics = {
  meta: {
    scope: AnalyticsScope;
    from: string;
    to: string;
    prevFrom: string;
    prevTo: string;
    tz: string;
    currency: string;
    generatedAt: string;
  };
  kpis: AnalyticsKpi[];
  charts: AnalyticsChart[];
  tables: AnalyticsTableMeta[];
};

export async function buildScopeAnalytics(
  tx: Tx,
  ctx: AnalyticsCtx,
  scope: AnalyticsScope,
  fromInput: string,
  toInput: string,
): Promise<ScopeAnalytics> {
  const from = checkDate(fromInput, "awal");
  const to = checkDate(toInput, "akhir");
  if (from > to) throw new HttpError(400, "Rentang tanggal terbalik.", "bad_range");
  const span = spanOf(from, to);
  if (span < 1 || span > 366) {
    throw new HttpError(400, "Rentang analitik maksimal 366 hari.", "bad_range");
  }

  const prev = prevRange(from, to);
  const q: Q = {
    tx,
    ctx,
    scope,
    ws: ctx.workspaceId,
    biz: ctx.businessId,
    owner: ctx.ownerId ?? "",
    from,
    to,
    prevFrom: prev.from,
    prevTo: prev.to,
    today: todayIn(ctx.tz),
    tz: ctx.tz,
    currency: ctx.currency,
    span,
    labels: bucketLabels(from, to, span),
    pattern: bucketPattern(span),
    months12: lastMonths(to),
  };

  const { kpis, charts } = await buildScope(scope, q);

  return {
    meta: {
      scope,
      from,
      to,
      prevFrom: prev.from,
      prevTo: prev.to,
      tz: ctx.tz,
      currency: ctx.currency,
      generatedAt: new Date().toISOString(),
    },
    kpis,
    charts,
    tables: tableMeta(scope, ctx),
  };
}

export { queryScopeTable, tableKeysFor };
