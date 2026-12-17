"""1 枚の HTML を生成する。外部の CSS・JS・フォントは読まない。"""

from __future__ import annotations

import json
from datetime import datetime, timedelta
from html import escape

from . import gantt
from .schedule import schedule, today
from .store import (
    CLOSED,
    RUNNING,
    Roadmap,
    blocking_counts,
    children_map,
    effective_deps,
    is_ready,
    is_stuck,
    leaf_tasks,
    phases,
    progress,
    task_url,
    unmet_deps,
)

STATUS_LABEL = {
    "backlog": "Backlog",
    "todo": "Todo",
    "in_progress": "進行中",
    "in_review": "レビュー中",
    "done": "完了",
    "canceled": "中止",
}

NODE_W, NODE_H, COL_GAP, ROW_GAP, PAD = 300, 54, 70, 10, 8


def state_of(t: dict, idx) -> str:
    """表示上の状態。色分けと絞り込みに使う。"""
    if t["status"] in CLOSED:
        return "closed"
    if is_stuck(t, idx):
        return "stuck"
    if t["status"] in RUNNING:
        return "running"
    if is_ready(t, idx):
        return "ready"
    return "idle"


MAX_NEST = 6  # カードでこれより深い段は字下げを増やさない（カードの幅からはみ出さないように）
URGENCY = ("stuck", "running", "ready", "idle")  # 親子のまとまりを、どの欄に出すかの優先順


def phase_tag(t: dict, order: list[str]) -> str:
    if not t.get("phase"):
        return ""
    return f'<span class="ph ph-{order.index(t["phase"])}">{escape(t["phase"])}</span>'


def phase_row(tasks: list[dict], order: list[str]) -> str:
    """工程ごとの「done/件数」。最初のまだ終わっていない工程を「いま」として目立たせる。"""
    live = [t for t in tasks if t["status"] != "canceled"]
    unset = sum(1 for t in live if not t.get("phase"))
    if unset == len(live):
        return f'<div class="phases none">工程: 未設定（{unset} 件）</div>' if live else ""
    current = next(
        (p for p in order if any(t.get("phase") == p and t["status"] != "done" for t in live)), None
    )
    chips = []
    for i, p in enumerate(order):
        mine = [t for t in live if t.get("phase") == p]
        if not mine:
            chips.append(f'<span class="chip empty"><i class="ph-{i}"></i>{escape(p)} –</span>')
            continue
        done = sum(1 for t in mine if t["status"] == "done")
        cls = "cur" if p == current else ("ok" if done == len(mine) else "")
        here = " <b>いま</b>" if p == current else ""
        chips.append(
            f'<span class="chip {cls}"><i class="ph-{i}"></i>{escape(p)} {done}/{len(mine)}{here}</span>'
        )
    if unset:
        chips.append(f'<span class="chip empty">未設定 {unset}</span>')
    return f'<div class="phases">{"".join(chips)}</div>'


def task_li(t: dict, idx, order: list[str], kids=None, shown=None) -> str:
    """1 件のタスク。shown（同じカードで開いているタスク）に子があれば、その下に入れ子で並べる。

    深い入れ子でも止まらないよう、再帰せずに子から先に組み立てる。
    """
    kids, shown = kids or {}, shown or set()
    html: dict[str, str] = {}
    stack = [(t["id"], False, 0)]
    while stack:
        tid, built, depth = stack.pop()
        sub = [k for k in kids.get(tid, []) if k in shown]
        if not built:
            stack.append((tid, True, depth))
            stack += [(k, False, depth + 1) for k in sub]
            continue
        inner = "".join(html.pop(k) for k in sub)
        html[tid] = _li(idx[tid][0], idx, order, kids, inner if sub else None, depth)
    return html[t["id"]]


def _li(t: dict, idx, order: list[str], kids, inner: str | None, depth: int = 0) -> str:
    url = task_url(t)
    title = escape(t["title"])
    if url:
        title = f'<a href="{escape(url)}" target="_blank" rel="noopener">{title}</a>'
    st = state_of(t, idx)
    reason = ""
    if st == "stuck":
        parts = []
        if t.get("blocked_reason"):
            parts.append(escape(t["blocked_reason"]))
        if deps := unmet_deps(t, idx):
            parts.append("依存待ち: " + ", ".join(f"<code>{d}</code>" for d in deps))
        reason = f'<div class="reason">{" / ".join(parts)}</div>' if parts else ""
    nested = ""
    if kids.get(t["id"]):
        ls = leaf_tasks(t["id"], idx, kids)
        done = sum(1 for x in ls if x["status"] == "done")
        head = f"子 {done}/{len(ls)} 完了"
        nested = (
            f'<details class="kids{" deep" if depth >= MAX_NEST else ""}" open>'
            f"<summary>{head}</summary><ul>{inner}</ul></details>"
            if inner is not None
            else f'<div class="kids">{head}</div>'
        )
    return (
        f'<li class="task s-{st}"><a class="tid" href="#task={t["id"]}" title="詳細">'
        f'<code>{t["id"]}</code></a><span class="st">{STATUS_LABEL[t["status"]]}</span>'
        f"{phase_tag(t, order)} {title}{reason}{nested}</li>"
    )


def card(rm: Roadmap, slug: str, idx, order: list[str], kids) -> str:
    data = rm.initiatives[slug].data
    tasks = rm.tasks_of(slug)
    open_tasks = [t for t in tasks if t["status"] not in CLOSED]
    done, total = progress(tasks, idx, kids)
    pct = round(done * 100 / total) if total else 0
    # 子は親の下に入れ子で出す。欄（いま動いている など）は、まとまりの中で最も急ぐ状態で決める。
    shown = {t["id"] for t in open_tasks}
    roots = [t for t in open_tasks if t.get("parent") not in shown]

    def subtree(tid: str) -> list[str]:
        out, stack = [], [tid]
        while stack:
            n = stack.pop()
            out.append(n)
            stack += [k for k in kids.get(n, []) if k in shown]
        return out

    def urgency(t: dict) -> str:
        states = {state_of(idx[i][0], idx) for i in subtree(t["id"])}
        return next(k for k in URGENCY if k in states)

    groups = {k: [t for t in roots if urgency(t) == k] for k in URGENCY}

    def li(t: dict) -> str:
        return task_li(t, idx, order, kids, shown)

    def section(key: str, label: str, limit: int | None = None) -> str:
        items = groups[key]
        if not items:
            return ""
        head, rest = (items[:limit], items[limit:]) if limit else (items, [])
        lis = "".join(li(t) for t in head)
        more = ""
        if rest:
            more = (
                f'<details class="more"><summary>ほか {len(rest)} 件</summary><ul>'
                + "".join(li(t) for t in rest)
                + "</ul></details>"
            )
        return (
            f'<section class="grp g-{key}"><h4>{label} <span class="n">{len(items)}</span></h4>'
            f"<ul>{lis}</ul>{more}</section>"
        )

    idle = ""
    if groups["idle"]:
        lis = "".join(li(t) for t in groups["idle"])
        idle = (
            f'<details class="grp g-idle"><summary>Backlog など {len(groups["idle"])} 件</summary>'
            f"<ul>{lis}</ul></details>"
        )
    meta = " · ".join(escape(str(data[k])) for k in ("environment", "target") if data.get(k))
    empty = "" if open_tasks else '<p class="empty">開いているタスクはありません</p>'
    return f"""
<article class="card" data-status="{data["status"]}">
  <header>
    <h3>{escape(data["title"])}</h3>
    <span class="badge b-{data["status"]}">{data["status"]}</span>
  </header>
  <p class="summary">{escape(data.get("summary") or "")}</p>
  <div class="progress" title="{done}/{total} 完了"><div style="width:{pct}%"></div></div>
  <div class="pmeta"><span>{done}/{total} 完了（{pct}%）</span><span>{meta}</span></div>
  {phase_row(tasks, order)}
  {section("running", "いま動いている", limit=6)}
  {section("ready", "次にやること", limit=3)}
  {section("stuck", "止まっている")}
  {idle}{empty}
  <footer><code>{"API（D1）" if rm.source == "api" else f"initiatives/{slug}.yaml"}</code></footer>
</article>"""


def clip(text: str, max_px: float, size: float = 12) -> str:
    """SVG の text は折り返さないので、全角は 1 文字 size、半角はその 6 割と見積もって切り詰める。"""
    width = 0.0
    for i, ch in enumerate(text):
        width += size * 0.6 if ord(ch) < 0x2E80 else size
        if width > max_px:
            return text[:i] + "…"
    return text


def components(idx) -> list[list[str]]:
    """depends_on でつながったタスクのまとまり（弱連結成分）。"""
    adj: dict[str, set[str]] = {}
    for tid, (t, _) in idx.items():
        for d in t.get("depends_on") or []:
            adj.setdefault(tid, set()).add(d)
            adj.setdefault(d, set()).add(tid)
    seen: set[str] = set()
    comps = []
    for start in sorted(adj, key=lambda i: int(i[2:])):
        if start in seen:
            continue
        comp, stack = [], [start]
        seen.add(start)
        while stack:
            n = stack.pop()
            comp.append(n)
            for m in adj[n] - seen:
                seen.add(m)
                stack.append(m)
        comps.append(comp)
    return comps


def graph_svg(comp: list[str], idx, blocks: dict[str, int]) -> str:
    layer: dict[str, int] = {}

    def depth(n: str) -> int:
        if n not in layer:
            deps = [d for d in idx[n][0].get("depends_on") or [] if d in idx]
            layer[n] = 1 + max((depth(d) for d in deps), default=-1)
        return layer[n]

    cols: dict[int, list[str]] = {}
    for n in comp:
        cols.setdefault(depth(n), []).append(n)
    pos = {}
    for c, nodes in cols.items():
        nodes.sort(key=lambda i: (idx[i][1].slug, int(i[2:])))
        for r, n in enumerate(nodes):
            pos[n] = (PAD + c * (NODE_W + COL_GAP), PAD + r * (NODE_H + ROW_GAP))
    width = PAD * 2 + len(cols) * NODE_W + (len(cols) - 1) * COL_GAP
    height = PAD * 2 + max(len(v) for v in cols.values()) * (NODE_H + ROW_GAP) - ROW_GAP

    edges = []
    for n in comp:
        t = idx[n][0]
        for d in t.get("depends_on") or []:
            if d not in pos:
                continue
            x1, y1 = pos[d][0] + NODE_W, pos[d][1] + NODE_H / 2
            x2, y2 = pos[n][0], pos[n][1] + NODE_H / 2
            mx = (x1 + x2) / 2
            waiting = idx[d][0]["status"] != "done" and t["status"] not in CLOSED
            edges.append(
                f'<path class="edge{" wait" if waiting else ""}" '
                f'd="M{x1},{y1} C{mx},{y1} {mx},{y2} {x2},{y2}" marker-end="url(#arrow)"/>'
            )
    nodes = []
    for n in comp:
        t, doc = idx[n]
        x, y = pos[n]
        title = clip(t["title"], NODE_W - 24, 14)
        badge = ""
        if blocks.get(n):
            badge = (
                f'<text class="nb" x="{x + NODE_W - 6}" y="{y + 19}" text-anchor="end">'
                f"{blocks[n]} 件を止めている</text>"
            )
        nodes.append(
            f'<g class="node s-{state_of(t, idx)}"><title>{escape(n)} {escape(t["title"])}\n'
            f"{escape(doc.slug)} / {STATUS_LABEL[t['status']]}"
            f"{(chr(10) + escape(t['blocked_reason'])) if t.get('blocked_reason') else ''}</title>"
            f'<rect x="{x}" y="{y}" width="{NODE_W}" height="{NODE_H}" rx="6"/>'
            f'<text class="nid" x="{x + 8}" y="{y + 19}">{n} · {STATUS_LABEL[t["status"]]}</text>'
            f'{badge}<text class="nt" x="{x + 8}" y="{y + 41}">{escape(title)}</text></g>'
        )
    return (
        f'<svg viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img">'
        '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" '
        'markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" '
        'class="arrowhead"/></marker></defs>' + "".join(edges) + "".join(nodes) + "</svg>"
    )


def graph_section(idx) -> str:
    blocks = blocking_counts(idx)
    live, closed = [], []
    for comp in components(idx):
        open_n = sum(1 for n in comp if idx[n][0]["status"] not in CLOSED)
        slugs = sorted({idx[n][1].slug for n in comp})
        head = (
            f'<h4>{escape(", ".join(slugs))} <span class="n">{len(comp)} 件・開いている '
            f"{open_n} 件</span></h4>"
        )
        block = f'<div class="graph">{head}<div class="scroll">{graph_svg(comp, idx, blocks)}</div></div>'
        (live if open_n else closed).append(block)
    done = ""
    if closed:
        done = (
            f"<details><summary>すべて閉じた依存のまとまり {len(closed)} 件</summary>"
            f"{''.join(closed)}</details>"
        )
    legend = "".join(
        f'<span class="lg s-{k}"><i></i>{label}</span>'
        for k, label in [
            ("stuck", "止まっている"),
            ("running", "動いている"),
            ("ready", "次にできる"),
            ("idle", "Backlog など"),
            ("closed", "閉じた"),
        ]
    )
    return (
        '<section id="deps"><h2>依存関係</h2><p class="note">左から右へ「先に終える → 後でできる」。'
        f'赤い線はまだ終わっていない依存です。</p><div class="legend">{legend}</div>'
        f"{''.join(live) or '<p>開いている依存はありません</p>'}{done}</section>"
    )


CSS = """
:root{--bg:#f6f7f9;--fg:#1d2330;--muted:#667085;--card:#fff;--line:#d9dde5;
--run:#2563eb;--stuck:#d92d20;--ready:#079455;--idle:#98a2b3;--closed:#c0c5cf;--bar:#079455}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e6e8ec;--muted:#98a2b3;--card:#181b22;
--line:#2c313c;--run:#5b8def;--stuck:#f97066;--ready:#32d583;--idle:#667085;--closed:#3a404c;--bar:#32d583}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 -apple-system,BlinkMacSystemFont,
"Hiragino Sans","Noto Sans JP",sans-serif}
header.top{padding:20px 24px 8px}
h1{margin:0;font-size:24px}
.gen{color:var(--muted);font-size:14px}
.stats{display:flex;gap:12px;flex-wrap:wrap;margin:12px 0}
.stat{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 14px}
.stat b{font-size:22px;display:block}
.filters{position:sticky;top:0;z-index:2;background:var(--bg);padding:8px 24px;display:flex;
gap:8px;flex-wrap:wrap;border-bottom:1px solid var(--line)}
.filters button{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:999px;
padding:6px 14px;cursor:pointer;font:inherit}
.filters button[aria-pressed=true]{background:var(--fg);color:var(--bg)}
main{padding:16px 24px 40px}
h2{font-size:20px;margin:24px 0 8px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(380px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;
display:flex;flex-direction:column;gap:6px;min-width:0}
.card header{display:flex;justify-content:space-between;gap:8px;align-items:flex-start}
.card h3{margin:0;font-size:18px}
.summary{margin:0;color:var(--muted);font-size:15px}
.badge{font-size:13px;border:1px solid var(--line);border-radius:999px;padding:1px 8px;color:var(--muted)}
.progress{height:6px;background:var(--line);border-radius:3px;overflow:hidden}
.progress div{height:100%;background:var(--bar)}
.pmeta{display:flex;justify-content:space-between;color:var(--muted);font-size:14px}
.grp h4,.grp summary{margin:6px 0 2px;font-size:14px;color:var(--muted);cursor:default}
.grp summary{cursor:pointer}
.g-running h4{color:var(--run)}.g-stuck h4{color:var(--stuck)}.g-ready h4{color:var(--ready)}
.n{font-weight:normal;color:var(--muted)}
ul{list-style:none;margin:0;padding:0}
.task{padding:3px 0 3px 8px;border-left:3px solid var(--idle);margin:2px 0;font-size:15px;
overflow-wrap:anywhere}
.task.s-running{border-color:var(--run)}.task.s-stuck{border-color:var(--stuck)}
.task.s-ready{border-color:var(--ready)}
.task code{color:var(--muted);margin-right:6px;font-size:14px}
.st{font-size:13px;color:var(--muted);margin-right:4px}
.reason{color:var(--stuck);font-size:14px}
.more,.empty{color:var(--muted);font-size:14px}
.more summary{cursor:pointer;padding-left:8px}
a{color:inherit;text-decoration-color:var(--line)}
footer code{color:var(--muted);font-size:13px}
.note{color:var(--muted);margin:0 0 8px}
.legend{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:10px;font-size:14px}
.lg i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:4px;vertical-align:-1px}
.lg.s-stuck i{background:var(--stuck)}.lg.s-running i{background:var(--run)}
.lg.s-ready i{background:var(--ready)}.lg.s-idle i{background:var(--idle)}.lg.s-closed i{background:var(--closed)}
.graph{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:10px 0}
.graph h4{margin:0 0 6px;font-size:15px}
.scroll{overflow-x:auto}
svg text{font-size:14px;fill:var(--fg)}
.node rect{fill:var(--card);stroke:var(--idle);stroke-width:1.5}
.node.s-stuck rect{stroke:var(--stuck);stroke-width:2.5}
.node.s-running rect{stroke:var(--run);stroke-width:2}
.node.s-ready rect{stroke:var(--ready);stroke-width:2}
.node.s-closed rect{stroke:var(--closed);stroke-dasharray:4 3}
.node.s-closed text{fill:var(--muted)}
.nid{fill:var(--muted)!important;font-size:13px!important}
.nb{fill:var(--stuck)!important;font-size:13px!important;font-weight:bold}
.edge{fill:none;stroke:var(--closed);stroke-width:1.3}
.edge.wait{stroke:var(--stuck);stroke-width:1.6}
.arrowhead{fill:var(--muted)}
body[data-filter=running] .card:not(:has(.task.s-running)),
body[data-filter=stuck] .card:not(:has(.task.s-stuck)),
body[data-filter=ready] .card:not(:has(.task.s-ready)){display:none}
body[data-filter=running] .card .grp:not(:has(.task.s-running)),
body[data-filter=stuck] .card .grp:not(:has(.task.s-stuck)),
body[data-filter=ready] .card .grp:not(:has(.task.s-ready)){display:none}
body[data-filter=running] #deps,body[data-filter=ready] #deps{display:none}
.views,.cf{display:flex;gap:8px;flex-wrap:wrap}
.views{padding-right:12px;margin-right:4px;border-right:1px solid var(--line)}
body[data-view=gantt] #cards-view,body[data-view=gantt] .cf,body[data-view=cards] #gantt{display:none}
.zoom{margin-left:auto;display:flex;gap:2px;align-items:center}
.filters .zoom button{width:32px;height:32px;padding:0;border:none;background:transparent;
color:var(--muted);font-size:20px;line-height:1;border-radius:6px}
.filters .zoom button:hover{background:var(--card);color:var(--fg)}
#scaled{zoom:var(--z,1)}
.ph{display:inline-block;font-size:12px;color:#fff;border-radius:999px;padding:0 7px;margin-right:4px;
font-weight:bold;vertical-align:1px}
.phases{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0;font-size:13px}
.phases.none{color:var(--muted)}
.chip{border:1px solid var(--line);border-radius:999px;padding:1px 9px;white-space:nowrap}
.chip i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px;vertical-align:0}
.chip.empty{color:var(--muted);opacity:.7}
.chip.ok{color:var(--muted)}
.chip.cur{border-color:var(--fg);font-weight:bold}
.chip.cur b{color:var(--run);font-size:12px}
.ph-0{background:#8b5cf6;fill:#8b5cf6}.ph-1{background:#0891b2;fill:#0891b2}
.ph-2{background:#d97706;fill:#d97706}.ph-3{background:#db2777;fill:#db2777}
.ph-4{background:#059669;fill:#059669}
.task a.tid{text-decoration:none}
.task a.tid:hover code{color:var(--fg);text-decoration:underline}
.kids{margin:2px 0 0;font-size:13px;color:var(--muted)}
.kids summary{cursor:pointer}
.kids ul{margin-left:6px}
.kids.deep>ul{margin-left:-11px}
#detail{position:fixed;top:0;right:0;bottom:0;width:min(460px,100vw);z-index:5;background:var(--card);
border-left:1px solid var(--line);box-shadow:-6px 0 24px rgba(0,0,0,.18);padding:16px 20px;
overflow-y:auto;zoom:var(--z,1)}
#detail h3{margin:0 28px 10px 0;font-size:18px}
#detail .close{position:absolute;top:10px;right:12px;border:none;background:transparent;color:var(--muted);
font-size:22px;cursor:pointer}
#detail dl{display:grid;grid-template-columns:7em 1fr;gap:6px 10px;margin:0;font-size:15px}
#detail dt{color:var(--muted)}
#detail dd{margin:0;overflow-wrap:anywhere}
#detail dd a{margin-right:8px;white-space:nowrap}
#detail .reason{font-size:15px}
@media (max-width:600px){header.top,main,.filters{padding-left:16px;padding-right:16px}
.cards{grid-template-columns:1fr}}
"""

JS = """
// 文字の大きさ。選んだ倍率はこのブラウザに覚えておく（保存できない環境でも表示は動く）。
const ZOOMS=[0.8,0.9,1,1.15,1.3,1.5,1.75];
let zi=ZOOMS.indexOf(1);
try{const v=parseFloat(localStorage.getItem('roadmap-zoom'));if(ZOOMS.includes(v))zi=ZOOMS.indexOf(v);}catch(e){}
function applyZoom(){
  document.documentElement.style.setProperty('--z',ZOOMS[zi]);
  try{localStorage.setItem('roadmap-zoom',ZOOMS[zi]);}catch(e){}
}
document.querySelectorAll('.zoom button').forEach(b=>b.addEventListener('click',()=>{
  zi=Math.min(ZOOMS.length-1,Math.max(0,zi+Number(b.dataset.z)));applyZoom();
}));
applyZoom();
document.querySelectorAll('.cf button').forEach(b=>b.addEventListener('click',()=>{
  document.body.dataset.filter=b.dataset.f;
  document.querySelectorAll('.cf button').forEach(x=>x.setAttribute('aria-pressed',x===b));
}));
document.querySelectorAll('.views button').forEach(b=>b.addEventListener('click',()=>{
  document.body.dataset.view=b.dataset.v;
  document.querySelectorAll('.views button').forEach(x=>x.setAttribute('aria-pressed',x===b));
}));
// タスクの詳細。#task=T-n で開く（カードとガントのどちらからでも）。中身は埋め込んだ JSON から作る。
const TASKS=JSON.parse(document.getElementById('task-data').textContent);
const detail=document.getElementById('detail');
function el(tag,text,cls){const e=document.createElement(tag);if(text!=null)e.textContent=text;
  if(cls)e.className=cls;return e;}
function ref(id){const a=el('a',id);a.href='#task='+id;if(TASKS[id])a.title=TASKS[id].title;return a;}
function showDetail(){
  const m=location.hash.match(/^#task=(T-[0-9]+)$/);const t=m&&TASKS[m[1]];
  if(!t){detail.hidden=true;return;}
  const body=detail.querySelector('.d-body');body.replaceChildren(el('h3',t.id+' '+t.title));
  const dl=el('dl');
  const row=(k,v)=>{if(v==null||v===''||(Array.isArray(v)&&!v.length))return;
    const dd=el('dd');(Array.isArray(v)?v:[v]).forEach(x=>dd.append(x,' '));dl.append(el('dt',k),dd);};
  row('状態',t.status);row('取り組み',t.initiative);row('工程',t.phase);
  row('日程',t.span);row('期限',t.due);row('見積もり',t.estimate?t.estimate+' 日':null);
  row('完了日',t.completed);row('環境',t.environment);
  if(t.blocked_reason)row('止まっている理由',el('span',t.blocked_reason,'reason'));
  row('親',t.parent?ref(t.parent):null);row('子',t.children.map(ref));
  row('依存',t.depends_on.map(ref));row('親から引き継ぐ依存',t.inherited.map(ref));row('待たせている',t.blocks.map(ref));
  row('リンク',t.links.map(u=>{const a=el('a',u);a.href=u;a.target='_blank';a.rel='noopener';
    return a;}));
  row('メモ',t.notes);
  body.append(dl);detail.hidden=false;
}
detail.querySelector('.close').addEventListener('click',()=>{
  history.replaceState(null,'',location.pathname+location.search);showDetail();});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!detail.hidden)
  detail.querySelector('.close').click();});
addEventListener('hashchange',showDetail);showDetail();
"""


def task_data(rm: Roadmap, idx, slots, kids) -> str:
    """詳細の表示に使う JSON。</script> で閉じられないように < を逃がす。"""
    blocked_by: dict[str, list[str]] = {}
    for tid, (t, _) in idx.items():
        for d in t.get("depends_on") or []:
            blocked_by.setdefault(d, []).append(tid)
    data = {}
    for tid, (t, doc) in idx.items():
        s = slots.get(tid)
        span = None
        if s:
            span = f"{s.start.isoformat()} 〜 {(s.end - timedelta(days=1)).isoformat()}"
            span += "（子の期間）" if s.summary else ("（自動）" if s.start_auto else "")
        notes = rm.notes_path(tid)
        data[tid] = {
            "id": tid,
            "title": t["title"],
            "status": STATUS_LABEL[t["status"]],
            "initiative": rm.initiatives[doc.slug].data["title"]
            if doc.slug in rm.initiatives
            else doc.slug,
            "phase": t.get("phase"),
            "span": span,
            "due": t.get("due"),
            "estimate": t.get("estimate"),
            "completed": t.get("completed"),
            "environment": t.get("environment"),
            "blocked_reason": t.get("blocked_reason"),
            "parent": t.get("parent"),
            "children": kids.get(tid, []),
            "depends_on": t.get("depends_on") or [],
            "inherited": [
                d for d in effective_deps(t, idx) if d not in (t.get("depends_on") or [])
            ],
            "blocks": blocked_by.get(tid, []),
            "links": t.get("links") or [],
            "notes": str(notes.relative_to(rm.root))
            if rm.source == "yaml" and notes.exists()
            else None,
        }
    return json.dumps(data, ensure_ascii=False).replace("<", "\\u003c")


def render(rm: Roadmap) -> str:
    idx = rm.task_index()
    order = phases(rm.root)
    kids = children_map(idx)
    base = today()
    slots = schedule(idx, base)
    open_tasks = [t for t, _ in idx.values() if t["status"] not in CLOSED]
    counts = {
        k: sum(1 for t in open_tasks if state_of(t, idx) == k)
        for k in ("running", "stuck", "ready")
    }
    active = [s for s, d in rm.initiatives.items() if d.data["status"] in ("active", "paused")]
    finished = [s for s in rm.initiatives if s not in active]

    def key(s):
        tasks = rm.tasks_of(s)
        return (-sum(1 for t in tasks if state_of(t, idx) in ("running", "stuck", "ready")), s)

    cards = "".join(card(rm, s, idx, order, kids) for s in sorted(active, key=key))
    rest = ""
    if finished:
        rest = (
            f"<details><summary>終わった・やめた取り組み {len(finished)} 件</summary>"
            f'<div class="cards">{"".join(card(rm, s, idx, order, kids) for s in finished)}</div></details>'
        )
    stats = "".join(
        f'<div class="stat"><b>{v}</b>{label}</div>'
        for v, label in [
            (len(active), "進めている取り組み"),
            (counts["running"], "いま動いている"),
            (counts["stuck"], "止まっている"),
            (counts["ready"], "次にできる"),
            (len(open_tasks), "開いているタスク"),
        ]
    )
    buttons = "".join(
        f'<button data-f="{f}" aria-pressed="{"true" if f == "all" else "false"}">{label}</button>'
        for f, label in [
            ("all", "すべて"),
            ("running", "いま動いている"),
            ("stuck", "止まっている"),
            ("ready", "次にできる"),
        ]
    )
    views = "".join(
        f'<button data-v="{v}" aria-pressed="{"true" if v == "cards" else "false"}">{label}</button>'
        for v, label in [("cards", "カード"), ("gantt", "ガント")]
    )
    now = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M %Z")
    return f"""<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Roadmap</title><style>{CSS}{gantt.CSS}</style></head>
<body data-filter="all" data-view="cards">
<div id="scaled">
<header class="top"><h1>Roadmap</h1><div class="gen">生成 {now}・正本は {"API（D1）" if rm.source == "api" else "YAML（サンプル・移行用）"}</div>
<div class="stats">{stats}</div></header>
<nav class="filters"><span class="views">{views}</span><span class="cf">{buttons}</span>
<span class="zoom"><button data-z="-1" title="文字を小さく" aria-label="文字を小さく">−</button>
<button data-z="1" title="文字を大きく" aria-label="文字を大きく">+</button></span></nav>
<main>
<div id="cards-view">
<h2>取り組み</h2><div class="cards">{cards}</div>{rest}
{graph_section(idx)}
</div>
{gantt.section(rm, idx, slots, base, state_of, clip, sorted(active, key=key), order)}
</main>
</div>
<aside id="detail" hidden aria-label="タスクの詳細"><button class="close" aria-label="閉じる">×</button>
<div class="d-body"></div></aside>
<script type="application/json" id="task-data">{task_data(rm, idx, slots, kids)}</script>
<script>{JS}{gantt.JS}</script>
</body></html>
"""
