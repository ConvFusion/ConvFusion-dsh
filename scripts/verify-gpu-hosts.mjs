#!/usr/bin/env node
/**
 * GPU 资源连接的离线验证（零真实网络、零真实 SSH 连接）。
 *
 * ## 为什么需要它
 *
 * 这条链路里**没有任何东西能在界面上点出来看**：密钥生成、ssh-config 的每一行、
 * known_hosts 的 pin、错误码（pending / key-mismatch / unsupported）—— 它们全靠宿主
 * 代码正确，而"看起来对"的 ssh-config 会在真正 ssh 时才失败。所以这里用假服务器 +
 * 临时 `CONVFUSION_GPU_SSH_HOME` 把每一层跑一遍：
 *
 *   1. 服务器响应解析（合法 / 缺字段 / 端口越界 / 未知 network_access）
 *   2. list 的四种状态（unsupported / unrequested / requested / ready）与 localIdentity
 *   3. request 真的生成 ed25519 密钥、只上传公钥、幂等、指纹不匹配时拒绝
 *   4. connection 写出的 ssh-config / known_hosts 内容与权限，返回的命令与远端目录
 *   5. activity 透传与"查不到 = unknown"
 *   6. RPC 端点映射与错误码（含 404 → gpu-hosts-unavailable）
 *   7. 客户端静态边界（tab 注册、无网络/凭据、i18n 齐全、无硬编码中文）
 *
 * 用法：node scripts/verify-gpu-hosts.mjs [包目录]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import process from 'node:process'

const PKG = resolve(process.argv[2] || '.')
const lib = (f) => pathToFileURL(join(PKG, 'lib', f)).href

const GPU = await import(lib('gpu.js'))
const CFG = await import(lib('config.js'))
const RPC = await import(lib('settings-rpc.js'))
const CUST = await import(lib('research/skill-customization.js'))

let passed = 0
let failed = 0
const failures = []
function assert(condition, label) {
  if (condition) {
    passed++
    console.log(`  ✓ ${label}`)
  } else {
    failed++
    failures.push(label)
    console.log(`  ✗ FAIL ${label}`)
  }
}
function assertEq(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) console.log(`    actual: ${JSON.stringify(actual)}\n    expect: ${JSON.stringify(expected)}`)
  assert(ok, label)
}

/* ════════════════════════════════════════════════════════════════════════
 * 夹具：一台假 ConvFusion 服务器 + 临时 SSH 目录
 * ════════════════════════════════════════════════════════════════════════ */

const HOME = mkdtempSync(join(tmpdir(), 'cf-gpu-'))
const GPU_HOME = join(HOME, 'gpu-ssh')
const ENV = { CONVFUSION_GPU_SSH_HOME: GPU_HOME }
const CONFIG = CFG.resolveConfig({
  serverUrl: 'https://gpu-test.example',
  convfusionProdApiKey: 'cf_live_gpu_test',
})
const ACCOUNT_ID = 'acct-gpu-1'
const WORKSPACE_ID = '7b9a8c51-4a1a-4ba1-8422-f8d445e372aa'
const HOST_UUID = '1c6aedc8-307f-5304-a52d-9b868c6c5e3b'

const HOST = {
  id: HOST_UUID,
  name: 'gpu-a',
  tailscale_ip: '100.101.102.103',
  tailscale_dns_name: 'gpu-a.tail1234.ts.net',
  ssh_port: 22,
  ssh_username: 'research',
  gpu_model: 'A100',
  gpu_count: 4,
  network_access: 'accepted',
}

let server = {
  hosts: [
    // 旧服务器：没有 `workspace` 键 → unsupported
    { ...HOST, id: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'gpu-old' },
    // 新服务器、尚未申请
    { ...HOST, workspace: null },
    // 新服务器、已开通（先占位，密钥指纹稍后由夹具填）
    {
      ...HOST,
      id: 'bbbbbbbb-2222-4222-8222-222222222222',
      name: 'gpu-ready',
      tailscale_dns_name: 'gpu-b.tail1234.ts.net',
      workspace: null,
    },
  ],
  hosts404: false,
  activity: 'busy',
  activity500: false,
  pendingPublicKey: null,
}
const calls = []

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const fetchImpl = async (url, init = {}) => {
  const path = new URL(String(url)).pathname
  const method = (init.method || 'GET').toUpperCase()
  calls.push({ method, path, body: init.body })
  if (path.endsWith('/auth/me')) {
    return json({ id: ACCOUNT_ID, email: 'gpu@example.test', display_name: 'GPU User', roles: ['RESEARCHER'], status: 'ACTIVE' })
  }
  if (path.endsWith('/gpu/hosts')) {
    if (server.hosts404) return json({ detail: 'Not Found' }, 404)
    return json(server.hosts)
  }
  if (method === 'PUT' && path.endsWith('/workspace')) {
    const hostId = path.split('/').at(-2)
    const host = server.hosts.find((h) => h.id === hostId)
    if (!host) return json({ detail: 'not found' }, 404)
    const body = JSON.parse(String(init.body ?? '{}'))
    server.pendingPublicKey = body.public_key
    host.workspace = {
      id: WORKSPACE_ID,
      status: 'requested',
      key_fingerprint: fingerprintOf(body.public_key),
    }
    return json(host.workspace)
  }
  if (path.endsWith('/activity')) {
    if (server.activity500) return json({ detail: 'boom' }, 500)
    const hostId = path.split('/').at(-2)
    if (!server.hosts.some((h) => h.id === hostId)) return json({ detail: 'not found' }, 404)
    return json({ status: server.activity })
  }
  return json({ detail: 'unexpected route' }, 404)
}

/** 与 `gpu.ts` 同一条指纹口径（服务器 `services/gpu.py` 也是这一条）。 */
function fingerprintOf(publicKey) {
  const blob = Buffer.from(String(publicKey).trim().split(/\s+/)[1], 'base64')
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
}

const USAGE = {
  cpuPercent: 12.5,
  memory: { usedMiB: 5120, totalMiB: 65536 },
  gpus: [
    { index: 0, utilizationPercent: 55, memory: { usedMiB: 10240, totalMiB: 24576 } },
    { index: 1, utilizationPercent: null, memory: null },
  ],
}
/** 默认注入假探测：activity 会顺带探测资源，绝不能真的去 spawn ssh。 */
const access = (action, hostId, probeUsage = async () => USAGE) =>
  GPU.gpuWorkspaceAccess(CONFIG, ENV, { fetchImpl, probeUsage }, action, hostId)
const BASE = CFG.resolveServerUrl(CONFIG, ENV).url
const IDENTITY_DIR = GPU.identityDirectory(ENV, BASE, ACCOUNT_ID)

/* ════════════════════════════════════════════════════════════════════════
 * 1. 服务器响应解析
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1] 服务器响应解析')
{
  const NET = await import(lib('server-client.js'))
  const hosts = await NET.fetchAssignedGpuHosts(BASE, 'cf_live_gpu_test', { fetchImpl })
  assertEq(hosts.length, 3, '三台主机全部解析')
  assert(hosts[0].workspace === undefined, '旧服务器（没有 workspace 键）→ workspace 保持 undefined')
  assert(hosts[1].workspace === null, 'workspace: null → 尚未申请（与新服务器区分）')
  assertEq(hosts[1].networkAccess, 'accepted', 'network_access 原样映射为 camelCase')
  assertEq(hosts[1].gpuModel, 'A100', 'gpu_model → gpuModel')
  assertEq(hosts[1].gpuCount, 4, 'gpu_count → gpuCount')

  const broken = [{ ...HOST, ssh_port: 70000 }]
  server.hosts = broken
  let code = null
  try {
    await NET.fetchAssignedGpuHosts(BASE, 'cf_live_gpu_test', { fetchImpl })
  } catch (e) {
    code = e.code
  }
  assertEq(code, 'bad-response', '端口越界 → bad-response（整份列表不返回半真数据）')

  server.hosts = [{ ...HOST, network_access: 'weird-state', ssh_port: 22 }]
  const [fallback] = await NET.fetchAssignedGpuHosts(BASE, 'cf_live_gpu_test', { fetchImpl })
  assertEq(fallback.networkAccess, 'unavailable', '未知 network_access → unavailable（不猜）')

  server.hosts = [{ ...HOST, workspace: { id: 'not-a-uuid', status: 'ready' } }]
  code = null
  try {
    await NET.fetchAssignedGpuHosts(BASE, 'cf_live_gpu_test', { fetchImpl })
  } catch (e) {
    code = e.code
  }
  assertEq(code, 'bad-response', 'workspace 缺 key_fingerprint → bad-response')

  server.hosts = [
    { ...HOST, id: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'gpu-old' },
    { ...HOST, workspace: null },
    { ...HOST, id: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'gpu-ready', tailscale_dns_name: 'gpu-b.tail1234.ts.net', workspace: null },
  ]
}

/* ════════════════════════════════════════════════════════════════════════
 * 2. list：四种状态 + 未登录 / 旧服务器
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[2] list：状态与账号边界')
{
  const noKey = await GPU.gpuWorkspaceAccess({ ...CONFIG, convfusionProdApiKey: '' }, ENV, { fetchImpl }, 'list')
  assertEq(noKey.ok, false, '没有凭据 → 失败（不是空列表）')
  assertEq(noKey.error?.code, 'not-configured', '错误码 not-configured（界面据此显示"请登录"）')

  server.hosts404 = true
  const old = await access('list')
  assertEq(old.error?.code, 'gpu-hosts-unavailable', '服务器 404 → gpu-hosts-unavailable（界面说"暂不支持"）')
  server.hosts404 = false

  const list = await access('list')
  assertEq(list.ok, true, 'list 成功')
  assertEq(list.value.length, 3, '返回三台主机')
  assertEq(list.value[0].workspaceStatus, 'unsupported', '缺 workspace 键 → unsupported')
  assertEq(list.value[1].workspaceStatus, 'unrequested', 'workspace: null → unrequested')
  assertEq(list.value[1].localIdentity, false, '还没申请 → 本机没有匹配密钥')
  assert(!('workspace' in list.value[2]), '摘要里不出现服务器原始 workspace 对象')
}

/* ════════════════════════════════════════════════════════════════════════
 * 3. request：生成密钥、只上传公钥、幂等、指纹不匹配
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[3] request：本机密钥与幂等')
{
  const target = server.hosts[1]
  const before = calls.length
  const requested = await access('request', target.id)
  assertEq(requested.ok, true, '首次申请成功')
  assertEq(requested.value?.requested, true, '回执 requested: true')

  const put = calls.slice(before).find((c) => c.method === 'PUT')
  assert(put !== undefined, '发出了一次 PUT')
  const body = JSON.parse(String(put.body ?? '{}'))
  assertEq(Object.keys(body), ['public_key'], 'PUT 请求体只有 public_key（不夹带其它字段）')

  const privateKeyPath = join(IDENTITY_DIR, 'id_ed25519')
  const publicKeyPath = `${privateKeyPath}.pub`
  assert(existsSync(privateKeyPath) && existsSync(publicKeyPath), '本机生成了 id_ed25519 / id_ed25519.pub')
  assertEq(statSync(privateKeyPath).mode & 0o777, 0o600, '私钥权限 0600')
  assertEq(statSync(IDENTITY_DIR).mode & 0o777, 0o700, '身份目录权限 0700')
  const localPub = readFileSync(publicKeyPath, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')
  assertEq(server.pendingPublicKey, localPub, '服务器收到的就是本机公钥（没有上传私钥）')
  assert(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(localPub), '公钥是合法 ed25519 形态')

  const afterList = await access('list')
  assertEq(afterList.value[1].workspaceStatus, 'requested', '申请后状态变为 requested')
  assertEq(afterList.value[1].localIdentity, true, '本机密钥与服务器指纹一致 → localIdentity true')

  const beforeIdem = calls.length
  const again = await access('request', target.id)
  assertEq(again.ok, true, '同指纹再次申请 → 幂等成功')
  assertEq(calls.slice(beforeIdem).filter((c) => c.method === 'PUT').length, 0, '幂等时不重复 PUT')

  const saved = target.workspace.key_fingerprint
  target.workspace.key_fingerprint = 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const mismatch = await access('request', target.id)
  assertEq(mismatch.error?.code, 'gpu-key-mismatch', '服务器指纹不是本机密钥 → gpu-key-mismatch')
  target.workspace.key_fingerprint = saved
}

/* ════════════════════════════════════════════════════════════════════════
 * 4. connection：ssh-config / known_hosts / 错误码
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[4] connection：SSH 配置与边界')
{
  const ready = server.hosts[2]
  const localPub = readFileSync(join(IDENTITY_DIR, 'id_ed25519.pub'), 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')

  // 未开通
  const pending = await access('connection', ready.id)
  assertEq(pending.error?.code, 'gpu-workspace-pending', '还没开通 → gpu-workspace-pending')

  // 网络未就绪
  const networkStates = server.hosts.map((h) => h.network_access)
  server.hosts.forEach((h) => { h.network_access = 'pending' })
  const network = await access('connection', ready.id)
  assertEq(network.error?.code, 'gpu-network-pending', 'Tailscale 未就绪 → gpu-network-pending')
  server.hosts.forEach((h, i) => { h.network_access = networkStates[i] })

  // 开通但不合法（端口 / 主机公钥）
  ready.workspace = {
    id: WORKSPACE_ID,
    status: 'ready',
    key_fingerprint: fingerprintOf(localPub),
    ssh_port: 80,
    host_public_key: localPub,
  }
  const badPort = await access('connection', ready.id)
  assertEq(badPort.error?.code, 'gpu-workspace-invalid', '端口 < 1024 → gpu-workspace-invalid')
  ready.workspace.ssh_port = 2222
  ready.workspace.host_public_key = 'ssh-rsa AAAAB3NzaC1yc2E='
  const badKey = await access('connection', ready.id)
  assertEq(badKey.error?.code, 'gpu-workspace-invalid', '主机公钥不是 ed25519 → gpu-workspace-invalid')

  // 正常路径
  ready.workspace.host_public_key = localPub
  const ok = await access('connection', ready.id)
  assertEq(ok.ok, true, '已开通 + 网络就绪 + 本机密钥匹配 → 成功')
  const conn = ok.value
  assertEq(conn.alias, `convfusion-gpu-${WORKSPACE_ID}`, '别名包含 workspace id')
  assertEq(conn.remoteWorkspace, '/workspace', '远端实验目录 = /workspace')
  assertEq(conn.sshArgv, ['ssh', '-F', conn.configPath, conn.alias], 'sshArgv 形状固定')
  assert(conn.command.startsWith('ssh -F '), '给用户的是可直接执行的 ssh 命令')
  assert(
    !conn.command.includes("'"),
    '常见路径不加引号（复制出来不会多出前后的字符）',
  )
  assert(existsSync(conn.configPath), 'ssh-config 已落盘')
  const sshConfig = readFileSync(conn.configPath, 'utf8')
  for (const line of [
    `Host ${conn.alias}`,
    '  HostName 100.101.102.103',
    '  Port 2222',
    '  User research',
    '  IdentitiesOnly yes',
    '  IdentityAgent none',
    '  GlobalKnownHostsFile none',
    '  StrictHostKeyChecking yes',
    '  HostKeyAlgorithms ssh-ed25519',
    '  BatchMode yes',
    '  PasswordAuthentication no',
  ]) {
    assert(sshConfig.includes(`${line}\n`), `ssh-config 含 ${line.trim()}`)
  }
  assert(
    !sshConfig.includes('gpu-b.tail1234.ts.net'),
    'SSH 直连只用 Tailscale IP（MagicDNS 名不参与连接）',
  )
  assert(sshConfig.includes('UserKnownHostsFile "'), 'known_hosts 指向本目录（不用全局文件）')
  const knownHosts = readFileSync(join(IDENTITY_DIR, 'workspaces', WORKSPACE_ID, 'known_hosts'), 'utf8')
  assertEq(knownHosts, `${conn.alias} ${localPub}\n`, 'known_hosts 用服务器给的主机公钥做 pin')
  assertEq(statSync(conn.configPath).mode & 0o777, 0o600, 'ssh-config 权限 0600')
  const leaked = JSON.stringify(ok)
  assert(!/PRIVATE KEY/.test(leaked), '返回值里没有私钥')
  assert(!leaked.includes('cf_live_gpu_test'), '返回值里没有 API Key')

  // 换了本机密钥 → 拒绝（不拿错误的钥匙去连）
  const savedFingerprint = ready.workspace.key_fingerprint
  ready.workspace.key_fingerprint = 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
  const mismatch = await access('connection', ready.id)
  assertEq(mismatch.error?.code, 'gpu-key-mismatch', '本机密钥与服务器登记不一致 → gpu-key-mismatch')
  ready.workspace.key_fingerprint = savedFingerprint
}

/* ════════════════════════════════════════════════════════════════════════
 * 5. activity：透传与"查不到 = unknown"
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[5] activity / usage：占用与资源')
{
  const ready = server.hosts[2]
  server.activity = 'busy'
  const busy = await access('activity', ready.id)
  assertEq(busy.value?.status, 'busy', 'busy 原样透传（启动前要问用户）')
  assertEq(busy.value?.usage, USAGE, 'activity 同时带回资源快照（CPU/内存/每卡）')
  server.activity = 'idle'
  const idle = await access('activity', ready.id)
  assertEq(idle.value?.status, 'idle', 'idle 原样透传（只是点观察）')
  server.activity500 = true
  const unknown = await access('activity', ready.id)
  assertEq(unknown.value?.status, 'unknown', '服务器 500 → unknown（不假装空闲/繁忙）')
  assertEq(unknown.value?.usage, USAGE, '占用查不到时资源快照仍返回（两个来源互不拖累）')
  server.activity500 = false

  const notReady = await access('activity', server.hosts[1].id)
  assertEq(notReady.error?.code, 'gpu-workspace-pending', '环境没开通时 activity 不猜测')
  const badHost = await access('connection', 'not-a-uuid')
  assertEq(badHost.error?.code, 'gpu-host-missing', '非法 hostId → gpu-host-missing')

  // 单独探测资源（设置页/浮层的【探测资源】按钮）
  const usage = await access('usage', ready.id)
  assertEq(usage.ok, true, 'usage 动作成功')
  assertEq(usage.value, USAGE, 'usage 返回快照')
  const noUsage = await access('usage', ready.id, async () => null)
  assertEq(noUsage.error?.code, 'gpu-usage-unavailable', '探测不到 → gpu-usage-unavailable（不画 0）')
  const thrown = await access('usage', ready.id, async () => {
    throw new Error('ssh failed')
  })
  assertEq(thrown.error?.code, 'gpu-usage-unavailable', '探测抛错也按"不可用"处理，不炸调用方')

  // 环境信息不合法时：activity 仍给占用状态，usage 置 null
  const savedPort = ready.workspace.ssh_port
  ready.workspace.ssh_port = 80
  server.activity = 'busy'
  const invalidActivity = await access('activity', ready.id)
  assertEq(invalidActivity.value?.status, 'busy', 'SSH 信息不合法不妨碍占用状态')
  assertEq(invalidActivity.value?.usage, null, 'SSH 信息不合法 → usage null（不探测）')
  ready.workspace.ssh_port = savedPort
}

/* ════════════════════════════════════════════════════════════════════════
 * 6. RPC：端点映射与错误码
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[6] RPC：四个端点')
{
  const store = CUST.createFileCustomizationStore(() => CFG.resolveCustomizationPath(CONFIG))
  const handler = RPC.createSettingsRpcHandler({
    getConfig: () => CONFIG,
    store,
    fetchImpl,
    env: ENV,
    version: '0.0.0-test',
    probeGpuUsage: async () => USAGE,
  })
  const call = (endpoint, payload = {}) => handler(endpoint, payload)

  const list = await call('gpu/workspaces')
  assertEq(list.ok, true, 'gpu/workspaces 成功')
  assertEq(Array.isArray(list.value), true, '返回数组（摘要列表）')
  const serialized = JSON.stringify(list)
  assert(!serialized.includes('cf_live_gpu_test'), 'RPC 返回值不含 API Key')
  assert(!serialized.includes('PRIVATE KEY'), 'RPC 返回值不含私钥')

  const missingId = await call('gpu/workspace-request', {})
  assertEq(missingId.error?.code, 'bad-request', '缺 hostId → bad-request（不猜一台）')

  const conn = await call('gpu/workspace-connection', { hostId: server.hosts[2].id })
  assertEq(conn.ok, true, 'gpu/workspace-connection 成功')
  assertEq(conn.value.remoteWorkspace, '/workspace', '连接回执带远端目录')

  const activity = await call('gpu/workspace-activity', { hostId: server.hosts[2].id })
  assertEq(activity.ok, true, 'gpu/workspace-activity 成功')
  assertEq(activity.value.usage, USAGE, 'gpu/workspace-activity 带回资源快照')

  const usage = await call('gpu/workspace-usage', { hostId: server.hosts[2].id })
  assertEq(usage.ok, true, 'gpu/workspace-usage 成功（设置页【探测资源】的通道）')
  assertEq(usage.value, USAGE, 'usage 回执是快照')

  const handlerNoProbe = RPC.createSettingsRpcHandler({
    getConfig: () => CONFIG,
    store,
    fetchImpl,
    env: ENV,
    probeGpuUsage: async () => null,
  })
  const usageUnavailable = await handlerNoProbe('gpu/workspace-usage', { hostId: server.hosts[2].id })
  assertEq(usageUnavailable.error?.code, 'gpu-usage-unavailable', '探测不到 → 错误码透传到界面')

  server.hosts404 = true
  const unsupported = await call('gpu/workspaces')
  assertEq(unsupported.error?.code, 'gpu-hosts-unavailable', '404 → gpu-hosts-unavailable（界面换说法）')
  server.hosts404 = false

  const noKeyConfig = { ...CONFIG, convfusionProdApiKey: '' }
  const handlerNoKey = RPC.createSettingsRpcHandler({
    getConfig: () => noKeyConfig,
    store,
    fetchImpl,
    env: ENV,
  })
  const signedOut = await handlerNoKey('gpu/workspaces', {})
  assertEq(signedOut.error?.code, 'not-configured', '未登录 → not-configured')

  /*
   * 浏览器真正走的是 HTTP 路由这一层（POST + `{ payload }` 信封 + 信任栅栏）。
   * 端点名在 `endpointFromPath` 里没有白名单，但"没有白名单"不等于"能到 dispatch" ——
   * 这里真的把请求喂进去，确认 GPU 端点不需要额外注册。
   */
  const route = RPC.createSettingsRouteHandler({
    getConfig: () => CONFIG,
    store,
    fetchImpl,
    env: ENV,
    reject: () => undefined,
  })
  const runRoute = async (endpoint, payload, method = 'POST') => {
    const body = JSON.stringify({ payload })
    const req = {
      method,
      url: `/dsh-convfusion/${endpoint}`,
      headers: {},
      async *[Symbol.asyncIterator]() {
        if (method === 'POST') yield Buffer.from(body)
      },
    }
    const out = { status: 0, body: null }
    const res = {
      statusCode: 0,
      setHeader() {},
      writeHead(status) {
        out.status = status
      },
      write() {},
      end(chunk) {
        out.body = JSON.parse(String(chunk))
      },
    }
    await route(req, res)
    return out
  }
  const httpList = await runRoute('gpu/workspaces', {})
  assertEq(httpList.status, 200, 'HTTP 路由：POST /gpu/workspaces → 200')
  assertEq(httpList.body.ok, true, 'HTTP 信封里是成功结果')
  assert(!JSON.stringify(httpList).includes('cf_live_gpu_test'), 'HTTP 响应不含 API Key')
  const httpGet = await runRoute('gpu/workspaces', {}, 'GET')
  assertEq(httpGet.status, 405, 'HTTP 路由只接受 POST（GET → 405）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 7. 工具 research_gpu_hosts
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[7] 工具：research_gpu_hosts')
{
  const TOOLS = await import(lib('research/research-tools.js'))
  assertEq(TOOLS.GPU_TOOL, 'research_gpu_hosts', '工具名 = research_gpu_hosts')
  const tools = TOOLS.defineResearchTools(() => HOME, undefined, undefined, undefined, {
    getConfig: () => CONFIG,
    env: ENV,
    net: { fetchImpl },
    probeUsage: async () => USAGE,
  })
  const gpuTool = tools.find((t) => t.name === TOOLS.GPU_TOOL)
  assert(gpuTool !== undefined, 'defineResearchTools 注册了 GPU 工具')

  server.activity = 'busy'
  const list = await gpuTool.execute({ action: 'list' })
  assertEq(list.ok, true, 'list 成功')
  assert(Array.isArray(list.hosts) && list.hosts.length === 3, 'list 返回三台主机')
  assert(
    list.hosts.every((h) => !('tailscaleIp' in h) && !('sshUsername' in h) && !('sshPort' in h)),
    '工具摘要不含连接细节（IP / 用户名 / 端口）',
  )

  const connection = await gpuTool.execute({ action: 'connection', host_id: server.hosts[2].id })
  assertEq(connection.ok, true, 'connection 成功')
  assertEq(connection.ssh_argv?.[0], 'ssh', '返回可执行的 ssh argv')
  assertEq(connection.remote_workspace, '/workspace', '返回远端目录')
  assert(!JSON.stringify(connection).includes('PRIVATE KEY'), '工具返回值不含私钥')

  const rendered = gpuTool.output.render({}, connection).map((part) => part.text).join('\n')
  assert(
    rendered.split('\n').includes(connection.ssh_argv.join(' ')),
    '聊天卡片里命令单独占一行（复制时不会带主机名前缀）',
  )

  const activity = await gpuTool.execute({ action: 'activity', host_id: server.hosts[2].id })
  assertEq(activity.status, 'busy', 'activity 透传 busy')
  assertEq(activity.usage, USAGE, '工具 activity 带回资源快照')
  assert(/another workload|wait/i.test(String(activity.note)), 'busy 时提示"先问用户"（不是自己开跑）')
  const activityText = gpuTool.output.render({}, activity).map((part) => part.text).join('\n')
  assert(/CPU 12\.5%/.test(activityText), '工具卡片汇总 CPU 利用率')
  assert(/GPU 0: util 55%/.test(activityText), '工具卡片汇总每卡利用率')
  assert(/GPU 1: utilization unavailable/.test(activityText), '读不到的指标写"不可用"，不写 0')

  const missingId = await gpuTool.execute({ action: 'connection' })
  assertEq(missingId.ok, false, 'connection 缺 host_id → 失败（不猜一台）')
  let rejected = false
  try {
    await gpuTool.execute({ action: 'launch' })
  } catch (e) {
    rejected = e.code === 'INVALID_ARGS' || /invalid arguments/.test(String(e.message))
  }
  assert(rejected, '未知 action 被工具参数 schema 拒绝')

  const bare = TOOLS.defineResearchTools(() => HOME).find((t) => t.name === TOOLS.GPU_TOOL)
  const notWired = await bare.execute({ action: 'list' })
  assertEq(notWired.ok, false, '宿主未接线时明确失败（不返回空列表）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 7b. 资源快照解析（纯函数）
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[7b] 资源快照解析')
{
  const USAGE_MOD = await import(lib('gpu-usage.js'))
  const valid = USAGE_MOD.parseGpuUsageOutput(
    JSON.stringify({
      cpuPercent: 25.5,
      memory: { usedMiB: 1024, totalMiB: 2048 },
      gpus: [{ index: 0, utilizationPercent: 90, memory: { usedMiB: 100, totalMiB: 200 } }],
    }),
  )
  assertEq(valid.cpuPercent, 25.5, 'cpuPercent 解析')
  assertEq(valid.memory, { usedMiB: 1024, totalMiB: 2048 }, '内存解析')
  assertEq(valid.gpus[0].utilizationPercent, 90, 'GPU 利用率解析')

  assertEq(USAGE_MOD.parseGpuUsageOutput('not json'), null, '非 JSON → null（整份不可用）')
  assertEq(
    USAGE_MOD.parseGpuUsageOutput(JSON.stringify({ cpuPercent: null, memory: null, gpus: [] })),
    null,
    '三项全空 → null（不是一份 0 用量）',
  )

  const bounded = USAGE_MOD.parseGpuUsageOutput(
    JSON.stringify({
      cpuPercent: 140,
      memory: { usedMiB: 4096, totalMiB: 1024 },
      gpus: [
        { index: 0, utilizationPercent: -5, memory: { usedMiB: 0, totalMiB: 0 } },
        { index: 0, utilizationPercent: 40, memory: { usedMiB: 10, totalMiB: 20 } },
        { index: 'x', utilizationPercent: 10 },
      ],
    }),
  )
  assertEq(bounded.cpuPercent, null, '越界百分比 → null')
  assertEq(bounded.memory, null, 'used > total → null')
  assertEq(bounded.gpus.length, 1, '非法 index 被丢掉；重复 index 合并')
  assertEq(bounded.gpus[0].utilizationPercent, 40, '重复 index 以后出现的为准')

  // 探测失败时不 spawn 真 ssh：probeGpuUsage 本身要经真实连接，这里只测解析
  assertEq(typeof USAGE_MOD.probeGpuUsage, 'function', 'probeGpuUsage 导出（默认实现）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 8. 客户端静态边界
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[8] 客户端：tab 注册与静态边界')
{
  const bundle = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
  const panelSrc = readFileSync(join(PKG, 'src', 'client', 'gpu-panel.tsx'), 'utf8')
  const cacheSrc = readFileSync(join(PKG, 'src', 'client', 'gpu-hosts-cache.ts'), 'utf8')
  const usageSrc = readFileSync(join(PKG, 'src', 'client', 'gpu-usage-panel.tsx'), 'utf8')
  const viewSrc = readFileSync(join(PKG, 'src', 'client', 'gpu-view.tsx'), 'utf8')
  const buttonSrc = readFileSync(join(PKG, 'src', 'client', 'gpu-button.tsx'), 'utf8')
  const settingsSrc = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const tabSrc = readFileSync(join(PKG, 'src', 'client', 'convfusion-tab.ts'), 'utf8')

  assert(bundle.includes('convfusion-gpu'), 'bundle 里注册了 convfusion-gpu tab')
  assert(bundle.includes('GpuHostsView'), 'bundle 里有 GpuHostsView（tab 正文）')
  assert(bundle.includes('data-convfusion-gpu-panel'), '面板带自己的标记属性（离线可断言）')
  assert(/GPU_VIEW_ORDER = 21/.test(tabSrc), 'GPU tab order = 21（研究进展 19 → 科V社区 20 → GPU 21）')
  assert(/label: \(\) => t\('gpu\.name'\)/.test(tabSrc), 'tab 文案走 i18n（gpu.name）')
  assert(!/fetch\(|XMLHttpRequest|sessionStorage/.test(panelSrc), '面板不自己发网络请求 / 不存会话')
  assert(!/https?:\/\//.test(panelSrc), '面板不写死服务器地址（全部经宿主 gpu/*）')
  assert(
    /import \{[^}]*readGpuHostsCache[^}]*\} from '\.\/gpu-hosts-cache\.js'/.test(panelSrc) &&
      /gpu-hosts-cache\.js/.test(panelSrc),
    '面板的主机列表走本地缓存模块',
  )
  assert(
    /globalThis\.localStorage/.test(cacheSrc) && /removeItem/.test(cacheSrc),
    '缓存模块用 localStorage（只存主机摘要，不存凭据）',
  )
  assert(
    !/apiKey|api_key|authToken|privateKey|PRIVATE KEY/i.test(cacheSrc),
    '缓存模块不碰任何凭据字段',
  )
  assert(
    /if \(revision === 0 && servedFromCache\.current\)/.test(panelSrc),
    '命中缓存时挂载不请求服务器（只有刷新 / 操作后才请求）',
  )
  assert(
    /data-convfusion-gpu-card="mine"/.test(panelSrc) && /data-convfusion-gpu-card="cloud"/.test(panelSrc),
    '面板是两张卡片：我的主机 + 推荐云主机',
  )
  assert(
    !/import \{[^}]*fetchSettingsSend/.test(panelSrc) && /import type \{ SettingsSend \}/.test(panelSrc),
    '面板不 value-import 设置页（避免 settings ↔ gpu-panel 循环依赖）',
  )

  // 三个入口（会话 Tab / 设置页 Tab / 右上角按钮）渲染同一份面板
  assert(/data-convfusion-gpu-view/.test(viewSrc) && /<GpuHostsPanel/.test(viewSrc), '会话 Tab 正文用同一份面板')
  assert(/data-convfusion-gpu-button/.test(buttonSrc) && /<GpuHostsPanel/.test(buttonSrc), '右上角入口用同一份面板')
  assert(bundle.includes('data-convfusion-gpu-button'), 'bundle 里有右上角 GPU 入口')
  assert(/export const GPU_BUTTON_ORDER = -0\.5/.test(buttonSrc), '右上角入口 order = -0.5（科V社区右侧）')

  // 设置页：第 3 个 Tab（系统设置之前）
  const tabIndex = (name) => settingsSrc.indexOf(`setTab('${name}')`)
  assert(tabIndex('community') < tabIndex('gpu') && tabIndex('gpu') < tabIndex('retrieval'), '设置页 Tab 顺序：科V社区 → GPU 主机 → 系统设置')
  assert(/tab === 'gpu'/.test(settingsSrc) && /<GpuHostsPanel send=\{send\} t=\{t\} \/>/.test(settingsSrc), '设置页第 3 个 Tab 渲染同一份面板')

  const zh = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
  const en = (await import(join(PKG, 'src', 'client', 'i18n', 'en.ts'))).en
  const zhKeys = Object.keys(zh).filter((k) => k.startsWith('gpu.'))
  const enKeys = Object.keys(en).filter((k) => k.startsWith('gpu.'))
  assertEq(zhKeys.sort(), enKeys.sort(), `中英 gpu.* key 完全一致（${zhKeys.length} 个）`)
  for (const key of [
    'gpu.name',
    'gpu.title',
    'gpu.workspace.request',
    'gpu.workspace.dshTitle',
    'gpu.network.pending',
    'gpu.usage.probe',
    'gpu.usage.unavailable',
    'gpu.workspace.commandCopyFailed',
  ]) {
    assert(key in zh && key in en, `${key} 有中英翻译`)
  }
  assertEq(zh['gpu.name'], 'GPU 主机', 'tab 中文名 = GPU 主机')
  assertEq(zh['gpu.mine.title'], '我的主机', '第一张卡片 = 我的主机')
  assertEq(zh['gpu.cloud.title'], '推荐云主机', '第二张卡片 = 推荐云主机')
  assertEq(zh['gpu.cloud.soon'], '即将推出', '推荐云主机占位 = 即将推出')
}

/* ════════════════════════════════════════════════════════════════════════ */

rmSync(HOME, { recursive: true, force: true })

console.log(`\n${failed === 0 ? '✅' : '❌'} gpu-hosts: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const f of failures) console.log(`  - ${f}`)
  process.exitCode = 1
}
