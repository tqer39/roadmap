import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DEFAULT_ZOOM, ZOOMS } from "../lib/zoom";
import { ZoomControls } from "./zoom-controls";

describe("文字サイズの操作", () => {
  it("中間の段階でも現在の倍率をボタンの説明と変更通知に公開する", () => {
    for (const [index, percent] of [
      [3, 115],
      [4, 130],
      [5, 150],
    ] as const) {
      const html = renderToStaticMarkup(createElement(ZoomControls, { index, onStep: () => {} }));
      const descriptionId = html.match(/<span id="([^"]+)"/)?.[1];
      expect(descriptionId).toBeTruthy();
      expect(html).toContain(
        `<span id="${descriptionId}" class="sr-only" role="status" aria-live="polite" aria-atomic="true">現在の文字サイズ: ${percent}%</span>`,
      );
      const buttons = html.match(/<button\b[^>]*>/g) ?? [];
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button).toContain(`aria-describedby="${descriptionId}"`);
        expect(button).not.toMatch(/\sdisabled=/);
      }
    }
  });

  it("操作は名前付きのネイティブボタン 2 個で、端だけを無効にする", () => {
    for (const index of [0, DEFAULT_ZOOM, ZOOMS.length - 1]) {
      const html = renderToStaticMarkup(createElement(ZoomControls, { index, onStep: () => {} }));
      const buttons = html.match(/<button\b[^>]*>/g) ?? [];
      expect(buttons).toHaveLength(2);
      expect(buttons[0]).toContain('aria-label="文字を小さく"');
      expect(buttons[1]).toContain('aria-label="文字を大きく"');
      expect(/\sdisabled=/.test(buttons[0] ?? "")).toBe(index === 0);
      expect(/\sdisabled=/.test(buttons[1] ?? "")).toBe(index === ZOOMS.length - 1);
      expect(html).not.toMatch(/<input|<select/);
    }
  });
});
