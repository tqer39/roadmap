import { useRef, useState } from "react";
import type { Task } from "../../shared/types";
import { descendants } from "../../worker/ops/graph";
import { type Index, isHttpUrl } from "../lib/model";
import { confirmParent, type ParentDraft, parentEditor, selectParent } from "../lib/parent-draft";
import { pendingWrite, rememberWrite, type TaskWrite, WriteError, writeTask } from "../lib/task-write";

/** 親子の編集も、CLI/MCP と同じ Hub の検証と版の照合を通す。 */
export function TaskHierarchy({
  task,
  idx,
  actor,
  onChanged,
}: {
  task: Task;
  idx: Index;
  actor: string;
  onChanged: () => void;
}) {
  const [draft, setDraft] = useState<ParentDraft | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<TaskWrite | null>(() => pendingWrite(task.id));
  const [saved, setSaved] = useState<{ parent: string | null; version: number } | null>(null);
  const [message, setMessage] = useState("");
  const [fixUrl, setFixUrl] = useState<string | null>(null);
  const sending = useRef(false);
  const awaitingRefresh = saved !== null && task.version <= saved.version;
  const editor = parentEditor(draft, task);
  const parent = (awaitingRefresh ? saved.parent : editor.parent) ?? "";
  const excluded = new Set([task.id, ...descendants(task.id, idx)]);
  const candidates = [...idx.values()].filter((t) => !excluded.has(t.id));
  const validParent = !parent || candidates.some((t) => t.id === parent);

  async function submit(request: TaskWrite) {
    if (sending.current) return;
    try {
      rememberWrite(task.id, request);
    } catch {
      setMessage("再送用の情報をタブに保持できないため保存できません。ブラウザの保存設定を確認してください。");
      return;
    }
    sending.current = true;
    setBusy(true);
    setPending(request);
    setMessage("");
    setFixUrl(null);
    try {
      await writeTask(request);
      rememberWrite(task.id, null);
      setPending(null);
      if (request.op === "add_task") setTitle("");
      else {
        setDraft(null);
        setSaved({ parent: request.args.parent as string | null, version: request.args.version as number });
      }
      setMessage("保存しました");
      onChanged();
    } catch (e) {
      if (e instanceof WriteError && e.confirmed) {
        rememberWrite(task.id, null);
        setPending(null);
        setMessage(e.message);
        setFixUrl(e.url);
        onChanged();
      } else {
        setMessage(
          e instanceof WriteError ? e.message : "保存の結果を確認できません。同じ内容を再送して確認してください。",
        );
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="hierarchy" aria-label="親子の編集">
      <h4>親子の編集</h4>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (editor.conflict || !editor.dirty || !validParent || busy || pending || awaitingRefresh) return;
          void submit({
            op: "set_parent",
            op_id: crypto.randomUUID(),
            actor,
            args: { id: task.id, version: editor.version, parent: editor.parent },
          });
        }}
      >
        <fieldset disabled={busy || pending !== null || awaitingRefresh}>
          <label>
            親タスク
            <select
              value={parent}
              onChange={(e) => setDraft((previous) => selectParent(previous, task, e.target.value || null))}
            >
              <option value="">親なし</option>
              {!validParent && (
                <option value={parent} disabled>
                  選択中の親は候補から外れました。選び直してください
                </option>
              )}
              {candidates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.id} {t.title}（{t.initiative}）
                </option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={!validParent || awaitingRefresh || !editor.dirty || editor.conflict}>
            親を保存
          </button>
          {editor.conflict && draft && !busy && !pending && !awaitingRefresh && (
            <div role="alert">
              <p>
                編集中に更新がありました。下書きは保持しています（最後に確認した版 {editor.version}、現在の版{" "}
                {task.version}）。
              </p>
              <p>最後に確認した親: {draft.originalParent ?? "親なし"}</p>
              <p>現在の親: {task.parent ? `${task.parent} ${idx.get(task.parent)?.title ?? ""}` : "親なし"}</p>
              <button type="button" onClick={() => setDraft(confirmParent(draft, task))}>
                現在の親を確認して下書きを続ける
              </button>{" "}
              <button type="button" onClick={() => setDraft(null)}>
                下書きを破棄して最新の親を使う
              </button>
            </div>
          )}
        </fieldset>
      </form>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit({
            op: "add_task",
            op_id: crypto.randomUUID(),
            actor,
            args: { initiative: task.initiative, title: title.trim(), parent: task.id },
          });
        }}
      >
        <fieldset disabled={busy || pending !== null}>
          <label>
            子タスクのタイトル
            <input required value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <button type="submit" disabled={!title.trim()}>
            子タスクを追加
          </button>
        </fieldset>
      </form>
      {message && <p role="status">{message}</p>}
      {fixUrl && isHttpUrl(fixUrl) && (
        <p>
          <a href={fixUrl} target="_blank" rel="noopener">
            Linear の Issue を開く
          </a>
        </p>
      )}
      {awaitingRefresh && (
        <button type="button" onClick={onChanged}>
          保存後の内容を読み直す
        </button>
      )}
      {pending && !busy && (
        <>
          <p role="status">
            確認待ち: {pending.op === "add_task" ? String(pending.args.title) : "親の付け替え"}
            。同じタブでこのタスクを開けば再送できます。
          </p>
          <button type="button" onClick={() => void submit(pending)}>
            同じ内容を再送
          </button>
          <p>一覧を読み直して保存結果を確認すると、保留を解除できます。追加済みの子は重ねて追加しないでください。</p>
          <button type="button" onClick={onChanged}>
            一覧を読み直す
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              rememberWrite(task.id, null);
              setPending(null);
              setMessage("保留を解除しました");
            }}
          >
            保存結果を確認済み・保留を解除
          </button>
        </>
      )}
      {busy && <p role="status">保存しています…</p>}
    </section>
  );
}
