import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Initiative, Milestone } from "../../shared/types";
import { pendingWrite, rememberWrite, type TaskWrite, WriteError, writeTask } from "../lib/task-write";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader } from "./ui/card";
import "./create-item.css";

type Props = {
  /** 開いたときの内容。null なら追加 */
  milestone: Milestone | null;
  /** 画面が持つ今の内容。消されていれば null */
  current: Milestone | null;
  initiatives: Initiative[];
  /** 追加のときに最初に選んでおく取り組み */
  initiative: string;
  actor: string;
  onSaved: () => void;
  onClose: () => void;
};

const VERBS: Partial<Record<TaskWrite["op"], string>> = {
  add_milestone: "追加",
  edit_milestone: "変更",
  remove_milestone: "削除",
};

export function MilestoneDialog({
  milestone: opened,
  current,
  initiatives,
  initiative,
  actor,
  onSaved,
  onClose,
}: Props) {
  // 入力の元にした版。ほかで変わっても、利用者が今の内容を確かめるまでは進めない（黙って上書きしない）
  const [milestone, setMilestone] = useState(opened);
  const key = `milestone:${milestone?.id ?? "new"}`;
  const [pending, setPending] = useState<TaskWrite | null>(() => pendingWrite(key));
  const initial = (field: "initiative" | "name" | "date", fallback: string) =>
    typeof pending?.args[field] === "string" ? (pending.args[field] as string) : fallback;
  const [slug, setSlug] = useState(() => initial("initiative", milestone?.initiative ?? initiative));
  const [name, setName] = useState(() => initial("name", milestone?.name ?? ""));
  const [date, setDate] = useState(() => initial("date", milestone?.date ?? ""));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const sending = useRef(false);
  const removed = milestone !== null && current === null;
  const conflict = milestone !== null && current !== null && current.version > milestone.version;
  const stale = (removed || conflict) && !pending && !busy;
  const titleOf = (id: string) => initiatives.find((i) => i.id === id)?.title ?? id;
  const rebase = (latest: Milestone, discard: boolean) => {
    setMilestone(latest);
    setConfirming(false);
    setMessage("");
    if (!discard) return;
    setSlug(latest.initiative);
    setName(latest.name);
    setDate(latest.date);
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
        onSaved(); // 版が違ったときに、後ろの図を今の内容にする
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
  const send = (op: TaskWrite["op"], args: TaskWrite["args"]) =>
    submit({ op, op_id: crypto.randomUUID(), actor, args });

  return createPortal(
    <dialog
      ref={dialog}
      className="create-dialog"
      aria-labelledby="milestone-heading"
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
            <h2 id="milestone-heading">{milestone ? `${milestone.id} を変更` : "マイルストーンを追加"}</h2>
            <Button className="create-button" disabled={busy} onClick={onClose}>
              閉じる
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {stale && (
            <div className="create-pending" role="alert">
              {conflict && current ? (
                <>
                  <p>開いている間に、ほかで変わりました。入力は残しています。今の内容:</p>
                  <p>
                    {current.name}（{current.date}、{titleOf(current.initiative)}）
                  </p>
                  <Button className="create-button" onClick={() => rebase(current, false)}>
                    入力を続ける
                  </Button>{" "}
                  <Button className="create-button" onClick={() => rebase(current, true)}>
                    入力を捨てる
                  </Button>
                </>
              ) : (
                <p>開いている間に、ほかで消されました。閉じてください。</p>
              )}
            </div>
          )}
          <form
            className="create-form"
            aria-busy={busy}
            onSubmit={(event) => {
              event.preventDefault();
              if (pending || stale) return;
              if (!name.trim()) {
                setMessage("名前を空白以外の文字で入力してください。");
                return;
              }
              const args = { initiative: slug, name: name.trim(), date };
              void (milestone
                ? send("edit_milestone", { id: milestone.id, version: milestone.version, ...args })
                : send("add_milestone", args));
            }}
          >
            <fieldset disabled={busy || pending !== null || stale}>
              <label htmlFor="milestone-name">名前</label>
              <input id="milestone-name" required value={name} onChange={(e) => setName(e.target.value)} />
              <label htmlFor="milestone-date">日付</label>
              <input
                id="milestone-date"
                type="date"
                required
                min="2000-01-01"
                max="2099-12-31"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
              <label htmlFor="milestone-initiative">取り組み</label>
              <select id="milestone-initiative" value={slug} onChange={(e) => setSlug(e.target.value)}>
                {initiatives.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.title}
                  </option>
                ))}
              </select>
              <Button type="submit" className="create-button">
                {milestone ? "変更を保存" : "追加する"}
              </Button>
              {milestone &&
                (confirming ? (
                  <div className="create-pending">
                    <p role="alert">「{milestone.name}」を消します。画面からは元に戻せません。</p>
                    <Button
                      className="create-button"
                      onClick={() => void send("remove_milestone", { id: milestone.id, version: milestone.version })}
                    >
                      消す
                    </Button>{" "}
                    <Button className="create-button" onClick={() => setConfirming(false)}>
                      やめる
                    </Button>
                  </div>
                ) : (
                  <Button className="create-button" onClick={() => setConfirming(true)}>
                    このマイルストーンを消す
                  </Button>
                ))}
            </fieldset>
          </form>
          {busy && <p role="status">保存しています…</p>}
          {message && <p role="alert">{message}</p>}
          {pending && !busy && (
            <div className="create-pending">
              <p role="status">
                前の{VERBS[pending.op]}の結果をまだ確認できていません。同じ内容なら、再送しても二重にはなりません。
              </p>
              <Button className="create-button" onClick={() => void submit(pending)}>
                同じ内容を再送
              </Button>
              <p>ガントで結果を確認できたときだけ、保留を解除してください。</p>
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
