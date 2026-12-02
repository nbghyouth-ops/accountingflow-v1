/**
 * Penyimpanan lisensi di DB (non-tenant). Fail-closed: setiap galat DB dilempar ke
 * pemanggil, yang memperlakukannya sebagai TIDAK berlisensi.
 */
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { withAuthContext } from "../auth/session";
import { LICENSE_WINDOW_MS, lockFor, type AttemptStore, type LicenseAttempt } from "./core";

export type LicenseAttemptRow = LicenseAttempt;

export const dbLicenseStore: AttemptStore = {
  async lockStatus(bucket, now) {
    const res = await db.execute(
      sql`select fail_count, window_start, locked_until from license_attempts where bucket = ${bucket}`,
    );
    const row = res.rows[0] as
      | { fail_count: number; window_start: string | Date; locked_until: string | Date | null }
      | undefined;
    if (!row) return { failCount: 0, windowStart: now, lockedUntil: null };
    const windowStart = new Date(row.window_start);
    const windowExpired = now.getTime() - windowStart.getTime() > LICENSE_WINDOW_MS;
    return {
      failCount: windowExpired ? 0 : Number(row.fail_count),
      windowStart: windowExpired ? now : windowStart,
      lockedUntil: windowExpired ? null : row.locked_until ? new Date(row.locked_until) : null,
    };
  },

  async recordFailure(bucket, now) {
    const cutoff = new Date(now.getTime() - LICENSE_WINDOW_MS);
    const res = await db.execute(sql`
      insert into license_attempts (bucket, fail_count, window_start)
      values (${bucket}, 1, ${now})
      on conflict (bucket) do update set
        fail_count = case when license_attempts.window_start < ${cutoff} then 1 else license_attempts.fail_count + 1 end,
        window_start = case when license_attempts.window_start < ${cutoff} then ${now} else license_attempts.window_start end,
        locked_until = case when license_attempts.window_start < ${cutoff} then null else license_attempts.locked_until end
      returning fail_count, window_start, locked_until
    `);
    const row = res.rows[0] as { fail_count: number; window_start: string | Date; locked_until: string | Date | null };
    const windowStart = new Date(row.window_start);
    const failCount = Number(row.fail_count);
    const lock = lockFor(failCount, windowStart) ?? (row.locked_until ? new Date(row.locked_until) : null);
    if (lock && (!row.locked_until || new Date(row.locked_until).getTime() !== lock.getTime())) {
      await db.execute(sql`update license_attempts set locked_until = ${lock} where bucket = ${bucket}`);
    }
    // Pembersihan oportunistik baris kedaluwarsa.
    await db.execute(
      sql`delete from license_attempts where window_start < now() - interval '25 hours' and (locked_until is null or locked_until < now())`,
    ).catch(() => undefined);
    return { failCount, windowStart, lockedUntil: lock };
  },

  async clear(bucket) {
    await db.execute(sql`delete from license_attempts where bucket = ${bucket}`);
  },

  async globalFailureCount(since) {
    const res = await db.execute(
      sql`select coalesce(sum(fail_count), 0)::int as n from license_attempts where window_start >= ${since}`,
    );
    return Number((res.rows[0] as { n?: number } | undefined)?.n ?? 0);
  },

  async activate(userId, source) {
    // Idempoten: 100 verifikasi paralel untuk akun yang sama tetap menghasilkan SATU baris.
    await db.execute(sql`
      insert into license_activations (user_id, source, epoch)
      select ${userId}, ${source}, epoch from license_state where id = 1
      on conflict (user_id) do update set
        epoch = excluded.epoch,
        source = case when license_activations.source = 'invite' then 'invite' else excluded.source end
    `);
  },
};

export async function licenseEpoch(): Promise<number> {
  const res = await db.execute(sql`select epoch from license_state where id = 1`);
  return Number((res.rows[0] as { epoch?: number } | undefined)?.epoch ?? 1);
}

export async function isLicensed(userId: string): Promise<boolean> {
  const res = await db.execute(sql`
    select 1 as ok
    from license_activations a
    join license_state s on s.id = 1
    where a.user_id = ${userId} and a.epoch = s.epoch
    limit 1
  `);
  return res.rows.length > 0;
}

/** Dipakai jalur undangan (D-R24-8): anggota yang diundang memperoleh aktivasi `invite`. */
export async function activateInvitedUser(userId: string): Promise<void> {
  await dbLicenseStore.activate(userId, "invite");
}

export async function touchLicenseState(): Promise<void> {
  await db.execute(sql`update license_state set activated_at = coalesce(activated_at, now()), last_verified_at = now() where id = 1`);
}

/* ───────── perkakas pemilik (dipanggil scripts/license-*.mjs) ───────── */

export async function revokeUserLicenseByEmail(email: string): Promise<number> {
  // Role runtime tidak memegang DELETE pada tabel lisensi; pencabutan = epoch 0
  // (tidak pernah sama dengan `license_state.epoch` yang >= 1).
  const res = await db.execute(sql`
    update license_activations set epoch = 0
    where user_id in (select id from "user" where lower(email) = lower(${email}))
  `);
  return Number(res.rowCount ?? 0);
}

export async function grantUserLicenseByEmail(email: string): Promise<number> {
  const res = await db.execute(sql`
    insert into license_activations (user_id, source, epoch)
    select u.id, 'password', s.epoch from "user" u cross join license_state s
    where lower(u.email) = lower(${email}) and s.id = 1
    on conflict (user_id) do update set epoch = excluded.epoch
  `);
  return Number(res.rowCount ?? 0);
}

export async function rotateLicenseEpoch(): Promise<number> {
  const res = await db.execute(sql`update license_state set epoch = epoch + 1 where id = 1 returning epoch`);
  return Number((res.rows[0] as { epoch?: number } | undefined)?.epoch ?? 0);
}

/**
 * D-R27-1 · Apakah workspace punya ≥1 ANGGOTA OWNER AKTIF yang aktivasi lisensinya masih
 * berlaku (`license_activations.epoch = license_state.epoch`)?
 *
 * Dipakai gerbang perangkat hasil pairing: perangkat tidak punya `user.id` sendiri, jadi
 * izinnya didelegasikan dari pemilik berlisensi yang menerbitkan kode pairing.
 *
 * `workspace_members` memakai ENABLE + FORCE ROW LEVEL SECURITY dengan policy
 * `tenant_isolation`, sehingga pembacaan WAJIB di dalam konteks tenant (`withAuthContext`
 * menyetel `app.workspace_id`). Tanpa itu hasilnya selalu kosong dan perangkat selalu
 * tertolak (gagal-tertutup, tapi salah). Galat DB dilempar ke pemanggil → dianggap TIDAK
 * berlisensi oleh `device-principal.ts`.
 */
export async function workspaceHasLicensedOwner(workspaceId: string): Promise<boolean> {
  return withAuthContext({ workspaceId }, async (tx) => {
    const res = await tx.execute(sql`
      select 1 as ok
      from workspace_members m
      join license_activations a on a.user_id = m.user_id
      join license_state s on s.id = 1
      where m.workspace_id = ${workspaceId}
        and m.status = 'active'
        and m.role = 'owner'
        and a.epoch = s.epoch
      limit 1
    `);
    return res.rows.length > 0;
  });
}
