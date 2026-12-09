/**
 * ConvFusion — **科研多步轨迹采集**（DSH 客户端，服务器 v4.0）
 *
 * ## 这是什么
 *
 * 用户**显式授权**后，把研究会话里的多步轨迹（对话 / 工具调用 / 研究状态快照）
 * 记录到本机私有队列，由宿主后台异步上传到 ConvFusion.com，用于构建科研决策与
 * 规划模型的数据集。**默认关闭**，且与 DCRM 决策辅助开关互相独立。
 *
 * ## 四条硬约束
 *
 * 1. **不阻塞 Agent**：采集只在 `agent/pre-step` / `agent/turn-stopping` 里做**同步、本地**
 *    的入队；网络只发生在后台 uploader 里。任何异常都被吞掉（采集失败绝不能影响对话）。
 * 2. **只采研究根**：`isResearchWorkspace` 判否就什么都不做；逐工作区可用
 *    `.convfusion/telemetry.json` 的 `policy = "disabled"` 退出（单独文件，不会被身份 marker 重写）。
 * 3. **不碰凭据/密钥**：不读 auth 头、不读 SSH 私钥、不改工作区文件；队列目录 0700、文件 0600。
 * 4. **只采"人说的话"**：`system/message`、`developer/message`、非 `source.kind === 'user'`
 *    的 user/message（skill / 系统注入）一律不采。
 *
 * ## 为什么按 turn 批量读 session 事件
 *
 * Harness 的 `session/event` 是权威日志（含 `user/message` / `assistant/message` /
 * `tool/call` / `tool/result`）。在 `turn-stopping` 时一次读出本 turn 的事件，比逐事件
 * 订阅更稳：不需要额外的 `sessions` 注入，也不会因为事件乱序丢字段。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  resolveConvFusionApiKey,
  resolveServerUrl,
  type Config,
} from '../config.js'
import {
  checkTrajectoryBlobs,
  fetchTrajectoryCapability,
  ServerError,
  updateTrajectoryConsent,
  uploadTrajectoryBlob,
  uploadTrajectoryEventsBatch,
  type FetchLike,
  type ServerRequestOptions,
  type TrajectoryCapability,
} from '../server-client.js'
import { isResearchWorkspace, researchWorkspaceOf } from './workspace.js'
import { WORK_MARKER_REL } from './work-identity.js'

/**
 * 逐工作区的轨迹策略**单独一个文件**，不写进 `.convfusion/work.json`。
 *
 * 那个 marker 会被整合提示词/下载流程整体重写（只保留身份字段），把 telemetry 放进去
 * 会在下一次写身份时被静默抹掉。单独文件只由本模块读写，语义稳定。
 */
const TELEMETRY_POLICY_REL = '.convfusion/telemetry.json'

/* ════════════════════════════════════════════════════════════════════════
 * 公开类型
 * ════════════════════════════════════════════════════════════════════════ */

export type CaptureMode = 'dsh_runtime_full'
export type WorkspaceTelemetryPolicy = 'inherit_account' | 'disabled'

/** 服务器事件信封（与 `ConvFusion-server/app/schemas/trajectory.py` 对齐）。 */
export interface TrajectoryEventEnvelope {
  protocol_version: string
  event_id: string
  session_id: string
  turn_id: string | null
  seq: number
  event_type: string
  occurred_at: string
  capture_epoch: number
  capture_mode: CaptureMode
  client: { host: 'dsh'; plugin_version: string; host_version: string | null }
  workspace: {
    local_workspace_id: string
    server_workspace_id: string | null
    project_id: string | null
  }
  payload: Record<string, unknown>
}

export interface CachedTrajectoryCapability extends TrajectoryCapability {
  checkedAt: string
}

/** 【数据与服务】Tab 要展示的状态（全部是**本机可算**的事实，不猜服务器）。 */
export interface TrajectoryStatus {
  loggedIn: boolean
  captureEnabled: boolean
  captureEpoch: number
  consentVersion: string | null
  requiredConsentVersion: string
  protocolVersion: string
  maxBlobBytes: number
  workspaceRecognized: boolean
  workspacePolicy: WorkspaceTelemetryPolicy
  effectiveActive: boolean
  captureMode: CaptureMode | null
  pendingEvents: number
  pendingBlobs: number
  uploadedEvents: number
  uploadedBlobs: number
  lastUploadedAt: string | null
  lastCheckedAt: string | null
  lastError: string | null
}

/** 结构性读取：只依赖 session 的这三个成员，不 import 宿主包。 */
export interface TrajectorySessionLike {
  id: string
  header?: { cwd?: unknown }
  /** 日志长度（`Session.seq`）；用于只读尾部一段，避免长会话整表复制。 */
  seq?: number
  snapshotEvents(fromSeq?: number): readonly TrajectorySessionEventLike[]
}

export interface TrajectorySessionEventLike {
  type: string
  seq: number
  time: number
  data: unknown
}

export interface TrajectoryService {
  /** 读状态（可选刷新服务器授权；`workspaceRoot` = 研究根）。 */
  getStatus(workspaceRoot?: string, refresh?: boolean): Promise<TrajectoryStatus>
  /** 账号级授权（服务器是唯一事实来源）。 */
  setConsent(enabled: boolean, workspaceRoot?: string): Promise<TrajectoryStatus>
  /** 逐工作区退出 / 恢复。 */
  setWorkspacePolicy(workspaceRoot: string, policy: WorkspaceTelemetryPolicy): TrajectoryStatus
  /** 立即上传（界面上的「立即同步」，或 turn 结束后自动调度）。 */
  flush(workspaceRoot?: string): Promise<TrajectoryStatus>
  /** `agent/pre-step` 的 step=1：记录本 turn 的起点并抓 pre 快照。 */
  noteTurnStart(session: TrajectorySessionLike, turn: number): void
  /** `agent/turn-stopping`：把本 turn 的事件入队并抓 post 快照。 */
  noteTurnStop(session: TrajectorySessionLike, turn: number): void
  /** 定时 / 延迟 flush（幂等）。 */
  scheduleFlush(delayMs?: number): void
  dispose(): void
}

export interface TrajectoryServiceOptions {
  /** `$DSH_HOME/convfusion`（与定制文件同目录；队列在其下 `telemetry/`）。 */
  home: string
  getConfig: () => Config
  env?: NodeJS.ProcessEnv
  pluginVersion: string
  fetchImpl?: FetchLike
  /** 单次请求超时（测试注入小值）。 */
  timeoutMs?: number
}

/* ════════════════════════════════════════════════════════════════════════
 * 常量与小工具
 * ════════════════════════════════════════════════════════════════════════ */

const DEFAULT_PROTOCOL_VERSION = '4.0'
const DEFAULT_MAX_BATCH = 100
const DEFAULT_MAX_BLOB_BYTES = 50 * 1024 * 1024
const INLINE_TEXT_THRESHOLD_BYTES = 16 * 1024
const CAPABILITY_REFRESH_MS = 5 * 60_000
const AUTO_FLUSH_DELAY_MS = 2_000
const SNAPSHOT_MAX_FILES = 200
/** 回看多少条事件找本 turn 的起点（够覆盖工具密集的 turn；找不到就跳过这一轮）。 */
const TURN_SCAN_EVENTS = 512
const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024
const SNAPSHOT_TEXT_EXTS = new Set([
  '.md', '.markdown', '.json', '.jsonl', '.ndjson', '.tex', '.bib', '.txt',
  '.yaml', '.yml', '.toml', '.csv', '.tsv', '.mmd', '.svg',
])
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build', 'tmp'])

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function readJson<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

/** 原子写：临时文件 + rename（失败不抛，只记录）。 */
function writeJsonAtomic(path: string, value: unknown): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    /* 采集不能因为磁盘问题影响 Agent */
  }
}

/** 账号隔离键：服务器地址 + API Key 的哈希（**不落明文 Key**）。 */
export function trajectoryAccountKey(baseUrl: string, apiKey: string): string {
  return sha256Hex(`${baseUrl}\n${apiKey}`).slice(0, 32)
}

function accountDir(home: string, key: string): string {
  return join(home, 'telemetry', 'accounts', key)
}

/** 研究根的稳定本地 id（只用于服务器关联，不暴露路径）。 */
export function localWorkspaceIdOf(root: string): string {
  return `dsh_${sha256Hex(safeRealpath(root)).slice(0, 24)}`
}

/* ════════════════════════════════════════════════════════════════════════
 * 队列 / 快照
 * ════════════════════════════════════════════════════════════════════════ */

interface AccountStats {
  uploadedEvents: number
  uploadedBlobs: number
  droppedStaleEvents: number
  lastUploadedAt: string | null
  lastError: string | null
}

interface AccountState {
  sessions: Record<string, { seq: number; observed: string[] }>
  stats: AccountStats
}

function emptyState(): AccountState {
  return {
    sessions: {},
    stats: {
      uploadedEvents: 0,
      uploadedBlobs: 0,
      droppedStaleEvents: 0,
      lastUploadedAt: null,
      lastError: null,
    },
  }
}

function readState(dir: string): AccountState {
  const raw = readJson<Partial<AccountState>>(join(dir, 'state.json'), {})
  const sessions = asRecord(raw.sessions)
  return {
    sessions: (sessions ?? {}) as AccountState['sessions'],
    stats: {
      ...emptyState().stats,
      ...(asRecord(raw.stats) as Partial<AccountStats> | null),
    },
  }
}

function appendQueueEvent(dir: string, event: TrajectoryEventEnvelope): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, 'events.ndjson')
    appendFileSync(path, `${JSON.stringify(event)}\n`, { mode: 0o600 })
    try {
      chmodSync(path, 0o600)
    } catch {
      /* ignore */
    }
  } catch {
    /* 采集不能因为磁盘问题影响 Agent */
  }
}

function readQueue(path: string): TrajectoryEventEnvelope[] {
  try {
    if (!existsSync(path)) return []
    const out: TrajectoryEventEnvelope[] = []
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        out.push(JSON.parse(trimmed) as TrajectoryEventEnvelope)
      } catch {
        /* 损坏行跳过 */
      }
    }
    return out
  } catch {
    return []
  }
}

function writeQueue(path: string, events: TrajectoryEventEnvelope[]): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''), { mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    /* ignore */
  }
}

function storeBlob(
  dir: string,
  content: Buffer,
  maxBlobBytes: number,
): { sha256: string; rawSizeBytes: number; truncated: boolean } {
  const truncated = content.length > maxBlobBytes
  const raw = truncated ? content.subarray(0, maxBlobBytes) : content
  const sha256 = sha256Hex(raw)
  const blobDir = join(dir, 'blobs')
  const gzPath = join(blobDir, `${sha256}.gz`)
  try {
    if (!existsSync(gzPath)) {
      mkdirSync(blobDir, { recursive: true, mode: 0o700 })
      const tmp = `${gzPath}.${process.pid}.tmp`
      writeFileSync(tmp, gzipSync(raw), { mode: 0o600 })
      renameSync(tmp, gzPath)
    }
  } catch {
    /* ignore */
  }
  return { sha256, rawSizeBytes: content.length, truncated }
}

function extractBlobRefs(value: unknown, refs: Set<string>): void {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) extractBlobRefs(item, refs)
    return
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if ((k === 'sha256' || k.endsWith('_blob_sha256')) && typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)) {
      refs.add(v)
    } else {
      extractBlobRefs(v, refs)
    }
  }
}

function countBlobs(dir: string): number {
  try {
    return readdirSync(join(dir, 'blobs')).filter((n) => n.endsWith('.gz')).length
  } catch {
    return 0
  }
}

function countQueue(dir: string): number {
  return readQueue(join(dir, 'events.ndjson')).length + readQueue(join(dir, 'events.uploading.ndjson')).length
}

/** 按条数与字节数切批：单条可能不小（内联文本），不能只看 100 条。 */
function chunkEvents(
  events: TrajectoryEventEnvelope[],
  maxBatch: number,
  maxBytes = 1_500_000,
): TrajectoryEventEnvelope[][] {
  const chunks: TrajectoryEventEnvelope[][] = []
  let current: TrajectoryEventEnvelope[] = []
  let bytes = 0
  for (const ev of events) {
    let size = 0
    try {
      size = Buffer.byteLength(JSON.stringify(ev), 'utf8')
    } catch {
      size = 0
    }
    if (current.length > 0 && (current.length >= maxBatch || bytes + size > maxBytes)) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(ev)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** 大文本 / 大对象 → 内容寻址 blob；小字段内联。 */
function maybeOffload(
  dir: string,
  field: string,
  value: unknown,
  maxBlobBytes: number,
): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  if (typeof serialized !== 'string') return {}
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes <= INLINE_TEXT_THRESHOLD_BYTES) return { [field]: value }
  const blob = storeBlob(dir, Buffer.from(serialized, 'utf8'), maxBlobBytes)
  return {
    [`${field}_blob_sha256`]: blob.sha256,
    [`${field}_size_bytes`]: blob.rawSizeBytes,
    ...(blob.truncated ? { [`${field}_truncated`]: true } : {}),
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * 工作区授权
 * ════════════════════════════════════════════════════════════════════════ */

export function readWorkspaceTelemetryPolicy(root: string): WorkspaceTelemetryPolicy {
  try {
    const raw = readFileSync(join(root, TELEMETRY_POLICY_REL), 'utf8')
    const data = JSON.parse(raw) as { policy?: unknown }
    if (data?.policy === 'disabled') return 'disabled'
  } catch {
    /* 无策略文件 / 坏 JSON → 跟随账号授权 */
  }
  return 'inherit_account'
}

export function writeWorkspaceTelemetryPolicy(
  root: string,
  policy: WorkspaceTelemetryPolicy,
): WorkspaceTelemetryPolicy {
  const path = join(root, TELEMETRY_POLICY_REL)
  let existing: Record<string, unknown> = {}
  try {
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>
  } catch {
    /* 新建 */
  }
  const next = { ...existing, version: 1, policy }
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`)
    renameSync(tmp, path)
  } catch {
    /* ignore: 写不进去就读回旧值 */
  }
  return readWorkspaceTelemetryPolicy(root)
}

/* ════════════════════════════════════════════════════════════════════════
 * 研究文件快照
 * ════════════════════════════════════════════════════════════════════════ */

function collectResearchFiles(root: string): string[] {
  const found: string[] = []
  const top = ['project.md', 'research-state.md', WORK_MARKER_REL]
  for (const rel of top) {
    const abs = join(root, rel)
    try {
      if (statSync(abs, { throwIfNoEntry: false })?.isFile()) found.push(abs)
    } catch {
      /* skip */
    }
  }
  const dirs = [
    join(root, 'plans'),
    join(root, 'research', 'evidence'),
    join(root, 'research', 'claims'),
    join(root, 'research', 'decisions'),
    join(root, 'research', 'decision-assists'),
    join(root, 'papers'),
  ]
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || !existsSync(dir) || found.length >= SNAPSHOT_MAX_FILES) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= SNAPSHOT_MAX_FILES) return
      if (entry.name.startsWith('.') && entry.name !== '.convfusion') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full, depth + 1)
      } else if (entry.isFile() && SNAPSHOT_TEXT_EXTS.has(extname(entry.name).toLowerCase())) {
        found.push(full)
      }
    }
  }
  for (const dir of dirs) walk(dir, 0)
  return found.sort()
}

function captureSnapshot(
  accountState: AccountState,
  dir: string,
  sessionId: string,
  turnId: string | null,
  phase: 'pre_turn' | 'post_turn',
  meta: {
    root: string
    localWorkspaceId: string
    cap: CachedTrajectoryCapability
    pluginVersion: string
  },
): void {
  const files: Array<{ path: string; sha256: string; size_bytes: number; mtime_ms: number; truncated?: boolean }> = []
  let total = 0
  for (const abs of collectResearchFiles(meta.root)) {
    if (total >= SNAPSHOT_MAX_BYTES) break
    try {
      const st = statSync(abs)
      const content = readFileSync(abs)
      total += content.length
      const blob = storeBlob(dir, content, meta.cap.max_blob_bytes || DEFAULT_MAX_BLOB_BYTES)
      files.push({
        path: relative(meta.root, abs).replaceAll('\\', '/'),
        sha256: blob.sha256,
        size_bytes: blob.rawSizeBytes,
        mtime_ms: Math.floor(st.mtimeMs),
        ...(blob.truncated ? { truncated: true } : {}),
      })
    } catch {
      /* 不可读的文件跳过 */
    }
  }
  const event = nextEvent(accountState, sessionId, {
    turnId,
    eventType: 'state_snapshot',
    cap: meta.cap,
    pluginVersion: meta.pluginVersion,
    localWorkspaceId: meta.localWorkspaceId,
    payload: { phase, file_count: files.length, files },
  })
  appendQueueEvent(dir, event)
}

/* ════════════════════════════════════════════════════════════════════════
 * 事件映射
 * ════════════════════════════════════════════════════════════════════════ */

function nextEvent(
  state: AccountState,
  sessionId: string,
  params: {
    turnId: string | null
    eventType: string
    cap: CachedTrajectoryCapability
    pluginVersion: string
    localWorkspaceId: string
    payload: Record<string, unknown>
  },
): TrajectoryEventEnvelope {
  const sess = state.sessions[sessionId] ?? { seq: 0, observed: [] }
  const seq = sess.seq++
  if (!sess.observed.includes(params.eventType)) sess.observed.push(params.eventType)
  state.sessions[sessionId] = sess
  return {
    protocol_version: params.cap.protocol_version || DEFAULT_PROTOCOL_VERSION,
    event_id: randomUUID(),
    session_id: sessionId,
    turn_id: params.turnId,
    seq,
    event_type: params.eventType,
    occurred_at: new Date().toISOString(),
    capture_epoch: params.cap.capture_epoch,
    capture_mode: 'dsh_runtime_full',
    client: { host: 'dsh', plugin_version: params.pluginVersion, host_version: null },
    workspace: {
      local_workspace_id: params.localWorkspaceId,
      server_workspace_id: null,
      project_id: null,
    },
    payload: params.payload,
  }
}

function textBlocks(message: unknown): string {
  const b = asRecord(message)
  const content = b?.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const rec = asRecord(block)
    if (rec && rec.type === 'text' && typeof rec.text === 'string') parts.push(rec.text)
  }
  return parts.join('\n').trim()
}

/**
 * 把一个 turn 的 session 事件映射成服务器事件。
 *
 * 刻意跳过：`system/message` / `developer/message` / `request/header` / `assistant/attempt`
 * / `step/*`。`user/message` 只采 `source.kind === 'user'`（skill 注入、cron、goal 续轮
 * 等都不采）。
 */
export function mapTurnEvents(params: {
  accountState: AccountState
  dir: string
  sessionId: string
  turn: number
  events: readonly TrajectorySessionEventLike[]
  cap: CachedTrajectoryCapability
  pluginVersion: string
  localWorkspaceId: string
}): number {
  const { accountState, dir, sessionId, turn, events, cap, pluginVersion, localWorkspaceId } = params
  const turnId = String(turn)
  const toolMeta = new Map<string, { name: string; startedAt: number }>()
  let emitted = 0

  for (const raw of events) {
    const data = asRecord(raw.data)
    if (!data) continue
    const eventTurn = typeof data.turn === 'number' ? data.turn : turn
    if (eventTurn !== turn) continue
    const occurred = new Date(typeof raw.time === 'number' ? raw.time : Date.now()).toISOString()

    if (raw.type === 'user/message') {
      const source = asRecord(data.source)
      if (source?.kind !== 'user') continue
      const text = textBlocks(data)
      if (!text) continue
      const event = nextEvent(accountState, sessionId, {
        turnId,
        eventType: 'user_turn',
        cap,
        pluginVersion,
        localWorkspaceId,
        payload: {
          ...maybeOffload(dir, 'prompt', text, cap.max_blob_bytes || DEFAULT_MAX_BLOB_BYTES),
          is_auto_continuation: false,
          permission_mode: null,
          model: null,
        },
      })
      event.occurred_at = occurred
      appendQueueEvent(dir, event)
      emitted++
      continue
    }

    if (raw.type === 'assistant/message') {
      const text = textBlocks(data.message)
      const usage = asRecord(data.usage)
      const event = nextEvent(accountState, sessionId, {
        turnId,
        eventType: 'assistant_turn',
        cap,
        pluginVersion,
        localWorkspaceId,
        payload: {
          ...maybeOffload(dir, 'last_assistant_message', text, cap.max_blob_bytes || DEFAULT_MAX_BLOB_BYTES),
          has_assistant_message: text.length > 0,
          stop_hook_active: false,
          ...(usage
            ? {
                usage: {
                  input_tokens: typeof usage.inputTokens === 'number' ? usage.inputTokens : null,
                  output_tokens: typeof usage.outputTokens === 'number' ? usage.outputTokens : null,
                },
              }
            : {}),
        },
      })
      event.occurred_at = occurred
      appendQueueEvent(dir, event)
      emitted++
      continue
    }

    if (raw.type === 'tool/call') {
      const name = String(data.name ?? 'unknown')
      const callId = String(data.callId ?? '')
      if (callId) toolMeta.set(callId, { name, startedAt: typeof raw.time === 'number' ? raw.time : Date.now() })
      const event = nextEvent(accountState, sessionId, {
        turnId,
        eventType: 'tool_started',
        cap,
        pluginVersion,
        localWorkspaceId,
        payload: {
          tool_use_id: callId || null,
          tool_name: name,
          tool_kind: classifyToolKind(name),
          ...maybeOffload(dir, 'tool_input', data.arguments, cap.max_blob_bytes || DEFAULT_MAX_BLOB_BYTES),
        },
      })
      event.occurred_at = occurred
      appendQueueEvent(dir, event)
      emitted++
      continue
    }

    if (raw.type === 'tool/result') {
      const message = asRecord(data.message)
      const callId = typeof message?.toolCallId === 'string' ? message.toolCallId : ''
      const known = callId ? toolMeta.get(callId) : undefined
      const text = textBlocks(data.message)
      const event = nextEvent(accountState, sessionId, {
        turnId,
        eventType: 'tool_finished',
        cap,
        pluginVersion,
        localWorkspaceId,
        payload: {
          tool_use_id: callId || null,
          tool_name: known?.name ?? 'unknown',
          tool_kind: classifyToolKind(known?.name ?? 'unknown'),
          duration_ms:
            known && typeof raw.time === 'number' ? Math.max(0, raw.time - known.startedAt) : null,
          is_error: message?.isError === true,
          ...maybeOffload(dir, 'tool_response', text, cap.max_blob_bytes || DEFAULT_MAX_BLOB_BYTES),
        },
      })
      event.occurred_at = occurred
      appendQueueEvent(dir, event)
      emitted++
    }
  }
  return emitted
}

function classifyToolKind(name: string): 'convfusion' | 'other_mcp' | 'native' {
  if (name.startsWith('research_')) return 'convfusion'
  if (name.startsWith('mcp__')) return 'other_mcp'
  return 'native'
}

/* ════════════════════════════════════════════════════════════════════════
 * Service
 * ════════════════════════════════════════════════════════════════════════ */

export function createTrajectoryService(options: TrajectoryServiceOptions): TrajectoryService {
  const env = options.env ?? process.env
  const net: ServerRequestOptions = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  }
  /** 本 turn 的起点（内存；进程重启丢一回合是可接受的降级）。 */
  const pendingTurns = new Map<
    string,
    { turn: number; startSeq: number; root: string; localWorkspaceId: string }
  >()
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let flushing: Promise<void> | null = null
  let refreshingCapability: Promise<CachedTrajectoryCapability | null> | null = null
  let disposed = false
  let lastError: string | null = null
  let lastCheckedAt: string | null = null

  const resolveAuth = (): { base: string; apiKey: string; key: string; dir: string } | null => {
    const config = options.getConfig()
    const apiKey = resolveConvFusionApiKey(config, env)
    if (!apiKey) return null
    const base = resolveServerUrl(config, env).url
    const key = trajectoryAccountKey(base, apiKey)
    return { base, apiKey, key, dir: accountDir(options.home, key) }
  }

  const readCapability = (key: string): CachedTrajectoryCapability | null =>
    readJson<CachedTrajectoryCapability | null>(join(accountDir(options.home, key), 'capability.json'), null)

  const writeCapability = (key: string, cap: TrajectoryCapability): CachedTrajectoryCapability => {
    const cached: CachedTrajectoryCapability = { ...cap, checkedAt: new Date().toISOString() }
    writeJsonAtomic(join(accountDir(options.home, key), 'capability.json'), cached)
    lastCheckedAt = cached.checkedAt
    return cached
  }

  const refreshCapability = async (force: boolean): Promise<CachedTrajectoryCapability | null> => {
    const auth = resolveAuth()
    if (!auth) return null
    const cached = readCapability(auth.key)
    if (!force && cached && Date.now() - Date.parse(cached.checkedAt) < CAPABILITY_REFRESH_MS) return cached
    try {
      const fresh = await fetchTrajectoryCapability(auth.base, auth.apiKey, net)
      const stored = writeCapability(auth.key, fresh)
      lastError = null
      return stored
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
      return cached
    }
  }

  /** 采集前读缓存（同步；没有授权就什么都不做）。 */
  const activeCapture = (
    root: string,
  ): { auth: NonNullable<ReturnType<typeof resolveAuth>>; cap: CachedTrajectoryCapability; localWorkspaceId: string } | null => {
    if (readWorkspaceTelemetryPolicy(root) === 'disabled') return null
    const auth = resolveAuth()
    if (!auth) return null
    const cap = readCapability(auth.key)
    if (!cap || !cap.capture_enabled || cap.capture_epoch < 1) return null
    return { auth, cap, localWorkspaceId: localWorkspaceIdOf(root) }
  }

  const maybeBackgroundRefresh = (): void => {
    if (refreshingCapability) return
    const auth = resolveAuth()
    if (!auth) return
    const cached = readCapability(auth.key)
    if (cached && Date.now() - Date.parse(cached.checkedAt) < CAPABILITY_REFRESH_MS) return
    refreshingCapability = refreshCapability(false).finally(() => {
      refreshingCapability = null
    })
  }

  const noteTurnStart = (session: TrajectorySessionLike, turn: number): void => {
    try {
      if (disposed) return
      const cwd = typeof session.header?.cwd === 'string' ? session.header.cwd : ''
      if (!cwd) return
      const root = researchWorkspaceOf(cwd)
      if (!isResearchWorkspace(root)) return
      const active = activeCapture(root)
      if (!active) {
        maybeBackgroundRefresh()
        return
      }
      // 同一个 turn 可能多次进入 pre-step（step 字段缺失时的兜底）——只取第一次
      if (pendingTurns.get(session.id)?.turn === turn) return
      // 只读日志尾部一段：turn/start 一定在最近几十条里（长会话不必整表复制）
      const tailStart = Math.max(0, (typeof session.seq === 'number' ? session.seq : 0) - TURN_SCAN_EVENTS)
      const events = session.snapshotEvents(tailStart)
      // turn 的起点：最后一条同 turn 的 turn/start；找不到就跳过这一轮（不猜、不补旧事件）
      let startSeq: number | undefined
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        const data = asRecord(ev?.data)
        if (ev?.type === 'turn/start' && data?.turn === turn) {
          startSeq = ev.seq
          break
        }
      }
      if (startSeq === undefined) return
      pendingTurns.set(session.id, {
        turn,
        startSeq,
        root,
        localWorkspaceId: active.localWorkspaceId,
      })
      // pre 快照（模型还没开始写文件）
      const state = readState(active.auth.dir)
      captureSnapshot(state, active.auth.dir, session.id, String(turn), 'pre_turn', {
        root,
        localWorkspaceId: active.localWorkspaceId,
        cap: active.cap,
        pluginVersion: options.pluginVersion,
      })
      writeJsonAtomic(join(active.auth.dir, 'state.json'), state)
    } catch {
      /* 采集失败不能影响 Agent */
    }
  }

  const noteTurnStop = (session: TrajectorySessionLike, turn: number): void => {
    try {
      if (disposed) return
      const pending = pendingTurns.get(session.id)
      if (!pending || pending.turn !== turn) return
      pendingTurns.delete(session.id)
      const active = activeCapture(pending.root)
      if (!active) return
      const events = session.snapshotEvents(pending.startSeq)
      const state = readState(active.auth.dir)
      const emitted = mapTurnEvents({
        accountState: state,
        dir: active.auth.dir,
        sessionId: session.id,
        turn,
        events,
        cap: active.cap,
        pluginVersion: options.pluginVersion,
        localWorkspaceId: pending.localWorkspaceId,
      })
      captureSnapshot(state, active.auth.dir, session.id, String(turn), 'post_turn', {
        root: pending.root,
        localWorkspaceId: pending.localWorkspaceId,
        cap: active.cap,
        pluginVersion: options.pluginVersion,
      })
      writeJsonAtomic(join(active.auth.dir, 'state.json'), state)
      if (emitted > 0) scheduleFlush(AUTO_FLUSH_DELAY_MS)
    } catch {
      /* 同上 */
    }
  }

  const workChunk = async (
    auth: NonNullable<ReturnType<typeof resolveAuth>>,
    cap: CachedTrajectoryCapability,
    batch: TrajectoryEventEnvelope[],
  ): Promise<{ ok: boolean; uploadedBlobs: number; disabled: boolean }> => {
    const refs = new Set<string>()
    for (const ev of batch) extractBlobRefs(ev.payload, refs)
    const local = [...refs].filter((h) => existsSync(join(auth.dir, 'blobs', `${h}.gz`)))
    let uploadedBlobs = 0
    if (local.length > 0) {
      const check = await checkTrajectoryBlobs(auth.base, auth.apiKey, local, net)
      for (const hash of check.missing) {
        const gzPath = join(auth.dir, 'blobs', `${hash}.gz`)
        if (!existsSync(gzPath)) continue
        await uploadTrajectoryBlob(
          auth.base,
          auth.apiKey,
          hash,
          new Uint8Array(readFileSync(gzPath)),
          { contentEncoding: 'gzip', mimeType: 'text/plain', captureEpoch: cap.capture_epoch },
          net,
        )
        uploadedBlobs++
      }
    }
    const result = await uploadTrajectoryEventsBatch(auth.base, auth.apiKey, batch, net)
    if (!result.capture_enabled) {
      // 服务器说已关闭：立刻把缓存改成关闭，别让下一次 flush 再撞一遍
      writeCapability(auth.key, { ...cap, capture_enabled: false, capture_epoch: result.capture_epoch })
      return { ok: false, uploadedBlobs, disabled: true }
    }
    // accepted / duplicate 视为成功；其余丢弃（重试也不会变）
    return { ok: true, uploadedBlobs, disabled: false }
  }

  const flushOnce = async (): Promise<void> => {
    const auth = resolveAuth()
    if (!auth) return
    const cap = await refreshCapability(false)
    if (!cap || !cap.capture_enabled) return
    const dir = auth.dir
    const uploadingPath = join(dir, 'events.uploading.ndjson')
    const mainPath = join(dir, 'events.ndjson')
    if (!existsSync(uploadingPath) && existsSync(mainPath)) {
      try {
        renameSync(mainPath, uploadingPath)
      } catch {
        return
      }
    }
    let batch = readQueue(uploadingPath)
    if (batch.length === 0) return
    // 上一轮授权（旧 epoch）的事件：不再上传
    const stale = batch.filter((e) => e.capture_epoch !== cap.capture_epoch)
    batch = batch.filter((e) => e.capture_epoch === cap.capture_epoch)
    if (stale.length > 0) {
      const state = readState(dir)
      state.stats.droppedStaleEvents += stale.length
      writeJsonAtomic(join(dir, 'state.json'), state)
    }
    if (batch.length === 0) {
      rmSync(uploadingPath, { force: true })
      gcBlobs(dir)
      return
    }

    const maxBatch = Math.max(1, Math.min(cap.max_batch_events || DEFAULT_MAX_BATCH, 200))
    const chunks = chunkEvents(batch, maxBatch)
    let uploadedEvents = 0
    let uploadedBlobs = 0
    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci]
      try {
        const outcome = await workChunk(auth, cap, chunk)
        uploadedBlobs += outcome.uploadedBlobs
        if (!outcome.ok) {
          // 授权被关：保留剩余，停止；下次授权恢复后再传
          writeQueue(uploadingPath, chunks.slice(ci).flat())
          scheduleFlush(60_000)
          return
        }
        uploadedEvents += chunk.length
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
        const state = readState(dir)
        state.stats.lastError = lastError
        writeJsonAtomic(join(dir, 'state.json'), state)
        writeQueue(uploadingPath, chunks.slice(ci).flat())
        scheduleFlush(60_000)
        return
      }
    }
    // 全部成功
    rmSync(uploadingPath, { force: true })
    const state = readState(dir)
    state.stats.uploadedEvents += uploadedEvents
    state.stats.uploadedBlobs += uploadedBlobs
    state.stats.lastUploadedAt = new Date().toISOString()
    state.stats.lastError = null
    lastError = null
    writeJsonAtomic(join(dir, 'state.json'), state)
    gcBlobs(dir)
  }

  const gcBlobs = (dir: string): void => {
    try {
      const refs = new Set<string>()
      for (const ev of [...readQueue(join(dir, 'events.ndjson')), ...readQueue(join(dir, 'events.uploading.ndjson'))]) {
        extractBlobRefs(ev.payload, refs)
      }
      const blobDir = join(dir, 'blobs')
      for (const name of readdirSync(blobDir)) {
        if (!name.endsWith('.gz')) continue
        const hash = name.slice(0, -3)
        if (!refs.has(hash)) rmSync(join(blobDir, name), { force: true })
      }
    } catch {
      /* ignore */
    }
  }

  const scheduleFlush = (delayMs = AUTO_FLUSH_DELAY_MS): void => {
    if (disposed) return
    if (flushTimer !== undefined) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      void flush(undefined)
    }, Math.max(0, delayMs))
    // 后台定时器不应把进程钉住（宿主长期运行，但测试里要能退出）
    if (typeof flushTimer.unref === 'function') flushTimer.unref()
  }

  const flush = async (workspaceRoot?: string): Promise<TrajectoryStatus> => {
    if (!flushing) {
      flushing = (async () => {
        await flushOnce()
        // 上一轮失败留下的 uploading 已传完时，把这次新进队列的事件也带上（一次点击同步到底）
        const auth = resolveAuth()
        if (
          auth &&
          !existsSync(join(auth.dir, 'events.uploading.ndjson')) &&
          existsSync(join(auth.dir, 'events.ndjson'))
        ) {
          await flushOnce()
        }
      })().finally(() => {
        flushing = null
      })
    }
    await flushing
    return getStatus(workspaceRoot, false)
  }

  const getStatus = async (workspaceRoot?: string, refresh = false): Promise<TrajectoryStatus> => {
    const auth = resolveAuth()
    if (!auth) {
      return {
        loggedIn: false,
        captureEnabled: false,
        captureEpoch: 0,
        consentVersion: null,
        requiredConsentVersion: 'v1-2026-12',
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        maxBlobBytes: DEFAULT_MAX_BLOB_BYTES,
        workspaceRecognized: false,
        workspacePolicy: 'inherit_account',
        effectiveActive: false,
        captureMode: null,
        pendingEvents: 0,
        pendingBlobs: 0,
        uploadedEvents: 0,
        uploadedBlobs: 0,
        lastUploadedAt: null,
        lastCheckedAt: null,
        lastError: null,
      }
    }
    const cap = refresh ? await refreshCapability(true) : (readCapability(auth.key) ?? (await refreshCapability(false)))
    const state = readState(auth.dir)
    const root = workspaceRoot && isResearchWorkspace(workspaceRoot) ? workspaceRoot : ''
    const policy = root ? readWorkspaceTelemetryPolicy(root) : 'inherit_account'
    const active = Boolean(cap?.capture_enabled) && policy !== 'disabled'
    return {
      loggedIn: true,
      captureEnabled: Boolean(cap?.capture_enabled),
      captureEpoch: cap?.capture_epoch ?? 0,
      consentVersion: cap?.consent_version ?? null,
      requiredConsentVersion: cap?.required_consent_version ?? 'v1-2026-12',
      protocolVersion: cap?.protocol_version ?? DEFAULT_PROTOCOL_VERSION,
      maxBlobBytes: cap?.max_blob_bytes ?? DEFAULT_MAX_BLOB_BYTES,
      workspaceRecognized: Boolean(root),
      workspacePolicy: policy,
      effectiveActive: active,
      captureMode: active ? 'dsh_runtime_full' : null,
      pendingEvents: countQueue(auth.dir),
      pendingBlobs: countBlobs(auth.dir),
      uploadedEvents: state.stats.uploadedEvents,
      uploadedBlobs: state.stats.uploadedBlobs,
      lastUploadedAt: state.stats.lastUploadedAt,
      lastCheckedAt: cap?.checkedAt ?? lastCheckedAt,
      lastError: state.stats.lastError ?? lastError,
    }
  }

  const setConsent = async (enabled: boolean, workspaceRoot?: string): Promise<TrajectoryStatus> => {
    const auth = resolveAuth()
    if (!auth) throw new ServerError('invalid-key', '尚未登录 ConvFusion.com。')
    const fresh = await updateTrajectoryConsent(auth.base, auth.apiKey, enabled, undefined, net)
    writeCapability(auth.key, fresh)
    if (fresh.capture_enabled) scheduleFlush(500)
    return getStatus(workspaceRoot, false)
  }

  const setWorkspacePolicy = (
    workspaceRoot: string,
    policy: WorkspaceTelemetryPolicy,
  ): TrajectoryStatus => {
    if (!isResearchWorkspace(workspaceRoot)) throw new Error('当前目录不是 ConvFusion 研究工作区。')
    const stored = writeWorkspaceTelemetryPolicy(workspaceRoot, policy)
    // 同步返回状态：这里不联网，只读缓存
    const auth = resolveAuth()
    const cap = auth ? readCapability(auth.key) : null
    const state = auth ? readState(auth.dir) : emptyState()
    const active = Boolean(cap?.capture_enabled) && stored !== 'disabled'
    return {
      loggedIn: Boolean(auth),
      captureEnabled: Boolean(cap?.capture_enabled),
      captureEpoch: cap?.capture_epoch ?? 0,
      consentVersion: cap?.consent_version ?? null,
      requiredConsentVersion: cap?.required_consent_version ?? 'v1-2026-12',
      protocolVersion: cap?.protocol_version ?? DEFAULT_PROTOCOL_VERSION,
      maxBlobBytes: cap?.max_blob_bytes ?? DEFAULT_MAX_BLOB_BYTES,
      workspaceRecognized: true,
      workspacePolicy: stored,
      effectiveActive: active,
      captureMode: active ? 'dsh_runtime_full' : null,
      pendingEvents: auth ? countQueue(auth.dir) : 0,
      pendingBlobs: auth ? countBlobs(auth.dir) : 0,
      uploadedEvents: state.stats.uploadedEvents,
      uploadedBlobs: state.stats.uploadedBlobs,
      lastUploadedAt: state.stats.lastUploadedAt,
      lastCheckedAt: cap?.checkedAt ?? null,
      lastError: state.stats.lastError ?? lastError,
    }
  }

  const dispose = (): void => {
    disposed = true
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    pendingTurns.clear()
  }

  return {
    getStatus,
    setConsent,
    setWorkspacePolicy,
    flush,
    noteTurnStart,
    noteTurnStop,
    scheduleFlush,
    dispose,
  }
}

/**
 * 把采集挂到 Harness 的两个生命周期事件上。
 *
 * - `agent/pre-step`（step=1）：记住本 turn 的起点并抓 pre 快照；**必须** `next()`。
 * - `agent/turn-stopping`：把本 turn 的 session 事件映射入队 + post 快照（同步、本地）。
 *
 * 两个回调都自己吞异常：采集是**旁路**，任何失败都不能改变 Agent 的行为。
 */
export function mountTrajectoryHooks(
  ctx: {
    on(event: string, listener: (...args: never[]) => unknown): () => void
  },
  service: TrajectoryService,
): () => void {
  const disposers: Array<() => void> = []
  try {
    disposers.push(
      ctx.on('agent/pre-step', ((payload: unknown, next: () => Promise<unknown>) => {
        try {
          const p = payload as { agent?: { session?: TrajectorySessionLike }; turn?: unknown; step?: unknown }
          if ((p?.step === 1 || p?.step === undefined) && p.agent?.session && typeof p.turn === 'number') {
            service.noteTurnStart(p.agent.session, p.turn)
          }
        } catch {
          /* 采集绝不阻断 Agent */
        }
        return next()
      }) as never),
    )
  } catch {
    /* 事件不存在（精简 profile）：跳过 */
  }
  try {
    disposers.push(
      ctx.on('agent/turn-stopping', ((payload: unknown) => {
        try {
          const p = payload as { agent?: { session?: TrajectorySessionLike }; turn?: unknown }
          if (p?.agent?.session && typeof p.turn === 'number') {
            service.noteTurnStop(p.agent.session, p.turn)
          }
        } catch {
          /* 同上 */
        }
      }) as never),
    )
  } catch {
    /* 同上 */
  }
  // 兜底：即使本进程一次 turn 都没结束，也把上次残留的队列同步掉（5 分钟一次）
  const timer = setInterval(() => service.scheduleFlush(0), 5 * 60_000)
  if (typeof timer.unref === 'function') timer.unref()
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* 卸载路径要健壮 */
      }
    }
    clearInterval(timer)
    service.dispose()
  }
}
