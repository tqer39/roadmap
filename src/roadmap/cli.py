"""roadmap CLI。人間向けの出力と --json の両方を出す。"""

from __future__ import annotations

import argparse
import json
import re
import sys
import webbrowser
from datetime import date, timedelta
from pathlib import Path

from . import admin, render, sync
from .schedule import schedule, today
from .store import (
    CLOSED,
    SLUG_RE,
    STATUSES,
    Doc,
    Roadmap,
    children_map,
    configuration,
    find_root,
    is_ready,
    is_stuck,
    phases,
    progress,
    unmet_deps,
    validate,
    write_lock,
)

PHASES = phases(Path(__file__).resolve().parents[2])


def environment(text: str) -> str:
    if (
        not re.search(r"[^\s\ufeff]", text)
        or len(text) > 64
        or re.search(r"[\x00-\x1f\x7f-\x9f]", text)
    ):
        raise argparse.ArgumentTypeError(
            "環境は空白だけにせず、制御文字を含まない 1〜64 文字にしてください"
        )
    return text


def iso_date(text: str) -> str:
    try:
        return date.fromisoformat(text).isoformat()
    except ValueError as e:
        raise argparse.ArgumentTypeError("日付は YYYY-MM-DD で指定してください") from e


def out(args, data, human: str) -> None:
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
    elif human:
        print(human)


def fail(msg: str) -> None:
    raise SystemExit(f"エラー: {msg}")


def task_row(t: dict, slug: str, idx) -> dict:
    return {
        **t,
        "initiative": slug,
        "stuck": is_stuck(t, idx),
        "ready": is_ready(t, idx),
        "unmet_depends_on": unmet_deps(t, idx),
    }


def task_line(t: dict, slug: str, idx, state: dict | None = None) -> str:
    state = task_row(t, slug, idx) if state is None else state
    mark = "■" if state["stuck"] else ("→" if state["ready"] else " ")
    extra = ""
    if deps := state["unmet_depends_on"]:
        extra += f"  [待ち: {', '.join(deps)}]"
    if t.get("blocked_reason"):
        extra += f"  [止: {t['blocked_reason']}]"
    phase = t.get("phase", "-")
    return f"{mark} {t['id']:<6} {t['status']:<11} {phase:<5} {slug:<20} {t['title']}{extra}"


def get_task(rm: Roadmap, tid: str) -> tuple[dict, Doc]:
    idx = rm.task_index()
    if tid not in idx:
        fail(f"タスク {tid} がありません")
    return idx[tid]


def initiative_summary(rm: Roadmap, slug: str) -> dict:
    data = rm.initiatives[slug].data
    tasks = rm.tasks_of(slug)
    counts = {s: sum(1 for t in tasks if t["status"] == s) for s in STATUSES}
    idx = rm.task_index()
    # done と total は進み具合（末端のタスク。画面のカードと同じ数え方）。counts は全タスクの内訳。
    done, total = progress(tasks, idx, children_map(idx))
    return {
        "id": slug,
        "title": data["title"],
        "status": data["status"],
        "done": done,
        "total": total,
        "counts": counts,
    }


# --- コマンド ---


def cmd_initiatives(rm: Roadmap, args) -> None:
    rows = [initiative_summary(rm, s) for s in rm.initiatives]
    human = "\n".join(
        f"{r['id']:<28} {r['status']:<8} {r['done']:>3}/{r['total']:<3} {r['title']}" for r in rows
    )
    out(args, rows, human)


def cmd_list(rm: Roadmap, args) -> None:
    idx = rm.task_index()
    rows = []
    for t, doc in idx.values():
        if args.initiative and doc.slug != args.initiative:
            continue
        if args.status and t["status"] not in args.status:
            continue
        if not args.all and not args.status and t["status"] in CLOSED:
            continue
        if args.stuck and not is_stuck(t, idx):
            continue
        rows.append((t, doc.slug))
    rows.sort(key=lambda r: (r[1], int(r[0]["id"][2:])))
    out(
        args,
        [task_row(t, s, idx) for t, s in rows],
        "\n".join(task_line(t, s, idx) for t, s in rows) or "（該当なし）",
    )


def cmd_next(rm: Roadmap, args) -> None:
    idx = rm.task_index()
    rows = [
        (t, doc.slug)
        for t, doc in idx.values()
        if is_ready(t, idx) and (not args.initiative or doc.slug == args.initiative)
    ]
    rows.sort(key=lambda r: (r[1], int(r[0]["id"][2:])))
    out(
        args,
        [task_row(t, s, idx) for t, s in rows],
        "\n".join(task_line(t, s, idx) for t, s in rows) or "（次にできるタスクはありません）",
    )


def cmd_show(rm: Roadmap, args) -> None:
    idx = rm.task_index()
    if args.id in rm.initiatives:
        data = rm.initiatives[args.id].data
        summary = initiative_summary(rm, args.id)
        tasks = rm.tasks_of(args.id, include_archive=args.all)
        if not args.all:
            tasks = [t for t in tasks if t["status"] not in CLOSED]
        body = {k: v for k, v in data.items() if k != "tasks"}
        result = {**body, "progress": summary, "tasks": [task_row(t, args.id, idx) for t in tasks]}
        lines = [
            f"{data['title']} ({args.id})  {data['status']}  {summary['done']}/{summary['total']} done",
            f"目的: {data.get('summary', '')}",
        ]
        for k in ("environment", "target"):
            if data.get(k):
                lines.append(f"{k}: {data[k]}")
        lines += [f"link: {u}" for u in data.get("links") or []]
        lines.append("")
        lines += [task_line(t, args.id, idx) for t in tasks] or ["（開いているタスクなし）"]
        out(args, result, "\n".join(lines))
        return
    t, doc = get_task(rm, args.id)
    dependents = [x["id"] for x, _ in idx.values() if t["id"] in (x.get("depends_on") or [])]
    kids = children_map(idx)
    for children in kids.values():
        children.sort(key=lambda tid: int(tid[2:]))
    result = {
        **task_row(t, doc.slug, idx),
        "dependents": dependents,
        "children": kids.get(t["id"], []),
    }
    tree = []
    if args.tree:
        stack = [(tid, 1) for tid in reversed(kids.get(t["id"], []))]
        while stack:
            tid, depth = stack.pop()
            child, child_doc = idx[tid]
            tree.append((child, child_doc.slug, depth))
            stack.extend((kid, depth + 1) for kid in reversed(kids.get(tid, [])))
        result["tree"] = [task_row(child, slug, idx) for child, slug, _ in tree]
    notes_file = rm.notes_path(t["id"])
    if rm.source == "yaml" and notes_file.exists():
        result["notes_file"] = str(notes_file.relative_to(rm.root))
    lines = [f"{t['id']}  {t['title']}", f"initiative: {doc.slug}", f"status: {t['status']}"]
    for k in ("blocked_reason", "environment", "parent", "duplicate_of"):
        if t.get(k):
            lines.append(f"{k}: {t[k]}")
    for k in ("depends_on", "related"):
        if t.get(k):
            lines.append(f"{k}: {', '.join(t[k])}")
    if dependents:
        lines.append(f"dependents: {', '.join(dependents)}")
    lines += [f"link: {u}" for u in t.get("links") or []]
    if t.get("legacy"):
        lines.append("legacy: " + ", ".join(f"{k}={v}" for k, v in t["legacy"].items()))
    if t.get("notes"):
        lines += ["", t["notes"]]
    if "notes_file" in result:
        lines += ["", f"詳しいメモ: {result['notes_file']}"]
        if args.notes:
            lines += ["", notes_file.read_text(encoding="utf-8")]
    if rm.source == "api" and args.notes:
        from urllib.parse import quote

        body = rm.client.request(f"/api/tasks/{quote(t['id'], safe='')}").get("notes_body")
        if isinstance(body, str) and body:
            result["notes_body"] = body
            lines += ["", body]
    if args.tree:
        lines += ["", "子孫:"]
        lines += ["  " * min(depth, 6) + task_line(child, slug, idx) for child, slug, depth in tree]
        if not tree:
            lines.append("（なし）")
    out(args, result, "\n".join(lines))


def cmd_add(rm: Roadmap, args) -> None:
    if args.initiative not in rm.initiatives:
        fail(f"取り組み {args.initiative} がありません")
    doc = rm.initiatives[args.initiative]
    task = {"id": rm.next_task_id(), "title": args.title, "status": args.status}
    if args.depends_on:
        task["depends_on"] = args.depends_on
    if args.parent:
        get_task(rm, args.parent)
    for key in (
        "blocked_reason",
        "environment",
        "phase",
        "parent",
        "start",
        "due",
        "estimate",
        "notes",
    ):
        # 0 などの偽の値も捨てずに入れ、検証に任せる（estimate 0 を黙って無視しない）。
        if getattr(args, key) is not None:
            task[key] = getattr(args, key)
    if args.link:
        task["links"] = args.link
    if args.status in CLOSED:
        task["completed"] = today().isoformat()
    doc.data.setdefault("tasks", []).append(task)
    rm.touch(doc)
    rm.save()
    out(args, task, f"追加しました: {task['id']} {task['title']}")


def cmd_add_initiative(rm: Roadmap, args) -> None:
    if not SLUG_RE.match(args.slug):
        fail("slug は小文字英数字とハイフンにしてください")
    if args.slug in rm.initiatives:
        fail(f"取り組み {args.slug} はもうあります")
    data = {"id": args.slug, "title": args.title, "summary": args.summary, "status": "active"}
    for key in ("environment", "target"):
        if getattr(args, key):
            data[key] = getattr(args, key)
    data["tasks"] = []
    doc = Doc(rm.root / "initiatives" / f"{args.slug}.yaml", data, "initiative")
    rm.initiatives[args.slug] = doc
    rm.touch(doc)
    rm.save()
    out(args, data, f"追加しました: {args.slug}")


def cmd_edit_initiative(rm: Roadmap, args) -> None:
    doc = rm.initiatives.get(args.id)
    if doc is None:
        fail(f"取り組み {args.id} がありません")
    edits = {k: getattr(args, k) for k in ("title", "summary") if getattr(args, k) is not None}
    if not edits:
        fail("--title・--summary のどちらかを付けてください")
    if not edits.get("title", "-").strip():
        fail("--title は空にできません")
    doc.data.update(edits)
    rm.touch(doc)
    rm.save()
    out(
        args,
        {k: doc.data.get(k, "") for k in ("id", "title", "summary")},
        f"更新しました: {args.id}",
    )


def cmd_milestone(rm: Roadmap, args) -> None:
    """API では execute が先に処理する。YAML には置き場がない。"""
    fail("マイルストーンは source = api で使ってください")


def cmd_status(rm: Roadmap, args) -> None:
    t, doc = get_task(rm, args.id)
    if doc.kind == "archive" and args.status not in CLOSED:
        # archive/ には閉じたタスクしか置けないので、同じ取り組みの正本へ戻す。
        doc.data["tasks"].remove(t)
        home = rm.initiatives[doc.slug]
        home.data["tasks"].append(t)
        rm.touch(doc)
        doc = home
    t["status"] = args.status
    if args.status in CLOSED:
        t.pop("blocked_reason", None)
        t.setdefault("completed", today().isoformat())
    else:
        t.pop("completed", None)
    rm.touch(doc)
    rm.save()
    out(args, t, f"{t['id']} を {args.status} にしました")


def cmd_parent(rm: Roadmap, args) -> None:
    t, doc = get_task(rm, args.id)
    if args.parent:
        get_task(rm, args.parent)
        t["parent"] = args.parent
    else:
        t.pop("parent", None)
    rm.touch(doc)
    rm.save()
    out(args, t, f"{t['id']} の親: {args.parent or '（なし）'}")


def cmd_phase(rm: Roadmap, args) -> None:
    t, doc = get_task(rm, args.id)
    if args.phase:
        t["phase"] = args.phase
    else:
        t.pop("phase", None)
    rm.touch(doc)
    rm.save()
    out(args, t, f"{t['id']} の工程: {args.phase or '（未設定）'}")


def cmd_schedule(rm: Roadmap, args) -> None:
    t, doc = get_task(rm, args.id)
    for key in ("start", "due", "estimate"):
        if getattr(args, key) is not None:
            t[key] = getattr(args, key)
    for key in args.clear or []:
        t.pop(key, None)
    rm.touch(doc)
    rm.save()
    shown = ", ".join(f"{k}={t[k]}" for k in ("start", "due", "estimate") if k in t)
    out(args, t, f"{t['id']} の日程: {shown or '（自動）'}")


def cmd_gantt(rm: Roadmap, args) -> None:
    idx = rm.task_index()
    slots = schedule(idx, today())
    rows = []
    for tid, s in sorted(slots.items(), key=lambda x: (x[1].start, int(x[0][2:]))):
        t, doc = idx[tid]
        if args.initiative and doc.slug != args.initiative:
            continue
        if not args.all and t["status"] in CLOSED:
            continue
        rows.append(
            {
                "id": tid,
                "initiative": doc.slug,
                "title": t["title"],
                "status": t["status"],
                "phase": t.get("phase"),
                "parent": t.get("parent"),
                "summary": s.summary,
                "start": s.start.isoformat(),
                "end": (s.end - timedelta(days=1)).isoformat(),
                "start_auto": s.start_auto,
                "end_auto": s.end_auto,
                "due": t.get("due"),
                "overdue": s.overdue,
            }
        )
    human = "\n".join(
        f"{r['id']:<6} {r['start']}{'*' if r['start_auto'] else ' '} 〜 {r['end']}"
        f"{'*' if r['end_auto'] else ' '} {r['initiative']:<20} {r['title']}"
        + ("  [期限超過]" if r["overdue"] else "")
        for r in rows
    )
    out(args, rows, (human + "\n（* は自動で置いた日付）") if rows else "（該当なし）")


def cmd_block(rm: Roadmap, args) -> None:
    t, doc = get_task(rm, args.id)
    t["blocked_reason"] = args.reason
    rm.touch(doc)
    rm.save()
    out(args, t, f"{t['id']} を止めました: {args.reason}")


def cmd_unblock(rm: Roadmap, args) -> None:
    t, doc = get_task(rm, args.id)
    t.pop("blocked_reason", None)
    rm.touch(doc)
    rm.save()
    out(args, t, f"{t['id']} の待ちの理由を外しました")


def cmd_depend(rm: Roadmap, args) -> None:
    t, doc = get_task(rm, args.id)
    deps = list(t.get("depends_on") or [])
    for d in args.deps:
        if args.remove:
            deps = [x for x in deps if x != d]
        elif d not in deps:
            deps.append(d)
    t["depends_on"] = deps
    rm.touch(doc)
    rm.save()
    out(args, t, f"{t['id']} depends_on: {', '.join(deps) or '（なし）'}")


def cmd_link(rm: Roadmap, args) -> None:
    if args.id in rm.initiatives:
        doc = rm.initiatives[args.id]
        target = doc.data
    else:
        target, doc = get_task(rm, args.id)
    links = list(target.get("links") or [])
    links += [u for u in args.urls if u not in links]
    target["links"] = links
    rm.touch(doc)
    rm.save()
    out(args, {"id": args.id, "links": links}, f"{args.id} links: {len(links)} 件")


def cmd_archive(rm: Roadmap, args) -> None:
    moved = []
    for slug, doc in rm.initiatives.items():
        if args.initiative and slug != args.initiative:
            continue
        keep, move = [], []
        for t in doc.data.get("tasks") or []:
            (move if t["status"] in CLOSED else keep).append(t)
        if not move:
            continue
        if slug not in rm.archives:
            path = rm.root / "archive" / f"{slug}.yaml"
            rm.archives[slug] = Doc(path, {"initiative": slug, "tasks": []}, "archive")
        arch = rm.archives[slug]
        arch.data["tasks"] = sorted(arch.data["tasks"] + move, key=lambda t: int(t["id"][2:]))
        doc.data["tasks"] = keep
        rm.touch(doc)
        rm.touch(arch)
        moved += [t["id"] for t in move]
    rm.save()
    out(args, moved, f"archive/ へ移しました: {len(moved)} 件")


def cmd_validate(rm: Roadmap, args) -> None:
    errors = validate(rm)
    idx = rm.task_index()
    stats = {
        "initiatives": len(rm.initiatives),
        "tasks": len(idx),
        # 壊れた YAML（depends_on が配列でないなど）でも集計で落ちないようにする。
        "depends_on": sum(
            len(d) for t, _ in idx.values() if isinstance(d := t.get("depends_on"), list)
        ),
    }
    out(
        args,
        {"ok": not errors, "errors": errors, **stats},
        "\n".join(errors)
        or f"OK: 取り組み {stats['initiatives']} 件、タスク {stats['tasks']} 件、依存 {stats['depends_on']} 件",
    )
    if errors:
        sys.exit(1)


def write_html(rm: Roadmap, output: str | None) -> Path:
    if validate(rm):
        fail("検証エラーがあります。roadmap validate を確認してください")
    path = (Path(output) if output else rm.root / "dist" / "index.html").resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(render.render(rm), encoding="utf-8")
    return path


def cmd_build(rm: Roadmap, args) -> None:
    path = write_html(rm, args.output)
    out(args, {"path": str(path)}, f"生成しました: {path}")


def cmd_view(rm: Roadmap, args) -> None:
    path = write_html(rm, args.output)
    # webbrowser は macOS では open、Linux では xdg-open 相当を使って既定のブラウザで開く。
    opened = webbrowser.open(path.as_uri())
    out(
        args,
        {"path": str(path), "opened": opened},
        f"開きました: {path}" if opened else f"生成しました（ブラウザを開けませんでした）: {path}",
    )


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", help="JSON で出力する")
    common.add_argument("--expected-version", type=int, help="API の更新で期待する版")
    common.add_argument("--op-id", help="API の書き込みを送り直すときの操作 UUID")

    p = argparse.ArgumentParser(prog="roadmap", description="取り組みとタスクの管理")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add(name, func, help_):
        sp = sub.add_parser(name, help=help_, parents=[common])
        sp.set_defaults(func=func)
        return sp

    add("initiatives", cmd_initiatives, "取り組みの一覧と進み具合")

    sp = add("list", cmd_list, "タスクの一覧（既定では done・canceled を除く）")
    sp.add_argument("-i", "--initiative")
    sp.add_argument("-s", "--status", action="append", choices=STATUSES)
    sp.add_argument("--stuck", action="store_true", help="止まっているものだけ")
    sp.add_argument("--all", action="store_true", help="done・canceled も含める")

    sp = add("next", cmd_next, "次にできるタスク（依存が全部 done で待ちの理由のない todo）")
    sp.add_argument("-i", "--initiative")

    sp = add("show", cmd_show, "タスクまたは取り組みを 1 件表示")
    sp.add_argument("id", help="T-12 または取り組みの slug")
    sp.add_argument("--all", action="store_true", help="取り組みの done・canceled タスクも表示")
    sp.add_argument(
        "--notes",
        action="store_true",
        help="長いメモの本文も表示（YAML は notes/<id>.md、API は notes_body）",
    )
    sp.add_argument("--version", action="store_true", help="API のタスク・取り組みを版付きで表示")
    sp.add_argument(
        "--tree", action="store_true", help="子孫も表示（完了・別の取り組みの子も含む）"
    )

    sp = add("add", cmd_add, "タスクを追加")
    sp.add_argument("initiative")
    sp.add_argument("title")
    sp.add_argument("--status", default="todo", choices=STATUSES)
    sp.add_argument("--depends-on", nargs="+", metavar="ID")
    sp.add_argument("--blocked-reason")
    sp.add_argument("--environment", type=environment)
    sp.add_argument("--phase", choices=PHASES)
    sp.add_argument("--parent", metavar="ID", help="親タスク")
    sp.add_argument("--start", type=iso_date)
    sp.add_argument("--due", type=iso_date)
    sp.add_argument("--estimate", type=int, help="見積もりの日数")
    sp.add_argument("--link", action="append", metavar="URL")
    sp.add_argument("--notes")

    sp = add("parent", cmd_parent, "親タスクを設定（省略で親を外す）")
    sp.add_argument("id")
    sp.add_argument("parent", nargs="?", metavar="PARENT_ID")

    sp = add("phase", cmd_phase, "工程を設定（省略で未設定に戻す）")
    sp.add_argument("id")
    sp.add_argument("phase", nargs="?", choices=PHASES)

    sp = add("schedule", cmd_schedule, "開始日・期限・見積もり日数を設定")
    sp.add_argument("id")
    sp.add_argument("--start", type=iso_date)
    sp.add_argument("--due", type=iso_date)
    sp.add_argument("--estimate", type=int, help="見積もりの日数")
    sp.add_argument("--clear", action="append", choices=["start", "due", "estimate"])

    sp = add("gantt", cmd_gantt, "ガントチャートの日程（自動で置いた日付を含む）")
    sp.add_argument("-i", "--initiative")
    sp.add_argument("--all", action="store_true", help="done も含める")

    sp = add("add-initiative", cmd_add_initiative, "取り組みを追加")
    sp.add_argument("slug")
    sp.add_argument("title")
    sp.add_argument("--summary", required=True, help="目的")
    sp.add_argument("--environment", type=environment)
    sp.add_argument("--target", help="目標日 YYYY-MM-DD")

    sp = add("edit-initiative", cmd_edit_initiative, "取り組みの題名・目的を変える")
    sp.add_argument("id", metavar="SLUG")
    sp.add_argument("--title")
    sp.add_argument("--summary", help="目的")

    sp = add("milestones", cmd_milestone, "マイルストーンの一覧（日付の早い順）")
    sp.add_argument("-i", "--initiative")

    sp = add("add-milestone", cmd_milestone, "取り組みにマイルストーンを追加")
    sp.add_argument("initiative")
    sp.add_argument("name")
    sp.add_argument("date", type=iso_date)

    sp = add("edit-milestone", cmd_milestone, "マイルストーンの名前・日付・取り組みを変える")
    sp.add_argument("id", metavar="M-ID")
    sp.add_argument("--name")
    sp.add_argument("--date", type=iso_date)
    sp.add_argument("-i", "--initiative")

    sp = add("remove-milestone", cmd_milestone, "マイルストーンを消す")
    sp.add_argument("id", metavar="M-ID")

    sp = add("status", cmd_status, "タスクの状態を変える")
    sp.add_argument("id")
    sp.add_argument("status", choices=STATUSES)

    sp = add("block", cmd_block, "人・外部待ちの理由を付ける")
    sp.add_argument("id")
    sp.add_argument("reason")

    sp = add("unblock", cmd_unblock, "待ちの理由を外す")
    sp.add_argument("id")

    sp = add("depend", cmd_depend, "依存を追加（--remove で外す）")
    sp.add_argument("id")
    sp.add_argument("deps", nargs="+", metavar="DEP_ID")
    sp.add_argument("--remove", action="store_true")

    sp = add("link", cmd_link, "タスクまたは取り組みにリンクを追加")
    sp.add_argument("id")
    sp.add_argument("urls", nargs="+", metavar="URL")

    sp = add("archive", cmd_archive, "done・canceled のタスクを archive/ へ移す")
    sp.add_argument("-i", "--initiative")

    add("validate", cmd_validate, "スキーマ・id の参照・依存の循環を検証")

    sp = add("build", cmd_build, "画面（1 枚の HTML）を生成")
    sp.add_argument("-o", "--output", help="出力先（既定: dist/index.html）")

    sp = add("view", cmd_view, "画面を生成して既定のブラウザで開く")
    sp.add_argument("-o", "--output", help="出力先（既定: dist/index.html）")

    json_only = argparse.ArgumentParser(add_help=False)
    json_only.add_argument("--json", action="store_true", help="JSON で出力する")
    admin.add_parsers(sub, json_only)
    sync.add_parser(sub, json_only)
    return p


def main(argv: list[str] | None = None) -> None:
    args = build_parser().parse_args(argv)
    if args.cmd == "show" and args.tree and not args.id.startswith("T-"):
        fail("--tree はタスクの id を指定してください")
    root = find_root()
    if args.cmd in ("migrate", "admin"):
        # 移行と保守は、向き先（source）や検証によらずに動かす（移行の途中で使うため）。
        data, human = admin.run(root, args)
        out(args, data, human)
        return
    if args.cmd == "sync":
        data, human, ok = sync.run(root, args)
        out(args, data, human)
        if not ok:
            sys.exit(1)
        return
    writing = args.cmd in {
        "add",
        "add-initiative",
        "edit-initiative",
        "status",
        "block",
        "unblock",
        "depend",
        "parent",
        "phase",
        "schedule",
        "link",
        "archive",
        "add-milestone",
        "edit-milestone",
        "remove-milestone",
    }
    if args.expected_version is not None and (
        not writing or args.cmd in ("add", "add-initiative", "add-milestone", "archive")
    ):
        fail("--expected-version はタスク・取り組み・マイルストーンの更新で使ってください")
    if args.op_id is not None and (not writing or args.cmd == "archive"):
        fail("--op-id は API の書き込みで使ってください")
    if writing:
        # 読み込みから保存まで同じロックを持ち、移行と他の CLI の書き込みを待つ。
        with write_lock(root) as config:
            execute(root, args, config, locked=True)
    else:
        execute(root, args, configuration(root))


def execute(root: Path, args, config: dict, locked: bool = False) -> None:
    if config.get("source", "yaml") == "api":
        from .api import Client

        client = Client(config)
        if args.cmd == "show" and (args.version or args.tree):
            from urllib.parse import quote

            if args.id.startswith("T-"):
                kind, query = "tasks", "?tree=1" if args.tree else ""
            else:
                kind, query = "initiatives", "?all=1" if args.all else ""
            task = client.request(f"/api/{kind}/{quote(args.id, safe='')}{query}")
            # 内容と版を同じ応答で返し、別々に読んだ間の更新を見逃さない。
            human = json.dumps(task, ensure_ascii=False, indent=2)
            for key in ("depends_on", "related", "dependents", "links"):
                if key in task and (
                    not isinstance(task[key], list)
                    or not all(isinstance(x, str) for x in task[key])
                ):
                    fail(f"API の {key} の形が違います")
            depths = {task["id"]: 0}
            if args.tree:
                if not isinstance(task.get("tree"), list):
                    fail("API の子孫の一覧の形が違います")
                for child in task["tree"]:
                    if (
                        not isinstance(child, dict)
                        or not all(
                            isinstance(child.get(k), str)
                            for k in ("id", "parent", "title", "initiative", "status")
                        )
                        or child["parent"] not in depths
                        or child["id"] in depths
                    ):
                        fail("API の子孫の欄か親子の順序が違います")
                    depths[child["id"]] = depths[child["parent"]] + 1
            if args.tree and not args.version:
                lines = [
                    f"{task['id']}  {task['title']}",
                    f"initiative: {task['initiative']}",
                    f"status: {task['status']}",
                ]
                for k in ("blocked_reason", "environment", "parent", "duplicate_of"):
                    if task.get(k):
                        lines.append(f"{k}: {task[k]}")
                for k in ("depends_on", "related", "dependents"):
                    if task.get(k):
                        lines.append(f"{k}: {', '.join(task[k])}")
                lines += [f"link: {u}" for u in task.get("links") or []]
                if task.get("notes"):
                    lines += ["", task["notes"]]
                lines += ["", "子孫:"]
                for child in task["tree"]:
                    depth = depths[child["id"]]
                    lines.append(
                        "  " * min(depth, 6)
                        + f"{child['id']}  {child['title']} ({child['initiative']})  {child['status']}"
                    )
                if not task["tree"]:
                    lines.append("（なし）")
                if args.notes and task.get("notes_body"):
                    lines += ["", task["notes_body"]]
                human = "\n".join(lines)
            out(args, task, human)
            return
        if locked:
            result = client.command(args)
            if args.cmd == "archive":
                human = "（移動なし: API は閉じたタスクも保持します）"
            elif args.cmd.endswith("-milestone"):
                verb = {"add": "追加", "edit": "更新", "remove": "削除"}[args.cmd.split("-")[0]]
                human = f"{verb}しました: {result['id']} {result['date']} {result['name']}"
            elif args.cmd in ("add", "add-initiative"):
                human = f"追加しました: {result['id']} {result['title']}"
            else:
                human = f"更新しました: {result['id']}"
            out(
                args,
                result,
                human,
            )
            return
        if args.cmd == "milestones":
            rows = [
                m
                for m in client.milestones()
                if not args.initiative or m["initiative"] == args.initiative
            ]
            out(
                args,
                rows,
                "\n".join(
                    f"{m['date']}  {m['id']:<5} {m['name']} [{m['initiative']}]" for m in rows
                )
                or "（マイルストーンはありません）",
            )
            return
        if args.cmd == "next":
            # 選択と表示を同じ応答にそろえ、古い一覧の状態を混ぜない。
            rows = [
                t
                for t in client.next_tasks()
                if not args.initiative or t["initiative"] == args.initiative
            ]
            rows.sort(key=lambda t: (t["initiative"], int(t["id"][2:])))
            out(
                args,
                rows,
                "\n".join(task_line(t, t["initiative"], {}, state=t) for t in rows)
                or "（次にできるタスクはありません）",
            )
            return
        rm = client.load(root)
        rm.client = client
    else:
        if (
            args.expected_version is not None
            or args.op_id is not None
            or (args.cmd == "show" and args.version)
        ):
            fail("版の指定と表示は source = api で使ってください")
        rm = Roadmap.load(root)
    rm.locked = locked
    # 壊れたデータの上で動くと例外や誤った書き込みになるので、検証を通らないと何もしない。
    if args.func is not cmd_validate and (errors := validate(rm)):
        raise SystemExit(
            "検証エラーがあります（roadmap validate で確認）:\n"
            + "\n".join(f"  {e}" for e in errors)
        )
    args.func(rm, args)


if __name__ == "__main__":
    main()
