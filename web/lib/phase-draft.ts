import type { Task } from "../../shared/types";
import { PhaseSaveError, phaseChange } from "./phase";

export type PhaseDraft = {
  base: Task;
  phase: string;
  change: ReturnType<typeof phaseChange> | null;
  pending: boolean;
  error: string | null;
  saved: boolean;
};
export const phaseDraft = (base: Task): PhaseDraft => ({
  base,
  phase: base.phase ?? "",
  change: null,
  pending: false,
  error: null,
  saved: false,
});
type Action =
  | { type: "edit"; phase: string }
  | { type: "saving"; change: ReturnType<typeof phaseChange> }
  | { type: "saved" | "loaded"; task: Task }
  | { type: "loading" }
  | { type: "failed"; message: string; retrySame: boolean };

export function phaseFailure(error: unknown): Action {
  return {
    type: "failed",
    message: error instanceof Error ? error.message : "保存を確認できませんでした。",
    retrySame: !(error instanceof PhaseSaveError) || error.retrySame,
  };
}

/** 再送が必要な間だけ元の版と操作 ID を保持し、確定した失敗では解放する。 */
export function phaseReducer(s: PhaseDraft, action: Action): PhaseDraft {
  switch (action.type) {
    case "edit":
      return { ...s, phase: action.phase, saved: false, error: null };
    case "saving":
      return { ...s, change: action.change, pending: true, error: null, saved: false };
    case "saved":
      return { ...phaseDraft(action.task), saved: true };
    case "loaded":
      return phaseDraft(action.task);
    case "loading":
      return { ...s, pending: true };
    case "failed":
      return { ...s, pending: false, error: action.message, change: action.retrySame ? s.change : null };
  }
}

export const pendingPhaseChange = (s: PhaseDraft) => s.change ?? phaseChange(s.base, s.phase || null);
export function phaseView(s: PhaseDraft, task: Task) {
  const newer = task.version > s.base.version;
  return {
    newer,
    phase: newer ? task.phase : s.base.phase,
    canSave: !s.pending && !s.saved && (!!s.change || (!newer && s.phase !== (s.base.phase ?? ""))),
  };
}
