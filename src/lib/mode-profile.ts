/**
 * Registri mode (R20_SPEC §(c), P3-UI 3.3) — satu sumber kebenaran untuk Mode Sederhana/Lanjutan.
 *
 * Aturan yang ditegakkan berkas ini (diuji `tests/unit/mode-profile.test.ts`):
 *  1. SETIAP rute di `feature-registry.ts` WAJIB punya entri di sini — tanpa itu tes GAGAL.
 *  2. Mode hanya mengubah TAMPILAN. Tautan langsung ke rute `advanced` tetap bekerja bila izin ada
 *     (banner `AdvancedModeBanner` mengingatkan), sedangkan rute `HIDDEN` tetap 404 (BF-068).
 *  3. Tier di sini MENCERMINKAN perilaku navigasi yang sudah ada (`NavItem.advanced`) supaya
 *     visibilitas runtime tidak berubah tanpa keputusan tertulis — lihat DECISIONS.md D-50.
 */
import { FEATURES } from "./feature-registry";

export type ModeTier = "simple" | "advanced";

export type ModeEntry = {
  /** Pola rute registri (relatif, tanpa grup `(app)`). */
  route: string;
  tier: ModeTier;
  /** Kunci grup menu (`navigation.ts` GROUPS) atau grup tambahan untuk rute non-menu. */
  menuGroup: string;
  /** Kartu Beranda yang menyorot modul ini (opsional). */
  homeCard?: string;
  /** Kunci materi Pusat Belajar yang relevan (opsional). */
  lessonKeys?: string[];
};

const SIMPLE = "simple" as const;
const ADV = "advanced" as const;

/**
 * Tier per rute. Daftar ini merangkum navigasi `navigation.ts`:
 * `advanced: true` → `advanced`, sisanya → `simple`. Rute non-menu (publik, alias, halaman
 * turunan) mendapat tier yang paling dekat agar tidak ada rute tanpa penanda.
 */
const TIERS: Record<string, ModeTier> = {
  // Publik & pra-autentikasi
  "/": SIMPLE,
  "/sign-in": SIMPLE,
  "/onboarding": SIMPLE,
  "/pair": SIMPLE,
  "/guide": SIMPLE,
  "/s/[slug]": SIMPLE,
  "/invite": SIMPLE,

  // Modul inti (Mode Sederhana)
  "/dashboard": SIMPLE,
  "/finance": SIMPLE,
  "/sales": SIMPLE,
  "/documents": SIMPLE,
  "/products": SIMPLE,
  "/products/new": SIMPLE,
  "/products/[id]/edit": SIMPLE,
  "/purchasing": SIMPLE,
  "/crm": SIMPLE,
  "/crm/[id]": SIMPLE,
  "/bookings": SIMPLE,
  "/marketplace": SIMPLE,
  "/marketplace/sku-mapping": SIMPLE,
  "/bank": SIMPLE,
  "/storefront": SIMPLE,
  "/rfq": SIMPLE,
  "/tasks": SIMPLE,
  "/reports": SIMPLE,
  "/reports/export": SIMPLE,
  "/reports/marketplace-performance": SIMPLE,
  "/reports/revenue-overview": SIMPLE,
  "/reports/profit-loss": SIMPLE,
  "/settings": SIMPLE,
  "/settings/language": SIMPLE,
  "/settings/security": SIMPLE,
  "/settings/rules": SIMPLE,
  "/import": SIMPLE,
  "/devices": SIMPLE,
  "/legal": SIMPLE,
  "/learn": SIMPLE,
  "/help": SIMPLE,
  "/purchasing/suppliers": SIMPLE,

  // Modul operasional lanjutan (Mode Lanjutan)
  "/hr": ADV,
  "/operations": ADV,
  "/marketing": ADV,
  "/marketing/vouchers": ADV,
  "/projects": ADV,
  "/assets": ADV,
  "/personal": ADV,
  "/bridge": ADV,
  "/templates": ADV,
  // Catatan (D-50): navigasi menampilkan /forecast & /insights juga di Mode Sederhana
  // (grup Laporan tanpa penanda `advanced`). Tier di sini mengikuti perilaku itu supaya
  // visibilitas runtime tidak berubah tanpa keputusan tertulis.
  "/forecast": SIMPLE,
  "/insights": SIMPLE,

  // Alias PRD v6.0 A.6 — mengikuti tier tujuan sebenarnya
  "/finance/forecast": SIMPLE,
  "/finance/owner-bridge": ADV,
  "/personal/reports": ADV,
  "/reports/activity": SIMPLE,
  "/reports/bi": SIMPLE,
  "/reports/marketplace": SIMPLE,
  "/operations/production": ADV,
  "/settings/system-status": SIMPLE,
};

const GROUPS: Record<string, string> = {
  "/dashboard": "main",
  "/finance": "operations",
  "/finance/forecast": "operations",
  "/finance/owner-bridge": "operations",
  "/sales": "operations",
  "/documents": "operations",
  "/bookings": "operations",
  "/products": "operations",
  "/products/new": "operations",
  "/products/[id]/edit": "operations",
  "/purchasing": "operations",
  "/purchasing/suppliers": "operations",
  "/crm": "operations",
  "/crm/[id]": "operations",
  "/marketplace": "operations",
  "/marketplace/sku-mapping": "operations",
  "/bank": "operations",
  "/storefront": "operations",
  "/rfq": "operations",
  "/hr": "management",
  "/tasks": "management",
  "/operations": "management",
  "/operations/production": "management",
  "/marketing": "management",
  "/marketing/vouchers": "management",
  "/projects": "management",
  "/assets": "management",
  "/personal": "management",
  "/personal/reports": "management",
  "/bridge": "management",
  "/reports": "reports",
  "/reports/export": "reports",
  "/reports/activity": "reports",
  "/reports/marketplace": "reports",
  "/reports/marketplace-performance": "reports",
  "/reports/revenue-overview": "reports",
  "/reports/profit-loss": "reports",
  "/reports/bi": "reports",
  "/forecast": "reports",
  "/insights": "reports",
  "/settings": "settings",
  "/settings/language": "settings",
  "/settings/security": "settings",
  "/settings/rules": "settings",
  "/settings/system-status": "settings",
  "/import": "settings",
  "/templates": "settings",
  "/devices": "settings",
  "/legal": "settings",
  "/learn": "settings",
  "/help": "settings",
};

/** Grup untuk rute publik/pra-autentikasi (di luar `navigation.ts`). */
const PUBLIC_GROUP = "public";

/** Kartu Beranda & materi Pusat Belajar yang relevan per rute (opsional, informatif). */
const HOME_CARDS: Record<string, string> = {
  "/finance": "cash",
  "/sales": "sales",
  "/products": "stock",
  "/import": "import",
  "/reports": "reports",
  "/learn": "learn",
};

export const MODE_PROFILE: ModeEntry[] = FEATURES.map((f) => ({
  route: f.route,
  tier: TIERS[f.route] ?? SIMPLE,
  menuGroup: GROUPS[f.route] ?? PUBLIC_GROUP,
  homeCard: HOME_CARDS[f.route],
  lessonKeys: undefined,
}));

const BY_ROUTE = new Map(MODE_PROFILE.map((e) => [e.route, e]));

/** Entri registri untuk sebuah rute (undefined bila rute belum terdaftar — tes menjaganya). */
export function modeEntry(route: string): ModeEntry | undefined {
  return BY_ROUTE.get(route);
}

/** Tier sebuah rute; rute tak dikenal dianggap `simple` (tidak menyembunyikan apa pun). */
export function tierOf(route: string): ModeTier {
  return BY_ROUTE.get(route)?.tier ?? SIMPLE;
}

/**
 * Apakah rute terlihat pada mode tertentu.
 * `advanced` menampilkan SEMUA rute; `simple` hanya menampilkan rute bertier `simple`.
 * Tidak menyentuh izin: pemanggil tetap memeriksa `can(perm)` sendiri.
 */
export function visibleInMode(route: string, mode: ModeTier): boolean {
  if (mode === "advanced") return true;
  return tierOf(route) === "simple";
}

/** Daftar rute yang hanya muncul di Mode Lanjutan (untuk banner & pengurutan menu). */
export const ADVANCED_ROUTES: string[] = MODE_PROFILE.filter((e) => e.tier === "advanced").map((e) => e.route);

/** Registri tier per widget analitik/Beranda (§C.9). */
export const WIDGET_TIERS: Record<string, ModeTier> = {
  "widget:dashboard.kpi_cash": SIMPLE,
  "widget:dashboard.kpi_sales": SIMPLE,
  "widget:dashboard.kpi_profit": SIMPLE,
  "widget:dashboard.kpi_ar": SIMPLE,
  "widget:dashboard.kpi_ap": ADV,
  "widget:dashboard.kpi_low_stock": SIMPLE,
  "widget:dashboard.trend_income_expense": SIMPLE,
  "widget:dashboard.growth_gauge": SIMPLE,
  "widget:dashboard.sales_by_weekday": SIMPLE,
  "widget:dashboard.sales_by_channel": SIMPLE,
  "widget:dashboard.top_products": SIMPLE,
  "widget:dashboard.butterfly_ar_ap": ADV,
  "widget:dashboard.cash_12m": ADV,
  "widget:dashboard.recent_sales": SIMPLE,
  "widget:dashboard.attention": SIMPLE,
  "widget:dashboard.marketplace_channels": ADV,
  "widget:dashboard.activity": SIMPLE,
  "widget:dashboard.shortcuts": SIMPLE,
  "widget:dashboard.learn_progress": SIMPLE,
  "widget:finance.overview": SIMPLE,
  "widget:finance.charts": ADV,
  "widget:sales.overview": SIMPLE,
  "widget:sales.charts": ADV,
  "widget:products.overview": SIMPLE,
  "widget:purchasing.overview": ADV,
  "widget:reports.overview": SIMPLE,
};

export function widgetVisible(widgetId: string, mode: ModeTier): boolean {
  if (mode === "advanced") return true;
  return (WIDGET_TIERS[widgetId] ?? SIMPLE) === "simple";
}
