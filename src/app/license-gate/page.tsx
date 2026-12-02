import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { LicenseGate } from "@/components/license-gate";
import type { Lang } from "@/lib/i18n";
import { getUserSession } from "@/server/auth/session";
import { resolveAuthConfig } from "@/server/fallback/config";
import { deviceModeGate, isLicensedCached } from "@/server/license/guard";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Lisensi — Accounting Flow",
  description: "Verifikasi Password Kunci Lisensi Accounting Flow.",
  robots: { index: false, follow: false },
};

/**
 * BF-171: bahasa gerbang lisensi ditentukan di server.
 *
 * Dulu tombol ID/EN hanya mengubah state React. Pada perangkat lambat, klik dapat
 * mendarat SEBELUM hidrasi (React belum memasang `onClick`), sehingga pilihan bahasa
 * hilang tanpa jejak — terukur pada putaran E2E 1 Desember 2026 (kombinasi ke-129,
 * `html lang` tetap `en` selama 5 dtk). Sekarang tombol adalah tautan GET biasa: tanpa
 * JavaScript pun bahasa berganti karena peramban memuat `?lang=` dan server merender
 * ulang. `initialLang` juga dipakai untuk menulis `document.documentElement.lang` pada
 * saat parse, jadi dokumen tidak pernah menyatakan bahasa yang berbeda dari teksnya.
 */
function pickLang(value: string | string[] | undefined, acceptLanguage: string): Lang {
  const q = Array.isArray(value) ? value[0] : value;
  if (q === "id" || q === "en") return q;
  return /(^|,)\s*en\b/i.test(acceptLanguage) ? "en" : "id";
}

export default async function LicenseGatePage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const cfg = await resolveAuthConfig();
  const h = await headers();
  const sp = await searchParams;
  const initialLang = pickLang(sp.lang, h.get("accept-language") ?? "");
  // Skrip sebaris (bukan hidrasi): menjalankan tepat saat dokumen di-parse.
  const langScript = { __html: `document.documentElement.lang=${JSON.stringify(initialLang)}` };

  if (!cfg.googleConfigured) {
    const gate = await deviceModeGate(h);
    if (gate.state === "licensed") redirect("/");
    return (
      <main className="grid min-h-dvh place-items-center bg-[var(--color-surface)] px-4 py-6 safe-pt safe-pb">
        <script dangerouslySetInnerHTML={langScript} />
        <LicenseGate initialLang={initialLang} />
      </main>
    );
  }

  const us = await getUserSession(h);
  if (!us) redirect("/sign-in?reason=session");
  if (await isLicensedCached(us.userId)) redirect("/");

  return (
    <main className="grid min-h-dvh place-items-center bg-[var(--color-surface)] px-4 py-6 safe-pt safe-pb">
      <script dangerouslySetInnerHTML={langScript} />
      <LicenseGate email={us.email} initialLang={initialLang} />
    </main>
  );
}
