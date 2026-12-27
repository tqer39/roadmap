import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Initiative } from "../../shared/types";
import { pendingWrite, rememberWrite, type TaskWrite, WriteError, writeTask } from "../lib/task-write";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader } from "./ui/card";
import "./create-item.css";

const LABELS = { title: "題名", summary: "目的" } as const;
type Field = keyof typeof LABELS;
const FIELDS = Object.keys(LABELS) as Field[];
/** 編集した欄だけが持つ。base は書き始めたときの内容（分からなければ null）で、ほかでの変更と見分ける。 */
type Drafts = Partial<Record<Field, { value: string; base: string | null }>>;

type Props = {
  /** 画面が持つ今の内容。開いている間もほかの変更で新しくなる */
  current: Initiative;
  actor: string;
  onSaved: () => void;
  onClose: () => void;
};

export function InitiativeDialog({ current, actor, onSaved, onClose }: Props) {
  const key = `initiative:${current.id}`;
  const now = (field: Field) => current[field] ?? "";
  const [pending, setPending] = useState<TaskWrite | null>(() => pendingWrite(key));
  const [drafts, setDrafts] = useState<Drafts>(() => {
    const out: Drafts = {};
    for (const field of FIELDS) {
      const value = pending?.args[field];
      // 閉じている間に版が進んでいたら、元の内容は分からない。確かめるまで上書きしない
      if (typeof value === "string")
        out[field] = { value, base: pending?.args.version === current.version ? now(field) : null };
    }
    return out;
  });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const sending = useRef(false);

  const changed = FIELDS.filter((field) => {
    const draft = drafts[field];
    return draft && draft.value.trim() !== now(field);
  });
  const conflicts = changed.filter((field) => drafts[field]?.base !== now(field));
  const stale = conflicts.length > 0 && !pending && !busy;

  const change = (field: Field, value: string) =>
    setDrafts(({ [field]: old, ...rest }) => {
      const base = old ? old.base : now(field);
      // 元に戻した欄は、編集していない欄として扱う
      return value === base ? rest : { ...rest, [field]: { value, base } };
    });
  /** 重なった欄の入力を、今の内容の上に置き直す（keep）か、捨てる。 */
  const settle = (keep: boolean) => {
    const next = { ...drafts };
    for (const field of conflicts) {
      const draft = next[field];
      if (keep && draft) next[field] = { ...draft, base: now(field) };
      else delete next[field];
    }
    setDrafts(next);
    setMessage("");
  };

  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  async function submit(request: TaskWrite) {
    if (sending.current) return;
    try {
      rememberWrite(key, request);
    } catch {
      setMessage("再送用の情報を保持できないため保存できません。ブラウザの保存設定を確認してください。");
      return;
    }
    sending.current = true;
    setBusy(true);
    setPending(request);
    setMessage("");
    try {
      await writeTask(request, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }));
      rememberWrite(key, null);
      onSaved();
      onClose();
    } catch (error) {
      if (error instanceof WriteError && error.confirmed) {
        rememberWrite(key, null);
        setPending(null);
        setMessage(error.message);
        onSaved(); // 版が違ったときに、今の内容を取り直す
      } else {
        setMessage(
          error instanceof WriteError
            ? error.message
            : "保存の結果を確認できません。同じ内容を再送して確認してください。",
        );
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return createPortal(
    <dialog
      ref={dialog}
      className="create-dialog"
      aria-labelledby="initiative-heading"
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <Card className="create-panel">
        <CardHeader>
          <div className="create-heading">
            <h2 id="initiative-heading">取り組みを編集</h2>
            <Button className="create-button" disabled={busy} onClick={onClose}>
              閉じる
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {stale && (
            <div className="create-pending" role="alert">
              <p>開いている間に、ほかで変わりました。入力は残しています。今の内容:</p>
              {conflicts.map((field) => (
                <p key={field}>
                  {LABELS[field]}: {now(field) || "（空）"}
                </p>
              ))}
              <Button className="create-button" onClick={() => settle(true)}>
                入力を続ける
              </Button>{" "}
              <Button className="create-button" onClick={() => settle(false)}>
                入力を捨てる
              </Button>
            </div>
          )}
          <form
            className="create-form"
            aria-busy={busy}
            onSubmit={(event) => {
              event.preventDefault();
              if (pending || stale) return;
              if (drafts.title && !drafts.title.value.trim()) {
                setMessage("題名を空白以外の文字で入力してください。");
                return;
              }
              if (!changed.length) {
                setMessage("変えた所がありません。");
                return;
              }
              const edits = Object.fromEntries(changed.map((field) => [field, drafts[field]?.value.trim()]));
              void submit({
                op: "edit_initiative",
                op_id: crypto.randomUUID(),
                actor,
                args: { id: current.id, version: current.version, ...edits },
              });
            }}
          >
            <fieldset disabled={busy || pending !== null || stale}>
              <label htmlFor="initiative-title">{LABELS.title}</label>
              <input
                id="initiative-title"
                required
                value={drafts.title?.value ?? now("title")}
                onChange={(event) => change("title", event.target.value)}
              />
              <label htmlFor="initiative-summary">{LABELS.summary}</label>
              <textarea
                id="initiative-summary"
                rows={4}
                value={drafts.summary?.value ?? now("summary")}
                onChange={(event) => change("summary", event.target.value)}
              />
              <Button type="submit" className="create-button">
                変更を保存
              </Button>
            </fieldset>
          </form>
          {busy && <p role="status">保存しています…</p>}
          {message && <p role="alert">{message}</p>}
          {pending && !busy && (
            <div className="create-pending">
              <p role="status">前の変更の結果をまだ確認できていません。同じ内容なら、再送しても二重にはなりません。</p>
              <Button className="create-button" onClick={() => void submit(pending)}>
                同じ内容を再送
              </Button>
              <p>カードで結果を確認できたときだけ、保留を解除してください。</p>
              <Button
                className="create-button"
                onClick={() => {
                  rememberWrite(key, null);
                  setPending(null);
                  setMessage("");
                }}
              >
                確認済み・保留を解除
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </dialog>,
    document.body,
  );
}
