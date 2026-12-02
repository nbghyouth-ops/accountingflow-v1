/**
 * Nama kuki perangkat (D-R27-1).
 *
 * Berkas terpisah TANPA impor basis data: `src/proxy.ts` berjalan di edge dan hanya
 * perlu nama kuki, jadi ia tidak boleh menarik `@/db` (atau modul lisensi yang
 * mengimpornya) ke dalam bundel proxy.
 */
export const DEVICE_COOKIE_NAME = "bf_device";

/** Umur kuki perangkat: 400 hari (samakan dengan `setDeviceCookie`). */
export const DEVICE_COOKIE_MAX_AGE = 60 * 60 * 24 * 400;