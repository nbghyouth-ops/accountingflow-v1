/**
 * Kredensial lisensi (R24 V3, D-R24-3).
 *
 * HANYA salt + hash scrypt 32-byte di sini. Plaintext password lisensi TIDAK boleh
 * ada di kode, repo, log, laporan, ZIP, atau `.checkpoints`. `scan:license` memindai
 * setiap literal 20–64 karakter dan menjalankan scrypt dengan garam ini untuk
 * membuktikan tidak ada salinan plaintext yang terselip.
 *
 * Parameter: scrypt N=16384, r=8, p=1, dkLen=32 — input = password UTF-8 setelah
 * `trim()` (spasi/CRLF di ujung diabaikan, tanpa normalisasi Unicode, sensitif huruf).
 *
 * Modul ini `server-only`: tidak pernah ikut bundel klien (diuji `scan:license` #2).
 */

export const LICENSE_SCRYPT = { N: 16384, r: 8, p: 1, dkLen: 32 } as const;

export const LICENSE_SALT_HEX = "19ef5706acd4b3635f561a2104f5e0af";
export const LICENSE_HASH_HEX = "0e123e77fca2fc6452a3555d0db55ed33beb1fa8e29ec661c25f6daf13bfa738";

export type LicenseCredential = { saltHex: string; hashHex: string };

/** Kredensial produksi — satu-satunya yang diikat rute produksi. */
export const PRODUCTION_CREDENTIAL: LicenseCredential = {
  saltHex: LICENSE_SALT_HEX,
  hashHex: LICENSE_HASH_HEX,
};
