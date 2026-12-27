import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Initiative } from "../../shared/types";
import { trackFiltersHeight } from "../App";
import { isoToDay } from "../lib/dates";
import { idxOf, task } from "../lib/fixtures";
import { HEAD_H } from "../lib/gantt";
import { schedule } from "../lib/schedule";
import { GanttSection } from "./gantt";

const BASE = isoToDay("2026-12-14");
const initiative: Initiative = {
  id: "demo",
  title: "架空の取り組み",
  summary: null,
  status: "active",
  environment: null,
  target: null,
  links: [],
  version: 1,
};
let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const idx = idxOf([task(1, "in_progress"), task(2, "todo", { depends_on: ["T-1"] })]);
  await act(async () =>
    root.render(
      <GanttSection
        active={[initiative]}
        idx={idx}
        slots={schedule(idx, BASE)}
        base={BASE}
        order={[]}
        milestones={[]}
        actor="me"
        onSaved={() => {}}
        titleOf={() => initiative.title}
      />,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

// DOM エミュレーターはレイアウトを計算しないため、貼り付きの見え方は実ブラウザで確認する。
describe("ガントの目盛り", () => {
  it("日付と今日の目盛りを本体の横スクロールの外に分け、本体は同じ座標で目盛りの下から描く", () => {
    const head = document.querySelector(".gview > .ghead-stick");
    const scroll = document.querySelector(".gview > .scroll");
    expect(head?.querySelector(".day")).toBeTruthy();
    expect(head?.querySelector(".mon")).toBeTruthy();
    expect(head?.textContent).toContain("今日");
    const body = scroll?.querySelector('svg[aria-label="ガントチャート"]');
    expect(body?.querySelector(".day, .mon, .today-l")).toBeNull();
    expect(body?.querySelector('[data-id="T-1"]')).toBeTruthy();
    const width = head?.querySelector("svg")?.getAttribute("width");
    expect(body?.getAttribute("width")).toBe(width);
    expect(body?.getAttribute("viewBox")).toMatch(new RegExp(`^0 ${HEAD_H} ${width} `));
  });

  it("本体を横にスクロールすると目盛りも同じ位置へ動く", async () => {
    const head = document.querySelector(".ghead-stick") as HTMLDivElement;
    const scroll = document.querySelector(".gview > .scroll") as HTMLDivElement;
    scroll.scrollLeft = 120;
    await act(async () => scroll.dispatchEvent(new Event("scroll")));
    expect(head.scrollLeft).toBe(120);
  });

  it("目盛りの貼り付く位置に、折り返しで変わる帯の実際の高さを小数のまま渡し、外すと戻す", () => {
    let notify: ResizeObserverCallback = () => {};
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          notify = cb;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    const nav = document.createElement("nav");
    const resize = (blockSize: number) =>
      notify([{ borderBoxSize: [{ blockSize, inlineSize: 300 }] } as unknown as ResizeObserverEntry], {} as never);
    const cleanup = trackFiltersHeight(nav);
    expect(observe).toHaveBeenCalledWith(nav);
    const value = () => document.documentElement.style.getPropertyValue("--filters-h");
    resize(54.33);
    expect(value()).toBe("54.33px");
    resize(199.34);
    expect(value()).toBe("199.34px");
    cleanup?.();
    expect(disconnect).toHaveBeenCalled();
    expect(value()).toBe("");
  });
});
