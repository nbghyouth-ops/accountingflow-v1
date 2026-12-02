/**
 * U-44 (R29) — batas konkurensi kueri BERAT.
 *
 * Tujuan: pada beban puncak, permintaan Beranda/analitik yang mahal tidak pernah menumpuk
 * sampai menunggu puluhan detik atau menghabiskan pool. Yang berlebih ditolak TERKENDALI
 * (503 `busy` + `Retry-After`), dihitung terpisah dari 5xx tak terkendali.
 *
 * Batas per-workspace mencegah satu tenant besar memonopoli seluruh kapasitas; batas global
 * menjaga mesin 4 inti tetap di bawah titik jenuh. Angka ini konstanta kode (bukan ENV baru).
 */
const GLOBAL_MAX = 8;
/*
 * D-R29-12: 4 -> 6. Diukur 2026-12-01: satu halaman modul mengirim 3 permintaan berat
 * sekaligus (analitik cakupan + 2 tabel), jadi DUA pengguna/tab bersamaan = 6 permintaan.
 * Dengan batas 4, tab kedua SELALU menerima 503 `busy` (terukur: 6 bersamaan -> 2 x 503),
 * padahal itu pemakaian normal, bukan penyalahgunaan. 6 = puncak burst normal dua tab,
 * sementara GLOBAL_MAX 8 tetap mengikat pada beban puncak (banyak tenant) dan masih
 * menyisakan 2 slot untuk tenant lain - isolasi per-workspace tidak hilang.
 */
const WORKSPACE_MAX = 6;
export const HEAVY_RETRY_AFTER_SECONDS = 2;

type State = { total: number; perWorkspace: Map<string, number> };

const state: State = { total: 0, perWorkspace: new Map() };

/**
 * Ambil satu slot kueri berat. Kembalian `null` = tolak terkendali (pemanggil membalas
 * 503 `busy`). Kembalian fungsi = lepaskan slot; aman dipanggil lebih dari sekali.
 */
export function acquireHeavySlot(workspaceId: string): (() => void) | null {
  const key = workspaceId || "anon";
  const used = state.perWorkspace.get(key) ?? 0;
  if (state.total >= GLOBAL_MAX || used >= WORKSPACE_MAX) return null;
  state.total++;
  state.perWorkspace.set(key, used + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.total = Math.max(0, state.total - 1);
    const now = (state.perWorkspace.get(key) ?? 1) - 1;
    if (now <= 0) state.perWorkspace.delete(key);
    else state.perWorkspace.set(key, now);
  };
}

/** Hanya untuk diagnostik/berkas bukti; tidak dipakai jalur permintaan. */
export function heavySlotStats(): { total: number; workspaces: number; globalMax: number; workspaceMax: number } {
  return { total: state.total, workspaces: state.perWorkspace.size, globalMax: GLOBAL_MAX, workspaceMax: WORKSPACE_MAX };
}
