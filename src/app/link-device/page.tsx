import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { DeviceLink } from "@/components/device-link";
import { getUserSession, listMemberships, withAuthContext } from "@/server/auth/session";
import { resolveAuthConfig } from "@/server/fallback/config";
import { isLicensedCached } from "@/server/license/guard";
import { businesses } from "@/db/schema";
import { eq } from "drizzle-orm";

export const dynamic = "force-dynamic";
export const metadata = { title: "Hubungkan perangkat — Accounting Flow", robots: { index: false, follow: false } };

function deviceHint(ua: string): string {
  const t = ua.toLowerCase();
  if (t.includes("android")) return "Ponsel Android";
  if (t.includes("iphone")) return "iPhone";
  if (t.includes("ipad")) return "iPad";
  if (t.includes("windows")) return "Laptop Windows";
  if (t.includes("mac os")) return "Mac";
  if (t.includes("linux")) return "Komputer Linux";
  return "Perangkat baru";
}

/** C.000: layar "Hubungkan perangkat ini ke workspace Anda". */
export default async function LinkDevicePage() {
  if (!(await resolveAuthConfig()).googleConfigured) redirect("/");

  const h = await headers();
  const us = await getUserSession(h);
  if (!us) redirect("/sign-in?reason=session");
  if (!(await isLicensedCached(us.userId))) redirect("/license-gate");

  const memberships = await listMemberships(us.userId);
  if (memberships.length === 0) redirect("/onboarding");

  const workspaces: { id: string; name: string; role: string }[] = [];
  for (const m of memberships) {
    // Nama bisnis dibaca di dalam konteks tenant (RLS) — bukan data tenant lain.
    const [b] = await withAuthContext({ workspaceId: m.workspaceId }, (tx) =>
      tx.select({ name: businesses.name }).from(businesses).where(eq(businesses.workspaceId, m.workspaceId)).limit(1),
    );
    workspaces.push({ id: m.workspaceId, name: b?.name ?? "Workspace", role: m.role });
  }

  const initialLang = /(^|,)\s*en\b/i.test(h.get("accept-language") ?? "") ? "en" : "id";

  return (
    <main className="grid min-h-dvh place-items-center bg-[var(--color-surface)] px-4 py-6 safe-pt safe-pb">
      <DeviceLink workspaces={workspaces} defaultName={deviceHint(h.get("user-agent") ?? "")} initialLang={initialLang} />
    </main>
  );
}
