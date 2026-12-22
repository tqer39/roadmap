// 開いたときの表示は端末ごとの好みなので、文字サイズと同じくブラウザに保存する。
export const START_VIEW_KEY = "roadmap-start-view";
export type View = "cards" | "gantt";

type StartViewStorage = Pick<Storage, "getItem" | "setItem">;

// 未保存や不正値は、設定を足す前と同じカードにする。
export function readStartView(storage: () => StartViewStorage = () => localStorage): View {
  try {
    return storage().getItem(START_VIEW_KEY) === "gantt" ? "gantt" : "cards";
  } catch {
    // 保存先の取得自体が拒否される環境でも、既定の表示で開く。
    return "cards";
  }
}

export function saveStartView(view: View, storage: () => StartViewStorage = () => localStorage): void {
  try {
    storage().setItem(START_VIEW_KEY, view);
  } catch {
    // 保存できなくても、この画面での表示切り替えは続けられる。
  }
}
