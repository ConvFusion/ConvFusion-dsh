/**
 * ConvFusion 2.0 — GPU 实验环境的**资源探测**（宿主侧）
 *
 * ## 它读什么、从哪读
 *
 * 用已经 pin 好主机公钥的 ssh-config 连进**用户自己的 Docker 实验环境**，只读地跑一段
 * 固定的 Python 脚本，取三样东西：
 *
 * ```text
 * /proc/stat    → CPU 利用率（两次采样 0.5 s 的差值）
 * /proc/meminfo → 内存已用 / 总量
 * nvidia-smi    → 每张卡的利用率与显存（`--query-gpu=index,utilization.gpu,memory.used,memory.total`）
 * ```
 *
 * ## 三条安全边界
 *
 * 1. **只读**：脚本不建文件、不写盘、不提权；`python3 -I -` 从 stdin 读，不落临时文件。
 * 2. **命令是固定的**：没有参数插值 —— 主机地址/端口全部来自宿主写好的 ssh-config。
 * 3. **读不到就报读不到**：任何一项缺失都是 `null`（界面显示「不可用」），
 *    不把缺失读成 0；整份快照都不可用时返回 `null`，由调用方给 `gpu-usage-unavailable`。
 *
 * ## 为什么走 SSH 而不是服务器 API
 *
 * 服务器只知道"这台主机忙不忙"（共享的工作区租约），**看不到容器内部的 CPU / 显存**；
 * 而资源用量恰恰是实验前要判断的东西。所以探测必须在宿主侧、经用户自己的 SSH 连接完成。
 */
import type { GpuUsageSnapshot } from './client/gpu-host-types.js';
/** 探测实现（测试注入；缺省 {@link probeGpuUsage}）。 */
export type ProbeGpuUsage = (configPath: string, alias: string) => Promise<GpuUsageSnapshot | null>;
/**
 * 探测一次资源用量。
 *
 * 超时 16 秒（两次 CPU 采样 + nvidia-smi 的 4 秒上限）；失败一律 `null`。
 * `child.stdin` 的 error 必须吃掉：ssh 可能在读完 stdin 之前就关闭（认证失败时很常见），
 * 不处理会把一个异步错误抛到进程级。
 */
export declare function probeGpuUsage(configPath: string, alias: string): Promise<GpuUsageSnapshot | null>;
/**
 * 解析脚本输出（**纯函数**，离线可测）。
 *
 * 规则：数字必须在合法区间；内存必须 `0 ≤ used ≤ total` 且 `total > 0`；
 * 重复的 GPU index 以**后出现**的为准；三项全空 → `null`（"整份读不到"）。
 */
export declare function parseGpuUsageOutput(stdout: string): GpuUsageSnapshot | null;
//# sourceMappingURL=gpu-usage.d.ts.map