/**
 * D-R27-1 · Prinsipal PERANGKAT untuk gerbang lisensi.
 *
 * Mengapa ada: staf/kasir yang memasangkan perangkatnya memakai kode pairing dari pemilik
 * biasanya TIDAK punya akun Google (dan karenanya tidak punya `license_activations`
 * sendiri). Tanpa jalur ini, seluruh aplikasi tetap tertutup bagi mereka walau pemilik
 * sudah berlisensi — laporan R26: `/pair` dan halaman lain selalu terlempar ke `/sign-in`.
 *
 * Aturan yang mengikat:
 *  - Hanya perangkat AKTIF dengan GRANT AKTIF yang punya verdict.
 *  - Verdict `licensed=true` hanya bila workspace grant itu masih punya ≥1 anggota owner
 *    aktif yang aktivasi lisensinya berlaku (`epoch = license_state.epoch`) — jadi
 *    `license:revoke` pada pemilik mencabut akses SEMUA perangkat pairing di workspace itu.
 *  - Gagal-tertutup: galat DB tidak pernah menjadi `licensed`. Nilai positif yang masih
 *    segar (≤5 dtk) boleh dipakai agar satu gangguan singkat tidak mengunci kasir di
 *    tengah transaksi; tidak ada jalur yang membuka akses tanpa baris DB yang sah.
 */
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { deviceGrants, devices } from "@/db/schema";
import { sha256 } from "@/lib/crypto";
import { DEVICE_COOKIE_NAME } from "./device-cookie";
import { workspaceHasLicensedOwner } from "./store";

// U-33 (R29): TTL 2 dtk agar pencabutan lintas dua proses ≤5 dtk dengan margin
// terukur. Sebelumnya 5 dtk membuat pencabutan terukur 6 dtk (melampaui janji).
export const DEVICE_PRINCIPAL_CACHE_TTL_MS = 2000;

export type DevicePrincipal = {
  /** Token perangkat (nilai kuki). Tidak pernah dicatat ke log. */
  token: string;
  deviceId: string;
  /** Workspace grant aktif (null bila perangkat tidak punya grant aktif). */
  workspaceId: string | null;
  grantId: string | null;
  role: string | null;
  /** true = perangkat boleh bekerja atas izin pemilik berlisensi. */
  licensed: boolean;
};

type CacheEntry = { value: DevicePrincipal | null; at: number };
const globalForPrincipal = globalThis as typeof globalThis & {
  __bfDevicePrincipalCache?: Map<string, CacheEntry>;
};
const cache = (globalForPrincipal.__bfDevicePrincipalCache ??= new Map<string, CacheEntry>());

/** Nilai kuki perangkat dari header `Cookie` (dibaca tanpa `next/headers`). */
export function deviceCookieValue(headers: Headers): string | null {
  const raw = headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() !== DEVICE_COOKIE_NAME) continue;
    const value = decodeURIComponent(part.slice(idx + 1).trim());
    return value && value.length <= 200 ? value : null;
  }
  return null;
}

export function hasDeviceCookie(headers: Headers): boolean {
  return Boolean(deviceCookieValue(headers));
}

/** Buang verdict cache (dipakai saat perangkat dicabut / PIN diubah / pairing selesai). */
export function forgetDevicePrincipal(token: string | null | undefined): void {
  if (!token) return;
  cache.delete(sha256(token));
}

async function resolve(token: string): Promise<DevicePrincipal | null> {
  const rows = await db
    .select({
      deviceId: devices.id,
      grantId: deviceGrants.id,
      workspaceId: deviceGrants.workspaceId,
      role: deviceGrants.role,
    })
    .from(devices)
    .leftJoin(
      deviceGrants,
      and(eq(deviceGrants.deviceId, devices.id), eq(deviceGrants.status, "active")),
    )
    .where(and(eq(devices.tokenHash, sha256(token)), eq(devices.status, "active")))
    .orderBy(desc(deviceGrants.createdAt))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  // Perangkat BARU hasil `/device/pair` selalu punya grant; perangkat tanpa grant
  // (mis. grant dicabut) tetap dikenali tetapi tidak berlisensi.
  let licensed = false;
  if (row.grantId && row.workspaceId) {
    try {
      licensed = await workspaceHasLicensedOwner(row.workspaceId);
    } catch {
      licensed = false;
    }
  }
  return {
    token,
    deviceId: row.deviceId,
    workspaceId: row.workspaceId ?? null,
    grantId: row.grantId ?? null,
    role: row.role ?? null,
    licensed,
  };
}

/**
 * Verdict perangkat untuk satu token, di-cache ≤5 dtk (kunci = sha256 token).
 * `null` = tidak ada perangkat sah. Galat DB → `null` (gagal-tertutup), kecuali entri
 * cache yang masih segar.
 */
export async function devicePrincipalForToken(
  token: string | null | undefined,
): Promise<DevicePrincipal | null> {
  if (!token || token.length > 200) return null;
  const key = sha256(token);
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < DEVICE_PRINCIPAL_CACHE_TTL_MS) return hit.value;
  try {
    const value = await resolve(token);
    cache.set(key, { value, at: now });
    if (cache.size > 10_000) {
      for (const [k, v] of cache) {
        if (now - v.at >= DEVICE_PRINCIPAL_CACHE_TTL_MS) cache.delete(k);
      }
    }
    return value;
  } catch {
    return hit && now - hit.at < DEVICE_PRINCIPAL_CACHE_TTL_MS ? hit.value : null;
  }
}

export async function devicePrincipalFor(headers: Headers): Promise<DevicePrincipal | null> {
  return devicePrincipalForToken(deviceCookieValue(headers));
}

/**
 * Dipakai `src/server/core.ts`: perangkat ini boleh bekerja di workspace tersebut karena
 * grant-nya aktif DAN pemilik berlisensi masih sah? Hanya `true` bila keduanya benar.
 */
export async function deviceDelegatedForWorkspace(
  headers: Headers,
  workspaceId: string,
): Promise<boolean> {
  const principal = await devicePrincipalFor(headers);
  return Boolean(principal?.licensed && principal.workspaceId === workspaceId);
}