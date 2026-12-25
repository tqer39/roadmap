// 書き込みの操作。読んだ全体（Model）と引数から、変える行（Plan）を作るだけで、D1 へは書かない。
// 書くのは Hub だけ（worker/hub/）。MCP・HTTP API・画面が同じ検証を通る（設計書 3.2）。
import { CLOSED, type Handoff, type Initiative, type Task, type Workspace } from "../../shared/types";
import * as f from "./fields";
import { OpError } from "./fields";
import { taskNumber, validateGraph } from "./graph";
import { guardLinear } from "./linear";
import type { Model } from "./model";

/** sync は、元の Item・PR・Linear の値を写す同期からの書き込みか。 */
export type Ctx = { actor: string; now: string; today: string; sync?: boolean };
export type Change =
  | { kind: "task"; before: Task | null; after: Task }
  | { kind: "initiative"; before: Initiative | null; after: Initiative };
export type Plan = { changes: Change[]; result: unknown };
type Args = Record<string, unknown>;
type Op = (m: Model, a: Args, ctx: Ctx) => Plan;

function getTask(m: Model, id: unknown): Task {
  const tid = f.taskId(id);
  const t = m.tasks.get(tid);
  if (!t) throw new OpError(404, `タスク ${tid} がありません`);
  return t;
}

/** 1 件のタスクを変える。読んだ版が付いていれば、今の版と同じときだけ通す（設計書 4.3）。 */
function edit(m: Model, a: Args, ctx: Ctx, fn: (t: Task, before: Task) => void): Plan {
  const before = getTask(m, a.id);
  // 読んだ版は必須（省くと、人の画面の古い内容で上書きできてしまう）。
  const expected = f.version(a.version);
  if (expected === null) throw new OpError(400, "version（読んだときの版）を付けてください");
  if (expected !== before.version) {
    throw new OpError(
      409,
      `${before.id} はほかの誰かが先に変えました（読んだ版 ${expected}、いまの版 ${before.version}）`,
      "version_conflict",
    );
  }
  const after: Task = structuredClone(before);
  fn(after, before);
  after.version = before.version + 1;
  after.updated_by = ctx.actor;
  after.updated_at = ctx.now;
  check(m, [after]);
  return { changes: [{ kind: "task", before, after }], result: after };
}

/** 変えた後の全体で検証する。通らなければ何も書かない。 */
function check(m: Model, changed: Task[]): void {
  for (const t of changed) {
    if (t.start && t.due && t.start > t.due) {
      throw new OpError(400, `${t.id}: start（${t.start}）が due（${t.due}）より後です`);
    }
  }
  const idx = new Map(m.tasks);
  for (const t of changed) idx.set(t.id, t);
  const errors = validateGraph(idx);
  if (errors.length) throw new OpError(400, errors.join("\n"));
}

/** completed は、外の記録（同期など）から後で写すとき、写した日を完了日にしないために渡す。 */
function setStatus(t: Task, status: Task["status"], today: string, completed?: unknown): void {
  t.status = status;
  if (completed != null) {
    if (!CLOSED.includes(status)) throw new OpError(400, "completed は done・canceled のタスクだけに付けられます");
    t.completed = f.date(completed, "completed");
  }
  if (CLOSED.includes(status)) {
    t.blocked_reason = null;
    t.completed ??= today;
  } else {
    t.completed = null;
  }
}

const uniq = <T>(xs: T[]) => [...new Set(xs)];

function workspace(v: unknown): Workspace {
  const o = f.object(v, "workspace");
  f.keys(o, ["repo", "branch", "path"], "workspace");
  return {
    repo: f.text(o.repo, "workspace.repo"),
    branch: f.text(o.branch, "workspace.branch"),
    ...(o.path == null ? {} : { path: f.text(o.path, "workspace.path") }),
  };
}

/** 引き継ぎの欄のうち、渡されたものだけを変える。null は消す。assignee は claim でだけ入る。 */
function handoffFields(a: Args, base: Handoff | null): Handoff | null {
  const out: Handoff = { ...base };
  for (const key of ["context", "next_step"] as const) {
    if (key in a) {
      const v = f.optText(a[key], key);
      if (v === null) delete out[key];
      else out[key] = v;
    }
  }
  if ("workspace" in a) {
    if (a.workspace == null) delete out.workspace;
    else out.workspace = workspace(a.workspace);
  }
  return Object.keys(out).length ? out : null;
}

function handoff(v: unknown): Handoff | null {
  const o = f.object(v, "handoff");
  f.keys(o, ["context", "next_step", "workspace"], "handoff");
  return handoffFields(o, null);
}

export const WRITE_OPS: Record<string, Op> = {
  add_task(m, a, ctx) {
    const initiative = f.slug(a.initiative);
    if (!m.initiatives.has(initiative)) throw new OpError(404, `取り組み ${initiative} がありません`);
    const max = Math.max(0, ...[...m.tasks.keys()].map(taskNumber));
    const t: Task = {
      id: `T-${max + 1}`,
      initiative,
      title: f.text(a.title, "title"),
      status: "todo",
      blocked_reason: f.optText(a.blocked_reason, "blocked_reason"),
      environment: f.environment(a.environment),
      phase: f.phase(a.phase),
      start: f.date(a.start, "start"),
      due: f.date(a.due, "due"),
      estimate: f.estimate(a.estimate),
      completed: null,
      parent: a.parent == null ? null : f.taskId(a.parent, "parent"),
      duplicate_of: null,
      depends_on: uniq(f.list(a.depends_on, "depends_on", (x) => f.taskId(x, "depends_on"))),
      related: [],
      links: uniq(f.list(a.links, "links", f.url)),
      handoff: handoff(a.handoff),
      notes: f.optText(a.notes, "notes"),
      version: 1,
      updated_by: ctx.actor,
      updated_at: ctx.now,
    };
    setStatus(t, a.status == null ? "todo" : f.status(a.status), ctx.today, a.completed);
    if (t.blocked_reason && CLOSED.includes(t.status)) t.blocked_reason = null;
    check(m, [t]);
    return { changes: [{ kind: "task", before: null, after: t }], result: t };
  },

  /** 題名・取り組み・短いメモを変える。渡したものだけを変え、ほかの欄は保つ。 */
  edit_task: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      if (a.title == null && a.initiative == null && a.notes == null) {
        throw new OpError(400, "title・initiative・notes のどれかを付けてください");
      }
      if (a.notes != null) t.notes = f.text(a.notes, "notes");
      if (a.title != null) t.title = f.text(a.title, "title");
      if (a.initiative != null) {
        const initiative = f.slug(a.initiative);
        if (!m.initiatives.has(initiative)) throw new OpError(404, `取り組み ${initiative} がありません`);
        t.initiative = initiative;
      }
    }),

  set_status: (m, a, ctx) => edit(m, a, ctx, (t) => setStatus(t, f.status(a.status), ctx.today, a.completed)),

  block: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      t.blocked_reason = f.text(a.reason, "reason");
    }),

  unblock: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      t.blocked_reason = null;
    }),

  depend: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      const deps = f.list(a.deps, "deps", (x) => f.taskId(x, "deps"));
      t.depends_on = a.remove ? t.depends_on.filter((d) => !deps.includes(d)) : uniq([...t.depends_on, ...deps]);
    }),

  set_parent: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      t.parent = a.parent == null ? null : f.taskId(a.parent, "parent");
    }),

  set_phase: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      t.phase = f.phase(a.phase);
    }),

  schedule: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      if (a.start != null) t.start = f.date(a.start, "start");
      if (a.due != null) t.due = f.date(a.due, "due");
      if (a.estimate != null) t.estimate = f.estimate(a.estimate);
      for (const key of f.list(a.clear, "clear", (x) => {
        if (x !== "start" && x !== "due" && x !== "estimate") throw new OpError(400, "clear は start・due・estimate");
        return x;
      })) {
        t[key] = null;
      }
    }),

  handoff: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      t.handoff = handoffFields(a, t.handoff);
    }),

  /** 担当を取る。assignee が空のときだけ通る（設計書 3.3）。 */
  claim: (m, a, ctx) =>
    edit(m, a, ctx, (t) => {
      if (t.handoff?.assignee) {
        throw new OpError(409, `${t.id} は ${t.handoff.assignee} が担当しています`, "already_claimed");
      }
      t.handoff = { ...t.handoff, assignee: ctx.actor };
    }),

  link(m, a, ctx) {
    const urls = f.list(a.urls, "urls", f.url);
    if (typeof a.id === "string" && m.initiatives.has(a.id)) {
      const before = m.initiatives.get(a.id) as Initiative;
      const after = { ...before, links: uniq([...before.links, ...urls]) };
      return { changes: [{ kind: "initiative", before, after }], result: after };
    }
    return edit(m, a, ctx, (t) => {
      t.links = uniq([...t.links, ...urls]);
    });
  },

  add_initiative(m, a) {
    const id = f.slug(a.id, "id");
    if (m.initiatives.has(id)) throw new OpError(409, `取り組み ${id} はもうあります`);
    const after: Initiative = {
      id,
      title: f.text(a.title, "title"),
      summary: a.summary == null ? "" : String(a.summary),
      status: a.status == null ? "active" : f.initiativeStatus(a.status),
      environment: f.environment(a.environment),
      target: f.date(a.target, "target"),
      links: uniq(f.list(a.links, "links", f.url)),
    };
    return { changes: [{ kind: "initiative", before: null, after }], result: after };
  },
};

/** 操作ごとに受け付ける引数。知らない引数は黙って捨てずに断る。 */
const EDIT = ["id", "version"];
const ARGS: Record<string, string[]> = {
  add_task: [
    "initiative",
    "title",
    "status",
    "depends_on",
    "parent",
    "blocked_reason",
    "environment",
    "phase",
    "start",
    "due",
    "estimate",
    "links",
    "handoff",
    "notes",
    "completed",
  ],
  edit_task: [...EDIT, "title", "initiative", "notes"],
  set_status: [...EDIT, "status", "completed"],
  block: [...EDIT, "reason"],
  unblock: EDIT,
  depend: [...EDIT, "deps", "remove"],
  set_parent: [...EDIT, "parent"],
  set_phase: [...EDIT, "phase"],
  schedule: [...EDIT, "start", "due", "estimate", "clear"],
  handoff: [...EDIT, "context", "next_step", "workspace"],
  claim: EDIT,
  link: [...EDIT, "urls"],
  add_initiative: ["id", "title", "summary", "status", "environment", "target", "links"],
};

export function planWrite(op: string, m: Model, args: unknown, ctx: Ctx): Plan {
  const fn = Object.hasOwn(WRITE_OPS, op) ? WRITE_OPS[op] : undefined;
  if (!fn) throw new OpError(404, `操作 ${op} はありません`);
  const a = f.object(args, "args");
  f.keys(a, ARGS[op], op);
  const plan = fn(m, a, ctx);
  if (!ctx.sync) {
    for (const c of plan.changes) if (c.kind === "task") guardLinear(m.tasks, c.before, c.after);
  }
  return plan;
}
