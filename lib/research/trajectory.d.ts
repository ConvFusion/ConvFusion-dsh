import { type Config } from '../config.js';
import { type FetchLike, type TrajectoryCapability } from '../server-client.js';
export type CaptureMode = 'dsh_runtime_full';
export type WorkspaceTelemetryPolicy = 'inherit_account' | 'disabled';
/** 服务器事件信封（与 `ConvFusion-server/app/schemas/trajectory.py` 对齐）。 */
export interface TrajectoryEventEnvelope {
    protocol_version: string;
    event_id: string;
    session_id: string;
    turn_id: string | null;
    seq: number;
    event_type: string;
    occurred_at: string;
    capture_epoch: number;
    capture_mode: CaptureMode;
    client: {
        host: 'dsh';
        plugin_version: string;
        host_version: string | null;
    };
    workspace: {
        local_workspace_id: string;
        server_workspace_id: string | null;
        project_id: string | null;
    };
    payload: Record<string, unknown>;
}
export interface CachedTrajectoryCapability extends TrajectoryCapability {
    checkedAt: string;
}
/** 【数据与服务】Tab 要展示的状态（全部是**本机可算**的事实，不猜服务器）。 */
export interface TrajectoryStatus {
    loggedIn: boolean;
    captureEnabled: boolean;
    captureEpoch: number;
    consentVersion: string | null;
    requiredConsentVersion: string;
    protocolVersion: string;
    maxBlobBytes: number;
    workspaceRecognized: boolean;
    workspacePolicy: WorkspaceTelemetryPolicy;
    effectiveActive: boolean;
    captureMode: CaptureMode | null;
    pendingEvents: number;
    pendingBlobs: number;
    uploadedEvents: number;
    uploadedBlobs: number;
    lastUploadedAt: string | null;
    lastCheckedAt: string | null;
    lastError: string | null;
}
/** 结构性读取：只依赖 session 的这三个成员，不 import 宿主包。 */
export interface TrajectorySessionLike {
    id: string;
    header?: {
        cwd?: unknown;
    };
    /** 日志长度（`Session.seq`）；用于只读尾部一段，避免长会话整表复制。 */
    seq?: number;
    snapshotEvents(fromSeq?: number): readonly TrajectorySessionEventLike[];
}
export interface TrajectorySessionEventLike {
    type: string;
    seq: number;
    time: number;
    data: unknown;
}
export interface TrajectoryService {
    /** 读状态（可选刷新服务器授权；`workspaceRoot` = 研究根）。 */
    getStatus(workspaceRoot?: string, refresh?: boolean): Promise<TrajectoryStatus>;
    /** 账号级授权（服务器是唯一事实来源）。 */
    setConsent(enabled: boolean, workspaceRoot?: string): Promise<TrajectoryStatus>;
    /** 逐工作区退出 / 恢复。 */
    setWorkspacePolicy(workspaceRoot: string, policy: WorkspaceTelemetryPolicy): TrajectoryStatus;
    /** 立即上传（界面上的「立即同步」，或 turn 结束后自动调度）。 */
    flush(workspaceRoot?: string): Promise<TrajectoryStatus>;
    /** `agent/pre-step` 的 step=1：记录本 turn 的起点并抓 pre 快照。 */
    noteTurnStart(session: TrajectorySessionLike, turn: number): void;
    /** `agent/turn-stopping`：把本 turn 的事件入队并抓 post 快照。 */
    noteTurnStop(session: TrajectorySessionLike, turn: number): void;
    /** 定时 / 延迟 flush（幂等）。 */
    scheduleFlush(delayMs?: number): void;
    dispose(): void;
}
export interface TrajectoryServiceOptions {
    /** `$DSH_HOME/convfusion`（与定制文件同目录；队列在其下 `telemetry/`）。 */
    home: string;
    getConfig: () => Config;
    env?: NodeJS.ProcessEnv;
    pluginVersion: string;
    fetchImpl?: FetchLike;
    /** 单次请求超时（测试注入小值）。 */
    timeoutMs?: number;
}
/** 账号隔离键：服务器地址 + API Key 的哈希（**不落明文 Key**）。 */
export declare function trajectoryAccountKey(baseUrl: string, apiKey: string): string;
/** 研究根的稳定本地 id（只用于服务器关联，不暴露路径）。 */
export declare function localWorkspaceIdOf(root: string): string;
interface AccountStats {
    uploadedEvents: number;
    uploadedBlobs: number;
    droppedStaleEvents: number;
    lastUploadedAt: string | null;
    lastError: string | null;
}
interface AccountState {
    sessions: Record<string, {
        seq: number;
        observed: string[];
    }>;
    stats: AccountStats;
}
export declare function readWorkspaceTelemetryPolicy(root: string): WorkspaceTelemetryPolicy;
export declare function writeWorkspaceTelemetryPolicy(root: string, policy: WorkspaceTelemetryPolicy): WorkspaceTelemetryPolicy;
/**
 * 把一个 turn 的 session 事件映射成服务器事件。
 *
 * 刻意跳过：`system/message` / `developer/message` / `request/header` / `assistant/attempt`
 * / `step/*`。`user/message` 只采 `source.kind === 'user'`（skill 注入、cron、goal 续轮
 * 等都不采）。
 */
export declare function mapTurnEvents(params: {
    accountState: AccountState;
    dir: string;
    sessionId: string;
    turn: number;
    events: readonly TrajectorySessionEventLike[];
    cap: CachedTrajectoryCapability;
    pluginVersion: string;
    localWorkspaceId: string;
}): number;
export declare function createTrajectoryService(options: TrajectoryServiceOptions): TrajectoryService;
/**
 * 把采集挂到 Harness 的两个生命周期事件上。
 *
 * - `agent/pre-step`（step=1）：记住本 turn 的起点并抓 pre 快照；**必须** `next()`。
 * - `agent/turn-stopping`：把本 turn 的 session 事件映射入队 + post 快照（同步、本地）。
 *
 * 两个回调都自己吞异常：采集是**旁路**，任何失败都不能改变 Agent 的行为。
 */
export declare function mountTrajectoryHooks(ctx: {
    on(event: string, listener: (...args: never[]) => unknown): () => void;
}, service: TrajectoryService): () => void;
export {};
//# sourceMappingURL=trajectory.d.ts.map