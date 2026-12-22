import { describe, expect, it } from "vitest";
import { readStartView, START_VIEW_KEY, saveStartView } from "./start-view";

function storage(value: string | null = null) {
  const values = new Map<string, string>(value === null ? [] : [[START_VIEW_KEY, value]]);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, next: string) => values.set(key, next),
  };
}

describe("開いたときの表示の保存", () => {
  it("保存した表示を次回読み出せる", () => {
    const local = storage();
    for (const view of ["gantt", "cards"] as const) {
      saveStartView(view, () => local);
      expect(local.getItem(START_VIEW_KEY)).toBe(view);
      expect(readStartView(() => local)).toBe(view);
    }
  });

  it("未保存・不正値は今までどおりカードにする", () => {
    for (const value of [null, "", "Gantt", "gantt ", "list"]) {
      expect(readStartView(() => storage(value))).toBe("cards");
    }
  });

  it("保存先の取得・読み取り・書き込みを拒否されても例外を出さない", () => {
    const denied = () => {
      throw new Error("保存が拒否されました");
    };
    expect(readStartView(denied)).toBe("cards");
    expect(readStartView(() => ({ getItem: denied, setItem: denied }))).toBe("cards");
    expect(() => saveStartView("gantt", denied)).not.toThrow();
    expect(() => saveStartView("gantt", () => ({ getItem: denied, setItem: denied }))).not.toThrow();
  });
});
