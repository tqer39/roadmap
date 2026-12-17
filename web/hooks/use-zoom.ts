import { useEffect, useState } from "react";
import { readZoom, saveZoom, stepZoom, ZOOMS } from "../lib/zoom";

export function useZoom(): [number, (delta: -1 | 1) => void] {
  const [zi, setZi] = useState(readZoom);
  useEffect(() => {
    document.documentElement.style.setProperty("--z", String(ZOOMS[zi]));
    saveZoom(zi);
  }, [zi]);
  return [zi, (delta) => setZi((i) => stepZoom(i, delta))];
}
