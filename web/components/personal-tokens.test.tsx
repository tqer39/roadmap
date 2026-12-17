import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PersonalTokens } from "./personal-tokens";
import { ZoomControls } from "./zoom-controls";

const secret = "synthetic-issued-value";
const session = { kind: "cookie", admin: true, scope: "write", csrf: "csrf" };
const row = {
  id: 1,
  name: "laptop",
  scope: "read",
  login: "owner",
  created_at: "2026-12-01T00:00:00Z",
  revoked_at: null,
};
let root: Root;
let host: HTMLDivElement;

async function click(text: string) {
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent === text);
  expect(button).toBeTruthy();
  await act(async () => button?.click());
}

async function mount() {
  await act(async () =>
    root.render(
      <StrictMode>
        <PersonalTokens zoomIndex={2} onZoom={() => {}} />
      </StrictMode>,
    ),
  );
  await click("個人用トークン");
}

async function issue() {
  await act(async () =>
    document.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // DOM エミュレーターはレイアウト・フォーカストラップを検証しない。それらは実ブラウザで確認する。
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (this: HTMLDialogElement) {
    this.open = true;
  });
  host = document.createElement("div");
  host.id = "scaled";
  document.body.append(host);
  root = createRoot(host);
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("個人用トークンの画面", () => {
  it("背景とダイアログの文字サイズの説明は、それぞれ自身の一意な ID を参照する", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url) => Response.json(url === "/api/session" ? session : [])),
    );
    await act(async () =>
      root.render(
        <>
          <ZoomControls index={2} onStep={() => {}} />
          <PersonalTokens zoomIndex={2} onZoom={() => {}} />
        </>,
      ),
    );
    await click("個人用トークン");
    const groups = [...document.querySelectorAll(".zoom")];
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map((group) => group.getAttribute("aria-describedby"))).size).toBe(2);
    for (const group of groups) {
      for (const control of [group, ...group.querySelectorAll("button")]) {
        const id = control.getAttribute("aria-describedby");
        const descriptions = [...document.querySelectorAll("[id]")].filter((node) => node.id === id);
        expect(descriptions).toHaveLength(1);
        expect(group.contains(descriptions[0])).toBe(true);
      }
    }
  });
  it("セッション確認の失敗後は手動で入口を再取得できる", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => {
        if (fail) return Response.json({}, { status: 500 });
        return Response.json(session);
      }),
    );
    await act(async () => root.render(<PersonalTokens zoomIndex={2} onZoom={() => {}} />));
    expect(document.body.textContent).not.toContain("個人用トークン");
    fail = false;
    await click("サインイン情報を再確認");
    expect(document.body.textContent).toContain("個人用トークン");
  });

  it("ブラウザが強制的に閉じた場合も値を破棄し、入口へフォーカスを戻す", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) =>
        Response.json(url === "/api/session" ? session : init?.method === "POST" ? { id: 1, token: secret } : []),
      ),
    );
    await mount();
    await issue();
    await act(async () => document.querySelector("dialog")?.dispatchEvent(new Event("close")));
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement?.textContent).toBe("個人用トークン");
    await click("個人用トークン");
    expect(document.querySelector("#issued-token")).toBeNull();
  });
  it("StrictMode で発行でき、閉じる・再表示と pagehide で値を破棄する", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) =>
        Response.json(url === "/api/session" ? session : init?.method === "POST" ? { id: 1, token: secret } : [row]),
      ),
    );
    await mount();
    expect(host.querySelector("dialog")).toBeNull();
    await issue();
    expect(document.querySelector<HTMLTextAreaElement>("#issued-token")?.value).toBe(secret);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(secret);
    expect(location.href).not.toContain(secret);
    await click("閉じる");
    await click("個人用トークン");
    expect(document.querySelector("#issued-token")).toBeNull();
    await issue();
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(document.querySelector("#issued-token")).toBeNull();
  });

  it("失効の確認とキャンセルでは DELETE せず、確認したときだけ送る", async () => {
    const send = vi.fn<typeof fetch>(async (url, init) =>
      Response.json(url === "/api/session" ? session : init?.method === "DELETE" ? { ok: true } : [row]),
    );
    vi.stubGlobal("fetch", send);
    await mount();
    await click("失効");
    expect(document.querySelector(".token-confirm")?.textContent).toContain("ID 1・読むだけ・作成");
    await click("キャンセル");
    expect(send.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    await click("失効");
    await click("失効する");
    expect(send.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("失効の応答を失っても、再取得で失効済みと分かれば確認欄を閉じる", async () => {
    let revoked = false;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        if (url === "/api/session") return Response.json(session);
        if (init?.method === "DELETE") {
          revoked = true;
          throw new Error("synthetic-secret");
        }
        return Response.json([{ ...row, revoked_at: revoked ? "2026-12-02T00:00:00Z" : null }]);
      }),
    );
    await mount();
    await click("失効");
    await click("失効する");
    expect(document.querySelector(".token-confirm")).not.toBeNull();
    await click("一覧を読み直す");
    expect(document.querySelector(".token-confirm")).toBeNull();
    expect(document.body.textContent).toContain("失効済み");
    expect(document.body.textContent).not.toContain("synthetic-secret");
  });

  it("発行後の一覧だけ失敗しても値を保ち、発行成功と区別して案内する", async () => {
    let issued = false;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        if (url === "/api/session") return Response.json(session);
        if (init?.method === "POST") {
          issued = true;
          return Response.json({ id: 1, token: secret });
        }
        return Response.json([], { status: issued ? 500 : 200 });
      }),
    );
    await mount();
    await issue();
    expect(document.querySelector<HTMLTextAreaElement>("#issued-token")?.value).toBe(secret);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("発行しました。一覧の更新に失敗");
  });

  it("遅い一覧が失効後の新しい一覧を上書きしない", async () => {
    let finish: ((value: Response) => void) | undefined;
    let slow = false;
    let revoked = false;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        if (url === "/api/session") return Response.json(session);
        if (init?.method === "DELETE") {
          revoked = true;
          return Response.json({ ok: true });
        }
        if (slow) {
          slow = false;
          return new Promise<Response>((resolve) => {
            finish = resolve;
          });
        }
        return Response.json([{ ...row, revoked_at: revoked ? "2026-12-02T00:00:00Z" : null }]);
      }),
    );
    await mount();
    slow = true;
    await click("一覧を読み直す");
    await click("失効");
    await click("失効する");
    await act(async () => finish?.(Response.json([row])));
    expect(document.body.textContent).toContain("失効済み");
    expect([...document.querySelectorAll("button")].some((b) => b.textContent === "失効")).toBe(false);
  });

  it("処理中は閉じず、アンマウント後の発行応答は再表示に持ち越さない", async () => {
    let finish: ((value: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        if (url === "/api/session") return Response.json(session);
        if (init?.method === "POST")
          return new Promise<Response>((resolve) => {
            finish = resolve;
          });
        return Response.json([]);
      }),
    );
    await mount();
    await issue();
    const event = new Event("cancel", { cancelable: true });
    await act(async () => document.querySelector("dialog")?.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    await act(async () => root.unmount());
    await act(async () => finish?.(Response.json({ id: 1, token: secret })));
    root = createRoot(host);
    await mount();
    expect(document.querySelector("#issued-token")).toBeNull();
  });
});
