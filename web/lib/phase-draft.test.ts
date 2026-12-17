import { describe, expect, it } from "vitest";
import { task } from "./fixtures";
import { PhaseSaveError } from "./phase";
import { pendingPhaseChange, phaseDraft, phaseFailure, phaseReducer, phaseView } from "./phase-draft";

describe("工程編集の引き継ぎと再送", () => {
  const original = task(1, "todo", { phase: "設計", version: 7 });
  const draft = () => phaseReducer(phaseDraft(original), { type: "edit", phase: "実装" });

  it("通信断の再送は元の版と操作 ID を保持し、保存中と再送待ちは選び直さない", () => {
    let state = draft();
    const request = pendingPhaseChange(state);
    state = phaseReducer(state, { type: "saving", change: request });
    expect(phaseView(state, original).canSave).toBe(false);
    state = phaseReducer(state, { type: "failed", message: "通信断", retrySame: true });
    expect(pendingPhaseChange(state)).toBe(request);
    expect(state.change).not.toBeNull();
    expect(phaseView(state, original).canSave).toBe(true);
  });

  it("確定した中止は次の保存を新しい操作にする", () => {
    let state = draft();
    const first = pendingPhaseChange(state);
    state = phaseReducer(state, { type: "saving", change: first });
    state = phaseReducer(state, { type: "failed", message: "中止", retrySame: false });
    expect(state.change).toBeNull();
    expect(pendingPhaseChange(state).op_id).not.toBe(first.op_id);
  });

  it("ボードの取得が遅れても保存済みの工程を表示し、他者更新の警告を出さない", () => {
    const state = phaseReducer(draft(), { type: "saved", task: { ...original, phase: "実装", version: 8 } });
    expect(phaseView(state, original)).toEqual({ newer: false, phase: "実装", canSave: false });
    expect(state.saved).toBe(true);
  });

  it("他者更新でも下書きと失敗を保持し、読み直すまで古い版で保存しない", () => {
    const state = phaseReducer(draft(), { type: "failed", message: "競合", retrySame: false });
    const newer = { ...original, phase: "検証", version: 8 };
    expect(phaseView(state, newer)).toEqual({ newer: true, phase: "検証", canSave: false });
    expect(state.phase).toBe("実装");
    expect(state.error).toBe("競合");
    const reloaded = phaseReducer(state, { type: "loaded", task: newer });
    expect(reloaded).toMatchObject({ phase: "検証", base: newer, change: null, error: null, saved: false });
  });

  it("通信断後に認証・保守で再送を断られても元の操作を失わない", () => {
    const change = pendingPhaseChange(draft());
    let state = phaseReducer(draft(), { type: "saving", change });
    for (const failure of [
      new TypeError("通信断"),
      new PhaseSaveError("認証切れ", true),
      new PhaseSaveError("保守", true),
    ]) {
      state = phaseReducer(state, phaseFailure(failure));
      expect(pendingPhaseChange(state)).toBe(change);
    }
    state = phaseReducer(state, phaseFailure(new PhaseSaveError("操作中止", false)));
    expect(state.change).toBeNull();
  });

  it("元の要求が未確定なら新しい版の通知後も元の要求を再送できる", () => {
    const change = pendingPhaseChange(draft());
    let state = phaseReducer(draft(), { type: "saving", change });
    state = phaseReducer(state, { type: "failed", message: "応答なし", retrySame: true });
    expect(phaseView(state, { ...original, version: 8 }).canSave).toBe(true);
    expect(pendingPhaseChange(state)).toBe(change);
  });
});
