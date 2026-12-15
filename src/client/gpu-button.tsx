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

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { GpuHostsPanel } from './gpu-panel.js'
import type { Translate } from './i18n/index.js'
import { fetchSettingsSend } from './settings.js'

/**
 * 顶部 GPU 入口在 `conversation.session.header.utilities` 里的排序键。
 *
 * 「科V社区」（-1）右侧、「…」（0）左侧 ⇒ 必须落在 (-1, 0)。
 */
export const GPU_BUTTON_ORDER = -0.5

interface ButtonProps {
  /** DSH Slot 标准注入（本按钮不按会话判定，保留以对齐槽位契约）。 */
  sessionId?: string
  /** DSH Slot 标准注入。 */
  t: Translate
}

/** 会话头部的「GPU 主机」按钮。 */
export function ConvFusionGpuButton({ t }: ButtonProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [hover, setHover] = useState(false)
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null)
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  const place = useCallback((): void => {
    const rect = anchorRef.current?.getBoundingClientRect()
    if (!rect) return
    setPos({ top: rect.bottom + 6, right: Math.max(8, window.innerWidth - rect.right) })
  }, [])

  useLayoutEffect(() => {
    if (open) place()
  }, [open, place])

  useEffect(() => {
    if (!open) return undefined
    const onMove = (): void => place()
    const onDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (!target) return
      if (anchorRef.current?.contains(target) === true) return
      if (panelRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('resize', onMove)
    window.addEventListener('scroll', onMove, true)
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('resize', onMove)
      window.removeEventListener('scroll', onMove, true)
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, place])

  const entryLabel = t('gpu.name')
  const title = t('gpu.button.title')

  return (
    <span ref={anchorRef} style={{ display: 'inline-flex', alignItems: 'center' }} data-convfusion-gpu-button="1">
      <button
        type="button"
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={title}
        onClick={() => setOpen((v) => !v)}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '5px',
          height: '24px',
          border: 'none',
          borderRadius: '6px',
          background: open || hover ? 'var(--dsw-alias-interactive-bg-hover, rgba(15,17,21,0.06))' : 'transparent',
          color: 'inherit',
          cursor: 'pointer',
          padding: '0 6px',
          font: 'inherit',
          lineHeight: 1,
        }}
      >
        <GpuIcon />
        <span style={{ fontSize: '12px', letterSpacing: '0.01em' }}>{entryLabel}</span>
      </button>

      {open ? (
        <div
          ref={panelRef}
          role="dialog"
          aria-label={entryLabel}
          data-convfusion-gpu-header-panel="1"
          style={{
            position: 'fixed',
            top: pos?.top ?? 0,
            right: pos?.right ?? 12,
            visibility: pos ? 'visible' : 'hidden',
            zIndex: 2147483000,
            display: 'flex',
            flexDirection: 'column',
            width: 'min(720px, calc(100vw - 24px))',
            maxHeight: '78vh',
            // 浮层必须显式给底色与文字色：token 名写错会静默落到兜底（2026-09 实测变深色）。
            background: 'var(--dsw-alias-bg-layer-2, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #0f1115)',
            border: '1px solid var(--dsw-alias-border-l2, rgba(15,17,21,0.10))',
            borderRadius: '10px',
            boxShadow: '0 8px 24px rgba(15,17,21,0.12), 0 2px 6px rgba(15,17,21,0.06)',
            fontSize: '12.5px',
            lineHeight: 1.6,
            textAlign: 'left',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '9px 14px',
              borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(15,17,21,0.08))',
              flex: '0 0 auto',
            }}
          >
            <GpuIcon />
            <strong>{entryLabel}</strong>
            <span style={{ marginLeft: 'auto', display: 'inline-flex' }}>
              <button
                type="button"
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  padding: '0 4px',
                  borderRadius: '4px',
                  font: 'inherit',
                  lineHeight: 1,
                }}
                aria-label={t('gpu.action.close')}
                title={t('gpu.action.close')}
                onClick={() => setOpen(false)}
              >
                ✕
              </button>
            </span>
          </div>

          <div style={{ padding: '12px 14px 14px', overflowY: 'auto', flex: '1 1 auto' }}>
            <GpuHostsPanel send={fetchSettingsSend} t={t} hideTitle />
          </div>
        </div>
      ) : null}
    </span>
  )
}

/** GPU 芯片图标（16×16，跟随文字色；与 Codex 客户端同一套线条）。 */
function GpuIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.75" stroke="currentColor" strokeWidth="1.35" />
      <rect
        x="6"
        y="6"
        width="4"
        height="4"
        rx="0.75"
        fill="currentColor"
        opacity="0.22"
        stroke="currentColor"
        strokeWidth="1.1"
      />
      <path
        d="M6 1.75V3.5M10 1.75V3.5M6 12.5v1.75M10 12.5v1.75M1.75 6H3.5M1.75 10H3.5M12.5 6h1.75M12.5 10h1.75"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
    </svg>
  )
}
