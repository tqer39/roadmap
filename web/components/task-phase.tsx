import { useReducer } from "react";
import type { Task } from "../../shared/types";
import { readTask, savePhase } from "../lib/phase";
import { pendingPhaseChange, phaseDraft, phaseFailure, phaseReducer, phaseView } from "../lib/phase-draft";

export function PhaseTag({ phase, order }: { phase: string | null; order: readonly string[] }) {
  return (
    <span className={`ph ph-${order.indexOf(phase ?? "")}`} title="工程">
      {phase ?? "工程未設定"}
    </span>
  );
}

/** 状態（進み具合）とは独立した工程だけを変える。 */
export function PhaseEditor({ task, order, onSaved }: { task: Task; order: string[]; onSaved: () => void }) {
  const [state, dispatch] = useReducer(phaseReducer, task, phaseDraft);
  const { phase, change, pending, error, saved } = state;
  const view = phaseView(state, task);

  async function save() {
    if (!view.canSave) return;
    const request = pendingPhaseChange(state);
    dispatch({ type: "saving", change: request });
    try {
      const updated = await savePhase(request);
      dispatch({ type: "saved", task: updated });
      onSaved();
    } catch (e) {
      dispatch(phaseFailure(e));
    }
  }

  async function reload() {
    dispatch({ type: "loading" });
    try {
      const latest = await readTask(task.id);
      dispatch({ type: "loaded", task: latest });
      onSaved();
    } catch (e) {
      dispatch({
        type: "failed",
        message: e instanceof Error ? e.message : "最新の工程を読めませんでした。",
        retrySame: true,
      });
    }
  }

  return (
    <div className="phase-editor">
      <PhaseTag phase={view.phase} order={order} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label>
          工程を変更
          <select
            value={phase}
            onChange={(e) => {
              dispatch({ type: "edit", phase: e.target.value });
            }}
            disabled={pending || !!change}
          >
            <option value="">未設定</option>
            {order.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={!view.canSave}>
          {pending ? "保存中…" : change && !saved ? "同じ操作を再送" : "保存"}
        </button>
      </form>
      <p className="note">状態（未着手・進行中など）とは別に、いまの工程を記録します。</p>
      {saved && <p role="status">工程を保存しました。</p>}
      {error && (
        <p role="alert" className="load-err">
          {error}
        </p>
      )}
      {view.newer && <p className="note">ほかの更新があります。保存前に最新の工程を読み直してください。</p>}
      {(error || saved || view.newer) && (
        <button type="button" disabled={pending} onClick={() => void reload()}>
          最新の工程を読み直す
        </button>
      )}
    </div>
  );
}
