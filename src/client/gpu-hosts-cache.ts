/**
 * ConvFusion 2.0 — GPU 主机列表的**浏览器本地缓存**（只存主机摘要，不存凭据）。
 *
 * 为什么需要它：打开 GPU 主机面板时先向服务器取一次列表，服务器慢时整页空等。
 * 用户 2026-12 的要求是「有缓存就直接显示，只有主动点刷新才请求服务器」，
 * 所以这里的缓存**没有 TTL** —— 新数据只在用户点 ↻ 时进来。
 *
 * 边界：
 * - 只缓存 `gpu/workspaces` 成功返回的主机摘要，不缓存 `signed-out` / `unsupported` / `error`；
 * - 存储不可用（隐私模式 / 非浏览器环境）时静默降级为「没有缓存」，绝不影响面板；
 * - 读出来的内容要过一遍形状校验，旧版本 / 被改坏的数据按未命中处理（宁可重新请求一次）。
 */

import type { GpuWorkspaceSummary } from './gpu-host-types.js'

const CACHE_KEY = 'convfusion.gpu-hosts.v1'

function storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

function isHostSummary(value: unknown): value is GpuWorkspaceSummary {
  if (typeof value !== 'object' || value === null) return false
  const host = value as Record<string, unknown>
  return (
    typeof host.id === 'string' &&
    typeof host.name === 'string' &&
    typeof host.tailscaleIp === 'string' &&
    typeof host.sshUsername === 'string' &&
    typeof host.sshPort === 'number' &&
    typeof host.networkAccess === 'string' &&
    typeof host.workspaceStatus === 'string' &&
    typeof host.localIdentity === 'boolean' &&
    (host.gpuModel === null || typeof host.gpuModel === 'string') &&
    (host.gpuCount === null || typeof host.gpuCount === 'number')
  )
}

/** 读取缓存的主机列表；没有缓存 / 缓存损坏 / 存储不可用 → `null`。 */
export function readGpuHostsCache(): GpuWorkspaceSummary[] | null {
  const store = storage()
  if (!store) return null
  try {
    const raw = store.getItem(CACHE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const hosts = (parsed as { hosts?: unknown }).hosts
    if (!Array.isArray(hosts) || !hosts.every(isHostSummary)) return null
    return hosts
  } catch {
    return null
  }
}

/** 写入缓存（成功拿到服务器列表后调用）。写失败不影响界面。 */
export function writeGpuHostsCache(hosts: GpuWorkspaceSummary[]): void {
  const store = storage()
  if (!store) return
  try {
    store.setItem(CACHE_KEY, JSON.stringify({ version: 1, hosts }))
  } catch {
    // 配额满 / 被禁用：下次打开走「无缓存 → 请求服务器」即可
  }
}

/** 清除缓存（服务器明确说未登录 / 不支持时，避免继续显示上一份旧列表）。 */
export function clearGpuHostsCache(): void {
  const store = storage()
  if (!store) return
  try {
    store.removeItem(CACHE_KEY)
  } catch {
    // 同上：清不掉就等下一次成功响应覆盖
  }
}
