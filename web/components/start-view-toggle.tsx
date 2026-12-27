import { useState } from "react";
import { readStartView, saveStartView } from "../lib/start-view";

/** 次に開いたときの表示を選ぶ。いまの表示は切り替えない。 */
export function StartViewToggle() {
  const [gantt, setGantt] = useState(() => readStartView() === "gantt");
  return (
    <label className="start-view">
      <input
        type="checkbox"
        checked={gantt}
        onChange={(e) => {
          setGantt(e.target.checked);
          saveStartView(e.target.checked ? "gantt" : "cards");
        }}
      />
      開いたときガントを表示
    </label>
  );
}
