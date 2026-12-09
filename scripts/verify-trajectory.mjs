#!/usr/bin/env node
/**
 * ConvFusion — 科研轨迹采集的离线验证（无 DSH、无真实网络）。
 *
 * 覆盖：账号隔离队列、逐工作区退出、turn 事件映射（只采真人 / 工具 / 助手）、
 * 授权开关、blob 去重上传、flush 后队列清空。
 *
 * 用法：node scripts/verify-trajectory.mjs .
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import process from 'node:process'

const PKG = resolve(process.argv[2] || '.')
const lib = (f) => pathToFileURL(join(PKG, 'lib', f)).href

const TRAJ = await import(lib('research/trajectory.js'))
const CFG = await import(lib('config.js'))
const LAYOUT = await import(lib('research/workspace-layout.js'))
const PROJECT = await import(lib('research/project.js'))
const STATE = await import(lib('research/research-state.js'))

let passed = 0
let failed = 0
const failures = []
function assert(cond, label) {
  if (cond) {
    passed++
    console.log(`  ✓ ${label}`)
  } else {
    failed++
    failures.push(label)
    console.log(`  ✗ FAIL ${label}`)
  }
}
function assertEq(a, b, label) {
  const ok = JSON.stringify(a) === JSON.stringify(b)
  if (!ok) console.log(`    actual: ${JSON.stringify(a)}\n    expect: ${JSON.stringify(b)}`)
  assert(ok, label)
}
function section(title) {
  console.log(`\n${title}`)
}

const KEY = 'cf_live_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'cf-dsh-trajectory-')))
const home = join(temp, 'home')
const sessionWs = join(temp, 'task')
const root = join(sessionWs, 'workspace')
const ws = join(temp, 'ws')
mkdirSync(sessionWs, { recursive: true })
mkdirSync(home, { recursive: true })
LAYOUT.ensureWorkspaceLayout(root)
PROJECT.saveProjectFile(root, { topic: 'Trajectory Verification' })
STATE.ensureResearchState(root)
mkdirSync(ws, { recursive: true })
writeFileSync(join(ws, 'AGENTS.md'), 'x')

/* ════════════════════════════════════════════════════════════════════════
 * [1] 账号隔离开关 + 工作区策略
 * ════════════════════════════════════════════════════════════════════════ */
section('[1] 账号隔离 key 与工作区退出')
{
  const a = TRAJ.trajectoryAccountKey('https://a', 'key-a')
  const b = TRAJ.trajectoryAccountKey('https://a', 'key-b')
  const c = TRAJ.trajectoryAccountKey('https://b', 'key-a')
  assert(a.length === 32 && /^[0-9a-f]+$/.test(a), '账号 key 是定长哈希（不像明文 Key）')
  assert(a !== b && a !== c, '不同 Key / 不同服务器 → 不同队列（互不串数据）')

  assertEq(TRAJ.readWorkspaceTelemetryPolicy(root), 'inherit_account', '默认跟随账号授权')
  TRAJ.writeWorkspaceTelemetryPolicy(root, 'disabled')
  assertEq(TRAJ.readWorkspaceTelemetryPolicy(root), 'disabled', '本工作区可退出')
  const policyFile = JSON.parse(readFileSync(join(root, '.convfusion', 'telemetry.json'), 'utf8'))
  assertEq(policyFile.policy, 'disabled', '写进 .convfusion/telemetry.json（不会被身份 marker 重写）')
  TRAJ.writeWorkspaceTelemetryPolicy(root, 'inherit_account')
  assertEq(TRAJ.readWorkspaceTelemetryPolicy(root), 'inherit_account', '可恢复')
}

/* ════════════════════════════════════════════════════════════════════════
 * [2] 假服务器 + 真 service
 * ════════════════════════════════════════════════════════════════════════ */
section('[2] 采集 → 队列 → 去重上传')
let captureEnabled = false
let epoch = 0
const storedBlobs = new Set()
const storedEvents = new Map()
const jsonResp = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() {
    return body
  },
  async arrayBuffer() {
    return Buffer.from(JSON.stringify(body))
  },
})
const fetchImpl = async (url, init = {}) => {
  const method = (init.method ?? 'GET').toUpperCase()
  const headers = init.headers ?? {}
  const path = new URL(url).pathname
  if (headers.authorization !== `Bearer ${KEY}`) return jsonResp(401, { error: { code: 'UNAUTHORIZED' } })
  if (method === 'GET' && path === '/api/v1/trajectory/capability') {
    return jsonResp(200, {
      capture_enabled: captureEnabled,
      capture_epoch: epoch,
      consent_version: captureEnabled ? 'v1-2026-12' : null,
      required_consent_version: 'v1-2026-12',
      protocol_version: '4.0',
      max_batch_events: 100,
      max_blob_bytes: 1024 * 1024,
      max_event_payload_bytes: 2 * 1024 * 1024,
      consented_at: null,
      revoked_at: null,
    })
  }
  if (method === 'PUT' && path === '/api/v1/trajectory/consent') {
    const body = JSON.parse(String(init.body ?? '{}'))
    if (body.enabled && !captureEnabled) epoch += 1
    captureEnabled = Boolean(body.enabled)
    return jsonResp(200, {
      capture_enabled: captureEnabled,
      capture_epoch: epoch,
      consent_version: captureEnabled ? 'v1-2026-12' : null,
      required_consent_version: 'v1-2026-12',
      protocol_version: '4.0',
      max_batch_events: 100,
      max_blob_bytes: 1024 * 1024,
      max_event_payload_bytes: 2 * 1024 * 1024,
      consented_at: null,
      revoked_at: null,
    })
  }
  if (method === 'POST' && path === '/api/v1/trajectory/blobs/check') {
    const body = JSON.parse(String(init.body ?? '{}'))
    return jsonResp(200, {
      existing: (body.hashes ?? []).filter((h) => storedBlobs.has(h)),
      missing: (body.hashes ?? []).filter((h) => !storedBlobs.has(h)),
    })
  }
  if (method === 'POST' && path === '/api/v1/trajectory/blobs') {
    const sha = String(headers['x-blob-sha256'] ?? '')
    const dup = storedBlobs.has(sha)
    storedBlobs.add(sha)
    return jsonResp(200, {
      sha256: sha,
      status: dup ? 'duplicate' : 'stored',
      raw_size_bytes: String(init.body ?? '').length,
      stored_size_bytes: String(init.body ?? '').length,
      content_encoding: 'gzip',
    })
  }
  if (method === 'POST' && path === '/api/v1/trajectory/events/batch') {
    const body = JSON.parse(String(init.body ?? '{}'))
    const results = []
    let accepted = 0
    let duplicate = 0
    for (const ev of body.events ?? []) {
      if (ev.capture_epoch !== epoch) {
        results.push({ event_id: ev.event_id, status: 'rejected_epoch' })
        continue
      }
      if (storedEvents.has(ev.event_id)) {
        duplicate++
        results.push({ event_id: ev.event_id, status: 'duplicate' })
      } else {
        storedEvents.set(ev.event_id, ev)
        accepted++
        results.push({ event_id: ev.event_id, status: 'accepted' })
      }
    }
    return jsonResp(200, {
      capture_enabled: captureEnabled,
      capture_epoch: epoch,
      accepted,
      duplicate,
      conflict: 0,
      rejected: (body.events ?? []).length - accepted - duplicate,
      results,
    })
  }
  return jsonResp(404, { error: { code: 'NOT_FOUND' } })
}

const config = CFG.resolveConfig({
  customizationFile: 'x.json',
  customizationDir: home,
  serverUrl: 'https://convfusion.invalid',
  convfusionProdApiKey: KEY,
})
const service = TRAJ.createTrajectoryService({
  home,
  getConfig: () => config,
  env: {},
  pluginVersion: 'test',
  fetchImpl,
})

/** 一个最小 session 桩：日志顺序与 Harness 一致。 */
const makeSession = (events) => ({
  id: 'sess-1',
  header: { cwd: sessionWs },
  snapshotEvents: (fromSeq) => (typeof fromSeq === 'number' ? events.filter((e) => e.seq >= fromSeq) : events),
})
const events = [
  { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
  { type: 'user/message', seq: 1, time: 1010, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我设计实验' }] } },
  {
    type: 'user/message',
    seq: 2,
    time: 1020,
    data: { role: 'user', source: { kind: 'skill', id: 'x' }, content: [{ type: 'text', text: 'SKILL INJECTION' }] },
  },
  {
    type: 'assistant/message',
    seq: 3,
    time: 1030,
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '先做一个对照实验' }] } },
  },
  { type: 'tool/call', seq: 4, time: 1040, data: { turn: 1, step: 1, callId: 'c1', name: 'research_evidence', arguments: '{"claim":"x"}' } },
  {
    type: 'tool/result',
    seq: 5,
    time: 1100,
    data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
  },
  { type: 'turn/end', seq: 6, time: 1110, data: { turn: 1, reason: 'stop' } },
]
const session = makeSession(events)

await service.setConsent(true, root)
assertEq((await service.getStatus(root, false)).captureEnabled, true, '授权后 capability 缓存为已开启')
service.noteTurnStart(session, 1)
service.noteTurnStop(session, 1)
const before = await service.getStatus(root, false)
assert(before.pendingEvents >= 5, `采集到对话 / 工具 / 快照事件（${before.pendingEvents} 条）`)
assert(before.uploadedEvents === 0, '上传前已上传计数是 0')

await service.flush(root)
const after = await service.getStatus(root, false)
assertEq(after.pendingEvents, 0, 'flush 后队列清空')
assert(after.uploadedEvents >= 5, `事件已上传（${after.uploadedEvents} 条）`)
assert(storedBlobs.size >= 1, '快照 blob 已去重上传')

// 只采真人：skill / 系统注入不在上传内容里
const uploaded = [...storedEvents.values()]
assert(!JSON.stringify(uploaded).includes('SKILL INJECTION'), '不采 skill / 系统注入的 user 消息')
assert(JSON.stringify(uploaded).includes('帮我设计实验'), '采真人 prompt')
assert(JSON.stringify(uploaded).includes('先做一个对照实验'), '采 assistant 文本')
assert(
  uploaded.some((e) => e.event_type === 'tool_started') && uploaded.some((e) => e.event_type === 'tool_finished'),
  '采工具 started / finished 配对',
)

/* ════════════════════════════════════════════════════════════════════════
 * [3] 关闭授权 / 逐工作区退出
 * ════════════════════════════════════════════════════════════════════════ */
section('[3] 关闭授权与逐工作区退出')
{
  await service.setConsent(false, root)
  const off = await service.getStatus(root, false)
  assertEq(off.captureEnabled, false, '关闭后 capability=false')
  const beforeCount = storedEvents.size
  service.noteTurnStart(session, 1)
  service.noteTurnStop(session, 1)
  await service.flush(root)
  assertEq(storedEvents.size, beforeCount, '关闭后不再采集 / 上传')

  await service.setConsent(true, root)
  TRAJ.writeWorkspaceTelemetryPolicy(root, 'disabled')
  const marked = await service.getStatus(root, false)
  assertEq(marked.workspacePolicy, 'disabled', '本工作区退出可读回')
  assertEq(marked.effectiveActive, false, '本工作区退出后 effectiveActive=false')
  service.noteTurnStart(session, 1)
  service.noteTurnStop(session, 1)
  const queued = await service.getStatus(root, false)
  assertEq(queued.pendingEvents, 0, '退出工作区不产生新事件')
}

/* ════════════════════════════════════════════════════════════════════════
 * [4] 未登录 / 未识别工作区
 * ════════════════════════════════════════════════════════════════════════ */
section('[4] 未登录与普通目录')
{
  const anon = TRAJ.createTrajectoryService({
    home: join(temp, 'home-anon'),
    getConfig: () => ({ ...config, convfusionProdApiKey: '' }),
    env: {},
    pluginVersion: 'test',
    fetchImpl,
  })
  const status = await anon.getStatus(undefined, false)
  assertEq(status.loggedIn, false, '未登录 → loggedIn=false')
  anon.noteTurnStart({ id: 's', header: { cwd: ws }, snapshotEvents: () => [] }, 1)
  assertEq((await anon.getStatus(undefined, false)).pendingEvents, 0, '普通目录不采集')
  anon.dispose()
}

/* ════════════════════════════════════════════════════════════════════════
 * [5] 宿主 RPC 接线（trajectory/state / workspace-policy）
 * ════════════════════════════════════════════════════════════════════════ */
section('[5] 宿主 RPC 接线')
{
  const RPC = await import(lib('settings-rpc.js'))
  const CUST = await import(lib('research/skill-customization.js'))
  const handler = RPC.createSettingsRpcHandler({
    getConfig: () => config,
    store: CUST.createMemoryCustomizationStore(),
    trajectory: service,
    resolveSessionWorkspace: () => sessionWs,
    currentResearchWorkspace: () => root,
  })
  const state = await handler('trajectory/state', { sessionId: 'sess-1' })
  assert(state.ok && state.value.status.workspaceRecognized, 'RPC 能按 sessionId 解析研究根')
  const disabled = await handler('trajectory/workspace-policy', { sessionId: 'sess-1', policy: 'disabled' })
  assert(disabled.ok && disabled.value.status.workspacePolicy === 'disabled', 'RPC 写工作区退出')
  const restored = await handler('trajectory/workspace-policy', { sessionId: 'sess-1', policy: 'inherit_account' })
  assert(restored.ok && restored.value.status.workspacePolicy === 'inherit_account', 'RPC 恢复')
  const noSession = await handler('trajectory/workspace-policy', { policy: 'disabled' })
  assert(!noSession.ok && noSession.error.code === 'bad-request', '无会话身份 → 拒绝写工作区策略')
}

service.dispose()
rmSync(temp, { recursive: true, force: true })
assert(!existsSync(temp), '临时目录已清理')

console.log(`\n${failed === 0 ? '✅' : '❌'} trajectory: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('\nFailures:')
  for (const f of failures) console.log(`  - ${f}`)
  process.exitCode = 1
}
