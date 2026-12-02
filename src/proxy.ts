import { NextResponse, type NextRequest } from "next/server";
import { DEVICE_COOKIE_NAME } from "./server/license/device-cookie";
import { SITE_ACCESS_COOKIE, siteAccessConfigured, verifySiteAccess } from "./server/license/site-access";
import { HIDDEN_PATH_HEADER } from "./lib/route-visibility";

/**
 * Lapis 1 gerbang (C.00 V3 + D-R25-1). Dua mode, keduanya GAGAL-TERTUTUP:
 *
 *  A. Google dikonfigurasi  → hanya memeriksa KEBERADAAN kuki sesi Better Auth
 *     (bukan autentikasi). Verifikasi sesi + aktivasi lisensi di lapis 2 (`dispatch()`)
 *     dan lapis 3 (layout server).
 *  B. Google TIDAK dikonfigurasi → seluruh aplikasi (termasuk `/auth/device-bootstrap`,
 *     `/onboarding*`, `/device/*`, `/api/v1/*`) menuntut kuki `site_access` bertanda-tangan
 *     HMAC. Tanpa `BETTER_AUTH_SECRET` yang sah → 503 netral, tidak pernah terbuka.
 *
 * Header internal Next (`x-middleware-subrequest`, dll.) DIBUANG di tepi agar kelas
 * kerentanan bypass middleware tidak berlaku (S4/S28).
 */
const SESSION_COOKIES = ["better-auth.session_token", "__Secure-better-auth.session_token"];

/** Selalu publik di kedua mode (aset statis + health + halaman gerbang + verifikasi). */
const PUBLIC_EXACT = new Set([
  "/license-gate",
  "/api/verify-password",
  "/api/health",
  // R27-5: jalur yang sama lewat rewrite `/api/v1/health`; tanpa ini monitor eksternal
  // menerima 401 lisensi alih-alih status skema 503 yang terstruktur.
  "/api/v1/health",
  "/favicon.ico",
  "/robots.txt",
  "/manifest.webmanifest",
  // D-R27-2 (R27): halaman legal STATIS (tanpa data tenant) selalu publik di KEDUA mode.
  // Alasan nyata: verifikasi/peninjauan Google OAuth menuntut URL kebijakan privasi dan
  // syarat layanan dapat dibuka tanpa masuk akun. Halaman `/legal` di dalam aplikasi
  // (dokumen + penerimaan + permintaan pemilik data) TIDAK ikut publik — hanya path ini.
  "/legal/terms",
  "/legal/privacy",
]);

const PUBLIC_PREFIX = [
  "/_next/",
  "/fonts/",
  "/logo-",
  "/icon",
  "/apple-icon",
  "/opengraph-image",
  "/twitter-image",
  "/favicon-",
];

/** Hanya publik di mode Google (autentikasi Google sendiri + permukaan publik). */
const GOOGLE_PUBLIC_PREFIX = [
  "/sign-in",
  // BF-147 (R26): halaman pemasaran/publik yang memang harus bisa dibaca tanpa sesi.
  // Sebelumnya `/`, `/guide`, `/legal`, `/invite`, `/pair` ikut ter-gate sehingga pengunjung
  // baru selalu terlempar ke `/sign-in` dan tes halaman publik diam-diam menguji halaman lain.
  // Mode perangkat (B) TIDAK berubah: kuki `site_access` tetap wajib (D-R25-1).
  "/guide",
  // D-R27-2: HANYA dua halaman statis legal yang publik (di PUBLIC_EXACT, kedua mode).
  // Prefiks `/legal` dulu ikut allowlist sehingga halaman berdata `/legal` (dokumen +
  // riwayat persetujuan workspace) juga terbuka 200; itu bertentangan dengan komentar
  // desain dan terbukti di smoke:security R27.
  "/invite",
  "/pair",
  "/api/auth/",
  "/api/v1/public/",
  "/api/v1/device/",
  "/api/v1/onboarding/",
  "/api/v1/auth/",
  "/api/v1/invitations/",
  "/s/",
];

const INTERNAL_HEADERS = [
  "x-middleware-subrequest",
  "x-middleware-next",
  "x-middleware-rewrite",
  "x-nextjs-rewrite",
  "x-nextjs-redirect",
];

function isAlwaysPublic(path: string): boolean {
  if (PUBLIC_EXACT.has(path)) return true;
  return PUBLIC_PREFIX.some((p) => path.startsWith(p));
}

const denied = (code: string, message: string, status = 401) =>
  NextResponse.json(
    { type: "about:blank", title: message, status, error: "license_required", code },
    { status, headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store" } },
  );

export function proxy(req: NextRequest) {
  const headers = new Headers(req.headers);
  for (const name of INTERNAL_HEADERS) headers.delete(name);

  const path = req.nextUrl.pathname;
  // BF-068: pathname dititipkan ke layout server agar rute berstatus `HIDDEN` dijawab 404
  // oleh server. Nilai SELALU ditimpa (klien tidak dapat memalsukan header ini).
  headers.set(HIDDEN_PATH_HEADER, path);
  if (isAlwaysPublic(path)) return NextResponse.next({ request: { headers } });

  const googleConfigured = Boolean(
    process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim(),
  );

  /* ── Mode B: tanpa Google → kuki akses situs bertanda-tangan wajib ── */
  if (!googleConfigured) {
    if (!siteAccessConfigured()) {
      // Tidak ada kunci HMAC (BETTER_AUTH_SECRET tidak layak): tidak ada jalan masuk.
      if (path.startsWith("/api/")) return denied("license_unconfigured", "Konfigurasi belum lengkap.", 503);
      return NextResponse.redirect(new URL("/license-gate?reason=unconfigured", req.url), {
        status: 307,
        headers: { "Cache-Control": "no-store" },
      });
    }
    const verdict = verifySiteAccess(req.cookies.get(SITE_ACCESS_COOKIE)?.value);
    if (verdict.ok) return NextResponse.next({ request: { headers } });
    if (path.startsWith("/api/")) {
      return denied("license_required", "Masukkan password lisensi terlebih dahulu.", 401);
    }
    const gate = new URL("/license-gate", req.url);
    gate.searchParams.set("next", path);
    return NextResponse.redirect(gate, { status: 307, headers: { "Cache-Control": "no-store" } });
  }

  /* ── Mode A: Google aktif ── */
  // Halaman beranda pemasaran: publik HANYA di mode Google (dan hanya path persis `/`,
  // bukan seluruh aplikasi). Di mode perangkat tetap wajib kuki `site_access`.
  if (path === "/" || GOOGLE_PUBLIC_PREFIX.some((p) => path.startsWith(p))) {
    return NextResponse.next({ request: { headers } });
  }

  // Lapis 1 hanya memeriksa KEBERADAAN identitas (bukan autentikasi): kuki sesi Google
  // ATAU kuki perangkat `bf_device`. Perangkat hasil pairing (D-R27-1) tidak punya sesi
  // Google; keberadaan kuki perangkat memiliki kekuatan yang sama dengan keberadaan kuki
  // sesi (keduanya diverifikasi ulang di lapis 2 dan 3), jadi ini tidak melemahkan gerbang.
  const hasSession = SESSION_COOKIES.some((c) => req.cookies.get(c)?.value);
  const hasDevice = Boolean(req.cookies.get(DEVICE_COOKIE_NAME)?.value);
  if (hasSession || hasDevice) return NextResponse.next({ request: { headers } });

  if (path.startsWith("/api/")) {
    // Bentuk seragam V3; `code` mempertahankan kontrak API lama untuk klien perangkat.
    return denied("auth_required", "Silakan masuk dengan Google.");
  }

  // BF-148 (R26): untuk RUTE HALAMAN (termasuk prefetch RSC `?_rsc=`) jawab dengan 307,
  // bukan 401 JSON. Prefetch yang menerima 401 mencetak "Failed to load resource" di konsol
  // setiap halaman publik yang menautkan rute terlindungi; 307 adalah jawaban yang memang
  // ditangani router Next tanpa galat. Rute API tetap 401 (kontrak S1/S4 tidak berubah).
  const signIn = new URL("/sign-in", req.url);
  signIn.searchParams.set("reason", "session");
  return NextResponse.redirect(signIn, { status: 307, headers: { "Cache-Control": "no-store" } });
}

export const config = {
  // Semua path; allowlist ditegakkan KODE (bukan dengan mengecualikan path dari matcher).
  matcher: ["/((?!_next/static|_next/image|fonts/).*)"],
};
