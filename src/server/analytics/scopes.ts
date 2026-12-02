/**
 * R29 — widget analitik per modul.
 *
 * Setiap handler membaca data NYATA dari tabel tenant (difilter `workspace_id` +
 * `business_id`, atau `owner_id` untuk ruang pribadi). Tidak ada angka contoh.
 */
import { sql } from "drizzle-orm";
import {
  centsKpi,
  countKpi,
  deltaOf,
  moneyKpi,
  moneyStr,
  n,
  pctKpi,
  textKpi,
  type AnalyticsChart,
  type AnalyticsKpi,
  type ChartPoint,
  type ChartSeries,
} from "./types";
import {
  area,
  chartOr,
  column,
  countFmt,
  butterfly,
  donut,
  fill,
  gauge,
  grouped,
  hbar,
  heat,
  lastMonths,
  moneyFmt,
  one,
  pctFmt,
  rows,
  series,
  tsRange,
  waterfall,
  widget,
  type Q,
  type R,
} from "./runtime";

type Out = { kpis: AnalyticsKpi[]; charts: AnalyticsChart[] };

const WEEKDAYS = ["Sen", "Sel", "Rab", "Kam", "Jum", "Sab", "Min"];

/** Pivot baris (label, key, value) menjadi seri grafik bertumpuk. */
function pivot(rs: R[], labels: string[], fmt: (v: unknown) => string): ChartSeries[] {
  const keys = [...new Set(rs.map((row) => String(row.key ?? "")))];
  return keys.map((key, i) =>
    series(
      `k${i}_${key.replace(/[^a-z0-9]/gi, "_")}`,
      key,
      labels.map((label) => {
        const row = rs.find((x) => String(x.label) === label && String(x.key) === key);
        const raw = row?.value ?? 0;
        return { label, value: n(raw), formatted: fmt(raw) };
      }),
    ),
  );
}

async function cashTotal(q: Q, ws = q.ws, biz = q.biz): Promise<string> {
  const r = await one(
    q.tx,
    sql`with acc as (
          select id from coa_accounts
           where workspace_id = ${ws} and business_id = ${biz}
             and subtype in ('cash', 'bank') and is_active
        )
        select coalesce(sum(l.debit - l.credit), 0)::text as total
          from journal_lines l
          join journal_entries e on e.id = l.entry_id and e.status = 'posted'
         where l.workspace_id = ${ws} and l.account_id in (select id from acc)`,
  );
  return String(r.total ?? "0");
}

async function profitSplit(q: Q): Promise<R> {
  return one(
    q.tx,
    sql`select
          coalesce(sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end)
            filter (where e.entry_date between ${q.from}::date and ${q.to}::date), 0)::text as revenue,
          coalesce(sum(case when a.type = 'expense' then l.debit - l.credit else 0 end)
            filter (where e.entry_date between ${q.from}::date and ${q.to}::date), 0)::text as expense,
          (coalesce(sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end)
            filter (where e.entry_date between ${q.from}::date and ${q.to}::date), 0)
           - coalesce(sum(case when a.type = 'expense' then l.debit - l.credit else 0 end)
            filter (where e.entry_date between ${q.from}::date and ${q.to}::date), 0))::text as net,
          coalesce(sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end)
            filter (where e.entry_date between ${q.prevFrom}::date and ${q.prevTo}::date), 0)::text as "prevRevenue",
          coalesce(sum(case when a.type = 'expense' then l.debit - l.credit else 0 end)
            filter (where e.entry_date between ${q.prevFrom}::date and ${q.prevTo}::date), 0)::text as "prevExpense"
        from journal_entries e
        join journal_lines l on l.entry_id = e.id
        join coa_accounts a on a.id = l.account_id
       where e.workspace_id = ${q.ws} and e.business_id = ${q.biz} and e.status = 'posted'
         and e.entry_date between ${q.prevFrom}::date and ${q.to}::date
         and a.type in ('revenue', 'expense')`,
  );
}

async function invoiceSplit(q: Q): Promise<R> {
  const now = tsRange(q.tz, q.from, q.to);
  const prev = tsRange(q.tz, q.prevFrom, q.prevTo);
  return one(
    q.tx,
    sql`select
          count(*) filter (where issued_at >= ${now.lo} and issued_at < ${now.hi})::int as "count",
          coalesce(sum(total) filter (where issued_at >= ${now.lo} and issued_at < ${now.hi}), 0)::text as gross,
          coalesce(sum(paid) filter (where issued_at >= ${now.lo} and issued_at < ${now.hi}), 0)::text as paid,
          coalesce(sum(total) filter (where issued_at >= ${prev.lo} and issued_at < ${prev.hi}), 0)::text as "prevGross"
        from invoices
       where workspace_id = ${q.ws} and business_id = ${q.biz} and status <> 'reversed'
         and issued_at >= ${prev.lo} and issued_at < ${now.hi}`,
  );
}

/* ── Keuangan ──────────────────────────────────────────────────────────────────────── */

async function finance(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "finance_kpi", async () => {
      const p = await profitSplit(q);
      const cash = await cashTotal(q);
      return [
        moneyKpi("cash_total", "Kas & Bank", cash, q.currency),
        moneyKpi("income", "Pemasukan", p.revenue, q.currency, deltaOf(n(p.revenue), n(p.prevRevenue))),
        moneyKpi("expense", "Beban", p.expense, q.currency, deltaOf(n(p.expense), n(p.prevExpense))),
        moneyKpi("net", "Laba Bersih", p.net, q.currency),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "finance_flow", { id: "income_vs_expense", title: "Pemasukan vs Beban", type: "grouped" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(e.entry_date, ${q.pattern}) as label,
              sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end)::text as income,
              sum(case when a.type = 'expense' then l.debit - l.credit else 0 end)::text as expense
            from journal_entries e
            join journal_lines l on l.entry_id = e.id
            join coa_accounts a on a.id = l.account_id
           where e.workspace_id = ${q.ws} and e.business_id = ${q.biz} and e.status = 'posted'
             and e.entry_date between ${q.from}::date and ${q.to}::date
             and a.type in ('revenue', 'expense')
           group by 1 order by 1`,
      );
      const fmt = moneyFmt(q.currency);
      return grouped("income_vs_expense", "Pemasukan vs Beban", [
        series("income", "Pemasukan", fill(q.labels, rs, "income", fmt)),
        series("expense", "Beban", fill(q.labels, rs, "expense", fmt)),
      ]);
    }),
  );

  charts.push(
    await chartOr(q.tx, "finance_expense_mix", { id: "expense_mix", title: "Komposisi beban", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select a.name as label, sum(l.debit - l.credit)::text as value
              from journal_entries e
              join journal_lines l on l.entry_id = e.id
              join coa_accounts a on a.id = l.account_id
             where e.workspace_id = ${q.ws} and e.business_id = ${q.biz} and e.status = 'posted'
               and e.entry_date between ${q.from}::date and ${q.to}::date
               and a.type = 'expense'
             group by a.name order by 2 desc limit 8`,
      );
      return donut(
        "expense_mix",
        "Komposisi beban",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "finance_cash_monthly", { id: "cash_monthly", title: "Arus kas bersih per bulan", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(e.entry_date, 'YYYY-MM') as label, sum(l.debit - l.credit)::text as value
              from journal_entries e
              join journal_lines l on l.entry_id = e.id
              join coa_accounts a on a.id = l.account_id
             where e.workspace_id = ${q.ws} and e.business_id = ${q.biz} and e.status = 'posted'
               and a.subtype in ('cash', 'bank')
               and e.entry_date >= date_trunc('month', (${q.to}::date - interval '11 months'))::date
               and e.entry_date <= ${q.to}::date
             group by 1 order by 1`,
      );
      return column("cash_monthly", "Arus kas bersih per bulan", fill(q.months12, rs, "value", moneyFmt(q.currency)));
    }),
  );

  return { kpis, charts };
}

/* ── Penjualan ─────────────────────────────────────────────────────────────────────── */

async function sales(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "sales_kpi", async () => {
      const s = await invoiceSplit(q);
      const count = n(s.count);
      const gross = n(s.gross);
      return [
        moneyKpi("sales_gross", "Penjualan Bruto", s.gross, q.currency, deltaOf(gross, n(s.prevGross))),
        moneyKpi("sales_paid", "Pembayaran Tercatat", s.paid, q.currency),
        countKpi("sales_count", "Jumlah Faktur", count),
        moneyKpi("sales_avg", "Rata-rata Nilai", count ? String(gross / count) : "0", q.currency),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];
  const now = tsRange(q.tz, q.from, q.to);
  const prev = tsRange(q.tz, q.prevFrom, q.prevTo);

  charts.push(
    await chartOr(q.tx, "sales_daily", { id: "sales_daily", title: "Penjualan per periode", type: "area" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(issued_at at time zone ${q.tz}, ${q.pattern}) as label, sum(total)::text as value
              from invoices
             where workspace_id = ${q.ws} and business_id = ${q.biz} and status <> 'reversed'
               and issued_at >= ${now.lo} and issued_at < ${now.hi}
             group by 1 order by 1`,
      );
      const rsPrev = await rows(
        q.tx,
        sql`select to_char(issued_at at time zone ${q.tz}, ${q.pattern}) as label, sum(total)::text as value
              from invoices
             where workspace_id = ${q.ws} and business_id = ${q.biz} and status <> 'reversed'
               and issued_at >= ${prev.lo} and issued_at < ${prev.hi}
             group by 1 order by 1`,
      );
      const fmt = moneyFmt(q.currency);
      const prevLabels = rsPrev.map((row) => String(row.label));
      return area("sales_daily", "Penjualan per periode", [
        series("now", "Periode ini", fill(q.labels, rs, "value", fmt)),
        series("prev", "Periode lalu", fill(prevLabels, rsPrev, "value", fmt)),
      ]);
    }),
  );

  charts.push(
    await chartOr(q.tx, "sales_weekday", { id: "sales_weekday", title: "Penjualan per hari", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select extract(isodow from (issued_at at time zone ${q.tz}))::int as dow, sum(total)::text as value
              from invoices
             where workspace_id = ${q.ws} and business_id = ${q.biz} and status <> 'reversed'
               and issued_at >= ${now.lo} and issued_at < ${now.hi}
             group by 1 order by 1`,
      );
      const map = new Map(rs.map((row) => [Number(row.dow), row.value]));
      const fmt = moneyFmt(q.currency);
      const points: ChartPoint[] = WEEKDAYS.map((label, i) => {
        const raw = map.get(i + 1) ?? 0;
        return { label, value: n(raw), formatted: fmt(raw) };
      });
      return column("sales_weekday", "Penjualan per hari", points);
    }),
  );

  charts.push(
    await chartOr(q.tx, "sales_channel", { id: "sales_channel", title: "Penjualan per kanal", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(channel, ''), 'lainnya') as label, sum(total)::text as value
              from invoices
             where workspace_id = ${q.ws} and business_id = ${q.biz} and status <> 'reversed'
               and issued_at >= ${now.lo} and issued_at < ${now.hi}
             group by 1 order by 2 desc limit 8`,
      );
      return donut(
        "sales_channel",
        "Penjualan per kanal",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Dokumen ───────────────────────────────────────────────────────────────────────── */

async function documents(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "documents_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*) filter (where status = 'issued')::int as issued,
              count(*) filter (where status = 'voided')::int as voided,
              count(*)::int as total
            from documents
           where workspace_id = ${q.ws} and business_id = ${q.biz}
             and issued_at >= ${now.lo} and issued_at < ${now.hi}`,
      );
      return [
        countKpi("docs_issued", "Dokumen terbit", r.issued),
        countKpi("docs_void", "Dokumen dibatalkan", r.voided),
        countKpi("docs_total", "Total dokumen", r.total),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "docs_monthly", { id: "docs_kind", title: "Dokumen per jenis", type: "grouped" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(issued_at at time zone ${q.tz}, ${q.pattern}) as label, kind as key, count(*)::int as value
              from documents
             where workspace_id = ${q.ws} and business_id = ${q.biz} and status = 'issued'
               and issued_at >= ${now.lo} and issued_at < ${now.hi}
             group by 1, 2 order by 1`,
      );
      return grouped("docs_kind", "Dokumen per jenis", pivot(rs, q.labels, countFmt()), true);
    }),
  );

  charts.push(
    await chartOr(q.tx, "docs_status", { id: "docs_status", title: "Status dokumen", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select status as label, count(*)::int as value
              from documents
             where workspace_id = ${q.ws} and business_id = ${q.biz}
               and issued_at >= ${now.lo} and issued_at < ${now.hi}
             group by 1 order by 2 desc`,
      );
      return donut(
        "docs_status",
        "Status dokumen",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Pesanan & booking ─────────────────────────────────────────────────────────────── */

async function bookings(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "bookings_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*)::int as total,
              count(*) filter (where (starts_at at time zone ${q.tz})::date = ${q.today}::date)::int as today,
              count(*) filter (where starts_at >= now())::int as upcoming,
              count(*) filter (where status = 'completed')::int as completed
            from bookings
           where workspace_id = ${q.ws} and business_id = ${q.biz}`,
      );
      return [
        countKpi("bookings_total", "Booking periode", r.total),
        countKpi("bookings_today", "Booking hari ini", r.today),
        countKpi("bookings_upcoming", "Booking mendatang", r.upcoming),
        countKpi("bookings_completed", "Booking selesai", r.completed),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "bookings_daily", { id: "bookings_daily", title: "Booking per periode", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(starts_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from bookings
             where workspace_id = ${q.ws} and business_id = ${q.biz}
               and starts_at >= ${now.lo} and starts_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("bookings_daily", "Booking per periode", fill(q.labels, rs, "value", countFmt()));
    }),
  );

  charts.push(
    await chartOr(q.tx, "bookings_status", { id: "bookings_status", title: "Status booking", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select status as label, count(*)::int as value
              from bookings
             where workspace_id = ${q.ws} and business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "bookings_status",
        "Status booking",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Produk & stok ─────────────────────────────────────────────────────────────────── */

async function products(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "products_kpi", async () => {
      const r = await one(
        q.tx,
        sql`with thr as (
              select coalesce((select low_stock_threshold from workspace_rules
                                where workspace_id = ${q.ws} and business_id = ${q.biz} limit 1), 5) as low
            ), stock as (
              select p.id, p.avg_cost, p.is_active, p.track_stock, p.kind,
                     coalesce(sum(m.quantity), 0) as on_hand,
                     coalesce(nullif(p.reorder_level, 0), (select low from thr)) as reorder
                from products p
                left join stock_movements m on m.product_id = p.id
               where p.workspace_id = ${q.ws} and p.business_id = ${q.biz}
               group by p.id
            )
            select
              count(*) filter (where is_active and kind = 'product')::int as active,
              coalesce(sum(case when track_stock then on_hand * coalesce(avg_cost, 0) else 0 end), 0)::text as value,
              count(*) filter (where is_active and track_stock and on_hand <= reorder and on_hand > 0)::int as low,
              count(*) filter (where is_active and track_stock and on_hand <= 0)::int as out
            from stock`,
      );
      return [
        moneyKpi("stock_value", "Nilai Persediaan", r.value, q.currency),
        countKpi("stock_active", "SKU aktif", r.active),
        countKpi("stock_low", "Stok menipis", r.low),
        countKpi("stock_out", "Stok habis", r.out),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "stock_value_category", { id: "stock_value_category", title: "Nilai stok per kategori", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(p.category, ''), 'Tanpa kategori') as label,
              sum(coalesce(s.on_hand, 0) * coalesce(p.avg_cost, 0))::text as value
            from products p
            left join (select product_id, sum(quantity) as on_hand from stock_movements
                        where workspace_id = ${q.ws} group by product_id) s on s.product_id = p.id
           where p.workspace_id = ${q.ws} and p.business_id = ${q.biz} and p.is_active and p.track_stock
           group by 1 having sum(coalesce(s.on_hand, 0) * coalesce(p.avg_cost, 0)) <> 0
           order by 2 desc limit 8`,
      );
      return donut(
        "stock_value_category",
        "Nilai stok per kategori",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "stock_flow", { id: "stock_flow", title: "Stok masuk vs keluar", type: "area" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(created_at at time zone ${q.tz}, ${q.pattern}) as label,
              sum(case when quantity > 0 then quantity else 0 end)::text as masuk,
              sum(case when quantity < 0 then -quantity else 0 end)::text as keluar
            from stock_movements
           where workspace_id = ${q.ws} and business_id = ${q.biz}
             and created_at >= ${tsRange(q.tz, q.from, q.to).lo}
             and created_at < ${tsRange(q.tz, q.from, q.to).hi}
           group by 1 order by 1`,
      );
      const fmt = (v: unknown) => new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 }).format(n(v));
      return area("stock_flow", "Stok masuk vs keluar", [
        series("in", "Masuk", fill(q.labels, rs, "masuk", fmt)),
        series("out", "Keluar", fill(q.labels, rs, "keluar", fmt)),
      ]);
    }),
  );

  return { kpis, charts };
}

/** Label nilai non-uang (jumlah unit/hari/minggu). */
const unitFmt = (suffix: string) => (v: unknown) => `${new Intl.NumberFormat("id-ID").format(n(v))} ${suffix}`;

/* ── Pembelian ─────────────────────────────────────────────────────────────────────── */

async function purchasing(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "purchasing_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              coalesce(sum(po.total) filter (where po.ordered_at >= ${now.lo} and po.ordered_at < ${now.hi}), 0)::text as "poValue",
              (count(po.id) filter (where po.ordered_at >= ${now.lo} and po.ordered_at < ${now.hi}))::int as "poCount",
              coalesce((select sum(b.total - b.paid) from supplier_bills b
                         where b.workspace_id = ${q.ws} and b.business_id = ${q.biz} and b.status <> 'paid'), 0)::text as payables,
              (select count(*) from suppliers s
                where s.workspace_id = ${q.ws} and s.business_id = ${q.biz} and s.is_active)::int as suppliers
            from purchase_orders po
           where po.workspace_id = ${q.ws} and po.business_id = ${q.biz}`,
      );
      return [
        moneyKpi("po_value", "Nilai pembelian", r.poValue, q.currency),
        countKpi("po_count", "Pesanan pembelian", r.poCount),
        moneyKpi("payables", "Utang supplier", r.payables, q.currency),
        countKpi("suppliers_active", "Supplier aktif", r.suppliers),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "purchasing_monthly", { id: "purchases_monthly", title: "Pembelian per bulan", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(po.ordered_at at time zone ${q.tz}, 'YYYY-MM') as label, sum(po.total)::text as value
              from purchase_orders po
             where po.workspace_id = ${q.ws} and po.business_id = ${q.biz}
               and po.ordered_at >= (${q.months12[0]} || '-01')::date
               and po.ordered_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("purchases_monthly", "Pembelian per bulan", fill(q.months12, rs, "value", moneyFmt(q.currency)));
    }),
  );

  charts.push(
    await chartOr(q.tx, "purchasing_status", { id: "bill_status", title: "Status tagihan supplier", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select b.status as label, count(*)::int as value
              from supplier_bills b
             where b.workspace_id = ${q.ws} and b.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "bill_status",
        "Status tagihan supplier",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "purchasing_top", { id: "top_suppliers", title: "Supplier teratas", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(s.name, 'Tanpa supplier') as label, sum(b.total)::text as value
              from supplier_bills b left join suppliers s on s.id = b.supplier_id
             where b.workspace_id = ${q.ws} and b.business_id = ${q.biz}
             group by 1 order by 2 desc limit 8`,
      );
      return hbar(
        "top_suppliers",
        "Supplier teratas",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Supplier ──────────────────────────────────────────────────────────────────────── */

async function suppliers(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "suppliers_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from suppliers s where s.workspace_id = ${q.ws} and s.business_id = ${q.biz})::int as total,
              (select count(*) from suppliers s where s.workspace_id = ${q.ws} and s.business_id = ${q.biz} and s.is_active)::int as active,
              coalesce((select sum(b.total) from supplier_bills b where b.workspace_id = ${q.ws} and b.business_id = ${q.biz}), 0)::text as billed,
              coalesce((select sum(b.total - b.paid) from supplier_bills b where b.workspace_id = ${q.ws} and b.business_id = ${q.biz} and b.status <> 'paid'), 0)::text as outstanding`,
      );
      return [
        countKpi("suppliers_total", "Jumlah supplier", r.total),
        countKpi("suppliers_active", "Supplier aktif", r.active),
        moneyKpi("supplier_billed", "Total tagihan", r.billed, q.currency),
        moneyKpi("supplier_outstanding", "Belum dibayar", r.outstanding, q.currency),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "suppliers_top", { id: "supplier_spend", title: "Belanja per supplier", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select s.name as label, sum(b.total)::text as value
              from supplier_bills b join suppliers s on s.id = b.supplier_id
             where b.workspace_id = ${q.ws} and b.business_id = ${q.biz}
             group by 1 order by 2 desc limit 8`,
      );
      return hbar(
        "supplier_spend",
        "Belanja per supplier",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "suppliers_monthly", { id: "supplier_monthly", title: "Pembelian per bulan", type: "area" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(b.created_at at time zone ${q.tz}, 'YYYY-MM') as label, sum(b.total)::text as value
              from supplier_bills b
             where b.workspace_id = ${q.ws} and b.business_id = ${q.biz}
               and b.created_at >= ${tsRange(q.tz, `${q.months12[0]}-01`, q.to).lo}
             group by 1 order by 1`,
      );
      return area("supplier_monthly", "Pembelian per bulan", [
        series("spend", "Tagihan", fill(q.months12, rs, "value", moneyFmt(q.currency))),
      ]);
    }),
  );

  return { kpis, charts };
}

/* ── CRM ───────────────────────────────────────────────────────────────────────────── */

async function crm(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "crm_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from clients c where c.workspace_id = ${q.ws} and c.business_id = ${q.biz})::int as total,
              (select count(*) from clients c where c.workspace_id = ${q.ws} and c.business_id = ${q.biz}
                 and c.created_at >= ${now.lo} and c.created_at < ${now.hi})::int as fresh,
              coalesce((select sum(i.total - i.paid) from invoices i
                         where i.workspace_id = ${q.ws} and i.business_id = ${q.biz}
                           and i.status in ('unpaid', 'partial', 'open')), 0)::text as receivable,
              (select count(distinct cl.id) from invoices i join clients cl on cl.id = i.client_id
                where i.workspace_id = ${q.ws} and i.business_id = ${q.biz}
                  and i.status in ('unpaid', 'partial', 'open') and i.due_date < ${q.today}::date)::int as overdue`,
      );
      return [
        countKpi("clients_total", "Jumlah klien", r.total),
        countKpi("clients_new", "Klien baru", r.fresh),
        moneyKpi("receivable", "Piutang berjalan", r.receivable, q.currency),
        countKpi("clients_overdue", "Klien menunggak", r.overdue),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "crm_new", { id: "clients_new", title: "Klien baru per periode", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(c.created_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from clients c
             where c.workspace_id = ${q.ws} and c.business_id = ${q.biz}
               and c.created_at >= ${now.lo} and c.created_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("clients_new", "Klien baru per periode", fill(q.labels, rs, "value", countFmt()));
    }),
  );

  charts.push(
    await chartOr(q.tx, "crm_receivable", { id: "receivable_client", title: "Piutang per klien", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(cl.name, 'Umum') as label, sum(i.total - i.paid)::text as value
              from invoices i left join clients cl on cl.id = i.client_id
             where i.workspace_id = ${q.ws} and i.business_id = ${q.biz}
               and i.status in ('unpaid', 'partial', 'open')
             group by 1 having sum(i.total - i.paid) > 0 order by 2 desc limit 8`,
      );
      return hbar(
        "receivable_client",
        "Piutang per klien",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "crm_type", { id: "client_type", title: "Klien per tipe", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(c.type, ''), 'lainnya') as label, count(*)::int as value
              from clients c
             where c.workspace_id = ${q.ws} and c.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "client_type",
        "Klien per tipe",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Marketplace ──────────────────────────────────────────────────────────────────── */

async function marketplace(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "marketplace_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              coalesce(sum(o.gross_amount), 0)::text as gross,
              coalesce(sum(o.net_amount), 0)::text as net,
              coalesce(sum(o.platform_fee), 0)::text as fee,
              count(*)::int as orders
            from marketplace_orders o
           where o.workspace_id = ${q.ws} and o.business_id = ${q.biz}
             and o.occurred_on between ${q.from}::date and ${q.to}::date`,
      );
      return [
        moneyKpi("mp_gross", "Penjualan bruto", r.gross, q.currency),
        moneyKpi("mp_net", "Penerimaan bersih", r.net, q.currency),
        moneyKpi("mp_fee", "Biaya platform", r.fee, q.currency),
        countKpi("mp_orders", "Jumlah pesanan", r.orders),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "mp_daily", { id: "mp_daily", title: "Pesanan per periode", type: "area" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(o.occurred_on, ${q.pattern}) as label,
              sum(o.net_amount)::text as net, sum(o.gross_amount)::text as gross
            from marketplace_orders o
           where o.workspace_id = ${q.ws} and o.business_id = ${q.biz}
             and o.occurred_on between ${q.from}::date and ${q.to}::date
           group by 1 order by 1`,
      );
      const fmt = moneyFmt(q.currency);
      return area("mp_daily", "Pesanan per periode", [
        series("gross", "Bruto", fill(q.labels, rs, "gross", fmt)),
        series("net", "Bersih", fill(q.labels, rs, "net", fmt)),
      ]);
    }),
  );

  charts.push(
    await chartOr(q.tx, "mp_channel", { id: "mp_channel", title: "Pesanan per kanal", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(ch.name, 'Tanpa kanal') as label, sum(o.net_amount)::text as value
              from marketplace_orders o left join marketplace_channels ch on ch.id = o.channel_id
             where o.workspace_id = ${q.ws} and o.business_id = ${q.biz}
               and o.occurred_on between ${q.from}::date and ${q.to}::date
             group by 1 order by 2 desc limit 8`,
      );
      return donut(
        "mp_channel",
        "Pesanan per kanal",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "mp_status", { id: "mp_status", title: "Status pesanan", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(o.status, ''), 'tanpa status') as label, count(*)::int as value
              from marketplace_orders o
             where o.workspace_id = ${q.ws} and o.business_id = ${q.biz}
               and o.occurred_on between ${q.from}::date and ${q.to}::date
             group by 1 order by 2 desc limit 8`,
      );
      return donut(
        "mp_status",
        "Status pesanan",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Pemetaan SKU ─────────────────────────────────────────────────────────────────── */

async function skuMapping(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "sku_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from marketplace_channels ch
                where ch.workspace_id = ${q.ws} and ch.business_id = ${q.biz} and ch.is_active)::int as channels,
              (select count(*) from marketplace_listings l
                where l.workspace_id = ${q.ws} and l.business_id = ${q.biz})::int as listings,
              (select count(*) from marketplace_listings l
                where l.workspace_id = ${q.ws} and l.business_id = ${q.biz} and l.product_id is not null)::int as mapped,
              (select count(*) from products p
                where p.workspace_id = ${q.ws} and p.business_id = ${q.biz} and p.is_active
                  and coalesce(p.sku, '') <> '')::int as skus`,
      );
      return [
        countKpi("sku_channels", "Kanal aktif", r.channels),
        countKpi("sku_listings", "Listing marketplace", r.listings),
        countKpi("sku_mapped", "Listing terpetakan", r.mapped),
        countKpi("sku_products", "Produk ber-SKU", r.skus),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "sku_channel", { id: "sku_channel", title: "Listing per kanal", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select ch.name as label, count(l.id)::int as value
              from marketplace_channels ch
              left join marketplace_listings l on l.channel_id = ch.id
             where ch.workspace_id = ${q.ws} and ch.business_id = ${q.biz}
             group by 1 order by 2 desc limit 8`,
      );
      return hbar(
        "sku_channel",
        "Listing per kanal",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "sku_status", { id: "sku_status", title: "Status listing", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(l.status, ''), 'tanpa status') as label, count(*)::int as value
              from marketplace_listings l
             where l.workspace_id = ${q.ws} and l.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "sku_status",
        "Status listing",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Bank ──────────────────────────────────────────────────────────────────────────── */

async function bank(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "bank_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from bank_statement_lines l
                where l.workspace_id = ${q.ws} and l.published_at is null)::int as unmatched,
              coalesce((select sum(abs(l.amount)) from bank_statement_lines l
                         where l.workspace_id = ${q.ws} and l.direction = 'credit'
                           and l.posted_on between ${q.from}::date and ${q.to}::date), 0)::text as inflow,
              coalesce((select sum(abs(l.amount)) from bank_statement_lines l
                         where l.workspace_id = ${q.ws} and l.direction = 'debit'
                           and l.posted_on between ${q.from}::date and ${q.to}::date), 0)::text as outflow,
              coalesce((select l.balance from bank_statement_lines l
                         where l.workspace_id = ${q.ws} and l.balance is not null
                         order by l.posted_on desc, l.seq desc limit 1), null)::text as balance`,
      );
      return [
        r.balance == null
          ? textKpi("bank_balance", "Saldo rekening", "Tidak tersedia")
          : centsKpi("bank_balance", "Saldo rekening", r.balance, q.currency),
        centsKpi("bank_in", "Dana masuk", r.inflow, q.currency),
        centsKpi("bank_out", "Dana keluar", r.outflow, q.currency),
        countKpi("bank_unmatched", "Baris belum cocok", r.unmatched),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "bank_flow", { id: "bank_flow", title: "Arus rekening per periode", type: "area" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(l.posted_on, ${q.pattern}) as label,
              (sum(abs(l.amount)) filter (where l.direction = 'credit') / 100.0)::text as masuk,
              (sum(abs(l.amount)) filter (where l.direction = 'debit') / 100.0)::text as keluar
            from bank_statement_lines l
           where l.workspace_id = ${q.ws}
             and l.posted_on between ${q.from}::date and ${q.to}::date
           group by 1 order by 1`,
      );
      const fmt = moneyFmt(q.currency);
      return area("bank_flow", "Arus rekening per periode", [
        series("in", "Masuk", fill(q.labels, rs, "masuk", fmt)),
        series("out", "Keluar", fill(q.labels, rs, "keluar", fmt)),
      ]);
    }),
  );

  charts.push(
    await chartOr(q.tx, "bank_direction", { id: "bank_direction", title: "Baris belum cocok", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(l.direction, ''), 'lainnya') as label, count(*)::int as value
              from bank_statement_lines l
             where l.workspace_id = ${q.ws} and l.published_at is null
             group by 1 order by 2 desc`,
      );
      return donut(
        "bank_direction",
        "Baris belum cocok",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "bank_recon", { id: "bank_recon", title: "Selisih rekonsiliasi", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select r.statement_date::text as label, (r.difference::numeric / 100)::text as value
              from bank_reconciliations r
             where r.workspace_id = ${q.ws}
             order by r.statement_date desc limit 12`,
      );
      return column("bank_recon", "Selisih rekonsiliasi", fill(rs.map((row) => String(row.label)).reverse(), rs.slice().reverse(), "value", moneyFmt(q.currency)));
    }),
  );

  return { kpis, charts };
}

/* ── Storefront ───────────────────────────────────────────────────────────────────── */

async function storefront(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "storefront_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from storefronts s where s.workspace_id = ${q.ws} and s.business_id = ${q.biz})::int as total,
              (select count(*) from storefronts s where s.workspace_id = ${q.ws} and s.business_id = ${q.biz} and s.is_published)::int as published,
              (select count(*) from marketplace_listings l
                where l.workspace_id = ${q.ws} and l.business_id = ${q.biz})::int as listings,
              (select count(*) from rfq_requests r
                where r.workspace_id = ${q.ws} and r.business_id = ${q.biz} and r.status <> 'closed')::int as rfq`,
      );
      return [
        countKpi("store_total", "Storefront", r.total),
        countKpi("store_published", "Tayang", r.published),
        countKpi("store_listings", "Produk tayang", r.listings),
        countKpi("store_rfq", "Permintaan penawaran", r.rfq),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "store_listings", { id: "store_listings", title: "Produk tayang per kanal", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select ch.name as label, count(l.id)::int as value
              from marketplace_channels ch
              left join marketplace_listings l on l.channel_id = ch.id
             where ch.workspace_id = ${q.ws} and ch.business_id = ${q.biz}
             group by 1 order by 2 desc limit 8`,
      );
      return hbar(
        "store_listings",
        "Produk tayang per kanal",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "store_rfq", { id: "store_rfq", title: "Status permintaan", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(r.status, ''), 'tanpa status') as label, count(*)::int as value
              from rfq_requests r
             where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "store_rfq",
        "Status permintaan",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── RFQ ───────────────────────────────────────────────────────────────────────────── */

async function rfq(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "rfq_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from rfq_requests r
                where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
                  and r.created_at >= ${now.lo} and r.created_at < ${now.hi})::int as requests,
              coalesce((select sum(qt.amount) from rfq_quotes qt
                         where qt.workspace_id = ${q.ws} and qt.business_id = ${q.biz}
                           and qt.created_at >= ${now.lo} and qt.created_at < ${now.hi}), 0)::text as quoted,
              (select count(*) from rfq_quotes qt
                where qt.workspace_id = ${q.ws} and qt.business_id = ${q.biz} and qt.status = 'accepted')::int as accepted,
              (select count(*) from rfq_requests r
                where r.workspace_id = ${q.ws} and r.business_id = ${q.biz})::int as total`,
      );
      return [
        countKpi("rfq_requests", "Permintaan periode", r.requests),
        moneyKpi("rfq_quoted", "Nilai penawaran", r.quoted, q.currency),
        countKpi("rfq_accepted", "Penawaran diterima", r.accepted),
        pctKpi("rfq_rate", "Tingkat penerimaan", r.total ? Math.round((n(r.accepted) / n(r.total)) * 1000) / 10 : null, "Belum ada permintaan"),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "rfq_daily", { id: "rfq_daily", title: "Permintaan per periode", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(r.created_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from rfq_requests r
             where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
               and r.created_at >= ${now.lo} and r.created_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("rfq_daily", "Permintaan per periode", fill(q.labels, rs, "value", countFmt()));
    }),
  );

  charts.push(
    await chartOr(q.tx, "rfq_status", { id: "rfq_status", title: "Status permintaan", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(r.status, ''), 'tanpa status') as label, count(*)::int as value
              from rfq_requests r
             where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "rfq_status",
        "Status permintaan",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── SDM ───────────────────────────────────────────────────────────────────────────── */

async function hr(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "hr_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from employees e
                where e.workspace_id = ${q.ws} and e.business_id = ${q.biz})::int as employees,
              (select count(*) from employees e
                where e.workspace_id = ${q.ws} and e.business_id = ${q.biz} and e.status = 'active')::int as active,
              coalesce((select sum(p.total_net) from payroll_runs p
                         where p.workspace_id = ${q.ws}), 0)::text as payroll,
              (select count(*) from attendance t
                where t.workspace_id = ${q.ws} and t.business_id = ${q.biz}
                  and t.work_date between ${q.from}::date and ${q.to}::date)::int as attendance,
              (select count(*) from attendance t
                where t.workspace_id = ${q.ws} and t.business_id = ${q.biz}
                  and t.work_date between ${q.from}::date and ${q.to}::date
                  and t.status = 'hadir')::int as present`,
      );
      return [
        countKpi("hr_employees", "Karyawan", r.employees),
        countKpi("hr_active", "Karyawan aktif", r.active),
        centsKpi("hr_payroll", "Payroll bersih", r.payroll, q.currency),
        pctKpi("hr_present", "Kehadiran", r.attendance ? Math.round((n(r.present) / n(r.attendance)) * 1000) / 10 : null, "Belum ada absensi"),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "hr_dept", { id: "hr_dept", title: "Karyawan per departemen", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(e.department, ''), 'Tanpa departemen') as label, count(*)::int as value
              from employees e
             where e.workspace_id = ${q.ws} and e.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "hr_dept",
        "Karyawan per departemen",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "hr_payroll", { id: "hr_payroll", title: "Payroll per bulan", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select p.period_month as label, (sum(p.total_net)::numeric / 100)::text as value
              from payroll_runs p
             where p.workspace_id = ${q.ws}
             group by 1 order by 1`,
      );
      return column("hr_payroll", "Payroll per bulan", fill(rs.map((row) => String(row.label)), rs, "value", moneyFmt(q.currency)));
    }),
  );

  charts.push(
    await chartOr(q.tx, "hr_attendance", { id: "hr_attendance", title: "Absensi per status", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(t.status, ''), 'tanpa status') as label, count(*)::int as value
              from attendance t
             where t.workspace_id = ${q.ws} and t.business_id = ${q.biz}
               and t.work_date between ${q.from}::date and ${q.to}::date
             group by 1 order by 2 desc`,
      );
      return donut(
        "hr_attendance",
        "Absensi per status",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Tugas ─────────────────────────────────────────────────────────────────────────── */

async function tasks(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "tasks_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*)::int as total,
              (count(*) filter (where t.status <> 'done'))::int as open,
              (count(*) filter (where t.status <> 'done' and t.due_date < ${q.today}::date))::int as overdue,
              (count(*) filter (where t.status = 'done'))::int as done
            from tasks t
           where t.workspace_id = ${q.ws} and t.business_id = ${q.biz}`,
      );
      return [
        countKpi("tasks_open", "Tugas terbuka", r.open),
        countKpi("tasks_overdue", "Tugas terlambat", r.overdue),
        countKpi("tasks_done", "Tugas selesai", r.done),
        pctKpi("tasks_rate", "Tingkat selesai", r.total ? Math.round((n(r.done) / n(r.total)) * 1000) / 10 : null, "Belum ada tugas"),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "tasks_status", { id: "tasks_status", title: "Tugas per status", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(t.status, ''), 'tanpa status') as label, count(*)::int as value
              from tasks t
             where t.workspace_id = ${q.ws} and t.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "tasks_status",
        "Tugas per status",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "tasks_assignee", { id: "tasks_assignee", title: "Tugas per penanggung jawab", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(t.assignee, ''), 'Tanpa penanggung jawab') as label, count(*)::int as value
              from tasks t
             where t.workspace_id = ${q.ws} and t.business_id = ${q.biz}
             group by 1 order by 2 desc limit 8`,
      );
      return hbar(
        "tasks_assignee",
        "Tugas per penanggung jawab",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Operasional ──────────────────────────────────────────────────────────────────── */

async function operations(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "operations_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from ops_logs o
                where o.workspace_id = ${q.ws} and o.business_id = ${q.biz}
                  and o.created_at >= ${now.lo} and o.created_at < ${now.hi})::int as logs,
              (select count(*) from ops_logs o
                where o.workspace_id = ${q.ws} and o.business_id = ${q.biz}
                  and o.status in ('error', 'failed'))::int as errors,
              (select count(distinct g.device_id) from device_grants g join devices d on d.id = g.device_id
                where g.workspace_id = ${q.ws} and d.status = 'active')::int as devices,
              (select count(*) from device_grants g
                where g.workspace_id = ${q.ws} and g.status = 'active')::int as grants`,
      );
      return [
        countKpi("ops_logs", "Catatan periode", r.logs),
        countKpi("ops_errors", "Catatan bermasalah", r.errors),
        countKpi("ops_devices", "Perangkat aktif", r.devices),
        countKpi("ops_grants", "Akses aktif", r.grants),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "ops_kind", { id: "ops_kind", title: "Catatan per jenis", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(o.kind, ''), 'lainnya') as label, count(*)::int as value
              from ops_logs o
             where o.workspace_id = ${q.ws} and o.business_id = ${q.biz}
               and o.created_at >= ${now.lo} and o.created_at < ${now.hi}
             group by 1 order by 2 desc limit 8`,
      );
      return donut(
        "ops_kind",
        "Catatan per jenis",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "ops_daily", { id: "ops_daily", title: "Catatan per periode", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(o.created_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from ops_logs o
             where o.workspace_id = ${q.ws} and o.business_id = ${q.biz}
               and o.created_at >= ${now.lo} and o.created_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("ops_daily", "Catatan per periode", fill(q.labels, rs, "value", countFmt()));
    }),
  );

  return { kpis, charts };
}

/* ── Pemasaran ────────────────────────────────────────────────────────────────────── */

async function marketing(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "marketing_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*)::int as total,
              (count(*) filter (where c.status = 'active'))::int as active,
              coalesce(sum(c.budget) filter (where c.start_date between ${q.from}::date and ${q.to}::date), 0)::text as budget,
              count(distinct c.channel)::int as channels
            from campaigns c
           where c.workspace_id = ${q.ws} and c.business_id = ${q.biz}
             and c.created_at < ${now.hi}`,
      );
      return [
        countKpi("mkt_total", "Kampanye", r.total),
        countKpi("mkt_active", "Kampanye aktif", r.active),
        moneyKpi("mkt_budget", "Anggaran periode", r.budget, q.currency),
        countKpi("mkt_channels", "Kanal terpakai", r.channels),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "mkt_budget", { id: "mkt_budget", title: "Anggaran per kanal", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(c.channel, ''), 'lainnya') as label, sum(c.budget)::text as value
              from campaigns c
             where c.workspace_id = ${q.ws} and c.business_id = ${q.biz}
             group by 1 order by 2 desc limit 8`,
      );
      return donut(
        "mkt_budget",
        "Anggaran per kanal",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "mkt_status", { id: "mkt_status", title: "Kampanye per status", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(c.status, ''), 'tanpa status') as label, count(*)::int as value
              from campaigns c
             where c.workspace_id = ${q.ws} and c.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "mkt_status",
        "Kampanye per status",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Voucher ───────────────────────────────────────────────────────────────────────── */

async function vouchers(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "vouchers_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(*) from vouchers v
                where v.workspace_id = ${q.ws} and v.business_id = ${q.biz} and v.is_active)::int as active,
              (select count(*) from voucher_redemptions r
                where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
                  and r.created_at >= ${now.lo} and r.created_at < ${now.hi})::int as redemptions,
              coalesce((select sum(r.discount_amount) from voucher_redemptions r
                         where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
                           and r.created_at >= ${now.lo} and r.created_at < ${now.hi}), 0)::text as discount,
              coalesce((select sum(v.used) from vouchers v
                         where v.workspace_id = ${q.ws} and v.business_id = ${q.biz}), 0)::int as used`,
      );
      return [
        countKpi("vc_active", "Voucher aktif", r.active),
        countKpi("vc_redemptions", "Pemakaian periode", r.redemptions),
        moneyKpi("vc_discount", "Diskon diberikan", r.discount, q.currency),
        countKpi("vc_used", "Total terpakai", r.used),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "vc_daily", { id: "vc_daily", title: "Pemakaian per periode", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(r.created_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from voucher_redemptions r
             where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
               and r.created_at >= ${now.lo} and r.created_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("vc_daily", "Pemakaian per periode", fill(q.labels, rs, "value", countFmt()));
    }),
  );

  charts.push(
    await chartOr(q.tx, "vc_kind", { id: "vc_kind", title: "Voucher per jenis", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(v.kind, ''), 'lainnya') as label, count(*)::int as value
              from vouchers v
             where v.workspace_id = ${q.ws} and v.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "vc_kind",
        "Voucher per jenis",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "vc_top", { id: "vc_top", title: "Voucher teratas", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select v.code as label, count(r.id)::int as value
              from vouchers v left join voucher_redemptions r on r.voucher_id = v.id
             where v.workspace_id = ${q.ws} and v.business_id = ${q.biz}
             group by 1 order by 2 desc limit 8`,
      );
      return hbar(
        "vc_top",
        "Voucher teratas",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Proyek ────────────────────────────────────────────────────────────────────────── */

async function projects(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "projects_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*)::int as total,
              (count(*) filter (where p.status = 'active'))::int as active,
              coalesce(sum(p.budget) filter (where p.status = 'active'), 0)::text as budget,
              coalesce(round(avg(p.progress) filter (where p.status = 'active')), 0)::int as progress
            from projects p
           where p.workspace_id = ${q.ws} and p.business_id = ${q.biz}`,
      );
      return [
        countKpi("prj_total", "Proyek", r.total),
        countKpi("prj_active", "Proyek aktif", r.active),
        moneyKpi("prj_budget", "Anggaran aktif", r.budget, q.currency),
        pctKpi("prj_progress", "Progres rata-rata", r.active ? n(r.progress) : null, "Belum ada proyek aktif"),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "prj_progress", { id: "prj_progress", title: "Progres per proyek", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select p.name as label, p.progress::int as value
              from projects p
             where p.workspace_id = ${q.ws} and p.business_id = ${q.biz}
             order by p.progress desc limit 8`,
      );
      return hbar(
        "prj_progress",
        "Progres per proyek",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: `${n(row.value)}%` })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "prj_status", { id: "prj_status", title: "Proyek per status", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(p.status, ''), 'tanpa status') as label, count(*)::int as value
              from projects p
             where p.workspace_id = ${q.ws} and p.business_id = ${q.biz}
             group by 1 order by 2 desc`,
      );
      return donut(
        "prj_status",
        "Proyek per status",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Aset ──────────────────────────────────────────────────────────────────────────── */

async function assets(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "assets_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*)::int as total,
              coalesce(sum(a.cost), 0)::text as cost,
              coalesce(sum(case when coalesce(a.useful_life_months, 0) > 0
                                then a.cost / a.useful_life_months else 0 end), 0)::text as depreciation,
              count(*) filter (where a.status = 'active')::int as active
            from assets a
           where a.workspace_id = ${q.ws} and a.business_id = ${q.biz}`,
      );
      return [
        countKpi("asset_total", "Jumlah aset", r.total),
        moneyKpi("asset_cost", "Nilai perolehan", r.cost, q.currency),
        moneyKpi("asset_dep", "Penyusutan per bulan", r.depreciation, q.currency),
        countKpi("asset_active", "Aset aktif", r.active),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "asset_category", { id: "asset_category", title: "Aset per kategori", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(a.category, ''), 'Tanpa kategori') as label, sum(a.cost)::text as value
              from assets a
             where a.workspace_id = ${q.ws} and a.business_id = ${q.biz}
             group by 1 order by 2 desc limit 8`,
      );
      return donut(
        "asset_category",
        "Aset per kategori",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "asset_dep", { id: "asset_dep", title: "Penyusutan per bulan", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(a.purchase_date, 'YYYY-MM') as label,
              sum(case when coalesce(a.useful_life_months, 0) > 0
                       then a.cost / a.useful_life_months else 0 end)::text as value
              from assets a
             where a.workspace_id = ${q.ws} and a.business_id = ${q.biz} and a.purchase_date is not null
             group by 1 order by 1`,
      );
      return column(
        "asset_dep",
        "Penyusutan per bulan",
        fill(rs.map((row) => String(row.label)), rs, "value", moneyFmt(q.currency)),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Pribadi (ruang pemilik) ──────────────────────────────────────────────────────── */

async function personal(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "personal_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              coalesce(sum(t.amount) filter (where t.type = 'expense'), 0)::text as expense,
              coalesce(sum(t.amount) filter (where t.type = 'income'), 0)::text as income,
              (select coalesce(sum(g.saved_amount), 0) from personal_goals g where g.owner_id = ${q.owner})::text as saved,
              (select count(*) from personal_goals g where g.owner_id = ${q.owner})::int as goals
            from personal_transactions t
           where t.owner_id = ${q.owner}
             and t.occurred_on between ${q.from}::date and ${q.to}::date`,
      );
      return [
        moneyKpi("p_expense", "Pengeluaran", r.expense, q.currency),
        moneyKpi("p_income", "Pemasukan", r.income, q.currency),
        moneyKpi("p_net", "Arus kas pribadi", String(n(r.income) - n(r.expense)), q.currency),
        moneyKpi("p_saved", "Dana terkumpul", r.saved, q.currency),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "p_daily", { id: "p_daily", title: "Pengeluaran per periode", type: "area" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(t.occurred_on, ${q.pattern}) as label,
              sum(case when t.type = 'expense' then t.amount else 0 end)::text as keluar,
              sum(case when t.type = 'income' then t.amount else 0 end)::text as masuk
            from personal_transactions t
           where t.owner_id = ${q.owner}
             and t.occurred_on between ${q.from}::date and ${q.to}::date
           group by 1 order by 1`,
      );
      const fmt = moneyFmt(q.currency);
      return area("p_daily", "Pengeluaran per periode", [
        series("out", "Pengeluaran", fill(q.labels, rs, "keluar", fmt)),
        series("in", "Pemasukan", fill(q.labels, rs, "masuk", fmt)),
      ]);
    }),
  );

  charts.push(
    await chartOr(q.tx, "p_category", { id: "p_category", title: "Pengeluaran per kategori", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(t.category, ''), 'Tanpa kategori') as label, sum(t.amount)::text as value
              from personal_transactions t
             where t.owner_id = ${q.owner} and t.type = 'expense'
               and t.occurred_on between ${q.from}::date and ${q.to}::date
             group by 1 order by 2 desc limit 8`,
      );
      return donut(
        "p_category",
        "Pengeluaran per kategori",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "p_budget", { id: "p_budget", title: "Anggaran vs realisasi", type: "butterfly" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select b.category as label, sum(b.amount)::text as budget,
              coalesce((select sum(t.amount) from personal_transactions t
                         where t.owner_id = ${q.owner} and t.category = b.category
                           and t.type = 'expense'
                           and t.occurred_on between ${q.from}::date and ${q.to}::date), 0)::text as actual
            from personal_budgets b
           where b.owner_id = ${q.owner} and b.month between ${q.from.slice(0, 7)} and ${q.to.slice(0, 7)}
           group by b.category order by 2 desc limit 8`,
      );
      return butterfly("p_budget", "Anggaran vs realisasi", {
        leftLabel: "Anggaran",
        rightLabel: "Realisasi",
        rows: rs.map((row) => ({
          label: String(row.label ?? "Tanpa kategori"),
          left: n(row.budget),
          right: n(row.actual),
          leftFormatted: moneyStr(row.budget, q.currency),
          rightFormatted: moneyStr(row.actual, q.currency),
        })),
      });
    }),
  );

  return { kpis, charts };
}

/* ── Jembatan pribadi ↔ bisnis ────────────────────────────────────────────────────── */

async function bridge(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "bridge_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*)::int as postings,
              coalesce(sum(b.amount), 0)::text as amount,
              count(distinct b.mapping_id)::int as mappings,
              (select count(*) from bridge_mappings m
                where m.workspace_id = ${q.ws} and m.owner_id = ${q.owner} and m.is_active)::int as active
            from bridge_postings b
           where b.workspace_id = ${q.ws} and b.owner_id = ${q.owner}
             and b.posted_on between ${q.from}::date and ${q.to}::date`,
      );
      return [
        countKpi("bridge_postings", "Posting", r.postings),
        moneyKpi("bridge_amount", "Nilai dipindahkan", r.amount, q.currency),
        countKpi("bridge_mappings", "Pemetaan dipakai", r.mappings),
        countKpi("bridge_active", "Pemetaan aktif", r.active),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "bridge_daily", { id: "bridge_daily", title: "Posting per periode", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(b.posted_on, ${q.pattern}) as label, sum(b.amount)::text as value
              from bridge_postings b
             where b.workspace_id = ${q.ws} and b.owner_id = ${q.owner}
               and b.posted_on between ${q.from}::date and ${q.to}::date
             group by 1 order by 1`,
      );
      return column("bridge_daily", "Posting per periode", fill(q.labels, rs, "value", moneyFmt(q.currency)));
    }),
  );

  charts.push(
    await chartOr(q.tx, "bridge_mapping", { id: "bridge_mapping", title: "Nilai per pemetaan", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(m.label, 'Tanpa label') as label, sum(b.amount)::text as value
              from bridge_postings b left join bridge_mappings m on m.id = b.mapping_id
             where b.workspace_id = ${q.ws} and b.owner_id = ${q.owner}
             group by 1 order by 2 desc limit 8`,
      );
      return hbar(
        "bridge_mapping",
        "Nilai per pemetaan",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: moneyStr(row.value, q.currency) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Laporan ───────────────────────────────────────────────────────────────────────── */

async function reports(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "reports_kpi", async () => {
      const p = await profitSplit(q);
      const cash = await cashTotal(q);
      return [
        moneyKpi("rep_revenue", "Pemasukan", p.revenue, q.currency, deltaOf(n(p.revenue), n(p.prevRevenue))),
        moneyKpi("rep_expense", "Beban", p.expense, q.currency, deltaOf(n(p.expense), n(p.prevExpense))),
        moneyKpi("rep_net", "Laba Bersih", p.net, q.currency),
        moneyKpi("rep_cash", "Kas & Bank", cash, q.currency),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "rep_monthly", { id: "rep_monthly", title: "Ringkasan bulanan", type: "grouped" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(e.entry_date, 'YYYY-MM') as label,
              sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end)::text as income,
              sum(case when a.type = 'expense' then l.debit - l.credit else 0 end)::text as expense
            from journal_entries e
            join journal_lines l on l.entry_id = e.id
            join coa_accounts a on a.id = l.account_id
           where e.workspace_id = ${q.ws} and e.business_id = ${q.biz} and e.status = 'posted'
             and e.entry_date >= (${q.months12[0]} || '-01')::date
             and e.entry_date <= ${q.to}::date
             and a.type in ('revenue', 'expense')
           group by 1 order by 1`,
      );
      const fmt = moneyFmt(q.currency);
      return grouped("rep_monthly", "Ringkasan bulanan", [
        series("income", "Pemasukan", fill(q.months12, rs, "income", fmt)),
        series("expense", "Beban", fill(q.months12, rs, "expense", fmt)),
      ]);
    }),
  );

  charts.push(
    await chartOr(q.tx, "rep_balances", { id: "rep_balances", title: "Saldo akun terbesar", type: "hbar" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select a.name as label,
              (sum(case when a.type in ('asset', 'expense') then l.debit - l.credit
                        else l.credit - l.debit end))::text as value
              from coa_accounts a
              join journal_lines l on l.account_id = a.id
              join journal_entries e on e.id = l.entry_id and e.status = 'posted'
             where a.workspace_id = ${q.ws} and a.business_id = ${q.biz}
             group by a.name
             having abs(sum(case when a.type in ('asset', 'expense') then l.debit - l.credit
                                 else l.credit - l.debit end)) > 0
             order by 2 desc limit 8`,
      );
      return hbar(
        "rep_balances",
        "Saldo akun terbesar",
        rs.map((row) => ({
          label: String(row.label),
          value: Math.abs(n(row.value)),
          formatted: moneyStr(Math.abs(n(row.value)), q.currency),
        })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Prakiraan ────────────────────────────────────────────────────────────────────── */

async function forecast(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "forecast_kpi", async () => {
      const cash = await cashTotal(q);
      const monthly = await rows(
        q.tx,
        sql`select to_char(e.entry_date, 'YYYY-MM') as label,
              sum(case when a.type = 'revenue' then l.credit - l.debit else -1 * (l.debit - l.credit) end)::text as value
              from journal_entries e
              join journal_lines l on l.entry_id = e.id
              join coa_accounts a on a.id = l.account_id
             where e.workspace_id = ${q.ws} and e.business_id = ${q.biz} and e.status = 'posted'
               and e.entry_date >= (${q.months12[0]} || '-01')::date
               and e.entry_date <= ${q.to}::date
               and a.type in ('revenue', 'expense')
             group by 1 order by 1`,
      );
      const values = monthly.map((row) => n(row.value));
      const avg = values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0;
      const cashN = n(cash);
      const runway = avg < 0 ? Math.floor(cashN / -avg) : null;
      return [
        moneyKpi("fc_cash", "Kas saat ini", cash, q.currency),
        moneyKpi("fc_avg", "Rata-rata arus bulanan", String(avg), q.currency),
        moneyKpi("fc_projection", "Proyeksi bulan depan", String(cashN + avg), q.currency),
        textKpi("fc_runway", "Perkiraan bertahan", runway === null ? "Arus kas positif" : `${runway} bulan`),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "fc_monthly", { id: "fc_monthly", title: "Arus kas bersih per bulan", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(e.entry_date, 'YYYY-MM') as label,
              sum(case when a.type = 'revenue' then l.credit - l.debit else (l.credit - l.debit) end)::text as value
              from journal_entries e
              join journal_lines l on l.entry_id = e.id
              join coa_accounts a on a.id = l.account_id
             where e.workspace_id = ${q.ws} and e.business_id = ${q.biz} and e.status = 'posted'
               and e.entry_date >= (${q.months12[0]} || '-01')::date
               and e.entry_date <= ${q.to}::date
               and a.type in ('revenue', 'expense')
             group by 1 order by 1`,
      );
      return column("fc_monthly", "Arus kas bersih per bulan", fill(q.months12, rs, "value", moneyFmt(q.currency)));
    }),
  );

  charts.push(
    await chartOr(q.tx, "fc_waterfall", { id: "fc_waterfall", title: "Jembatan kas", type: "waterfall" }, async () => {
      const p = await profitSplit(q);
      const cash = n(await cashTotal(q));
      const rev = n(p.revenue);
      const exp = n(p.expense);
      return waterfall("fc_waterfall", "Jembatan kas", [
        { label: "Kas awal", value: cash - (rev - exp), formatted: moneyStr(cash - (rev - exp), q.currency), kind: "total" },
        { label: "Pemasukan", value: rev, formatted: moneyStr(rev, q.currency), kind: "delta" },
        { label: "Beban", value: -exp, formatted: moneyStr(-exp, q.currency), kind: "delta" },
        { label: "Kas akhir", value: cash, formatted: moneyStr(cash, q.currency), kind: "total" },
      ]);
    }),
  );

  return { kpis, charts };
}

/* ── BI / ekspor ──────────────────────────────────────────────────────────────────── */

async function bi(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "bi_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*)::int as total,
              (count(*) filter (where x.status = 'completed'))::int as completed,
              (count(*) filter (where x.status = 'failed'))::int as failed,
              count(distinct x.kind)::int as kinds
            from export_records x
           where x.workspace_id = ${q.ws}
             and x.created_at >= ${now.lo} and x.created_at < ${now.hi}`,
      );
      return [
        countKpi("bi_exports", "Ekspor periode", r.total),
        countKpi("bi_completed", "Ekspor selesai", r.completed),
        countKpi("bi_failed", "Ekspor gagal", r.failed),
        pctKpi(
          "bi_rate",
          "Tingkat keberhasilan",
          r.total ? Math.round((n(r.completed) / n(r.total)) * 1000) / 10 : null,
          "Belum ada ekspor",
        ),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "bi_daily", { id: "bi_daily", title: "Ekspor per periode", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(x.created_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from export_records x
             where x.workspace_id = ${q.ws}
               and x.created_at >= ${now.lo} and x.created_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("bi_daily", "Ekspor per periode", fill(q.labels, rs, "value", countFmt()));
    }),
  );

  charts.push(
    await chartOr(q.tx, "bi_kind", { id: "bi_kind", title: "Ekspor per jenis", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(x.kind, ''), 'lainnya') as label, count(*)::int as value
              from export_records x
             where x.workspace_id = ${q.ws}
               and x.created_at >= ${now.lo} and x.created_at < ${now.hi}
             group by 1 order by 2 desc`,
      );
      return donut(
        "bi_kind",
        "Ekspor per jenis",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Impor ────────────────────────────────────────────────────────────────────────── */

async function imports(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "import_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              count(*)::int as jobs,
              coalesce(sum(j.inserted), 0)::int as inserted,
              coalesce(sum(j.invalid), 0)::int as invalid,
              coalesce(sum(j.total), 0)::int as total
            from import_jobs j
           where j.workspace_id = ${q.ws} and j.business_id = ${q.biz}
             and j.created_at >= ${now.lo} and j.created_at < ${now.hi}`,
      );
      return [
        countKpi("imp_jobs", "Impor periode", r.jobs),
        countKpi("imp_inserted", "Baris masuk", r.inserted),
        countKpi("imp_invalid", "Baris ditolak", r.invalid),
        pctKpi(
          "imp_rate",
          "Tingkat valid",
          r.total ? Math.round(((n(r.total) - n(r.invalid)) / n(r.total)) * 1000) / 10 : null,
          "Belum ada baris",
        ),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "imp_daily", { id: "imp_daily", title: "Impor per periode", type: "column" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(j.created_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from import_jobs j
             where j.workspace_id = ${q.ws} and j.business_id = ${q.biz}
               and j.created_at >= ${now.lo} and j.created_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("imp_daily", "Impor per periode", fill(q.labels, rs, "value", countFmt()));
    }),
  );

  charts.push(
    await chartOr(q.tx, "imp_state", { id: "imp_state", title: "Impor per status", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(j.state, ''), 'tanpa status') as label, count(*)::int as value
              from import_jobs j
             where j.workspace_id = ${q.ws} and j.business_id = ${q.biz}
               and j.created_at >= ${now.lo} and j.created_at < ${now.hi}
             group by 1 order by 2 desc`,
      );
      return donut(
        "imp_state",
        "Impor per status",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  return { kpis, charts };
}

/* ── Perangkat ────────────────────────────────────────────────────────────────────── */

async function devices(q: Q): Promise<Out> {
  const now = tsRange(q.tz, q.from, q.to);
  const kpis =
    (await widget(q.tx, "devices_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select
              (select count(distinct g.device_id) from device_grants g
                where g.workspace_id = ${q.ws})::int as total,
              (select count(distinct g.device_id) from device_grants g join devices d on d.id = g.device_id
                where g.workspace_id = ${q.ws} and d.status = 'active')::int as active,
              (select count(distinct g.device_id) from device_grants g join devices d on d.id = g.device_id
                where g.workspace_id = ${q.ws} and d.status = 'revoked')::int as revoked,
              (select count(*) from audit_events a
                where a.workspace_id = ${q.ws}
                  and a.created_at >= ${now.lo} and a.created_at < ${now.hi})::int as events`,
      );
      return [
        countKpi("dev_total", "Perangkat terdaftar", r.total),
        countKpi("dev_active", "Perangkat aktif", r.active),
        countKpi("dev_revoked", "Perangkat dicabut", r.revoked),
        countKpi("dev_events", "Peristiwa keamanan", r.events),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "dev_status", { id: "dev_status", title: "Perangkat per status", type: "donut" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select coalesce(nullif(d.status, ''), 'tanpa status') as label, count(*)::int as value
              from devices d
             group by 1 order by 2 desc`,
      );
      return donut(
        "dev_status",
        "Perangkat per status",
        rs.map((row) => ({ label: String(row.label), value: n(row.value), formatted: countFmt()(row.value) })),
      );
    }),
  );

  charts.push(
    await chartOr(q.tx, "dev_events", { id: "dev_events", title: "Peristiwa keamanan", type: "area" }, async () => {
      const rs = await rows(
        q.tx,
        sql`select to_char(a.created_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from audit_events a
             where a.workspace_id = ${q.ws}
               and a.created_at >= ${now.lo} and a.created_at < ${now.hi}
             group by 1 order by 1`,
      );
      return area("dev_events", "Peristiwa keamanan", [
        series("events", "Peristiwa", fill(q.labels, rs, "value", countFmt())),
      ]);
    }),
  );

  return { kpis, charts };
}

/* ── Aturan ruang kerja ───────────────────────────────────────────────────────────── */

async function rules(q: Q): Promise<Out> {
  const kpis =
    (await widget(q.tx, "rules_kpi", async () => {
      const r = await one(
        q.tx,
        sql`select r.forecast_default_weeks::int as weeks, r.low_stock_threshold::int as low,
              r.invoice_due_days::int as due, r.updated_at::date::text as updated
            from workspace_rules r
           where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
           limit 1`,
      );
      return [
        ...(r.weeks == null
          ? [
              textKpi("rule_weeks", "Prakiraan kas (minggu)", "Belum diatur"),
              textKpi("rule_low", "Ambang stok menipis", "Belum diatur"),
              textKpi("rule_due", "Jatuh tempo faktur (hari)", "Belum diatur"),
              textKpi("rule_updated", "Terakhir diperbarui", "—"),
            ]
          : [
              countKpi("rule_weeks", "Prakiraan kas (minggu)", r.weeks),
              countKpi("rule_low", "Ambang stok menipis", r.low),
              countKpi("rule_due", "Jatuh tempo faktur (hari)", r.due),
              textKpi("rule_updated", "Terakhir diperbarui", String(r.updated ?? "—")),
            ]),
      ];
    })) ?? [];

  const charts: AnalyticsChart[] = [];

  charts.push(
    await chartOr(q.tx, "rule_changes", { id: "rule_changes", title: "Perubahan aturan", type: "column" }, async () => {
      const now = tsRange(q.tz, q.from, q.to);
      const rs = await rows(
        q.tx,
        sql`select to_char(a.created_at at time zone ${q.tz}, ${q.pattern}) as label, count(*)::int as value
              from audit_events a
             where a.workspace_id = ${q.ws} and a.action like 'rule%'
               and a.created_at >= ${now.lo} and a.created_at < ${now.hi}
             group by 1 order by 1`,
      );
      return column("rule_changes", "Perubahan aturan", fill(q.labels, rs, "value", countFmt()));
    }),
  );

  charts.push(
    await chartOr(q.tx, "rule_values", { id: "rule_values", title: "Nilai aturan aktif", type: "hbar" }, async () => {
      const r = await one(
        q.tx,
        sql`select r.forecast_default_weeks::int as weeks, r.low_stock_threshold::int as low,
              r.invoice_due_days::int as due
            from workspace_rules r
           where r.workspace_id = ${q.ws} and r.business_id = ${q.biz}
           limit 1`,
      );
      return hbar("rule_values", "Nilai aturan aktif", r.weeks == null ? [] : [
        { label: "Prakiraan kas (minggu)", value: n(r.weeks), formatted: unitFmt("minggu")(r.weeks) },
        { label: "Ambang stok menipis", value: n(r.low), formatted: unitFmt("unit")(r.low) },
        { label: "Jatuh tempo faktur", value: n(r.due), formatted: unitFmt("hari")(r.due) },
      ]);
    }),
  );

  return { kpis, charts };
}

/* ── Dispatcher ───────────────────────────────────────────────────────────────────── */

export async function buildScope(scope: string, q: Q): Promise<Out> {
  switch (scope) {
    case "finance":
      return finance(q);
    case "sales":
      return sales(q);
    case "documents":
      return documents(q);
    case "bookings":
      return bookings(q);
    case "products":
      return products(q);
    case "purchasing":
      return purchasing(q);
    case "suppliers":
      return suppliers(q);
    case "crm":
      return crm(q);
    case "marketplace":
      return marketplace(q);
    case "sku-mapping":
      return skuMapping(q);
    case "bank":
      return bank(q);
    case "storefront":
      return storefront(q);
    case "rfq":
      return rfq(q);
    case "hr":
      return hr(q);
    case "tasks":
      return tasks(q);
    case "operations":
      return operations(q);
    case "marketing":
      return marketing(q);
    case "vouchers":
      return vouchers(q);
    case "projects":
      return projects(q);
    case "assets":
      return assets(q);
    case "personal":
      return personal(q);
    case "bridge":
      return bridge(q);
    case "reports":
      return reports(q);
    case "forecast":
      return forecast(q);
    case "bi":
      return bi(q);
    case "import":
      return imports(q);
    case "devices":
      return devices(q);
    case "rules":
      return rules(q);
    default:
      return { kpis: [], charts: [] };
  }
}
