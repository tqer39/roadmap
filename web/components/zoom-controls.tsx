import { useId } from "react";
import { ZOOMS } from "../lib/zoom";
import { Button } from "./ui/button";

export function ZoomControls({ index, onStep }: { index: number; onStep: (delta: -1 | 1) => void }) {
  const descriptionId = useId();
  const percent = Math.round((ZOOMS[index] ?? 1) * 100);
  return (
    <fieldset className="zoom" aria-label="文字サイズ" aria-describedby={descriptionId}>
      <span id={descriptionId} className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        現在の文字サイズ: {percent}%
      </span>
      <Button
        title="文字を小さく"
        aria-label="文字を小さく"
        aria-describedby={descriptionId}
        disabled={index === 0}
        onClick={() => onStep(-1)}
      >
        −
      </Button>
      <Button
        title="文字を大きく"
        aria-label="文字を大きく"
        aria-describedby={descriptionId}
        disabled={index === ZOOMS.length - 1}
        onClick={() => onStep(1)}
      >
        +
      </Button>
    </fieldset>
  );
}
