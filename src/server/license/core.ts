/**
 * Inti gerbang lisensi V3 — fungsi murni/terisolasi dengan konfigurasi DISUNTIKKAN.
 *
 * Tidak ada backdoor: rute produksi hanya mengikat `deps` ke konstanta nyata dan store DB.
 * Tes memakai `cfg` hash uji + store in-memory, jadi jalur sukses dapat diuji tanpa
 * mengetahui password pemilik (D-R24-2, C.5).
 */
import { createHmac, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { LICENSE_SCRYPT, type LicenseCredential } from "./credential";

export const LICENSE_WINDOW_MS = 10 * 60_000;
export const LICENSE_MIN_FAIL_MS = 800;
export const LICENSE_IP_MAX_FAILS = 5;
export const LICENSE_ESCALATE_1H = 10;
export const LICENSE_ESCALATE_24H = 20;
export const LICENSE_MAX_CONCURRENT_SCRYPT = 4;
export const LICENSE_GLOBAL_FAIL_THRESHOLD = 60;

export type LicenseAttempt = { failCount: number; windowStart: Date; lockedUntil: Date | null };

export type AttemptStore = {
  lockStatus(bucket: string, now: Date): Promise<LicenseAttempt>;
  recordFailure(bucket: string, now: Date): Promise<LicenseAttempt>;
  clear(bucket: string): Promise<void>;
  globalFailureCount(since: Date): Promise<number>;
  activate(userId: string, source: "password" | "invite"): Promise<void>;
};

export type VerifyDeps = {
  cfg: LicenseCredential;
  store: AttemptStore;
  /** Kunci HMAC untuk nama bucket (IP/user) — dari secret aplikasi, bukan ENV baru. */
  hmacKey: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  minFailMs?: number;
};

export type VerifyOutcome =
  | { status: 200; ok: true }
  | { status: 401; ok: false; code: "invalid" }
  | { status: 429; ok: false; code: "rate_limited"; retryAfterSeconds: number }
  | { status: 503; ok: false; code: "unavailable" };

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function normalizePassword(input: string): string {
  // Trim di ujung saja; input sangat panjang tetap di-hash pada 256 karakter pertama
  // agar biaya CPU tetap terbatas tanpa membocorkan perbedaan waktu.
  return input.trim().slice(0, 256);
}

/** scrypt SELALU dijalankan, termasuk untuk input kosong/terlalu panjang. */
export function scryptHash(password: string, saltHex: string): Promise<Buffer> {
  const salt = Buffer.from(saltHex, "hex");
  return new Promise((resolve, reject) => {
    scryptCb(
      normalizePassword(password),
      salt,
      LICENSE_SCRYPT.dkLen,
      { N: LICENSE_SCRYPT.N, r: LICENSE_SCRYPT.r, p: LICENSE_SCRYPT.p, maxmem: 64 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key as Buffer)),
    );
  });
}

/** Perbandingan waktu-konstan terhadap hash 32-byte; panjang salah = gagal tanpa throw. */
export function verifyCandidate(candidate: string, cfg: LicenseCredential): Promise<boolean> {
  return scryptHash(candidate, cfg.saltHex).then((derived) => {
    const expected = Buffer.from(cfg.hashHex, "hex");
    if (expected.length !== derived.length) return false;
    return timingSafeEqual(derived, expected);
  });
}

export function bucketKey(hmacKey: string, kind: "ip" | "user", value: string): string {
  return createHmac("sha256", hmacKey).update(`${kind}:${value}`).digest("hex");
}

export function lockFor(failCount: number, windowStart: Date): Date | null {
  if (failCount >= LICENSE_ESCALATE_24H) return new Date(windowStart.getTime() + 24 * 3600_000);
  if (failCount >= LICENSE_ESCALATE_1H) return new Date(windowStart.getTime() + 3600_000);
  if (failCount >= LICENSE_IP_MAX_FAILS) return new Date(windowStart.getTime() + LICENSE_WINDOW_MS);
  return null;
}

let activeScrypt = 0;

/**
 * Handler verifikasi yang bisa diuji. Batas laju diperiksa SEBELUM scrypt dijalankan
 * (melindungi CPU); verifikasi selalu melalui scrypt dan waktu gagal minimum seragam.
 */
export function createVerifyHandler(deps: VerifyDeps) {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? sleepDefault;
  const minFailMs = deps.minFailMs ?? LICENSE_MIN_FAIL_MS;

  async function limited(bucket: string): Promise<{ retryAfterSeconds: number } | null> {
    const st = await deps.store.lockStatus(bucket, now());
    if (st.lockedUntil && st.lockedUntil.getTime() > Date.now()) {
      return { retryAfterSeconds: Math.max(1, Math.ceil((st.lockedUntil.getTime() - Date.now()) / 1000)) };
    }
    return null;
  }

  return async function verify(input: { password: string; ip: string; userId: string }): Promise<VerifyOutcome> {
    const started = Date.now();
    const ipBucket = bucketKey(deps.hmacKey, "ip", input.ip);
    const userBucket = bucketKey(deps.hmacKey, "user", input.userId);

    for (const bucket of [ipBucket, userBucket]) {
      const lock = await limited(bucket);
      if (lock) return { status: 429, ok: false, code: "rate_limited", retryAfterSeconds: lock.retryAfterSeconds };
    }

    // Ambang global: penundaan tambahan + batas konkurensi scrypt (tidak mengunci total).
    let globalDelay = 0;
    try {
      const failures = await deps.store.globalFailureCount(new Date(now().getTime() - LICENSE_WINDOW_MS));
      if (failures > LICENSE_GLOBAL_FAIL_THRESHOLD) globalDelay = 3000;
    } catch {
      /* count gagal bukan alasan membuka gerbang; lanjut dengan penundaan 0 */
    }
    if (activeScrypt >= LICENSE_MAX_CONCURRENT_SCRYPT) {
      return { status: 429, ok: false, code: "rate_limited", retryAfterSeconds: 5 };
    }

    activeScrypt += 1;
    let ok = false;
    try {
      ok = await verifyCandidate(input.password, deps.cfg);
    } finally {
      activeScrypt -= 1;
    }

    if (ok) {
      await deps.store.clear(ipBucket);
      await deps.store.clear(userBucket);
      await deps.store.activate(input.userId, "password");
      return { status: 200, ok: true };
    }

    // Gagal: catat pada kedua bucket (IP dan user), lalu tegakkan waktu respons minimum.
    const stamps: LicenseAttempt[] = [];
    stamps.push(await deps.store.recordFailure(ipBucket, now()));
    stamps.push(await deps.store.recordFailure(userBucket, now()));
    const elapsed = Date.now() - started;
    const wait = Math.max(minFailMs, globalDelay) - elapsed;
    if (wait > 0) await sleep(wait);
    return { status: 401, ok: false, code: "invalid" };
  };
}
