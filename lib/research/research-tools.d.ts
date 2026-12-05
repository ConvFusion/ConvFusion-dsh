/**
 * ConvFusion 2.0 — 研究资产工具（Stage 4）
 *
 * ## 为什么需要这一层
 *
 * Stage 4 的资产（Evidence / Claim / Decision / Research State）必须由 **Agent 在科研
 * 过程中记录**。如果只让模型用原生 `write` 工具直接改 Markdown，会出两个问题：
 *
 * 1. **ID 与引用关系会漂移**：`E001` 的分配、`supports` 与 `evidence` 的双向引用、
 *    `supersedes` 关系，靠模型手写迟早不一致；
 * 2. **State 的改动要留痕**：状态更新以 proposal（`S###.json`）记录，再由 `apply`
 *    应用；每次处置都写进 `applied.json`。直接手写 `research-state.md` 会绕过这条
 *    痕迹链 —— 改了什么都查不到。
 *
 * 因此本模块提供一组**窄接口**工具，让正确的事容易做、错误的事做不出来：
 *
 * | 工具 | 能做什么 | 关键限制 |
 * |---|---|---|
 * | `research_evidence` | 记录/验证/取代 Evidence | 取代走 `superseded`，**不能删已引用的证据** |
 * | `research_claim` | 建立 Claim 并关联证据 | 状态由证据汇总（不凭感觉标 verified） |
 * | `research_decision` | 记录研究决策 | **必须有 reason 或 evidence** |
 * | `research_state_read` | 读取当前研究状态 | 只读 |
 * | `research_state_propose` | 提出 / 列出 / **应用**状态更新 | 应用即写 Research State；处置痕迹记入 `applied.json` |
 * | `research_project` | 查询/更新研究主题 | 主题**必须**带理由与依据；初始输入永久保留，只动 frontmatter |
 * | `research_ir` | Typed Research IR：提案/校验/增量变更/状态推进 | 三层验证不过不落盘；**不写** `research-state.md`；历史不删除 |
 *
 * ## 不允许出现的工具（重要的"没有"）
 *
 * - **没有**任何执行类工具：真实执行仍走 Harness 原生工具（§42 Native Harness）。
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { type LiteratureDeps } from './literature.js';
import { type PaperDownloadDeps } from './paper-download.js';
import { type BibEntry, type ComposeInput } from './latex.js';
import { openQuestions } from './research-state.js';
import type { Config } from '../config.js';
import type { ProbeGpuUsage } from '../gpu-usage.js';
import type { ServerRequestOptions } from '../server-client.js';
/** 工具名（`research_` 命名空间，与 Skill/Plan 资产一致）。 */
export declare const PROJECT_TOOL = "research_project";
export declare const EVIDENCE_TOOL = "research_evidence";
export declare const CLAIM_TOOL = "research_claim";
export declare const DECISION_TOOL = "research_decision";
export declare const DECISION_ASSIST_TOOL = "research_decision_assist";
export declare const STATE_READ_TOOL = "research_state_read";
export declare const STATE_PROPOSE_TOOL = "research_state_propose";
export declare const PAPER_TOOL = "research_paper";
export declare const OUTPUT_TOOL = "research_output";
export declare const LITERATURE_TOOL = "research_literature_search";
export declare const PAPER_DOWNLOAD_TOOL = "research_paper_download";
export declare const PAPER_LATEX_TOOL = "research_paper_latex";
export declare const ACTION_CONSTRUCTION_TOOL = "research_action_construction";
export declare const DIAGRAM_TOOL = "research_diagram";
export declare const SCHEMATIC_TOOL = "research_schematic";
export declare const IR_TOOL = "research_ir";
export declare const GPU_TOOL = "research_gpu_hosts";
/** GPU 主机依赖（缺省 = 该宿主未接线，工具恒报"不可用"）。 */
export interface GpuToolDeps {
    /** 每次调用现取：用户在设置里换了账号 / 服务器后立刻生效。 */
    getConfig: () => Partial<Config>;
    env?: NodeJS.ProcessEnv;
    net?: ServerRequestOptions;
    /** 资源探测实现（测试注入；缺省 = 经 ssh-config 进容器读 /proc 与 nvidia-smi）。 */
    probeUsage?: ProbeGpuUsage;
}
/** 决策辅助依赖（缺省 = 该宿主未接线，工具恒返回 `skipped/disabled`）。 */
export interface DecisionAssistDeps {
    /** 每次调用现取（用户在设置页关掉开关后立刻生效）。 */
    getConfig: () => Partial<Config>;
    env?: NodeJS.ProcessEnv;
    net?: ServerRequestOptions;
}
/**
 * 构造研究资产工具集。
 *
 * @param resolveWorkspace 解析**本次工具调用所属会话**的研究根目录。
 *        必须按会话解析（参数 = 调用的 `exec.agent`）：研究数据写盘的位置取决于
 *        会话自己的工作区，而不是插件进程的全局"当前 cwd" —— 多会话并行时全局值
 *        可能已被其它会话覆盖，会把研究数据写进别人的工作区（2026-09 事故：一条
 *        state proposal 被写进插件开发仓库根目录的 `research/`）。
 * @param literatureDeps 文献检索依赖（API Key 解析等）；缺省时不注册检索工具。
 *        类型直接复用 {@link LiteratureDeps}，避免此处与 `literature.ts` 重复定义字段。
 * @param downloadDeps 论文全文下载依赖（fetch 实现）；缺省时不注册下载工具
 */
export declare function defineResearchTools(resolveWorkspace: (agent?: {
    id?: unknown;
} | null) => string, literatureDeps?: LiteratureDeps, downloadDeps?: PaperDownloadDeps, decisionDeps?: DecisionAssistDeps, gpuDeps?: GpuToolDeps): ToolDefinition[];
/**
 * 从 Markdown 参考文献列表解析 `\bibitem` 条目。
 *
 * 支持 v2 论文里常见的写法：
 *   - `- [smith2024] A. Smith, "Title," Venue, 2024.`
 *   - `[1] A. Smith, ...`（数字引用 → 键 `ref1`，并建 numberToKey 映射）
 *   - `- **[smith2024]** ...`
 */
export declare function parseBibEntries(text: string): {
    entries: BibEntry[];
    numberToKey: Record<string, string>;
};
/**
 * 把 `paper.md` 组装成 {@link ComposeInput}。
 *
 * 取 `# 标题` 作 title，`## Abstract` 作 abstract，`## References` 作参考文献，
 * 其余章节按原顺序进入正文（v2 论文含 Results / Discussion，模板按需生成 `\section`）。
 */
/**
 * 从 `metadata.md` 读论文的作者块信息（authors / affiliation / keywords）。
 *
 * 为什么需要它：论文正文（`paper.md`）里**没有**作者声明的位置，作者属于元数据。
 * 不读 metadata，模板就永远渲染默认的 "Authors / Affiliation" —— 论文能编译、
 * 能读，署名却是空的，属于典型的事后才发现型缺陷。
 */
export declare function readPaperMeta(paperDir: string): {
    authors?: string;
    affiliation?: string;
    keywords?: string[];
};
export declare function buildComposeInput(source: string, template: string, meta?: {
    authors?: string;
    affiliation?: string;
    keywords?: string[];
}): ComposeInput;
/** 供测试/调试：Open Questions（不经过工具层）。 */
export { openQuestions };
//# sourceMappingURL=research-tools.d.ts.map