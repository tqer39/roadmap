"""データの検証と、サンプル・移行用の YAML の読み書き。正本は API（D1）。"""

from __future__ import annotations

import fcntl
import json
import os
import re
import tomllib
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

import yaml
from jsonschema import Draft202012Validator

STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "canceled"]
CLOSED = {"done", "canceled"}
RUNNING = {"in_progress", "in_review"}

TASK_KEYS = [
    "id",
    "title",
    "status",
    "depends_on",
    "blocked_reason",
    "environment",
    "phase",
    "start",
    "due",
    "estimate",
    "completed",
    "links",
    "parent",
    "duplicate_of",
    "related",
    "notes",
    "legacy",
]
INITIATIVE_KEYS = [
    "id",
    "title",
    "summary",
    "status",
    "environment",
    "target",
    "links",
    "legacy",
    "tasks",
]


def configuration(root: Path) -> dict:
    path = root / "roadmap.toml"
    if not path.is_file():
        raise SystemExit(
            'roadmap.toml がありません。リポジトリ直下に source = "api" と '
            'api_url = "https://roadmap.example.com" を設定してください。'
            'サンプル・移行・テストの YAML だけは source = "yaml" を明示してください。'
        )
    try:
        config = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise SystemExit("roadmap.toml を読めません") from e
    if "source" not in config or config.keys() - {"source", "api_url"}:
        raise SystemExit("roadmap.toml は source と api_url を指定してください")
    if config["source"] not in ("yaml", "api"):
        raise SystemExit('source は "yaml" または "api" にしてください')
    return config


@contextmanager
def write_lock(root: Path):
    with (root / ".roadmap.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            if (root / ".roadmap-freeze").exists():
                raise SystemExit(".roadmap-freeze があるため書き込みません")
            yield configuration(root)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def find_root(start: Path | None = None) -> Path:
    if env := os.environ.get("ROADMAP_ROOT"):
        return Path(env)
    here = (start or Path.cwd()).resolve()
    for d in [here, *here.parents]:
        if (d / "schema" / "roadmap.schema.json").is_file():
            return d
    raise SystemExit(
        "roadmap のリポジトリが見つかりません（schema/roadmap.schema.json のある場所で実行してください）"
    )


@dataclass
class Doc:
    path: Path
    data: dict
    kind: str  # "initiative" or "archive"

    @property
    def slug(self) -> str | None:
        if not isinstance(self.data, dict):
            return None
        return self.data.get("id" if self.kind == "initiative" else "initiative")

    def tasks(self) -> list[dict]:
        """形の正しいタスクだけを返す（壊れた YAML でも例外にしない）。"""
        tasks = self.data.get("tasks") if isinstance(self.data, dict) else None
        if not isinstance(tasks, list):
            return []
        return [t for t in tasks if isinstance(t, dict) and isinstance(t.get("id"), str)]


@dataclass
class Roadmap:
    root: Path
    initiatives: dict[str, Doc] = field(default_factory=dict)
    archives: dict[str, Doc] = field(default_factory=dict)
    dirty: set[Path] = field(default_factory=set)
    load_errors: list[str] = field(default_factory=list)
    # 読み込んだ時点で各ファイルにあったタスク id。保存の順番を決めるのに使う。
    saved_ids: dict[Path, set[str]] = field(default_factory=dict)
    locked: bool = False
    source: str = "yaml"
    # source = "api" のときの API の Client（タスク 1 件の本文など、全体に無いものを読むため）。
    client: object | None = None

    @classmethod
    def load(cls, root: Path) -> Roadmap:
        rm = cls(root)
        for kind, folder, target in [
            ("initiative", "initiatives", rm.initiatives),
            ("archive", "archive", rm.archives),
        ]:
            for p in sorted((root / folder).glob("*.yaml")):
                try:
                    data = yaml.load(p.read_text(encoding="utf-8"), Loader=_UniqueKeyLoader)
                except yaml.YAMLError as e:
                    rm.load_errors.append(f"{folder}/{p.name}: YAML を読めません: {e}")
                    continue
                doc = Doc(p, {} if data is None else data, kind)
                target[p.stem] = doc
                rm.saved_ids[p] = {t["id"] for t in doc.tasks()}
        return rm

    # --- 参照 ---

    def docs(self):
        yield from self.initiatives.values()
        yield from self.archives.values()

    def task_index(self) -> dict[str, tuple[dict, Doc]]:
        idx = {}
        for doc in self.docs():
            for t in doc.tasks():
                idx.setdefault(t["id"], (t, doc))
        return idx

    def tasks_of(self, slug: str, include_archive: bool = True) -> list[dict]:
        tasks = list(self.initiatives[slug].data.get("tasks") or [])
        if include_archive and slug in self.archives:
            tasks += self.archives[slug].data.get("tasks") or []
        return tasks

    def notes_path(self, task_id: str) -> Path:
        return self.root / "notes" / f"{task_id}.md"

    def next_task_id(self) -> str:
        nums = [int(i[2:]) for i in self.task_index() if isinstance(i, str) and i.startswith("T-")]
        return f"T-{max(nums, default=0) + 1}"

    # --- 書き込み ---

    def touch(self, doc: Doc) -> None:
        self.dirty.add(doc.path)

    def save(self) -> None:
        if self.source != "yaml":
            raise SystemExit("API のデータを YAML に保存することはできません")
        if not self.locked:
            with write_lock(self.root) as config:
                if config.get("source", "yaml") != "yaml":
                    raise SystemExit("向き先が API に変わったため YAML には書き込みません")
                self.locked = True
                try:
                    self.save()
                finally:
                    self.locked = False
            return
        errors = validate(self)
        if errors:
            raise SystemExit(
                "検証エラーのため書き込みません:\n" + "\n".join(f"  {e}" for e in errors)
            )

        # 途中で失敗しても正本を失わないように、先に全部を一時ファイルへ書き、
        # そろってから置き換える。置き換えはタスクを受け取るファイルを先にする
        # （archive へ移すときは archive、archive から戻すときは initiatives）。
        # 万一置き換えの途中で止まっても「消える」ではなく「重複する」（validate で
        # 見つかり、重複した片方を消せば直る）側に倒れる。
        def gains(doc: Doc) -> bool:
            return bool({t["id"] for t in doc.tasks()} - self.saved_ids.get(doc.path, set()))

        docs = sorted((d for d in self.docs() if d.path in self.dirty), key=lambda d: not gains(d))
        pending: list[tuple[Path, Path]] = []
        try:
            for doc in docs:
                doc.path.parent.mkdir(parents=True, exist_ok=True)
                tmp = doc.path.with_name(f".{doc.path.name}.tmp")
                pending.append((tmp, doc.path))
                tmp.write_text(dump_doc(doc), encoding="utf-8")
        except BaseException:
            for tmp, _ in pending:
                tmp.unlink(missing_ok=True)
            raise
        for (tmp, path), doc in zip(pending, docs, strict=True):
            os.replace(tmp, path)
            self.saved_ids[path] = {t["id"] for t in doc.tasks()}
        self.dirty.clear()


# --- YAML 入出力 ---


class _UniqueKeyLoader(yaml.SafeLoader):
    """同じキーが 2 回ある YAML を拒否する（後のほうで黙って上書きされるのを防ぐ）。"""


def _construct_unique_mapping(loader, node, deep=False):
    seen = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in seen:
            raise yaml.constructor.ConstructorError(
                None, None, f"キー {key!r} が重複しています", key_node.start_mark
            )
        seen.add(key)
    return loader.construct_mapping(node, deep)


_UniqueKeyLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_unique_mapping
)


class _Dumper(yaml.SafeDumper):
    pass


def _str_representer(dumper, value: str):
    style = "|" if "\n" in value else None
    return dumper.represent_scalar("tag:yaml.org,2002:str", value, style=style)


_Dumper.add_representer(str, _str_representer)


def _ordered(d: dict, keys: list[str]) -> dict:
    out = {k: d[k] for k in keys if k in d and d[k] not in (None, [], "")}
    out.update({k: v for k, v in d.items() if k not in out and v not in (None, [], "")})
    return out


def dump_doc(doc: Doc) -> str:
    data = dict(doc.data)
    data["tasks"] = [_ordered(t, TASK_KEYS) for t in data.get("tasks") or []]
    if doc.kind == "initiative":
        tasks = data.pop("tasks")
        data = _ordered(data, INITIATIVE_KEYS)
        data["tasks"] = tasks
    else:
        data = {"initiative": data["initiative"], "tasks": data["tasks"]}
    return yaml.dump(data, Dumper=_Dumper, allow_unicode=True, sort_keys=False, width=1000)


# --- 検証 ---


def load_schema(root: Path) -> dict:
    return json.loads((root / "schema" / "roadmap.schema.json").read_text(encoding="utf-8"))


def phases(root: Path) -> list[str]:
    """工程の並び。スキーマの enum の順を正とする。"""
    return load_schema(root)["$defs"]["phase"]["enum"]


def _validator(root: Path, kind: str) -> Draft202012Validator:
    schema = load_schema(root)
    # 2026-02-30 のような実在しない日付を拒否するため format も検査する。
    return Draft202012Validator(
        {**schema, "$ref": f"#/$defs/{kind}"},
        format_checker=Draft202012Validator.FORMAT_CHECKER,
    )


def find_cycle(edges: dict[str, list[str]]) -> list[str] | None:
    """グラフから循環を 1 つ探して、その経路を返す。深い鎖でも止まらないよう再帰を使わない。"""
    state: dict[str, int] = {}  # 1: 探索中, 2: 済み
    for root in edges:
        if root in state:
            continue
        path: list[str] = [root]
        todo = [iter(edges.get(root, []))]
        state[root] = 1
        while todo:
            m = next(todo[-1], None)
            if m is None:
                state[path.pop()] = 2
                todo.pop()
            elif state.get(m) == 1:
                return path[path.index(m) :] + [m]
            elif m not in state:
                state[m] = 1
                path.append(m)
                todo.append(iter(edges.get(m, [])))
    return None


def topo_order(edges: dict[str, list[str]]) -> list[str]:
    """先に済ませるもの（edges の先）が前に来る順。循環しない前提（validate 済み）。"""
    done: set[str] = set()
    order: list[str] = []
    for root in edges:
        if root in done:
            continue
        done.add(root)
        stack = [(root, iter(edges.get(root, [])))]
        while stack:
            n, it = stack[-1]
            m = next(it, None)
            if m is None:
                order.append(n)
                stack.pop()
            elif m not in done:
                done.add(m)
                stack.append((m, iter(edges.get(m, []))))
    return order


def validate(rm: Roadmap) -> list[str]:
    errors: list[str] = list(rm.load_errors)
    validators = {k: _validator(rm.root, k) for k in ("initiative", "archive")}
    for doc in rm.docs():
        rel = doc.path.relative_to(rm.root) if doc.path.is_relative_to(rm.root) else doc.path
        for e in validators[doc.kind].iter_errors(doc.data):
            loc = "/".join(str(p) for p in e.absolute_path) or "(root)"
            errors.append(f"{rel}: {loc}: {e.message}")
    if errors:
        # 形が壊れていると以降の参照の検査が成り立たないので、ここで返す。
        return errors

    for doc in rm.docs():
        rel = doc.path.relative_to(rm.root) if doc.path.is_relative_to(rm.root) else doc.path
        if doc.slug != doc.path.stem:
            errors.append(f"{rel}: ファイル名と id/initiative が一致しません（{doc.slug}）")
        if doc.kind == "archive" and doc.slug not in rm.initiatives:
            errors.append(f"{rel}: 対応する initiatives/{doc.slug}.yaml がありません")

    seen: dict[str, Path] = {}
    for doc in rm.docs():
        for t in doc.tasks():
            tid = t["id"]
            if tid in seen:
                errors.append(f"{tid}: id が重複しています（{seen[tid].name} と {doc.path.name}）")
            seen[tid] = doc.path

    idx = rm.task_index()
    for tid, (t, _doc) in idx.items():
        refs = [("depends_on", r) for r in t.get("depends_on") or []]
        refs += [("related", r) for r in t.get("related") or []]
        refs += [(k, t[k]) for k in ("parent", "duplicate_of") if t.get(k)]
        for key, ref in refs:
            if ref == tid:
                errors.append(f"{tid}: {key} に自分自身を指定しています")
            elif ref not in idx:
                errors.append(f"{tid}: {key} の {ref} が存在しません")

    for doc in rm.initiatives.values():
        if (v := doc.data.get("target")) and not DATE_MIN <= v <= DATE_MAX:
            errors.append(f"{doc.slug}: target（{v}）は {DATE_MIN}〜{DATE_MAX} にしてください")
    for tid, (t, _doc) in idx.items():
        for key in ("start", "due", "completed"):
            # 日程の計算（前後に日数を足す）があふれないよう、実用の範囲に限る。
            if (v := t.get(key)) and not DATE_MIN <= v <= DATE_MAX:
                errors.append(f"{tid}: {key}（{v}）は {DATE_MIN}〜{DATE_MAX} にしてください")
        if t.get("start") and t.get("due") and t["start"] > t["due"]:
            errors.append(f"{tid}: start（{t['start']}）が due（{t['due']}）より後です")

    for p in sorted((rm.root / "notes").glob("*.md")) if rm.source == "yaml" else []:
        if p.stem not in idx:
            errors.append(f"notes/{p.name}: 対応するタスク {p.stem} がありません")

    return errors + graph_errors(idx, blocked=bool(errors))


def graph_errors(idx, *, blocked: bool = False) -> list[str]:
    """依存と親子の循環。blocked（ほかの誤りがある）なら、両方を合わせた検査は省く。"""
    errors: list[str] = []
    edges = {tid: list(t.get("depends_on") or []) for tid, (t, _) in idx.items()}
    if cycle := find_cycle(edges):
        errors.append("depends_on が循環しています: " + " -> ".join(cycle))
    parents = {tid: [t["parent"]] for tid, (t, _) in idx.items() if t.get("parent")}
    if cycle := find_cycle(parents):
        errors.append("parent が循環しています: " + " -> ".join(cycle))
        return errors

    # 親子と依存を合わせても循環しないこと。ガントでは子が親の依存を待ち、
    # 親は子が全部終わるまで終わらないので、これが回ると日程が決まらない。
    ancestors = {tid: _ancestors(tid, idx) for tid in idx}
    for tid, anc in ancestors.items():
        for d in idx[tid][0].get("depends_on") or []:
            if d in anc or tid in ancestors.get(d, []):
                errors.append(f"{tid}: 親子の間で depends_on は張れません（{d}）")
    combined: dict[str, list[str]] = {}
    for tid in idx:
        combined[tid] = [d for a in [tid, *ancestors[tid]] for d in edges.get(a, [])]
        combined[tid] += [c for c, (ct, _) in idx.items() if ct.get("parent") == tid]
    if not blocked and not errors and (cycle := find_cycle(combined)):
        errors.append("depends_on と parent を合わせると循環しています: " + " -> ".join(cycle))
    return errors


def _ancestors(tid: str, idx) -> list[str]:
    out, seen, p = [], {tid}, idx[tid][0].get("parent")
    while p in idx and p not in seen:  # 循環していても止まる（循環は validate で別に報告）
        out.append(p)
        seen.add(p)
        p = idx[p][0].get("parent")
    return out


# --- 派生した状態 ---


def children_map(idx) -> dict[str, list[str]]:
    kids: dict[str, list[str]] = {}
    for tid, (t, _) in idx.items():
        if t.get("parent") in idx:
            kids.setdefault(t["parent"], []).append(tid)
    return kids


def effective_deps(task: dict, idx) -> list[str]:
    """待つ依存: 自分の depends_on と、祖先の depends_on（子は親が待つものも待つ）。"""
    out: list[str] = []
    for t in [task, *(idx[a][0] for a in _ancestors(task["id"], idx))]:
        out += [d for d in t.get("depends_on") or [] if d in idx and d not in out]
    return out


def unmet_deps(task: dict, idx: dict[str, tuple[dict, Doc]]) -> list[str]:
    return [d for d in effective_deps(task, idx) if idx[d][0]["status"] != "done"]


def leaf_tasks(tid: str, idx, kids) -> list[dict]:
    """tid の下の末端のタスク（中止を除く）。子のないタスクはそれ自身。"""
    out, stack = [], [tid]
    while stack:
        n = stack.pop()
        live = [k for k in kids.get(n, []) if idx[k][0]["status"] != "canceled"]
        if live:
            stack += reversed(live)
        else:
            out.append(idx[n][0])
    return out


def progress(tasks: list[dict], idx, kids) -> tuple[int, int]:
    """取り組みの進み具合（done の件数, 全件）。親と子を二重に数えないよう末端だけを数える。"""
    ends = [
        t
        for t in tasks
        if t["status"] != "canceled"
        and not any(idx[k][0]["status"] != "canceled" for k in kids.get(t["id"], []))
    ]
    return sum(1 for t in ends if t["status"] == "done"), len(ends)


def is_stuck(task: dict, idx) -> bool:
    """止まっている: 閉じておらず、人・外部待ちの理由があるか、依存が終わっていない。"""
    return task["status"] not in CLOSED and bool(
        task.get("blocked_reason") or unmet_deps(task, idx)
    )


def is_ready(task: dict, idx) -> bool:
    """次にできる: todo で、依存が全部 done、待ちの理由もない。"""
    return task["status"] == "todo" and not task.get("blocked_reason") and not unmet_deps(task, idx)


def blocking_counts(idx) -> dict[str, int]:
    """閉じていないタスクを何件止めているか（終わっていない依存先ごと）。"""
    counts: dict[str, int] = {}
    for t, _ in idx.values():
        if t["status"] in CLOSED:
            continue
        for d in unmet_deps(t, idx):
            counts[d] = counts.get(d, 0) + 1
    return counts


DATE_MIN, DATE_MAX = "2000-01-01", "2099-12-31"
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")


def task_url(task: dict) -> str | None:
    """画面でリンクにする URL（最初の links）。http(s) だけなのはスキーマで保証している。"""
    links = task.get("links") or []
    return links[0] if links else None
