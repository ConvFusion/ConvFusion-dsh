/**
 * ConvFusion 2.0 — 会话 Tab「GPU 主机」的正文容器
 *
 * 与「研究进展 / 科V社区」同一种容器：自滚动 + 固定居中列（880px）。
 *
 * ```text
 * conversation.view 的容器：flex: 1; min-height: 0 —— **没有 overflow**
 * 外层 .centerCol：overflow: hidden
 * ⇒ 长内容必须自己给滚动，否则被裁掉且滚不动。
 * ```
 *
 * 面板本体在 `./gpu-panel.js`（设置页 Tab 与右上角浮层也用同一份）；
 * 这里只负责"取宿主数据通道"这一个依赖：`fetchSettingsSend`。
 */
import React from 'react';
import type { Translate } from './i18n/index.js';
interface ViewProps {
    /** DSH Slot 标准注入。 */
    t: Translate;
    /** DSH 的 session 标准 props：本视图所属的会话（本页不按会话取数，保留以对齐契约）。 */
    sessionId?: string | undefined;
    /** DSH 的 session 标准 props：输入框动作（只用于"填入对话"，不自动发送）。 */
    inputActions?: {
        setDraft(text: string): void;
    } | undefined;
    /** 输入框状态选择器 hook（只在空↔非空翻转时重渲染）。 */
    useInput?: ((selector: (state: {
        draft?: string;
    }) => boolean) => boolean) | undefined;
}
/** 会话 Tab「GPU 主机」的正文。 */
export declare function GpuHostsView({ t, inputActions, useInput }: ViewProps): React.JSX.Element;
export {};
