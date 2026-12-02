/**
 * IP tepercaya untuk pembatas laju lisensi (C.4/C.00 §verify-password).
 *
 * Aturan: JANGAN memakai `x-forwarded-for` paling kiri (dapat dipalsukan klien).
 * Di Vercel, header platform (`x-vercel-forwarded-for` / `x-real-ip`) diisi tepi
 * platform sehingga nilainya tidak berasal dari badan permintaan klien. Di luar
 * Vercel (uji lokal), pakai alamat soket bila tersedia; jika tidak, konstanta `local`.
 */
import type { NextRequest } from "next/server";

const VERCEL = Boolean(process.env.VERCEL);

export function trustedClientIp(req: NextRequest): string {
  if (VERCEL) {
    const edge = req.headers.get("x-vercel-forwarded-for") ?? req.headers.get("x-real-ip");
    if (edge) return edge.split(",")[0]!.trim().slice(0, 64);
  }
  // Alamat soket tidak tersedia di Route Handler Next; konstanta tunggal mencegah
  // penyerang "memutar" IP lewat header untuk mereset limiter.
  return "local";
}
