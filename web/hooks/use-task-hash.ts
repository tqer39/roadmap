import { useCallback, useEffect, useState } from "react";
import { taskIdFromHash } from "../lib/detail";

/** #task=T-n で開くタスクの詳細。Escape と × で閉じる（履歴は増やさない）。 */
export function useTaskHash(): [string | null, () => void] {
  const [id, setId] = useState(() => taskIdFromHash(location.hash));
  useEffect(() => {
    const sync = () => setId(taskIdFromHash(location.hash));
    addEventListener("hashchange", sync);
    return () => removeEventListener("hashchange", sync);
  }, []);
  const close = useCallback(() => {
    history.replaceState(null, "", location.pathname + location.search);
    setId(null);
  }, []);
  useEffect(() => {
    if (!id) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [id, close]);
  return [id, close];
}
