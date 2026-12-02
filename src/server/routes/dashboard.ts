/**
 * R26 — Beranda "ringkasan semua fitur" (D-R26-2, docs/design/R26_BERANDA.md).
 *
 * Satu endpoint agregat `GET /v6/dashboard/summary?from&to` mengembalikan SELURUH kelompok
 * kartu dalam SATU permintaan (bukan 15 panggilan terpisah). Setiap kelompok dibungkus
 * try/catch sendiri: kelompok yang gagal menjawab `{ ok:false, error }` sehingga kartu lain
 * tetap tampil (galat per kartu), dan UI menampilkan "Coba lagi" pada kartu itu saja.
 *
 * Semua angka berasal dari tabel/jurnal yang sudah ada (tanpa angka contoh), memakai agregat
 * satu-pernyataan-per-kelompok sehingga jumlah kueri tidak tumbuh dengan jumlah baris (tanpa N+1).
 *
 * Preferensi Beranda (rentang tersimpan per pengguna, sapaan, nama panggilan, mode) disimpan
 * server-side di `user_preferences` (migrasi 039) dan `workspace_identity`.
 */
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { can, type Permission } from "@/lib/permissions";
import { audit, HttpError, r, todayIn, type Ctx, type DB, type Route } from "../core";
import { maskPii } from "@/lib/imports/pii";
import { isStatementTimeout } from "../fallback/db-errors";
import { singleFlight } from "../load/single-flight";
import { acquireHeavySlot, HEAVY_RETRY_AFTER_SECONDS } from "../load/heavy";

const dateRe = /^\d{4}-\d{2}-\d{2}$/;

const PRESETS = ["today", "7d", "30d", "month", "lastMonth", "year"] as const;
export type RangePreset = (typeof PRESETS)[number];

/** Rentang tanggal dari preset, dihitung pada zona waktu bisnis (bukan UTC klien). */
export function rangeFromPreset(preset: RangePreset, tz: string): { from: string; to: string } {
  const to = todayIn(tz);
  const d = new Date(`${to}T00:00:00Z`);
  switch (preset) {
    case "today":
      return { from: to, to };
    case "7d":
      d.setUTCDate(d.getUTCDate() - 6);
      return { from: d.toISOString().slice(0, 10), to };
    case "month":
      return { from: `${to.slice(0, 7)}-01`, to };
    case "lastMonth": {
      const first = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 2, 1));
      const last = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, 0));
      return { from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
    }
    case "year":
      return { from: `${to.slice(0, 4)}-01-01`, to };
    case "30d":
    default:
      d.setUTCDate(d.getUTCDate() - 29);
      return { from: d.toISOString().slice(0, 10), to };
  }
}

function parseRange(q: URLSearchParams, tz: string): { from: string; to: string } {
  const preset = q.get("preset");
  if (preset && (PRESETS as readonly string[]).includes(preset)) return rangeFromPreset(preset as RangePreset, tz);
  const to = q.get("to") || todayIn(tz);
  const d = new Date(`${to}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 29);
  const from = q.get("from") || d.toISOString().slice(0, 10);
  if (!dateRe.test(from) || !dateRe.test(to)) throw new HttpError(422, "Rentang tanggal tidak valid", "invalid_range");
  if (from > to) throw new HttpError(422, "Tanggal awal setelah tanggal akhir", "invalid_range");
  if (+new Date(to) - +new Date(from) > 400 * 86400_000) throw new HttpError(422, "Rentang maksimal 400 hari", "invalid_range");
  return { from, to };
}

/** Kode galat kelompok yang aman ditampilkan (tanpa pesan SQL/DSN/stack). */
function safeCode(err: unknown): string {
  if (err instanceof HttpError) return err.code;
  return "unavailable";
}

type Group = Record<string, unknown>;
type Groups = Record<string, Group>;

const has = (role: string, p: Permission) => can(role, p);

/** Cursor aktivitas: keyset (created_at, id) agar "Muat lebih banyak" tidak melompat/ganda. */
function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, "utf8").toString("base64url");
}
function decodeCursor(raw: string | null): { at: string; id: string } | null {
  if (!raw) return null;
  try {
    const [at, id] = Buffer.from(raw, "base64url").toString("utf8").split("|");
    if (!at || !id) return null;
    return { at, id };
  } catch {
    return null;
  }
}

/* ── Kelompok kartu ────────────────────────────────────────────────────────────────────
 *
 * R29 §C.11: biaya per permintaan Beranda didominasi PROTOKOL per pernyataan (driver pg +
 * pembangun kueri drizzle + syscall tulis soket: terukur ≈0,55 ms CPU per pernyataan),
 * bukan waktu SQL-nya (≈1,9 ms untuk SELURUH permintaan). Karena itu setiap kelompok
 * didefinisikan sebagai FRAGMEN `select` yang menghasilkan tepat satu baris, lalu SEMUA
 * fragmen digabung dalam SATU pernyataan lewat `json_build_object(...)`. Bila pernyataan
 * gabungan gagal, tiap fragmen dijalankan sendiri (jalur lambat) sehingga satu kartu rusak
 * tidak menjatuhkan kartu lain.
 */
type Frag = { key: string; sql: SQL; shape: (row: unknown) => Group };

/** Satu fragmen → satu nilai JSON (satu baris) di dalam pernyataan gabungan. */
function fragCol(f: Frag): SQL {
  return sql`(select to_jsonb(x) from (${f.sql}) x) as ${sql.raw(`"${f.key}"`)}`;
}

/**
 * Daftar → satu baris JSON. Urutan mengikuti ORDER BY subkueri (sama seperti perilaku
 * sebelumnya saat baris dikirim langsung oleh driver): agregat JSON mengonsumsi baris
 * subkueri apa adanya, tanpa ORDER BY tambahan yang bisa mengubah urutan pada nilai kembar.
 */
function listSql(inner: SQL): SQL {
  return sql`select coalesce(json_agg(to_jsonb(g)), '[]'::json) as items
               from (${inner}) g`;
}

function cashSql(ws: string, bizId: string): SQL {
  // Satu kueri: saldo per akun kas/bank + total (NUMERIC → teks, tanpa aritmetika float di JS).
  // Saldo diagregasi HANYA dari baris jurnal posted (bukan left join 200k baris) — R27-3:
  // bentuk lama 1.197 ms pada 200k baris; bentuk ini memakai indeks penutup `jl_ws_account_amt`.
  // R29: `posted` di-CTE-kan MATERIALIZED. Tanpa itu planner memperkirakan gabungan
  // `journal_lines → journal_entries` hanya 1 baris, memilih nested loop, dan melakukan satu
  // index lookup per baris jurnal (tenant 500k baris: 1,6 juta blok / 180 detik). Dengan CTE
  // materialized rencananya hash join: 61 ribu blok / 1,8 detik (100× lebih cepat) dan tenant
  // kecil tetap <15 ms.
  return sql`
    with acc as materialized (
      select id, code, name, subtype from coa_accounts
       where workspace_id = ${ws} and business_id = ${bizId}
         and subtype in ('cash', 'bank') and is_active
    ), posted as materialized (
      select id from journal_entries
       where workspace_id = ${ws} and status = 'posted'
    ), bal as (
      select l.account_id, sum(l.debit - l.credit) as s
        from journal_lines l
        join posted p on p.id = l.entry_id
       where l.workspace_id = ${ws} and l.account_id in (select id from acc)
       group by l.account_id
    )
    select coalesce(max(g.total), '0')::text as total,
           coalesce(json_agg(to_jsonb(g) order by g.code), '[]'::json) as accounts
      from (
        select a.id, a.code, a.name, a.subtype,
               coalesce(b.s, 0)::text as balance,
               coalesce(sum(coalesce(b.s, 0)) over (), 0)::text as total
          from acc a left join bal b on b.account_id = a.id
      ) g`;
}
function shapeCash(row: unknown): Group {
  const r0 = (row ?? {}) as { total?: string; accounts?: unknown[] };
  return { total: r0.total ?? "0", accounts: (r0.accounts ?? []).slice(0, 8) };
}

function salesSql(ws: string, from: string, to: string): { sql: SQL; pf: string; pt: string; prev: { from: string; to: string } } {
  const span = Math.round((+new Date(to) - +new Date(from)) / 86400_000) + 1;
  const prevTo = new Date(`${from}T00:00:00Z`);
  prevTo.setUTCDate(prevTo.getUTCDate() - 1);
  const prevFrom = new Date(prevTo);
  prevFrom.setUTCDate(prevFrom.getUTCDate() - (span - 1));
  // SATU kueri: (a) rentang terbit — predikat TIMESTAMPTZ langsung agar memakai indeks
  // `inv_ws_issued` (bukan `(issued_at at time zone 'UTC')::date` yang memaksa seq scan 100k);
  // (b) piutang terbuka — subkueri skalar memakai indeks parsial `inv_open_cover` (R27-3).
  const pf = prevFrom.toISOString().slice(0, 10);
  const pt = prevTo.toISOString().slice(0, 10);
  return {
    pf,
    pt,
    prev: { from: pf, to: pt },
    sql: sql`
      select
        count(*) filter (where issued_at >= (${from}::date::timestamp at time zone 'UTC'))::int as "countNow",
        coalesce(sum(total) filter (where issued_at >= (${from}::date::timestamp at time zone 'UTC')), 0)::text as "grossNow",
        count(*) filter (where issued_at < (${from}::date::timestamp at time zone 'UTC'))::int as "countPrev",
        coalesce(sum(total) filter (where issued_at < (${from}::date::timestamp at time zone 'UTC')), 0)::text as "grossPrev",
        (select coalesce(sum(i.total - i.paid), 0)::text from invoices i
          where i.workspace_id = ${ws} and i.status in ('unpaid', 'partial')) as "openReceivable"
      from invoices
      where workspace_id = ${ws} and status <> 'reversed'
        and issued_at >= (${pf}::date::timestamp at time zone 'UTC')
        and issued_at < ((${to}::date + 1)::timestamp at time zone 'UTC')`,
  };
}
/** Tren dihitung dari nilai mentah; angka uang tetap dikirim sebagai teks eksak. */
function trendOf(nowRaw: unknown, prevRaw: unknown): { percent: number | null; reason: string | null } {
  const now = Number(nowRaw ?? 0);
  const prev = Number(prevRaw ?? 0);
  if (prev === 0) return { percent: null, reason: now > 0 ? "no_previous_data" : "no_data" };
  return { percent: Math.round(((now - prev) / prev) * 100), reason: null };
}
function shapeSales(row: unknown, prev: { from: string; to: string }): Group {
  const r0 = (row ?? {}) as Record<string, unknown>;
  return { ...r0, previous: prev, trend: trendOf(r0.grossNow, r0.grossPrev) };
}

function profitSql(ws: string, from: string, to: string): SQL {
  const span = Math.round((+new Date(to) - +new Date(from)) / 86400_000) + 1;
  const prevTo = new Date(`${from}T00:00:00Z`);
  prevTo.setUTCDate(prevTo.getUTCDate() - 1);
  const prevFrom = new Date(prevTo);
  prevFrom.setUTCDate(prevFrom.getUTCDate() - (span - 1));
  const pf = prevFrom.toISOString().slice(0, 10);
  const pt = prevTo.toISOString().slice(0, 10);
  const month = todayIn("Asia/Jakarta").slice(0, 7);
  // Satu pemindaian untuk periode kini + periode pembanding; `net` dihitung DB (NUMERIC eksak)
  // agar tidak ada kueri agregat ketiga (R27-3: bentuk lama 4 kueri, 397 ms). Deret grafik dan
  // anggaran dilipat sebagai subkueri skalar pada pernyataan YANG SAMA.
  return sql`
    select
      coalesce(sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end)
        filter (where e.entry_date between ${from}::date and ${to}::date), 0)::text as revenue,
      coalesce(sum(case when a.type = 'expense' then l.debit - l.credit else 0 end)
        filter (where e.entry_date between ${from}::date and ${to}::date), 0)::text as expense,
      (coalesce(sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end)
        filter (where e.entry_date between ${from}::date and ${to}::date), 0)
       - coalesce(sum(case when a.type = 'expense' then l.debit - l.credit else 0 end)
        filter (where e.entry_date between ${from}::date and ${to}::date), 0))::text as net,
      coalesce(sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end)
        filter (where e.entry_date between ${pf}::date and ${pt}::date), 0)::text as "revenuePrev",
      coalesce(sum(case when a.type = 'expense' then l.debit - l.credit else 0 end)
        filter (where e.entry_date between ${pf}::date and ${pt}::date), 0)::text as "expensePrev",
      coalesce((
        select json_agg(s)
          from (
            select e2.entry_date::text as day,
                   sum(case when a2.type = 'revenue' then l2.credit - l2.debit else 0 end)::text as income,
                   sum(case when a2.type = 'expense' then l2.debit - l2.credit else 0 end)::text as expense
              from journal_entries e2
              join journal_lines l2 on l2.entry_id = e2.id and l2.workspace_id = e2.workspace_id
              join coa_accounts a2 on a2.id = l2.account_id and a2.workspace_id = l2.workspace_id
             where e2.workspace_id = ${ws} and e2.status = 'posted'
               and e2.entry_date between ${from}::date and ${to}::date
               and a2.type in ('revenue', 'expense')
             group by e2.entry_date order by e2.entry_date
          ) s
      ), '[]'::json) as series,
      (select json_build_object(
          'budget', coalesce(sum(b.amount), 0)::text,
          'actual', coalesce(sum((select coalesce(sum(t.amount), 0) from finance_transactions t
                                  where t.category_id = b.category_id and t.state = 'posted'
                                    and to_char(t.tx_date, 'YYYY-MM') = ${month})), 0)::text)
         from budgets b where b.workspace_id = ${ws} and b.month = ${month}) as budget
      from journal_entries e
      join journal_lines l on l.entry_id = e.id and l.workspace_id = e.workspace_id
      join coa_accounts a on a.id = l.account_id and a.workspace_id = l.workspace_id
     where e.workspace_id = ${ws} and e.status = 'posted'
       and e.entry_date between ${pf}::date and ${to}::date
       and a.type in ('revenue', 'expense')`;
}
function shapeProfit(row: unknown): Group {
  const r0 = (row ?? {}) as Record<string, unknown>;
  return {
    revenue: r0.revenue ?? "0",
    expense: r0.expense ?? "0",
    // Laba bersih dihitung DB pada kueri agregat yang sama (desimal eksak, bukan float).
    net: r0.net ?? "0",
    trend: trendOf(r0.revenue, r0.revenuePrev),
    series: (r0.series as unknown[] | null) ?? [],
    budget: (r0.budget as Record<string, unknown> | null) ?? { budget: "0", actual: "0" },
  };
}

function receivablesFrag(ws: string, tz: string): Frag {
  const today = todayIn(tz);
  // Tiga angka dari tiga tabel berbeda tetapi cukup SATU subkueri JSON: piutang, hutang,
  // dan transaksi menunggu persetujuan.
  return {
    key: "receivables",
    sql: sql`
      select
        (select json_build_object(
            'count', count(*),
            'overdueCount', count(*) filter (where due_date is not null and due_date < ${today}::date),
            'open', coalesce(sum(total - paid), 0)::text,
            'overdue', coalesce(sum(total - paid) filter (where due_date is not null and due_date < ${today}::date), 0)::text)
           from invoices where workspace_id = ${ws} and status in ('unpaid', 'partial')) as receivable,
        (select json_build_object(
            'count', count(*),
            'open', coalesce(sum(total - paid), 0)::text)
           from supplier_bills where workspace_id = ${ws} and status in ('unpaid', 'partial')) as payable,
        (select count(*)::int from finance_transactions
          where workspace_id = ${ws} and state = 'pending_approval') as "pendingApprovals"`,
    shape: (raw) => {
      const row = (raw ?? {}) as { receivable: Group; payable: Group; pendingApprovals: number };
      return { receivable: row.receivable, payable: row.payable, pendingApprovals: row.pendingApprovals, today };
    },
  };
}

function lowStockFrag(ws: string): Frag {
  // Ambang dari `workspace_rules` dibaca sebagai subkueri (bukan round-trip terpisah).
  return {
    key: "lowStock",
    sql: listSql(
      sql`
        with thr as (
          select coalesce(
            (select low_stock_threshold from workspace_rules where workspace_id = ${ws}),
            5::numeric) as v
        )
        select p.id, p.name, coalesce(sum(m.quantity), 0)::text as "onHand",
               coalesce(nullif(p.reorder_level, 0), (select v from thr))::text as reorder,
               (select v from thr)::text as "threshold"
          from products p left join stock_movements m on m.product_id = p.id
         where p.workspace_id = ${ws} and p.track_stock and p.kind = 'product' and p.is_active
         group by p.id, p.reorder_level
        having coalesce(sum(m.quantity), 0) <= coalesce(nullif(p.reorder_level, 0), (select v from thr))
         order by p.name limit 10`,
    ),
    shape: (raw) => {
      const rows = (((raw ?? {}) as { items?: unknown[] }).items ?? []) as { threshold: string }[];
      const items = rows.map(({ threshold: _t, ...rest }) => rest);
      const threshold = rows[0]?.threshold ?? "5";
      return { count: rows.length, threshold, items };
    },
  };
}

function importsFrag(ws: string): Frag {
  return {
    key: "imports",
    sql: sql`
      select
        coalesce((
          select json_agg(t)
            from (
              select id, kind, state, report_type as "reportType", provider_label as "providerLabel",
                     filename, total, processed, inserted, invalid, duplicates, skipped,
                     created_at as "createdAt"
                from import_jobs where workspace_id = ${ws}
               order by created_at desc limit 5
            ) t
        ), '[]'::json) as items,
        (select count(*)::int from import_jobs
          where workspace_id = ${ws} and state in ('QUEUED', 'RUNNING', 'PAUSED')) as running,
        (select coalesce(sum(invalid), 0)::int from import_jobs where workspace_id = ${ws}) as "rejectedRows"`,
    shape: (raw) => {
      const row = (raw ?? {}) as { items: unknown[] | null; running: number; rejectedRows: number };
      return { items: row.items ?? [], running: row.running, rejectedRows: row.rejectedRows };
    },
  };
}

function reconciliationFrag(ws: string): Frag {
  return {
    key: "reconciliation",
    sql: sql`
      select count(*)::int as "unmatched"
        from bank_statement_lines l
       where l.workspace_id = ${ws}
         and not exists (
           select 1 from bank_reconciliation_matches m
            where m.workspace_id = l.workspace_id and m.right_kind = 'bank_line'
              and m.right_id = l.id and m.unmatched_at is null)`,
    shape: (raw) => ({ unmatched: (raw as { unmatched: number } | null)?.unmatched ?? 0 }),
  };
}

function documentsFrag(ws: string): Frag {
  return {
    key: "documents",
    sql: listSql(
      sql`select id, kind, number, status, issued_at as "issuedAt"
            from documents where workspace_id = ${ws} and status = 'issued'
           order by issued_at desc limit 5`,
    ),
    shape: (raw) => ({ items: ((raw ?? {}) as { items?: unknown[] }).items ?? [] }),
  };
}

function clientsFrag(ws: string): Frag {
  return {
    key: "clients",
    sql: listSql(
      sql`select id, name, phone, email
            from clients where workspace_id = ${ws} order by created_at desc limit 6`,
    ),
    shape: (raw) => ({ items: ((raw ?? {}) as { items?: unknown[] }).items ?? [] }),
  };
}

function vouchersFrag(ws: string, tz: string): Frag {
  const today = todayIn(tz);
  return {
    key: "vouchers",
    sql: listSql(
      sql`select code, kind, percent_bp as "percentBp", amount::text as amount, quota, used,
                 (case when quota is null then null else greatest(quota - used, 0) end)::int as "remaining",
                 valid_to::text as "validTo"
            from vouchers
           where workspace_id = ${ws} and is_active and valid_to >= ${today}::date
           order by valid_to asc limit 10`,
    ),
    shape: (raw) => {
      const rows = (((raw ?? {}) as { items?: unknown[] }).items ?? []) as { remaining: number | null }[];
      const unlimited = rows.filter((v) => v.remaining === null).length;
      const quotaLeft = rows.reduce((n, v) => n + (v.remaining ?? 0), 0);
      return { count: rows.length, unlimited, quotaRemaining: quotaLeft, items: rows };
    },
  };
}

function agendaFrag(ws: string, tz: string): Frag {
  const today = todayIn(tz);
  const horizon = new Date(`${today}T00:00:00Z`);
  horizon.setUTCDate(horizon.getUTCDate() + 7);
  const until = horizon.toISOString().slice(0, 10);
  // Jadwal + tugas + hitungan tugas terbuka dalam SATU subkueri JSON (sebelumnya tiga).
  return {
    key: "agenda",
    sql: sql`
      select
        coalesce((
          select json_agg(b)
            from (
              select id, starts_at as "startsAt", status
                from bookings
               where workspace_id = ${ws} and status = 'confirmed'
                 and (starts_at at time zone ${tz})::date between ${today}::date and ${until}::date
               order by starts_at asc limit 5
            ) b
        ), '[]'::json) as bookings,
        coalesce((
          select json_agg(t)
            from (
              select id, title, due_date::text as "dueDate", status
                from tasks
               where workspace_id = ${ws} and status <> 'done'
                 and due_date is not null and due_date <= ${until}::date
               order by due_date asc limit 5
            ) t
        ), '[]'::json) as tasks,
        (select json_build_object(
            'open', count(*),
            'overdue', count(*) filter (where due_date is not null and due_date < ${today}::date))
           from tasks where workspace_id = ${ws} and status <> 'done') as open`,
    shape: (raw) => {
      const row = (raw ?? {}) as {
        bookings: unknown[] | null;
        tasks: unknown[] | null;
        open: { open: number; overdue: number } | null;
      };
      const tasks = (row.tasks ?? []) as { dueDate: string }[];
      return {
        bookings: row.bookings ?? [],
        tasks,
        openTasks: row.open ?? { open: 0, overdue: 0 },
        overdueTasks: tasks.filter((t) => t.dueDate < today).length,
        until,
      };
    },
  };
}

function channelsFrag(ws: string, from: string, to: string): Frag {
  // Rincian per kanal + total dalam SATU subkueri JSON (sebelumnya dua pernyataan).
  return {
    key: "channels",
    sql: sql`
      select
        coalesce((
          select json_agg(c)
            from (
              select ch.id, ch.name,
                     coalesce(sum(s.gross_amount), 0)::text as gross,
                     coalesce(sum(s.fee_amount), 0)::text as fee,
                     coalesce(sum(s.net_amount), 0)::text as net,
                     count(*)::int as settlements
                from marketplace_settlements s
                join marketplace_channels ch on ch.id = s.channel_id
               where s.workspace_id = ${ws} and s.period_end between ${from}::date and ${to}::date
               group by ch.id, ch.name
               order by 4 desc limit 8
            ) c
        ), '[]'::json) as items,
        (select json_build_object(
            'gross', coalesce(sum(gross_amount), 0)::text,
            'fee', coalesce(sum(fee_amount), 0)::text,
            'net', coalesce(sum(net_amount), 0)::text)
           from marketplace_settlements
          where workspace_id = ${ws} and period_end between ${from}::date and ${to}::date) as totals`,
    shape: (raw) => {
      const row = (raw ?? {}) as { items: unknown[] | null; totals: Group | null };
      return { items: row.items ?? [], totals: row.totals ?? { gross: "0", fee: "0", net: "0" } };
    },
  };
}

/**
 * Aktivitas manusiawi. Filter izin: aksi HR/payroll hanya untuk `hr:read`, dan `pin.*`/`unlock`
 * tidak pernah ditampilkan. Teks bebas di-mask (`maskPii`) agar tidak ada email/telepon mentah.
 * `null` = pengguna tidak boleh melihat aktivitas sama sekali.
 */
function activityFrag(
  ctx: { workspaceId: string; role: string },
  cursor: { at: string; id: string } | null,
  limit: number,
): Frag | null {
  const canHr = has(ctx.role, "hr:read");
  const canFinance = has(ctx.role, "finance:read");
  const canAudit = has(ctx.role, "audit:read");
  if (!canAudit && !canFinance && !has(ctx.role, "sales:read")) return null;
  const after = cursor
    ? sql`and (a.created_at, a.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
    : sql`and true`;
  return {
    key: "activity",
    sql: sql`
      select coalesce(json_agg(to_jsonb(a) order by a."createdAt" desc, a.id desc), '[]'::json) as items
        from (
          select a.id, a.action, a.resource, a.resource_id as "resourceId", a.operator,
                 a.created_at as "createdAt", d.name as "deviceName"
            from audit_events a left join devices d on d.id = a.device_id
           where a.workspace_id = ${ctx.workspaceId}
             and a.action not like 'pin.%' and a.action <> 'unlock'
             ${canHr ? sql`` : sql`and a.action not like 'hr.%' and a.action not like 'payroll.%'`}
             ${canFinance ? sql`` : sql`and a.action not like 'finance.%' and a.action not like 'transaction.%'`}
             ${after}
           order by a.created_at desc, a.id desc limit ${limit + 1}
        ) a`,
    shape: (raw) => {
      const rows = (((raw ?? {}) as { items?: unknown[] }).items ?? []) as {
        id: string; action: string; resource: string | null; resourceId: string | null;
        operator: string | null; createdAt: string; deviceName: string | null;
      }[];
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((x) => ({
          ...x,
          operator: x.operator ? maskPii(x.operator) : null,
          deviceName: x.deviceName ? maskPii(x.deviceName) : null,
        })),
        nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
      };
    },
  };
}

export const dashboardRoutes: Route[] = [
  r("GET", "/v6/dashboard/summary", { heavy: true, selfLimited: true }, async ({ ctx, query, tx }): Promise<Response> => {
    try {
    const header = await readHeader(tx, ctx);
    const biz = header.biz;
    const prefs = header.prefs;    // Bila klien tidak meminta rentang eksplisit, pakai rentang TERSIMPAN pengguna
    // (lintas perangkat). Bawaan tetap 30 hari terakhir bila belum pernah disimpan.
    const q = new URLSearchParams(query);
    if (!q.get("from") && !q.get("to") && !q.get("preset")) {
      const saved = prefs.range;
      if (typeof saved === "string" && (PRESETS as readonly string[]).includes(saved)) q.set("preset", saved);
      else if (saved && typeof saved === "object") {
        const o = saved as { from?: string; to?: string };
        if (o.from && o.to) {
          q.set("from", o.from);
          q.set("to", o.to);
        }
      }
    }
    const { from, to } = parseRange(q, biz.timezone);
    const ws = ctx.workspaceId;
    const groups: Groups = {};
    const cursor = decodeCursor(query.get("activity"));
    const wantsActivity = query.get("activity") !== "none";

    // Setiap kelompok dibungkus: galat SQL/izin pada satu kartu menjadi `{ ok:false, error }`
    // untuk kartu itu saja (bukan 500 seluruh halaman).
    //
    // R29 §C.11: biaya per permintaan Beranda didominasi PROTOKOL per pernyataan (≈0,55 ms CPU
    // per round-trip: driver pg + pembangun kueri drizzle + syscall tulis soket), bukan waktu
    // SQL-nya (≈2 ms untuk SELURUH halaman). Karena itu semua kartu dijalankan sebagai SATU
    // pernyataan `select` berisi subkueri JSON: satu round-trip, bukan 13. Bila pernyataan
    // gabungan gagal, setiap fragmen diulang sendiri dengan savepoint (jalur lambat, hanya saat
    // galat) sehingga satu kartu rusak tidak menjatuhkan kartu lain.
    // Kunci WAJIB menyertakan identitas pengguna: `user`, `greeting`, `displayName`, `subtitle`,
    // dan `prefs` bersifat per pengguna — membagikannya lintas pengguna akan membocorkan
    // preferensi. `q` sudah memuat rentang, mode, dan kursor aktivitas.
    const body = await singleFlight(
      `dash:${ws}:${ctx.businessId}:${ctx.ownerId ?? header.userName}:${ctx.role}:${from}:${to}:${q.toString()}`,
      async () => {
    // U-44(1)/(2): slot konkurensi diambil SEKALI per eksekusi bersama (bukan per tab).
    const releaseHeavy = acquireHeavySlot(ws);
    if (!releaseHeavy) {
      throw new HttpError(503, "Server sedang sibuk. Permintaan Anda akan berhasil bila dicoba lagi sebentar.", "busy", HEAVY_RETRY_AFTER_SECONDS);
    }
    try {
    const frags: Frag[] = [];
    const add = (enabled: boolean, frag: Frag | null) => {
      if (enabled && frag) frags.push(frag);
    };
    const sales = salesSql(ws, from, to);
    add(has(ctx.role, "finance:read"), { key: "cash", sql: cashSql(ws, ctx.businessId), shape: shapeCash });
    add(has(ctx.role, "finance:read"), { key: "profit", sql: profitSql(ws, from, to), shape: shapeProfit });
    add(has(ctx.role, "sales:read"), { key: "sales", sql: sales.sql, shape: (row) => shapeSales(row, sales.prev) });
    add(has(ctx.role, "finance:read"), receivablesFrag(ws, biz.timezone));
    add(has(ctx.role, "inventory:read"), lowStockFrag(ws));
    add(has(ctx.role, "import:read"), importsFrag(ws));
    add(has(ctx.role, "import:read"), reconciliationFrag(ws));
    add(has(ctx.role, "sales:read"), documentsFrag(ws));
    add(has(ctx.role, "marketing:read"), vouchersFrag(ws, biz.timezone));
    add(has(ctx.role, "tasks:read") || has(ctx.role, "booking:read"), agendaFrag(ws, biz.timezone));
    add(has(ctx.role, "reports:read"), channelsFrag(ws, from, to));
    add(has(ctx.role, "crm:read"), clientsFrag(ws));
    const activity = wantsActivity ? activityFrag(ctx, cursor, 20) : null;
    if (activity) frags.push(activity);

    const reportGroupError = (key: string, err: unknown) => {
      console.error("[dashboard.group]", key, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
      groups[key] = { ok: false, error: safeCode(err) };
    };

    const runFrags = async (list: Frag[], t: DB) => {
      if (!list.length) return;
      // Satu savepoint: bila pernyataan gabungan gagal, transaksi kembali ke titik ini lalu
      // tiap fragmen diulang sendiri-sendiri (bukan membatalkan seluruh Beranda).
      await t.execute(sql.raw("savepoint bfcard"));
      try {
        const res = await t.execute(sql`select ${sql.join(list.map(fragCol), sql`, `)}`);
        const row = (res.rows[0] ?? {}) as Record<string, unknown>;
        for (const f of list) groups[f.key] = { ok: true, ...f.shape(row[f.key]) };
      } catch (err) {
        // U-44(3): batas waktu pernyataan = penolakan terkendali. Jangan ulangi 12 fragmen
        // satu per satu (bisa 12 × 30 dtk); teruskan ke dispatch → 503 busy.
        if (isStatementTimeout(err)) throw err;
        await t.execute(sql.raw("rollback to savepoint bfcard")).catch(() => undefined);
        for (let i = 0; i < list.length; i++) {
          const f = list[i];
          const sp = `bfcard_${i}`;
          try {
            await t.execute(sql.raw(`savepoint ${sp}`));
            const res = await t.execute(f.sql);
            groups[f.key] = { ok: true, ...f.shape(res.rows[0]) };
          } catch (e2) {
            await t.execute(sql.raw(`rollback to savepoint ${sp}`)).catch(() => undefined);
            if (isStatementTimeout(e2)) throw e2;
            reportGroupError(f.key, e2);
          }
        }
      }
    };
    await runFrags(frags, tx);

    let activityBody: unknown = null;
    if (wantsActivity) {
      if (!activity) activityBody = { ok: true, items: [], nextCursor: null, forbidden: true };
      else {
        activityBody = groups.activity ?? { ok: false, error: "unavailable" };
        delete groups.activity;
      }
    }

    // BF-162: mode tampilan adalah preferensi per PERAMBAN (localStorage `bf_mode`),
    // sedangkan `prefs.mode` hanya ada untuk pengguna yang masuk — perangkat hasil pairing
    // tidak punya baris `user_preferences`. Tanpa petunjuk dari klien, perangkat kasir
    // selalu mendapat mode bisnis (sering "advanced") meski tombolnya sudah "Mode Sederhana",
    // sehingga kartu Lanjutan tetap tampil. Petunjuk `mode` hanya mengatur kartu mana yang
    // ditampilkan (bukan izin/data), jadi aman diterima dari klien; nilai tak dikenal diabaikan.
    const modeHint = query.get("mode");
    const mode = modeHint === "simple" || modeHint === "advanced" ? modeHint : prefs.mode;

    return {
      from,
      to,
      timezone: biz.timezone,
      currency: biz.currency,
      business: biz.name,
      mode,
      user: { name: header.userName },
      greeting: prefs.greeting,
      displayName: prefs.displayName,
      subtitle: prefs.subtitle,
      range: prefs.range,
      groups,
      activity: activityBody,
      generatedAt: new Date().toISOString(),
    };
    } finally {
      releaseHeavy();
    }
    });
    return Response.json(body, { headers: { "Cache-Control": "private, no-store" } });
    } catch (err) {
      // Diagnosis sementara R26: detail hanya ke log server, tidak ke klien.
      console.error("[dashboard.summary]", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
      throw err;
    }
  }),

  /* Preferensi Beranda: rentang tersimpan per pengguna, sapaan, nama panggilan, mode. */
  r("GET", "/v6/dashboard/prefs", {}, async ({ ctx, tx }) => {
    const p = await readPrefs(tx, ctx);
    return { item: p };
  }),

  r("PATCH", "/v6/dashboard/prefs", {}, async ({ ctx, json, tx }) => {
    const safeText = (max: number) =>
      z
        .string()
        .trim()
        .min(1)
        .max(max, `Maksimal ${max} karakter`)
        // Teks polos: tag HTML ditolak di permukaan (bukan "dibersihkan diam-diam"),
        // dan React tetap meng-escape saat render (dua lapis).
        .refine((v) => !/[<>]/.test(v), { message: "Teks tidak boleh memuat karakter < atau >" });
    const b = await json(
      z.object({
        range: z
          .union([z.enum(PRESETS), z.object({ from: z.string().regex(dateRe), to: z.string().regex(dateRe) })])
          .nullable()
          .optional(),
        greeting: safeText(80).nullable().optional(),
        displayName: safeText(40).nullable().optional(),
        subtitle: safeText(140).nullable().optional(),
        mode: z.enum(["simple", "advanced"]).optional(),
      }),
    );
    if (b.subtitle !== undefined && ctx.role !== "owner") {
      throw new HttpError(403, "Subjudul Beranda hanya dapat diubah pemilik.", "forbidden");
    }
    if (!ctx.ownerId) throw new HttpError(403, "Preferensi Beranda hanya untuk pengguna yang masuk.", "no_user");

    const current = await readPrefs(tx, ctx);
    const dash: Record<string, unknown> = { ...(typeof current.range === "object" && current.range ? {} : {}) };
    const existing = await tx.execute(sql`
      select dashboard from user_preferences where workspace_id = ${ctx.workspaceId} and user_id = ${ctx.ownerId}`);
    const prevDash = ((existing.rows[0] as { dashboard?: Record<string, unknown> } | undefined)?.dashboard ?? {}) as Record<string, unknown>;
    Object.assign(dash, prevDash);
    if (b.range !== undefined) dash.range = b.range;
    if (b.mode !== undefined) dash.mode = b.mode;

    await tx.execute(sql`select set_config('app.user_id', ${ctx.ownerId}, true)`);
    await tx.execute(sql`
      insert into user_preferences (workspace_id, user_id, dashboard, greeting, display_name)
      values (${ctx.workspaceId}, ${ctx.ownerId}, ${JSON.stringify(dash)}::jsonb, ${b.greeting ?? null}, ${b.displayName ?? null})
      on conflict (workspace_id, user_id) do update set
        dashboard = ${JSON.stringify(dash)}::jsonb,
        greeting = ${b.greeting === undefined ? sql`user_preferences.greeting` : sql`${b.greeting}`},
        display_name = ${b.displayName === undefined ? sql`user_preferences.display_name` : sql`${b.displayName}`},
        updated_at = now()`);

    if (b.subtitle !== undefined) {
      await tx.execute(sql`
        insert into workspace_identity (workspace_id, tagline, updated_by)
        values (${ctx.workspaceId}, ${b.subtitle}, ${ctx.ownerId})
        on conflict (workspace_id) do update set tagline = ${b.subtitle}, updated_by = ${ctx.ownerId}, updated_at = now()`);
    }
    await audit(tx, ctx, "update", "dashboard_prefs", ctx.workspaceId, {
      fields: Object.keys(b),
    });
    const next = await readPrefs(tx, ctx);
    return { item: next };
  }),
];

type Prefs = { mode: "simple" | "advanced"; greeting: string | null; displayName: string | null; subtitle: string | null; range: unknown };

type DashboardBusiness = { id: string; name: string; currency: string; timezone: string };

/**
 * Satu pernyataan untuk seluruh "kepala" Beranda: bisnis (zona waktu/mata uang/nama),
 * identitas workspace, preferensi pengguna (own-row RLS), dan nama pengguna. Sebelumnya
 * lima round-trip terpisah (getBusiness, settings, workspace_identity, set_config user_id,
 * user_preferences, nama user) — dipangkas demi §C.11.
 */
async function readHeader(tx: DB, ctx: Ctx): Promise<{ biz: DashboardBusiness; prefs: Prefs; userName: string | null }> {
  const owner = ctx.ownerId ?? "";
  const res = await tx.execute(sql`
    select b.id, b.name, b.currency, b.timezone, b.settings,
           (select i.tagline from workspace_identity i where i.workspace_id = ${ctx.workspaceId}) as tagline,
           (select u.name from "user" u where u.id = ${owner}) as "userName",
           (select json_build_object('dashboard', p.dashboard, 'greeting', p.greeting,
                                     'displayName', p.display_name)
              from user_preferences p
             where p.workspace_id = ${ctx.workspaceId} and p.user_id = ${owner}) as pref
      from businesses b
     where b.id = ${ctx.businessId} and b.workspace_id = ${ctx.workspaceId}`);
  type Row = DashboardBusiness & {
    settings?: { mode?: string } | null;
    tagline: string | null;
    userName: string | null;
    pref: { dashboard?: { mode?: string; range?: unknown } | null; greeting?: string | null; displayName?: string | null } | null;
  };
  const row = res.rows[0] as Row | undefined;
  if (!row) throw new HttpError(404, "Bisnis tidak ditemukan", "not_found");
  const prefs: Prefs = { mode: "simple", greeting: null, displayName: null, subtitle: null, range: null };
  if (row.settings?.mode === "advanced") prefs.mode = "advanced";
  prefs.subtitle = row.tagline ?? null;
  const p = row.pref;
  if (p?.greeting) prefs.greeting = p.greeting;
  if (p?.displayName) prefs.displayName = p.displayName;
  if (p?.dashboard?.mode === "advanced" || p?.dashboard?.mode === "simple") prefs.mode = p.dashboard.mode;
  prefs.range = p?.dashboard?.range ?? null;
  return {
    biz: { id: row.id, name: row.name, currency: row.currency, timezone: row.timezone },
    prefs,
    userName: row.userName ?? null,
  };
}

/** Baca preferensi Beranda pengguna (own-row RLS) + identitas workspace. */
async function readPrefs(tx: DB, ctx: Ctx): Promise<Prefs> {
  return (await readHeader(tx, ctx)).prefs;
}
