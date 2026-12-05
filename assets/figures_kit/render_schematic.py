#!/usr/bin/env python3
r"""科研论文示意图渲染器：由**实测文字尺寸**驱动的布局 + **程序化出厂校验**。

## 边界（与 Diagram-IR 渲染器同一分工）

> Agent 决定 **画什么**（节点/连线/车道/标注 → JSON），渲染器决定 **怎么画**。

读 stdin 里的 JSON spec，输出到论文的 `figures/` 与 `latex/figures/`。
本文件是 `research_schematic` 的**唯一绘图实现**，随插件发行，
所以任何工作区都用同一套样式，不再出现"某个工作区自己一份 kit"。

## 视觉样式（v0.8.1）

`style.preset` 二选一，默认 `soft`（参考 paper-hmem-tpami 的架构图）：

  · `soft`：淡底 `#f7f8fa` + 细边 `#d7dee5`、单行常规体 9pt、深蓝 `#244f78`
    空心 V 箭头、拐角倒圆、框内线描图标、分栏子图号；
  · `wire`：v0.8.0 及以前的白底黑框小圆角、粗体标题 + 灰描述（兼容旧图）。

`style` 还可按图覆盖：`boxFill / boxEdge / boxLw / rounding / labelPt / descPt /
labelWeight / text / muted / connector / connectorLw / arrow / arrowScale / corner / icon / family`。

## spec（stdin JSON）

```json
{
  "paperId": "paper-d2-method",
  "name": "fig_lhrdp_overview",
  "title": "LH-RDP and Decision Replay",
  "style": { "preset": "soft" },
  "size": [3.30, 1.90],
  "margin": [0.12, 0.10, 0.12, 0.10],
  "grid": { "cols": [0.17, 0.50, 0.83], "rows": [0.28, 0.72] },
  "nodes": [
    { "id": "state", "col": 1, "row": 1, "label": "research state", "desc": "…",
      "role": "normal", "icon": "state" }
  ],
  "edges": [
    { "id": "e1", "from": "state", "to": "decision" },
    { "id": "bus", "from": "decision", "to": ["a", "b"], "route": "bus" },
    { "id": "fb", "from": "replay", "to": "state", "route": "over" }
  ],
  "annotations": [
    { "text": "no labels here", "at": "proxy", "side": "below", "leader": true }
  ],
  "note": "可选的一行灰字说明"
}
```

### 关键字段

- **`panels[]`**（v0.8.1）：分栏画布。每栏 `{label:"(a)", nodes, edges, cols?, rows?, width?,
  nodeWidth?, margin?, note?}`，宽度可按 `width`（英寸）给定或均分；栏间画浅灰分隔线，
  底部居中画子图号。面板内**不要**用 `lanes`（用 `rows` 摆放）。
- **`edges[].route`**：`auto`（默认）/ `v`（上下叠放）/ `down` / `back` / `over` / `around` /
  `lshape` / `leftup` / `left` / `rowgap` / `outer` / `points`（折点逃生口）/
  **`bus`**（v0.8.1：一对多分支或多对一汇合，`from`/`to` 用数组；`axis`: "v"|"h"，
  `at`: 主干位置比例 0–1，`trunk`: 绝对主干坐标）。
- **`nodes[].icon`**（v0.8.1）：框内左侧线描图标，见 `node_icons.py`（document / list / search /
  database / table / network / layers / pack / clock / lock / chart / code / shield / check /
  person / state / link / execute / resolve / branch …）。
- **`annotations[]`**（v0.8.1）：框外灰字，`at` 指向节点（或给绝对 `x`/`y`），`side` =
  below/above/left/right，`leader: true` 画引线。

**泳道（swimlane）**：声明 `lanes:[{id,label}]` 并给框写 `nodes[].lane` —— 车道矩形与车道高由
**成员框的实测尺寸**推出，画布高度由内容算出（不填坐标）；没有 `lane` 的框构成底部「带」。
车道感知走线：`rowgap`（跨车道间隙，从**朝向目标的那一面**出发，`enterOffset` 可平移入口）、
`outer`（车道外侧走廊 + 顶部反馈带，`side`/`belt` 让两条回路各行其道）；两者的净空都从**车道边框**
起算，因此「车道名压框」「走线贴车道边框」两条出厂断言由构造保证。`points`（英寸）是折点逃生口。
完整样板：`assets/figures_kit/examples/lanes_feedback.json`（8 框 / 2 泳道 / 两条反馈回路）；
分栏 + 图标 + 总线 + 注释的样板：`assets/figures_kit/examples/panels_architecture.json`。
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

# 仓库内联的 kit（随插件发行，见 assets/figures_kit/）
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from figures_kit import (BOX_PAD, INK, MUT, ACC, ACC2, REJ, ROLES, Sheet,  # noqa: E402
                             register_roles, resolve_style)
    from node_icons import draw_node_icon
except ImportError:  # pragma: no cover - 交给上层报错
    raise SystemExit("figures_kit.py 未随包发行：找不到 assets/figures_kit/figures_kit.py")

# ROLES 不再是本文件的常量，而是 figures_kit 里可扩展的注册表；
# 调用者用 register_role()/register_roles()，或按图写 spec["palette"]（见 render()）。
RESULT_PREFIX = "@@SCHEMATIC@@ "


class RenderError(RuntimeError):
    """结构性错误（IR 不合法），由上层转成工具返回值。"""


def _fail(msg: str) -> None:
    raise RenderError(msg)


# ── 布局基础 ────────────────────────────────────────────────────────────────
def _style(spec: dict) -> dict:
    try:
        return resolve_style(spec.get("style"))
    except ValueError as e:
        _fail(str(e))
        raise  # 让类型检查器放心


def _canvas(spec: dict, default=(3.45, 1.90)):
    size = spec.get("size") or list(default)
    try:
        W, H = float(size[0]), float(size[1])
    except (TypeError, IndexError, ValueError):
        _fail(f"size 必须是 [宽, 高]（英寸），收到 {size!r}")
    margin = spec.get("margin") or [0.12, 0.12, 0.12, 0.12]
    if len(margin) != 4:
        _fail("margin 必须是 [左, 下, 右, 上] 四个数（英寸）")
    ml, mb, mr, mt = (float(v) for v in margin)
    if W <= 0 or H <= 0:
        _fail("size 的宽高必须为正")
    return W, H, ml, mb, mr, mt


def _grid_positions(spec: dict) -> tuple[dict[int, float], dict[int, float]]:
    size = spec.get("size") or [3.3, 1.9]
    margin = spec.get("margin") or [0.12, 0.12, 0.12, 0.12]
    grid = spec.get("grid") or {}
    # 两种写法都接受：扁平 cols/rows（工具参数就是这两个）或 grid:{cols,rows}
    cols = grid.get("cols") or spec.get("cols")
    rows = grid.get("rows") or spec.get("rows")
    if not cols or not rows:
        # 泳道图（lanes[] + 模式 A）只需要 cols：行位置由车道推算，不需要 rows。
        # 提示里必须说清这一点，否则调用方会为了消除本错误而补上 rows，
        # 反而把图切到模式 B，得到一堆指向错误的"框重叠"。
        if spec.get("lanes"):
            _fail(
                "泳道图需要 cols（列中心比例数组），但**不要**给 rows："
                "车道本身决定每行 y，给了 rows 会切到 grid 摆放模式，"
                "不同车道里同一 col/row 的框会叠在一起。"
                "每条车道放一行，框用 col 定列即可（或用 x/width 绝对定位）。"
            )
        _fail("需要 cols 与 rows（列/行中心的比例数组）")
    W, H = float(size[0]), float(size[1])
    ml, mb, mr, mt = (float(v) for v in margin)
    inner_w, inner_h = W - ml - mr, H - mb - mt
    cx = {}
    for i, frac in enumerate(cols, start=1):
        if not 0.0 < float(frac) < 1.0:
            _fail(f"grid.cols[{i}] 必须是 (0,1) 比例")
        cx[i] = ml + inner_w * float(frac)
    cy = {}
    for i, frac in enumerate(rows, start=1):
        if not 0.0 < float(frac) < 1.0:
            _fail(f"grid.rows[{i}] 必须是 (0,1) 比例")
        # 行号自上而下（与写作习惯一致）：row 1 在页面/画布上部
        cy[i] = H - mt - inner_h * float(frac)
    return cx, cy


def _node_width(spec: dict) -> float:
    size = spec.get("size") or [3.3, 1.9]
    grid = spec.get("grid") or {}
    n = max(1, len(grid.get("cols") or spec.get("cols") or [1]))
    W = float(size[0])
    m = spec.get("margin") or [0.12, 0.12, 0.12, 0.12]
    inner = W - float(m[0]) - float(m[2])
    pitch = inner / n
    return float(spec.get("nodeWidth") or pitch * 0.86)


def _node_x(spec: dict, nd: dict, cx: dict) -> float:
    if nd.get("x") is not None:
        return float(nd["x"])
    col = int(nd.get("col", 1))
    if col not in cx:
        _fail(f"节点 {nd.get('id')} 的 col={col} 超出 grid.cols 范围（{len(cx)} 列）")
    return cx[col]


# ── 泳道（lane）与车道感知走线 ──────────────────────────────────────────────
# 声明式：`lanes[]` 只给 id/label，车道矩形由**成员节点实测尺寸**推出（不是手填坐标），
# 这与节点框"高度由文字实测决定"同一原则。任何工作区只要写 lanes + nodes[].lane，
# 就能得到"车道名不压框""走线不贴车道边框"这两条出厂断言保护的车道图。
LANE_SIDE = 0.08          # 车道容器在成员框两侧的外扩
LANE_PAD_T = 0.28         # 车道顶 → 最高成员框上沿（= 车道名保留带 0.16 + 净空 0.12）
LANE_PAD_B = 0.08         # 最低成员框下沿 → 车道底
LANE_GAP = 0.35           # 两条车道之间的空隙
LANE_BAND_GAP = 0.40      # 最后一个车道 → "带"（无 lane 的节点）
CANVAS_TOP, CANVAS_BOT = 0.56, 0.10
LANE_CLEAR = 0.07         # 走线 ↔ 车道视觉边框的净空（出厂断言要求 ≥ 0.04，留余量）
LANE_FRAME_PAD = 0.02     # 与 kit 的 lane() boxstyle pad 一致：视觉边框 = 登记矩形 ± 该值
BELT = [0.22, 0.44]       # 外侧反馈带高度（相对最上车道顶），供 route=outer 的 belt 选择


def _lane_layout(spec: dict, ninfo: dict, cx: dict) -> dict | None:
    """把 `lanes[]`（成员制）算成矩形，并定出每个节点的行 y 与画布高度。

    返回 {lanes:{id:{x0,y0,x1,y1,label,top,members}}, y:{nid:y}, H}；spec 无 lanes 时返回 None。
    """
    lanes_spec = spec.get("lanes") or []
    if not lanes_spec:
        return None
    W = float((spec.get("size") or [3.3, 1.9])[0])
    ids = {str(l.get("id") or ""): l for l in lanes_spec}
    if "" in ids or len(ids) != len(lanes_spec):
        _fail("lanes[].id 必须唯一且非空")
    members: dict[str, list[str]] = {k: [] for k in ids}
    belt: list[str] = []
    for nd in spec["nodes"]:
        lid = nd.get("lane")
        if lid is None:
            belt.append(str(nd["id"]))
        elif str(lid) in members:
            members[str(lid)].append(str(nd["id"]))
        else:
            _fail(f"节点 {nd.get('id')} 的 lane='{lid}' 未在 lanes[] 中声明")

    # 两种摆放方式：
    #  · 模式 A（未给 rows）：车道驱动 —— 成员行由车道推、非成员构成底部「带」；
    #  · 模式 B（给了 rows）：grid 驱动 —— 所有框按 cols/rows 摆放，车道只作**容器**画在成员框外面
    #    （Paper 2 Fig 1 那种"中列一块守卫带、左右各有框"的图就是模式 B）。
    #
    # 关键分别：**泳道图属于模式 A，不能填 rows**。填了 rows 会把所有框按 grid 摆，
    # 于是不同车道里同一 col/row 的框落在同一个坐标上，报出的是"文字重叠 / 框重叠"
    # 这种指错方向的错误。空数组 `rows: []` 仍算模式 A（下面的 `if spec.get("rows")`
    # 对空列表为假），`_grid_positions` 也已把空 rows 当"未给"处理。
    if spec.get("rows"):
        cx2, cy2 = _grid_positions(spec)
        y: dict[str, float] = {}
        tops: dict[str, list[float]] = {k: [] for k in ids}
        bots: dict[str, list[float]] = {k: [] for k in ids}
        for nd in spec["nodes"]:
            nid = str(nd["id"])
            yy = cy2[int(nd.get("row", 1))]
            y[nid] = yy
            lid = nd.get("lane")
            if lid is not None:
                w, h = ninfo[nid]
                tops[str(lid)].append(yy + h / 2)
                bots[str(lid)].append(yy - h / 2)
        plan = {}
        for lid, l in ids.items():
            if not tops[lid]:
                _fail(f"lane {lid} 没有成员节点（车道高无从推出）")
            _xl = [_node_x(spec, _nd(spec, n), cx2) - ninfo[n][0] / 2 for n in members[lid]]
            _xr = [_node_x(spec, _nd(spec, n), cx2) + ninfo[n][0] / 2 for n in members[lid]]
            plan[lid] = {"label": str(l.get("label", "")), "band": float(l.get("band") or 0.16),
                         "x0": min(_xl) - LANE_SIDE, "x1": max(_xr) + LANE_SIDE,
                         "y0": min(bots[lid]) - LANE_PAD_B, "y1": max(tops[lid]) + LANE_PAD_T,
                         "h": (max(tops[lid]) - min(bots[lid])) + LANE_PAD_T + LANE_PAD_B,
                         "max_h": max(tops[lid]) - min(bots[lid])}
            plan[lid]["top"] = plan[lid]["y1"]
        return {"lanes": plan, "y": y, "H": float((spec.get("size") or [3.3, 1.9])[1]), "belt": []}

    # 每个车道：x 由成员框决定，行高由**最高的成员框**决定
    plan: dict[str, dict] = {}
    for lid, l in ids.items():
        ms = members[lid]
        if not ms:
            _fail(f"lane {lid} 没有成员节点（车道高无从推出）")
        left = min(_node_x(spec, _nd(spec, n), cx) - ninfo[n][0] / 2 for n in ms)
        right = max(_node_x(spec, _nd(spec, n), cx) + ninfo[n][0] / 2 for n in ms)
        max_h = max(ninfo[n][1] for n in ms)
        plan[lid] = {"label": str(l.get("label", "")), "band": float(l.get("band") or 0.16),
                     "x0": left - LANE_SIDE, "x1": right + LANE_SIDE,
                     "h": max_h + LANE_PAD_T + LANE_PAD_B, "max_h": max_h}

    belt_h = max((ninfo[n][1] for n in belt), default=0.0)
    H = CANVAS_TOP + sum(p["h"] for p in plan.values()) + LANE_GAP * (len(plan) - 1)
    if belt:
        H += LANE_BAND_GAP + belt_h
    H += CANVAS_BOT

    # 自上而下摆放车道；成员框中心统一 = 车道顶 - LANE_PAD_T - max_h/2（同行严格同高）
    top = H - CANVAS_TOP
    y: dict[str, float] = {}
    for lid, p in plan.items():
        p["y1"] = top
        p["y0"] = top - p["h"]
        p["top"] = top
        yc = p["y1"] - LANE_PAD_T - p["max_h"] / 2
        for n in members[lid]:
            y[n] = yc
        top = p["y0"] - LANE_GAP
    if belt:
        b_top = top + LANE_GAP - LANE_BAND_GAP if plan else H - CANVAS_TOP - LANE_BAND_GAP
        yc = b_top - belt_h / 2
        for n in belt:
            y[n] = yc
    return {"lanes": plan, "y": y, "H": H, "belt": belt}


def _nd(spec: dict, nid: str) -> dict:
    for nd in spec["nodes"]:
        if str(nd["id"]) == nid:
            return nd
    _fail(f"节点 {nid} 不存在")


def _lane_of(spec: dict, nid: str) -> str | None:
    lid = _nd(spec, nid).get("lane")
    return None if lid is None else str(lid)


# ── 节点实测与摆放 ──────────────────────────────────────────────────────────
def _measure_nodes(sheet: Sheet, nodes: list[dict], width_of, default_w: float) -> dict[str, tuple[float, float]]:
    info: dict[str, tuple[float, float]] = {}
    for nd in nodes:
        nid = str(nd["id"])
        w = float(nd.get("width") or width_of(nd) or default_w)
        info[nid] = (w, sheet.size(str(nd.get("label", "")), str(nd.get("desc", "") or ""), w)[1])
    return info


def _place(nodes: list[dict], ninfo: dict, x_of, y_of) -> dict[str, dict]:
    placed: dict[str, dict] = {}
    for nd in nodes:
        nid = str(nd["id"])
        w, h = ninfo[nid]
        placed[nid] = {
            **nd, "id": nid, "x": float(x_of(nd)), "y": float(y_of(nd)),
            "w": w, "h": h,
        }
    return placed


def _validate_nodes(nodes) -> None:
    if not nodes:
        _fail("nodes 为空：没有要画的节点")
    ids = [str(n.get("id") or "") for n in nodes]
    if len(set(ids)) != len(ids) or "" in ids:
        _fail("nodes[].id 必须唯一且非空")


def _validate_role(sheet: Sheet, nd: dict) -> str:
    role = str(nd.get("role", "normal"))
    if role not in sheet.st["roles"] and role not in ROLES:
        _fail(f"节点 {nd.get('id')} 的 role='{role}' 不支持"
              f"（{'/'.join(sheet.st['roles'])}）")
    return role


# ── 绘制 ────────────────────────────────────────────────────────────────────
def _draw_nodes(sheet: Sheet, placed: dict[str, dict]) -> None:
    for nid, nd in placed.items():
        role = _validate_role(sheet, nd)
        sheet.node(nid, str(nd.get("label", "")), str(nd.get("desc", "") or ""),
                   nd["x"], nd["y"], w=nd["w"], role=role)


def _draw_icons(sheet: Sheet, placed: dict[str, dict]) -> int:
    count = 0
    for nid, nd in placed.items():
        icon = nd.get("icon")
        if not icon:
            continue
        try:
            draw_node_icon(sheet, nid, str(icon), color=nd.get("iconColor"),
                           size_pt=nd.get("iconSizePt"))
        except KeyError as e:
            _fail(str(e))
        count += 1
    return count


def _edge_color(sheet: Sheet, ed: dict) -> str:
    role = ed.get("role")
    if role is None or str(role) == "normal":
        return sheet.st["connector"]
    role = str(role)
    if role in sheet.st["roles"]:
        return sheet.st["roles"][role]["edge"]
    return ROLES.get(role, sheet.st["connector"])


def _endpoint_ids(ed: dict) -> list[str]:
    out: list[str] = []
    for side in ("from", "to"):
        v = ed.get(side)
        if isinstance(v, (list, tuple)):
            out.extend(str(x) for x in v)
        elif v is not None:
            out.append(str(v))
    return out


def _register(sheet: Sheet, pts: list, ends, color: str, ls: str, arrow: bool) -> None:
    if len(pts) < 2:
        return
    if abs(pts[0][0] - pts[-1][0]) < 1e-9 and abs(pts[0][1] - pts[-1][1]) < 1e-9:
        return
    sheet.poly(pts, color=color, ls=ls, arrow=arrow)
    sheet.edges[-1] = (list(pts), tuple(ends))


def _draw_bus(sheet: Sheet, ed: dict, placed: dict[str, dict]) -> None:
    """一对多分支 / 多对一汇合：共享主干 + 直角折线 + 空心 V 箭头。

    `from` 是单点、`to` 是数组 -> 分支；反之 -> 汇合。`axis` 默认按两端相对位置判断，
    `at`（0–1）是主干在源边与目标边之间的位置，`trunk`（英寸）可直接钉死主干坐标。
    """
    frm, to = ed.get("from"), ed.get("to")
    srcs = [str(v) for v in (frm if isinstance(frm, (list, tuple)) else [frm])]
    dsts = [str(v) for v in (to if isinstance(to, (list, tuple)) else [to])]
    for nid in srcs + dsts:
        if nid not in placed:
            _fail(f"边 {ed.get('id', '?')} 的端点 '{nid}' 不是已声明节点")
    if len(srcs) > 1 and len(dsts) > 1:
        _fail("route=bus 只能是一对多（分支）或多对一（汇合），不能多对多")
    if len(srcs) == 1 and len(dsts) == 1:
        _fail("route=bus 至少一端是数组；普通两点连线用默认 route=auto")
    color = _edge_color(sheet, ed)
    ls = str(ed.get("ls", "-"))
    all_ids = srcs + dsts
    branch = len(dsts) > 1
    axis = str(ed.get("axis") or "").lower()
    if axis not in ("v", "h"):
        # 按**质心**判断方向：一对多时目标可能横跨很宽，只看第一个目标会把竖直分支
        # 判成水平分支（实测：q→两个子框被画成水平箭头穿进框中央）。
        sx = sum(placed[s]["x"] for s in srcs) / len(srcs)
        sy = sum(placed[s]["y"] for s in srcs) / len(srcs)
        tx = sum(placed[t]["x"] for t in dsts) / len(dsts)
        ty = sum(placed[t]["y"] for t in dsts) / len(dsts)
        axis = "v" if abs(ty - sy) >= abs(tx - sx) else "h"
    frac = float(ed.get("at", 0.5))
    frac = min(1.0, max(0.0, frac))

    if axis == "v":
        def top(b): return b["y"] + b["h"] / 2
        def bot(b): return b["y"] - b["h"] / 2
        if branch:
            s = placed[srcs[0]]
            if all(placed[t]["y"] < s["y"] for t in dsts):
                below = True
            elif all(placed[t]["y"] > s["y"] for t in dsts):
                below = False
            else:
                _fail("route=bus（竖直分支）的目标必须都在源的同一侧；跨上下两侧请拆成两条边")
            y_start = bot(s) if below else top(s)
            y_end = {t: (top(placed[t]) if below else bot(placed[t])) for t in dsts}
            y_mid = sum(y_end.values()) / len(y_end)
            y_trunk = y_start + (y_mid - y_start) * frac
            if ed.get("trunk") is not None:
                y_trunk = float(ed["trunk"])
            xs = [s["x"]] + [placed[t]["x"] for t in dsts]
            segs = [([(s["x"], y_start), (s["x"], y_trunk)], False),
                    ([(min(xs), y_trunk), (max(xs), y_trunk)], False)]
            for t in dsts:
                segs.append(([(placed[t]["x"], y_trunk), (placed[t]["x"], y_end[t])], True))
        else:
            t = placed[dsts[0]]
            if all(placed[src]["y"] > t["y"] for src in srcs):
                above = True
            elif all(placed[src]["y"] < t["y"] for src in srcs):
                above = False
            else:
                _fail("route=bus（竖直汇合）的源必须都在目标的同一侧；跨上下两侧请拆成两条边")
            y_end = top(t) if above else bot(t)
            y_start = {s: (bot(placed[s]) if above else top(placed[s])) for s in srcs}
            y_mid = sum(y_start.values()) / len(y_start)
            y_trunk = y_mid + (y_end - y_mid) * frac
            if ed.get("trunk") is not None:
                y_trunk = float(ed["trunk"])
            xs = [placed[s]["x"] for s in srcs] + [t["x"]]
            segs = [([(placed[s]["x"], y_start[s]), (placed[s]["x"], y_trunk)], False) for s in srcs]
            segs.append(([(min(xs), y_trunk), (max(xs), y_trunk)], False))
            segs.append(([(t["x"], y_trunk), (t["x"], y_end)], True))
    else:
        def left(b): return b["x"] - b["w"] / 2
        def right(b): return b["x"] + b["w"] / 2
        if branch:
            s = placed[srcs[0]]
            if all(placed[t]["x"] > s["x"] for t in dsts):
                rightward = True
            elif all(placed[t]["x"] < s["x"] for t in dsts):
                rightward = False
            else:
                _fail("route=bus（水平分支）的目标必须都在源的同一侧；跨左右两侧请拆成两条边")
            x_start = right(s) if rightward else left(s)
            x_end = {t: (left(placed[t]) if rightward else right(placed[t])) for t in dsts}
            x_mid = sum(x_end.values()) / len(x_end)
            x_trunk = x_start + (x_mid - x_start) * frac
            if ed.get("trunk") is not None:
                x_trunk = float(ed["trunk"])
            ys = [s["y"]] + [placed[t]["y"] for t in dsts]
            segs = [([(x_start, s["y"]), (x_trunk, s["y"])], False),
                    ([(x_trunk, min(ys)), (x_trunk, max(ys))], False)]
            for t in dsts:
                segs.append(([(x_trunk, placed[t]["y"]), (x_end[t], placed[t]["y"])], True))
        else:
            t = placed[dsts[0]]
            if all(placed[src]["x"] > t["x"] for src in srcs):
                rightward = True
            elif all(placed[src]["x"] < t["x"] for src in srcs):
                rightward = False
            else:
                _fail("route=bus（水平汇合）的源必须都在目标的同一侧；跨左右两侧请拆成两条边")
            x_end = left(t) if rightward else right(t)
            x_start = {s: (right(placed[s]) if rightward else left(placed[s])) for s in srcs}
            x_mid = sum(x_start.values()) / len(x_start)
            x_trunk = x_mid + (x_end - x_mid) * frac
            if ed.get("trunk") is not None:
                x_trunk = float(ed["trunk"])
            ys = [placed[s]["y"] for s in srcs] + [t["y"]]
            segs = [([(x_start[s], placed[s]["y"]), (x_trunk, placed[s]["y"])], False) for s in srcs]
            segs.append(([(x_trunk, min(ys)), (x_trunk, max(ys))], False))
            segs.append(([(x_trunk, t["y"]), (x_end, t["y"])], True))

    for pts, arrow in segs:
        _register(sheet, pts, all_ids, color, ls, arrow)


def _draw_edges(sheet: Sheet, edges: list[dict], spec: dict, placed: dict[str, dict],
                layout: dict | None) -> None:
    def box(nid: str):
        b = placed[nid]
        return (b["x"] - b["w"] / 2, b["y"] - b["h"] / 2, b["w"], b["h"], nid)

    def center_x(b): return b[0] + b[2] / 2.0
    def center_y(b): return b[1] + b[3] / 2.0

    for ed in edges:
        frm, to = ed.get("from"), ed.get("to")
        route = str(ed.get("route", "auto"))
        wide_frm = isinstance(frm, (list, tuple)) and len(frm) > 1
        wide_to = isinstance(to, (list, tuple)) and len(to) > 1
        if route in ("bus", "branch", "merge") or wide_frm or wide_to:
            _draw_bus(sheet, ed, placed)
            continue
        # 单元素数组等价于标量（调用方常用 [x] 表示"分支只有一个目标"）
        if isinstance(frm, (list, tuple)):
            frm = frm[0] if frm else None
        if isinstance(to, (list, tuple)):
            to = to[0] if to else None
        src, dst = str(frm or ""), str(to or "")
        if src not in placed:
            _fail(f"边 {ed.get('id', '?')} 的 from='{src}' 不是已声明节点")
        if dst not in placed:
            _fail(f"边 {ed.get('id', '?')} 的 to='{dst}' 不是已声明节点")
        a, b = box(src), box(dst)
        color = _edge_color(sheet, ed)
        ls = str(ed.get("ls", "-"))
        ends = (src, dst)
        if ed.get("points"):
            # 逃生口：显式折点（英寸，左下原点）。语义化走线覆盖不到时才用。
            pts = [(float(p[0]), float(p[1])) for p in ed["points"]]
            if len(pts) < 2:
                _fail(f"边 {ed.get('id', '?')} 的 points 至少两个点")
            _register(sheet, pts, ends, color, ls, True)
        elif route in ("v", "vertical"):
            # 竖直相接：a 在下 → 从 a 的上边到 b 的下边；a 在上 → 反之。
            # 用于上下叠放的框（`auto` 只在左右两侧接边，叠放时会画成侧接）。
            xa, xb = center_x(a), center_x(b)
            if center_y(a) < center_y(b):
                p, q = (xa, a[1] + a[3]), (xb, b[1])
            else:
                p, q = (xa, a[1]), (xb, b[1] + b[3])
            sheet.arrow(p, q, color=color, ls=ls)
            sheet.edges[-1] = ([p, q], ends)
        elif route == "rowgap":
            # 跨车道间隙：从上方框的**上边**绕到目标框的**上边**，走廊贴着（两个车道中）
            # 上方那个车道的边框留净空 —— 车道感知，所以 ⑤（走线贴车道边框）由构造保证。
            if layout is None:
                _fail("route=rowgap 需要 lanes[]（车道感知走线）")
            la, lb = _lane_of(spec, src), _lane_of(spec, dst)
            if la is None or lb is None:
                _fail("route=rowgap 的两个端点都必须属于某个 lane")
            lanes = layout["lanes"]
            if la == lb:
                # 同一车道：从 a 的**上边**出发，走廊在车道上边框之上（道外），进 b 的上边
                y_cor = lanes[la]["y1"] + LANE_FRAME_PAD + LANE_CLEAR
                y_from, y_to = a[1] + a[3], b[1] + b[3]
            elif center_y(a) > center_y(b):
                # a 在上方车道：从 a 的**下边**出发 —— 走廊贴 a 的车道下边框（两车道之间），进 b 的上边
                y_cor = lanes[la]["y0"] - LANE_FRAME_PAD - LANE_CLEAR
                y_from, y_to = a[1], b[1] + b[3]
            else:
                # a 在下方车道：从 a 的**上边**出发，走廊贴 b 的车道下边框，进 b 的下边
                y_cor = lanes[lb]["y0"] - LANE_FRAME_PAD - LANE_CLEAR
                y_from, y_to = a[1] + a[3], b[1]
            x_in = center_x(b) + float(ed.get("enterOffset", 0.0))
            pts = [(center_x(a), y_from), (center_x(a), y_cor),
                   (x_in, y_cor), (x_in, y_to)]
            _register(sheet, pts, ends, color, ls, True)
        elif route == "outer":
            # 外侧走廊 + 顶部反馈带：从 a 的侧边出，走车道**外侧**净空上行，沿反馈带走，
            # 再从 b 的上边进入。两条带（belt 0/1）供两条回路各行其道，互不重叠。
            if layout is None:
                _fail("route=outer 需要 lanes[]")
            side = str(ed.get("side", "right"))
            if side not in ("left", "right"):
                _fail(f"route=outer 的 side='{side}' 不支持（left/right）")
            belt = min(int(ed.get("belt", 0)), len(BELT) - 1)
            lanes = layout["lanes"]
            x_out = (min(p["x0"] for p in lanes.values()) - LANE_FRAME_PAD - LANE_CLEAR
                     if side == "left" else
                     max(p["x1"] for p in lanes.values()) + LANE_FRAME_PAD + LANE_CLEAR)
            y_belt = max(p["y1"] for p in lanes.values()) + LANE_FRAME_PAD + BELT[belt]
            swing = float(ed.get("swing", spec.get("swing", 0.22)))
            x_in = center_x(b) + (swing if side == "right" else -swing)
            x_from = a[0] if side == "left" else a[0] + a[2]
            pts = [(x_from, center_y(a)), (x_out, center_y(a)), (x_out, y_belt),
                   (x_in, y_belt), (x_in, b[1] + b[3])]
            _register(sheet, pts, ends, color, ls, True)
        elif route == "left":
            # 回边走上方，但从目标框的**左边**进入：与同列节点不共线
            y_cor = float(spec.get("corridorY") or (max(a[1] + a[3], b[1] + b[3]) + float(spec.get("corridor", 0.16))))
            x_left = b[0] - float(spec.get("swing", 0.22))
            _register(sheet, [(center_x(a), a[1] + a[3]), (center_x(a), y_cor),
                              (x_left, y_cor), (x_left, center_y(b)),
                              (b[0], center_y(b))], ends, color, ls, True)
        elif route == "lshape":
            # 回边（L 型）：从 a 的**左边中点**出，在左侧净空上行到 b 的**中高**，
            # 再**水平**进入 b 的左边中点。终点段始终是水平的，不会出现"竖直落进框"。
            if not center_y(b) > center_y(a):
                _fail("lshape 路由只用于目标在上的回边")
            x_gap = a[0] - float(spec.get("swing", 0.22))
            if x_gap <= 0:
                _fail("左侧净空不足（缩小 swing 或增大左边距）")
            y_in = center_y(b)
            _register(sheet, [(a[0], center_y(a)), (x_gap, center_y(a)),
                              (x_gap, y_in), (b[0], y_in)], ends, color, ls, True)
        elif route == "around":
            # 回边：**出口与入口都取侧边中点**，走外侧净空 + 顶部走廊。
            # 从下往上（目标在上）：从 a 的**左边中点**出发，在左净空上行，进 b 的左边中点；
            # 从上往下（目标在下）：从 a 的**上边中点**出发，进 b 的上边中点。
            upward = center_y(b) > center_y(a)
            corridor = float(spec.get("corridorY") or (max(a[1] + a[3], b[1] + b[3]) + float(spec.get("corridor", 0.16))))
            swing = float(spec.get("swing", 0.22))
            if upward:
                # 单一路径：在**两框左侧之外**取一条竖直走廊，直接升到目标的入口高度再水平进入。
                # 旧写法分别用 a 与 b 各自的 x-swing 起两条竖线，再在顶部走廊汇合；当两个框
                # 同列（x 相同）时两条竖线重合，走廊又高于入口高度，于是"升过头再折回"，
                # 同一段竖线被画两遍 —— 看上去就是回边自己叠了一层。
                x_cor = min(a[0], b[0]) - swing
                if x_cor <= 0:
                    _fail("回边外侧净空不足（缩小 swing 或增大左边距）")
                _register(sheet, [(a[0], center_y(a)), (x_cor, center_y(a)),
                                  (x_cor, center_y(b)), (b[0], center_y(b))], ends, color, ls, True)
            else:
                x_out = a[0] + a[2] / 2
                _register(sheet, [(x_out, a[1] + a[3]), (x_out, corridor),
                                  (b[0] + b[2] / 2, corridor), (b[0] + b[2] / 2, b[1] + b[3])],
                          ends, color, ls, True)
        elif route == "over":
            y_corridor = max(a[1] + a[3], b[1] + b[3]) + float(spec.get("corridor", 0.16))
            _register(sheet, [(center_x(a), a[1] + a[3]), (center_x(a), y_corridor),
                              (center_x(b), y_corridor), (center_x(b), b[1] + b[3])],
                      ends, color, ls, True)
        elif route == "leftup":
            # 从 a 的**左缘**出发，在 a 与左邻列之间的净空里上行，再从 b 的**左缘**进入。
            # 用于右上→右下这一对：避免竖段压住中间列的后排节点，也避免与同列节点共线。
            x_swing = a[0] - float(spec.get("swing", 0.22))
            _register(sheet, [(a[0], center_y(a)), (x_swing, center_y(a)),
                              (x_swing, center_y(b)), (b[0], center_y(b))], ends, color, ls, True)
        elif route == "down":
            # 从 a 的右缘出发，在 a 与右邻列之间下行，再从**右侧**进入 b。
            # 这样竖段落在列间净空里，不穿过后排中间节点。
            # 竖段走在**两框右侧的净空**里，再从 b 的**右边**进入 —— 保持"从最右边连接"。
            x_swing = max(a[0] + a[2], b[0] + b[2]) + float(spec.get("swing", 0.22))
            _register(sheet, [(a[0] + a[2], center_y(a)), (x_swing, center_y(a)),
                              (x_swing, center_y(b)), (b[0] + b[2], center_y(b))], ends, color, ls, True)
        elif route == "back":
            x_corridor = max(a[0] + a[2], b[0] + b[2]) + float(spec.get("corridor", 0.16))
            _register(sheet, [(a[0] + a[2], center_y(a)), (x_corridor, center_y(a)),
                              (x_corridor, center_y(b)), (b[0] + b[2], center_y(b))], ends, color, ls, True)
        else:
            # 默认接边：左右两侧直连（a 在左 → 右缘到 b 左缘），颜色按 role 取
            sx, sy, sw, sh, _ = a
            dx, dy, dw, dh, _ = b
            p = (sx + sw, sy + sh / 2) if sx < dx else (sx, sy + sh / 2)
            q = (dx, dy + dh / 2) if sx < dx else (dx + dw, dy + dh / 2)
            sheet.arrow(p, q, color=color, ls=ls)
            sheet.edges[-1] = ([p, q], ends)


def _draw_annotations(sheet: Sheet, annotations: list[dict], placed: dict[str, dict]) -> int:
    count = 0
    for an in annotations or []:
        text = str(an.get("text") or "")
        if not text:
            continue
        at = an.get("at")
        if at is not None:
            at = str(at)
            if at not in placed:
                _fail(f"注释 '{text[:20]}' 的 at='{at}' 不是已声明节点")
            b = placed[at]
            side = str(an.get("side", "below"))
            gap = float(an.get("gap", 0.10))
            dx, dy = float(an.get("dx", 0.0)), float(an.get("dy", 0.0))
            if side == "below":
                x, y, ha, va = b["x"] + dx, b["y"] - b["h"] / 2 - gap + dy, "center", "top"
            elif side == "above":
                x, y, ha, va = b["x"] + dx, b["y"] + b["h"] / 2 + gap + dy, "center", "bottom"
            elif side == "right":
                x, y, ha, va = b["x"] + b["w"] / 2 + gap + dx, b["y"] + dy, "left", "center"
            elif side == "left":
                x, y, ha, va = b["x"] - b["w"] / 2 - gap + dx, b["y"] + dy, "right", "center"
            else:
                _fail(f"注释 side='{side}' 不支持（below/above/left/right）")
        elif an.get("x") is not None and an.get("y") is not None:
            x, y = float(an["x"]), float(an["y"])
            ha, va = str(an.get("align", "center")), str(an.get("valign", "center"))
            b = None
        else:
            _fail("注释需要 `at`（节点 id）或绝对 `x`/`y`")
        rect = sheet.free_text(text, x, y, ha=ha, va=va, pt=an.get("pt"), color=an.get("color"))
        count += 1
        if an.get("leader") and b is not None:
            _, tx, ty, tw, th = rect
            side = str(an.get("side", "below"))
            if side == "below":
                p0, p1 = (b["x"], b["y"] - b["h"] / 2), (tx + tw / 2, ty + th)
            elif side == "above":
                p0, p1 = (b["x"], b["y"] + b["h"] / 2), (tx + tw / 2, ty)
            elif side == "right":
                p0, p1 = (b["x"] + b["w"] / 2, b["y"]), (tx, ty + th / 2)
            else:
                p0, p1 = (b["x"] - b["w"] / 2, b["y"]), (tx + tw, ty + th / 2)
            sheet.ax.plot([p0[0], p1[0]], [p0[1], p1[1]], color=sheet.st["muted"],
                          lw=0.6, ls=(0, (1.4, 2.0)), zorder=2)
    return count


def _draw_note(sheet: Sheet, text: str, x: float, y_top: float, max_w: float) -> tuple:
    lines = sheet.wrap_fit(str(text), max_w, sheet.st["descPt"], 4)
    return sheet.free_text("\n".join(lines), x, y_top, ha="left", va="top")


# ── 渲染入口 ────────────────────────────────────────────────────────────────
def _render_one(spec: dict, sheet_style: dict) -> dict:
    nodes = spec.get("nodes") or []
    _validate_nodes(nodes)
    W, H0, ml, mb, mr, mt = _canvas(spec)
    cols, rows = spec.get("cols"), spec.get("rows")
    grid_spec = spec
    if spec.get("lanes") and not rows:
        # 模式 A：只借 cols 拿列中心；行由车道推算（rows 只用于通过 _grid_positions 的字段检查）
        grid_spec = {**spec, "size": [W, max(H0, 2.0)], "rows": [0.5]}
    if any(nd.get("x") is None for nd in nodes):
        cx, _ = _grid_positions(grid_spec)
    else:
        cx = {}
    bw = _node_width(spec)
    probe = Sheet(W, 2.0, sheet_style)
    ninfo = _measure_nodes(probe, nodes, lambda nd: None, bw)
    plt.close(probe.fig)

    layout = _lane_layout(spec, ninfo, cx) if spec.get("lanes") else None
    if layout is None:
        H = H0
        cx, cy = _grid_positions(spec)
    else:
        H = layout["H"]
        cy = layout["y"]

    def x_of(nd):
        return _node_x(spec, nd, cx)

    def y_of(nd):
        if layout is None:
            row = int(nd.get("row", 1))
            if row not in cy:
                _fail(f"节点 {nd.get('id')} 的 row={row} 超出 grid.rows 范围（{len(cy)} 行）")
            return cy[row]
        nid = str(nd["id"])
        if nid not in cy:
            _fail(f"节点 {nid} 既不在任何 lane 里，也不在带（belt）里")
        return cy[nid]

    placed = _place(nodes, ninfo, x_of, y_of)
    sheet = Sheet(W, H, sheet_style)
    if layout is not None:                   # 先画车道容器（在节点之下），拿到保留带下沿
        for lid, p in layout["lanes"].items():
            p["band_y"] = sheet.lane(p["x0"], p["y0"], p["x1"], p["y1"], p["label"], label_band=p["band"])
    _draw_nodes(sheet, placed)
    icons = _draw_icons(sheet, placed)
    _draw_edges(sheet, spec.get("edges") or [], spec, placed, layout)
    annotations = _draw_annotations(sheet, spec.get("annotations") or [], placed)

    note = spec.get("note")
    if note:
        # note 锚定**最低的框**：向下留固定间距（note_gap），而不是用绝对坐标 ——
        # 绝对坐标在画布缩放时会与框重叠（曾实测重叠 2pt）。
        lowest = min((b["y"] - b["h"] / 2 for b in placed.values()), default=float(spec.get("noteY", 0.07)))
        gap = float(spec.get("noteGap", 0.14))
        _draw_note(sheet, note, ml, lowest - gap, W - ml - mr)

    return _finish(sheet, spec, W, H, {"icons": icons, "annotations": annotations}, layout)


def _panel_axes(p: dict, nodes: list[dict]) -> tuple[list[float], list[float]]:
    """面板的列/行比例：显式给了就用，否则按节点 col/row 的最大编号均分。"""
    ncols = max(int(nd.get("col", 1)) for nd in nodes)
    nrows = max(int(nd.get("row", 1)) for nd in nodes)
    cols = p.get("cols") or [(i + 0.5) / ncols for i in range(ncols)]
    rows = p.get("rows") or [(i + 0.5) / nrows for i in range(nrows)]
    return cols, rows


def _render_panels(spec: dict, sheet_style: dict) -> dict:
    panels = spec.get("panels") or []
    if not panels:
        _fail("panels 为空")
    W, H0, ml, mb, mr, mt = _canvas(spec, default=(7.16, 3.30))
    gap = float(spec.get("panelGap", 0.18))
    n = len(panels)
    fixed = sum(float(p["width"]) for p in panels if p.get("width"))
    free_idx = [i for i, p in enumerate(panels) if not p.get("width")]
    avail = W - ml - mr - gap * (n - 1) - fixed
    if free_idx and avail <= 0:
        _fail("面板宽度之和超出画布（减 width 或加大 size[0]）")
    widths = [float(p["width"]) if p.get("width") else avail / max(1, len(free_idx)) for p in panels]
    total_panel = sum(widths) + gap * (n - 1)
    if total_panel > (W - ml - mr) + 1e-9:
        _fail("面板宽度之和超出画布（减 width 或加大 size[0]）")

    cap_h = 0.30 if any(p.get("label") for p in panels) else 0.04
    content_h = H0 - mt - mb - cap_h
    if content_h <= 0.8:
        _fail("画布高度不足：面板内容区 < 0.8 in（加大 size[1] 或减小 margin）")

    probe = Sheet(W, 2.0, sheet_style)
    placed: dict[str, dict] = {}
    panel_of: dict[str, int] = {}
    panel_meta: list[dict] = []
    # 所有面板在画布里居中：给满 width 时左右留白相等，只给部分 width 时也不会挤在左边
    ox = ml + ((W - ml - mr) - total_panel) / 2
    for i, p in enumerate(panels):
        nodes = p.get("nodes") or []
        _validate_nodes(nodes)
        if p.get("lanes"):
            _fail("panels 内不支持 lanes：面板用 rows 摆放（泳道图请用顶层 lanes，不要分栏）")
        pw = widths[i]
        pm = p.get("margin") or [0.05, 0.04, 0.05, 0.04]
        if len(pm) != 4:
            _fail("panels[].margin 必须是 [左, 下, 右, 上] 四个数")
        cols, rows = _panel_axes(p, nodes)
        local = {"size": [pw, content_h], "margin": pm, "cols": cols, "rows": rows}
        cx, cy = _grid_positions(local)
        pitch = (pw - float(pm[0]) - float(pm[2])) / max(1, len(cols))
        nw = float(p.get("nodeWidth") or spec.get("nodeWidth") or pitch * 0.86)
        ninfo = _measure_nodes(probe, nodes, lambda nd: None, nw)
        for nd in nodes:
            nid = str(nd["id"])
            if nid in placed:
                _fail(f"节点 id '{nid}' 在多个面板重复（全图必须唯一）")
            # panels 里的绝对 x 是**栏内**坐标（英寸），与 col 二选一
            gx = ox + _node_x(local, nd, cx)
            gy = mb + cap_h + cy[int(nd.get("row", 1))]
            placed[nid] = {**nd, "id": nid, "x": gx, "y": gy,
                           "w": ninfo[nid][0], "h": ninfo[nid][1]}
            panel_of[nid] = i
        panel_meta.append({"panel": p, "i": i, "x0": ox, "w": pw, "pm": pm,
                           "nodes": nodes, "edges": p.get("edges") or [], "note": p.get("note")})
        ox += pw + gap
    plt.close(probe.fig)

    # 所有面板的边合在一起画；跨面板的边没有共同的坐标系语义，直接拒绝
    edges: list[dict] = []
    for meta in panel_meta:
        for ed in meta["edges"]:
            ids = _endpoint_ids(ed)
            for nid in ids:
                if nid not in placed:
                    _fail(f"面板 {meta['panel'].get('label') or meta['i']} 的边端点 '{nid}' 不是已声明节点")
            if len({panel_of[nid] for nid in ids}) > 1:
                _fail(f"面板 {meta['panel'].get('label') or meta['i']} 的边跨面板连接 "
                      f"{'→'.join(ids)}；分栏图请把边留在同一栏内")
            edges.append(ed)

    sheet = Sheet(W, H0, sheet_style)
    _draw_nodes(sheet, placed)
    icons = _draw_icons(sheet, placed)
    _draw_edges(sheet, edges, spec, placed, None)
    # 注释既可以写在顶层，也可以写进某一栏（参考图的 "Dense and lexical search" 就属于后者）
    all_annotations = list(spec.get("annotations") or [])
    for meta in panel_meta:
        all_annotations.extend(meta["panel"].get("annotations") or [])
    annotations = _draw_annotations(sheet, all_annotations, placed)

    # 每栏底注：排在该栏最低的框之下
    note_bottoms: list[float] = []
    for meta in panel_meta:
        if meta["note"]:
            ys = [placed[str(nd["id"])]["y"] - placed[str(nd["id"])]["h"] / 2 for nd in meta["nodes"]]
            rect = _draw_note(sheet, meta["note"], meta["x0"] + float(meta["pm"][0]),
                              min(ys) - 0.05, meta["w"] - float(meta["pm"][0]) - float(meta["pm"][2]))
            note_bottoms.append(rect[2])

    # 子图号：默认在保留带内；若底注压到保留带，就整体下移到所有底注之下（各栏仍对齐）
    cap_y = mb + cap_h * 0.45
    if note_bottoms:
        cap_y = min(cap_y, min(note_bottoms) - 0.10)
    for meta in panel_meta:
        label = meta["panel"].get("label")
        if label:
            sheet.free_text(str(label), meta["x0"] + meta["w"] / 2, cap_y,
                            pt=8.4, family="serif")
        if meta["i"] > 0:
            x_div = meta["x0"] - gap / 2
            sheet.ax.plot([x_div, x_div], [mb + 0.01, H0 - mt - 0.01],
                          color="#d7dee5", lw=0.8, zorder=1)

    return _finish(sheet, spec, W, H0, {"panels": n, "icons": icons, "annotations": annotations}, None)


def _finish(sheet: Sheet, spec: dict, W: float, H: float, extra: dict | None, layout: dict | None) -> dict:
    name = str(spec.get("name", "schematic"))
    try:
        stats = sheet.assert_clean(name)
    except AssertionError as e:
        # 泳道图填了 rows 会切到 grid 摆放模式，导致不同车道里同一 col/row 的框叠在一起。
        # 报出来的现象是"文字重叠/框重叠"，指向完全错误的方向 —— 直接把真正的原因附上。
        if spec.get("lanes") and spec.get("rows"):
            raise AssertionError(
                f"{e}\n\n"
                "提示：这张图声明了 lanes[]，同时提供了 rows。二者同时给会让所有框按 "
                "cols/rows 摆放（grid 模式），车道只当容器 —— 不同车道里同一 col/row 的框"
                "因此落在同一坐标上。泳道图请**去掉 rows**（只留 cols），"
                "每条车道放一行，框用 col 定列即可。"
            ) from e
        raise
    if extra:
        stats.update(extra)

    out_dir = Path(str(spec.get("outDir") or ".")).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    pdf = out_dir / f"{name}.pdf"
    sheet.fig.savefig(pdf, format="pdf", bbox_inches="tight", pad_inches=0.02)
    plt.close(sheet.fig)

    written = [str(pdf)]
    latex_dir = spec.get("latexFiguresDir")
    if latex_dir:
        ld = Path(str(latex_dir)).resolve()
        ld.mkdir(parents=True, exist_ok=True)
        shutil.copy2(pdf, ld / pdf.name)
        written.append(str(ld / pdf.name))

    # 供上层做"单栏可读性"判据：图缩放到栏宽后的字号
    col_pt = float(spec.get("columnWidthPt") or 252.0)
    scale = col_pt / (W * 72.0)
    st = sheet.st
    return {
        "ok": True,
        "name": name,
        "pdf": written[0],
        "copies": written,
        "sizeIn": [W, H],
        "aspect": round(W / H, 3),
        "preset": st["preset"],
        "effectiveNodePt": [round(float(st["labelPt"]) * scale, 2),
                            round(float(st["descPt"]) * scale, 2)],
        "legible": float(st["descPt"]) * scale >= 7.0,
        "stats": stats,
    }


def render(spec: dict) -> dict:
    # 按图声明扩展角色表（spec["palette"]）。配色是图的性质，调用者不该为加一种
    # 语义色去改 kit 源码；overwrite=True 让同一进程内重复渲染时后者说了算。
    register_roles(spec.get("palette") or {}, overwrite=True)
    sheet_style = _style(spec)
    if spec.get("panels"):
        return _render_panels(spec, sheet_style)
    return _render_one(spec, sheet_style)


def main() -> int:
    raw = sys.stdin.read()
    try:
        spec = json.loads(raw)
    except json.JSONDecodeError as e:
        print(RESULT_PREFIX + json.dumps({"ok": False, "error": f"spec 不是合法 JSON: {e}"}))
        return 1
    try:
        print(RESULT_PREFIX + json.dumps(render(spec), ensure_ascii=False))
        return 0
    except RenderError as e:
        print(RESULT_PREFIX + json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        return 1
    except AssertionError as e:                       # assert_clean 失败：几何不合格
        print(RESULT_PREFIX + json.dumps({"ok": False, "error": f"几何校验失败：{e}"}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
