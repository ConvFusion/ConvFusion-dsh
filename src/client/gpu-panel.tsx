/**
 * ConvFusion 2.0 — GPU 主机面板（**三处入口共用**：会话 Tab / 设置页 Tab / 右上角浮层）
 *
 * ## 这一页解决什么
 *
 * 账号在 ConvFusion.com 上被分配了 GPU 主机；实验跑在这台主机的 **Docker 实验环境**里。
 * 用户需要看见三件事、并能做三个动作：
 *
 * ```text
 * 看见：分到了哪几台（型号/数量）、Tailscale 共享到哪一步、Docker 环境开没开
 * 动作：申请 Docker 实验环境（本机生成密钥，只把公钥交给服务器）
 *       探测资源（CPU / 内存 / 每卡利用率与显存，来自容器内部）
 *       拿到一条可执行的 SSH 命令（或直接把"用这台跑实验"填进对话）
 * ```
 *
 * ## 四条边界
 *
 * 1. **私钥不出本机**：页面只拿摘要、命令与用量；密钥、ssh-config、known_hosts 全在宿主
 *    （`src/gpu.ts`）。这里没有任何自建网络请求，数据面只走宿主 `/dsh-convfusion` RPC。
 * 2. **不发明状态**：`signed-out` / `unsupported` / `error` 必须分开说，
 *    空列表就说空列表 —— 不把"没登录"显示成"没有主机"；用量读不到显示「不可用」而非 0。
 * 3. **推荐路径是对话**：手动 SSH 是次要入口，默认折叠；DSH 使用指引默认展开。
 * 4. **复制要能自证**：命令点一下即复制，复制失败必须**说出来**（"请手动选中复制"），
 *    不能再出现"以为复制到了、粘出来的却是别的内容"。
 *
 * ## 与 Codex 客户端的关系
 *
 * 2026-12 对齐 Codex 的两笔改动：SSH 直连只用 **Tailscale IP**（不依赖 MagicDNS）；
 * 新增资源探测（`GpuUsagePanel`）。复制反馈沿用本插件自己的就地提示（codex 用的是 popover）。
 */

import React from 'react'
import { copyText } from './clipboard.js'
import type { GpuWorkspaceSummary } from './gpu-host-types.js'
import { clearGpuHostsCache, readGpuHostsCache, writeGpuHostsCache } from './gpu-hosts-cache.js'
import type { Translate } from './i18n/index.js'
import type { SettingsSend } from './settings.js'
import { GpuUsagePanel } from './gpu-usage-panel.js'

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

/**
 * 一台主机当前展开的面板（同一时刻只展开一个，与 Codex 一致）。
 *
 * `ssh` 模式先占位再取命令：命令是宿主经 RPC 现算的（写 ssh-config），
 * 期间显示「正在准备 SSH 命令…」，失败则显示原因，不会留下一个空面板。
 */
type ConnectionPanel =
  | { hostId: string; mode: 'dsh' }
  | { hostId: string; mode: 'ssh'; outcome?: { command: string } | { error: string } }

export interface GpuHostsPanelProps {
  send: SettingsSend
  t: Translate
  /** 有输入框通道时，示例提示词可以**填进对话**（只填不发）。 */
  onUsePrompt?: ((text: string) => void) | undefined
  /** 输入框是否为空（非空时不覆盖用户正在写的内容）。 */
  draftEmpty?: boolean | undefined
  /** 复制实现（测试注入；缺省 = `./clipboard.js`）。 */
  copyToClipboard?: ((text: string) => Promise<boolean>) | undefined
}

export function GpuHostsPanel({
  send,
  t,
  onUsePrompt,
  draftEmpty = true,
  copyToClipboard = copyText,
}: GpuHostsPanelProps): React.JSX.Element {
  // 有本地缓存就直接显示（不联网）；没有缓存才在挂载时请求服务器。
  const [state, setState] = React.useState<HostsState>(() => {
    const cached = readGpuHostsCache()
    return cached ? { status: 'ready', hosts: cached } : { status: 'loading' }
  })
  /** 首帧来自缓存 → 挂载时不请求服务器（用户点刷新才请求）。 */
  const servedFromCache = React.useRef(state.status === 'ready')
  const [revision, setRevision] = React.useState(0)
  const [actionHost, setActionHost] = React.useState<string | null>(null)
  const [actionError, setActionError] = React.useState('')
  const [connection, setConnection] = React.useState<ConnectionPanel | null>(null)
  const [copyFeedback, setCopyFeedback] = React.useState<
    { hostId: string; target: 'prompt' | 'ssh'; ok: boolean } | null
  >(null)

  // 复制提示 1.8 s（普通）/ 2.8 s（失败，留够阅读时间）后自动消失。
  React.useEffect(() => {
    if (!copyFeedback) return undefined
    const timer = setTimeout(() => setCopyFeedback(null), copyFeedback.ok ? 1800 : 2800)
    return () => clearTimeout(timer)
  }, [copyFeedback])

  React.useEffect(() => {
    if (revision === 0 && servedFromCache.current) return undefined
    const controller = new AbortController()
    void send('gpu/workspaces', {}, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        if (result.ok) {
          // 宿主的返回必须是列表：形状不对按失败处理，不把"读不到"画成"没有主机"
          const value = result.value
          if (Array.isArray(value)) {
            const hosts = value as GpuWorkspaceSummary[]
            writeGpuHostsCache(hosts)
            setState({ status: 'ready', hosts })
          } else {
            clearGpuHostsCache()
            setState({ status: 'error' })
          }
          return
        }
        const code = result.error?.code
        const status =
          code === 'not-configured' || code === 'invalid-key'
            ? 'signed-out'
            : code === 'gpu-hosts-unavailable' || code === 'unknown-endpoint'
              ? 'unsupported'
              : 'error'
        // 账号状态变了（未登录 / 旧服务器）就丢掉旧列表；网络错误保留缓存，下次打开还能先看到。
        if (status !== 'error') clearGpuHostsCache()
        setState({ status })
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
    setCopyFeedback(null)
    setActionError('')
    setState({ status: 'loading' })
    setRevision((last) => last + 1)
  }

  const requestWorkspace = async (host: GpuWorkspaceSummary): Promise<void> => {
    if (loading || actionHost) return
    setActionHost(host.id)
    setActionError('')
    setConnection(null)
    try {
      const result = await send('gpu/workspace-request', { hostId: host.id })
      if (!result.ok) {
        setActionError(result.error?.message || t('gpu.workspace.actionError'))
      } else {
        setState({ status: 'loading' })
        setRevision((last) => last + 1)
      }
    } catch {
      setActionError(t('gpu.workspace.actionError'))
    } finally {
      setActionHost(null)
    }
  }

  /**
   * 展开 / 收起一台主机的面板。
   *
   * `ssh` 模式先写占位，再取命令（宿主现算 ssh-config）；回包只认**仍选中同一个面板**，
   * 否则用户已经切走 / 关掉了，晚到的命令不该把它重新弹出来。
   */
  const toggleConnection = async (hostId: string, mode: ConnectionPanel['mode']): Promise<void> => {
    if (connection?.hostId === hostId && connection.mode === mode) {
      setConnection(null)
      return
    }
    const selected: ConnectionPanel = { hostId, mode }
    setConnection(selected)
    setCopyFeedback(null)
    if (mode !== 'ssh') return
    let outcome: NonNullable<Extract<ConnectionPanel, { mode: 'ssh' }>['outcome']>
    try {
      const result = await send('gpu/workspace-connection', { hostId })
      outcome = result.ok
        ? { command: (result.value as { command: string }).command }
        : { error: result.error?.message || t('gpu.workspace.actionError') }
    } catch {
      outcome = { error: t('gpu.workspace.actionError') }
    }
    setConnection((current) => (current === selected ? { ...selected, outcome } : current))
  }

  const copy = async (hostId: string, target: 'prompt' | 'ssh', text: string): Promise<void> => {
    const ok = await copyToClipboard(text)
    setCopyFeedback({ hostId, target, ok })
  }

  const status =
    state.status === 'ready'
      ? state.hosts.length
        ? t('gpu.assigned', { count: state.hosts.length })
        : t('gpu.empty')
      : t(`gpu.${state.status}`)

  return (
    <section data-convfusion-gpu-panel="1" style={S.section}>
      <div data-convfusion-gpu-card="mine" style={S.card}>
        <div style={S.header}>
          <h2 style={S.title}>{t('gpu.mine.title')}</h2>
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
          <ul style={S.list} role="list">
          {state.hosts.map((host) => {
            const ready = networkReady(host)
            const missingKey = host.workspaceStatus === 'ready' && !host.localIdentity
            const spec = gpuSpecText(host)
            const selected = connection?.hostId === host.id ? connection : null
            const guideOpen = selected?.mode === 'dsh'
            const sshOpen = selected?.mode === 'ssh'
            const sshOutcome = sshOpen ? selected.outcome : undefined
            const copied =
              copyFeedback?.ok === true && copyFeedback.hostId === host.id ? copyFeedback.target : null
            const prompt = t('gpu.workspace.example', { host: host.name })
            const busy = actionHost === host.id
            const guideId = `gpu-guide-${host.id}`
            const sshId = `gpu-ssh-${host.id}`

            return (
              <li key={host.id} style={S.hostCard}>
                <div style={S.hostHeader}>
                  <div style={S.hostIdentity}>
                    <span style={S.hostName}>{host.name}</span>
                    {spec ? <span style={S.gpuSpec}>{spec}</span> : null}
                  </div>
                  <div style={S.badges}>
                    <span
                      style={{
                        ...S.pill,
                        ...toneStyle(
                          ready ? 'success' : host.networkAccess === 'account-mismatch' ? 'error' : 'warn',
                        ),
                      }}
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
                      {t(
                        missingKey
                          ? 'gpu.workspaceBadge.keyMissing'
                          : `gpu.workspaceBadge.${host.workspaceStatus}`,
                      )}
                    </span>
                  </div>
                </div>

                <div style={S.metaBlock}>
                  <dl style={S.meta}>
                    <div style={S.metaRow}>
                      <dt style={S.metaLabel}>Tailscale IP</dt>
                      <dd style={S.metaValue}>
                        <code style={S.code}>{host.tailscaleIp}</code>
                      </dd>
                    </div>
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
                  {/* 资源探测只对"现在就能用"的环境有意义；未开通时按钮点了也只会失败 */}
                  {canUseHost(host) ? (
                    <GpuUsagePanel hostId={host.id} hostName={host.name} send={send} t={t} />
                  ) : null}
                </div>

                {!ready ? (
                  <p
                    style={{
                      ...S.notice,
                      ...toneStyle(host.networkAccess === 'account-mismatch' ? 'error' : 'warn'),
                    }}
                  >
                    {t(`gpu.network.${host.networkAccess}`)}
                  </p>
                ) : null}
                {missingKey ? (
                  <p style={{ ...S.notice, ...toneStyle('warn') }}>{t('gpu.workspace.keyMissing')}</p>
                ) : null}
                {host.workspaceStatus === 'requested' || host.workspaceStatus === 'unsupported' ? (
                  <p style={S.hint}>{t(`gpu.workspace.${host.workspaceStatus}`)}</p>
                ) : null}

                {host.workspaceStatus === 'unrequested' ? (
                  <div style={S.footer}>
                    <button
                      type="button"
                      style={{ ...S.button, opacity: busy ? 0.55 : 1 }}
                      disabled={busy}
                      onClick={() => void requestWorkspace(host)}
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
                        aria-controls={guideId}
                        onClick={() => void toggleConnection(host.id, 'dsh')}
                      >
                        <span>{t('gpu.workspace.dshTitle')}</span>
                        <span style={{ ...S.tag, ...toneStyle('success') }}>
                          {t('gpu.workspace.recommended')}
                        </span>
                        <span style={S.chevron}>{guideOpen ? '▾' : '▸'}</span>
                      </button>
                      <button
                        type="button"
                        style={S.sshToggle}
                        aria-expanded={sshOpen}
                        aria-controls={sshId}
                        onClick={() => void toggleConnection(host.id, 'ssh')}
                      >
                        <span>
                          {t(sshOpen ? 'gpu.workspace.hideConnection' : 'gpu.workspace.connect')}
                        </span>
                        <span style={{ ...S.tag, ...toneStyle('neutral') }}>
                          {t('gpu.workspace.notRecommended')}
                        </span>
                      </button>
                    </div>

                    <div id={guideId} hidden={!guideOpen}>
                      {guideOpen ? (
                        <div style={S.guide}>
                          <p style={S.hint}>{t('gpu.workspace.dshHint')}</p>
                          <div style={S.promptBox}>
                            <div style={S.promptHead}>
                              <span style={S.promptLabel}>{t('gpu.workspace.exampleLabel')}</span>
                              <span style={S.promptActions}>
                                {onUsePrompt && draftEmpty ? (
                                  <button
                                    type="button"
                                    style={S.linkButton}
                                    onClick={() => onUsePrompt(prompt)}
                                  >
                                    {t('gpu.workspace.usePrompt')}
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  style={S.linkButton}
                                  onClick={() => void copy(host.id, 'prompt', prompt)}
                                >
                                  {t(
                                    copied === 'prompt'
                                      ? 'gpu.workspace.copied'
                                      : 'gpu.workspace.copyExample',
                                  )}
                                </button>
                              </span>
                            </div>
                            <blockquote style={S.quote}>{prompt}</blockquote>
                          </div>
                        </div>
                      ) : null}
                    </div>

                    <div id={sshId} hidden={!sshOpen}>
                      {sshOpen ? (
                        sshOutcome === undefined ? (
                          <p style={S.hint} role="status">
                            {t('gpu.workspace.preparingConnection')}
                          </p>
                        ) : 'error' in sshOutcome ? (
                          <p style={{ ...S.notice, ...toneStyle('error') }} role="alert">
                            {sshOutcome.error}
                          </p>
                        ) : (
                          <div style={S.commandPanel}>
                            <div style={S.commandRow}>
                              {/*
                                点一下命令即复制，`user-select: all` 让手动拖选也只选中这一条
                                —— 复制入口必须只产出命令本身，不带邻居字符。
                              */}
                              <pre style={S.pre}>
                                <code
                                  style={{ ...S.code, cursor: 'copy', userSelect: 'all' }}
                                  title={t('gpu.workspace.clickToCopy')}
                                  onClick={() => void copy(host.id, 'ssh', sshOutcome.command)}
                                >
                                  {sshOutcome.command}
                                </code>
                              </pre>
                              <button
                                type="button"
                                style={S.button}
                                onClick={() => void copy(host.id, 'ssh', sshOutcome.command)}
                              >
                                {t(
                                  copied === 'ssh'
                                    ? 'gpu.workspace.copied'
                                    : 'gpu.workspace.copyCommand',
                                )}
                              </button>
                            </div>
                            {copyFeedback && copyFeedback.hostId === host.id && copyFeedback.target === 'ssh' ? (
                              <p
                                style={{
                                  ...S.hint,
                                  ...toneStyle(copyFeedback.ok ? 'success' : 'error'),
                                }}
                                role="status"
                              >
                                {t(
                                  copyFeedback.ok
                                    ? 'gpu.workspace.commandCopied'
                                    : 'gpu.workspace.commandCopyFailed',
                                )}
                              </p>
                            ) : null}
                          </div>
                        )
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </li>
            )
          })}
          </ul>
        ) : null}
      </div>

      {/* 推荐云主机：先留位，等服务器能力上线后再接数据 */}
      <div data-convfusion-gpu-card="cloud" style={S.card}>
        <div style={S.header}>
          <h2 style={S.title}>{t('gpu.cloud.title')}</h2>
          <span style={S.soon}>{t('gpu.cloud.soon')}</span>
        </div>
        <div style={S.cloudPreview} aria-hidden="true">
          <div style={S.cloudIcon}>
            <CloudGpuIcon />
          </div>
          <div style={S.cloudInfo}>
            <div style={S.cloudTitleRow}>
              <span style={S.cloudProvider}>{t('gpu.cloud.provider')}</span>
              <span style={S.cloudPrice}>{t('gpu.cloud.price')}</span>
            </div>
            <span style={S.cloudChips}>
              <span style={S.chip}>{t('gpu.cloud.gpu')}</span>
              <span style={S.chip}>{t('gpu.cloud.cpu')}</span>
              <span style={S.chip}>{t('gpu.cloud.memory')}</span>
            </span>
          </div>
        </div>
      </div>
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

/** 推荐云主机的占位图标（云 + GPU 线条；跟随次要文字色）。 */
function CloudGpuIcon(): React.JSX.Element {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M7.2 18.2h9.6a3.6 3.6 0 0 0 .6-7.15 5.4 5.4 0 0 0-10.3-1.2A4.05 4.05 0 0 0 7.2 18.2Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="9" y="11.4" width="6" height="4.4" rx="1" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="10.7" cy="13.6" r="0.8" fill="currentColor" opacity="0.65" />
      <circle cx="13.3" cy="13.6" r="0.8" fill="currentColor" opacity="0.65" />
    </svg>
  )
}

const S = {
  section: { display: 'flex', flexDirection: 'column' as const, gap: '12px' },
  card: {
    display: 'flex',
    flexDirection: 'column' as const,
    gap: '10px',
    border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
    borderRadius: '12px',
    padding: '14px 16px',
    background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
  },
  cloudPreview: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    padding: '12px 14px',
    border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
    borderRadius: '10px',
    background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
  },
  cloudIcon: {
    flex: '0 0 auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '40px',
    height: '40px',
    borderRadius: '10px',
    background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
    color: 'var(--dsw-alias-brand, #2563eb)',
  },
  cloudInfo: { display: 'flex', flexDirection: 'column' as const, gap: '7px', flex: '1 1 auto', minWidth: 0 },
  cloudTitleRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: '10px',
    flexWrap: 'wrap' as const,
  },
  cloudProvider: { fontSize: '13px', fontWeight: 600 as const },
  cloudPrice: { fontSize: '12px', color: 'var(--dsw-alias-brand, #2563eb)', whiteSpace: 'nowrap' as const },
  cloudChips: { display: 'flex', gap: '6px', flexWrap: 'wrap' as const },
  chip: {
    fontSize: '11px',
    lineHeight: '18px',
    padding: '0 8px',
    borderRadius: '999px',
    background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
    border: '1px solid var(--dsw-alias-border-l1, #f0f0f0)',
    color: 'var(--dsw-alias-label-secondary, #5b6270)',
  },
  soon: {
    fontSize: '11px',
    lineHeight: '18px',
    padding: '0 8px',
    borderRadius: '999px',
    border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
    color: 'var(--dsw-alias-label-secondary, #5b6270)',
  },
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
  hostHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    flexWrap: 'wrap' as const,
  },
  hostIdentity: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 },
  hostName: { fontWeight: 600 as const, fontSize: '14px' },
  gpuSpec: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  badges: { display: 'flex', gap: '6px', flexWrap: 'wrap' as const },
  pill: { fontSize: '11px', lineHeight: '18px', padding: '0 7px', borderRadius: '999px', border: '1px solid currentColor' },
  metaBlock: {
    display: 'flex',
    flexDirection: 'column' as const,
    gap: '8px',
    padding: '10px 12px',
    border: '1px solid var(--dsw-alias-border-l1, #f0f0f0)',
    borderRadius: '10px',
    background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
  },
  meta: { margin: 0, display: 'flex', flexDirection: 'column' as const, gap: '4px' },
  metaRow: { display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', gap: '0 12px' },
  metaLabel: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
  metaValue: { margin: 0, minWidth: 0, overflowWrap: 'anywhere' as const },
  code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' },
  notice: { margin: 0, fontSize: '12px' },
  hint: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5b6270)' },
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
  commandPanel: { display: 'flex', flexDirection: 'column' as const, gap: '6px' },
  commandRow: { display: 'flex', alignItems: 'flex-start', gap: '8px', flexWrap: 'wrap' as const },
  pre: {
    margin: 0,
    padding: '6px 8px',
    borderRadius: '8px',
    background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
    border: '1px solid var(--dsw-alias-border-l1, #f0f0f0)',
    maxWidth: '100%',
    overflowWrap: 'anywhere' as const,
  },
} satisfies Record<string, React.CSSProperties>
