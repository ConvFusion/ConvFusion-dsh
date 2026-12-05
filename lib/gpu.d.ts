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
import { type ProbeGpuUsage } from './gpu-usage.js';
import { type Config } from './config.js';
import { type ServerRequestOptions } from './server-client.js';
/** 覆盖身份目录的环境变量（测试与多机共用一份密钥时用）。 */
export declare const GPU_SSH_HOME_ENV = "CONVFUSION_GPU_SSH_HOME";
/** 容器里的实验目录（服务器侧的固定约定）。 */
export declare const GPU_REMOTE_WORKSPACE = "/workspace";
/** 四个动作（与设置页 / 工具参数同名）。 */
export type GpuAction = 'list' | 'request' | 'connection' | 'activity' | 'usage';
/** `gpuWorkspaceAccess` 的返回：成功带值，失败带**可展示的**错误码与中文。 */
export type GpuAccessResult<T = unknown> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: {
        code: string;
        message: string;
    };
};
/**
 * 读一版 GPU 访问视图 / 执行一次 GPU 准备动作。
 *
 * @param config 当前配置（**含凭据**；只在本函数内使用，绝不进入返回值）
 * @param env    进程环境（`CONVFUSION_GPU_SSH_HOME` 与服务器地址覆盖都从这里读）
 * @param options 网络依赖（`fetchImpl` / 超时；测试注入用）
 * @param action list | request | connection | activity
 * @param hostId `request` / `connection` / `activity` 必填（UUID）
 */
export declare function gpuWorkspaceAccess(config: Partial<Config>, env: NodeJS.ProcessEnv, options: ServerRequestOptions & {
    probeUsage?: ProbeGpuUsage;
}, action: GpuAction, hostId?: string): Promise<GpuAccessResult>;
/**
 * 本机身份目录（**服务器 + 账号**联合哈希）。
 *
 * 用账号 id 而不是 API Key：Key 会轮换，换 Key 不该换目录（否则每次换 Key 都要重新申请）。
 */
export declare function identityDirectory(env: NodeJS.ProcessEnv, base: string, accountId: string): string;
/** 目录名用的短哈希（24 位十六进制）。 */
export declare function stateKey(value: string): string;
//# sourceMappingURL=gpu.d.ts.map