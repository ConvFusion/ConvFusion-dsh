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

import { execFile } from 'node:child_process'
import type { GpuUsageMemory, GpuUsageSnapshot } from './client/gpu-host-types.js'

/** 探测实现（测试注入；缺省 {@link probeGpuUsage}）。 */
export type ProbeGpuUsage = (configPath: string, alias: string) => Promise<GpuUsageSnapshot | null>

/**
 * 在容器里跑的只读脚本（固定内容，不含任何外部输入）。
 *
 * 用 `String.raw` 保持 Python 的缩进与反斜杠；脚本只 print 一行 JSON。
 */
const USAGE_SCRIPT = String.raw`
import json
import subprocess
import time

def cpu_times():
    with open("/proc/stat") as stats:
        fields = stats.readline().split()
    if fields[0] != "cpu" or len(fields) < 9:
        raise ValueError("CPU counters are unavailable")
    counters = [int(value) for value in fields[1:9]]
    return sum(counters), counters[3] + counters[4]

def cpu_usage():
    try:
        total_before, idle_before = cpu_times()
        time.sleep(0.5)
        total_after, idle_after = cpu_times()
        elapsed = total_after - total_before
        idle = idle_after - idle_before
        if elapsed > 0 and 0 <= idle <= elapsed:
            return round(100 * (elapsed - idle) / elapsed, 1)
    except (OSError, ValueError, IndexError):
        pass
    return None

def memory_usage():
    try:
        with open("/proc/meminfo") as stats:
            fields = dict(line.split(":", 1) for line in stats)
        total = int(fields["MemTotal"].split()[0])
        available = int(fields["MemAvailable"].split()[0])
        return {"usedMiB": (total - available) / 1024, "totalMiB": total / 1024}
    except (OSError, ValueError, KeyError, IndexError):
        return None

def number(value):
    return int(value) if value.isdecimal() else None

def gpu_usage():
    try:
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=index,utilization.gpu,memory.used,memory.total",
             "--format=csv,noheader,nounits"],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, check=True, timeout=4,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    rows = []
    for line in result.stdout.splitlines():
        fields = [value.strip() for value in line.split(",")]
        if len(fields) == 4 and fields[0].isdecimal():
            index, utilization, used, total = map(number, fields)
            rows.append({"index": index, "utilizationPercent": utilization,
                         "memory": {"usedMiB": used, "totalMiB": total}})
    return rows

print(json.dumps({"cpuPercent": cpu_usage(), "memory": memory_usage(), "gpus": gpu_usage()}))
`

/**
 * 探测一次资源用量。
 *
 * 超时 16 秒（两次 CPU 采样 + nvidia-smi 的 4 秒上限）；失败一律 `null`。
 * `child.stdin` 的 error 必须吃掉：ssh 可能在读完 stdin 之前就关闭（认证失败时很常见），
 * 不处理会把一个异步错误抛到进程级。
 */
export async function probeGpuUsage(configPath: string, alias: string): Promise<GpuUsageSnapshot | null> {
  return new Promise((resolve) => {
    const child = execFile(
      'ssh',
      ['-T', '-o', 'ClearAllForwardings=yes', '-F', configPath, alias, '/usr/bin/python3', '-I', '-'],
      { encoding: 'utf8', timeout: 16_000, maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? null : parseGpuUsageOutput(stdout)),
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(USAGE_SCRIPT)
  })
}

/**
 * 解析脚本输出（**纯函数**，离线可测）。
 *
 * 规则：数字必须在合法区间；内存必须 `0 ≤ used ≤ total` 且 `total > 0`；
 * 重复的 GPU index 以**后出现**的为准；三项全空 → `null`（"整份读不到"）。
 */
export function parseGpuUsageOutput(stdout: string): GpuUsageSnapshot | null {
  let raw: unknown
  try {
    raw = JSON.parse(stdout)
  } catch {
    return null
  }
  const snapshot = record(raw)
  if (!snapshot) return null
  const cpuPercent = percent(snapshot.cpuPercent)
  const memory = memoryUsage(snapshot.memory)
  const gpus = new Map<number, GpuUsageSnapshot['gpus'][number]>()
  for (const item of Array.isArray(snapshot.gpus) ? snapshot.gpus : []) {
    const gpu = record(item)
    const index = gpu?.index
    if (!gpu || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) continue
    gpus.set(index, {
      index,
      utilizationPercent: percent(gpu.utilizationPercent),
      memory: memoryUsage(gpu.memory),
    })
  }
  if (
    cpuPercent === null &&
    !memory &&
    ![...gpus.values()].some((gpu) => gpu.utilizationPercent !== null || gpu.memory)
  ) {
    return null
  }
  return { cpuPercent, memory, gpus: [...gpus.values()] }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function percent(value: unknown): number | null {
  return typeof value === 'number' && value >= 0 && value <= 100 ? value : null
}

function memoryUsage(value: unknown): GpuUsageMemory | null {
  const memory = record(value)
  const usedMiB = memory?.usedMiB
  const totalMiB = memory?.totalMiB
  if (
    typeof usedMiB !== 'number' ||
    typeof totalMiB !== 'number' ||
    !Number.isFinite(totalMiB) ||
    totalMiB <= 0 ||
    usedMiB < 0 ||
    !(usedMiB <= totalMiB)
  ) {
    return null
  }
  return { usedMiB, totalMiB }
}
