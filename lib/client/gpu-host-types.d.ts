/**
 * GPU 主机的**共享类型**（宿主 `src/gpu.ts` 与浏览器 `gpu-panel.tsx` 各取所需）。
 *
 * 只放类型、不放运行时代码：宿主侧对本文件只做 `import type`（`tsconfig.json` 把
 * `src/client` 排除在编译之外，type-only 引用不会产生 emit），浏览器侧由
 * `tsconfig.client.json` 单独 emit 到 `lib/client/`，esbuild 打包时类型被擦除。
 *
 * 字段与 `ConvFusion-server/app/schemas/gpu.py` 一一对应（snake_case → camelCase 在
 * `server-client.ts` 的解析里完成，**界面不接触服务器原始字段名**）。
 */
/** 账号视角的 Tailscale 共享状态（服务器白名单；未知值在解析时归为 `unavailable`）。 */
export type GpuNetworkAccess = 'existing' | 'pending' | 'accepted' | 'account-mismatch' | 'unavailable' | 'preparing';
/** Docker 实验环境（服务器 `GPUWorkspaceView`）。 */
export interface GpuWorkspace {
    id: string;
    status: 'requested' | 'ready';
    /** 服务器登记的密钥指纹（`SHA256:…`）—— 本机用它判断"是不是我这把密钥" */
    keyFingerprint: string;
    /** `ready` 才有 SSH 端口（1024–65535）。 */
    sshPort: number | null;
    /** `ready` 才有主机公钥（`ssh-ed25519 …`），写进 known_hosts 做 pin。 */
    hostPublicKey: string | null;
}
/** 一台已分配的 GPU 主机（服务器 `AssignedGPUHostView`）。 */
export interface AssignedGpuHost {
    id: string;
    name: string;
    tailscaleIp: string;
    tailscaleDnsName: string | null;
    sshPort: number;
    sshUsername: string;
    gpuModel: string | null;
    gpuCount: number | null;
    networkAccess: GpuNetworkAccess;
    /**
     * ⚠️ **键是否存在**比值更重要：缺这个键 = 旧服务器（不支持 Docker 实验环境），
     * 值为 `null` = 新服务器、尚未申请。两者在界面上的说法完全不同。
     */
    workspace?: GpuWorkspace | null;
}
/** 面板 / 工具看到的摘要（`workspace` 已折算成状态，私钥信息不出现）。 */
export interface GpuWorkspaceSummary {
    id: string;
    name: string;
    gpuModel: string | null;
    gpuCount: number | null;
    tailscaleIp: string;
    tailscaleDnsName: string | null;
    sshUsername: string;
    sshPort: number;
    networkAccess: GpuNetworkAccess;
    workspaceStatus: 'unsupported' | 'unrequested' | 'requested' | 'ready';
    /** 本机是否存在与服务器指纹一致的密钥（false = 换过机器 / 没申请过）。 */
    localIdentity: boolean;
}
/** 一次可执行连接（宿主已写好 ssh-config；**不含私钥**）。 */
export interface GpuConnection {
    hostId: string;
    hostName: string;
    /** 固定别名 `convfusion-gpu-<workspaceId>`（写进 ssh-config 的 `Host`）。 */
    alias: string;
    /** `ssh-config` 的绝对路径（给用户看 / 给工具用）。 */
    configPath: string;
    /** 容器里的实验目录（服务器固定 `/workspace`）。 */
    remoteWorkspace: string;
    /** 直接可执行：`['ssh', '-F', configPath, alias]`。 */
    sshArgv: readonly string[];
    /** 给用户复制的一行命令（路径已按平台加引号）。 */
    command: string;
}
/** 一次申请的产物（只回执"已登记"，不回传任何密钥）。 */
export interface GpuRequestReceipt {
    requested: true;
}
/** GPU 占用（服务器 `GPUActivityView`；查不到时如实给 `unknown`）。 */
export type GpuActivity = 'busy' | 'idle' | 'unknown';
/** 一条内存读数（MiB）。 */
export interface GpuUsageMemory {
    usedMiB: number;
    totalMiB: number;
}
/**
 * 从 Docker 实验环境内部读到的一份资源快照。
 *
 * ⚠️ 每一项都可能是 `null`（读不到 ≠ 0）：容器里没有 `nvidia-smi`、权限不允许、
 * 或 `/proc` 不可用时，界面必须显示「不可用」而不是画一个 0。
 */
export interface GpuUsageSnapshot {
    cpuPercent: number | null;
    memory: GpuUsageMemory | null;
    gpus: Array<{
        index: number;
        utilizationPercent: number | null;
        memory: GpuUsageMemory | null;
    }>;
}
