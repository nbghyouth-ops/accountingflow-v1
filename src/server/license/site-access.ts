/**
 * D-R25-1 · Kuki akses situs bertanda-tangan (`site_access`) untuk mode TANPA Google.
 *
 * Mengapa ada: pada deploy pertama (ENV Google belum diisi / salah ketik) tidak ada
 * identitas stabil untuk mengikat aktivasi V3. Gerbang TIDAK BOLEH mati — mode ini
 * gagal-tertutup: seluruh aplikasi (termasuk `/auth/device-bootstrap`, `/onboarding*`,
 * `/device/*`, `/api/v1/*`, halaman) hanya dapat dibuka dengan kuki ini.
 *
 * Kunci: HKDF-SHA256(ikm = BETTER_AUTH_SECRET, salt = LICENSE_HASH_HEX, info = "bf-site-access-v1").
 * Tanpa `BETTER_AUTH_SECRET` yang sah TIDAK ada kunci dan tidak ada kuki yang dapat
 * diterbitkan/diverifikasi (tidak ada kunci cadangan, tidak ada backdoor).
 *
 * Token: `v1.<epoch>.<exp>.<hmac-base64url>`; `epoch` harus sama dengan `license_state.epoch`
 * (pencabutan/rotasi langsung membatalkan semua kuki). `exp` = detik epoch.
 */
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { LICENSE_HASH_HEX } from "./credential";

export const SITE_ACCESS_COOKIE = "site_access";
export const SITE_ACCESS_TTL_SECONDS = 31_536_000; // 1 tahun, digulir saat verifikasi sukses
const MIN_SECRET_LENGTH = 32;

/** Kunci HMAC 32 byte, atau `null` bila secret tidak layak (fail-closed). */
export function siteAccessKey(secret: string | null | undefined): Buffer | null {
  const value = secret?.trim() ?? "";
  if (value.length < MIN_SECRET_LENGTH) return null;
  const out = hkdfSync(
    "sha256",
    Buffer.from(value, "utf8"),
    Buffer.from(LICENSE_HASH_HEX, "hex"),
    Buffer.from("bf-site-access-v1"),
    32,
  );
  return Buffer.from(out);
}

function keyFromEnv(): Buffer | null {
  return siteAccessKey(process.env.BETTER_AUTH_SECRET);
}

export function siteAccessConfigured(): boolean {
  return keyFromEnv() !== null;
}

export function signSiteAccess(
  epoch: number,
  opts: { secret?: string | null; now?: number } = {},
): { token: string; maxAge: number } | null {
  const key = opts.secret !== undefined ? siteAccessKey(opts.secret) : keyFromEnv();
  if (!key) return null;
  if (!Number.isInteger(epoch) || epoch < 1) return null;
  const exp = Math.floor((opts.now ?? Date.now()) / 1000) + SITE_ACCESS_TTL_SECONDS;
  const payload = `v1.${epoch}.${exp}`;
  const mac = createHmac("sha256", key).update(payload).digest("base64url");
  return { token: `${payload}.${mac}`, maxAge: SITE_ACCESS_TTL_SECONDS };
}

export type SiteAccessVerdict =
  | { ok: true; epoch: number }
  | { ok: false; code: "unconfigured" | "missing" | "malformed" | "expired" | "epoch" | "signature" };

/**
 * Verifikasi tanpa DB (dipakai lapis 1/proxy): HMAC + masa berlaku.
 * `expectedEpoch` opsional; bila diberikan, epoch token harus sama (dipakai lapis 2).
 */
export function verifySiteAccess(
  token: string | null | undefined,
  opts: { secret?: string | null; now?: number; expectedEpoch?: number } = {},
): SiteAccessVerdict {
  const key = opts.secret !== undefined ? siteAccessKey(opts.secret) : keyFromEnv();
  if (!key) return { ok: false, code: "unconfigured" };
  if (!token) return { ok: false, code: "missing" };
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return { ok: false, code: "malformed" };
  const epoch = Number(parts[1]);
  const exp = Number(parts[2]);
  if (!Number.isInteger(epoch) || epoch < 1 || !Number.isInteger(exp)) return { ok: false, code: "malformed" };
  if (exp * 1000 <= (opts.now ?? Date.now())) return { ok: false, code: "expired" };
  const expected = createHmac("sha256", key).update(`v1.${parts[1]}.${parts[2]}`).digest("base64url");
  const given = parts[3] ?? "";
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(given, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, code: "signature" };
  if (opts.expectedEpoch !== undefined && epoch !== opts.expectedEpoch) return { ok: false, code: "epoch" };
  return { ok: true, epoch };
}

export function siteAccessCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure,
    path: "/",
    maxAge: SITE_ACCESS_TTL_SECONDS,
  };
}
