import { cookies, headers } from "next/headers";
import { and, desc, eq, sql } from "drizzle-orm";
import { DatabaseConfigError, db, isDatabaseConfigured, isUndefinedTableError, withDbRetry } from "@/db";
import { assertSchemaMigrated, SchemaNotReadyError } from "@/db/auto-migrate";
import { businesses, deviceGrants, devices } from "@/db/schema";
import { sha256 } from "@/lib/crypto";
import { DEVICE_COOKIE, withTenant } from "./core";
import { devicePrincipalForToken } from "./license/device-principal";
import { getMembership, getUserSession, authConfigured, workspaceIsAccountManaged } from "./auth/session";
import { EMERGENCY_COOKIE, resolveEmergencySessionByToken } from "./fallback/emergency";

export type GrantSessionResult =
  | {
      status: "ok";
      grant: { businessName: string; deviceName: string; operatorName: string | null; pinLength: number } | null;
      /** true bila workspace dikelola akun dan sesi Google tidak valid / bukan anggota. */
      accountRequired?: boolean;
      /** true bila request memakai sesi darurat perangkat (4.5.2). */
      emergency?: { expiresAt: string } | null;
      /** D-R27-1: perangkat ini bekerja atas izin pemilik berlisensi (tanpa sesi Google). */
      delegated?: boolean;
      /** Mode auth workspace: google (default) atau device (Mode Perangkat Bootstrap). */
      authMode?: "google" | "device";
    }
  | {
      status: "db_error";
      reason: "DATABASE_URL_MISSING" | "DATABASE_URL_INVALID" | "SCHEMA_NOT_MIGRATED" | "SCHEMA_NOT_READY" | "CONNECTION_ERROR";
    };

/** Untuk Server Component: hanya info non-sensitif (nama bisnis/perangkat) agar layar PIN dapat ditampilkan. */
export async function getSessionState(): Promise<GrantSessionResult> {
  if (!isDatabaseConfigured()) {
    return { status: "db_error", reason: "DATABASE_URL_MISSING" };
  }
  try {
    await assertSchemaMigrated();
    const token = (await cookies()).get(DEVICE_COOKIE)?.value;
    if (!token || token.length > 200) {
      // Verify schema exists even if no cookie yet so first-time visitors see friendly migration screen
      await withDbRetry(() => db.select({ id: businesses.id }).from(businesses).limit(1), 1);
      return { status: "ok", grant: null };
    }
    const rows = await withDbRetry(
      () =>
        db
          .select({
            deviceName: devices.name,
            operatorName: devices.operatorName,
            pinLength: devices.pinLength,
            businessId: deviceGrants.businessId,
            workspaceId: deviceGrants.workspaceId,
            authMode: sql<"google" | "device">`coalesce((select auth_mode from workspaces w where w.id = ${deviceGrants.workspaceId}), 'google')`,
          })
          .from(devices)
          .innerJoin(deviceGrants, and(eq(deviceGrants.deviceId, devices.id), eq(deviceGrants.status, "active")))
          .where(and(eq(devices.tokenHash, sha256(token)), eq(devices.status, "active")))
          .orderBy(desc(deviceGrants.createdAt))
          .limit(1),
      1,
    );
    const row = rows[0];
    if (!row) return { status: "ok", grant: null };
    // `businesses` dilindungi RLS tenant (ENABLE+FORCE) dan tidak dapat dibaca sebelum
    // workspace diketahui — join langsung pada `businesses` membuat grant SELALU null pada
    // role runtime NOBYPASSRLS (bf_runtime), sehingga seluruh pengguna terlempar ke "/".
    // Karena itu nama bisnis dibaca di dalam konteks tenant. Gagal baca nama tidak boleh
    // menggagalkan sesi: nama jatuh ke fallback aman.
    let businessName = "Accounting Flow";
    try {
      const bz = await withTenant({ workspaceId: row.workspaceId }, (tx) =>
        tx.select({ name: businesses.name }).from(businesses).where(eq(businesses.id, row.businessId)).limit(1),
      );
      if (bz[0]?.name) businessName = bz[0].name;
    } catch {
      /* fallback nama aman */
    }
    let accountRequired = false;
    let emergency: { expiresAt: string } | null = null;
    // D-R27-1: perangkat hasil pairing memakai IZIN PEMILIK berlisensi, jadi ia TIDAK boleh
    // dilempar ke `/sign-in` hanya karena tidak punya sesi Google. Sama seperti lapis 2:
    // grant aktif + workspace punya ≥1 owner aktif berlisensi (cache ≤5 dtk, gagal-tertutup).
    const devicePrincipal = await devicePrincipalForToken(token);
    const delegated = Boolean(
      devicePrincipal?.licensed && devicePrincipal.workspaceId === row.workspaceId,
    );
    let delegatedOwner = false;
    if (await workspaceIsAccountManaged(row.workspaceId)) {
      const us = (await authConfigured()) ? await getUserSession(await headers()) : null;
      if (us && (await getMembership(us.userId, row.workspaceId))) {
        accountRequired = false;
      } else {
        const token = (await cookies()).get(EMERGENCY_COOKIE)?.value;
        const em = await resolveEmergencySessionByToken(token);
        if (em && em.workspaceId === row.workspaceId) {
          emergency = { expiresAt: em.expiresAt.toISOString() };
        } else if (delegated) {
          accountRequired = false;
          delegatedOwner = true;
        } else {
          accountRequired = true;
        }
      }
    }
    return {
      status: "ok",
      accountRequired,
      emergency,
      delegated: delegatedOwner,
      authMode: row.authMode ?? "google",
      grant: {
        businessName,
        deviceName: row.deviceName,
        operatorName: row.operatorName,
        pinLength: row.pinLength ?? 6,
      },
    };
  } catch (err) {
    if (err instanceof DatabaseConfigError) return { status: "db_error", reason: err.reason };
    if (err instanceof SchemaNotReadyError) return { status: "db_error", reason: "SCHEMA_NOT_READY" };
    if (isUndefinedTableError(err)) return { status: "db_error", reason: "SCHEMA_NOT_MIGRATED" };
    return { status: "db_error", reason: "CONNECTION_ERROR" };
  }
}

export async function currentGrant() {
  const res = await getSessionState();
  return res.status === "ok" ? res.grant : null;
}
