import type { ReactNode } from "react";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { DbStatusScreen } from "@/components/db-status-screen";
import { LockProvider } from "@/components/lock-provider";
import { Shell } from "@/components/shell";
import { isHiddenRequest } from "@/lib/route-visibility";
import { getSessionState } from "@/server/session";
import { licenseGateForRequest } from "@/server/license/guard";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: ReactNode }) {
  // Lapis 3 gerbang lisensi: layout server tidak pernah merender anak tanpa aktivasi sah.
  // D-R27-1: satu sumber kebenaran `licenseGateForRequest` — ia menerima verdict AKUN
  // (sesi Google berlisensi), verdict MODE PERANGKAT (`site_access`), dan verdict PERANGKAT
  // hasil pairing (grant aktif di workspace ber-owner berlisensi). Semua jalur gagal-tertutup.
  const hdrs = await headers();
  const gate = await licenseGateForRequest(hdrs);
  // U-32: DB gagal sesaat → layar coba-lagi netral, BUKAN gerbang lisensi.
  if (gate.state === "unavailable") {
    return <DbStatusScreen reason="CONNECTION_ERROR" />;
  }
  if (gate.state !== "licensed") {
    redirect(gate.state === "unauthenticated" ? "/sign-in?reason=session" : "/license-gate");
  }
  // BF-068: rute berstatus HIDDEN dijawab 404 oleh server (bukan hanya "tidak tertaut").
  if (isHiddenRequest(hdrs)) notFound();
  const session = await getSessionState();
  if (session.status === "db_error") {
    return <DbStatusScreen reason={session.reason} />;
  }
  if (!session.grant) redirect("/");
  if (session.accountRequired) redirect("/sign-in?reason=session");
  return (
    <LockProvider init={session.grant}>
      <Shell authMode={session.authMode} emergencyExpiresAt={session.emergency?.expiresAt ?? null}>{children}</Shell>
    </LockProvider>
  );
}
