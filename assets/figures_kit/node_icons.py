"""Vector icons centered in a paper schematic node's left gutter.

Every stroke is defined in a unit square with the origin at the lower left, so an icon
scales with the box and never needs a second coordinate system.  ``draw_node_icon``
reserves the gutter, shifts the node's text right, and shrinks the text only when the
remaining width is genuinely too small (measured, not guessed).
"""

from matplotlib.patches import Rectangle

# Each stroke is a polyline in the unit square (origin lower-left, y up).
STROKES = {
    "document": (((0, 0), (0, 1), (.65, 1), (1, .65), (1, 0), (0, 0)),
                 ((.65, 1), (.65, .65), (1, .65)),
                 ((.24, .38), (.76, .38)), ((.24, .19), (.76, .19))),
    "shield": (((0, .85), (.5, 1), (1, .85), (1, .46), (.8, .23), (.5, 0),
                (.2, .23), (0, .46), (0, .85)),),
    "check": (((0, .48), (.35, .13), (1, .88)),),
    "cross": (((.13, .13), (.87, .87)), ((.13, .87), (.87, .13))),
    "person": (((.50, 1), (.69, .9), (.72, .72), (.62, .57), (.38, .57),
                (.28, .72), (.31, .9), (.50, 1)), ((.08, .05), (.08, .19),
                (.22, .39), (.78, .39), (.92, .19), (.92, .05), (.08, .05))),
    "reasoning": (((0, .5), (1, .5)), ((.5, 0), (.5, 1)),
                  ((.15, .15), (.85, .85)), ((.15, .85), (.85, .15))),
    "execute": (((.18, 0), (.18, 1), (.93, .5), (.18, 0)),),
    "state": (((0, .38), (.5, .12), (1, .38)), ((0, .58), (.5, .32), (1, .58)),
               ((0, .76), (.5, 1), (1, .76), (.5, .51), (0, .76))),
    "link": (((.45, .64), (.30, .79), (.05, .54), (.05, .39), (.19, .25),
              (.34, .25), (.52, .43)), ((.55, .36), (.70, .21), (.95, .46),
              (.95, .61), (.81, .75), (.66, .75), (.48, .57))),
    "kernelharness": (
        ((.04, .84), (.50, 1), (.96, .84), (.96, .49), (.82, .24),
         (.50, .02), (.18, .24), (.04, .49), (.04, .84)),
    ),
    "resolve": (
        ((.03, .31), (.27, .31), (.27, .69), (.03, .69), (.03, .31)),
        ((.27, .50), (.70, .50)), ((.55, .64), (.70, .50), (.55, .36)),
        ((.70, .23), (.97, .23), (.97, .77), (.70, .77), (.70, .23)),
    ),
    "branch": (((.5, 1), (1, .5), (.5, 0), (0, .5), (.5, 1)),),
    # ── v0.8.1：参考架构图里用到的线描图标 ────────────────────────────────
    "search": (((.42, .92), (.68, .88), (.82, .68), (.80, .42), (.62, .22),
                (.36, .20), (.16, .40), (.12, .66), (.26, .86), (.42, .92)),
               ((.70, .30), (.97, .03))),
    "database": (((.08, .24), (.08, .78)), ((.92, .24), (.92, .78)),
                 ((.08, .78), (.5, .92), (.92, .78)),
                 ((.08, .78), (.5, .64), (.92, .78)),
                 ((.08, .56), (.5, .70), (.92, .56)),
                 ((.08, .36), (.5, .50), (.92, .36)),
                 ((.08, .24), (.5, .38), (.92, .24))),
    "table": (((.02, .05), (.98, .05), (.98, .95), (.02, .95), (.02, .05)),
              ((.02, .68), (.98, .68)), ((.02, .36), (.98, .36)),
              ((.46, .05), (.46, .95))),
    "network": (((.18, .70), (.32, .76), (.46, .70), (.46, .56), (.32, .50),
                 (.18, .56), (.18, .70)),
                ((.70, .94), (.84, .88), (.84, .74), (.70, .68), (.56, .74),
                 (.56, .88), (.70, .94)),
                ((.70, .32), (.84, .26), (.84, .12), (.70, .06), (.56, .12),
                 (.56, .26), (.70, .32)),
                ((.46, .67), (.56, .82)), ((.46, .59), (.56, .24))),
    "layers": (((.12, .16), (.5, .33), (.88, .16), (.5, 0), (.12, .16)),
               ((.12, .40), (.5, .57), (.88, .40)),
               ((.12, .64), (.5, .81), (.88, .64))),
    "pack": (((.02, .08), (.98, .08), (.98, .92), (.54, .92), (.54, .46),
              (.02, .46), (.02, .08)),
             ((.64, .69), (.86, .69)), ((.78, .83), (.86, .69), (.78, .55))),
    "clock": (((.5, .95), (.74, .87), (.87, .74), (.95, .5), (.87, .26),
               (.74, .13), (.5, .05), (.26, .13), (.13, .26), (.05, .5),
               (.13, .74), (.26, .87), (.5, .95)),
              ((.5, .5), (.5, .78)), ((.5, .5), (.7, .38))),
    "lock": (((.3, .48), (.3, .72), (.42, .86), (.58, .86), (.7, .72), (.7, .48)),
             ((.12, .48), (.88, .48), (.88, .08), (.12, .08), (.12, .48)),
             ((.46, .28), (.54, .28))),
    "chart": (((.05, .05), (.98, .05)), ((.05, .05), (.05, .98)),
              ((.22, .05), (.22, .46)), ((.20, .46), (.33, .46)),
              ((.44, .05), (.44, .68)), ((.42, .68), (.55, .68)),
              ((.66, .05), (.66, .30)), ((.64, .30), (.77, .30))),
    "code": (((.32, .20), (.06, .50), (.32, .80)), ((.68, .80), (.94, .50), (.68, .20))),
}


def _list_icon(ax, x, y, size, color):
    """`list` is filled squares + rules, so it is drawn rather than stroked."""
    for i, yy in enumerate((.70, .42, .14)):
        ax.add_patch(Rectangle(
            (x, y + yy * size), .18 * size, .18 * size,
            facecolor=color, edgecolor="none", zorder=3))
        ax.plot([x + .34 * size, x + size], [y + (yy + .09) * size] * 2,
                color=color, lw=.9, solid_capstyle="round", zorder=3)


def draw_node_icon(sheet, node_id, icon, color=None, *, size_pt=None):
    """Reserve a left icon gutter in a node box and center the icon on the box height.

    ``sheet`` is a ``figures_kit.Sheet``; ``color`` defaults to the style's icon colour.
    Unknown icon names raise ``KeyError`` — a silently blank box is worse than an error.
    """
    if icon not in STROKES and icon != "list":
        raise KeyError(f"未知图标 '{icon}'（可用：{'/'.join(sorted(list(STROKES) + ['list']))}）")
    left, bottom, width, height, _ = next(box for box in sheet.boxes if box[4] == node_id)
    color = color or sheet.st.get("icon") or sheet.st.get("connector")
    size = min(height * .46, 20 / 72) if size_pt is None else min(height * .70, size_pt / 72)
    x = left + 6 / 72
    y = bottom + (height - size) / 2
    text_left, text_right = x + size + 6 / 72, left + width - 3 / 72
    renderer = sheet.fig.canvas.get_renderer()
    inverse = sheet.ax.transData.inverted()
    for artist, bx, by, bw, bh in sheet.texts:
        if (bx, by, bw, bh) != (left, bottom, width, height):
            continue
        bbox = artist.get_window_extent(renderer).transformed(inverse)
        artist.set_x((text_left + text_right) / 2)
        if bbox.width > text_right - text_left:
            artist.set_fontsize(artist.get_fontsize() * (text_right - text_left) / bbox.width)
    if icon == "list":
        _list_icon(sheet.ax, x, y, size, color)
        return
    for stroke in STROKES[icon]:
        sheet.ax.plot([x + u * size for u, _ in stroke], [y + v * size for _, v in stroke],
                      color=color, lw=.9, solid_capstyle="round",
                      solid_joinstyle="round", zorder=3)
    if icon == "kernelharness":
        sheet.ax.plot(x + size / 2, y + size * .53, marker="o", markersize=size * 72 * .27,
                      color=color, markeredgewidth=0, linestyle="none", zorder=3)
