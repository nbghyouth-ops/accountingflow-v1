import { headers } from "next/headers";
import { redirect } from "next/navigation";
import OnboardingFlow from "@/components/onboarding-flow";
import { getUserSession, listMemberships } from "@/server/auth/session";
import { resolveAuthConfig } from "@/server/fallback/config";
import { isLicensedCached } from "@/server/license/guard";

export const dynamic = "force-dynamic";
export const metadata = { title: "Penyiapan bisnis — Accounting Flow" };

/**
 * Onboarding hanya untuk pengguna baru TANPA keanggotaan aktif.
 *
 * Akun yang sudah punya workspace dan membuka `/onboarding` (perangkat baru, kuki
 * peramban hilang) diarahkan ke `/link-device` — bukan membuat workspace kosong
 * kedua. Jalur "Buat bisnis baru" tetap tersedia lewat `/onboarding?new=1` setelah
 * konfirmasi eksplisit di layar penautan perangkat (C.000).
 */
export default async function OnboardingPage({ searchParams }: { searchParams: Promise<{ new?: string }> }) {
  const sp = await searchParams;
  if ((await resolveAuthConfig()).googleConfigured) {
    const us = await getUserSession(await headers());
    if (!us) redirect("/sign-in?reason=session");
    if (!(await isLicensedCached(us.userId))) redirect("/license-gate");
    if (sp.new !== "1" && (await listMemberships(us.userId)).length > 0) redirect("/link-device");
  }
  return <OnboardingFlow />;
}
