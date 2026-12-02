/**
 * R29 — definisi tabel analitik (server-side: cari, urut, halaman).
 *
 * Setiap tabel didefinisikan sekali di sini dan dipakai bersama oleh metadata
 * (`buildScopeAnalytics`) dan endpoint `.../tables/:tableKey`. Semua kolom uang
 * berasal dari NUMERIC/BIGINT database; format label memakai `formatMoney`.
 */
import { sql, type SQL } from "drizzle-orm";
import { formatMoney } from "@/lib/money";
import type { AnalyticsCtx, AnalyticsTableColumn, AnalyticsTableMeta } from "./types";
import { HttpError, type Tx } from "../core";

type TableDef = {
  key: string;
  title: string;
  columns: AnalyticsTableColumn[];
  select: SQL;
  from: SQL;
  where: SQL;
  /** Wajib untuk tabel agregat (select berisi sum/count/min/max). */
  groupBy?: SQL;
  search: string[];
  sort: Record<string, string>;
  defaultSort: string;
  defaultDir: "asc" | "desc";
};

const c = (key: string, label: string, format?: AnalyticsTableColumn["format"], align?: "left" | "right"): AnalyticsTableColumn => ({
  key,
  label,
  ...(format ? { format } : {}),
  align: align ?? (format === "money" || format === "int" ? "right" : "left"),
});

function defs(ctx: AnalyticsCtx, scope: string): TableDef[] {
  const ws = ctx.workspaceId;
  const biz = ctx.businessId;
  const owner = ctx.ownerId ?? "";
  switch (scope) {
    case "finance":
      return [
        {
          key: "recent_transactions",
          title: "Transaksi terbaru",
          columns: [c("date", "Tanggal", "date"), c("number", "Nomor"), c("memo", "Keterangan"), c("source", "Sumber")],
          select: sql`e.id, e.entry_date::text as date, e.number, coalesce(e.memo, '') as memo, e.source`,
          from: sql`journal_entries e`,
          where: sql`e.workspace_id = ${ws} and e.status = 'posted'`,
          search: ["e.number", "e.memo", "e.source"],
          sort: { date: "e.entry_date", number: "e.number", memo: "e.memo", source: "e.source" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "cash_accounts",
          title: "Akun kas & bank",
          columns: [c("name", "Akun"), c("kind", "Jenis"), c("balance", "Saldo", "money")],
          select: sql`a.id, a.name, a.kind,
            coalesce((select sum(l.debit - l.credit) from journal_lines l
              join journal_entries e on e.id = l.entry_id and e.status = 'posted'
              where l.workspace_id = a.workspace_id and l.account_id = a.coa_account_id), 0) as balance`,
          from: sql`cash_accounts a`,
          where: sql`a.workspace_id = ${ws} and a.business_id = ${biz}`,
          search: ["a.name", "a.kind"],
          sort: { name: "a.name", kind: "a.kind", balance: "balance" },
          defaultSort: "name",
          defaultDir: "asc",
        },
        {
          key: "pending_approvals",
          title: "Menunggu persetujuan",
          columns: [c("date", "Tanggal", "date"), c("type", "Jenis"), c("note", "Keterangan"), c("amount", "Nilai", "money")],
          select: sql`t.id, t.tx_date::text as date, t.type, coalesce(t.note, t.reference, '') as note, t.amount`,
          from: sql`finance_transactions t`,
          where: sql`t.workspace_id = ${ws} and t.state = 'pending_approval'`,
          search: ["t.note", "t.reference", "t.type"],
          sort: { date: "t.tx_date", type: "t.type", amount: "t.amount" },
          defaultSort: "date",
          defaultDir: "desc",
        },
      ];
    case "sales":
      return [
        {
          key: "recent_invoices",
          title: "Faktur terbaru",
          columns: [c("number", "Faktur"), c("client", "Klien"), c("date", "Tanggal", "date"), c("status", "Status"), c("total", "Total", "money")],
          select: sql`i.id, i.number, coalesce(cl.name, 'Umum') as client, i.issued_at::date::text as date, i.status, i.total`,
          from: sql`invoices i left join clients cl on cl.id = i.client_id`,
          where: sql`i.workspace_id = ${ws} and i.business_id = ${biz}`,
          search: ["i.number", "cl.name", "i.status"],
          sort: { number: "i.number", client: "client", date: "i.issued_at", status: "i.status", total: "i.total" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "top_products",
          title: "Produk terlaris",
          columns: [c("product", "Produk"), c("qty", "Jumlah", "int"), c("value", "Nilai", "money")],
          select: sql`min(l.id::text)::uuid as id, coalesce(p.name, l.description) as product,
            sum(l.quantity) as qty, sum(l.line_total) as value`,
          from: sql`invoice_lines l join invoices i on i.id = l.invoice_id left join products p on p.id = l.product_id`,
          where: sql`i.workspace_id = ${ws} and i.business_id = ${biz} and i.status <> 'reversed'`,
          groupBy: sql`coalesce(p.name, l.description)`,
          search: ["p.name", "l.description"],
          sort: { product: "product", qty: "qty", value: "value" },
          defaultSort: "value",
          defaultDir: "desc",
        },
        {
          key: "top_clients",
          title: "Klien teratas",
          columns: [c("client", "Klien"), c("invoices", "Faktur", "int"), c("value", "Nilai", "money")],
          select: sql`min(i.id::text)::uuid as id, coalesce(cl.name, 'Umum') as client,
            count(*)::int as invoices, sum(i.total) as value`,
          from: sql`invoices i left join clients cl on cl.id = i.client_id`,
          where: sql`i.workspace_id = ${ws} and i.business_id = ${biz} and i.status <> 'reversed'`,
          groupBy: sql`coalesce(cl.name, 'Umum')`,
          search: ["cl.name"],
          sort: { client: "client", invoices: "invoices", value: "value" },
          defaultSort: "value",
          defaultDir: "desc",
        },
      ];
    case "documents":
      return [
        {
          key: "recent_documents",
          title: "Terbitan terbaru",
          columns: [c("number", "Nomor"), c("kind", "Jenis"), c("date", "Terbit", "date"), c("status", "Status")],
          select: sql`d.id, d.number, d.kind, d.issued_at::date::text as date, d.status`,
          from: sql`documents d`,
          where: sql`d.workspace_id = ${ws} and d.business_id = ${biz}`,
          search: ["d.number", "d.kind", "d.status"],          sort: { number: "d.number", kind: "d.kind", date: "d.issued_at", status: "d.status" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "void_documents",
          title: "Void / pembalikan",
          columns: [c("number", "Nomor"), c("kind", "Jenis"), c("voided", "Dibatalkan", "date"), c("reason", "Alasan")],
          select: sql`d.id, d.number, d.kind, d.voided_at::date::text as voided, coalesce(d.voided_reason, '') as reason`,
          from: sql`documents d`,
          where: sql`d.workspace_id = ${ws} and d.business_id = ${biz} and d.voided_at is not null`,
          search: ["d.number", "d.voided_reason"],
          sort: { number: "d.number", kind: "d.kind", voided: "d.voided_at" },
          defaultSort: "voided",
          defaultDir: "desc",
        },
      ];
    case "bookings":
      return [
        {
          key: "upcoming_bookings",
          title: "Booking mendatang",
          columns: [c("customer", "Pelanggan"), c("service", "Layanan"), c("start", "Mulai", "date"), c("status", "Status")],
          select: sql`b.id, coalesce(b.customer_name, cl.name, 'Umum') as customer, coalesce(b.service, '') as service,
            b.starts_at::date::text as start, b.status`,
          from: sql`bookings b left join clients cl on cl.id = b.client_id`,
          where: sql`b.workspace_id = ${ws} and b.business_id = ${biz} and b.starts_at >= now() - interval '1 day'`,
          search: ["b.customer_name", "cl.name", "b.service", "b.status"],
          sort: { customer: "customer", service: "service", start: "b.starts_at", status: "b.status" },
          defaultSort: "start",
          defaultDir: "asc",
        },
        {
          key: "overdue_bookings",
          title: "Booking tertunda",
          columns: [c("customer", "Pelanggan"), c("service", "Layanan"), c("start", "Jadwal", "date"), c("status", "Status")],
          select: sql`b.id, coalesce(b.customer_name, cl.name, 'Umum') as customer, coalesce(b.service, '') as service,
            b.starts_at::date::text as start, b.status`,
          from: sql`bookings b left join clients cl on cl.id = b.client_id`,
          where: sql`b.workspace_id = ${ws} and b.business_id = ${biz} and b.starts_at < now() and b.status not in ('completed', 'cancelled', 'done')`,
          search: ["b.customer_name", "b.service", "b.status"],
          sort: { customer: "customer", start: "b.starts_at", status: "b.status" },
          defaultSort: "start",
          defaultDir: "asc",
        },
      ];
    case "products":
      return [
        {
          key: "low_stock",
          title: "Stok menipis",
          columns: [c("product", "Produk"), c("onhand", "Tersedia", "int"), c("reorder", "Titik pesan", "int")],
          select: sql`p.id, p.name as product, coalesce(sum(m.quantity), 0) as onhand,
            coalesce(nullif(p.reorder_level, 0), 0) as reorder`,
          from: sql`products p left join stock_movements m on m.product_id = p.id`,
          where: sql`p.workspace_id = ${ws} and p.business_id = ${biz} and p.track_stock and p.kind = 'product' and p.is_active`,
          groupBy: sql`p.id, p.name, p.reorder_level`,
          search: ["p.name", "p.sku"],
          sort: { product: "product", onhand: "onhand", reorder: "reorder" },
          defaultSort: "onhand",
          defaultDir: "asc",
        },
        {
          key: "recent_movements",
          title: "Pergerakan terbaru",
          columns: [c("date", "Tanggal", "date"), c("product", "Produk"), c("kind", "Jenis"), c("qty", "Jumlah", "int")],
          select: sql`m.id, m.created_at::date::text as date, coalesce(p.name, '') as product, m.kind, m.quantity as qty`,
          from: sql`stock_movements m left join products p on p.id = m.product_id`,
          where: sql`m.workspace_id = ${ws} and m.business_id = ${biz}`,
          search: ["p.name", "m.kind"],
          sort: { date: "m.created_at", product: "product", kind: "m.kind", qty: "m.quantity" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "top_value",
          title: "Nilai stok teratas",
          columns: [c("product", "Produk"), c("onhand", "Tersedia", "int"), c("value", "Nilai", "money")],
          select: sql`p.id, p.name as product, coalesce(sum(m.quantity), 0) as onhand,
            coalesce(sum(m.quantity), 0) * coalesce(p.avg_cost, 0) as value`,
          from: sql`products p left join stock_movements m on m.product_id = p.id`,
          where: sql`p.workspace_id = ${ws} and p.business_id = ${biz} and p.kind = 'product' and p.is_active`,
          groupBy: sql`p.id, p.name, p.avg_cost`,
          search: ["p.name", "p.sku"],
          sort: { product: "product", onhand: "onhand", value: "value" },
          defaultSort: "value",
          defaultDir: "desc",
        },
      ];
    case "purchasing":
      return [
        {
          key: "unpaid_bills",
          title: "Tagihan belum lunas",
          columns: [c("number", "Tagihan"), c("supplier", "Supplier"), c("status", "Status"), c("open", "Sisa", "money")],
          select: sql`b.id, b.number, s.name as supplier, b.status, (b.total - b.paid) as open`,
          from: sql`supplier_bills b left join suppliers s on s.id = b.supplier_id`,
          where: sql`b.workspace_id = ${ws} and b.business_id = ${biz} and b.status in ('unpaid', 'partial')`,
          search: ["b.number", "s.name", "b.status"],
          sort: { number: "b.number", supplier: "supplier", status: "b.status", open: "open" },
          defaultSort: "open",
          defaultDir: "desc",
        },
        {
          key: "recent_orders",
          title: "Pesanan pembelian terbaru",
          columns: [c("number", "Nomor"), c("supplier", "Supplier"), c("date", "Tanggal", "date"), c("status", "Status"), c("total", "Total", "money")],
          select: sql`o.id, o.number, s.name as supplier, o.ordered_at::date::text as date, o.status, o.total`,
          from: sql`purchase_orders o left join suppliers s on s.id = o.supplier_id`,
          where: sql`o.workspace_id = ${ws} and o.business_id = ${biz}`,
          search: ["o.number", "s.name", "o.status"],
          sort: { number: "o.number", supplier: "supplier", date: "o.ordered_at", status: "o.status", total: "o.total" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "supplier_totals",
          title: "Total per supplier",
          columns: [c("supplier", "Supplier"), c("bills", "Tagihan", "int"), c("total", "Nilai", "money")],
          select: sql`min(b.id::text)::uuid as id, s.name as supplier, count(*)::int as bills, sum(b.total) as total`,
          from: sql`supplier_bills b join suppliers s on s.id = b.supplier_id`,
          where: sql`b.workspace_id = ${ws} and b.business_id = ${biz}`,
          groupBy: sql`s.name`,
          search: ["s.name"],
          sort: { supplier: "supplier", bills: "bills", total: "total" },
          defaultSort: "total",
          defaultDir: "desc",
        },
      ];
    case "suppliers":
      return [
        {
          key: "supplier_totals",
          title: "Supplier & total pembelian",
          columns: [c("supplier", "Supplier"), c("bills", "Tagihan", "int"), c("total", "Nilai", "money")],
          select: sql`s.id, s.name as supplier, count(b.id)::int as bills, coalesce(sum(b.total), 0) as total`,
          from: sql`suppliers s left join supplier_bills b on b.supplier_id = s.id`,
          where: sql`s.workspace_id = ${ws} and s.business_id = ${biz}`,
          groupBy: sql`s.id, s.name`,
          search: ["s.name", "s.email", "s.phone"],
          sort: { supplier: "supplier", bills: "bills", total: "total" },
          defaultSort: "total",
          defaultDir: "desc",
        },
        {
          key: "active_suppliers",
          title: "Supplier aktif",
          columns: [c("supplier", "Supplier"), c("phone", "Telepon"), c("email", "Email"), c("since", "Terdaftar", "date")],
          select: sql`s.id, s.name as supplier, coalesce(s.phone, '') as phone, coalesce(s.email, '') as email, s.created_at::date::text as since`,
          from: sql`suppliers s`,
          where: sql`s.workspace_id = ${ws} and s.business_id = ${biz} and s.is_active`,
          search: ["s.name", "s.email", "s.phone"],
          sort: { supplier: "s.name", since: "s.created_at" },
          defaultSort: "supplier",
          defaultDir: "asc",
        },
      ];
    case "crm":
      return [
        {
          key: "top_clients",
          title: "Klien teratas",
          columns: [c("client", "Klien"), c("invoices", "Faktur", "int"), c("value", "Nilai", "money")],
          select: sql`min(i.id::text)::uuid as id, coalesce(cl.name, 'Umum') as client, count(*)::int as invoices, sum(i.total) as value`,
          from: sql`invoices i left join clients cl on cl.id = i.client_id`,
          where: sql`i.workspace_id = ${ws} and i.business_id = ${biz} and i.status <> 'reversed'`,
          groupBy: sql`coalesce(cl.name, 'Umum')`,
          search: ["cl.name"],
          sort: { client: "client", invoices: "invoices", value: "value" },
          defaultSort: "value",
          defaultDir: "desc",
        },
        {
          key: "overdue_clients",
          title: "Klien menunggak",
          columns: [c("client", "Klien"), c("invoices", "Faktur", "int"), c("open", "Piutang", "money")],
          select: sql`min(i.id::text)::uuid as id, coalesce(cl.name, 'Umum') as client, count(*)::int as invoices,
            sum(i.total - i.paid) as open`,
          from: sql`invoices i left join clients cl on cl.id = i.client_id`,
          where: sql`i.workspace_id = ${ws} and i.business_id = ${biz} and i.status in ('unpaid', 'partial', 'open')
            and i.due_date is not null and i.due_date < current_date`,
          groupBy: sql`coalesce(cl.name, 'Umum')`,
          search: ["cl.name"],
          sort: { client: "client", invoices: "invoices", open: "open" },
          defaultSort: "open",
          defaultDir: "desc",
        },
        {
          key: "recent_activity",
          title: "Aktivitas klien terbaru",
          columns: [c("date", "Tanggal", "date"), c("client", "Klien"), c("kind", "Jenis"), c("summary", "Ringkasan")],
          select: sql`a.id, a.created_at::date::text as date, coalesce(cl.name, '') as client, a.kind, a.summary`,
          from: sql`client_activities a left join clients cl on cl.id = a.client_id`,
          where: sql`a.workspace_id = ${ws} and a.business_id = ${biz} and not a.is_internal`,
          search: ["cl.name", "a.summary", "a.kind"],
          sort: { date: "a.created_at", client: "client", kind: "a.kind" },
          defaultSort: "date",
          defaultDir: "desc",
        },
      ];
    case "marketplace":
      return [
        {
          key: "recent_orders",
          title: "Pesanan marketplace terbaru",
          columns: [c("order", "Pesanan"), c("channel", "Kanal"), c("date", "Tanggal", "date"), c("status", "Status"), c("net", "Bersih", "money")],
          select: sql`o.id, o.order_no as "order", ch.name as channel, o.occurred_on::text as date, o.status, o.net_amount as net`,
          from: sql`marketplace_orders o left join marketplace_channels ch on ch.id = o.channel_id`,
          where: sql`o.workspace_id = ${ws} and o.business_id = ${biz}`,
          search: ["o.order_no", "ch.name", "o.status"],
          sort: { order: "o.order_no", channel: "channel", date: "o.occurred_on", status: "o.status", net: "o.net_amount" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "channel_summary",
          title: "Ringkasan per kanal",
          columns: [c("channel", "Kanal"), c("orders", "Pesanan", "int"), c("gross", "Bruto", "money"), c("fee", "Biaya", "money"), c("net", "Bersih", "money")],
          select: sql`ch.id, ch.name as channel, count(o.id)::int as orders, coalesce(sum(o.gross_amount), 0) as gross,
            coalesce(sum(o.platform_fee), 0) as fee, coalesce(sum(o.net_amount), 0) as net`,
          from: sql`marketplace_channels ch left join marketplace_orders o on o.channel_id = ch.id`,
          where: sql`ch.workspace_id = ${ws} and ch.business_id = ${biz}`,
          groupBy: sql`ch.id, ch.name`,
          search: ["ch.name"],
          sort: { channel: "channel", orders: "orders", gross: "gross", fee: "fee", net: "net" },
          defaultSort: "net",
          defaultDir: "desc",
        },
        {
          key: "settlements",
          title: "Settlement",
          columns: [c("channel", "Kanal"), c("period", "Periode"), c("status", "Status"), c("net", "Bersih", "money")],
          select: sql`s.id, ch.name as channel, concat(s.period_start, ' – ', s.period_end) as period, s.status, s.net_amount as net`,
          from: sql`marketplace_settlements s left join marketplace_channels ch on ch.id = s.channel_id`,
          where: sql`s.workspace_id = ${ws} and s.business_id = ${biz}`,
          search: ["ch.name", "s.status"],
          sort: { channel: "channel", period: "s.period_start", status: "s.status", net: "s.net_amount" },
          defaultSort: "period",
          defaultDir: "desc",
        },
      ];
    case "sku-mapping":
      return [
        {
          key: "unmapped_listings",
          title: "SKU belum terpetakan",
          columns: [c("sku", "SKU eksternal"), c("channel", "Kanal"), c("product", "Produk"), c("status", "Status")],
          select: sql`l.id, coalesce(l.external_sku, '') as sku, ch.name as channel, coalesce(p.name, '—') as product, l.status`,
          from: sql`marketplace_listings l left join marketplace_channels ch on ch.id = l.channel_id left join products p on p.id = l.product_id`,
          where: sql`l.workspace_id = ${ws} and l.business_id = ${biz} and l.product_id is null`,
          search: ["l.external_sku", "ch.name", "p.name"],
          sort: { sku: "sku", channel: "channel", status: "l.status" },
          defaultSort: "sku",
          defaultDir: "asc",
        },
        {
          key: "channel_mapping",
          title: "Pemetaan per kanal",
          columns: [c("channel", "Kanal"), c("total", "Listing", "int"), c("mapped", "Terpetakan", "int"), c("pct", "Cakupan", "pct")],
          select: sql`ch.id, ch.name as channel, count(l.id)::int as total,
            count(l.product_id)::int as mapped,
            round(100.0 * count(l.product_id) / nullif(count(l.id), 0), 1) as pct`,
          from: sql`marketplace_channels ch left join marketplace_listings l on l.channel_id = ch.id`,
          where: sql`ch.workspace_id = ${ws} and ch.business_id = ${biz}`,
          groupBy: sql`ch.id, ch.name`,
          search: ["ch.name"],
          sort: { channel: "channel", total: "total", mapped: "mapped", pct: "pct" },
          defaultSort: "pct",
          defaultDir: "asc",
        },
      ];
    case "bank":
      return [
        {
          key: "unmatched_lines",
          title: "Baris belum cocok",
          columns: [c("date", "Tanggal", "date"), c("description", "Keterangan"), c("direction", "Arah"), c("amount", "Nilai", "money")],
          select: sql`l.id, l.posted_on::text as date, coalesce(l.description, '') as description, l.direction,
            (abs(l.amount)::numeric / 100) as amount`,
          from: sql`bank_statement_lines l`,
          where: sql`l.workspace_id = ${ws} and l.published_at is null`,
          search: ["l.description", "l.direction"],
          sort: { date: "l.posted_on", description: "l.description", amount: "l.amount" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "reconciliations",
          title: "Rekonsiliasi terbaru",
          columns: [c("account", "Akun"), c("date", "Tanggal", "date"), c("status", "Status"), c("difference", "Selisih", "money")],
          select: sql`r.id, coalesce(ca.name, '—') as account, r.statement_date::text as date, r.status,
            (r.difference::numeric / 100) as difference`,
          from: sql`bank_reconciliations r left join cash_accounts ca on ca.id = r.account_id`,
          where: sql`r.workspace_id = ${ws}`,
          search: ["ca.name", "r.status", "r.note"],
          sort: { account: "account", date: "r.statement_date", status: "r.status", difference: "r.difference" },
          defaultSort: "date",
          defaultDir: "desc",
        },
      ];
    case "storefront":
      return [
        {
          key: "listings",
          title: "Produk tayang",
          columns: [c("product", "Produk"), c("channel", "Kanal"), c("sku", "SKU"), c("price", "Harga", "money"), c("status", "Status")],
          select: sql`l.id, coalesce(p.name, '—') as product, ch.name as channel, coalesce(l.external_sku, '') as sku, l.price, l.status`,
          from: sql`marketplace_listings l left join marketplace_channels ch on ch.id = l.channel_id left join products p on p.id = l.product_id`,
          where: sql`l.workspace_id = ${ws} and l.business_id = ${biz} and l.status <> 'inactive'`,
          search: ["p.name", "ch.name", "l.external_sku"],
          sort: { product: "product", channel: "channel", price: "l.price", status: "l.status" },
          defaultSort: "product",
          defaultDir: "asc",
        },
        {
          key: "recent_rfq",
          title: "Permintaan penawaran terbaru",
          columns: [c("number", "Nomor"), c("title", "Judul"), c("due", "Tenggat", "date"), c("status", "Status")],
          select: sql`q.id, q.number, q.title, q.due_date::text as due, q.status`,
          from: sql`rfq_requests q`,
          where: sql`q.workspace_id = ${ws} and q.business_id = ${biz}`,
          search: ["q.number", "q.title", "q.status"],
          sort: { number: "q.number", title: "q.title", due: "q.due_date", status: "q.status" },
          defaultSort: "due",
          defaultDir: "desc",
        },
      ];
    case "rfq":
      return [
        {
          key: "recent_rfq",
          title: "Permintaan terbaru",
          columns: [c("number", "Nomor"), c("title", "Judul"), c("due", "Tenggat", "date"), c("status", "Status")],
          select: sql`q.id, q.number, q.title, q.due_date::text as due, q.status`,
          from: sql`rfq_requests q`,
          where: sql`q.workspace_id = ${ws} and q.business_id = ${biz}`,
          search: ["q.number", "q.title", "q.status"],
          sort: { number: "q.number", title: "q.title", due: "q.due_date", status: "q.status" },
          defaultSort: "due",
          defaultDir: "desc",
        },
        {
          key: "quotes",
          title: "Penawaran masuk",
          columns: [c("rfq", "Permintaan"), c("amount", "Nilai", "money"), c("valid", "Berlaku s.d.", "date"), c("status", "Status")],
          select: sql`q.id, r.number as rfq, q.amount, q.valid_until::text as valid, q.status`,
          from: sql`rfq_quotes q join rfq_requests r on r.id = q.rfq_id`,
          where: sql`q.workspace_id = ${ws} and q.business_id = ${biz}`,
          search: ["r.number", "q.status", "q.note"],
          sort: { rfq: "r.number", amount: "q.amount", valid: "q.valid_until", status: "q.status" },
          defaultSort: "valid",
          defaultDir: "desc",
        },
      ];
    case "hr":
      return [
        {
          key: "employees",
          title: "Karyawan",
          columns: [c("name", "Nama"), c("position", "Jabatan"), c("department", "Departemen"), c("status", "Status"), c("salary", "Gaji", "money")],
          select: sql`e.id, e.name, coalesce(e.position, '') as position, coalesce(e.department, '') as department, e.status, e.salary`,
          from: sql`employees e`,
          where: sql`e.workspace_id = ${ws} and e.business_id = ${biz}`,
          search: ["e.name", "e.position", "e.department", "e.status"],
          sort: { name: "e.name", position: "e.position", department: "e.department", status: "e.status", salary: "e.salary" },
          defaultSort: "name",
          defaultDir: "asc",
        },
        {
          key: "payroll_runs",
          title: "Payroll terbaru",
          columns: [c("period", "Periode"), c("status", "Status"), c("gross", "Bruto", "money"), c("net", "Bersih", "money")],
          select: sql`p.id, p.period_month as period, p.status, (p.total_gross::numeric / 100) as gross, (p.total_net::numeric / 100) as net`,
          from: sql`payroll_runs p`,
          where: sql`p.workspace_id = ${ws}`,
          search: ["p.period_month", "p.status"],
          sort: { period: "p.period_month", status: "p.status", gross: "gross", net: "net" },
          defaultSort: "period",
          defaultDir: "desc",
        },
      ];
    case "tasks":
      return [
        {
          key: "overdue_tasks",
          title: "Tugas terlambat",
          columns: [c("title", "Tugas"), c("priority", "Prioritas"), c("due", "Tenggat", "date"), c("assignee", "Penanggung jawab")],
          select: sql`t.id, t.title, t.priority, t.due_date::text as due, coalesce(t.assignee, '') as assignee`,
          from: sql`tasks t`,
          where: sql`t.workspace_id = ${ws} and t.business_id = ${biz} and t.status <> 'done' and t.due_date < current_date`,
          search: ["t.title", "t.assignee", "t.priority"],
          sort: { title: "t.title", priority: "t.priority", due: "t.due_date", assignee: "t.assignee" },
          defaultSort: "due",
          defaultDir: "asc",
        },
        {
          key: "recent_tasks",
          title: "Tugas terbaru",
          columns: [c("title", "Tugas"), c("status", "Status"), c("due", "Tenggat", "date"), c("assignee", "Penanggung jawab")],
          select: sql`t.id, t.title, t.status, t.due_date::text as due, coalesce(t.assignee, '') as assignee`,
          from: sql`tasks t`,
          where: sql`t.workspace_id = ${ws} and t.business_id = ${biz}`,
          search: ["t.title", "t.assignee", "t.status"],
          sort: { title: "t.title", status: "t.status", due: "t.due_date", assignee: "t.assignee" },
          defaultSort: "due",
          defaultDir: "desc",
        },
      ];
    case "operations":
      return [
        {
          key: "recent_logs",
          title: "Catatan operasional terbaru",
          columns: [c("date", "Waktu", "date"), c("kind", "Jenis"), c("title", "Judul"), c("status", "Status")],
          select: sql`o.id, o.created_at::date::text as date, o.kind, o.title, o.status`,
          from: sql`ops_logs o`,
          where: sql`o.workspace_id = ${ws} and o.business_id = ${biz}`,
          search: ["o.kind", "o.title", "o.status"],
          sort: { date: "o.created_at", kind: "o.kind", title: "o.title", status: "o.status" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "logs_by_kind",
          title: "Ringkasan per jenis",
          columns: [c("kind", "Jenis"), c("count", "Jumlah", "int"), c("last", "Terakhir", "date")],
          select: sql`min(o.id::text)::uuid as id, o.kind, count(*)::int as count, max(o.created_at)::date::text as last`,
          from: sql`ops_logs o`,
          where: sql`o.workspace_id = ${ws} and o.business_id = ${biz}`,
          groupBy: sql`o.kind`,
          search: ["o.kind"],
          sort: { kind: "o.kind", count: "count", last: "last" },
          defaultSort: "count",
          defaultDir: "desc",
        },
      ];
    case "marketing":
      return [
        {
          key: "campaigns",
          title: "Kampanye",
          columns: [c("name", "Nama"), c("channel", "Kanal"), c("status", "Status"), c("budget", "Anggaran", "money")],
          select: sql`m.id, m.name, coalesce(m.channel, '') as channel, m.status, m.budget`,
          from: sql`campaigns m`,
          where: sql`m.workspace_id = ${ws} and m.business_id = ${biz}`,
          search: ["m.name", "m.channel", "m.status"],
          sort: { name: "m.name", channel: "m.channel", status: "m.status", budget: "m.budget" },
          defaultSort: "name",
          defaultDir: "asc",
        },
        {
          key: "active_campaigns",
          title: "Kampanye aktif",
          columns: [c("name", "Nama"), c("channel", "Kanal"), c("start", "Mulai", "date"), c("end", "Selesai", "date"), c("budget", "Anggaran", "money")],
          select: sql`m.id, m.name, coalesce(m.channel, '') as channel, m.start_date::text as start, m.end_date::text as end, m.budget`,
          from: sql`campaigns m`,
          where: sql`m.workspace_id = ${ws} and m.business_id = ${biz} and m.status = 'active'`,
          search: ["m.name", "m.channel"],
          sort: { name: "m.name", start: "m.start_date", end: "m.end_date", budget: "m.budget" },
          defaultSort: "start",
          defaultDir: "desc",
        },
      ];
    case "vouchers":
      return [
        {
          key: "vouchers",
          title: "Voucher",
          columns: [c("code", "Kode"), c("kind", "Jenis"), c("valid", "Berlaku s.d.", "date"), c("used", "Terpakai", "int"), c("quota", "Kuota", "int"), c("status", "Status")],
          select: sql`v.id, v.code, v.kind, v.valid_to::text as valid, v.used, v.quota,
            case when v.is_active then 'active' else 'inactive' end as status`,
          from: sql`vouchers v`,
          where: sql`v.workspace_id = ${ws} and v.business_id = ${biz}`,
          search: ["v.code", "v.kind"],
          sort: { code: "v.code", valid: "v.valid_to", used: "v.used", quota: "v.quota" },
          defaultSort: "used",
          defaultDir: "desc",
        },
        {
          key: "redemptions",
          title: "Pemakaian voucher",
          columns: [c("date", "Tanggal", "date"), c("code", "Kode"), c("before", "Sebelum", "money"), c("discount", "Diskon", "money")],
          select: sql`r.id, r.created_at::date::text as date, v.code, r.amount_before as before, r.discount_amount as discount`,
          from: sql`voucher_redemptions r join vouchers v on v.id = r.voucher_id`,
          where: sql`r.workspace_id = ${ws} and r.business_id = ${biz}`,
          search: ["v.code"],
          sort: { date: "r.created_at", code: "v.code", discount: "r.discount_amount" },
          defaultSort: "date",
          defaultDir: "desc",
        },
      ];
    case "projects":
      return [
        {
          key: "active_projects",
          title: "Proyek aktif",
          columns: [c("name", "Proyek"), c("client", "Klien"), c("progress", "Progres", "pct"), c("budget", "Anggaran", "money")],
          select: sql`p.id, p.name, coalesce(cl.name, '—') as client, p.progress, p.budget`,
          from: sql`projects p left join clients cl on cl.id = p.client_id`,
          where: sql`p.workspace_id = ${ws} and p.business_id = ${biz} and p.status = 'active'`,
          search: ["p.name", "cl.name"],
          sort: { name: "p.name", client: "client", progress: "p.progress", budget: "p.budget" },
          defaultSort: "progress",
          defaultDir: "desc",
        },
        {
          key: "budget_variance",
          title: "Anggaran vs realisasi",
          columns: [c("project", "Proyek"), c("budget", "Anggaran", "money"), c("spent", "Realisasi", "money"), c("remaining", "Sisa", "money")],
          select: sql`p.id, p.name as project, p.budget,
            coalesce((select sum(t.amount) from finance_transactions t
              where t.workspace_id = p.workspace_id and t.project_id = p.id
                and t.type = 'expense' and t.state = 'posted'), 0) as spent,
            p.budget - coalesce((select sum(t.amount) from finance_transactions t
              where t.workspace_id = p.workspace_id and t.project_id = p.id
                and t.type = 'expense' and t.state = 'posted'), 0) as remaining`,
          from: sql`projects p`,
          where: sql`p.workspace_id = ${ws} and p.business_id = ${biz}`,
          search: ["p.name"],
          sort: { project: "p.name", budget: "p.budget", spent: "spent", remaining: "remaining" },
          defaultSort: "spent",
          defaultDir: "desc",
        },
      ];
    case "assets":
      return [
        {
          key: "assets",
          title: "Aset",
          columns: [c("code", "Kode"), c("name", "Nama"), c("category", "Kategori"), c("purchase", "Perolehan", "date"), c("cost", "Biaya", "money"), c("status", "Status")],
          select: sql`a.id, a.code, a.name, coalesce(a.category, '') as category, a.purchase_date::text as purchase, a.cost, a.status`,
          from: sql`assets a`,
          where: sql`a.workspace_id = ${ws} and a.business_id = ${biz}`,
          search: ["a.code", "a.name", "a.category", "a.status"],
          sort: { code: "a.code", name: "a.name", category: "a.category", purchase: "a.purchase_date", cost: "a.cost" },
          defaultSort: "cost",
          defaultDir: "desc",
        },
        {
          key: "depreciation",
          title: "Penyusutan bulanan",
          columns: [c("name", "Aset"), c("category", "Kategori"), c("cost", "Biaya", "money"), c("monthly", "Penyusutan/bln", "money")],
          select: sql`a.id, a.name, coalesce(a.category, '') as category, a.cost,
            (a.cost / nullif(a.useful_life_months, 0)) as monthly`,
          from: sql`assets a`,
          where: sql`a.workspace_id = ${ws} and a.business_id = ${biz} and a.status = 'active' and a.useful_life_months > 0`,
          search: ["a.name", "a.category"],
          sort: { name: "a.name", category: "a.category", cost: "a.cost", monthly: "monthly" },
          defaultSort: "monthly",
          defaultDir: "desc",
        },
      ];
    case "personal":
      return [
        {
          key: "personal_transactions",
          title: "Transaksi pribadi",
          columns: [c("date", "Tanggal", "date"), c("type", "Jenis"), c("category", "Kategori"), c("amount", "Nilai", "money"), c("note", "Catatan")],
          select: sql`t.id, t.occurred_on::text as date, t.type, coalesce(t.category, '') as category, t.amount, coalesce(t.note, '') as note`,
          from: sql`personal_transactions t`,
          where: sql`t.owner_id = ${owner}`,
          search: ["t.category", "t.note", "t.type"],
          sort: { date: "t.occurred_on", type: "t.type", category: "t.category", amount: "t.amount" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "personal_budgets",
          title: "Anggaran pribadi",
          columns: [c("month", "Bulan"), c("category", "Kategori"), c("amount", "Anggaran", "money")],
          select: sql`b.id, b.month, coalesce(b.category, '') as category, b.amount`,
          from: sql`personal_budgets b`,
          where: sql`b.owner_id = ${owner}`,
          search: ["b.category", "b.month"],
          sort: { month: "b.month", category: "b.category", amount: "b.amount" },
          defaultSort: "month",
          defaultDir: "desc",
        },
        {
          key: "personal_goals",
          title: "Tujuan pribadi",
          columns: [c("name", "Tujuan"), c("target", "Target", "money"), c("saved", "Terkumpul", "money"), c("date", "Target tanggal", "date"), c("status", "Status")],
          select: sql`g.id, g.name, g.target_amount as target, g.saved_amount as saved, g.target_date::text as date, g.status`,
          from: sql`personal_goals g`,
          where: sql`g.owner_id = ${owner}`,
          search: ["g.name", "g.status"],
          sort: { name: "g.name", target: "g.target_amount", saved: "g.saved_amount", date: "g.target_date" },
          defaultSort: "date",
          defaultDir: "asc",
        },
      ];
    case "bridge":
      return [
        {
          key: "bridge_postings",
          title: "Posting jembatan",
          columns: [c("date", "Tanggal", "date"), c("mapping", "Pemetaan"), c("direction", "Arah"), c("amount", "Nilai", "money"), c("note", "Catatan")],
          select: sql`p.id, p.posted_on::text as date, coalesce(m.label, '') as mapping, coalesce(m.direction, '') as direction, p.amount, coalesce(p.note, '') as note`,
          from: sql`bridge_postings p left join bridge_mappings m on m.id = p.mapping_id`,
          where: sql`p.workspace_id = ${ws} and p.business_id = ${biz}`,
          search: ["m.label", "p.note"],
          sort: { date: "p.posted_on", mapping: "mapping", amount: "p.amount" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "bridge_by_mapping",
          title: "Total per pemetaan",
          columns: [c("mapping", "Pemetaan"), c("direction", "Arah"), c("count", "Transaksi", "int"), c("total", "Nilai", "money")],
          select: sql`min(p.id::text)::uuid as id, coalesce(m.label, '—') as mapping, coalesce(m.direction, '') as direction,
            count(*)::int as count, sum(p.amount) as total`,
          from: sql`bridge_postings p left join bridge_mappings m on m.id = p.mapping_id`,
          where: sql`p.workspace_id = ${ws} and p.business_id = ${biz}`,
          groupBy: sql`coalesce(m.label, '—'), coalesce(m.direction, '')`,
          search: ["m.label", "m.direction"],
          sort: { mapping: "mapping", count: "count", total: "total" },
          defaultSort: "total",
          defaultDir: "desc",
        },
      ];
    case "reports":
      return [
        {
          key: "account_balances",
          title: "Saldo akun",
          columns: [c("code", "Kode"), c("name", "Akun"), c("type", "Tipe"), c("debit", "Debit", "money"), c("credit", "Kredit", "money"), c("balance", "Saldo", "money")],
          select: sql`a.id, a.code, a.name, a.type,
            coalesce((select sum(l.debit) from journal_lines l
              join journal_entries e on e.id = l.entry_id and e.status = 'posted'
              where l.account_id = a.id), 0) as debit,
            coalesce((select sum(l.credit) from journal_lines l
              join journal_entries e on e.id = l.entry_id and e.status = 'posted'
              where l.account_id = a.id), 0) as credit,
            coalesce((select sum(l.debit - l.credit) from journal_lines l
              join journal_entries e on e.id = l.entry_id and e.status = 'posted'
              where l.account_id = a.id), 0) as balance`,
          from: sql`coa_accounts a`,
          where: sql`a.workspace_id = ${ws} and a.business_id = ${biz}`,
          search: ["a.code", "a.name", "a.type"],
          sort: { code: "a.code", name: "a.name", type: "a.type", debit: "debit", credit: "credit", balance: "balance" },
          defaultSort: "code",
          defaultDir: "asc",
        },
        {
          key: "monthly_summary",
          title: "Ringkasan bulanan",
          columns: [c("month", "Bulan"), c("revenue", "Pendapatan", "money"), c("expense", "Beban", "money"), c("net", "Laba", "money")],
          select: sql`min(e.id::text)::uuid as id, to_char(e.entry_date, 'YYYY-MM') as month,
            coalesce(sum(case when a.type = 'revenue' then l.credit - l.debit else 0 end), 0) as revenue,
            coalesce(sum(case when a.type = 'expense' then l.debit - l.credit else 0 end), 0) as expense,
            coalesce(sum(case when a.type = 'revenue' then l.credit - l.debit when a.type = 'expense' then -(l.debit - l.credit) else 0 end), 0) as net`,
          from: sql`journal_entries e join journal_lines l on l.entry_id = e.id join coa_accounts a on a.id = l.account_id`,
          where: sql`e.workspace_id = ${ws} and e.status = 'posted' and a.type in ('revenue', 'expense')`,
          groupBy: sql`to_char(e.entry_date, 'YYYY-MM')`,
          search: ["to_char(e.entry_date, 'YYYY-MM')"],
          sort: { month: "month", revenue: "revenue", expense: "expense", net: "net" },
          defaultSort: "month",
          defaultDir: "desc",
        },
      ];
    case "forecast":
      return [
        {
          key: "scheduled_inflows",
          title: "Penerimaan terjadwal",
          columns: [c("number", "Faktur"), c("client", "Klien"), c("due", "Jatuh tempo", "date"), c("open", "Sisa", "money")],
          select: sql`i.id, i.number, coalesce(cl.name, 'Umum') as client, i.due_date::text as due, (i.total - i.paid) as open`,
          from: sql`invoices i left join clients cl on cl.id = i.client_id`,
          where: sql`i.workspace_id = ${ws} and i.business_id = ${biz} and i.status in ('unpaid', 'partial', 'open')`,
          search: ["i.number", "cl.name"],
          sort: { number: "i.number", client: "client", due: "i.due_date", open: "open" },
          defaultSort: "due",
          defaultDir: "asc",
        },
        {
          key: "scheduled_outflows",
          title: "Pengeluaran tercatat",
          columns: [c("number", "Tagihan"), c("supplier", "Supplier"), c("status", "Status"), c("open", "Sisa", "money")],
          select: sql`b.id, b.number, s.name as supplier, b.status, (b.total - b.paid) as open`,
          from: sql`supplier_bills b left join suppliers s on s.id = b.supplier_id`,
          where: sql`b.workspace_id = ${ws} and b.business_id = ${biz} and b.status in ('unpaid', 'partial')`,
          search: ["b.number", "s.name"],
          sort: { number: "b.number", supplier: "supplier", open: "open" },
          defaultSort: "open",
          defaultDir: "desc",
        },
      ];
    case "bi":
      return [
        {
          key: "export_history",
          title: "Riwayat ekspor",
          columns: [c("date", "Tanggal", "date"), c("kind", "Jenis"), c("format", "Format"), c("status", "Status"), c("size", "Ukuran", "int")],
          select: sql`r.id, r.created_at::date::text as date, r.kind, r.format, r.status, coalesce(r.size_bytes, 0) as size`,
          from: sql`export_records r`,
          where: sql`r.workspace_id = ${ws} and r.status <> 'preview'`,
          search: ["r.kind", "r.format", "r.status"],
          sort: { date: "r.created_at", kind: "r.kind", format: "r.format", status: "r.status", size: "r.size_bytes" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "exports_by_kind",
          title: "Ekspor per jenis",
          columns: [c("kind", "Jenis"), c("count", "Jumlah", "int"), c("last", "Terakhir", "date")],
          select: sql`min(r.id::text)::uuid as id, r.kind, count(*)::int as count, max(r.created_at)::date::text as last`,
          from: sql`export_records r`,
          where: sql`r.workspace_id = ${ws} and r.status <> 'preview'`,
          groupBy: sql`r.kind`,
          search: ["r.kind"],
          sort: { kind: "r.kind", count: "count", last: "last" },
          defaultSort: "count",
          defaultDir: "desc",
        },
      ];
    case "import":
      return [
        {
          key: "import_jobs",
          title: "Riwayat impor",
          columns: [c("date", "Tanggal", "date"), c("kind", "Jenis"), c("state", "Status"), c("total", "Baris", "int"), c("inserted", "Masuk", "int"), c("invalid", "Ditolak", "int")],
          select: sql`j.id, j.created_at::date::text as date, j.kind, j.state, j.total, j.inserted, j.invalid`,
          from: sql`import_jobs j`,
          where: sql`j.workspace_id = ${ws} and j.business_id = ${biz}`,
          search: ["j.kind", "j.state", "j.filename"],
          sort: { date: "j.created_at", kind: "j.kind", state: "j.state", total: "j.total", inserted: "j.inserted", invalid: "j.invalid" },
          defaultSort: "date",
          defaultDir: "desc",
        },
        {
          key: "rejected_rows",
          title: "Impor dengan baris ditolak",
          columns: [c("date", "Tanggal", "date"), c("kind", "Jenis"), c("file", "Berkas"), c("invalid", "Ditolak", "int"), c("duplicates", "Duplikat", "int")],
          select: sql`j.id, j.created_at::date::text as date, j.kind, coalesce(j.filename, '') as file, j.invalid, j.duplicates`,
          from: sql`import_jobs j`,
          where: sql`j.workspace_id = ${ws} and j.business_id = ${biz} and (j.invalid > 0 or j.duplicates > 0)`,
          search: ["j.kind", "j.filename"],
          sort: { date: "j.created_at", kind: "j.kind", invalid: "j.invalid", duplicates: "j.duplicates" },
          defaultSort: "invalid",
          defaultDir: "desc",
        },
      ];
    case "devices":
      return [
        {
          key: "devices",
          title: "Perangkat",
          columns: [c("name", "Perangkat"), c("operator", "Operator"), c("role", "Peran"), c("status", "Status"), c("last", "Terakhir aktif", "date")],
          select: sql`d.id, d.name, coalesce(d.operator_name, '') as operator, coalesce(g.role, '') as role, d.status, d.last_active_at::date::text as last`,
          from: sql`devices d join device_grants g on g.device_id = d.id`,
          where: sql`g.workspace_id = ${ws} and g.business_id = ${biz} and g.status = 'active'`,          search: ["d.name", "d.operator_name", "g.role", "d.status"],
          sort: { name: "d.name", operator: "d.operator_name", role: "g.role", status: "d.status", last: "d.last_active_at" },
          defaultSort: "last",
          defaultDir: "desc",
        },
        {
          key: "security_events",
          title: "Riwayat keamanan",
          columns: [c("date", "Waktu", "date"), c("action", "Aksi"), c("operator", "Operator"), c("resource", "Objek")],
          select: sql`a.id, a.created_at::date::text as date, a.action, coalesce(a.operator, '') as operator, coalesce(a.resource, '') as resource`,
          from: sql`audit_events a`,
          where: sql`a.workspace_id = ${ws} and (a.action like 'device.%' or a.action like 'auth.%' or a.action like 'pin.%')`,
          search: ["a.action", "a.operator", "a.resource"],
          sort: { date: "a.created_at", action: "a.action", operator: "a.operator" },
          defaultSort: "date",
          defaultDir: "desc",
        },
      ];
    case "rules":
      return [
        {
          key: "rules_current",
          title: "Aturan aktif",
          columns: [c("rule", "Aturan"), c("value", "Nilai"), c("updated", "Diperbarui", "date")],
          select: sql`x.id, x.rule, x.value, x.updated`,
          from: sql`(
            select r.workspace_id::text as id, 'Prakiraan kas (minggu)' as rule, r.forecast_default_weeks::text as value, r.updated_at::date::text as updated
              from workspace_rules r where r.workspace_id = ${ws} and r.business_id = ${biz}
            union all
            select (${ws}::uuid)::text, 'Ambang stok menipis', r.low_stock_threshold::text, r.updated_at::date::text
              from workspace_rules r where r.workspace_id = ${ws} and r.business_id = ${biz}
            union all
            select (${ws}::uuid)::text, 'Jatuh tempo faktur (hari)', r.invoice_due_days::text, r.updated_at::date::text
              from workspace_rules r where r.workspace_id = ${ws} and r.business_id = ${biz}
          ) x`,
          where: sql`true`,
          search: [],
          sort: { rule: "rule", value: "value", updated: "updated" },
          defaultSort: "rule",
          defaultDir: "asc",
        },
        {
          key: "rule_changes",
          title: "Perubahan aturan",
          columns: [c("date", "Waktu", "date"), c("actor", "Oleh"), c("action", "Aksi")],
          select: sql`a.id, a.created_at::date::text as date, coalesce(a.operator, '') as actor, a.action`,
          from: sql`audit_events a`,
          where: sql`a.workspace_id = ${ws} and a.action like 'rule%'`,
          search: ["a.operator", "a.action"],
          sort: { date: "a.created_at", actor: "a.operator", action: "a.action" },
          defaultSort: "date",
          defaultDir: "desc",
        },
      ];
    default:
      return [];
  }
}

export function tableMeta(scope: string, ctx: AnalyticsCtx): AnalyticsTableMeta[] {
  return defs(ctx, scope).map((d) => ({ key: d.key, title: d.title, columns: d.columns }));
}

function formatCell(value: unknown, format: AnalyticsTableColumn["format"], currency: string): string {
  if (value === null || value === undefined) return "—";
  switch (format) {
    case "money":
      return formatMoney(String(value), currency);
    case "int":
      try {
        return new Intl.NumberFormat("id-ID", { maximumFractionDigits: 3 }).format(Number(value));
      } catch {
        return String(value);
      }
    case "pct":
      return `${Number(value)}%`;
    default:
      return String(value);
  }
}

export async function queryScopeTable(
  tx: Tx,
  ctx: AnalyticsCtx,
  scope: string,
  tableKey: string,
  opts: { page: number; pageSize: number; q: string; sortKey: string | null; sortDir: "asc" | "desc" | null },
) {
  const def = defs(ctx, scope).find((d) => d.key === tableKey);
  if (!def) throw new HttpError(404, "Tabel analitik tidak ditemukan.", "unknown_table");
  const page = Math.max(1, Math.floor(opts.page || 1));
  const pageSize = Math.min(50, Math.max(1, Math.floor(opts.pageSize || 10)));
  const offset = (page - 1) * pageSize;
  const like = `%${opts.q}%`;
  const searchConds = opts.q
    ? def.search.map((expr) => sql`${sql.raw(expr)} ilike ${like}`)
    : [];
  const searchSql = searchConds.length ? sql` and (${sql.join(searchConds, sql` or `)})` : sql``;
  const sortKey = def.columns.some((col) => col.key === opts.sortKey) ? (opts.sortKey as string) : def.defaultSort;
  const dir = opts.sortDir ?? def.defaultDir;

  const groupSql = def.groupBy ? sql` group by ${def.groupBy}` : sql``;
  const rowsRes = await tx.execute(sql`
    select * from (
      select ${def.select}
        from ${def.from}
       where ${def.where}${searchSql}${groupSql}
    ) z
    order by ${sql.raw(`"${sortKey.replace(/"/g, "")}"`)} ${sql.raw(dir === "asc" ? "asc" : "desc")}
    limit ${pageSize} offset ${offset}`);
  const totalRes = await tx.execute(sql`
    select count(*)::int as total from (
      select ${def.select}
        from ${def.from}
       where ${def.where}${searchSql}${groupSql}
    ) z`);

  const items = (rowsRes.rows as Record<string, unknown>[]).map((row) => {
    const out: Record<string, unknown> = { id: row.id };
    for (const col of def.columns) {
      out[col.key] = row[col.key];
      out[`${col.key}__f`] = formatCell(row[col.key], col.format, ctx.currency);
    }
    return out;
  });

  return {
    items,
    total: Number((totalRes.rows[0] as { total?: number } | undefined)?.total ?? 0),
    page,
    pageSize,
    table: { key: def.key, title: def.title, columns: def.columns } satisfies AnalyticsTableMeta,
  };
}

/** Dipakai tes: pastikan setiap scope punya ≥2 tabel nyata (spesifikasi §C.7). */
export function tableKeysFor(scope: string, ctx: AnalyticsCtx): string[] {
  return defs(ctx, scope).map((d) => d.key);
}
