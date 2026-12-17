import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { idxOf, task } from "../lib/fixtures";
import type { TaskWrite } from "../lib/task-write";
import { TaskHierarchy } from "./task-hierarchy";

const storage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
afterEach(() => {
  if (storage) Object.defineProperty(globalThis, "sessionStorage", storage);
  else Reflect.deleteProperty(globalThis, "sessionStorage");
});

const root = task(5, "todo");
const idx = idxOf([
  root,
  task(6, "todo", { parent: "T-5" }),
  task(7, "done", { parent: "T-6" }),
  task(8, "todo", { initiative: "other" }),
]);
const render = () =>
  renderToStaticMarkup(createElement(TaskHierarchy, { task: root, idx, actor: "dev", onChanged: () => {} }));

describe("親子の編集の初期表示", () => {
  it("自分と全子孫を候補に出さず、別取り組みの親と親なしを選べる", () => {
    const html = render();
    for (const id of ["T-5", "T-6", "T-7"]) expect(html).not.toContain(`<option value="${id}"`);
    expect(html).toContain('<option value="T-8"');
    expect(html).toContain("other");
    expect(html).toContain("親なし");
    expect(html).toContain("子タスクのタイトル");
  });

  it("移動後の保留を復元すると、新規送信を止めて再送と確認後の解除を案内する", () => {
    const pending: TaskWrite = {
      op: "add_task",
      op_id: crypto.randomUUID(),
      actor: "dev",
      args: { initiative: "demo", parent: "T-5", title: "確認待ちの子" },
    };
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: { getItem: () => JSON.stringify(pending) },
    });
    const html = render();
    expect(html.match(/<fieldset disabled=""/g)).toHaveLength(2);
    expect(html).toContain("確認待ちの子");
    expect(html).toContain("同じ内容を再送");
    expect(html).toContain("保存結果を確認済み・保留を解除");
  });
});
