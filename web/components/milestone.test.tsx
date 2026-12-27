// マイルストーンの帯と、追加・変更・削除のダイアログ。貼り付きや幅の見え方は実ブラウザで確認する。
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Initiative, Milestone } from "../../shared/types";
import { isoToDay } from "../lib/dates";
import { idxOf, task } from "../lib/fixtures";
import { schedule } from "../lib/schedule";
import { GanttSection } from "./gantt";

const BASE = isoToDay("2026-12-14");
const active = ["demo", "other"].map((id) => ({ id, title: `架空の ${id}`, status: "active" }) as Initiative);
const milestone: Milestone = {
  id: "M-3",
  initiative: "other",
  name: "公開",
  date: "2026-12-20",
  version: 4,
  updated_by: null,
  updated_at: null,
};
let root: Root;
let host: HTMLDivElement;
let compact: boolean;
let response: () => Response;
const sent: { url: string; body: { op_id: string; args: Record<string, unknown> } }[] = [];
const onSaved = vi.fn();

async function render(milestones: Milestone[]) {
  const idx = idxOf([task(1, "in_progress")]);
  await act(async () =>
    root.render(
      <GanttSection
        active={active}
        idx={idx}
        slots={schedule(idx, BASE)}
        base={BASE}
        order={[]}
        titleOf={(id) => `架空の ${id}`}
        milestones={milestones}
        actor="owner"
        onSaved={onSaved}
      />,
    ),
  );
}
const click = (el: Element | null | undefined) =>
  act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const type = (selector: string, value: string) =>
  act(async () => {
    const el = document.querySelector(selector) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const submit = () =>
  act(async () => {
    document.querySelector("dialog form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

beforeEach(() => {
  compact = false;
  sent.length = 0;
  onSaved.mockClear();
  sessionStorage.clear();
  response = () => Response.json({});
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: compact, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/session") return Response.json({ csrf: "c", login: "owner" });
    sent.push({ url, body: JSON.parse(init.body as string) });
    return response();
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("マイルストーン", () => {
  it.each([false, true])("帯の行から開いて変更できる（スマホ: %s）", async (small) => {
    compact = small;
    await render([milestone]);
    const row = host.querySelector('[data-id="M-3"]');
    expect(row?.textContent).toContain("公開");
    expect(row?.textContent).toContain("架空の other");
    // スマホでは、印が画面の外にあっても行の先頭で日付が分かる
    if (small) expect(row?.querySelector("b")?.textContent).toBe("12/20");
    expect(host.querySelectorAll("path.ms")).toHaveLength(1);
    await click(row);
    await type("#milestone-date", "2026-12-25");
    await submit();
    expect(sent.map((s) => [s.url, s.body.args])).toEqual([
      ["/api/ops/edit_milestone", { id: "M-3", version: 4, initiative: "other", name: "公開", date: "2026-12-25" }],
    ]);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("印が無いときは帯を出さず、ボタンから追加できる", async () => {
    await render([]);
    expect(host.querySelector(".grow")?.textContent).not.toContain("マイルストーン");
    await click(button("マイルストーンを追加"));
    await type("#milestone-name", " 発表 ");
    await type("#milestone-date", "2027-01-05");
    await submit();
    expect(sent[0]).toMatchObject({
      url: "/api/ops/add_milestone",
      body: { args: { initiative: "demo", name: "発表", date: "2027-01-05" } },
    });
  });

  it("削除は確かめてから送る", async () => {
    await render([milestone]);
    await click(host.querySelector('[data-id="M-3"]'));
    await click(button("このマイルストーンを消す"));
    expect(sent).toEqual([]);
    await click(button("消す"));
    expect(sent[0]).toMatchObject({ url: "/api/ops/remove_milestone", body: { args: { id: "M-3", version: 4 } } });
  });

  it("ほかで変わったら止め、今の内容を確かめてから新しい版で続けられる", async () => {
    await render([milestone]);
    await click(host.querySelector('[data-id="M-3"]'));
    await type("#milestone-name", "自分の名前");
    response = () => Response.json({ error: "version_conflict", message: "先に変えました" }, { status: 409 });
    await submit();
    expect(onSaved).toHaveBeenCalledOnce(); // 今の内容を取り直す
    await render([{ ...milestone, name: "ほかの人の名前", version: 5 }]);
    expect(document.querySelector("dialog .create-pending")?.textContent).toContain("ほかの人の名前");
    await submit();
    expect(sent).toHaveLength(1); // 確かめるまでは送らない
    response = () => Response.json({});
    await click(button("入力を続ける"));
    await submit();
    expect(sent[1].body.args).toMatchObject({ version: 5, name: "自分の名前" });
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("入力を捨てて今の内容にできる。消されていたら送れない", async () => {
    await render([milestone]);
    await click(host.querySelector('[data-id="M-3"]'));
    await type("#milestone-name", "自分の名前");
    await render([{ ...milestone, name: "ほかの人の名前", version: 5 }]);
    await click(button("入力を捨てる"));
    expect((document.querySelector("#milestone-name") as HTMLInputElement).value).toBe("ほかの人の名前");
    await render([]);
    expect(document.querySelector("dialog")?.textContent).toContain("ほかで消されました");
    await submit();
    expect(sent).toEqual([]);
  });

  it("結果が分からないときは、同じ操作 ID で再送する。断られたら理由を出す", async () => {
    await render([milestone]);
    await click(host.querySelector('[data-id="M-3"]'));
    response = () => {
      throw new TypeError("network");
    };
    await submit();
    expect(document.querySelector("dialog [role=alert]")?.textContent).toContain("確認できません");
    response = () => Response.json({ error: "version_conflict", message: "先に変えました" }, { status: 409 });
    await click(button("同じ内容を再送"));
    expect(sent[1].body).toEqual(sent[0].body);
    expect(document.querySelector("dialog [role=alert]")?.textContent).toContain("先に変えました");
    expect(button("同じ内容を再送")).toBeUndefined();
  });
});
