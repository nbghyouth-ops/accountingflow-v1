import { DatabaseConfigError, isTransientDbError, isUndefinedTableError } from "@/db";

/**
 * F-03 · Pemetaan kegagalan database TERPUSAT.
 * Satu tempat menentukan status HTTP, kode problem+json, pesan Indonesia, dan Retry-After.
 */
export type DbFailureKind = "config_missing" | "schema_not_ready" | "connection" | "busy" | "permission" | "unknown";

export type DbFailure = {
  kind: DbFailureKind;
  status: 403 | 500 | 503;
  code: string;
  title: string;
  retryAfterSeconds: number | null;
};

const RETRY_AFTER_SECONDS = 5;

export function classifyDbFailure(err: unknown): DbFailure | null {
  if (err instanceof DatabaseConfigError) {
    return {
      kind: "config_missing",
      status: 503,
      code: "config_missing",
      title: "Database belum dikonfigurasi. Atur DATABASE_URL terlebih dahulu.",
      retryAfterSeconds: null,
    };
  }
  if (isUndefinedTableError(err)) {
    return {
      kind: "schema_not_ready",
      status: 503,
      code: "schema_not_ready",
      title: "Skema database belum siap. Jalankan migrasi lalu coba lagi.",
      retryAfterSeconds: RETRY_AFTER_SECONDS,
    };
  }
  const e = ((err as { cause?: unknown })?.cause ?? err) as { code?: string; message?: string; table?: string; constraint?: string };
  // U-42/U-44: batas waktu kueri terkendali (`statement_timeout`, 57014) dan antrean
  // pool bukan kerusakan server. Balas 503 `busy` + Retry-After agar klien mencoba lagi,
  // bukan 500 dan bukan menunggu puluhan detik. Dihitung terpisah dari 5xx tak terkendali.
  if (e?.code === "57014" || /timeout exceeded when trying to connect|timeout expired|pool is closed/i.test(String(e?.message ?? ""))) {
    return {
      kind: "busy",
      status: 503,
      code: "busy",
      title: "Server sedang sibuk. Permintaan Anda akan berhasil bila dicoba lagi sebentar.",
      retryAfterSeconds: 2,
    };
  }
  if (isTransientDbError(err)) {
    return {
      kind: "connection",
      status: 503,
      code: "service_unavailable",
      title: "Koneksi database sedang terganggu. Kami mencoba menyambung ulang; silakan coba lagi.",
      retryAfterSeconds: RETRY_AFTER_SECONDS,
    };
  }
  if (e?.code === "42501") {
    // R20-P2/BF-107: 42501 = hak akses ATAU pelanggaran kebijakan RLS ("new row violates row-level
    // security policy"). Dulu dipetakan ke 500 "internal" sehingga penolakan kebijakan tampak seperti
    // kerusakan server. Kini 403 dengan kode yang dapat diaudit.
    if (process.env.BF_DEBUG_DB === "1") {
      console.error(JSON.stringify({ level: "error", label: "rls_denied", message: e.message, table: e.table, constraint: e.constraint }));
    }
    return {
      kind: "permission",
      status: 403,
      code: "rls_denied",
      title: "Akses ditolak oleh kebijakan keamanan data.",
      retryAfterSeconds: null,
    };
  }
  return null;
}

/** Apakah galat ini berasal dari `statement_timeout` (kueri dibatalkan PostgreSQL). */
export function isStatementTimeout(err: unknown): boolean {
  const e = ((err as { cause?: unknown })?.cause ?? err) as { code?: string };
  return e?.code === "57014";
}

/**
 * Retry hanya untuk operasi BACA/IDEMPOTEN (kontrak 4.1 butir 3 & F-03).
 * Penulisan non-idempoten tidak pernah diulang tanpa idempotency key.
 */
export function canRetryRead(method: string, hasIdempotencyKey: boolean): boolean {
  return method === "GET" || method === "HEAD" || hasIdempotencyKey;
}

export function retryDelayMs(attempt: number, base = 150, jitter = 75): number {
  return base * (attempt + 1) + Math.floor(Math.random() * jitter);
}

export function withRetryAfterHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "Retry-After": String(RETRY_AFTER_SECONDS), "Cache-Control": "no-store", ...extra };
}
