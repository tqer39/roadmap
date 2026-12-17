"""ガントチャート（自前の SVG）。取り組みごとに行をまとめ、依存は矢印でつなぐ。"""

from __future__ import annotations

from datetime import date, timedelta
from html import escape

from .schedule import Slot
from .store import CLOSED, Roadmap, task_url

LABEL_W, DAY_W, ROW_H, GROUP_H, HEAD_H, BAR_H = 400, 30, 30, 32, 44, 16
FONT = 14  # 行ラベルの文字サイズ。clip の幅の見積もりにも使う
PHASE_W = 52
INDENT = 16  # 子の行の字下げ
MAX_INDENT = 6  # これより深い段は同じ字下げにして、ラベルの欄からはみ出さないようにする
RECENT_DAYS = 14  # 最近終わったタスクは文脈として出す
PAST_LIMIT = 21  # これより前は左端で切る
FUTURE_LIMIT = 120  # これより先は右端で切る（遠い期限で図が横に伸びすぎないように）
WEEKDAYS = "月火水木金土日"


def visible_tasks(rm: Roadmap, slug: str, idx, slots: dict[str, Slot], base: date) -> list[str]:
    """取り組みのガントに出すタスク: 開いているもの、最近終わったもの、開いているタスクの依存先、
    それらの親（同じ取り組みの中）。"""
    shown = []
    for t in rm.tasks_of(slug):
        if t["id"] not in slots:
            continue
        if t["status"] not in CLOSED or slots[t["id"]].end > base - timedelta(days=RECENT_DAYS):
            shown.append(t["id"])
    for tid in list(shown):
        for d in idx[tid][0].get("depends_on") or []:
            if d in slots and idx[d][1].slug == slug and d not in shown:
                shown.append(d)
    for tid in list(shown):
        p = idx[tid][0].get("parent")
        while p in slots and idx[p][1].slug == slug and p not in shown:
            shown.append(p)
            p = idx[p][0].get("parent")
    return sorted(shown, key=lambda i: (slots[i].start, slots[i].end, int(i[2:])))


def tree(tids: list[str], idx, slots) -> list[tuple[str, list[str]]]:
    """親の下に子を並べた行の順。各行は (id, 祖先の id を近い順に)。親が行にないものは根にする。"""
    present = set(tids)
    kids: dict[str | None, list[str]] = {}
    for tid in tids:
        p = idx[tid][0].get("parent")
        kids.setdefault(p if p in present else None, []).append(tid)
    for v in kids.values():
        v.sort(key=lambda i: (slots[i].start, slots[i].end, int(i[2:])))
    order: list[tuple[str, list[str]]] = []
    # 深い入れ子でも止まらないよう、再帰せずに積んでたどる
    stack = [(r, []) for r in reversed(kids.get(None, []))]
    while stack:
        tid, anc = stack.pop()
        order.append((tid, anc))
        stack += [(k, [tid, *anc]) for k in reversed(kids.get(tid, []))]
    return order


def svg(
    groups: list[tuple[str, list[str]]], idx, slots, state_of, base: date, clip, phase_order
) -> str:
    rows: list[tuple[str, str]] = []  # ("group", title) または ("task", id)
    ancs: dict[str, list[str]] = {}
    for title, gtids in groups:
        rows.append(("group", title))
        for tid, anc in tree(gtids, idx, slots):
            rows.append(("task", tid))
            ancs[tid] = anc
    has_kids = {a[0] for a in ancs.values() if a}
    tids = [r[1] for r in rows if r[0] == "task"]
    if not tids:
        return '<p class="empty">表示するタスクはありません</p>'

    # 期限も軸の範囲に含める。ただし今日から PAST_LIMIT 日前〜FUTURE_LIMIT 日後で切り、
    # その外の期限は端に日付付きで示す。
    dues = [date.fromisoformat(idx[t][0]["due"]) for t in tids if idx[t][0].get("due")]
    lo, hi = base - timedelta(days=PAST_LIMIT), base + timedelta(days=FUTURE_LIMIT)
    first = min(max(min([slots[t].start for t in tids] + dues), lo), base - timedelta(days=2))
    last = max(
        min(max([slots[t].end for t in tids] + [d + timedelta(days=2) for d in dues]), hi),
        base + timedelta(days=14),
    )
    days = (last - first).days + 1
    width = LABEL_W + days * DAY_W

    def x(d: date) -> float:
        return LABEL_W + (d - first).days * DAY_W

    def xc(d: date) -> float:
        """軸の両端で止めた x。軸の外の日付は端に寄せる。"""
        return x(min(max(d, first), last))

    def outside(s: Slot) -> str:
        """予定が丸ごと軸の外なら、その側（left/right）を返す。"""
        if s.end <= first:
            return "left"
        if s.start >= last:
            return "right"
        return ""

    def edges(tid: str) -> dict[str, str]:
        """軸の外の予定と期限を、左右の端に出す文字にまとめる。"""
        sl, t = slots[tid], idx[tid][0]
        side = outside(sl)
        e: dict[str, list[str]] = {"left": [], "right": []}
        if side:
            e[side].append(f"{sl.start.isoformat()}〜{(sl.end - timedelta(days=1)).isoformat()}")
        if t.get("due"):
            d = date.fromisoformat(t["due"])
            if d + timedelta(days=1) > last:
                e["right"].append(f"期限 {d.isoformat()}")
            elif d < first:
                e["left"].append(f"期限 {d.isoformat()}")
        return {
            "left": "← " + " / ".join(e["left"]) if e["left"] else "",
            "right": " / ".join(e["right"]) + " →" if e["right"] else "",
        }

    def text_w(text: str, size: float = 12) -> float:
        return sum(size * 0.6 if ord(c) < 0x2E80 else size for c in text)

    edge_r, edge_l = x(last) + DAY_W - 14, LABEL_W + 14  # 端の文字の位置（右は右寄せ）
    ex_text = {tid: edges(tid) for tid in tids}

    ys: dict[str, float] = {}
    y = HEAD_H
    for kind, key in rows:
        if kind == "group":
            y += GROUP_H
        else:
            ys[key] = y
            y += ROW_H
    height = y + 6

    out = []
    # 日付の目盛りと週末の帯
    for i in range(days):
        d = first + timedelta(days=i)
        cx = x(d)
        if d.weekday() >= 5:
            out.append(
                f'<rect class="wkend" x="{cx}" y="{HEAD_H}" width="{DAY_W}" height="{height - HEAD_H}"/>'
            )
        if i == 0 or d.day == 1:
            out.append(f'<text class="mon" x="{cx + 2}" y="13">{d.year}-{d.month:02d}</text>')
        out.append(
            f'<text class="day{" we" if d.weekday() >= 5 else ""}" x="{cx + DAY_W / 2}" y="34" '
            f'text-anchor="middle">{d.day}<title>{d.isoformat()}（{WEEKDAYS[d.weekday()]}）</title></text>'
        )
    # 取り組みの見出し行（折りたたみで並べ直すので data-y に元の位置を持たせる）
    y = HEAD_H
    for kind, key in rows:
        if kind == "group":
            out.append(
                f'<g class="grow" data-y="{y}"><rect class="ghead" x="0" y="{y}" width="{width}" '
                f'height="{GROUP_H}"/><text class="gtitle" x="8" y="{y + 21}">{escape(key)}</text></g>'
            )
            y += GROUP_H
        else:
            y += ROW_H
    # 今日の線
    tx = x(base)
    out.append(f'<line class="today" x1="{tx}" y1="18" x2="{tx}" y2="{height}"/>')
    out.append(f'<text class="today-l" x="{tx + 3}" y="13">今日</text>')

    # 依存の矢印の端の x。行ごとに決め、行にも持たせる（たたんだとき、JS が見えている
    # 祖先の行の値で引き直す）。軸の外の予定は、端の文字に重ならないところで止める。
    def src_x(n: str) -> float:
        side = outside(slots[n])
        if side == "left":
            return edge_l + text_w(ex_text[n]["left"]) + 4
        if side == "right":
            return edge_r - text_w(ex_text[n]["right"]) - 4
        return xc(slots[n].end)

    def dst_x(n: str) -> float:
        if outside(slots[n]) == "right":
            return edge_r - text_w(ex_text[n]["right"]) - 4
        return xc(slots[n].start)

    def mid_x(n: str, x1: float, x2: float) -> float:
        return max(LABEL_W + 1, min(x1, x2) - 8) if outside(slots[n]) == "right" else x1 + 6

    # 依存の矢印（バーより先に描いて下に置く）
    for tid in tids:
        t = idx[tid][0]
        for d in t.get("depends_on") or []:
            if d not in ys:
                continue
            x1, x2 = src_x(d), dst_x(tid)
            y1, y2 = ys[d] + ROW_H / 2, ys[tid] + ROW_H / 2
            waiting = idx[d][0]["status"] != "done" and t["status"] not in CLOSED
            # 端が軸の外にある依存は点線にする
            far = " far" if outside(slots[d]) or outside(slots[tid]) else ""
            mid = mid_x(d, x1, x2)
            # 左端では上下から入り、ラベル欄を避ける。
            bend_y = y1 + (ROW_H / 2 if y2 > y1 else -ROW_H / 2)
            tip_y = y2 + (-1 if y2 > y1 else 1) * (BAR_H / 2 + 1)
            if x2 <= LABEL_W + 8:
                path = f"M{x1},{y1} H{mid} V{bend_y} H{LABEL_W + 6} V{tip_y}"
            elif mid < x2 - 1:
                path = f"M{x1},{y1} H{mid} V{y2} H{x2 - 1}"
            else:
                path = f"M{x1},{y1} H{mid} V{bend_y} H{x2 - 8} V{y2} H{x2 - 1}"
            out.append(
                f'<path class="dep{" wait" if waiting else ""}{far}" d="{path}" '
                f'data-f="{d}" data-t="{tid}" '
                f'marker-end="url(#g-arrow)"><title>{d} → {tid}</title></path>'
            )

    # バーと行ラベル
    for tid in tids:
        t, doc = idx[tid]
        s = slots[tid]
        st = state_of(t, idx)
        y0 = ys[tid]
        # 軸の外にはみ出す部分は切る。丸ごと外なら、バーの代わりに端へ向きの印と実際の期間を出す。
        side = outside(s)
        b0, b1 = max(s.start, first), min(s.end, last)
        bx, bw = x(b0), (b1 - b0).days * DAY_W
        cls = f"bar s-{st}{' auto' if s.start_auto else ''}{' open-end' if s.end_auto else ''}"
        cls += " overdue" if s.overdue else ""
        tip = [
            f"{tid} {t['title']}",
            f"{doc.slug} / {t['status']}",
            f"{s.start.isoformat()} 〜 {(s.end - timedelta(days=1)).isoformat()}"
            f"（開始: {'自動' if s.start_auto else '指定'}、終わり: {'自動' if s.end_auto else '指定'}）",
        ]
        if t.get("depends_on"):
            tip.append("依存: " + ", ".join(t["depends_on"]))
        if t.get("blocked_reason"):
            tip.append("止まっている理由: " + t["blocked_reason"])
        if s.overdue:
            tip.append("期限に間に合わない")
        if len(ancs[tid]) > MAX_INDENT:
            tip.append(
                f"階層: {len(ancs[tid]) + 1} 段目（{MAX_INDENT + 1} 段目より深い字下げは省く）"
            )
        title = "<title>" + escape("\n".join(tip)) + "</title>"
        mark = "■ " if st == "stuck" else ""
        ty = y0 + ROW_H / 2 + FONT / 2 - 2
        phase = ""
        if t.get("phase"):
            # 工程は行ラベルの右端に色付きの札で出す（status の色とは別の軸）
            pi = phase_order.index(t["phase"])
            px = LABEL_W - PHASE_W - 6
            phase = (
                f'<rect class="ph-tag ph-{pi}" x="{px}" y="{y0 + 6}" width="{PHASE_W}" '
                f'height="{ROW_H - 12}" rx="9"/><text class="ph-t" x="{px + PHASE_W / 2}" '
                f'y="{ty - 1}" text-anchor="middle">{escape(t["phase"])}</text>'
            )
        due, dx = "", 0.0
        cy = y0 + ROW_H / 2
        late = " late" if s.overdue else ""
        if t.get("due"):
            d = date.fromisoformat(t["due"])
            if first <= d and d + timedelta(days=1) <= last:  # 軸の外の期限は端の文字で出す
                dx = x(d + timedelta(days=1))
                due = (
                    f'<path class="due{late}" '
                    f'd="M{dx},{cy - 7} L{dx + 6},{cy} L{dx},{cy + 7} L{dx - 6},{cy} z"/>'
                )
        if s.summary and not side:
            # 子の期間をまとめた親のバー: 両端が下へ伸びる括弧の形
            yt, r = y0 + 8, bx + bw - 1
            bar = (
                f'<path class="{cls} summary" d="M{bx + 1},{yt} H{r} V{yt + 12} L{r - 6},{yt + 6} '
                f'H{bx + 7} L{bx + 1},{yt + 12} z"/>'
            )
        elif side:
            # 丸ごと軸の外の予定: 端に向きの三角を置く（色は状態）
            ex = x(last) + DAY_W - 2 if side == "right" else LABEL_W + 2
            sg = -1 if side == "right" else 1
            bar = (
                f'<path class="{cls} edge" d="M{ex},{cy} L{ex + 9 * sg},{cy - 7} '
                f'L{ex + 9 * sg},{cy + 7} z"/>'
            )
        else:
            bar = (
                f'<rect class="{cls}" x="{bx + 1}" y="{y0 + (ROW_H - BAR_H) / 2}" '
                f'width="{max(bw - 2, 4)}" height="{BAR_H}" rx="3"/>'
            )
        if ex_text[tid]["right"]:
            due += (
                f'<text class="due-out{late}" x="{edge_r}" y="{ty}" '
                f'text-anchor="end">{escape(ex_text[tid]["right"])}</text>'
            )
        if ex_text[tid]["left"]:
            due += (
                f'<text class="due-out{late}" x="{edge_l}" y="{ty}">'
                f"{escape(ex_text[tid]['left'])}</text>"
            )
        # バーは外部リンクの有無によらず同じ詳細を開き、関連する URL は ↗ から開く。
        url = task_url(t)
        detail = f'href="#task={tid}"'
        depth = len(ancs[tid])
        indent = 8 + INDENT * min(depth, MAX_INDENT)
        tog = ""
        if tid in has_kids:
            tog = (
                f'<text class="tog" x="{indent}" y="{ty}" role="button" '
                f'aria-label="子をたたむ・ひらく">▼</text>'
            )
        ext = ""
        if url:
            ext = (
                f'<a href="{escape(url)}" target="_blank" rel="noopener" aria-label="{tid} の外部リンクを開く">'
                f'<text class="ext" x="{LABEL_W - PHASE_W - 24}" y="{ty}">↗'
                f"<title>{escape(url)}</title></text></a>"
            )
        room = LABEL_W - PHASE_W - 90 - (indent - 8) - 14
        anc = " ".join(ancs[tid])
        out.append(
            f'<g class="row{" parent" if tid in has_kids else ""}" data-id="{tid}" data-y="{y0}" '
            f'data-anc="{anc}" data-sx="{src_x(tid)}" data-dx="{dst_x(tid)}"'
            f"{' data-sr' if side == 'right' else ''}>{title}"
            f'<rect class="hit" x="0" y="{y0}" width="{width}" height="{ROW_H}"/>{tog}'
            f'<a {detail}><text class="lbl s-{st}" x="{indent + 14}" y="{ty}">{mark}'
            f'<tspan class="tid">{tid}</tspan> '
            f"{escape(clip(t['title'], room, FONT))}</text></a>{ext}{phase}"
            f'<a {detail} aria-label="{tid} の詳細を開く">{bar}</a>{due}'
        )
        note_x = max(bx + bw, dx + 8) + 6
        if side:
            pass  # 軸の外の予定は端の文字と重なるので、補足は行のツールチップだけにする
        elif s.overdue:
            out.append(f'<text class="late" x="{note_x}" y="{ty}">期限超過</text>')
        elif st == "stuck" and t.get("blocked_reason"):
            out.append(
                f'<text class="why" x="{note_x}" y="{ty}">'
                f"{escape(clip(t['blocked_reason'], 320, 13))}</text>"
            )
        out.append("</g>")

    return (
        f'<svg class="gantt" viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
        'role="group" aria-label="ガントチャート"><defs><marker id="g-arrow" viewBox="0 0 10 10" refX="9" refY="5" '
        'markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 z" '
        'class="arrowhead"/></marker></defs>'
        f'<line class="split" x1="{LABEL_W}" y1="0" x2="{LABEL_W}" y2="{height}"/>'
        + "".join(out)
        + "</svg>"
    )


def section(
    rm: Roadmap, idx, slots, base: date, state_of, clip, order: list[str], phase_order: list[str]
) -> str:
    per = {s: visible_tasks(rm, s, idx, slots, base) for s in order}
    per = {s: v for s, v in per.items() if v}
    titles = {s: rm.initiatives[s].data["title"] for s in per}

    views = [("all", "すべて", [(titles[s], v) for s, v in per.items()])]
    for s, tids in per.items():
        groups = [(titles[s], tids)]
        # 他の取り組みにある依存先も行として出し、矢印が切れないようにする
        outside: dict[str, list[str]] = {}
        for tid in tids:
            for d in idx[tid][0].get("depends_on") or []:
                if d in slots and idx[d][1].slug != s and d not in outside.get(idx[d][1].slug, []):
                    outside.setdefault(idx[d][1].slug, []).append(d)
        for o, ds in outside.items():
            groups.append((f"{rm.initiatives[o].data['title']}（依存先）", ds))
        views.append((s, titles[s], groups))

    options = "".join(
        f'<option value="{k}">{escape(label)}（{sum(len(g[1]) for g in groups)}）</option>'
        for k, label, groups in views
    )
    blocks = "".join(
        f'<div class="gview" data-g="{k}"{"" if k == "all" else " hidden"}><div class="scroll">'
        f"{svg(groups, idx, slots, state_of, base, clip, phase_order)}</div></div>"
        for k, _, groups in views
    )
    legend = (
        '<span class="lg s-stuck"><i></i>止まっている</span>'
        '<span class="lg s-running"><i></i>動いている</span>'
        '<span class="lg s-ready"><i></i>次にできる</span>'
        '<span class="lg s-idle"><i></i>Backlog など</span>'
        '<span class="lg s-closed"><i></i>閉じた</span>'
        '<span class="lg manual"><i></i>日付を人が決めた</span>'
        '<span class="lg auto"><i></i>開始を自動で置いた</span>'
        '<span class="lg open"><i></i>終わりを自動で見積もった</span>'
        '<span class="lg due"><i></i>期限</span>'
        '<span class="lg sum"><i></i>子をまとめた親</span>'
        + "".join(
            f'<span class="lg ph"><i class="ph-{i}"></i>{escape(p)}</span>'
            for i, p in enumerate(phase_order)
        )
    )
    return f"""
<section id="gantt"><h2>ガントチャート</h2>
<p class="note">日付のないタスクは、今日（{base.isoformat()}）から依存と見積もり（なければ 1 日）で前に詰めて置いています。
矢印は先行タスクから後続タスクへ向かい、赤はまだ終わっていない依存です。行にカーソルを置くと詳しく出ます。
題名とバーを押すとタスクの詳細、↗ は外部リンク（GitHub の Issue・PR など）を開きます。▼ で子をたたみます。</p>
<div class="gbar"><label>取り組み <select id="gantt-filter">{options}</select></label></div>
<div class="legend">{legend}</div>
{blocks}
</section>"""


CSS = """
.gbar{margin:6px 0 10px}
.gbar select{font:inherit;padding:4px 8px;border-radius:6px;border:1px solid var(--line);
background:var(--card);color:var(--fg)}
.gview{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:6px 0}
.gantt text{font-size:14px;fill:var(--fg)}
.gantt .mon{font-weight:bold;fill:var(--muted)}
.gantt .day{font-size:12px;fill:var(--muted)}
.gantt .day.we{fill:var(--stuck)}
.gantt .wkend{fill:var(--line);opacity:.35}
.gantt .ghead{fill:var(--bg)}
.gantt .gtitle{font-weight:bold}
.gantt .split{stroke:var(--line)}
.gantt .today{stroke:var(--stuck);stroke-width:1.5;stroke-dasharray:3 2}
.gantt .today-l{fill:var(--stuck);font-size:12px;font-weight:bold}
.gantt .hit{fill:transparent}
.gantt .row:hover .hit{fill:var(--line);opacity:.4}
.gantt .tid{fill:var(--muted);font-size:12px}
.gantt .lbl.s-stuck{fill:var(--stuck)}
.gantt .lbl.s-closed{fill:var(--muted)}
.gantt .bar{stroke-width:1.5}
.gantt .bar.s-stuck{fill:var(--stuck);stroke:var(--stuck)}
.gantt .bar.s-running{fill:var(--run);stroke:var(--run)}
.gantt .bar.s-ready{fill:var(--ready);stroke:var(--ready)}
.gantt .bar.s-idle{fill:var(--idle);stroke:var(--idle)}
.gantt .bar.s-closed{fill:var(--closed);stroke:var(--closed)}
.gantt .bar.auto{fill-opacity:.5}
.gantt .bar.open-end{stroke-dasharray:4 2}
.gantt .bar.s-stuck{stroke-width:2.5}
.gantt .bar.overdue{stroke:var(--stuck);stroke-width:2.5}
.gantt .late,.gantt .why{fill:var(--stuck);font-size:13px}
.gantt .due{fill:var(--fg);stroke:var(--bg);stroke-width:1}
.gantt .due.late{fill:var(--stuck)}
.gantt .due-out{font-size:12px;fill:var(--muted)}
.gantt .due-out.late{fill:var(--stuck)}
.gantt .ph-tag{opacity:.9}
.gantt .ph-t{font-size:12px;fill:#fff;font-weight:bold}
.lg.due i{background:var(--fg);transform:rotate(45deg) scale(.8)}
.gantt .dep{fill:none;stroke:var(--idle);stroke-width:1.2}
.gantt .dep.wait{stroke:var(--stuck)}
.gantt .dep.far{stroke-dasharray:2 3}
.gantt .bar.edge{stroke-width:0}
.lg.manual i{background:var(--run)}
.lg.auto i{background:var(--run);opacity:.5}
.lg.open i{background:transparent;border:1.5px dashed var(--run)}
.gantt a{cursor:pointer}
.gantt a:hover .lbl{text-decoration:underline}
.gantt .tog{cursor:pointer;fill:var(--muted);user-select:none;font-size:11px}
.gantt .tog:hover{fill:var(--fg)}
.gantt .ext{fill:var(--run);font-size:13px}
.gantt .bar.summary{fill-opacity:1;stroke-width:0}
.gantt .row.parent .lbl{font-weight:bold}
.lg.sum i{height:6px;border-radius:0;background:var(--fg)}
"""

JS = (
    """
const gf=document.getElementById('gantt-filter');
if(gf)gf.addEventListener('change',()=>document.querySelectorAll('.gview').forEach(v=>{
  v.hidden=v.dataset.g!==gf.value;}));
// 子をたたむ・ひらく。隠した行を詰めて並べ直し、依存の矢印は見えている祖先の行へつなぎ直す。
function ganttLayout(svg){
  const fold=new Set([...svg.querySelectorAll('.row.fold')].map(g=>g.dataset.id));
  const pos={};let y=HEAD;
  const shift=(g,to)=>g.setAttribute('transform',`translate(0,${to-Number(g.dataset.y)})`);
  svg.querySelectorAll('.grow,.row').forEach(g=>{
    if(g.classList.contains('grow')){shift(g,y);y+=GROUP;return;}
    const anc=g.dataset.anc?g.dataset.anc.split(' '):[];
    const hide=anc.some(a=>fold.has(a));
    g.style.display=hide?'none':'';
    if(!hide){shift(g,y);pos[g.dataset.id]=y;y+=ROW;}
  });
  const h=y+6;
  svg.setAttribute('height',h);
  svg.setAttribute('viewBox',`0 0 ${svg.viewBox.baseVal.width} ${h}`);
  svg.querySelectorAll('.wkend').forEach(r=>r.setAttribute('height',h-HEAD));
  svg.querySelectorAll('.today,.split').forEach(l=>l.setAttribute('y2',h));
  const seen=id=>{
    const g=svg.querySelector(`.row[data-id="${id}"]`);if(!g)return null;
    if(id in pos)return id;
    return (g.dataset.anc||'').split(' ').find(a=>a in pos)||null;
  };
  svg.querySelectorAll('.dep').forEach(p=>{
    const f=seen(p.dataset.f),t=seen(p.dataset.t);
    if(!f||!t||f===t){p.style.display='none';return;}
    p.style.display='';
    // 端の x も、つなぐ先の行（たたんだときは祖先の行）の値を使う
    const rf=svg.querySelector(`.row[data-id="${f}"]`),rt=svg.querySelector(`.row[data-id="${t}"]`);
    const x1=Number(rf.dataset.sx),x2=Number(rt.dataset.dx);
    const mid='sr' in rf.dataset?Math.max(LABEL+1,Math.min(x1,x2)-8):x1+6;
    const y1=pos[f]+ROW/2,y2=pos[t]+ROW/2;
    const bendY=y1+(y2>y1?ROW/2:-ROW/2);
    const tipY=y2+(y2>y1?-1:1)*(BAR/2+1);
    p.setAttribute('d',x2<=LABEL+8?`M${x1},${y1} H${mid} V${bendY} H${LABEL+6} V${tipY}`:
      mid<x2-1?`M${x1},${y1} H${mid} V${y2} H${x2-1}`:
      `M${x1},${y1} H${mid} V${bendY} H${x2-8} V${y2} H${x2-1}`);
  });
}
document.querySelectorAll('svg.gantt').forEach(svg=>svg.addEventListener('click',e=>{
  const tg=e.target.closest('.tog');if(!tg)return;
  const g=tg.closest('.row');g.classList.toggle('fold');
  tg.textContent=g.classList.contains('fold')?'▶':'▼';
  ganttLayout(svg);
}));
""".replace("HEAD", str(HEAD_H))
    .replace("GROUP", str(GROUP_H))
    .replace("ROW", str(ROW_H))
    .replace("BAR", str(BAR_H))
    .replace("LABEL", str(LABEL_W))
)
