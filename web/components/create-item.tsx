import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { pendingWrite, rememberWrite, type TaskWrite, WriteError, writeTask } from "../lib/task-write";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader } from "./ui/card";
import { ZoomControls } from "./zoom-controls";
import "./create-item.css";

export type CreateTarget = { kind: "initiative" } | { kind: "task"; id: string; title: string };

function savedDraft(key: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "{}");
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v === "string"));
  } catch {
    /* 保存が使えない場合も入力はできる。送信前の保持検査で止める。 */
  }
  return {};
}

/** 日本語などを勝手な読みへ変換せず、ASCII の題名だけから候補を出す。 */
export function suggestSlug(title: string): string {
  if (!/^[\x20-\x7e]*$/.test(title)) return "";
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

type CreateProps = {
  target: CreateTarget;
  actor: string;
  phases: string[];
  zoomIndex: number;
  onZoom: (delta: -1 | 1) => void;
  onSaved: () => void;
  onClose: () => void;
};

/** 旧ログイン名の保持情報を移し替えると、同じ名前の別人へ引き継ぐので削除だけ行う。 */
function discardLegacyCreation() {
  let discarded = false;
  for (let index = sessionStorage.length - 1; index >= 0; index--) {
    const key = sessionStorage.key(index);
    if (key && (key.startsWith("roadmap:create:") || key.startsWith("roadmap:hierarchy:create:"))) {
      sessionStorage.removeItem(key);
      discarded = true;
    }
  }
  return discarded;
}

export function CreateItem(props: CreateProps) {
  const [identity, setIdentity] = useState<{ userId: number; login: string } | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const loadingDialog = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef(document.activeElement);
  const identityReady = useRef(false);
  const discardedLegacy = useRef(false);
  const confirmationMessage = useRef<HTMLParagraphElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt は確認失敗後の手動再取得。
  useEffect(() => {
    let stale = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    setError("");
    async function load() {
      try {
        discardedLegacy.current = discardLegacyCreation() || discardedLegacy.current;
        const response = await fetch("/api/session", { credentials: "same-origin", signal: controller.signal });
        if (!response.ok) throw new Error();
        const session = await response.json();
        if (!Number.isSafeInteger(session.userId) || session.userId < 0 || typeof session.login !== "string") {
          throw new Error();
        }
        if (!stale) {
          identityReady.current = true;
          setIdentity({ userId: session.userId, login: session.login });
        }
      } catch {
        if (!stale)
          setError(
            "利用者の確認または旧保存情報の削除ができません。サインインとブラウザの保存設定を確認してください。",
          );
      } finally {
        clearTimeout(timer);
      }
    }
    void load();
    return () => {
      stale = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [attempt]);
  useEffect(() => {
    if (identity) return;
    const element = loadingDialog.current;
    element?.showModal();
    return () => {
      element?.close();
      if (!identityReady.current && returnFocus.current instanceof HTMLElement && returnFocus.current.isConnected) {
        returnFocus.current.focus();
      }
    };
  }, [identity]);
  if (identity)
    return (
      <CreateForm
        {...props}
        key={identity.userId}
        actor={identity.login}
        userId={identity.userId}
        returnFocus={returnFocus.current}
        discardedLegacy={discardedLegacy.current}
      />
    );
  return createPortal(
    <dialog
      ref={loadingDialog}
      className="create-dialog"
      aria-label="追加する利用者の確認"
      onClose={() => {
        if (loadingDialog.current && !loadingDialog.current.open) props.onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
    >
      <Card>
        <CardContent>
          <p ref={confirmationMessage} tabIndex={-1} role={error ? "alert" : "status"}>
            {error || "利用者を確認しています…"}
          </p>
          <Button
            disabled={!error}
            onClick={() => {
              confirmationMessage.current?.focus();
              setAttempt((value) => value + 1);
            }}
          >
            再確認
          </Button>
          <p>
            <a href="/login">サインインを確認する</a>
          </p>
          <Button onClick={props.onClose}>閉じる</Button>
        </CardContent>
      </Card>
    </dialog>,
    document.body,
  );
}

function CreateForm({
  target,
  actor,
  phases,
  zoomIndex,
  onZoom,
  onSaved,
  onClose,
  userId,
  returnFocus,
  discardedLegacy,
}: CreateProps & { userId: number; returnFocus: Element | null; discardedLegacy: boolean }) {
  const key = `create-v2:${userId}:${target.kind}:${target.kind === "task" ? target.id : "new"}`;
  const draftKey = `roadmap:${key}:draft`;
  const [draft] = useState(() => savedDraft(draftKey));
  const [pending, setPending] = useState<TaskWrite | null>(() => {
    const request = pendingWrite(key);
    return request?.userId === userId ? request : null;
  });
  const initial = (field: string) =>
    typeof pending?.args[field] === "string" ? (pending.args[field] as string) : (draft[field] ?? "");
  const [title, setTitle] = useState(() => initial("title"));
  const [summary, setSummary] = useState(() => initial("summary"));
  const [slug, setSlug] = useState(() => initial("id"));
  const [phase, setPhase] = useState(() => initial("phase"));
  const [slugEdited, setSlugEdited] = useState(draft.slugEdited === "true" || pending !== null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const saved = useRef(false);
  const heading = target.kind === "initiative" ? "取り組みを追加" : `「${target.title}」にタスクを追加`;

  useEffect(() => {
    try {
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({ title, summary, id: slug, phase, slugEdited: String(slugEdited) }),
      );
    } catch {
      /* 送信前に再送用の保持を必ず検査する。 */
    }
  }, [draftKey, title, summary, slug, phase, slugEdited]);

  useEffect(() => {
    const element = dialog.current;
    const previous = returnFocus;
    element?.showModal();
    first.current?.focus();
    return () => {
      element?.close();
      if (!saved.current && previous instanceof HTMLElement && previous.isConnected) previous.focus();
      else document.getElementById("add-initiative")?.focus();
    };
  }, [returnFocus]);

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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      await writeTask(request, (url, init) => fetch(url, { ...init, signal: controller.signal }));
      rememberWrite(key, null);
      try {
        sessionStorage.removeItem(draftKey);
      } catch {
        /* 再送情報は Hub が二重適用を防ぐ。 */
      }
      setPending(null);
      saved.current = true;
      onSaved();
      onClose();
    } catch (error) {
      if (error instanceof WriteError && error.confirmed) {
        rememberWrite(key, null);
        setPending(null);
        setMessage(error.message);
      } else {
        setMessage(
          error instanceof WriteError
            ? error.message
            : "保存の結果を確認できません。同じ内容を再送して確認してください。",
        );
      }
    } finally {
      clearTimeout(timer);
      sending.current = false;
      setBusy(false);
    }
  }

  return createPortal(
    <dialog
      ref={dialog}
      className="create-dialog"
      aria-labelledby="create-heading"
      onClose={() => {
        if (dialog.current && !dialog.current.open) onClose();
      }}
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
            <h2 id="create-heading">{heading}</h2>
            <Button className="create-button" disabled={busy} onClick={onClose}>
              閉じる
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <ZoomControls index={zoomIndex} onStep={onZoom} />
          {discardedLegacy && (
            <p role="status">
              旧形式の保存情報を削除しました。前の追加が保存済みかボードで確認してから、新しく追加してください。
            </p>
          )}
          <form
            className="create-form"
            aria-busy={busy}
            onSubmit={(event) => {
              event.preventDefault();
              if (busy || pending) return;
              if (
                !title.trim() ||
                (target.kind === "initiative" && (!summary.trim() || !/^[a-z0-9][a-z0-9-]*$/.test(slug)))
              ) {
                setMessage(
                  target.kind === "task"
                    ? "題名を空白以外の文字で入力してください。"
                    : "題名と目的、英小文字・数字・ハイフンの ID を確認してください。",
                );
                return;
              }
              void submit({
                op: target.kind === "initiative" ? "add_initiative" : "add_task",
                op_id: crypto.randomUUID(),
                actor,
                userId,
                args:
                  target.kind === "initiative"
                    ? { id: slug, title: title.trim(), summary: summary.trim() }
                    : { initiative: target.id, title: title.trim(), ...(phase ? { phase } : {}) },
              });
            }}
          >
            <fieldset disabled={busy || pending !== null}>
              <label htmlFor="create-title">題名（必須）</label>
              <input
                id="create-title"
                ref={first}
                required
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  if (!slugEdited) setSlug(suggestSlug(event.target.value));
                }}
              />
              {target.kind === "initiative" ? (
                <>
                  <label htmlFor="create-summary">目的（必須）</label>
                  <textarea
                    id="create-summary"
                    required
                    rows={3}
                    value={summary}
                    onChange={(event) => setSummary(event.target.value)}
                  />
                  <label htmlFor="create-slug">ID（必須）</label>
                  <input
                    id="create-slug"
                    required
                    pattern={"[a-z0-9][a-z0-9\\-]*"}
                    value={slug}
                    aria-describedby="create-slug-help"
                    onChange={(event) => {
                      setSlugEdited(true);
                      setSlug(event.target.value);
                    }}
                  />
                  <p id="create-slug-help">
                    英小文字・数字・ハイフンで入力します。英語の題名からは候補を出します。日本語の題名では自分で入力してください。
                    作成後は ID・題名・目的を変更する操作がありません。保存前に確認してください。
                  </p>
                </>
              ) : (
                <>
                  <label htmlFor="create-phase">工程（任意）</label>
                  <select id="create-phase" value={phase} onChange={(event) => setPhase(event.target.value)}>
                    <option value="">未設定</option>
                    {phases.map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </>
              )}
              <Button type="submit" className="create-button">
                追加する
              </Button>
            </fieldset>
          </form>
          {busy && <p role="status">保存しています…</p>}
          {message && <p role="alert">{message}</p>}
          {pending && !busy && (
            <div className="create-pending">
              <p role="status">
                入力と再送用の情報をこのタブに保持しています。閉じても、同じ追加画面から再送できます。
              </p>
              <Button className="create-button" onClick={() => void submit(pending)}>
                同じ内容を再送
              </Button>
              <p>
                <a href="/login">サインインを確認する</a>
              </p>
              <p>
                保存結果をボードで確認できた場合だけ保留を解除してください。未確認のまま新しく送ると二重に作成するおそれがあります。
              </p>
              <Button
                className="create-button"
                onClick={() => {
                  rememberWrite(key, null);
                  setPending(null);
                  setMessage("保留を解除しました。入力を確認してから保存してください。");
                }}
              >
                保存結果を確認済み・保留を解除
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </dialog>,
    document.body,
  );
}
