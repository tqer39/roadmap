import { describe, expect, it } from "vitest";
import { DEFAULT_ZOOM, readZoom, saveZoom, stepZoom, ZOOM_KEY, ZOOMS } from "./zoom";

function storage(value: string | null = null) {
  const values = new Map<string, string>(value === null ? [] : [[ZOOM_KEY, value]]);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, next: string) => values.set(key, next),
  };
}

describe("文字サイズの段階と保存", () => {
  it("どの段階からも隣へ進み、上下限を越えない", () => {
    for (let i = 0; i < ZOOMS.length; i++) {
      expect(stepZoom(i, -1)).toBe(Math.max(0, i - 1));
      expect(stepZoom(i, 1)).toBe(Math.min(ZOOMS.length - 1, i + 1));
    }
  });

  it("全段階を以前と同じキーに保存し、次回読み出せる", () => {
    const local = storage();
    for (let i = 0; i < ZOOMS.length; i++) {
      saveZoom(i, () => local);
      expect(local.getItem(ZOOM_KEY)).toBe(String(ZOOMS[i]));
      expect(readZoom(() => local)).toBe(i);
    }
  });

  it("未保存・不正値・未対応の倍率は既定に戻す", () => {
    for (const value of [null, "", "1.75garbage", "0.9px", "NaN", "Infinity", "0", "2", "-1"]) {
      expect(readZoom(() => storage(value))).toBe(DEFAULT_ZOOM);
    }
    expect(ZOOMS[DEFAULT_ZOOM]).toBe(1);
  });

  it("保存先の取得・読み取り・書き込みを拒否されても例外を出さない", () => {
    const denied = () => {
      throw new Error("保存が拒否されました");
    };
    expect(readZoom(denied)).toBe(DEFAULT_ZOOM);
    expect(readZoom(() => ({ getItem: denied, setItem: denied }))).toBe(DEFAULT_ZOOM);
    expect(() => saveZoom(DEFAULT_ZOOM, denied)).not.toThrow();
    expect(() => saveZoom(DEFAULT_ZOOM, () => ({ getItem: denied, setItem: denied }))).not.toThrow();
    expect(stepZoom(DEFAULT_ZOOM, 1)).toBe(DEFAULT_ZOOM + 1);
  });
});
