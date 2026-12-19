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
import type { GpuWorkspaceSummary } from './gpu-host-types.js';
/** 读取缓存的主机列表；没有缓存 / 缓存损坏 / 存储不可用 → `null`。 */
export declare function readGpuHostsCache(): GpuWorkspaceSummary[] | null;
/** 写入缓存（成功拿到服务器列表后调用）。写失败不影响界面。 */
export declare function writeGpuHostsCache(hosts: GpuWorkspaceSummary[]): void;
/** 清除缓存（服务器明确说未登录 / 不支持时，避免继续显示上一份旧列表）。 */
export declare function clearGpuHostsCache(): void;
