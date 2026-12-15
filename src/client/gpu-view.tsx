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

import React from 'react'
import type { Translate } from './i18n/index.js'
import { GpuHostsPanel } from './gpu-panel.js'
import { fetchSettingsSend } from './settings.js'

interface ViewProps {
  /** DSH Slot 标准注入。 */
  t: Translate
  /** DSH 的 session 标准 props：本视图所属的会话（本页不按会话取数，保留以对齐契约）。 */
  sessionId?: string | undefined
  /** DSH 的 session 标准 props：输入框动作（只用于"填入对话"，不自动发送）。 */
  inputActions?: { setDraft(text: string): void } | undefined
  /** 输入框状态选择器 hook（只在空↔非空翻转时重渲染）。 */
  useInput?: ((selector: (state: { draft?: string }) => boolean) => boolean) | undefined
}

/** 稳定引用：选择"输入框是不是空的"（每次渲染都新建函数会让 hook 反复重订阅）。 */
const pickDraftEmpty = (state: { draft?: string }): boolean => (state?.draft ?? '').trim() === ''

/** 没有 `useInput` 时的替身：恒定"空"（拿不到输入框时也不会填）。 */
const noInputHook = (_selector: (state: { draft?: string }) => boolean): boolean => true

/** 会话 Tab「GPU 主机」的正文。 */
export function GpuHostsView({ t, inputActions, useInput }: ViewProps): React.JSX.Element {
  // 恒调用一个 hook（真 hook 或替身）—— 不按 props 的有无分支调用。
  const readDraftEmpty = useInput ?? noInputHook
  const draftEmpty = readDraftEmpty(pickDraftEmpty)
  return (
    <div
      data-convfusion-gpu-view="1"
      style={{
        flex: '1 1 auto',
        minHeight: 0,
        overflowY: 'auto',
        background: 'var(--dsw-alias-bg-base, #ffffff)',
        color: 'var(--dsw-alias-label-primary, #0f1115)',
      }}
    >
      <div style={{ boxSizing: 'border-box', width: '100%', maxWidth: '880px', margin: '0 auto', padding: '16px 24px 28px' }}>
        <GpuHostsPanel
          send={fetchSettingsSend}
          t={t}
          hideTitle
          draftEmpty={draftEmpty}
          {...(inputActions ? { onUsePrompt: (text: string) => inputActions.setDraft(text) } : {})}
        />
      </div>
    </div>
  )
}
