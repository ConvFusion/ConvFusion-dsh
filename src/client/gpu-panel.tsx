/**
 * ConvFusion 2.0 — 会话 Tab「GPU 主机」的正文
 *
 * ```text
 * 对话 | 轨迹 | 研究进展（19） | 科V社区（20） | GPU 主机（21）
 * ```
 *
 * ## 这一页解决什么
 *
 * 账号在 ConvFusion.com 上被分配了 GPU 主机；实验跑在这台主机的 **Docker 实验环境**里。
 * 用户需要看见三件事、并能做两个动作：
 *
 * ```text
 * 看见：分到了哪几台（型号/数量）、Tailscale 共享到哪一步、Docker 环境开没开
 * 动作：申请 Docker 实验环境（本机生成密钥，只把公钥交给服务器）
 *       拿到一条可执行的 SSH 命令（或直接把"用这台跑实验"填进对话）
 * ```
 *
 * ## 三条边界
 *
 * 1. **私钥不出本机**：页面只拿摘要与命令；密钥、ssh-config、known_hosts 全在宿主
 *    （`src/gpu.ts`）。这里**没有**任何网络请求，数据面只走宿主已有的 `/dsh-convfusion` RPC。
 * 2. **不发明状态**：`signed-out` / `unsupported` / `error` 必须分开说，
 *    空列表就说空列表 —— 不把"没登录"显示成"没有主机"。
 * 3. **推荐路径是对话**：手动 SSH 是次要入口（codex 的同一结论：尽量让 Agent 连接，
 *    用户不要手抄 IP/端口）。所以 DSH 指引默认展开、SSH 命令默认折叠。
 *
 * ## 为什么自己给滚动与列宽
 *
 * `conversation.view` 的容器是 `flex: 1; min-height: 0`、**没有 overflow**，外层
 * `.centerCol` 还是 `overflow: hidden`；不自己给滚动，长内容会被裁掉。列宽沿用
 * 「研究进展 / 科V社区」的固定居中列（880px），不用对话那条可拖拽宽度。
 */

import React from 'react'
import { copyText } from './clipboard.js'
import type { GpuConnection, GpuWorkspaceSummary } from './gpu-host-types.js'
import type { Translate } from './i18n/index.js'
import type { SettingsSend } from './settings.js'

/** 主机的网络共享是否已经可用（只有这两种状态能连）。 */
export function networkReady(host: Pick<GpuWorkspaceSummary, 'networkAccess'>): boolean {
  return host.networkAccess === 'existing' || host.networkAccess === 'accepted'
}

/** 这台主机现在能不能直接用（环境开通 + 本机有匹配密钥 + 网络可用）。 */
export function canUseHost(host: GpuWorkspaceSummary): boolean {
  return host.workspaceStatus === 'ready' && host.localIdentity && networkReady(host)
}

/** GPU 规格文案（`A100 × 4`；缺型号只有数量时只写数量；都缺则不显示）。 */
export function gpuSpecText(host: Pick<GpuWorkspaceSummary, 'gpuModel' | 'gpuCount'>): string | null {
  const model = host.gpuModel
  const count = host.gpuCount
  if (model && count !== null) return `${model} × ${count}`
  if (model) return model
  if (count !== null) return `${count} GPU`
  return null
}

type HostsState =
  | { status: 'loading' | 'signed-out' | 'unsupported' | 'error' }
  | { status: 'ready'; hosts: GpuWorkspaceSummary[] }

export interface GpuHostsPanelProps {
  send: SettingsSend
  t: Translate
  /** 有输入框通道时，示例提示词可以**填进对话**（只填不发）。 */
  onUsePrompt?: ((text: string) => void) | undefined
  /** 输入框是否为空（非空时不覆盖用户正在写的内容）。 */
  draftEmpty?: boolean | undefined
  /**
   * 外框已经写了标题时（右上角浮层 / 设置页 Tab）传 true：只留刷新按钮，
   * 不在同一个面板里重复两遍「GPU 主机」。
   */
  hideTitle?: boolean | undefined
  /** 复制实现（测试注入；缺省 = `./clipboard.js`）。 */
  copyToClipboard?: ((text: string) => Promise<boolean>) | undefined
}

export function GpuHostsPanel({
  send,
  t,
  onUsePrompt,
  draftEmpty = true,
  hideTitle = false,
  copyToClipboard = copyText,
}: GpuHostsPanelProps): JSX.Element {
  const [state, setState] = React.useState<HostsState>({ status: 'loading' })
  const [revision, setRevision] = React.useState(0)
  const [actionHost, setActionHost] = React.useState<string | null>(null)
  const [actionError, setActionError] = React.useState('')
  const [connection, setConnection] = React.useState<Pick<GpuConnection, 'hostId' | 'command'> | null>(null)
  const [openGuides, setOpenGuides] = React.useState<Record<string, boolean>>({})
  const [copied, setCopied] = React.useState<string | null>(null)
  const copyTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current)
    },
    [],
  )

  React.useEffect(() => {
    const controller = new AbortController()
    void send('gpu/workspaces', {}, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        if (result.ok) {
          // 宿主的返回必须是列表：形状不对按失败处理，不把"读不到"画成"没有主机"
          const value = result.value
          setState(Array.isArray(value)
            ? { status: 'ready', hosts: value as GpuWorkspaceSummary[] }
            : { status: 'error' })
          return
        }
        const code = result.error?.code
        setState({
          status:
            code === 'not-configured' || code === 'invalid-key'
              ? 'signed-out'
              : code === 'gpu-hosts-unavailable' || code === 'unknown-endpoint'
                ? 'unsupported'
                : 'error',
        })
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: 'error' })
      })
    return () => controller.abort()
  }, [send, revision])

  const loading = state.status === 'loading'
  const refresh = (): void => {
    if (loading || actionHost) return
    setConnection(null)
    setOpenGuides({})
    setActionError('')
    setState({ status: 'loading' })
    setRevision((last) => last + 1)
  }

  const runAction = async (host: GpuWorkspaceSummary, request: boolean): Promise<void> => {
    if (loading || actionHost) return
    setActionHost(host.id)
    setActionError('')
    setConnection(null)
    try {
      const result = await send(request ? 'gpu/workspace-request' : 'gpu/workspace-connection', {
        hostId: host.id,
      })
      if (!result.ok) {
        setActionError(result.error?.message || t('gpu.workspace.actionError'))
      } else if (request) {
        setState({ status: 'loading' })
        setRevision((last) => last + 1)
      } else {
        const value = result.value as Partial<GpuConnection>
        if (typeof value.command !== 'string') {
          setActionError(t('gpu.workspace.actionError'))
        } else {
          setConnection({ hostId: host.id, command: value.command })
        }
      }
    } catch {
      setActionError(t('gpu.workspace.actionError'))
    } finally {
      setActionHost(null)
    }
  }

  const toggleConnection = (host: GpuWorkspaceSummary): void => {
    if (connection?.hostId === host.id) {
      setConnection(null)
      return
    }
    void runAction(host, false)
  }

  const toggleGuide = (hostId: string): void => {
    setOpenGuides((current) => ({ ...current, [hostId]: !current[hostId] }))
  }

  const doCopy = async (id: string, text: string): Promise<void> => {
    if (!(await copyToClipboard(text))) return
    setCopied(id)
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopied((current) => (current === id ? null : current)), 1800)
  }

  const status =
    state.status === 'ready'
      ? state.hosts.length
        ? t('gpu.assigned', { count: state.hosts.length })
        : t('gpu.empty')
      : t(`gpu.${state.status}`)

  return (
    <section data-convfusion-gpu-panel="1" style={S.card}>
      <div style={S.header}>
        {hideTitle ? <span /> : <h2 style={S.title}>{t('gpu.title')}</h2>}
        <button
          type="button"
          style={{ ...S.button, opacity: loading || actionHost ? 0.55 : 1 }}
          disabled={loading || Boolean(actionHost)}
          onClick={refresh}
        >
          {t('gpu.refresh')}
        </button>
      </div>
      <p style={S.status} role="status">
        {status}
      </p>
      {actionError ? (
        <p style={{ ...S.status, color: 'var(--dsw-alias-label-danger, #b3261e)' }} role="alert">
          {actionError}
        </p>
      ) : null}

      {state.status === 'ready' && state.hosts.length > 0 ? (
        <ul style={S.list}>
          {state.hosts.map((host) => {
            const ready = networkReady(host)
            const missingKey = host.workspaceStatus === 'ready' && !host.localIdentity
            const spec = gpuSpecText(host)
            const guideOpen = Boolean(openGuides[host.id])
            const prompt = t('gpu.workspace.example', { host: host.name })
            const command = connection?.hostId === host.id ? connection.command : null
            const busy = actionHost === host.id

            return (
              <li key={host.id} style={S.hostCard}>
                <div style={S.hostHeader}>
                  <div style={S.hostIdentity}>
                    <span style={S.hostName}>{host.name}</span>
                    {spec ? <span style={S.gpuSpec}>{spec}</span> : null}
                  </div>
                  <div style={S.badges}>
                    <span
                      style={{ ...S.pill, ...toneStyle(ready ? 'success' : host.networkAccess === 'account-mismatch' ? 'error' : 'warn') }}
                      title={t(`gpu.network.${host.networkAccess}`)}
                    >
                      {t(`gpu.networkBadge.${host.networkAccess}`)}
                    </span>
                    <span
                      style={{
                        ...S.pill,
                        ...toneStyle(
                          missingKey
                            ? 'warn'
                            : host.workspaceStatus === 'ready'
                              ? 'success'
                              : host.workspaceStatus === 'requested'
                                ? 'warn'
                                : 'neutral',
                        ),
                      }}
                      title={t(
                        missingKey ? 'gpu.workspace.keyMissing' : `gpu.workspace.${host.workspaceStatus}`,
                      )}
                    >
                      {t(missingKey ? 'gpu.workspaceBadge.keyMissing' : `gpu.workspaceBadge.${host.workspaceStatus}`)}
                    </span>
                  </div>
                </div>

                <dl style={S.meta}>
                  <div style={S.metaRow}>
                    <dt style={S.metaLabel}>Tailscale IP</dt>
                    <dd style={S.metaValue}>
                      <code style={S.code}>{host.tailscaleIp}</code>
                    </dd>
                  </div>
                  {host.tailscaleDnsName ? (
                    <div style={S.metaRow}>
                      <dt style={S.metaLabel}>MagicDNS</dt>
                      <dd style={S.metaValue}>
                        <code style={S.code}>{host.tailscaleDnsName}</code>
                      </dd>
                    </div>
                  ) : null}
                  {host.workspaceStatus === 'unsupported' ? (
                    <>
                      <div style={S.metaRow}>
                        <dt style={S.metaLabel}>{t('gpu.sshUser')}</dt>
                        <dd style={S.metaValue}>
                          <code style={S.code}>{host.sshUsername}</code>
                        </dd>
                      </div>
                      <div style={S.metaRow}>
                        <dt style={S.metaLabel}>{t('gpu.sshPort')}</dt>
                        <dd style={S.metaValue}>
                          <code style={S.code}>{host.sshPort}</code>
                        </dd>
                      </div>
                    </>
                  ) : null}
                </dl>

                {!ready ? (
                  <p style={{ ...S.notice, ...toneStyle(host.networkAccess === 'account-mismatch' ? 'error' : 'warn') }}>
                    {t(`gpu.network.${host.networkAccess}`)}
                  </p>
                ) : null}
                {missingKey ? <p style={{ ...S.notice, ...toneStyle('warn') }}>{t('gpu.workspace.keyMissing')}</p> : null}
                {host.workspaceStatus === 'requested' || host.workspaceStatus === 'unsupported' ? (
                  <p style={S.hint}>{t(`gpu.workspace.${host.workspaceStatus}`)}</p>
                ) : null}

                {host.workspaceStatus === 'unrequested' ? (
                  <div style={S.footer}>
                    <button
                      type="button"
                      style={{ ...S.button, opacity: busy ? 0.55 : 1 }}
                      disabled={busy}
                      onClick={() => void runAction(host, true)}
                    >
                      {t('gpu.workspace.request')}
                    </button>
                    <span style={S.hint}>{t('gpu.workspace.unrequested')}</span>
                  </div>
                ) : null}

                {canUseHost(host) ? (
                  <div style={S.footer}>
                    <div style={S.actionBar}>
                      <button
                        type="button"
                        style={S.guideToggle}
                        aria-expanded={guideOpen}
                        onClick={() => toggleGuide(host.id)}
                      >
                        <span>{t('gpu.workspace.dshTitle')}</span>
                        <span style={{ ...S.tag, ...toneStyle('success') }}>{t('gpu.workspace.recommended')}</span>
                        <span style={S.chevron}>{guideOpen ? '▾' : '▸'}</span>
                      </button>
                      <button
                        type="button"
                        style={{ ...S.sshToggle, opacity: busy ? 0.55 : 1 }}
                        disabled={busy}
                        aria-expanded={command !== null}
                        onClick={() => toggleConnection(host)}
                      >
                        <span>{t(command === null ? 'gpu.workspace.connect' : 'gpu.workspace.hideConnection')}</span>
                        <span style={{ ...S.tag, ...toneStyle('neutral') }}>{t('gpu.workspace.notRecommended')}</span>
                      </button>
                    </div>

                    {guideOpen ? (
                      <div style={S.guide}>
                        <p style={S.hint}>{t('gpu.workspace.dshHint')}</p>
                        <div style={S.promptBox}>
                          <div style={S.promptHead}>
                            <span style={S.promptLabel}>{t('gpu.workspace.exampleLabel')}</span>
                            <span style={S.promptActions}>
                              {onUsePrompt && draftEmpty ? (
                                <button type="button" style={S.linkButton} onClick={() => onUsePrompt(prompt)}>
                                  {t('gpu.workspace.usePrompt')}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                style={S.linkButton}
                                onClick={() => void doCopy(host.id, prompt)}
                              >
                                {t(copied === host.id ? 'gpu.workspace.copied' : 'gpu.workspace.copyExample')}
                              </button>
                            </span>
                          </div>
                          <blockquote style={S.quote}>{prompt}</blockquote>
                        </div>
                      </div>
                    ) : null}

                    {command !== null ? (
                      <div style={S.commandRow}>
                        <code style={{ ...S.code, ...S.command }}>{command}</code>
                        <button
                          type="button"
                          style={S.linkButton}
                          onClick={() => void doCopy(`${host.id}:cmd`, command)}
                        >
                          {t(copied === `${host.id}:cmd` ? 'gpu.workspace.copied' : 'gpu.workspace.copyCommand')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}

/* ════════════════════════════════════════════════════════════════════════
 * 样式（与「研究进展」同一套 DSH token；不引外部样式表）
 * ════════════════════════════════════════════════════════════════════════ */

type Tone = 'success' | 'warn' | 'error' | 'neutral'

function toneStyle(tone: Tone): { color: string; borderColor: string } {
  const map: Record<Tone, string> = {
    success: 'var(--dsw-alias-label-success, #1a7f37)',
    warn: 'var(--dsw-alias-label-warning, #9a6700)',
    error: 'var(--dsw-alias-label-danger, #b3261e)',
    neutral: 'var(--dsw-alias-label-secondary, #5b6270)',
  }
  const color = map[tone]
  return { color, borderColor: color }
}

const S = {
  card: { display: 'flex', flexDirection: 'column' as const, gap: '10px' },
  header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
  title: { margin: 0, fontSize: '15px', fontWeight: 600 as const },
  status: { margin: 0, fontSize: '13px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  list: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column' as const, gap: '10px' },
  hostCard: {
    border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
    borderRadius: '10px',
    padding: '12px 14px',
    display: 'flex',
    flexDirection: 'column' as const,
    gap: '8px',
    background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
  },
  hostHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' as const },
  hostIdentity: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 },
  hostName: { fontWeight: 600 as const, fontSize: '14px' },
  gpuSpec: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  badges: { display: 'flex', gap: '6px', flexWrap: 'wrap' as const },
  pill: { fontSize: '11px', lineHeight: '18px', padding: '0 7px', borderRadius: '999px', border: '1px solid currentColor' },
  meta: { margin: 0, display: 'flex', flexDirection: 'column' as const, gap: '4px' },
  metaRow: { display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', gap: '0 12px' },
  metaLabel: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  metaValue: { margin: 0, minWidth: 0, overflowWrap: 'anywhere' as const },
  code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' },
  notice: { margin: 0, fontSize: '12px' },
  hint: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  footer: { display: 'flex', flexDirection: 'column' as const, gap: '8px' },
  actionBar: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' as const },
  button: {
    padding: '5px 10px',
    border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
    borderRadius: '8px',
    background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
    color: 'inherit',
    font: 'inherit',
    fontSize: '12px',
    cursor: 'pointer',
  },
  guideToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '5px 10px',
    border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
    borderRadius: '8px',
    background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
    color: 'inherit',
    font: 'inherit',
    fontSize: '12px',
    cursor: 'pointer',
  },
  sshToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '5px 10px',
    border: '1px solid transparent',
    borderRadius: '8px',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary, #5b6270)',
    font: 'inherit',
    fontSize: '12px',
    cursor: 'pointer',
  },
  tag: { fontSize: '10px', padding: '0 5px', borderRadius: '999px', border: '1px solid currentColor' },
  chevron: { fontSize: '10px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  guide: { display: 'flex', flexDirection: 'column' as const, gap: '6px' },
  promptBox: {
    border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
    borderRadius: '8px',
    padding: '8px 10px',
    background: 'var(--dsw-alias-bg-base, #ffffff)',
    display: 'flex',
    flexDirection: 'column' as const,
    gap: '4px',
  },
  promptHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
  promptLabel: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  promptActions: { display: 'inline-flex', gap: '8px' },
  linkButton: {
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-brand, #2563eb)',
    font: 'inherit',
    fontSize: '12px',
    cursor: 'pointer',
    padding: 0,
  },
  quote: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-primary, #0f1115)' },
  commandRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' as const },
  command: { padding: '3px 6px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)' },
} satisfies Record<string, React.CSSProperties>
