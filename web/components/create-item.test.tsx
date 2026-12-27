import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Board, PHASES } from "../../shared/types";
import { App } from "../App";
import { task } from "../lib/fixtures";
import { CreateItem, suggestSlug } from "./create-item";

let host: HTMLDivElement;
let root: Root;
let board: Board;
let writes: { op: string; op_id: string; args: Record<string, string> }[];
let behavior: "success" | "lost" | "duplicate" | "forbidden" | "maintenance";
let lost: boolean;
let userId: number;
let sessionLogin: string;
const results = new Map<string, object>();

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
    initiatives: [],
  };
  writes = [];
  behavior = "success";
  lost = false;
  userId = 1;
  sessionLogin = "dev";
  results.clear();
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (this: HTMLDialogElement) {
    this.open = true;
  });
  vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(function (this: HTMLDialogElement) {
    this.open = false;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/session")
        return Response.json({
          userId,
          login: sessionLogin,
          csrf: "csrf",
          kind: "cookie",
          scope: "write",
          admin: false,
        });
      if (url === "/api/board") return Response.json(board);
      const request = JSON.parse(init?.body as string);
      writes.push(request);
      if (behavior === "duplicate")
        return Response.json({ error: "conflict", message: "この ID はもうあります" }, { status: 409 });
      if (behavior === "forbidden")
        return Response.json({ error: "forbidden", message: "書き込みの権限がありません" }, { status: 403 });
      if (behavior === "maintenance")
        return Response.json({ error: "maintenance", message: "保守中です" }, { status: 503 });
      let result = results.get(request.op_id);
      if (!result) {
        if (url.endsWith("add_initiative")) {
          const initiative = {
            ...request.args,
            status: "active",
            environment: null,
            target: null,
            links: [],
            version: 1,
          };
          board.initiatives.push(initiative);
          result = initiative;
        } else {
          const created = task(1, "todo", { ...request.args, initiative: request.args.initiative });
          board.tasks.push(created);
          result = created;
        }
        results.set(request.op_id, result as object);
      }
      if (behavior === "lost" && !lost) {
        lost = true;
        throw new TypeError("応答を失った");
      }
      return Response.json(result);
    }),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function click(label: string) {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")].filter(
    (button) => button.textContent === label,
  );
  expect(buttons.length).toBeGreaterThan(0);
  await act(async () => buttons[0].click());
}

async function fill(id: string, value: string) {
  const element = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : element instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

async function openInitiative() {
  await act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );
  await click("取り組みを追加");
  await fill("create-title", "庭の手入れ");
  await fill("create-summary", "野菜を育てる");
  await fill("create-slug", "garden");
}

function expectUniqueZoomDescriptions() {
  const groups = [...document.querySelectorAll(".zoom")];
  expect(groups.length).toBe(2);
  const descriptions = groups.map((group) => group.getAttribute("aria-describedby"));
  expect(new Set(descriptions).size).toBe(groups.length);
  for (const group of groups) {
    for (const control of [group, ...group.querySelectorAll("button")]) {
      const id = control.getAttribute("aria-describedby");
      const matches = [...document.querySelectorAll("[id]")].filter((node) => node.id === id);
      expect(matches).toHaveLength(1);
      expect(group.contains(matches[0])).toBe(true);
    }
  }
}

it("空のボードから取り組みと最初のタスクを画面だけで追加する", async () => {
  await openInitiative();
  expectUniqueZoomDescriptions();
  expect(document.querySelector('label[for="create-title"]')?.textContent).toContain("題名");
  expect(document.querySelector("dialog")?.getAttribute("aria-labelledby")).toBe("create-heading");
  await click("追加する");
  expect(document.body.textContent).toContain("取り組みを追加しました");
  expect(document.body.textContent).not.toContain("最初の取り組みを作りましょう");
  await click("タスクを追加");
  expectUniqueZoomDescriptions();
  await fill("create-title", "種をまく");
  await fill("create-phase", "実装");
  await click("追加する");
  expect(board.initiatives).toHaveLength(1);
  expect(board.tasks).toHaveLength(1);
  expect(board.tasks[0]).toMatchObject({ title: "種をまく", phase: "実装", initiative: "garden" });
  expect(document.body.textContent).toContain("種をまく");
});

it.each(["initiative", "task"] as const)(
  "%s の下書きと未確定操作は同じログイン名の別 ID に表示しない",
  async (kind) => {
    board.initiatives.push({
      id: "garden",
      title: "庭",
      summary: "目的",
      status: "active",
      environment: null,
      target: null,
      links: [],
      version: 1,
    });
    await act(async () => root.render(<App />));
    const open = () => click(kind === "initiative" ? "取り組みを追加" : "タスクを追加");
    await open();
    await fill("create-title", "前の利用者の下書き");
    if (kind === "initiative") {
      await fill("create-summary", "目的");
      await fill("create-slug", "other-garden");
    }
    await click("閉じる");
    userId = 2;
    await open();
    expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("");
    await click("閉じる");
    userId = 1;
    await open();
    expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("前の利用者の下書き");
    behavior = "maintenance";
    await click("追加する");
    const held = writes[0];
    await click("閉じる");
    userId = 2;
    await open();
    expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain("同じ内容を再送");
    await click("閉じる");
    userId = 1;
    await open();
    behavior = "success";
    await click("同じ内容を再送");
    expect(writes[1]).toEqual(held);
  },
);

it("ログイン名による旧キーは内容を読まず全件削除する", async () => {
  const keys = [
    "roadmap:create:dev:initiative:new:dev:draft",
    "roadmap:hierarchy:create:dev:initiative:new",
    "roadmap:create:other:task:garden:other:draft",
    "roadmap:hierarchy:create:other:task:garden",
  ];
  for (const key of keys) sessionStorage.setItem(key, "旧利用者の情報");
  sessionStorage.setItem("unrelated", "保持");
  const read = vi.spyOn(sessionStorage, "getItem");
  await openInitiative();
  expect(read.mock.calls.some(([key]) => keys.includes(key))).toBe(false);
  expect(keys.some((key) => Object.keys(sessionStorage).includes(key))).toBe(false);
  expect(document.body.textContent).toContain("旧形式の保存情報を削除しました");
  expect(sessionStorage.getItem("unrelated")).toBe("保持");
  read.mockRestore();
});

it("改名後は本人の保留を表示しても自動で破棄せず、ボードでの確認へ案内する", async () => {
  await openInitiative();
  behavior = "lost";
  await click("追加する");
  await click("閉じる");
  sessionLogin = "renamed";
  await click("取り組みを追加");
  expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("庭の手入れ");
  await click("同じ内容を再送");
  expect(writes).toHaveLength(1);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("ログイン名が異なります");
  expect(document.body.textContent).toContain("同じ内容を再送");
});

it("タスクの空白の題名には、その画面にある題名だけを案内する", async () => {
  await openInitiative();
  await click("追加する");
  await click("タスクを追加");
  await fill("create-title", "　 \t");
  await click("追加する");
  const message = document.querySelector('[role="alert"]')?.textContent;
  expect(message).toContain("題名を空白以外");
  expect(message).not.toMatch(/目的|ID/);
  expect(writes).toHaveLength(1);
});

it.each([401, "missing", "invalid"])("利用者確認に失敗した %s では保持情報を読まず、再確認できる", async (failure) => {
  const originalFetch = fetch;
  let fail = true;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (url, init) => {
      if (url === "/api/session" && fail)
        return failure === 401
          ? Response.json({}, { status: 401 })
          : Response.json({ login: "dev", userId: failure === "invalid" ? -1 : undefined });
      return originalFetch(url, init);
    }),
  );
  const read = vi.spyOn(sessionStorage, "getItem");
  await act(async () => root.render(<App />));
  await click("取り組みを追加");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("利用者の確認");
  expect(document.querySelector('dialog a[href="/login"]')).not.toBeNull();
  expect(document.getElementById("create-title")).toBeNull();
  expect(
    read.mock.calls.some(
      ([key]) => key.startsWith("roadmap:create-v2:") || key.startsWith("roadmap:hierarchy:create-v2:"),
    ),
  ).toBe(false);
  fail = false;
  await click("再確認");
  expect(document.getElementById("create-title")).not.toBeNull();
  read.mockRestore();
});

it("利用者確認の時間切れと確認中の閉じる操作でも保持情報を出さず、フォーカスを戻す", async () => {
  vi.useFakeTimers();
  const originalFetch = fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (url, init) => {
      if (url === "/api/session")
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("中止", "AbortError"))),
        );
      return originalFetch(url, init);
    }),
  );
  try {
    await act(async () => root.render(<App />));
    const button = document.getElementById("add-initiative") as HTMLButtonElement;
    button.focus();
    await click("取り組みを追加");
    expect(document.body.textContent).toContain("利用者を確認しています");
    await click("閉じる");
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
    await click("取り組みを追加");
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("利用者の確認");
    expect(document.getElementById("create-title")).toBeNull();
    await click("閉じる");
    expect(document.activeElement).toBe(button);
  } finally {
    vi.useRealTimers();
  }
});

it("日本語は ID を手入力し、英語の候補は編集後に上書きしない", async () => {
  expect(suggestSlug("庭の手入れ")).toBe("");
  await openInitiative();
  await fill("create-title", "Garden Plan");
  expect((document.getElementById("create-slug") as HTMLInputElement).value).toBe("garden");
  await click("閉じる");
  sessionStorage.clear();
  await click("取り組みを追加");
  await fill("create-title", "Garden Plan");
  expect((document.getElementById("create-slug") as HTMLInputElement).value).toBe("garden-plan");
});

it("重複 ID の確定した失敗では入力を保ち、直して新しい操作で保存できる", async () => {
  behavior = "duplicate";
  await openInitiative();
  await click("追加する");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("ID はもうあります");
  expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("庭の手入れ");
  expect((document.getElementById("create-title") as HTMLInputElement).disabled).toBe(false);
  await click("閉じる");
  await click("取り組みを追加");
  expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("庭の手入れ");
  behavior = "success";
  await fill("create-slug", "other-garden");
  await click("追加する");
  expect(writes[0].op_id).not.toBe(writes[1].op_id);
  expect(board.initiatives[0].id).toBe("other-garden");
});

it("候補の下書きを復元しても、題名の続きを ID に反映する", async () => {
  await act(async () => root.render(<App />));
  await click("取り組みを追加");
  await fill("create-title", "Gar");
  await click("閉じる");
  await click("取り組みを追加");
  await fill("create-title", "Garden Plan");
  expect((document.getElementById("create-slug") as HTMLInputElement).value).toBe("garden-plan");
  const pattern = document.getElementById("create-slug")?.getAttribute("pattern") ?? "";
  expect(new RegExp(pattern, "v").test("garden-plan")).toBe(true);
});

it("空の画面からの保存後は消えないボタンへフォーカスを戻し、文字サイズも変更できる", async () => {
  await act(async () => root.render(<App />));
  const button = document.querySelector(".creation-empty button") as HTMLButtonElement;
  button.focus();
  await act(async () => button.click());
  const zoom = document.querySelector('dialog button[aria-label="文字を大きく"]') as HTMLButtonElement;
  await act(async () => zoom.click());
  expect(document.documentElement.style.getPropertyValue("--z")).not.toBe("1");
  await fill("create-title", "庭");
  await fill("create-summary", "目的");
  await fill("create-slug", "garden");
  await click("追加する");
  expect(document.activeElement?.id).toBe("add-initiative");
  expect(document.querySelector(".creation-empty")).toBeNull();
});

it("保留は確認後に解除でき、入力を残す", async () => {
  behavior = "maintenance";
  await openInitiative();
  await click("追加する");
  await click("保存結果を確認済み・保留を解除");
  expect(document.getElementById("create-title")?.closest("fieldset")?.disabled).toBe(false);
  expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("庭の手入れ");
});

it("追加後はカードの全件表示に戻し、続く保存の通知も更新する", async () => {
  await openInitiative();
  await click("追加する");
  await click("ガント");
  await click("止まっている");
  await click("取り組みを追加");
  expect(document.body.textContent).not.toContain("取り組みを追加しました");
  await fill("create-title", "別の庭");
  await fill("create-summary", "目的");
  await fill("create-slug", "other");
  await click("追加する");
  expect(document.body.dataset.view).toBe("cards");
  expect(document.body.dataset.filter).toBe("all");
});

it("Escape は背後へ伝わらず、ネイティブに閉じても再び開ける", async () => {
  await openInitiative();
  const onEscape = vi.fn();
  window.addEventListener("keydown", onEscape);
  try {
    await act(async () =>
      document
        .getElementById("create-title")
        ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(onEscape).not.toHaveBeenCalled();
    await act(async () => {
      const dialog = document.querySelector("dialog") as HTMLDialogElement;
      dialog.open = false;
      dialog.dispatchEvent(new Event("close"));
    });
    expect(document.querySelector("dialog")).toBeNull();
    await click("取り組みを追加");
    expect(document.querySelector("dialog")?.open).toBe(true);
  } finally {
    window.removeEventListener("keydown", onEscape);
  }
});

it.each(["lost", "forbidden", "maintenance"] as const)(
  "%s の結果不明を閉じて開き直し、同じ要求で確認する",
  async (mode) => {
    behavior = mode;
    await openInitiative();
    await click("追加する");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(document.getElementById("create-title")?.closest("fieldset")?.disabled).toBe(true);
    await click("閉じる");
    await click("取り組みを追加");
    expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("庭の手入れ");
    behavior = "success";
    await click("同じ内容を再送");
    expect(writes[0]).toEqual(writes[1]);
    expect(board.initiatives).toHaveLength(1);
  },
);

it("タブへの保持に失敗したときは送信しない", async () => {
  await openInitiative();
  const storage = vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new Error("保存不可");
  });
  await click("追加する");
  expect(writes).toHaveLength(0);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("保持できない");
  storage.mockRestore();
});

it("応答待ちの間は閉じず、時間切れでも入力と再送情報を残す", async () => {
  vi.useFakeTimers();
  const close = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/session") return Response.json({ userId, login: "dev", csrf: "csrf" });
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new DOMException("中止", "AbortError"))),
      );
    }),
  );
  try {
    await act(async () =>
      root.render(
        <CreateItem
          target={{ kind: "initiative" }}
          actor="dev"
          phases={[...PHASES]}
          zoomIndex={0}
          onZoom={() => {}}
          onSaved={() => {}}
          onClose={close}
        />,
      ),
    );
    await fill("create-title", "庭");
    await fill("create-summary", "目的");
    await fill("create-slug", "garden");
    await act(async () =>
      document.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(document.querySelector("dialog")?.textContent).toContain("保存しています");
    const cancel = new Event("cancel", { cancelable: true });
    await act(async () => document.querySelector("dialog")?.dispatchEvent(cancel));
    expect(close).not.toHaveBeenCalled();
    expect(cancel.defaultPrevented).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("結果を確認できません");
    expect((document.getElementById("create-title") as HTMLInputElement).value).toBe("庭");
    expect([...document.querySelectorAll("button")].some((b) => b.textContent === "同じ内容を再送")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
