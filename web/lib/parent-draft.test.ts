import { describe, expect, it } from "vitest";
import { confirmParent, parentEditor, selectParent } from "./parent-draft";

describe("親の下書きとライブ更新", () => {
  const original = { parent: "T-1", version: 7 };

  it("未編集なら最新の親と版を表示する", () => {
    expect(parentEditor(null, { parent: "T-2", version: 8 })).toEqual({
      parent: "T-2",
      version: 8,
      dirty: false,
      conflict: false,
    });
  });

  it.each(["T-1", "T-3"])("ライブの親が %s になっても、選択した親と元の版を保持して競合を示す", (parent) => {
    const draft = selectParent(null, original, "T-2");
    const current = { parent, version: 8 };
    expect(parentEditor(draft, current)).toEqual({ parent: "T-2", version: 7, dirty: true, conflict: true });
    const changed = selectParent(draft, current, "T-4");
    expect(parentEditor(changed, current)).toMatchObject({ parent: "T-4", version: 7, conflict: true });
  });

  it("利用者が明示的に再確認したときにだけ、同じ下書きを新しい版で保存できる", () => {
    const draft = selectParent(null, original, "T-2");
    const current = { parent: "T-3", version: 8 };
    const confirmed = confirmParent(draft, current);
    expect(parentEditor(confirmed, current)).toEqual({ parent: "T-2", version: 8, dirty: true, conflict: false });
    expect(parentEditor(confirmed, { ...current, version: 9 })).toMatchObject({ version: 8, conflict: true });
  });

  it("選択を元に戻すと下書きではなくなり、次の編集は現在の版を使う", () => {
    const draft = selectParent(null, original, "T-2");
    const reverted = selectParent(draft, original, "T-1");
    const current = { parent: "T-3", version: 8 };
    expect(parentEditor(reverted, current)).toMatchObject({ parent: "T-3", version: 8, dirty: false });
    expect(selectParent(reverted, current, null)).toEqual({ parent: null, version: 8, originalParent: "T-3" });
  });

  it("競合後に元の親を選んでも、その選択を最新の親で置き換えない", () => {
    const draft = selectParent(null, original, "T-2");
    const current = { parent: "T-3", version: 8 };
    const reverted = selectParent(draft, current, "T-1");
    expect(parentEditor(reverted, current)).toEqual({ parent: "T-1", version: 7, dirty: true, conflict: true });
  });

  it("明示的な再確認で、既に同じ親なら保存を要求せず最新の表示に戻す", () => {
    const current = { parent: "T-2", version: 8 };
    expect(confirmParent(null, current)).toBeNull();
    expect(confirmParent(selectParent(null, original, "T-2"), current)).toBeNull();
  });
});
