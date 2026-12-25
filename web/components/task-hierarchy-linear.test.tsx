import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "../../shared/types";
import { idxOf, task } from "../lib/fixtures";
import { TaskDetail } from "./task-detail";
import { TaskHierarchy } from "./task-hierarchy";

const root = task(5, "todo");
const idx = idxOf([root, task(8, "todo")]);
const url = "https://linear.app/example/issue/ABC-1/title";

describe("Linear が正本の親", () => {
  let host: HTMLDivElement;
  let react: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    react = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => react.unmount());
    host.remove();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("断られたら、理由と Issue へのリンクを出し、保留を残さない", async () => {
    vi.stubGlobal("fetch", async (path: string) =>
      path === "/api/session"
        ? Response.json({ csrf: "x", login: "dev", userId: 1 })
        : Response.json({ error: "linear_managed", message: "Linear が正本です", url }, { status: 409 }),
    );
    await act(async () => react.render(<TaskHierarchy task={root} idx={idx} actor="dev" onChanged={() => {}} />));
    const select = host.querySelector("select") as HTMLSelectElement;
    await act(async () => {
      select.value = "T-8";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => (host.querySelector("button[type=submit]") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(host.textContent).toContain("Linear が正本です"));
    expect(host.querySelector("a")?.getAttribute("href")).toBe(url);
    expect(host.textContent).not.toContain("同じ内容を再送");
  });

  it.each([
    [{ notes: "同期元: linear:id-1\nLinear ABC-1", links: [url] }, true],
    [{ notes: "同期元: item:x", links: [url] }, false],
  ] as [Partial<Task>, boolean][])("詳細に、直す先の案内を Linear のタスクだけに出す", async (extra, shown) => {
    vi.stubGlobal("fetch", async () => Response.json([]));
    const t = task(5, "todo", extra);
    const detail = {
      task: t,
      initiative: "demo",
      status: "未着手",
      span: null,
      children: [],
      inherited: [],
      blocks: [],
    };
    await act(async () =>
      react.render(
        <TaskDetail
          detail={detail as never}
          idx={idxOf([t])}
          order={[]}
          actor="dev"
          onSaved={() => {}}
          onClose={() => {}}
        />,
      ),
    );
    const link = [...host.querySelectorAll("a")].find((a) => a.textContent === "Linear の ABC-1");
    expect(link?.getAttribute("href")).toBe(shown ? url : undefined);
  });
});
