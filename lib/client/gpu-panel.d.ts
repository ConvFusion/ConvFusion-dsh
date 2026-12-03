/**
 * ConvFusion 2.0 — 会话 Tab「GPU 主机」的正文
 *
 * ```text
 * 对话 | 轨迹 | 研究进展（19） | 科V社区（20） | GPU 主机（21）
 * ```
 *
 * ## 这一页解决什么
 *
 * 账号在 ConvFusion.com 上被分配了 GPU 主机；实验跑在这台主机的 **Docker 实验环境**里。
 * 用户需要看见三件事、并能做两个动作：
 *
 * ```text
 * 看见：分到了哪几台（型号/数量）、Tailscale 共享到哪一步、Docker 环境开没开
 * 动作：申请 Docker 实验环境（本机生成密钥，只把公钥交给服务器）
 *       拿到一条可执行的 SSH 命令（或直接把"用这台跑实验"填进对话）
 * ```
 *
 * ## 三条边界
 *
 * 1. **私钥不出本机**：页面只拿摘要与命令；密钥、ssh-config、known_hosts 全在宿主
 *    （`src/gpu.ts`）。这里**没有**任何网络请求，数据面只走宿主已有的 `/dsh-convfusion` RPC。
 * 2. **不发明状态**：`signed-out` / `unsupported` / `error` 必须分开说，
 *    空列表就说空列表 —— 不把"没登录"显示成"没有主机"。
 * 3. **推荐路径是对话**：手动 SSH 是次要入口（codex 的同一结论：尽量让 Agent 连接，
 *    用户不要手抄 IP/端口）。所以 DSH 指引默认展开、SSH 命令默认折叠。
 *
 * ## 为什么自己给滚动与列宽
 *
 * `conversation.view` 的容器是 `flex: 1; min-height: 0`、**没有 overflow**，外层
 * `.centerCol` 还是 `overflow: hidden`；不自己给滚动，长内容会被裁掉。列宽沿用
 * 「研究进展 / 科V社区」的固定居中列（880px），不用对话那条可拖拽宽度。
 */
import type { GpuWorkspaceSummary } from './gpu-host-types.js';
import type { Translate } from './i18n/index.js';
import type { SettingsSend } from './settings.js';
/** 主机的网络共享是否已经可用（只有这两种状态能连）。 */
export declare function networkReady(host: Pick<GpuWorkspaceSummary, 'networkAccess'>): boolean;
/** 这台主机现在能不能直接用（环境开通 + 本机有匹配密钥 + 网络可用）。 */
export declare function canUseHost(host: GpuWorkspaceSummary): boolean;
/** GPU 规格文案（`A100 × 4`；缺型号只有数量时只写数量；都缺则不显示）。 */
export declare function gpuSpecText(host: Pick<GpuWorkspaceSummary, 'gpuModel' | 'gpuCount'>): string | null;
export interface GpuHostsPanelProps {
    send: SettingsSend;
    t: Translate;
    /** 有输入框通道时，示例提示词可以**填进对话**（只填不发）。 */
    onUsePrompt?: ((text: string) => void) | undefined;
    /** 输入框是否为空（非空时不覆盖用户正在写的内容）。 */
    draftEmpty?: boolean | undefined;
    /**
     * 外框已经写了标题时（右上角浮层 / 设置页 Tab）传 true：只留刷新按钮，
     * 不在同一个面板里重复两遍「GPU 主机」。
     */
    hideTitle?: boolean | undefined;
    /** 复制实现（测试注入；缺省 = `./clipboard.js`）。 */
    copyToClipboard?: ((text: string) => Promise<boolean>) | undefined;
}
export declare function GpuHostsPanel({ send, t, onUsePrompt, draftEmpty, hideTitle, copyToClipboard, }: GpuHostsPanelProps): JSX.Element;
