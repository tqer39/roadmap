import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START_VIEW_KEY } from "../lib/start-view";
import { StartViewToggle } from "./start-view-toggle";

let root: Root;
let host: HTMLDivElement;

async function mount() {
  await act(async () => root.render(<StartViewToggle />));
  return host.querySelector<HTMLInputElement>('input[type="checkbox"]');
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("開いたときの表示の設定", () => {
  it("未設定ではオフで、切り替えると保存する", async () => {
    const box = await mount();
    expect(box?.checked).toBe(false);
    await act(async () => box?.click());
    expect(box?.checked).toBe(true);
    expect(localStorage.getItem(START_VIEW_KEY)).toBe("gantt");
    await act(async () => box?.click());
    expect(localStorage.getItem(START_VIEW_KEY)).toBe("cards");
  });

  it("保存した設定をチェックの状態に反映する", async () => {
    localStorage.setItem(START_VIEW_KEY, "gantt");
    expect((await mount())?.checked).toBe(true);
  });
});
