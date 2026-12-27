// 取り組みの題名・目的の編集を、カードから保存までボード全体で確かめる。幅ごとの見え方は実ブラウザで確認する。
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Board, type Initiative, PHASES } from "../../shared/types";
import { App } from "../App";

let host: HTMLDivElement;
let root: Root;
let board: Board;
let sent: { op_id: string; args: Record<string, unknown> }[];
let respond: () => Response;
let live: { onmessage?: (event: { data: string }) => void };

const garden: Initiative = {
  id: "garden",
  title: "庭",
  summary: "元の目的",
  status: "active",
  environment: null,
  target: null,
  links: [],
  version: 3,
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  board = {
    today: "2027-01-01",
    me: "dev",
    writable: true,
    phases: [...PHASES],
    tasks: [],
    milestones: [],
    initiatives: [garden],
  };
  sent = [];
  respond = () => Response.json({});
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "WebSocket",
    class {
      onmessage?: (event: { data: string }) => void;
      constructor() {
        live = this;
      }
      close() {}
    },
  );
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/session") return Response.json({ csrf: "c", login: "dev" });
    if (url === "/api/board") return Response.json(board);
    expect(url).toBe("/api/ops/edit_initiative");
    sent.push(JSON.parse(init?.body as string));
    return respond();
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const click = (label: string) => act(async () => button(label).click());
const field = (name: "title" | "summary") =>
  document.getElementById(`initiative-${name}`) as HTMLInputElement | HTMLTextAreaElement;
const type = (name: "title" | "summary", value: string) =>
  act(async () => {
    const el = field(name);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const submit = () =>
  act(async () => {
    document.querySelector("dialog form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
const dialogText = () => document.querySelector("dialog")?.textContent ?? "";
async function open() {
  await act(async () => root.render(<App />));
  await click("編集");
}
/** 相手の変更が /api/live で届く。 */
async function arrive(change: Partial<Initiative>) {
  const [now] = board.initiatives;
  board = { ...board, initiatives: [{ ...now, version: now.version + 1, ...change }] };
  await act(async () => live.onmessage?.({ data: '{"type":"changed"}' }));
}

it("変えた欄だけを、読んだ版と一緒に送る", async () => {
  await open();
  expect([field("title").value, field("summary").value]).toEqual(["庭", "元の目的"]);
  await type("summary", " 新しい目的 ");
  await submit();
  expect(sent.map((s) => s.args)).toEqual([{ id: "garden", version: 3, summary: "新しい目的" }]);
  expect(document.querySelector("dialog")).toBeNull();
});

it("閲覧だけの権限では編集を出さない", async () => {
  board.writable = false;
  await act(async () => root.render(<App />));
  expect(host.textContent).toContain("元の目的");
  expect(button("編集")).toBeUndefined();
});

it("題名の空白だけと、変更なしは送らない", async () => {
  await open();
  await submit();
  expect(dialogText()).toContain("変えた所がありません");
  await type("title", " ");
  await submit();
  expect(dialogText()).toContain("題名を空白以外");
  expect(sent).toEqual([]);
});

it("編集していない欄に届いた変更は映し、古い値に戻さず新しい版で送る", async () => {
  await open();
  await type("title", "自分の題名");
  await arrive({ summary: "相手の目的" });
  expect([field("title").value, field("summary").value]).toEqual(["自分の題名", "相手の目的"]);
  expect(button("入力を続ける")).toBeUndefined();
  await submit();
  expect(sent.map((s) => s.args)).toEqual([{ id: "garden", version: 4, title: "自分の題名" }]);
});

it("編集中の欄がほかで変わったら止め、今の内容を確かめてから続けられる", async () => {
  await open();
  await type("title", "自分の題名");
  respond = () => Response.json({ error: "version_conflict", message: "先に変えました" }, { status: 409 });
  await submit();
  expect(dialogText()).toContain("先に変えました");
  await arrive({ title: "相手の題名" });
  expect(dialogText()).toContain("相手の題名");
  await submit();
  expect(sent).toHaveLength(1); // 確かめるまでは送らない
  respond = () => Response.json({});
  await click("入力を続ける");
  await submit();
  expect(sent[1].args).toEqual({ id: "garden", version: 4, title: "自分の題名" });
});

it("重なった入力だけを捨て、ほかの欄の入力は残す", async () => {
  await open();
  await type("title", "自分の題名");
  await type("summary", "自分の目的");
  await arrive({ title: "相手の題名" });
  await click("入力を捨てる");
  expect([field("title").value, field("summary").value]).toEqual(["相手の題名", "自分の目的"]);
  await submit();
  expect(sent[0].args).toEqual({ id: "garden", version: 4, summary: "自分の目的" });
});

it("結果が分からないときは、開き直しても同じ操作 ID で再送する", async () => {
  await open();
  await type("title", "自分の題名");
  respond = () => {
    throw new TypeError("network");
  };
  await submit();
  await click("閉じる");
  await arrive({ title: "相手の題名" });
  await click("編集");
  expect(field("title").value).toBe("自分の題名");
  respond = () => Response.json({ error: "version_conflict", message: "先に変えました" }, { status: 409 });
  await click("同じ内容を再送");
  expect(sent[1]).toEqual(sent[0]);
  // 閉じていた間の変更も、確かめるまでは上書きしない
  expect(dialogText()).toContain("相手の題名");
  expect(button("入力を続ける")).toBeDefined();
});
