import { assertScopeAccess, buildScopeAnalytics } from "../analytics/engine";
import { queryScopeTable } from "../analytics/tables";
import type { AnalyticsCtx } from "../analytics/types";
import { getBusiness, r, todayIn, withOwner, withTenant, type Ctx, type Route, type Tx } from "../core";

const DEFAULT_TZ = "Asia/Jakarta";
const DEFAULT_CURRENCY = "IDR";

async function analyticsCtx(tx: Tx, ctx: Ctx): Promise<AnalyticsCtx> {
  const biz = await getBusiness(tx, ctx);
  return {
    workspaceId: ctx.workspaceId,
    businessId: ctx.businessId,
    ...(ctx.ownerId ? { ownerId: ctx.ownerId } : {}),
    role: ctx.role,
    tz: biz.timezone ?? DEFAULT_TZ,
    currency: biz.currency ?? DEFAULT_CURRENCY,
  };
}

export const analyticsRoutes: Route[] = [
  r("GET", "/v6/analytics/:scope", { heavy: true }, async ({ ctx, params, query }) => {
    const scope = assertScopeAccess(params.scope, ctx.role);
    const tz = DEFAULT_TZ;
    const today = todayIn(tz);
    const from = query.get("from") ?? `${today.slice(0, 7)}-01`;
    const to = query.get("to") ?? today;

    const run = async (tx: Tx) => {
      const actx = await analyticsCtx(tx, ctx);
      return buildScopeAnalytics(tx, actx, scope, from, to);
    };
    const data = scope === "personal"
      ? await withOwner(ctx, run, { statementTimeoutMs: 30_000 })
      : await withTenant(ctx, run, { statementTimeoutMs: 30_000 });

    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "private, no-store" },
    });
  }),

  r("GET", "/v6/analytics/:scope/tables/:tableKey", { heavy: true }, async ({ ctx, params, query }) => {
    const scope = assertScopeAccess(params.scope, ctx.role);
    const page = Number(query.get("page") ?? "1") || 1;
    const pageSize = Number(query.get("pageSize") ?? "10") || 10;
    const q = (query.get("q") ?? "").trim();
    const sortKey = (query.get("sort") ?? "").trim() || null;
    const dirRaw = (query.get("dir") ?? "").trim().toLowerCase();
    const sortDir = dirRaw === "asc" || dirRaw === "desc" ? (dirRaw as "asc" | "desc") : null;

    const run = async (tx: Tx) => {
      const actx = await analyticsCtx(tx, ctx);
      return queryScopeTable(tx, actx, scope, params.tableKey, { page, pageSize, q, sortKey, sortDir });
    };
    const data = scope === "personal"
      ? await withOwner(ctx, run, { statementTimeoutMs: 30_000 })
      : await withTenant(ctx, run, { statementTimeoutMs: 30_000 });

    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "private, no-store" },
    });
  }),
];
