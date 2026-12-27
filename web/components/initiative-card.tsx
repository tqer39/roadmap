import type { Task } from "../../shared/types";
import { childrenMap, unmetDeps } from "../../worker/ops/graph";
import { useCompact } from "../hooks/use-compact";
import { type CardModel, MAX_NEST, type PhaseRow as PhaseRowData } from "../lib/card";
import { type Index, leafTasks, STATUS_LABEL, stateOf, taskUrl } from "../lib/model";
import { PhaseTag } from "./task-phase";
import { Button } from "./ui/button";

type Ctx = { idx: Index; kids: Map<string, string[]>; order: string[]; shown: Set<string> };

function PhaseRow({ row }: { row: PhaseRowData | null }) {
  if (!row) return null;
  if (row.none) return <div className="phases none">{row.none}</div>;
  return (
    <div className="phases">
      {row.chips.map((c) =>
        c.kind === "empty" ? (
          <span key={c.phase} className="chip empty">
            <i className={`ph-${c.index}`} />
            {c.phase} –
          </span>
        ) : (
          <span key={c.phase} className={`chip ${c.kind}`}>
            <i className={`ph-${c.index}`} />
            {c.phase} {c.done}/{c.count}
            {c.kind === "cur" && (
              <>
                {" "}
                <b>いま</b>
              </>
            )}
          </span>
        ),
      )}
      {row.unset > 0 && <span className="chip empty">未設定 {row.unset}</span>}
    </div>
  );
}

/** 1 件のタスク。同じカードで開いている子があれば、その下に入れ子で並べる（深さは MAX_NEST で字下げを止める）。 */
function TaskLi({ t, ctx, depth = 0 }: { t: Task; ctx: Ctx; depth?: number }) {
  const { idx, kids, order, shown } = ctx;
  const url = taskUrl(t);
  const st = stateOf(t, idx);
  const deps = st === "stuck" ? unmetDeps(t, idx) : [];
  const sub = (kids.get(t.id) ?? []).filter((k) => shown.has(k));
  const hasKids = (kids.get(t.id) ?? []).length > 0;
  const ls = hasKids ? leafTasks(t.id, idx, kids) : [];
  const head = `子 ${ls.filter((x) => x.status === "done").length}/${ls.length} 完了`;
  return (
    <li className={`task s-${st}`}>
      <a className="tid" href={`#task=${t.id}`} title="詳細">
        <code>{t.id}</code>
      </a>
      <span className="st">{STATUS_LABEL[t.status]}</span>
      <PhaseTag phase={t.phase} order={order} />{" "}
      {url ? (
        <a href={url} target="_blank" rel="noopener">
          {t.title}
        </a>
      ) : (
        t.title
      )}
      {st === "stuck" && (t.blocked_reason || deps.length > 0) && (
        <div className="reason">
          {t.blocked_reason}
          {t.blocked_reason && deps.length > 0 && " / "}
          {deps.length > 0 && (
            <>
              依存待ち:{" "}
              {deps.map((d, i) => (
                <span key={d}>
                  {i > 0 && ", "}
                  <code>{d}</code>
                </span>
              ))}
            </>
          )}
        </div>
      )}
      {hasKids &&
        (sub.length ? (
          <details className={`kids${depth >= MAX_NEST ? " deep" : ""}`} open>
            <summary>{head}</summary>
            <ul>
              {sub.map((k) => (
                <TaskLi key={k} t={idx.get(k) as Task} ctx={ctx} depth={depth + 1} />
              ))}
            </ul>
          </details>
        ) : (
          <div className="kids">{head}</div>
        ))}
    </li>
  );
}

function Section({
  model,
  kind,
  label,
  limit,
  ctx,
  folded,
}: {
  model: CardModel;
  kind: "running" | "ready" | "stuck";
  label: string;
  limit?: number;
  ctx: Ctx;
  /** スマホ: 件数だけにたたむ。取り組みを続けて眺められる長さにするため */
  folded?: boolean;
}) {
  const items = model.groups[kind];
  if (!items.length) return null;
  if (folded)
    return (
      <details className={`grp g-${kind}`}>
        <summary>
          <h4>
            {label} <span className="n">{items.length}</span>
          </h4>
        </summary>
        <ul>
          {items.map((t) => (
            <TaskLi key={t.id} t={t} ctx={ctx} />
          ))}
        </ul>
      </details>
    );
  const head = limit ? items.slice(0, limit) : items;
  const rest = limit ? items.slice(limit) : [];
  return (
    <section className={`grp g-${kind}`}>
      <h4>
        {label} <span className="n">{items.length}</span>
      </h4>
      <ul>
        {head.map((t) => (
          <TaskLi key={t.id} t={t} ctx={ctx} />
        ))}
      </ul>
      {rest.length > 0 && (
        <details className="more">
          <summary>ほか {rest.length} 件</summary>
          <ul>
            {rest.map((t) => (
              <TaskLi key={t.id} t={t} ctx={ctx} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export function InitiativeCard({
  model,
  idx,
  order,
  onAddTask,
  onEdit,
  filter = "all",
}: {
  model: CardModel;
  idx: Index;
  order: string[];
  onAddTask?: () => void;
  /** 題名と目的の編集。書く権限が無ければ渡さない */
  onEdit?: () => void;
  /** 選んでいる絞り込み。スマホでも、絞り込んだ欄はたたまない */
  filter?: string;
}) {
  const compact = useCompact();
  const { initiative: ini, done, total, pct } = model;
  const ctx: Ctx = { idx, kids: childrenMap(idx), order, shown: model.shown };
  const meta = [ini.environment, ini.target].filter(Boolean).join(" · ");
  return (
    <article className="card" data-status={ini.status}>
      <header>
        <h3>{ini.title}</h3>
        <span className={`badge b-${ini.status}`}>{ini.status}</span>
        {onEdit && (
          <Button className="create-button" onClick={onEdit} aria-label={`${ini.title}の題名と目的を編集`}>
            編集
          </Button>
        )}
      </header>
      <p className="summary">{ini.summary ?? ""}</p>
      <div className="progress" title={`${done}/${total} 完了`}>
        <div style={{ width: `${pct}%` }} />
      </div>
      <div className="pmeta">
        <span>
          {done}/{total} 完了（{pct}%）
        </span>
        <span>{meta}</span>
      </div>
      <PhaseRow row={model.phases} />
      <Section model={model} kind="running" label="いま動いている" limit={compact ? 3 : 6} ctx={ctx} />
      <Section
        model={model}
        kind="ready"
        label="次にやること"
        limit={3}
        ctx={ctx}
        folded={compact && filter !== "ready"}
      />
      <Section model={model} kind="stuck" label="止まっている" ctx={ctx} folded={compact && filter !== "stuck"} />
      {model.groups.idle.length > 0 && (
        <details className="grp g-idle">
          <summary>Backlog など {model.groups.idle.length} 件</summary>
          <ul>
            {model.groups.idle.map((t) => (
              <TaskLi key={t.id} t={t} ctx={ctx} />
            ))}
          </ul>
        </details>
      )}
      {model.openCount === 0 && <p className="empty">開いているタスクはありません</p>}
      {onAddTask && (
        <Button className="create-button" onClick={onAddTask} aria-label={`${ini.title}にタスクを追加`}>
          タスクを追加
        </Button>
      )}
    </article>
  );
}
