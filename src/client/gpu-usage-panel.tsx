/**
 * ConvFusion 2.0 — GPU 主机的**资源探测**面板（浏览器侧）
 *
 * 一个按钮 + 一份快照：CPU / 内存 / 每张卡的利用率与显存。数据来自宿主
 * `gpu/workspace-usage`（宿主经用户自己的 ssh-config 进容器读 `/proc` 与 `nvidia-smi`）。
 *
 * ## 三条纪律
 *
 * 1. **不猜**：某一项是 `null` 就显示「不可用」，绝不画 0（0% 与"读不到"是两个结论）；
 * 2. **不缓存**：点一次探一次（资源是**即时**状态，缓存出来的数字会误导启动决策）；
 * 3. **不阻塞**：探测期间按钮变成「正在探测…」并可重复点（进行中的请求不会叠加）；
 *    组件卸载时中断请求，避免更新已卸载的组件。
 */

import React from 'react'
import type { GpuUsageMemory, GpuUsageSnapshot } from './gpu-host-types.js'
import type { Translate } from './i18n/index.js'
import type { SettingsSend } from './settings.js'

type UsageState =
  | { status: 'loading' | 'error' }
  | { status: 'ready'; usage: GpuUsageSnapshot }
  | null

const gibibytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

export interface GpuUsagePanelProps {
  hostId: string
  hostName: string
  send: SettingsSend
  t: Translate
}

export function GpuUsagePanel({ hostId, hostName, send, t }: GpuUsagePanelProps): React.JSX.Element {
  const [state, setState] = React.useState<UsageState>(null)
  const pending = React.useRef<AbortController | null>(null)
  const resultId = React.useId()

  React.useEffect(() => () => pending.current?.abort(), [])

  const probe = async (): Promise<void> => {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setState({ status: 'loading' })
    try {
      const result = await send('gpu/workspace-usage', { hostId }, controller.signal)
      if (controller.signal.aborted) return
      const value = result.value
      // 形状不对按失败处理：不把"读不到"画成一份 0 用量
      setState(
        result.ok && value && typeof value === 'object' && Array.isArray((value as GpuUsageSnapshot).gpus)
          ? { status: 'ready', usage: value as GpuUsageSnapshot }
          : { status: 'error' },
      )
    } catch {
      if (!controller.signal.aborted) setState({ status: 'error' })
    } finally {
      pending.current = null
    }
  }

  const label = t(
    state?.status === 'loading' ? 'gpu.usage.probing' : state ? 'gpu.usage.refresh' : 'gpu.usage.probe',
  )
  const unavailable = t('gpu.usage.unavailable')
  const percent = (value: number | null): string => (value === null ? unavailable : `${value}%`)
  const memory = (value: GpuUsageMemory | null): string =>
    value
      ? `${gibibytes.format(value.usedMiB / 1024)} / ${gibibytes.format(value.totalMiB / 1024)} GiB`
      : unavailable

  return (
    <div data-convfusion-gpu-usage="1" style={S.wrap}>
      <div style={S.head}>
        <button
          type="button"
          style={{ ...S.button, opacity: state?.status === 'loading' ? 0.6 : 1 }}
          aria-label={t('gpu.usage.hostAction', { action: label, host: hostName })}
          aria-disabled={state?.status === 'loading' || undefined}
          aria-controls={resultId}
          onClick={() => {
            void probe()
          }}
        >
          {label}
        </button>
        <span style={S.scope}>{t('gpu.usage.scope')}</span>
      </div>

      <div id={resultId} aria-live="polite">
        {state?.status === 'error' ? (
          <p style={{ ...S.error, ...tone('error') }}>{t('gpu.usage.error')}</p>
        ) : null}
        {state?.status === 'ready' ? (
          <>
            <dl style={S.metrics}>
              <Metric label={t('gpu.usage.cpu')} value={percent(state.usage.cpuPercent)} />
              <Metric label={t('gpu.usage.memory')} value={memory(state.usage.memory)} />
              {state.usage.gpus.map((gpu) => (
                <Metric
                  key={gpu.index}
                  label={`GPU ${gpu.index}`}
                  value={`${t('gpu.usage.gpuUtilization', { value: percent(gpu.utilizationPercent) })} · ${t(
                    'gpu.usage.vram',
                    { value: memory(gpu.memory) },
                  )}`}
                />
              ))}
            </dl>
            {state.usage.gpus.length === 0 ? <p style={S.hint}>{t('gpu.usage.noGpuMetrics')}</p> : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

function Metric({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div style={S.metric}>
      <dt style={S.metricLabel}>{label}</dt>
      <dd style={S.metricValue}>{value}</dd>
    </div>
  )
}

function tone(name: 'error'): { color: string } {
  return {
    color:
      name === 'error' ? 'var(--dsw-alias-label-danger, #b3261e)' : 'var(--dsw-alias-label-secondary, #5b6270)',
  }
}

const S = {
  wrap: {
    display: 'flex',
    flexDirection: 'column' as const,
    gap: '8px',
    padding: '10px 0 0',
    borderTop: '1px solid var(--dsw-alias-border-l1, #f0f0f0)',
  },
  head: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' as const },
  scope: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  button: {
    padding: '4px 10px',
    border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
    borderRadius: '8px',
    background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
    color: 'inherit',
    font: 'inherit',
    fontSize: '12px',
    cursor: 'pointer',
  },
  metrics: { margin: 0, display: 'flex', flexDirection: 'column' as const, gap: '4px' },
  metric: { display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', gap: '0 12px' },
  metricLabel: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  metricValue: { margin: 0, fontSize: '12px', overflowWrap: 'anywhere' as const },
  error: { margin: 0, fontSize: '12px' },
  hint: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
} satisfies Record<string, React.CSSProperties>
