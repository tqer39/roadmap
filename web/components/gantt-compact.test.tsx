import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Initiative } from "../../shared/types";
import { isoToDay } from "../lib/dates";
import { idxOf, task } from "../lib/fixtures";
import { schedule } from "../lib/schedule";
import { GanttSection } from "./gantt";

const BASE = isoToDay("2026-12-14");
const VIEW_W = 400;
const ini = (id: string, title: string): Initiative => ({
  id,
  title,
  summary: null,
  status: "active",
  environment: null,
  target: null,
  links: [],
  version: 1,
});
const active = [ini("demo", "架空の取り組み"), ini("quiet", "休んでいる取り組み")];
const tasks = [
  task(1, "in_progress", { title: "動いている架空の長い題名" }),
  task(2, "todo", { depends_on: ["T-1"] }),
  task(3, "done", { completed: "2026-12-13" }),
  task(4, "todo", { initiative: "quiet" }),
];
let root: Root;
let host: HTMLDivElement;
let resize: () => void;
let clientWidth: number;

async function render(list = tasks) {
  const idx = idxOf(list);
  await act(async () =>
    root.render(
      <GanttSection
        active={active}
        idx={idx}
        slots={schedule(idx, BASE)}
        base={BASE}
        order={[]}
        milestones={[]}
        actor="me"
        onSaved={() => {}}
        titleOf={(id) => id}
      />,
    ),
  );
}
const ids = () => [...host.querySelectorAll<HTMLElement>(".gname")].map((e) => e.dataset.id);
const scroller = () => host.querySelector(".gcompact .scroll") as HTMLDivElement;
const todayX = () => Number(host.querySelector(".scroll line.today")?.getAttribute("x1"));
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        resize = cb;
      }
      observe() {}
      disconnect() {}
    },
  );
  clientWidth = VIEW_W;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => clientWidth);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// DOM エミュレーターはレイアウトを計算しないため、貼り付きの見え方は実ブラウザで確認する。
describe("スマホのガント", () => {
  it("動いているものだけから始まり、ない取り組みも見出しと件数は出す", async () => {
    await render();
    expect(ids()).toEqual(["T-1"]);
    const heads = [...host.querySelectorAll(".gname-group")].map((e) => e.textContent);
    expect(heads).toHaveLength(2);
    expect(heads[0]).toContain("動いている 1止まっている 1次 0閉じた 1");
    expect(heads[1]).toContain("休んでいる取り組み");
    expect(heads[1]).toContain("次 1");
  });

  it("題名は切り詰めずに詳細へのリンクとして出し、棒と同じ行に置く", async () => {
    await render();
    const name = host.querySelector<HTMLElement>('[data-id="T-1"]');
    expect(name?.getAttribute("href")).toBe("#task=T-1");
    expect(name?.textContent).toContain("動いている架空の長い題名");
    const top = Number.parseFloat(name?.style.top ?? "");
    const barY = Number(host.querySelector("rect.bar")?.getAttribute("y"));
    expect(barY).toBeGreaterThan(top + 24);
    expect(barY).toBeLessThan(top + 52);
  });

  it("表示の範囲を広げると、待ちと依存の線、完了も出る", async () => {
    await render();
    const select = host.querySelectorAll("select")[1];
    const choose = (value: string) =>
      act(async () => {
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    await choose("open");
    expect(ids().sort()).toEqual(["T-1", "T-2", "T-4"]);
    expect(host.querySelectorAll("path.dep.wait")).toHaveLength(1);
    await choose("all");
    expect(ids()).toContain("T-3");
  });

  it("取り組みを押すとたたみ、もう一度で開く", async () => {
    await render();
    const head = host.querySelector(".gname-group");
    await click(head);
    expect(ids()).toEqual([]);
    expect(head?.getAttribute("aria-expanded")).toBe("false");
    await click(head);
    expect(ids()).toEqual(["T-1"]);
  });

  it("非表示の間は動かさず、見えたときに今日を左から 2 割へ置く", async () => {
    clientWidth = 0;
    await render();
    expect(scroller().scrollLeft).toBe(0);
    clientWidth = VIEW_W;
    await act(async () => resize());
    expect(scroller().scrollLeft).toBeCloseTo(todayX() - VIEW_W * 0.2);
  });

  it("データの更新で軸の起点が変わっても見ている日を保ち、「今日へ」で戻る", async () => {
    const early = task(5, "in_progress", { start: "2026-11-25", due: "2026-12-20" });
    await render([...tasks, early]);
    const before = todayX();
    scroller().scrollLeft = before + 120;
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await render([...tasks, { ...early, start: "2026-12-04" }]);
    expect(todayX()).toBeLessThan(before);
    expect(scroller().scrollLeft).toBeCloseTo(todayX() + 120);
    expect(host.querySelector(".ghead-stick")?.scrollLeft).toBeCloseTo(todayX() + 120);
    await click(host.querySelector(".gtoday"));
    expect(scroller().scrollLeft).toBeCloseTo(todayX() - VIEW_W * 0.2);
  });

  it("幅を変えても見ている日を保つ", async () => {
    await render([...tasks, task(5, "in_progress", { start: "2026-11-25", due: "2026-12-20" })]);
    await click(host.querySelectorAll(".gscale button")[0]);
    expect(scroller().scrollLeft).toBeCloseTo(todayX() - VIEW_W * 0.2);
    expect(host.querySelectorAll(".gscale button")[0].getAttribute("aria-pressed")).toBe("true");
  });

  /** 実ブラウザと同じく、はみ出す位置を切り詰め、切り詰めたら scroll を知らせる（DOM エミュレーターは行わない）。 */
  function clampLikeBrowser() {
    const el = scroller();
    let value = el.scrollLeft;
    let notified = value;
    const max = () => Number.parseFloat((el.firstElementChild as HTMLElement).style.width) - clientWidth;
    const clamp = (v: number) => Math.min(Math.max(v, 0), max());
    Object.defineProperty(el, "scrollLeft", {
      configurable: true,
      get: () => {
        value = clamp(value);
        return value;
      },
      set: (v: number) => {
        value = clamp(v);
      },
    });
    return () =>
      act(async () => {
        if (el.scrollLeft === notified) return;
        notified = el.scrollLeft;
        el.dispatchEvent(new Event("scroll"));
      });
  }
  const early = task(5, "in_progress", { start: "2026-11-25", due: "2026-12-20" });
  const todayAt = () => todayX() - scroller().scrollLeft;

  it("取り組みを選び直しても、表示・幅・折りたたみとフォーカスを保つ", async () => {
    await render();
    const [picker, scope] = host.querySelectorAll("select");
    const choose = (el: HTMLSelectElement, value: string) =>
      act(async () => {
        el.value = value;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
    await choose(scope, "open");
    await click(host.querySelectorAll(".gscale button")[2]);
    await click(host.querySelectorAll(".gname-group")[1]);
    picker.focus();
    await choose(picker, "demo");
    expect(document.activeElement).toBe(picker);
    expect(host.querySelectorAll("select")[1].value).toBe("open");
    expect(host.querySelectorAll(".gscale button")[2].getAttribute("aria-pressed")).toBe("true");
    expect(ids().sort()).toEqual(["T-1", "T-2"]);
    await choose(picker, "all");
    expect([...host.querySelectorAll(".gname-group")].map((e) => e.getAttribute("aria-expanded"))).toEqual([
      "true",
      "false",
    ]);
  });

  it("過去の予定も行もない範囲でも、今日を左から 2 割に置ける", async () => {
    await render([task(4, "todo", { initiative: "quiet" })]);
    clampLikeBrowser();
    await click(host.querySelector(".gtoday"));
    expect(ids()).toEqual([]);
    expect(todayAt()).toBeCloseTo(VIEW_W * 0.2);
  });

  it("全部たたんで図が短くなっても、開き直すと見ていた日に戻る", async () => {
    await render([...tasks, early]);
    const flush = clampLikeBrowser();
    scroller().scrollLeft = 20; // 今日より前へ少し送る
    await flush();
    const seen = todayAt();
    for (const _ of ["たたむ", "ひらく"]) {
      for (const g of host.querySelectorAll(".gname-group")) await click(g);
      await flush();
    }
    expect(todayAt()).toBeCloseTo(seen);
  });

  it("右端で回転して位置が切り詰められても、戻すと見ていた日に戻る", async () => {
    await render([...tasks, early]);
    const flush = clampLikeBrowser();
    scroller().scrollLeft = 1e5;
    await flush();
    const seen = todayAt();
    for (const w of [VIEW_W * 2, VIEW_W]) {
      clientWidth = w;
      // ブラウザは切り詰めの scroll を、大きさの変化の通知より先に送ることがある
      await flush();
      await act(async () => resize());
      await flush();
    }
    expect(todayAt()).toBeCloseTo(seen);
  });

  it("見出しのすぐ後にその取り組みの行を続け、読み上げの順を画面と揃える", async () => {
    await render([...tasks, task(6, "in_progress", { initiative: "quiet" })]);
    const order = [...host.querySelectorAll<HTMLElement>(".gname-group, .gname")].map((e) => e.dataset.id ?? "見出し");
    expect(order).toEqual(["見出し", "T-1", "見出し", "T-6"]);
  });

  it("当てはまるタスクがないときは、その旨を出す", async () => {
    await render([task(4, "todo", { initiative: "quiet" })]);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("当てはまるタスクはありません");
    await render();
    expect(host.querySelector('[role="status"]')?.textContent).toBe("");
  });
});
