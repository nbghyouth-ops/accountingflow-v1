/**
 * Satu sumber kebenaran status lisensi (C.00 V3).
 *
 * Aturan:
 *  - Aktivasi diikat ke `user.id` (tabel `license_activations`), bukan kuki.
 *  - Bila Google BELUM dikonfigurasi (deploy pertama / Mode Perangkat), gerbang TETAP
 *    aktif dan gagal-tertutup lewat kuki `site_access` bertanda-tangan HMAC
 *    (D-R25-1). Tanpa secret yang layak tidak ada kuki sah → semua ditolak.
 *  - Setiap galat DB = TIDAK berlisensi (fail-closed), kecuali nilai cache positif ≤5 dtk.
 */
import { hkdfSync } from "node:crypto";
import { getUserSession, type UserSession } from "../auth/session";
import { resolveAuthConfig } from "../fallback/config";
import { LICENSE_HASH_HEX } from "./credential";
import { devicePrincipalFor, type DevicePrincipal } from "./device-principal";
import { SITE_ACCESS_COOKIE, siteAccessConfigured, verifySiteAccess } from "./site-access";
import { isLicensed, licenseEpoch } from "./store";

export type LicenseStateName = "unconfigured" | "unauthenticated" | "unlicensed" | "licensed" | "unavailable";

export type LicenseGate = {
  enforced: boolean;
  state: LicenseStateName;
  user: UserSession | null;
  /** D-R27-1: prinsipal perangkat hasil pairing (null bila tidak ada kuki/tidak sah). */
  device?: DevicePrincipal | null;
};

// U-33 (R29): TTL 2 dtk, bukan 5 dtk. Dulu pencabutan lintas dua proses terukur 6 dtk
// (5 dtk cache + latensi) sementara dokumentasi menjanjikan ≤5 dtk. TTL 2 dtk memberi
// margin terukur dan tetap ≤1 kueri lisensi per permintaan (syarat §C.11).
export const LICENSE_CACHE_TTL_MS = 2000;

type CacheEntry = { licensed: boolean; at: number };
const globalForLicense = globalThis as typeof globalThis & { __bfLicenseCache?: Map<string, CacheEntry> };
const cache = (globalForLicense.__bfLicenseCache ??= new Map<string, CacheEntry>());

/**
 * Kunci HMAC untuk nama bucket limiter. FAIL-CLOSED: tanpa secret yang layak tidak ada
 * kunci (dulu ada konstanta cadangan — dihapus di D-R25-1 karena membuat bucket dapat
 * ditebak dan menutupi salah konfigurasi).
 */
export function licenseHmacKey(secret?: string | null): string | null {
  const raw = secret ?? process.env.BETTER_AUTH_SECRET;
  const value = raw?.trim() ?? "";
  if (value.length < 32) return null;
  const ikm = Buffer.from(value, "utf8");
  const salt = Buffer.from(LICENSE_HASH_HEX, "hex");
  const out = hkdfSync("sha256", ikm, salt, Buffer.from("bf-license-v3"), 32);
  return Buffer.from(out).toString("hex");
}

/** `true`/`false`; galat DB → cache positif (≤TTL) bila ada, selain itu `false`. */
export async function isLicensedCached(userId: string): Promise<boolean> {
  return (await isLicensedVerdict(userId)) === true;
}

/**
 * U-32 (R29): verdict TRI-state. `null` berarti status lisensi TIDAK DAPAT DIPASTIKAN
 * karena DB gagal sesaat. Pemanggil lapis 2/3 harus menjawab 503 netral / layar coba-lagi
 * — BUKAN popup lisensi (itu akan menyesatkan pemilik berlisensi saat DB sibuk).
 */
export async function isLicensedVerdict(userId: string): Promise<boolean | null> {
  const now = Date.now();
  const hit = cache.get(userId);
  if (hit && now - hit.at < LICENSE_CACHE_TTL_MS) return hit.licensed;
  try {
    const licensed = await isLicensed(userId);
    cache.set(userId, { licensed, at: now });
    if (cache.size > 10_000) {
      for (const [k, v] of cache) if (now - v.at > LICENSE_CACHE_TTL_MS) cache.delete(k);
    }
    return licensed;
  } catch {
    return hit?.licensed ?? null;
  }
}

export function forgetLicensedUser(userId: string): void {
  cache.delete(userId);
}

function cookieValue(headers: Headers, name: string): string | null {
  const raw = headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

/**
 * D-R25-1 · Mode TANPA Google: gerbang tetap AKTIF dan gagal-tertutup, memakai kuki
 * `site_access` bertanda-tangan yang epoch-nya harus sama dengan `license_state.epoch`.
 * Tanpa `BETTER_AUTH_SECRET` layak → tidak ada kuki sah (semua ditolak).
 */
export async function deviceModeGate(headers: Headers): Promise<LicenseGate> {
  if (!siteAccessConfigured()) return { enforced: true, state: "unlicensed", user: null };
  let epoch: number | null = null;
  let epochFailed = false;
  try {
    epoch = await licenseEpoch();
  } catch {
    epochFailed = true; // DB galat → tidak dapat memastikan epoch
  }
  if (epochFailed && cookieValue(headers, SITE_ACCESS_COOKIE)) {
    // U-32: kuki ada tetapi status tidak dapat dipastikan → layanan sibuk, bukan gerbang lisensi.
    return { enforced: true, state: "unavailable", user: null };
  }
  const verdict = verifySiteAccess(cookieValue(headers, SITE_ACCESS_COOKIE), {
    expectedEpoch: epoch ?? undefined,
  });
  return { enforced: true, state: verdict.ok ? "licensed" : "unlicensed", user: null };
}

/**
 * D-R27-1 · Verdict gerbang untuk satu permintaan.
 *
 * Urutan: (1) mode tanpa Google → gerbang kuki gagal-tertutup; (2) sesi Google ada →
 * verdict AKUN (akun belum berlisensi tetap `unlicensed` walau perangkatnya bergrant);
 * (3) tanpa sesi → verdict PERANGKAT: perangkat bergrant di workspace yang punya owner
 * berlisensi dianggap berlisensi; selain itu `unauthenticated` (lapis 2 yang menolak).
 * Tidak ada jalan pintas: tanpa kuki perangkat sah hasilnya persis seperti sebelum R27.
 */
export async function licenseGateForRequest(headers: Headers): Promise<LicenseGate> {
  const cfg = await resolveAuthConfig();
  if (!cfg.googleConfigured) return deviceModeGate(headers);
  let user: UserSession | null = null;
  try {
    user = await getUserSession(headers);
  } catch {
    // U-32: DB gagal sesaat bukan alasan menampilkan gerbang lisensi.
    return { enforced: true, state: "unavailable", user: null };
  }
  if (user) {
    const licensed = await isLicensedVerdict(user.userId);
    if (licensed === null) return { enforced: true, state: "unavailable", user };
    return { enforced: true, state: licensed ? "licensed" : "unlicensed", user };
  }
  const device = await devicePrincipalFor(headers);
  if (device?.licensed) return { enforced: true, state: "licensed", user: null, device };
  return { enforced: true, state: "unauthenticated", user: null, device };
}

/** Rute yang tetap boleh diakses akun bersesi TANPA aktivasi (allowlist V3). */
/**
 * Rute pra-sesi yang sudah punya autentikasi sendiri (lapis perangkat / alur undangan).
 * Tidak melemahkan gerbang: rute ini tetap menolak tanpa sesi/perangkat sah, dan
 * `/onboarding/complete` (provisioning) TIDAK ada di sini.
 */
const DEVICE_LAYER = new Set([
  "/device/status",
  "/device/unlock",
  "/device/lock",
  "/device/pair",
  // R27-4: tautan perangkat harus bisa menjawab 401/CSRF sebelum sesi dikenal;
  // handler sendiri menolak akun tanpa lisensi (403 license_required).
  "/device/link",
  "/onboarding/draft",
  "/onboarding/pin",
  // D-R25-1: `/auth/device-bootstrap` DIKELUARKAN dari allowlist — di mode tanpa Google
  // rute ini wajib kuki `site_access` (dulu pintu masuk tanpa password saat Google kosong).
  "/auth/emergency/status",
  "/auth/emergency-login",
  "/auth/emergency/logout",
  "/invitations/accept",
]);

export function isLicenseAllowlistedPath(pattern: string): boolean {
  if (pattern === "/health") return true;
  // Permukaan gerbang itu sendiri (halaman dirender route handler Next, bukan dispatch).
  if (pattern === "/license-gate") return true;
  if (pattern === "/verify-password") return true;
  if (pattern === "/account/me") return true;
  if (DEVICE_LAYER.has(pattern)) return true;
  if (pattern.startsWith("/v1/public/") || pattern.startsWith("/public/")) return true;
  return false;
}
