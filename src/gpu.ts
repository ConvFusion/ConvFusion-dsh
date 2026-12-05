/**
 * ConvFusion 2.0 — GPU 资源连接（**宿主侧**）
 *
 * 账号在 ConvFusion.com 上被分配了 GPU 主机；每台主机通过 Tailscale 可达，实验跑在
 * 该主机上的 **Docker 实验环境**里（固定用户 `research`、固定远端目录 `/workspace`）。
 * 这个模块负责把"账号的主机 → 一次可执行的 SSH 连接"这段**必须在本机完成**的工作做掉：
 *
 * ```text
 * list        服务器：这台账号有哪些主机、Tailscale 共享到哪一步、Docker 环境开没开
 * request     本机生成 ed25519 密钥（只把公钥交给服务器），申请 Docker 实验环境
 * connection  写 ssh-config + known_hosts（pin 主机公钥），给出 ssh 命令与远端目录
 * activity    启动前查一次占用（busy / idle / unknown）
 * ```
 *
 * ## 为什么这些事必须在宿主做（而不是浏览器 / 模型）
 *
 * 1. **私钥不能离开本机**：浏览器与模型都只该看到"命令"，不该看到 `id_ed25519`；
 * 2. **路径与权限**：0700/0600、known_hosts pin、`StrictHostKeyChecking yes` 都是本机文件系统的事；
 * 3. **连接参数不接受外部输入**：`hostId` 由调用方给，地址/端口/用户名一律来自服务器与
 *    本机生成的文件 —— 否则界面（或模型）就能把 SSH 指向任意主机。
 *
 * ## 身份目录（按**服务器 + 账号**分）
 *
 * ```text
 * $CONVFUSION_GPU_SSH_HOME（缺省 ~/.convfusion/gpu-ssh）
 *   └── <sha256(server|accountId)[0:24]>/
 *         ├── id_ed25519 / id_ed25519.pub     本机身份（0700 / 0600）
 *         └── workspaces/<workspaceId>/
 *               ├── ssh-config                 Host 别名 + 全部 pin 选项
 *               └── known_hosts                "<别名> ssh-ed25519 <主机公钥>"
 * ```
 *
 * 换账号 / 换服务器**不能复用**上一个人的密钥：所以目录按两者联合哈希，而不是按主机名。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  openSync,
  closeSync,
  unlinkSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type {
  AssignedGpuHost,
  GpuConnection,
  GpuRequestReceipt,
  GpuUsageSnapshot,
  GpuWorkspaceSummary,
} from './client/gpu-host-types.js'
import { probeGpuUsage, type ProbeGpuUsage } from './gpu-usage.js'
import { resolveConvFusionApiKey, resolveServerUrl, type Config } from './config.js'
import {
  fetchAccount,
  fetchAssignedGpuHosts,
  fetchGpuActivity,
  requestGpuWorkspace,
  type ServerRequestOptions,
} from './server-client.js'

/** 覆盖身份目录的环境变量（测试与多机共用一份密钥时用）。 */
export const GPU_SSH_HOME_ENV = 'CONVFUSION_GPU_SSH_HOME'

/** 容器里的实验目录（服务器侧的固定约定）。 */
export const GPU_REMOTE_WORKSPACE = '/workspace'

/** 四个动作（与设置页 / 工具参数同名）。 */
export type GpuAction = 'list' | 'request' | 'connection' | 'activity' | 'usage'

/** `gpuWorkspaceAccess` 的返回：成功带值，失败带**可展示的**错误码与中文。 */
export type GpuAccessResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
/** 一个 ed25519 公钥：`ssh-ed25519` + 68 字符 base64（51 字节）。 */
const ED25519_PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/

/**
 * 读一版 GPU 访问视图 / 执行一次 GPU 准备动作。
 *
 * @param config 当前配置（**含凭据**；只在本函数内使用，绝不进入返回值）
 * @param env    进程环境（`CONVFUSION_GPU_SSH_HOME` 与服务器地址覆盖都从这里读）
 * @param options 网络依赖（`fetchImpl` / 超时；测试注入用）
 * @param action list | request | connection | activity
 * @param hostId `request` / `connection` / `activity` 必填（UUID）
 */
export async function gpuWorkspaceAccess(
  config: Partial<Config>,
  env: NodeJS.ProcessEnv,
  options: ServerRequestOptions & { probeUsage?: ProbeGpuUsage },
  action: GpuAction,
  hostId?: string,
): Promise<GpuAccessResult> {
  const failure = (code: string, message: string) => ({ ok: false as const, error: { code, message } })
  const apiKey = resolveConvFusionApiKey(config, env)
  if (!apiKey) return failure('not-configured', '尚未登录 ConvFusion.com。')
  const base = resolveServerUrl(config, env).url

  let hosts: AssignedGpuHost[]
  try {
    hosts = await fetchAssignedGpuHosts(base, apiKey, options)
  } catch (e) {
    return serverFailure(failure, e)
  }

  /*
   * 身份目录要**账号 id**：只有服务器支持 Docker（列表里有 `workspace` 键）时才去问。
   *
   * ⚠️ 取账号失败**不**让列表失败：网络抖一下不该把"我有几台主机"也弄丢。
   * 拿不到 accountId 时 `localIdentity` 只能保守地报 false，且 request/connection
   * 会明确说"无法确认账号身份"—— 而不是编一个"密钥不匹配"。
   */
  let accountId: string | null = null
  if (hosts.some((host) => host.workspace !== undefined)) {
    try {
      accountId = (await fetchAccount(base, apiKey, options)).id
    } catch {
      accountId = null
    }
  }
  const directory = accountId === null ? null : identityDirectory(env, base, accountId)
  const identity = directory === null ? null : readIdentity(directory)

  if (action === 'list') {
    const value: GpuWorkspaceSummary[] = hosts.map(({ workspace, ...host }) => ({
      ...host,
      workspaceStatus: workspace === undefined ? 'unsupported' : (workspace?.status ?? 'unrequested'),
      localIdentity: Boolean(workspace && identity?.fingerprint === workspace.keyFingerprint),
    }))
    return { ok: true, value }
  }

  const host =
    typeof hostId === 'string' && UUID.test(hostId)
      ? hosts.find((item) => item.id === hostId)
      : undefined
  if (!host) return failure('gpu-host-missing', '当前账号没有这台 GPU 主机。')
  if (host.workspace === undefined) {
    return failure('gpu-workspace-unsupported', '当前服务端暂不支持 Docker 实验环境。')
  }
  if (directory === null) {
    return failure('gpu-account-unavailable', '无法确认账号身份，请先在设置里重新登录 ConvFusion.com。')
  }

  /* ── request：登记本机公钥（幂等）──────────────────────────────────── */
  if (action === 'request') {
    const workspace = host.workspace
    if (workspace) {
      if (identity?.fingerprint !== workspace.keyFingerprint) {
        return failure('gpu-key-mismatch', '当前设备没有这套实验环境已登记的密钥。')
      }
      return { ok: true, value: { requested: true } satisfies GpuRequestReceipt }
    }
    try {
      const key = ensureIdentity(directory)
      await requestGpuWorkspace(base, apiKey, host.id, key.publicKey, options)
    } catch (e) {
      return serverFailure(failure, e)
    }
    return { ok: true, value: { requested: true } satisfies GpuRequestReceipt }
  }

  /* ── 之后三个动作都要求：网络就绪 + 环境已开通 + 本机密钥匹配 ───────── */
  if (host.networkAccess !== 'existing' && host.networkAccess !== 'accepted') {
    return failure('gpu-network-pending', '请先完成 Tailscale 设备共享。')
  }
  const workspace = host.workspace
  if (
    !workspace ||
    workspace.status !== 'ready' ||
    workspace.sshPort === null ||
    !workspace.hostPublicKey
  ) {
    return failure('gpu-workspace-pending', 'Docker 实验环境尚未开通。')
  }
  if (identity === null || identity.fingerprint !== workspace.keyFingerprint) {
    return failure('gpu-key-mismatch', '当前设备没有这套实验环境已登记的密钥。')
  }

  /*
   * ── activity 与 usage ───────────────────────────────────────────────
   *
   * `activity` 查的是**服务器视角**的共享工作区状态（busy / idle / unknown）；
   * `usage` 查的是**容器内部**的 CPU / 内存 / 每卡利用率与显存。两者来源不同，
   * 但都要先有可用的 ssh-config —— 所以 activity 会顺带探测一次资源（拿不到就给 null），
   * usage 则只返回资源快照。
   */
  const activity =
    action === 'activity'
      ? fetchGpuActivity(base, apiKey, host.id, { ...options, timeoutMs: 10_000 })
      : null

  /* ── connection：写 SSH 配置，返回可执行命令 ────────────────────────── */
  // ⚠️ 只用 Tailscale IP 直连：MagicDNS 名在部分客户端/系统上解析不到，
  // 而 IP 由服务器分配、必然可达（2026-12 对齐 Codex 的修复）。
  const address = host.tailscaleIp
  const port = workspace.sshPort
  if (
    !UUID.test(workspace.id) ||
    !ED25519_PUBLIC_KEY.test(workspace.hostPublicKey) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    !isIP(address)
  ) {
    if (activity) return { ok: true, value: { status: await activity, usage: null } }
    return failure('gpu-workspace-invalid', 'Docker 实验环境的 SSH 信息无效。')
  }
  const alias = `convfusion-gpu-${workspace.id}`
  const connection = join(directory, 'workspaces', workspace.id)
  const configPath = join(connection, 'ssh-config')
  const knownHosts = join(connection, 'known_hosts')
  const privateKey = join(directory, 'id_ed25519')
  try {
    withPrivateLock(configPath, () => {
      writeFileSync(knownHosts, `${alias} ${workspace.hostPublicKey}\n`, { mode: 0o600 })
      writeFileSync(
        configPath,
        [
          `Host ${alias}`,
          `  HostName ${address}`,
          `  Port ${port}`,
          '  User research',
          `  IdentityFile ${sshPath(privateKey)}`,
          '  IdentitiesOnly yes',
          '  IdentityAgent none',
          `  UserKnownHostsFile ${sshPath(knownHosts)}`,
          '  GlobalKnownHostsFile none',
          `  HostKeyAlias ${alias}`,
          '  StrictHostKeyChecking yes',
          '  HostKeyAlgorithms ssh-ed25519',
          '  UpdateHostKeys no',
          '  BatchMode yes',
          '  PasswordAuthentication no',
          '  KbdInteractiveAuthentication no',
          '  ConnectTimeout 10',
          '',
        ].join('\n'),
        { mode: 0o600 },
      )
    })
  } catch (e) {
    // 资源探测失败不该把"占用状态"一起弄丢：activity 仍返回 status，usage 置 null。
    if (activity) return { ok: true, value: { status: await activity, usage: null } }
    return failure('gpu-local-error', `无法写入 SSH 配置：${messageOf(e)}`)
  }

  /*
   * 资源探测**不能把占用状态一起拖垮**：探测抛错 / 超时都按"用量不可用"处理
   * （activity 仍返回 status），只有单独请求 usage 时才报 `gpu-usage-unavailable`。
   */
  const probe = options.probeUsage ?? probeGpuUsage
  const run = async (path: string, hostAlias: string): Promise<GpuUsageSnapshot | null> => {
    try {
      return await probe(path, hostAlias)
    } catch {
      return null
    }
  }
  if (activity) {
    const [status, usage] = await Promise.all([activity, run(configPath, alias)])
    return { ok: true, value: { status, usage } }
  }
  if (action === 'usage') {
    const usage = await run(configPath, alias)
    return usage
      ? { ok: true, value: usage satisfies GpuUsageSnapshot }
      : failure('gpu-usage-unavailable', '无法读取资源用量，请检查 Tailscale 连接后重试。')
  }

  const quotedPath = quoteForShell(configPath)
  const value: GpuConnection = {
    hostId: host.id,
    hostName: host.name,
    alias,
    configPath,
    remoteWorkspace: GPU_REMOTE_WORKSPACE,
    sshArgv: ['ssh', '-F', configPath, alias],
    command: `ssh -F ${quotedPath} ${alias}`,
  }
  return { ok: true, value }
}

/* ════════════════════════════════════════════════════════════════════════
 * 本机文件：身份目录 / 密钥 / 锁
 * ════════════════════════════════════════════════════════════════════════ */

/**
 * 本机身份目录（**服务器 + 账号**联合哈希）。
 *
 * 用账号 id 而不是 API Key：Key 会轮换，换 Key 不该换目录（否则每次换 Key 都要重新申请）。
 */
export function identityDirectory(env: NodeJS.ProcessEnv, base: string, accountId: string): string {
  const root = resolve(env[GPU_SSH_HOME_ENV] || join(homedir(), '.convfusion', 'gpu-ssh'))
  const server = new URL(base).href.replace(/\/+$/, '')
  return join(root, stateKey(JSON.stringify([server, accountId])))
}

/** 目录名用的短哈希（24 位十六进制）。 */
export function stateKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

/** 读本机身份；不存在 / 不完整 / 权限不对都按"没有"处理（不猜、不修）。 */
function readIdentity(directory: string): { publicKey: string; fingerprint: string } | null {
  const path = join(directory, 'id_ed25519')
  if (!existsSync(path) || !existsSync(`${path}.pub`)) return null
  try {
    const file = lstatSync(path)
    if (!lstatSync(directory).isDirectory() || !file.isFile() || !lstatSync(`${path}.pub`).isFile()) return null
    // 0600：组/其他人有任何权限都算不合格（私钥泄露风险）。
    if (process.platform !== 'win32' && (file.mode & 0o077) !== 0) return null
  } catch {
    return null
  }
  const publicKey = readFileSync(`${path}.pub`, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')
  if (!ED25519_PUBLIC_KEY.test(publicKey)) return null
  const fingerprint = createHash('sha256')
    .update(Buffer.from(publicKey.split(' ')[1], 'base64'))
    .digest('base64')
    .replace(/=+$/, '')
  return { publicKey, fingerprint: `SHA256:${fingerprint}` }
}

/**
 * 首次申请时生成 ed25519 身份（无口令、注释固定）。
 *
 * 已存在但**不完整 / 权限不对** → 报错而不是覆盖：覆盖会悄悄换掉服务器上登记的密钥，
 * 让已经开通的实验环境连不上。
 */
function ensureIdentity(directory: string): { publicKey: string; fingerprint: string } {
  return withPrivateLock(directory, () => {
    const existing = readIdentity(directory)
    if (existing) return existing
    if (existsSync(directory)) throw new Error('现有 ConvFusion SSH 密钥不完整或权限不正确。')
    const temp = mkdtempSync(join(dirname(directory), 'gpu-key-'))
    try {
      const generated = spawnSync(
        'ssh-keygen',
        ['-q', '-t', 'ed25519', '-N', '', '-C', 'ConvFusion GPU workspace', '-f', join(temp, 'id_ed25519')],
        { stdio: 'ignore', timeout: 5000, windowsHide: true },
      )
      const key = generated.status === 0 ? readIdentity(temp) : null
      if (!key) throw new Error('无法创建 GPU SSH 密钥，请确认系统已安装 OpenSSH。')
      renameSync(temp, directory)
      return key
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
}

/**
 * 独占锁：在 `path` 旁边建 `<path>.lock`（`wx`）。
 *
 * 同一台机器上并发的两个申请 / 连接不能交错写同一份 ssh-config；崩溃留下的陈旧锁
 * 按 pid 探活回收（守卫逻辑与 Codex 适配器同款）。
 */
function withPrivateLock<T>(path: string, work: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const lock = `${path}.lock`
  let fd: number | undefined
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      fd = openSync(lock, 'wx', 0o600)
      writeFileSync(fd, String(process.pid))
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      try {
        const owner = Number(readFileSync(lock, 'utf8'))
        if (Number.isInteger(owner) && owner > 0) {
          try {
            process.kill(owner, 0)
          } catch (probe) {
            if ((probe as NodeJS.ErrnoException).code === 'ESRCH') {
              unlinkSync(lock)
              continue
            }
          }
        }
      } catch {
        /* 另一个进程可能已经释放了锁 */
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  if (fd === undefined) throw new Error('ConvFusion GPU 本机配置正忙，请重试。')
  try {
    return work()
  } finally {
    closeSync(fd)
    unlinkSync(lock)
  }
}

/** ssh-config 里的路径：引号包住，去掉换行（换行能注入额外指令）。 */
function sshPath(path: string): string {
  if (/[\r\n]/.test(path)) throw new Error('SSH 文件路径包含换行符。')
  return `"${path.replaceAll('\\', '/').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
}

/**
 * 给用户复制的一行命令里的路径：**只在必要时加引号**。
 *
 * 之前一律包单引号，用户复制出来看到 `ssh -F '<路径>' …` 会以为前后多了字符；
 * 常见 home 目录根本不需要引号。只有含空格 / shell 元字符时才加，
 * 保证"屏幕上看到的命令"与"能执行的命令"是同一条。
 */
function quoteForShell(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(normalized)) return normalized
  return `'${normalized.replaceAll("'", "'\\''")}'`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把服务器错误折成 `{ code, message }`（404 在设置页另有语义，这里原样保留 code）。 */
function serverFailure(
  failure: (code: string, message: string) => GpuAccessResult,
  error: unknown,
): GpuAccessResult {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code: unknown }).code)
    const message = error instanceof Error ? error.message : 'GPU 请求失败。'
    // HTTP 404：服务器没有 GPU 端点（旧服务器）—— 界面要能说"暂不支持"而不是"报错"
    const status = (error as { httpStatus?: unknown }).httpStatus
    if (status === 404) return failure('gpu-hosts-unavailable', '当前服务器暂不支持 GPU 主机列表。')
    return failure(code, message)
  }
  return failure('gpu-error', messageOf(error))
}
