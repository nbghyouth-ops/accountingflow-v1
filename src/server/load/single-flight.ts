/**
 * U-44 (R29) — single-flight untuk permintaan yang PERSIS sama dan berjalan bersamaan.
 *
 * Bukan cache: entri dihapus segera setelah eksekusi selesai (berhasil maupun gagal), jadi
 * permintaan berikutnya selalu menghitung ulang dari database. Yang dibagi hanyalah SATU
 * eksekusi yang memang sedang berjalan, sehingga 10 tab Beranda identik tidak menjalankan
 * 10 kueri berat.
 */
const inflight = new Map<string, Promise<unknown>>();

export function singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  let p: Promise<T>;
  p = fn().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/** Diagnostik: jumlah eksekusi yang sedang berbagi. */
export function singleFlightSize(): number {
  return inflight.size;
}
