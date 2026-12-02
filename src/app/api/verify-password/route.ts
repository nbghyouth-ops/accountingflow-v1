import { NextRequest, NextResponse } from "next/server";
import { getUserSession } from "@/server/auth/session";
import { resolveAuthConfig } from "@/server/fallback/config";
import { PRODUCTION_CREDENTIAL } from "@/server/license/credential";
import { createVerifyHandler } from "@/server/license/core";
import { forgetLicensedUser, licenseHmacKey } from "@/server/license/guard";
import { trustedClientIp } from "@/server/license/ip";
import {
  SITE_ACCESS_COOKIE,
  signSiteAccess,
  siteAccessCookieOptions,
} from "@/server/license/site-access";
import { dbLicenseStore, licenseEpoch, touchLicenseState } from "@/server/license/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY = 1024;
/** Bucket limiter untuk mode tanpa Google (tidak ada `user.id`). */
const DEVICE_BUCKET_ID = "device-mode";

const out = (body: Record<string, unknown>, status: number, extra: Record<string, string> = {}) =>
  NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra },
  });

/**
 * V3 · `POST /api/verify-password`.
 *
 * Mode Google: wajib sesi Google sah → aktivasi per `user.id` (D-R24-7).
 * Mode tanpa Google (D-R25-1): TANPA sesi, tetapi sukses menerbitkan kuki
 * `site_access` bertanda-tangan (httpOnly, SameSite=Lax, Secure bila https, 1 tahun).
 * Kedua mode: POST + JSON ≤1 KiB, Origin sama-origin, limiter DB per IP & per user/device,
 * scrypt SELALU dijalankan, waktu gagal minimum 800 ms, fail-closed 503.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  let sameOrigin = false;
  try {
    sameOrigin = Boolean(origin) && new URL(origin!).host === host;
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin) return out({ error: "forbidden" }, 403);

  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return out({ error: "unsupported_media_type" }, 415);
  }

  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY) return out({ error: "payload_too_large" }, 413);

  const raw = await req.text();
  if (raw.length > MAX_BODY) return out({ error: "payload_too_large" }, 413);

  let password = "";
  try {
    const body = JSON.parse(raw || "{}") as { password?: unknown };
    password = typeof body.password === "string" ? body.password : "";
  } catch {
    password = "";
  }

  let cfg;
  try {
    cfg = await resolveAuthConfig();
  } catch {
    return out({ error: "license_unavailable" }, 503);
  }

  // Mode tanpa Google: tidak ada sesi. Dengan Google: sesi wajib (aktivasi per akun).
  let user = null;
  if (cfg.googleConfigured) {
    try {
      user = await getUserSession(req.headers);
    } catch {
      return out({ error: "license_unavailable" }, 503);
    }
    if (!user) return out({ error: "auth_required" }, 401);
  }

  const hmacKey = licenseHmacKey(cfg.secret ?? process.env.BETTER_AUTH_SECRET);
  if (!hmacKey) return out({ error: "license_unavailable" }, 503);

  const subject = user?.userId ?? DEVICE_BUCKET_ID;

  try {
    const verify = createVerifyHandler({
      cfg: PRODUCTION_CREDENTIAL,
      store: dbLicenseStore,
      hmacKey,
    });
    const result = await verify({ password, ip: trustedClientIp(req), userId: subject });

    if (result.status === 200) {
      await touchLicenseState().catch(() => undefined);
      let cookieEpoch: number | null = null;
      try {
        cookieEpoch = await licenseEpoch();
      } catch {
        cookieEpoch = null;
      }
      if (!cookieEpoch) return out({ error: "license_unavailable" }, 503);
      const signed = signSiteAccess(cookieEpoch, { secret: cfg.secret ?? process.env.BETTER_AUTH_SECRET ?? null });
      if (!signed) return out({ error: "license_unavailable" }, 503);
      if (user) forgetLicensedUser(user.userId);
      const res = out({ ok: true }, 200);
      res.cookies.set(SITE_ACCESS_COOKIE, signed.token, siteAccessCookieOptions(req.nextUrl.protocol === "https:"));
      return res;
    }
    if (result.status === 429) {
      return out({ error: "rate_limited" }, 429, { "Retry-After": String(result.retryAfterSeconds) });
    }
    return out({ error: "invalid" }, 401);
  } catch {
    // Fail-closed: galat server tidak pernah membuka gerbang.
    return out({ error: "license_unavailable" }, 503);
  }
}

export function GET() {
  return out({ error: "method_not_allowed" }, 405, { Allow: "POST" });
}
