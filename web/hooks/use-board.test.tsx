import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "../App";

it.each([
  [503, "configuration_error", "COOKIE_SECRET の設定を確認してください", "COOKIE_SECRET の設定を確認してください"],
  [503, "unknown", "表示しない本文", "HTTP 503"],
  [500, "internal", "表示しない本文", "HTTP 500"],
])("ボードの読み込み失敗を画面に表示する（%#）", async (status, error, message, expected) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error, message }, { status })),
  );
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    expect(host.textContent).toContain(expected);
    expect(host.textContent).not.toContain("表示しない本文");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
