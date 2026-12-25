import { type ReactNode, useEffect, useState } from "react";
import { linearIssue } from "../../shared/linear";
import type { TaskEvent } from "../../shared/types";
import type { Detail } from "../lib/detail";
import { type Index, isHttpUrl } from "../lib/model";
import { TaskHierarchy } from "./task-hierarchy";
import { PhaseEditor } from "./task-phase";

function Ref({ id, idx }: { id: string; idx: Index }) {
  return (
    <a href={`#task=${id}`} title={idx.get(id)?.title}>
      {id}
    </a>
  );
}

/** タスクの履歴（events）。版が変わる（画面が取り直す）たびに読み直す。 */
function History({ id, version }: { id: string; version: number }) {
  const [events, setEvents] = useState<TaskEvent[] | null>(null);
  const [failed, setFailed] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: version は中で使わないが、変わったら読み直すために入れる
  useEffect(() => {
    let stale = false;
    setFailed(false);
    fetch(`/api/tasks/${encodeURIComponent(id)}/events`, { credentials: "same-origin" })
      .then((r) => (r.ok ? (r.json() as Promise<TaskEvent[]>) : Promise.reject(new Error(String(r.status)))))
      .then((e) => !stale && setEvents(e))
      .catch(() => !stale && setFailed(true));
    return () => {
      stale = true;
    };
  }, [id, version]);
  if (failed) return <p className="note">履歴を読めませんでした</p>;
  if (!events) return <p className="note">履歴を読み込み中…</p>;
  if (!events.length) return <p className="note">履歴はありません</p>;
  return (
    <ul className="history">
      {events.map((e) => (
        <li key={e.id}>
          <time dateTime={e.at}>{new Date(e.at).toLocaleString()}</time> <b>{e.op}</b> {e.actor}
          {e.changed.length ? <span className="n">（{e.changed.join(", ")}）</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** 右から出る詳細。中身は文字として出す（HTML としては解釈しない）。 */
export function TaskDetail({
  detail,
  idx,
  order,
  onSaved,
  onClose,
  actor,
}: {
  detail: Detail;
  idx: Index;
  order: string[];
  onSaved: () => void;
  onClose: () => void;
  actor: string;
}) {
  const t = detail.task;
  const refs = (ids: string[]) => (ids.length ? ids.map((id) => <Ref key={id} id={id} idx={idx} />) : null);
  const h = t.handoff;
  const issue = linearIssue(t);
  const rows: { k: string; v: ReactNode }[] = [
    { k: "状態", v: detail.status },
    { k: "取り組み", v: detail.initiative },
    { k: "工程", v: <PhaseEditor key={t.id} task={t} order={order} onSaved={onSaved} /> },
    { k: "日程", v: detail.span },
    { k: "期限", v: t.due },
    { k: "見積もり", v: t.estimate ? `${t.estimate} 日` : null },
    { k: "完了日", v: t.completed },
    { k: "環境", v: t.environment },
    { k: "止まっている理由", v: t.blocked_reason ? <span className="reason">{t.blocked_reason}</span> : null },
    { k: "親", v: t.parent ? <Ref id={t.parent} idx={idx} /> : null },
    { k: "子", v: refs(detail.children) },
    { k: "依存", v: refs(t.depends_on) },
    { k: "親から引き継ぐ依存", v: refs(detail.inherited) },
    { k: "待たせている", v: refs(detail.blocks) },
    {
      k: "リンク",
      v: t.links.length
        ? t.links.map((u) =>
            isHttpUrl(u) ? (
              <a key={u} href={u} target="_blank" rel="noopener">
                {u}
              </a>
            ) : (
              <span key={u}>{u} </span>
            ),
          )
        : null,
    },
    { k: "担当", v: h?.assignee },
    { k: "引き継ぎ", v: h?.context },
    { k: "次の一手", v: h?.next_step },
    {
      k: "作業の場所",
      v: h?.workspace
        ? `${h.workspace.repo} @ ${h.workspace.branch}${h.workspace.path ? ` (${h.workspace.path})` : ""}`
        : null,
    },
    { k: "メモ", v: t.notes ? <span style={{ whiteSpace: "pre-wrap" }}>{t.notes}</span> : null },
  ];
  return (
    <aside id="detail" aria-label="タスクの詳細">
      <button type="button" className="close" aria-label="閉じる" onClick={onClose}>
        ×
      </button>
      <div className="d-body">
        <h3>
          {t.id} {t.title}
        </h3>
        {issue && (
          <p className="note">
            題名・状態・期限と、Issue どうしの親子・依存は{" "}
            {issue.url ? (
              <a href={issue.url} target="_blank" rel="noopener">
                Linear の {issue.key}
              </a>
            ) : (
              `Linear${issue.key ? ` の ${issue.key}` : ""}`
            )}{" "}
            で変えます。次の同期でここに写ります。
          </p>
        )}
        <dl>
          {rows.map(({ k, v }) =>
            v == null || v === "" ? null : (
              <div key={k} style={{ display: "contents" }}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ),
          )}
        </dl>
        <TaskHierarchy task={t} idx={idx} actor={actor} onChanged={onSaved} />
        <h4>履歴</h4>
        {/* タスクを替えたら作り直す（前のタスクの履歴を、新しいタスクの下に一瞬でも出さない） */}
        <History key={t.id} id={t.id} version={t.version} />
      </div>
    </aside>
  );
}
