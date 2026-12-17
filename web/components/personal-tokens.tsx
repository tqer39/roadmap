import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  canManageTokens,
  type PersonalToken,
  type Session,
  TokenRequestError,
  tokenMutation,
  tokenRequest,
} from "../lib/tokens";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader } from "./ui/card";
import { ZoomControls } from "./zoom-controls";
import "./personal-tokens.css";

const date = (value: string) => new Date(value).toLocaleString("ja-JP");
const scopeLabel = (scope: PersonalToken["scope"]) => (scope === "write" ? "読み書き" : "読むだけ");

type ZoomProps = { zoomIndex: number; onZoom: (delta: -1 | 1) => void };

export function PersonalTokens({ zoomIndex, onZoom }: ZoomProps) {
  const [allowed, setAllowed] = useState(false);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [sessionError, setSessionError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) trigger.current?.focus();
  }, [open]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt は手動の再取得のきっかけ。
  useEffect(() => {
    let stale = false;
    setSessionError(false);
    tokenRequest<Session>("/api/session")
      .then((s) => !stale && setAllowed(canManageTokens(s)))
      .catch(() => !stale && setSessionError(true));
    return () => {
      stale = true;
    };
  }, [attempt]);
  if (sessionError)
    return (
      <p role="status">
        サインイン情報を確認できませんでした。
        <Button className="token-button" onClick={() => setAttempt((value) => value + 1)}>
          サインイン情報を再確認
        </Button>
      </p>
    );
  if (!allowed) return null;
  return (
    <>
      <Button ref={trigger} className="token-button" onClick={() => setOpen(true)}>
        個人用トークン
      </Button>
      {open &&
        createPortal(
          <TokenDialog zoomIndex={zoomIndex} onZoom={onZoom} onClose={() => setOpen(false)} />,
          document.body,
        )}
    </>
  );
}

function TokenDialog({ onClose, zoomIndex, onZoom }: ZoomProps & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef(new AbortController());
  const valueField = useRef<HTMLTextAreaElement>(null);
  const cancelRevoke = useRef<HTMLButtonElement>(null);
  const [tokens, setTokens] = useState<PersonalToken[] | null>(null);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<PersonalToken["scope"]>("read");
  const [issued, setIssued] = useState<{ id: number; token: string } | null>(null);
  const [confirming, setConfirming] = useState<PersonalToken | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [copied, setCopied] = useState(false);
  const listVersion = useRef(0);
  async function reload(signal = controller.current.signal) {
    const version = ++listVersion.current;
    const list = await tokenRequest<PersonalToken[]>("/api/tokens", { signal });
    if (!signal.aborted && version === listVersion.current) {
      setTokens(list);
      setConfirming((current) =>
        current && list.some((token) => token.id === current.id && !token.revoked_at) ? current : null,
      );
    }
  }
  // パネルを閉じたら値を持つコンポーネントごと破棄し、遅れて届いた応答も採用しない。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 初回だけ開いて一覧を取得する。
  useEffect(() => {
    const current = new AbortController();
    controller.current = current;
    const signal = current.signal;
    dialog.current?.showModal();
    void reload(signal).catch(() => !signal.aborted && setMessage("一覧を読み込めませんでした。読み直してください。"));
    const discard = () => {
      current.abort();
      setIssued(null);
      onClose();
    };
    window.addEventListener("pagehide", discard);
    return () => {
      current.abort();
      window.removeEventListener("pagehide", discard);
    };
  }, []);
  useEffect(() => {
    if (issued) valueField.current?.focus();
  }, [issued]);
  useEffect(() => {
    if (confirming) cancelRevoke.current?.focus();
  }, [confirming]);

  async function issue(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const signal = controller.current.signal;
    setBusy(true);
    setMessage("");
    setCopied(false);
    setIssued(null);
    try {
      const value = await tokenMutation<{ id: number; token: string }>("/api/tokens", "POST", signal, { name, scope });
      if (signal.aborted) return;
      setIssued({ id: value.id, token: value.token });
      setName("");
      await reload().catch(
        () => !signal.aborted && setMessage("発行しました。一覧の更新に失敗したため、一覧を読み直してください。"),
      );
    } catch (error) {
      if (!signal.aborted)
        setMessage(
          error instanceof TokenRequestError && error.status && error.status < 500
            ? error.message
            : "発行を確認できませんでした。一覧を読み直し、不要なトークンを失効してください。発行は自動で再送されません。",
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function revoke() {
    if (!confirming || busy) return;
    const signal = controller.current.signal;
    setBusy(true);
    setMessage("");
    try {
      await tokenMutation(`/api/tokens/${confirming.id}`, "DELETE", signal);
      if (signal.aborted) return;
      if (issued?.id === confirming.id) setIssued(null);
      setConfirming(null);
      await reload().catch(
        () => !signal.aborted && setMessage("失効しました。一覧の更新に失敗したため、一覧を読み直してください。"),
      );
    } catch (error) {
      if (!signal.aborted)
        setMessage(
          error instanceof TokenRequestError && error.status && error.status < 500
            ? error.message
            : "失効を確認できませんでした。一覧を読み直してください。",
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="token-dialog"
      aria-labelledby="token-title"
      onClose={onClose}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
    >
      <Card>
        <CardHeader>
          <div className="token-heading">
            <h2 id="token-title">個人用トークン</h2>
            <Button className="token-button" onClick={onClose} disabled={busy}>
              閉じる
            </Button>
          </div>
          <p>CLI で使うトークンを発行します。値は発行直後のこの画面でだけ表示します。</p>
          <ZoomControls index={zoomIndex} onStep={onZoom} />
        </CardHeader>
        <CardContent>
          <form onSubmit={issue} className="token-form">
            <label htmlFor="token-name">名前</label>
            <input
              id="token-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              pattern="[A-Za-z0-9_.\-]{1,40}"
              maxLength={40}
              autoComplete="off"
              aria-describedby="token-name-help"
              disabled={busy}
            />
            <p id="token-name-help">英数字・ピリオド・アンダースコア・ハイフンで 1〜40 字。</p>
            <label htmlFor="token-scope">権限</label>
            <select
              id="token-scope"
              value={scope}
              onChange={(e) => setScope(e.target.value as PersonalToken["scope"])}
              disabled={busy}
            >
              <option value="read">読むだけ</option>
              <option value="write">読み書き</option>
            </select>
            <Button type="submit" className="token-button" disabled={busy || issued !== null}>
              {busy ? "処理中…" : "発行する"}
            </Button>
          </form>
          {issued && (
            <section className="token-issued" aria-labelledby="issued-title">
              <h3 id="issued-title">発行しました</h3>
              <p>今コピーしてキーチェーンへ登録してください。閉じると再表示できません。</p>
              <label htmlFor="issued-token">トークンの値</label>
              <textarea
                ref={valueField}
                id="issued-token"
                readOnly
                value={issued.token}
                autoComplete="off"
                spellCheck={false}
              />
              <div className="token-actions">
                <Button
                  className="token-button"
                  onClick={async () => {
                    const signal = controller.current.signal;
                    try {
                      await navigator.clipboard.writeText(issued.token);
                      if (!signal.aborted) setCopied(true);
                    } catch {
                      if (!signal.aborted) setMessage("コピーできませんでした。値を選択してコピーしてください。");
                    }
                  }}
                >
                  値をコピー
                </Button>
                <Button
                  className="token-button"
                  onClick={() => {
                    setIssued(null);
                    setCopied(false);
                  }}
                >
                  値の表示を終了
                </Button>
              </div>
              <p role="status">{copied ? "コピーしました。登録後はクリップボードの値も消してください。" : ""}</p>
            </section>
          )}
          <p role="alert">{message}</p>
          <div className="token-heading">
            <h3>発行済み</h3>
            <Button
              className="token-button"
              disabled={busy}
              onClick={() => {
                setMessage("");
                const signal = controller.current.signal;
                void reload(signal).catch(() => !signal.aborted && setMessage("一覧を読み込めませんでした。"));
              }}
            >
              一覧を読み直す
            </Button>
          </div>
          {tokens === null ? (
            <p>読み込み中…</p>
          ) : tokens.length === 0 ? (
            <p>トークンはありません。</p>
          ) : (
            <ul className="token-list">
              {tokens.map((t) => (
                <li key={t.id}>
                  <h4>{t.name}</h4>
                  <dl>
                    <dt>識別番号</dt>
                    <dd>{t.id}</dd>
                    <dt>権限</dt>
                    <dd>{scopeLabel(t.scope)}</dd>
                    <dt>発行者</dt>
                    <dd>{t.login}</dd>
                    <dt>作成日時</dt>
                    <dd>
                      <time dateTime={t.created_at}>{date(t.created_at)}</time>
                    </dd>
                    <dt>状態</dt>
                    <dd>{t.revoked_at ? `失効済み（${date(t.revoked_at)}）` : "有効"}</dd>
                  </dl>
                  {!t.revoked_at && (
                    <Button
                      className="token-button"
                      disabled={busy}
                      onClick={() => setConfirming(t)}
                      aria-label={`${t.name}（ID ${t.id}）を失効`}
                    >
                      失効
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {confirming && (
            <section className="token-confirm" aria-labelledby="revoke-title">
              <h3 id="revoke-title">「{confirming.name}」を失効しますか？</h3>
              <p>
                ID {confirming.id}・{scopeLabel(confirming.scope)}・作成 {date(confirming.created_at)}
              </p>
              <p>このトークンを使っている CLI は接続できなくなります。元には戻せません。</p>
              <div className="token-actions">
                <Button className="token-button" disabled={busy} onClick={() => void revoke()}>
                  失効する
                </Button>
                <Button ref={cancelRevoke} className="token-button" disabled={busy} onClick={() => setConfirming(null)}>
                  キャンセル
                </Button>
              </div>
            </section>
          )}
        </CardContent>
      </Card>
    </dialog>
  );
}
