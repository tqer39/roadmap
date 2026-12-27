import { useEffect, useMemo, useState } from "react";
import { CreateItem, type CreateTarget } from "./components/create-item";
import { DepGraphSection } from "./components/dep-graph";
import { GanttSection } from "./components/gantt";
import { InitiativeCard } from "./components/initiative-card";
import { InitiativeDialog } from "./components/initiative-dialog";
import { PersonalTokens } from "./components/personal-tokens";
import { StartViewToggle } from "./components/start-view-toggle";
import { TaskDetail } from "./components/task-detail";
import { Button } from "./components/ui/button";
import { ZoomControls } from "./components/zoom-controls";
import { useBoard } from "./hooks/use-board";
import { useTaskHash } from "./hooks/use-task-hash";
import { useZoom } from "./hooks/use-zoom";
import { cardModel, isActive, sortInitiatives, stats } from "./lib/card";
import { isoToDay } from "./lib/dates";
import { detailOf } from "./lib/detail";
import { buildIndex } from "./lib/model";
import { schedule } from "./lib/schedule";
import { readStartView, type View } from "./lib/start-view";

const FILTERS = [
  ["all", "すべて"],
  ["running", "いま動いている"],
  ["stuck", "止まっている"],
  ["ready", "次にできる"],
] as const;
// 上端に貼り付く帯の高さを、その下に貼り付くガントの目盛りの位置へ渡す。帯は幅と文字サイズで折り返す。
export function trackFiltersHeight(nav: HTMLElement | null) {
  if (!nav) return;
  const root = document.documentElement.style;
  // offsetHeight は整数に丸めて目盛りが帯へわずかに潜るため、小数の境界の大きさを使う。
  const observer = new ResizeObserver(([entry]) =>
    root.setProperty("--filters-h", `${entry.borderBoxSize[0].blockSize}px`),
  );
  observer.observe(nav);
  return () => {
    observer.disconnect();
    root.removeProperty("--filters-h");
  };
}

const VIEWS: [View, string][] = [
  ["cards", "カード"],
  ["gantt", "ガント"],
];

function SignIn() {
  return (
    <main style={{ padding: 24 }}>
      <h1>Roadmap</h1>
      <p>
        <a className="sign-in" href={`/login?next=${encodeURIComponent(location.pathname)}`}>
          GitHub でサインイン
        </a>
      </p>
    </main>
  );
}

export function App() {
  const { board, loadedAt, error, signedOut, live, refresh } = useBoard();
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("all");
  const [view, setView] = useState<View>(readStartView);
  const [zi, zoom] = useZoom();
  const [taskId, closeDetail] = useTaskHash();
  const [creation, setCreation] = useState<CreateTarget | null>(null);
  const [created, setCreated] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  useEffect(() => {
    if (creation) setCreated("");
  }, [creation]);

  // 絞り込みと表示の切り替えは、元の CSS（body[data-filter] など）がそのまま効くよう body に持たせる
  useEffect(() => {
    document.body.dataset.filter = filter;
    document.body.dataset.view = view;
  }, [filter, view]);

  const idx = useMemo(() => buildIndex(board?.tasks ?? []), [board]);
  // 今日はサーバーの時間帯のもの（ブラウザの日付は使わない）
  const base = board ? isoToDay(board.today) : 0;
  const slots = useMemo(() => schedule(idx, base), [idx, base]);
  const inis = board?.initiatives ?? [];
  const active = useMemo(() => sortInitiatives(inis.filter(isActive), idx), [inis, idx]);
  const finished = useMemo(() => inis.filter((i) => !isActive(i)).sort((a, b) => (a.id < b.id ? -1 : 1)), [inis]);
  const titleOf = useMemo(() => {
    const m = new Map(inis.map((i) => [i.id, i.title]));
    return (slug: string) => m.get(slug) ?? slug;
  }, [inis]);

  if (signedOut) return <SignIn />;
  if (!board) {
    return (
      <main style={{ padding: 24 }}>
        <h1>Roadmap</h1>
        {error ? <p className="load-err">読み込めませんでした: {error}</p> : <p className="note">読み込み中…</p>}
      </main>
    );
  }

  const order = board.phases;
  const s = stats(inis, idx);
  const model = (i: (typeof inis)[number]) =>
    cardModel(
      i,
      [...idx.values()].filter((t) => t.initiative === i.id),
      idx,
      order,
    );
  const detail = taskId ? detailOf(taskId, idx, slots, inis) : null;
  const editing = inis.find((i) => i.id === editingId);
  const statItems: [number, string][] = [
    [s.active, "進めている取り組み"],
    [s.running, "いま動いている"],
    [s.stuck, "止まっている"],
    [s.ready, "次にできる"],
    [s.open, "開いているタスク"],
  ];

  return (
    <>
      <ZoomControls index={zi} onStep={zoom} />
      <div id="scaled">
        <header className="top">
          <h1>Roadmap</h1>
          <Button id="add-initiative" className="create-button" onClick={() => setCreation({ kind: "initiative" })}>
            取り組みを追加
          </Button>
          <PersonalTokens zoomIndex={zi} onZoom={zoom} />
          <div className="gen">
            読み込み {loadedAt?.toLocaleTimeString("ja-JP")}・{board.me}
            {live === "open" ? "・ライブ接続中" : "・再接続しています"}
          </div>
          {error && <div className="load-err">取り直せませんでした: {error}</div>}
          {created && <p role="status">{created}</p>}
          <div className="stats">
            {statItems.map(([v, label]) => (
              <div className="stat" key={label}>
                <b>{v}</b>
                {label}
              </div>
            ))}
          </div>
        </header>
        <nav className="filters" ref={trackFiltersHeight}>
          <span className="views">
            {VIEWS.map(([v, label]) => (
              <button type="button" key={v} aria-pressed={view === v} onClick={() => setView(v)}>
                {label}
              </button>
            ))}
            <StartViewToggle />
          </span>
          <span className="cf">
            {FILTERS.map(([f, label]) => (
              <button type="button" key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {label}
              </button>
            ))}
          </span>
        </nav>
        <main>
          {inis.length === 0 && (
            <section className="creation-empty">
              <h2>最初の取り組みを作りましょう</h2>
              <p>題名と目的を決めて取り組みを追加し、その中に最初のタスクを作れます。</p>
              <Button className="create-button" onClick={() => setCreation({ kind: "initiative" })}>
                取り組みを追加
              </Button>
            </section>
          )}
          <div id="cards-view">
            <h2>取り組み</h2>
            <div className="cards">
              {active.map((i) => (
                <InitiativeCard
                  key={i.id}
                  model={model(i)}
                  idx={idx}
                  order={order}
                  filter={filter}
                  onAddTask={() => setCreation({ kind: "task", id: i.id, title: i.title })}
                  onEdit={board.writable ? () => setEditingId(i.id) : undefined}
                />
              ))}
            </div>
            {finished.length > 0 && (
              <details>
                <summary>終わった・やめた取り組み {finished.length} 件</summary>
                <div className="cards">
                  {finished.map((i) => (
                    <InitiativeCard
                      key={i.id}
                      model={model(i)}
                      idx={idx}
                      order={order}
                      filter={filter}
                      onAddTask={() => setCreation({ kind: "task", id: i.id, title: i.title })}
                      onEdit={board.writable ? () => setEditingId(i.id) : undefined}
                    />
                  ))}
                </div>
              </details>
            )}
            <DepGraphSection idx={idx} />
          </div>
          <GanttSection
            active={active}
            idx={idx}
            slots={slots}
            base={base}
            order={order}
            titleOf={titleOf}
            milestones={board.milestones}
            actor={board.me}
            onSaved={refresh}
          />
        </main>
      </div>
      {creation && (
        <CreateItem
          key={`${board.me}:${creation.kind === "initiative" ? "initiative" : creation.id}`}
          target={creation}
          actor={board.me}
          phases={order}
          zoomIndex={zi}
          onZoom={zoom}
          onClose={() => setCreation(null)}
          onSaved={() => {
            setFilter("all");
            setView("cards");
            setCreated(
              creation.kind === "initiative"
                ? "取り組みを追加しました。次にタスクを追加できます。"
                : "タスクを追加しました。",
            );
            refresh();
          }}
        />
      )}
      {editing && (
        <InitiativeDialog
          key={editing.id}
          current={editing}
          actor={board.me}
          onSaved={refresh}
          onClose={() => setEditingId(null)}
        />
      )}
      {detail && (
        <TaskDetail
          key={detail.task.id}
          detail={detail}
          idx={idx}
          actor={board.me}
          order={order}
          onSaved={refresh}
          onClose={closeDetail}
        />
      )}
    </>
  );
}
