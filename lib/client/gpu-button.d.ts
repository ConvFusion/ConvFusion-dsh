/**
 * ConvFusion 2.0 — 顶部「GPU 主机」按钮（图标 + 文字，+ 展开浮层）
 *
 * 与 `./community-panel.js` 的「科V社区」**同一条显示规则**：注册在
 * `conversation.session.header.utilities`，任何会话、任何工作区都能看见（不按工作区判定），
 * 点开即显示 GPU 主机面板（与设置页 Tab、会话 Tab 是**同一份** `GpuHostsPanel`）。
 *
 * ```text
 * conversation.session.header.utilities     （右对齐，order 升序 = 从左到右）
 *   ├─ open-in-app         order -10
 *   ├─ schedule-catalog    order  -5
 *   ├─ 科V社区              order  -1
 *   ├─ 本文件（GPU 主机）    order  -0.5   ← 紧贴「科V社区」右侧
 *   └─ 「…」                order   0
 * ```
 *
 * ⚠️ 取 **-0.5**：`-1`（科V社区）与 `0`（「…」）之间只剩这个位置；DSH 的槽位排序是
 * `(a.order ?? 0) - (b.order ?? 0)`，小数合法（见 `dsh-client-ui-renderer`）。
 * 不要改成整数 0：那会落到「…」右侧。
 *
 * ## 为什么是浮层
 *
 * 与「科V社区」同一个原因：DSH 没有公开"打开设置面板并导航到某个 section"的客户端服务，
 * 外部插件只能自己承载内容。浮层用 `position: fixed`（header 祖先常有 `overflow: hidden`）。
 */
import React from 'react';
import type { Translate } from './i18n/index.js';
/**
 * 顶部 GPU 入口在 `conversation.session.header.utilities` 里的排序键。
 *
 * 「科V社区」（-1）右侧、「…」（0）左侧 ⇒ 必须落在 (-1, 0)。
 */
export declare const GPU_BUTTON_ORDER = -0.5;
interface ButtonProps {
    /** DSH Slot 标准注入（本按钮不按会话判定，保留以对齐槽位契约）。 */
    sessionId?: string;
    /** DSH Slot 标准注入。 */
    t: Translate;
}
/** 会话头部的「GPU 主机」按钮。 */
export declare function ConvFusionGpuButton({ t }: ButtonProps): React.JSX.Element;
export {};
