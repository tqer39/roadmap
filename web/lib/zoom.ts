// 既存の倍率と保存キーを保ち、以前に選んだ大きさも引き継ぐ。
export const ZOOMS = [0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75] as const;
export const ZOOM_KEY = "roadmap-zoom";
export const DEFAULT_ZOOM = ZOOMS.indexOf(1);

type ZoomStorage = Pick<Storage, "getItem" | "setItem">;

export function stepZoom(index: number, delta: -1 | 1): number {
  return Math.min(ZOOMS.length - 1, Math.max(0, index + delta));
}

export function readZoom(storage: () => ZoomStorage = () => localStorage): number {
  try {
    const value = storage().getItem(ZOOM_KEY);
    const index = ZOOMS.findIndex((zoom) => String(zoom) === value);
    if (index !== -1) return index;
  } catch {
    // 保存先の取得自体が拒否される環境でも、既定の大きさで表示する。
  }
  return DEFAULT_ZOOM;
}

export function saveZoom(index: number, storage: () => ZoomStorage = () => localStorage): void {
  try {
    storage().setItem(ZOOM_KEY, String(ZOOMS[index]));
  } catch {
    // 保存できなくても、この画面での調整は続けられる。
  }
}
