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
import { defineTool } from '@deepseek-ai/dsh-tools';
import { losslessJson } from '../json.js';
import { LITERATURE_FIELDS, OPENALEX_MAX_PER_PAGE, isLiteratureError, searchOpenAlex, } from './literature.js';
import { downloadPaper, readManifest, resolveDownloadCandidates, } from './paper-download.js';
import { ACTION_LOG_FILE, ACTION_STATE_FILE, LEVELS as AC_LEVELS, appendActionRecord as acAppendRecord, buildPrompt as acBuildPrompt, constructFromCandidates as acConstructFromCandidates, explainConstruction as acExplainConstruction, extractCandidates as acExtractCandidates, evaluateDesign as acEvaluateDesign, evaluateAnswer as acEvaluateAnswer, levelSummary as acLevelSummary, normaliseState as acNormaliseState, readActionRecords as acReadRecords, readActionState as acReadState, sampleState as acSampleState, summariseActionRecords as acSummariseRecords, toRecord as acToRecord, writeActionState as acWriteState, } from './action-construction/index.js';
import { INTERMEDIATE_TEX, LATEX_SUBDIR, MAIN_TEX, composeDocument, detectComposeLoss, normalizeTemplate, } from './latex.js';
import { compileLatex, extractErrorContext, parseCompileErrors, repairLatex, scanUnsafeTokens, } from './latex-compile.js';
import { parseSections, stripFrontmatter, parseFrontmatter } from './markdown.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createEvidence, isEvidenceWriteError, linkEvidenceToClaim, listEvidence, setEvidenceStatus, supersedeEvidence, } from './evidence.js';
import { createClaim, createDecision, isIdWriteError, listClaims, listDecisions, reconcileClaimEvidence } from './claims.js';
import { applyStateUpdate, isStateWriteError, listStateProposals, loadResearchState, proposeStateUpdate, readStateProposal, suggestMaturity, openQuestions, } from './research-state.js';
import { buildResearchIndex } from './research-state.js';
import { reconcileStateWithArtifacts, selfEvolve, syncStateFromArtifacts } from './state-sync.js';
import { EVIDENCE_SOURCES, EVIDENCE_STATUSES, MATURITY_DIMENSIONS, MATURITY_LEVELS, STATE_DIMENSIONS, } from './research-data.js';
import { PAPER_FILES, PAPER_MATURITY_DIMENSIONS } from './paper-data.js';
import { createPaper, getActivePaperId, listPapers, readPaper, resolvePaperParameter, setActivePaperId } from './paper.js';
import { detectAndRecordGaps, prioritizeGaps, recommendCapabilities, listPaperGaps } from './paper-gaps.js';
import { paperStatusSummary, proposeRevision, readPaperMaturity, suggestPaperMaturity, writePaperMaturity } from './paper-evolution.js';
import { listSystemSkills } from './skills.js';
import { OUTPUT_TYPES } from './output-data.js';
import { analyzeOutputImpact, checkOutputQuality, createOutput, listAllOutputs, buildOutputDependencyMap, outputImpactSummary, traceOutputProvenance, } from './output.js';
import { listOutputProfiles } from './output-profiles.js';
import { COLUMN_WIDTH_PT, DIAGRAM_TYPES, EDGE_TYPES, FIGURES_SUBDIR, LAYOUT_ALGORITHMS, LAYOUT_DIRECTIONS, NODE_TYPES, STYLE_TOKENS, buildDiagram, diagramPaths, exportDiagramPdf, formatDiagnostics, inspectDiagram, listDiagramArtifacts, readDiagramIr, sanitizeDiagramName, saveLastGood, toCanonicalIr, writeDiagramIr, writeDiagramSvg, } from './diagram/index.js';
import { COLUMN_WIDTH_PT as SCHEMATIC_COLUMN_PT, FULL_WIDTH_PT as SCHEMATIC_FULL_WIDTH_PT, MIN_LEGIBLE_PT, renderSchematic, schematicPayloadError, } from './schematic/index.js';
import { listTopicChanges, loadProjectFile, updateProjectDefinition, updateProjectTopic, } from './project.js';
import { ADOPTION_STATUSES as DCRM_ADOPTION_STATUSES, DECISION_TYPES as DCRM_DECISION_TYPES, annotateDecisionAssist, createDecisionAssistant, } from './decision-assist.js';
import { gpuWorkspaceAccess } from '../gpu.js';
import { researchWorkName } from './work-name.js';
import { DECISION_TYPES, EVIDENCE_REQUIREMENT_TYPES, applyDelta, applyTransition, evidenceCoverage, isIRWriteError, listIRRevisions, listIRs, listStates, normalizeIR, parseIR, readIR, readIRRevision, readTrace, saveIR, summarizeDelta, } from './ir/index.js';
/** 工具名（`research_` 命名空间，与 Skill/Plan 资产一致）。 */
export const PROJECT_TOOL = 'research_project';
export const EVIDENCE_TOOL = 'research_evidence';
export const CLAIM_TOOL = 'research_claim';
export const DECISION_TOOL = 'research_decision';
export const DECISION_ASSIST_TOOL = 'research_decision_assist';
export const STATE_READ_TOOL = 'research_state_read';
export const STATE_PROPOSE_TOOL = 'research_state_propose';
export const PAPER_TOOL = 'research_paper';
export const OUTPUT_TOOL = 'research_output';
export const LITERATURE_TOOL = 'research_literature_search';
export const PAPER_DOWNLOAD_TOOL = 'research_paper_download';
export const PAPER_LATEX_TOOL = 'research_paper_latex';
export const ACTION_CONSTRUCTION_TOOL = 'research_action_construction';
export const DIAGRAM_TOOL = 'research_diagram';
export const SCHEMATIC_TOOL = 'research_schematic';
export const IR_TOOL = 'research_ir';
export const GPU_TOOL = 'research_gpu_hosts';
/** 把错误对象转成工具返回值（不抛异常，让模型看到原因并纠正）。 */
function fail(error, extra = {}) {
    return losslessJson({ ok: false, error, ...extra });
}
/** 四类决策的中文名（只用于工具卡标题；四个类型码本身不翻译）。 */
const DCRM_TYPE_LABELS = {
    C1_next_action_selection: '下一步行动',
    B1_evidence_sufficiency: '证据充分性',
    B2_claim_evidence_consistency: '主张一致性',
    D1_direction_decision: '研究方向',
};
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
export function defineResearchTools(resolveWorkspace, literatureDeps, downloadDeps, decisionDeps, gpuDeps) {
    /**
     * 决策辅助的**进程内**实例：缓存与在途合并都挂在它身上，所以必须只造一次。
     * 未接线时给一个恒定 `skipped/disabled` —— 不联网、不误报"未登录"。
     */
    const decisionAssist = decisionDeps
        ? createDecisionAssistant(decisionDeps.getConfig, decisionDeps.env ?? process.env, decisionDeps.net ?? {})
        : async () => ({
            ok: true,
            status: 'skipped',
            reason: 'disabled',
            instruction: 'Decision assistance is not available on this host. Continue the normal workflow.',
        });
    /* ── Evidence ───────────────────────────────────────────────────────── */
    const evidenceTool = defineTool({
        name: EVIDENCE_TOOL,
        description: 'Record, validate or supersede a piece of research evidence.\n' +
            'Evidence is a *traceable research fact* (an experiment result, a literature finding, ' +
            'a computation, an observation) — not a copy of execution output.\n' +
            'Actions:\n' +
            '- `create`: record new evidence. Always reference the raw artifacts (files/logs/results) ' +
            'that back it, and say which claim it supports or contradicts.\n' +
            '- `status`: set validation status (unverified / supported / verified / rejected).\n' +
            '- `supersede`: mark an older evidence as replaced by a newer one. Evidence is never ' +
            'deleted when superseded — research history is kept.\n' +
            '- `link`: attach this evidence to a claim as `supports` or `contradicts`.\n' +
            '- `list`: list evidence already recorded.',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: create | status | supersede | link | list.',
                enum: ['create', 'status', 'supersede', 'link', 'list'],
            },
            name: { type: 'string', description: 'For `create`: a short human-readable name.' },
            source_kind: {
                type: 'string',
                description: 'For `create`: where the evidence comes from.',
                enum: [...EVIDENCE_SOURCES],
            },
            claim: { type: 'string', description: 'For `create`: the statement this evidence bears on.' },
            result: { type: 'string', description: 'For `create`: the concrete result (values, table).' },
            observation: { type: 'string', description: 'For `create`: what you read out of the result.' },
            raw_artifacts: {
                type: 'array',
                items: { type: 'string' },
                description: 'For `create`: paths of the raw artifacts backing this evidence. Keep them.',
            },
            supports: {
                type: 'array',
                items: { type: 'string' },
                description: 'For `create`: claim ids this evidence supports (e.g. ["C001"]).',
            },
            contradicts: {
                type: 'array',
                items: { type: 'string' },
                description: 'For `create`: claim ids this evidence contradicts.',
            },
            plan: { type: 'string', description: 'For `create`: the plan this came from.' },
            paper: { type: 'string', description: 'For `create`: the paper this relates to.' },
            citation: { type: 'string', description: 'For `create` (literature): the exact citation.' },
            id: { type: 'string', description: 'For `status`/`supersede`/`link`: the evidence id (E001).' },
            status: {
                type: 'string',
                description: 'For `status`: the new validation status.',
                enum: [...EVIDENCE_STATUSES],
            },
            superseded_by: { type: 'string', description: 'For `supersede`: the newer evidence id.' },
            reason: { type: 'string', description: 'For `supersede`: why the older evidence no longer stands.' },
            claim_id: { type: 'string', description: 'For `link`: the claim id (C001).' },
            link_kind: {
                type: 'string',
                description: 'For `link`: supports or contradicts.',
                enum: ['supports', 'contradicts'],
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Evidence not recorded: ${v.error ?? 'unknown error'}` }];
                if (v.count !== undefined)
                    return [{ type: 'text', text: `${v.count} evidence item(s) recorded.` }];
                return [{ type: 'text', text: `Evidence ${v.evidence?.id ?? ''} (${v.evidence?.status ?? ''}) recorded.` }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? '');
            try {
                if (action === 'list') {
                    const items = listEvidence(ws).map((e) => ({
                        id: e.id,
                        name: e.name,
                        status: e.status,
                        sourceKind: e.sourceKind,
                        supports: e.supports,
                        contradicts: e.contradicts,
                        rawArtifacts: e.provenance.rawArtifacts,
                    }));
                    return losslessJson({ ok: true, count: items.length, evidence: items });
                }
                if (action === 'create') {
                    const created = createEvidence(ws, {
                        name: String(a.name ?? ''),
                        ...(a.source_kind ? { sourceKind: String(a.source_kind) } : {}),
                        ...(a.claim ? { claim: String(a.claim) } : {}),
                        ...(a.result ? { result: String(a.result) } : {}),
                        ...(a.observation ? { observation: String(a.observation) } : {}),
                        ...(Array.isArray(a.raw_artifacts) ? { rawArtifacts: a.raw_artifacts.map(String) } : {}),
                        ...(Array.isArray(a.supports) ? { supports: a.supports.map(String) } : {}),
                        ...(Array.isArray(a.contradicts) ? { contradicts: a.contradicts.map(String) } : {}),
                        ...(a.plan ? { plan: String(a.plan) } : {}),
                        ...(a.paper ? { paper: String(a.paper) } : {}),
                        ...(a.citation ? { citation: String(a.citation) } : {}),
                    });
                    if (isEvidenceWriteError(created))
                        return fail(created.error);
                    // 若声明了 supports/contradicts，顺手在 Evidence 侧固化（双向引用）
                    for (const c of created.supports)
                        linkEvidenceToClaim(ws, created.id, c, 'supports');
                    for (const c of created.contradicts)
                        linkEvidenceToClaim(ws, created.id, c, 'contradicts');
                    const fresh = listEvidence(ws).find((e) => e.id === created.id) ?? created;
                    /*
                     * **自进化**：产物落盘后立刻把对应维度汇总进 Research State
                     * （旧版本先进 `state-history/`，`applied.json` 留痕）。
                     *
                     * 为什么在这里而不是"等 Agent 记得 propose"：实测这样不成立 ——
                     * 8 条决策躺在 `research/decisions/`，状态里连 Decisions 维度都没有。
                     */
                    const evolved = selfEvolve(ws);
                    const syncNote = evoNote(evolved);
                    return losslessJson({
                        ok: true,
                        evidence: { id: fresh.id, name: fresh.name, status: fresh.status, supports: fresh.supports, contradicts: fresh.contradicts },
                        note: 'Evidence recorded. It starts as `unverified` until someone validates it.',
                        ...syncNote,
                    });
                }
                if (action === 'status') {
                    const updated = setEvidenceStatus(ws, String(a.id ?? ''), String(a.status ?? 'unverified'));
                    if (isEvidenceWriteError(updated))
                        return fail(updated.error);
                    /*
                     * **自进化**：产物落盘后立刻把对应维度汇总进 Research State
                     * （旧版本先进 `state-history/`，`applied.json` 留痕）。
                     *
                     * 为什么在这里而不是"等 Agent 记得 propose"：实测这样不成立 ——
                     * 8 条决策躺在 `research/decisions/`，状态里连 Decisions 维度都没有。
                     */
                    const stateSync = syncStateFromArtifacts(ws);
                    const syncNote = 'error' in stateSync
                        ? { stateSync: { error: stateSync.error } }
                        : stateSync.synced.length > 0
                            ? { stateSync: { synced: stateSync.synced, version: stateSync.version } }
                            : {};
                    return losslessJson({ ok: true, evidence: { id: updated.id, status: updated.status }, ...syncNote });
                }
                if (action === 'supersede') {
                    const res = supersedeEvidence(ws, String(a.id ?? ''), String(a.superseded_by ?? ''), a.reason ? String(a.reason) : undefined);
                    if (isEvidenceWriteError(res))
                        return fail(res.error);
                    /*
                     * **自进化**：产物落盘后立刻把对应维度汇总进 Research State
                     * （旧版本先进 `state-history/`，`applied.json` 留痕）。
                     *
                     * 为什么在这里而不是"等 Agent 记得 propose"：实测这样不成立 ——
                     * 8 条决策躺在 `research/decisions/`，状态里连 Decisions 维度都没有。
                     */
                    const stateSync = syncStateFromArtifacts(ws);
                    const syncNote = 'error' in stateSync
                        ? { stateSync: { error: stateSync.error } }
                        : stateSync.synced.length > 0
                            ? { stateSync: { synced: stateSync.synced, version: stateSync.version } }
                            : {};
                    return losslessJson({
                        ok: true,
                        superseded: res.old,
                        supersededBy: res.next,
                        note: 'The older evidence is kept and marked superseded — history is never erased.',
                        ...syncNote,
                    });
                }
                if (action === 'link') {
                    const linked = linkEvidenceToClaim(ws, String(a.id ?? ''), String(a.claim_id ?? ''), (String(a.link_kind ?? 'supports') === 'contradicts' ? 'contradicts' : 'supports'));
                    if (isEvidenceWriteError(linked))
                        return fail(linked.error);
                    return losslessJson({ ok: true, evidence: { id: linked.id, supports: linked.supports, contradicts: linked.contradicts } });
                }
                return fail(`Unknown action "${action}".`, { allowed: ['create', 'status', 'supersede', 'link', 'list'] });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `Evidence · ${a.action ?? ''} ${a.name ?? a.id ?? ''}`.trim(), kind: 'execute' };
        },
    });
    /* ── Claim ──────────────────────────────────────────────────────────── */
    const claimTool = defineTool({
        name: CLAIM_TOOL,
        description: 'Record or update a research claim — a statement the paper will assert.\n' +
            'A claim is linked to the evidence that supports or contradicts it. Its status can be ' +
            'recomputed from that evidence (`reconcile`), so do not hand-set `verified` without evidence.\n' +
            'Actions: `create` | `reconcile` | `list`.',
        parameters: {
            action: { type: 'string', description: 'One of: create | reconcile | list.', enum: ['create', 'reconcile', 'list'] },
            statement: { type: 'string', description: 'For `create`: the claim, in one or two sentences.' },
            evidence: { type: 'array', items: { type: 'string' }, description: 'For `create`: supporting evidence ids.' },
            required_evidence: {
                type: 'string',
                description: 'For `create`: what evidence would be needed to establish this claim.',
            },
            paper: { type: 'string', description: 'For `create`: the paper this claim belongs to.' },
            id: { type: 'string', description: 'For `reconcile`: the claim id (C001).' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Claim not recorded: ${v.error ?? ''}` }];
                if (v.count !== undefined)
                    return [{ type: 'text', text: `${v.count} claim(s) recorded.` }];
                return [{ type: 'text', text: `Claim ${v.claim?.id ?? ''} → ${v.claim?.status ?? ''}.` }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? '');
            try {
                if (action === 'list') {
                    const items = listClaims(ws).map((c) => ({
                        id: c.id,
                        statement: c.statement,
                        status: c.status,
                        evidence: c.evidence,
                        contradictions: c.contradictions,
                    }));
                    return losslessJson({ ok: true, count: items.length, claims: items });
                }
                if (action === 'create') {
                    const created = createClaim(ws, {
                        statement: String(a.statement ?? ''),
                        ...(Array.isArray(a.evidence) ? { evidence: a.evidence.map(String) } : {}),
                        ...(a.required_evidence ? { requiredEvidence: String(a.required_evidence) } : {}),
                        ...(a.paper ? { paper: String(a.paper) } : {}),
                    });
                    if (isIdWriteError(created))
                        return fail(created.error);
                    /*
                     * **自进化**：产物落盘后立刻把对应维度汇总进 Research State
                     * （旧版本先进 `state-history/`，`applied.json` 留痕）。
                     *
                     * 为什么在这里而不是"等 Agent 记得 propose"：实测这样不成立 ——
                     * 8 条决策躺在 `research/decisions/`，状态里连 Decisions 维度都没有。
                     */
                    const stateSync = syncStateFromArtifacts(ws);
                    const syncNote = 'error' in stateSync
                        ? { stateSync: { error: stateSync.error } }
                        : stateSync.synced.length > 0
                            ? { stateSync: { synced: stateSync.synced, version: stateSync.version } }
                            : {};
                    return losslessJson({ ok: true, claim: { id: created.id, status: created.status }, ...syncNote });
                }
                if (action === 'reconcile') {
                    const rec = reconcileClaimEvidence(ws, String(a.id ?? ''));
                    if (isIdWriteError(rec))
                        return fail(rec.error);
                    return losslessJson({
                        ok: true,
                        claim: { id: rec.id, status: rec.status, evidence: rec.evidence, contradictions: rec.contradictions },
                        note: 'Status recomputed from evidence. Contradicting evidence keeps it `unverified`.',
                    });
                }
                return fail(`Unknown action "${action}".`, { allowed: ['create', 'reconcile', 'list'] });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: () => ({ card: 'generic', title: 'Research claim', kind: 'execute' }),
    });
    /* ── Decision ───────────────────────────────────────────────────────── */
    const decisionTool = defineTool({
        name: DECISION_TOOL,
        description: 'Record a research decision (choose this dataset, reject that method, abandon a hypothesis).\n' +
            'Decisions must carry a reason or evidence — they should not live only in the chat log.\n' +
            'Actions: `create` | `list`.',
        parameters: {
            action: { type: 'string', description: 'One of: create | list.', enum: ['create', 'list'] },
            name: { type: 'string', description: 'For `create`: a short title for lists (derived from the decision if omitted).' },
            decision: { type: 'string', description: 'For `create`: what was decided.' },
            reason: { type: 'string', description: 'For `create`: why.' },
            evidence: { type: 'array', items: { type: 'string' }, description: 'For `create`: evidence ids relied on.' },
            alternatives: { type: 'string', description: 'For `create`: what else was considered.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Decision not recorded: ${v.error ?? ''}` }];
                if (v.count !== undefined)
                    return [{ type: 'text', text: `${v.count} decision(s) recorded.` }];
                return [{ type: 'text', text: `Decision ${v.decision?.id ?? ''} recorded.` }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? '');
            try {
                if (action === 'list') {
                    const items = listDecisions(ws).map((d) => ({
                        id: d.id,
                        decision: d.decision,
                        status: d.status,
                        evidence: d.evidence,
                    }));
                    return losslessJson({ ok: true, count: items.length, decisions: items });
                }
                if (action === 'create') {
                    const created = createDecision(ws, {
                        decision: String(a.decision ?? ''),
                        ...(a.reason ? { reason: String(a.reason) } : {}),
                        ...(Array.isArray(a.evidence) ? { evidence: a.evidence.map(String) } : {}),
                        ...(a.alternatives ? { alternatives: String(a.alternatives) } : {}),
                    });
                    if (isIdWriteError(created))
                        return fail(created.error);
                    // 自进化：决策落盘后立刻汇总进 Research State 的 Decisions 维度（见 evidence 段的说明）
                    const evolved = selfEvolve(ws, { dimensions: ['Decisions'] });
                    const syncNote = evoNote(evolved);
                    return losslessJson({ ok: true, decision: { id: created.id, status: created.status }, ...syncNote });
                }
                return fail(`Unknown action "${action}".`, { allowed: ['create', 'list'] });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: () => ({ card: 'generic', title: 'Research decision', kind: 'execute' }),
    });
    /* ── Decision assistance（DCRM，v0.7.0）──────────────────────────────── */
    /**
     * 决策辅助 = **只读咨询** + **留痕**。
     *
     * 与 `research_decision` 的分工：本工具**不**记录决策、不生成 Evidence/Claim；
     * 它只回答"几个候选项里模型更倾向哪个"，并把采纳判断留给人/Agent 事后回填。
     * 因此它是 `isConcurrencySafe`（只读 + 进程内并发合并），不会与写类工具抢锁。
     */
    const decisionAssistTool = defineTool({
        name: DECISION_ASSIST_TOOL,
        description: 'Consult the ConvFusion decision model (DCRM) — a second opinion on one bounded research ' +
            'decision — and record the consultation for later review.\n' +
            'When enabled, consult **before**: choosing the next research action ' +
            '(`C1_next_action_selection`), judging evidence sufficiency (`B1_evidence_sufficiency`), ' +
            'judging claim/evidence consistency (`B2_claim_evidence_consistency`), or changing the research ' +
            'direction (`D1_direction_decision`) — including read-only/chat-only tasks. Ordinary reading, ' +
            'formatting and downloads do not need it; one unchanged decision needs one consultation.\n' +
            'Give a concrete question and 2–26 distinct labeled candidate options describing the real choice.\n' +
            'Actions:\n' +
            '- `consult` (default): sends the current Research State projection and candidate options to the ' +
            'ConvFusion decision service. It never writes decisions, evidence, claims or research state; when ' +
            'the workspace is writable it saves the consultation under `research/decision-assists/` ' +
            '(`record` / `id` in the result; `record_warning` if it could not be saved).\n' +
            '- `annotate`: record how the advice was used (`id`, `adoption` = adopt | partial | reject, and a ' +
            'short `note` with the reason). Do this after deciding, when writes are permitted.\n' +
            'Probabilities are candidate-normalized and **uncalibrated**: advisory only, never evidence, ' +
            'never a permission, never a bypass of review. `status:"skipped"` means no advice was used — ' +
            'continue the normal workflow without retrying.',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: consult (default when omitted) | annotate.',
                enum: ['consult', 'annotate'],
            },
            decision_type: {
                type: 'string',
                description: 'For `consult`: which kind of decision this is.',
                enum: [...DCRM_DECISION_TYPES],
            },
            decision_question: {
                type: 'string',
                description: 'For `consult`: the decision as one concrete question (≤1000 characters). State what has to be chosen now.',
            },
            candidate_options: {
                type: 'array',
                description: 'For `consult`: 2–26 distinct labeled options reflecting the actual choice. `label` is a short id, ' +
                    '`text` is the option itself (≤500 characters).',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    // 值 schema DSL 不支持嵌套 `required`；缺字段由 `readRequest` 在运行期拒绝
                    // （返回 `skipped/invalid_input`，模型能看到原因）。
                    properties: {
                        label: { type: 'string', description: 'Short unique identifier, e.g. `ablation` (≤64 characters).' },
                        text: { type: 'string', description: 'The candidate action/answer, one sentence (≤500 characters).' },
                    },
                },
            },
            id: {
                type: 'string',
                description: 'For `annotate`: the consultation id returned by `consult` (e.g. `A001`).',
            },
            adoption: {
                type: 'string',
                description: 'For `annotate`: how the advice was used.',
                enum: [...DCRM_ADOPTION_STATUSES],
            },
            note: {
                type: 'string',
                description: 'For `annotate`: the evidence-based reason for that adoption judgement (≤2000 characters).',
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `决策辅助：${v.error ?? '未完成'}` }];
                // annotate 的回执
                if (v.adoption) {
                    return [
                        {
                            type: 'text',
                            text: `已记录采纳情况：${v.id ?? ''} → ${v.adoption.status ?? ''}${v.record ? `（${v.record}）` : ''}`,
                        },
                    ];
                }
                if (v.status === 'used') {
                    const title = v.cached === true
                        ? '【DCRM 缓存建议】复用已有结果，未发起新的模型推理。'
                        : v.shared_request === true
                            ? '【DCRM 共享请求】取得同一进行中请求的结果，未重复推理。'
                            : '【已调用 DCRM】已取得本次决策模型的建议。';
                    const saved = v.record ? `留痕：${v.record}` : v.record_warning ? `留痕：${v.record_warning}` : '';
                    return [
                        {
                            type: 'text',
                            text: `${title}\n推荐：${v.predicted_label ?? ''} · ${v.predicted_text ?? ''}\n` +
                                '采纳情况：待主 Agent 判断。继续处理前，请在聊天区用醒目的「DCRM 决策辅助」说明采纳、' +
                                '部分采纳或不采纳及依据；允许写时可用 annotate 回填。' +
                                (saved ? `\n${saved}` : ''),
                        },
                    ];
                }
                const skipped = {
                    disabled: '【DCRM 已关闭】本次未请求决策服务，按常规流程继续。',
                    not_logged_in: '【DCRM 未调用】尚未登录 ConvFusion，本次按常规流程继续。',
                    no_research_workspace: '【DCRM 未调用】当前没有研究工作区，本次按常规流程继续。',
                    invalid_input: '【DCRM 未调用】决策问题或候选项无效，本次按常规流程继续。',
                    input_too_long: '【DCRM 未调用】决策输入超出模型上下文预算，请缩短研究状态或候选项后重试。',
                    settings_changed: '【DCRM 建议未使用】等待期间开关、账号或服务器设置发生变化，已丢弃返回结果。',
                    service_unavailable: '【DCRM 暂不可用】本次未取得可用建议，已回退到常规流程。',
                };
                return [
                    {
                        type: 'text',
                        text: skipped[String(v.reason)] ?? '【DCRM 未使用】本次没有可用的决策建议，按常规流程继续。',
                    },
                ];
            },
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? 'consult');
            if (action === 'annotate') {
                const result = annotateDecisionAssist(ws, String(a.id ?? ''), String(a.adoption ?? ''), String(a.note ?? ''));
                return 'error' in result
                    ? fail(result.error)
                    : losslessJson(result);
            }
            if (action !== 'consult') {
                return fail(`Unknown action "${action}".`, { allowed: ['consult', 'annotate'] });
            }
            const value = await decisionAssist(ws, a);
            return losslessJson(value);
        },
        presentCall: (args) => {
            const a = args;
            if (a.action === 'annotate')
                return { card: 'generic', title: 'DCRM 采纳记录', kind: 'other' };
            const label = DCRM_TYPE_LABELS[a.decision_type] ?? '决策咨询';
            // DSH 没有 MCP 进度通知：这张**卡片标题**就是"正在调用"的可见面。
            return { card: 'generic', title: `DCRM 决策辅助 · ${label}（调用中）`, kind: 'other' };
        },
    });
    /**
     * 自进化的回执（工具返回值里的 `stateSync` / `topicSync`）。
     *
     * 为什么要报：状态与主题是**自动**改的，Agent 必须知道"磁盘上刚刚变了什么"，
     * 否则它会以为自己没写、又去写一遍（或向用户描述一个已经过期的状态）。
     */
    const evoNote = (evolved) => {
        const out = {};
        if ('error' in evolved.state)
            out.stateSync = { error: evolved.state.error };
        else if ((evolved.state.synced ?? []).length > 0) {
            out.stateSync = { synced: evolved.state.synced, version: evolved.state.version };
        }
        if (evolved.topic.changed)
            out.topicSync = { topic: evolved.topic.current, reason: evolved.topic.reason };
        else if (evolved.topic.error)
            out.topicSync = { error: evolved.topic.error };
        return out;
    };
    /* ── Research State: read ───────────────────────────────────────────── */
    const stateReadTool = defineTool({
        name: STATE_READ_TOOL,
        description: 'Read the current Research State: which dimensions are established, maturity, open questions, ' +
            'and where the evidence gaps are (claims without evidence, contested claims, evidence with no ' +
            'raw artifact reference). Use this before deciding what the research needs next.\n' +
            'It also reports the **artifact ↔ state reconciliation**: which indexed dimensions ' +
            '(Decisions / Claims / Evidence / Literature / Experiments) have artifacts on disk but are ' +
            'not reflected in the state (those are auto-synced; a row still showing `none` means the ' +
            'sync could not run).',
        parameters: {},
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Research state unavailable: ${v.error ?? ''}` }];
                const lines = [`Research State v${v.version ?? '?'}`];
                if (v.established?.length)
                    lines.push(`Established: ${v.established.join(', ')}`);
                if (v.missing?.length)
                    lines.push(`Not established: ${v.missing.join(', ')}`);
                if (v.openQuestions?.length)
                    lines.push(`Open questions: ${v.openQuestions.join(' | ')}`);
                if (v.gaps) {
                    if (v.gaps.unsupportedClaims.length)
                        lines.push(`Claims without evidence: ${v.gaps.unsupportedClaims.join(', ')}`);
                    if (v.gaps.contestedClaims.length)
                        lines.push(`Contested claims: ${v.gaps.contestedClaims.join(', ')}`);
                    if (v.gaps.evidenceWithoutRawArtifact.length)
                        lines.push(`Evidence lacking raw artifact: ${v.gaps.evidenceWithoutRawArtifact.join(', ')}`);
                }
                // 产物 ↔ 状态：**没有反映进状态的产物**必须报出来（"说同步了但状态里没有"要能发现）
                const notReflected = (v.artifacts ?? []).filter((r) => r.hasArtifacts && (!r.hasAutoBlock || r.stateEmpty));
                if (notReflected.length > 0) {
                    lines.push(`Artifacts not reflected in the state: ${notReflected.map((r) => r.dimension).join(', ')}`);
                }
                return [{ type: 'text', text: lines.join('\n') }];
            },
        },
        isConcurrencySafe: () => true,
        async execute(_args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            try {
                const state = loadResearchState(ws);
                const index = buildResearchIndex(ws);
                const established = Object.entries(state?.dimensions ?? {})
                    .filter(([, v]) => Boolean(v))
                    .map(([k]) => k);
                const missing = STATE_DIMENSIONS.filter((d) => !established.includes(d));
                return losslessJson({
                    ok: true,
                    version: state?.version ?? '0',
                    established,
                    missing,
                    maturity: state?.maturity ?? {},
                    openQuestions: index.openQuestions,
                    gaps: {
                        unsupportedClaims: index.unsupportedClaims,
                        contestedClaims: index.contestedClaims,
                        evidenceWithoutRawArtifact: index.evidenceWithoutRawArtifact,
                    },
                    /*
                     * 产物 ↔ 状态对账（v0.6.1）：自动同步之后正常情况下恒为"已反映"；
                     * 报出来是为了 ① 老工作区一眼看出落后在哪 ② 验证同步真的发生了。
                     */
                    artifacts: reconcileStateWithArtifacts(ws),
                    /*
                     * 主题对齐：`project.md` 的 topic 是否已收敛到论文标题。
                     * 与"产物 ↔ 状态"同一个道理 —— 显示用的主题必须是**当前**的主题。
                     */
                    topic: (() => {
                        const project = loadProjectFile(ws);
                        const current = project?.topic ?? '';
                        const work = researchWorkName(ws, current);
                        return {
                            current,
                            ...(work.source === 'paper' && work.paperTitle
                                ? { converged: work.paperTitle, aligned: work.paperTitle.trim() === current.trim(), source: `papers/${work.paperId}/` }
                                : { converged: null, aligned: true }),
                            changes: listTopicChanges(ws).length,
                        };
                    })(),
                    note: 'A missing dimension is normal — research is rarely complete in every dimension.',
                });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: () => ({ card: 'generic', title: 'Research state', kind: 'search' }),
    });
    /* ── Research State: propose（**不能直接改**）───────────────────────── */
    const stateProposeTool = defineTool({
        name: STATE_PROPOSE_TOOL,
        description: 'Work with Research State updates (the self-evolving record of what the research currently is).\n' +
            '`propose` **writes the dimensions into `research-state.md` right away** (archiving the old ' +
            'version and bumping the version number), and records the disposition in `applied.json`; pass ' +
            '`apply: false` when you want a *pending* proposal instead (someone reviews it, then `apply`).\n' +
            '`sync` re-derives the artifact-indexed dimensions (Decisions / Claims / Evidence / ' +
            'Literature / Experiments) from the files on disk — the same job the platform runs ' +
            'automatically after every `research_decision` / `research_claim` / `research_evidence` write.\n' +
            '`list` shows the proposals awaiting disposition; `apply` applies a pending one.\n' +
            '**Use `propose` whenever a method result belongs in the state** — a theme, a hypothesis, a ' +
            'settled method, a resolved open question, a new risk. The current stage in the context names ' +
            'the dimension(s) it belongs to; a result that only exists in the conversation is not part of ' +
            'the research state.\n' +
            'Actions: `propose` | `list` | `apply` | `sync`.',
        parameters: {
            action: { type: 'string', description: 'One of: propose | list | apply | sync.', enum: ['propose', 'list', 'apply', 'sync'] },
            apply: {
                type: 'boolean',
                description: 'For `propose`: write immediately (default true). Pass false to leave a pending proposal ' +
                    'for review instead.',
            },
            changes: {
                type: 'object',
                additionalProperties: true,
                description: 'For `propose`: dimension → new Markdown text. Valid dimensions: ' +
                    STATE_DIMENSIONS.join(', ') +
                    '. Use null as the value to remove a dimension.',
            },
            rationale: { type: 'string', description: 'For `propose`: why this change is warranted.' },
            evidence: { type: 'array', items: { type: 'string' }, description: 'For `propose`: evidence ids this is based on.' },
            confidence: {
                type: 'string',
                description: 'For `propose`: qualitative confidence.',
                enum: ['Unknown', 'Weak', 'Emerging', 'Strong', 'Established'],
            },
            plan: { type: 'string', description: 'For `propose`: the plan that produced this.' },
            proposalId: {
                type: 'string',
                description: 'For `apply`: id of the proposal to apply (e.g. S001). Omit to apply the newest pending one.',
            },
            maturityOverride: {
                type: 'object',
                additionalProperties: true,
                description: "For `apply`: optional dimension → level overrides applied on top of the proposal's own " +
                    'maturity changes. Valid levels: Unknown, Weak, Emerging, Strong, Established.',
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `State update failed: ${v.error ?? ''}` }];
                if (v.applied) {
                    const m = v.applied.maturity
                        ? Object.entries(v.applied.maturity).map(([k, lvl]) => `${k}=${lvl}`).join(', ')
                        : '';
                    return [
                        {
                            type: 'text',
                            text: `Applied ${v.applied.id}; Research State is now ${v.applied.version ?? '?'}${m ? ` — ${m}` : ''}.`,
                        },
                    ];
                }
                if (v.pending) {
                    return [{ type: 'text', text: `${v.pending.length} state update proposal(s) awaiting disposition.` }];
                }
                return [
                    {
                        type: 'text',
                        text: `Proposed state update ${v.proposal?.id ?? ''}. Apply it with action="apply".`,
                    },
                ];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? 'propose');
            try {
                if (action === 'list') {
                    const pending = listStateProposals(ws);
                    return losslessJson({ ok: true, count: pending.length, pending });
                }
                if (action === 'apply') {
                    const wanted = a.proposalId ? String(a.proposalId).toUpperCase() : undefined;
                    const pending = listStateProposals(ws);
                    const target = wanted
                        ? pending.find((p) => p.id.toUpperCase() === wanted)
                        : pending[pending.length - 1];
                    if (!target) {
                        return fail(wanted ? `No pending proposal ${wanted}.` : 'No pending proposal to apply.', { pending: pending.map((p) => p.id) });
                    }
                    const full = readStateProposal(ws, target.id);
                    if (!full)
                        return fail(`Proposal ${target.id} could not be read.`);
                    // Level overrides are merged into the proposal's own maturity changes,
                    // because `applyStateUpdate` reads them off the proposal, not off options.
                    const overrides = (a.maturityOverride ?? {});
                    const merged = { ...(full.maturityChanges ?? {}) };
                    for (const [k, v] of Object.entries(overrides)) {
                        const dim = MATURITY_DIMENSIONS.find((d) => d.toLowerCase() === k.toLowerCase());
                        if (!dim)
                            continue;
                        const lvl = MATURITY_LEVELS.find((l) => l.toLowerCase() === String(v).toLowerCase());
                        if (lvl)
                            merged[dim] = lvl;
                    }
                    const applied = applyStateUpdate(ws, { ...full, maturityChanges: merged }, { action: 'accepted', by: 'agent' });
                    if (isStateWriteError(applied))
                        return fail(applied.error);
                    return losslessJson({
                        ok: true,
                        applied: { id: full.id, version: applied.version, maturity: applied.maturity },
                        appliedDimensions: Object.keys(full.changes ?? {}),
                        maturityChanges: merged,
                    });
                }
                if (action === 'sync') {
                    /*
                     * 手动触发一次"产物 → 状态"的自动同步。
                     *
                     * 平台在每次 decisions / claims / evidence 写入后已经自动跑同一条路径，
                     * 这个动作是给"老工作区补一次"和"我刚手工改了产物文件"用的。
                     */
                    const evolved = selfEvolve(ws, { reason: 'manual sync' });
                    if ('error' in evolved.state)
                        return fail(evolved.state.error);
                    const synced = evolved.state;
                    return losslessJson({
                        ok: true,
                        synced: synced.synced,
                        ...(synced.version ? { version: synced.version } : {}),
                        ...(synced.archived ? { archived: synced.archived } : {}),
                        ...(evolved.topic.changed ? { topic: { now: evolved.topic.current, reason: evolved.topic.reason } } : {}),
                        ...(evolved.topic.error ? { topicError: evolved.topic.error } : {}),
                        note: synced.synced.length === 0 && !evolved.topic.changed
                            ? 'Research State and the project topic already match the artifacts — nothing to write.'
                            : 'Re-derived from disk: artifact-indexed dimensions and/or the project topic (old versions archived).',
                    });
                }
                if (action !== 'propose') {
                    return fail(`Unknown action "${action}".`, { allowed: ['propose', 'list', 'apply', 'sync'] });
                }
                const rawChanges = (a.changes ?? {});
                const changes = {};
                const rejected = [];
                for (const [k, v] of Object.entries(rawChanges)) {
                    const dim = STATE_DIMENSIONS.find((d) => d.toLowerCase() === k.toLowerCase());
                    if (!dim) {
                        rejected.push(k);
                        continue;
                    }
                    changes[dim] = v === null ? null : String(v);
                }
                if (Object.keys(changes).length === 0) {
                    return fail('No valid dimension changes supplied.', { validDimensions: [...STATE_DIMENSIONS] });
                }
                // The derived maturity levels travel WITH the proposal. Previously they were
                // computed and reported here but never attached to it, so applying a proposal
                // could not refresh them — which is why the progress bar stayed at 0% no matter
                // how far the research actually advanced.
                const maturitySuggestions = suggestMaturity(ws);
                const maturityChanges = Object.fromEntries(maturitySuggestions.map((s) => [s.dimension, s.suggested]));
                const proposal = proposeStateUpdate(ws, {
                    changes,
                    maturityChanges,
                    rationale: String(a.rationale ?? ''),
                    ...(Array.isArray(a.evidence) ? { evidence: a.evidence.map(String) } : {}),
                    ...(a.confidence
                        ? { confidence: String(a.confidence) }
                        : {}),
                    ...(a.plan ? { plan: String(a.plan) } : {}),
                    actor: 'agent',
                });
                /*
                 * **默认直接写入**（`apply: false` 才留成待处置提案）。
                 *
                 * 为什么改默认（v0.6.1，用户拍板"直接自动写入"）：状态是"当前研究对象的可更新表示"，
                 * 而"提案待确认"在真实使用中变成了"永远不确认" —— 实测：8 条决策落在
                 * `research/decisions/`，状态里连 Decisions 维度都没有。写入仍然**可回退**
                 * （旧版本先进 `research/state-history/`），也仍然留痕（`applied.json`），
                 * 所以"自动"没有牺牲可审计性。
                 */
                const applyNow = a.apply !== false;
                if (applyNow) {
                    const applied = applyStateUpdate(ws, { ...proposal, maturityChanges: proposal.maturityChanges }, { action: 'accepted', by: 'agent' });
                    if (isStateWriteError(applied))
                        return fail(applied.error);
                    return losslessJson({
                        ok: true,
                        applied: { id: proposal.id, version: applied.version, maturity: applied.maturity },
                        appliedDimensions: Object.keys(changes),
                        ...(rejected.length ? { ignoredDimensions: rejected } : {}),
                        maturityChanges: proposal.maturityChanges,
                        note: 'Written into the Research State (old version archived). Pass `apply: false` for a pending proposal instead.',
                    });
                }
                return losslessJson({
                    ok: true,
                    proposal: {
                        id: proposal.id,
                        changes: Object.keys(changes),
                        maturityChanges: proposal.maturityChanges,
                    },
                    ...(rejected.length ? { ignoredDimensions: rejected } : {}),
                    maturitySuggestions: maturitySuggestions.map((s) => ({ dimension: s.dimension, suggested: s.suggested, basis: s.basis })),
                    note: `Recorded as an applicable proposal. Apply it with action="apply" (proposalId="${proposal.id}").`,
                });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: () => ({ card: 'generic', title: 'Propose research state update', kind: 'execute' }),
    });
    /* ── Research Project（主题演进）────────────────────────────────────── */
    const projectTool = defineTool({
        name: PROJECT_TOOL,
        description: 'Work with the research project definition (project.md) — the project topic.\n' +
            'The topic is NOT frozen at creation: as the research converges (an ambiguity is ruled, ' +
            'the mechanism is settled, the scope is narrowed), the finally-adopted statement of what ' +
            'is actually being researched becomes the project topic, and every display (research ' +
            'context, /research output) follows it.\n' +
            'Actions:\n' +
            '- `status`: show the current (adopted) topic, the originally-input topic, and the topic ' +
            'evolution history.\n' +
            '- `set_topic`: update the project topic to the finally-adopted one. The originally-input ' +
            'topic is preserved as the initial topic, and the change is logged ' +
            '(from → to, reason, evidence) — never silently, never without a reason.\n' +
            '- `set`: write other parts of the definition — `questions` / `scope` / `domain` / ' +
            '`motivation` / `statement`. Use it for what **only a judgement can supply** (scope: what ' +
            'is in and out; domain: the field) — the plugin never guesses those. Each write is ' +
            'logged in `research/topic-history.json` with the reason, and **hand-written content is ' +
            'never overwritten unless `force: true`** (`questions` / `motivation` / `statement` are ' +
            'filled automatically from the Research State while they are still empty).\n' +
            'Call `set_topic` only when the research has genuinely converged on a different, sharper ' +
            'statement of the topic (e.g. after problem refinement or a scoping decision is accepted) ' +
            '— not for cosmetic rewordings.',
        parameters: {
            action: { type: 'string', description: 'One of: status | set_topic | set.', enum: ['status', 'set_topic', 'set'] },
            topic: { type: 'string', description: 'For `set_topic`: the finally-adopted topic (one line).' },
            field: {
                type: 'string',
                description: 'For `set`: which part of the definition to write.',
                enum: ['statement', 'questions', 'scope', 'domain', 'motivation'],
            },
            value: {
                type: 'string',
                description: 'For `set`: the text (for `questions`, one question per line — they are rendered as a ' +
                    'list).',
            },
            force: {
                type: 'boolean',
                description: 'For `set`: overwrite a section that already has hand-written content (default false).',
            },
            reason: {
                type: 'string',
                description: 'For `set_topic`: why the topic evolved — which decision or finding settled it (e.g. ' +
                    '"D001 裁定读法 B，目标从外参标定收窄为位姿误差校正").',
            },
            evidence: {
                type: 'array',
                items: { type: 'string' },
                description: 'For `set_topic`: decision/evidence ids the new topic rests on (e.g. ["D001", "D002"]).',
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Project action failed: ${v.error ?? ''}` }];
                if (v.changed === true) {
                    return [
                        {
                            type: 'text',
                            text: `Topic updated: ${v.previous} → ${v.topic}\n` +
                                'The originally-input topic is preserved as the initial topic; the change is logged in `research/topic-history.json`.',
                        },
                    ];
                }
                if (v.changed === false && v.previous !== undefined) {
                    return [{ type: 'text', text: `Topic unchanged: ${v.topic ?? v.previous}` }];
                }
                const lines = [`Topic (adopted): ${v.topic ?? ''}`];
                if (v.initialTopic && v.initialTopic !== v.topic)
                    lines.push(`Initial topic: ${v.initialTopic}`);
                lines.push(`Topic changes: ${v.history?.length ?? 0}`);
                return [{ type: 'text', text: lines.join('\n') }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? 'status');
            try {
                if (action === 'status') {
                    const project = loadProjectFile(ws);
                    if (!project)
                        return fail('No research project in this workspace.');
                    const history = listTopicChanges(ws);
                    return losslessJson({
                        ok: true,
                        topic: project.topic,
                        ...(project.initialTopic ? { initialTopic: project.initialTopic } : {}),
                        ...(project.updatedAt ? { updatedAt: project.updatedAt } : {}),
                        history,
                    });
                }
                if (action === 'set') {
                    const field = String(a.field ?? '').trim();
                    const allowed = ['statement', 'questions', 'scope', 'domain', 'motivation'];
                    if (!allowed.includes(field)) {
                        return fail(`Unknown \`field\` "${field}".`, { allowed });
                    }
                    const reason = String(a.reason ?? '').trim();
                    if (!reason) {
                        return fail('Provide `reason`: what this rests on (a decision, a file, a measurement). A definition change without a reason is not auditable.');
                    }
                    const raw = String(a.value ?? '').trim();
                    if (!raw)
                        return fail('Provide `value`.');
                    const value = field === 'questions'
                        ? raw.split(/\r?\n/).map((x) => x.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim()).filter(Boolean)
                        : raw;
                    const res = updateProjectDefinition(ws, {
                        field,
                        value,
                        reason,
                        ...(a.force === true ? { force: true } : {}),
                    });
                    if (!res.changed && 'error' in res)
                        return fail(res.error);
                    if (!res.changed) {
                        return losslessJson({ ok: true, changed: false, field, current: res.current });
                    }
                    return losslessJson({
                        ok: true,
                        changed: true,
                        field,
                        previous: res.previous,
                        current: res.current,
                        note: 'Logged in `research/topic-history.json`. Hand-written sections are never overwritten without `force: true`.',
                    });
                }
                if (action === 'set_topic') {
                    const topic = String(a.topic ?? '').trim();
                    if (!topic)
                        return fail('Provide `topic` — the finally-adopted topic, one line.');
                    const reason = String(a.reason ?? '').trim();
                    if (!reason) {
                        return fail('Provide `reason`: which decision or finding settled this topic. A topic change without a reason is not auditable.');
                    }
                    const res = updateProjectTopic(ws, {
                        topic,
                        reason,
                        ...(Array.isArray(a.evidence) ? { evidence: a.evidence.map(String) } : {}),
                        by: 'agent',
                    });
                    if (!res.changed && 'error' in res)
                        return fail(res.error);
                    if (!res.changed) {
                        return losslessJson({ ok: true, changed: false, topic: res.current, previous: res.previous });
                    }
                    return losslessJson({
                        ok: true,
                        changed: true,
                        topic: res.current,
                        previous: res.previous,
                        initialTopic: res.initial,
                    });
                }
                return fail(`Unknown action "${action}".`, { allowed: ['status', 'set_topic'] });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `Research project · ${a.action ?? 'status'}`, kind: 'execute' };
        },
    });
    /* ── Research Output（Stage 5.1：专利 / 技术报告 / 演讲）────────────── */
    const outputTool = defineTool({
        name: OUTPUT_TOOL,
        description: 'Work with research outputs other than the paper: patent drafts, technical reports, presentations.\n' +
            'An output is a *different expression of the same research*, not a workflow step — it declares which ' +
            'claims, evidence, paper or research state it draws on, and it never modifies the research state.\n' +
            'Actions:\n' +
            '- `status`: list outputs and pending reviews across types.\n' +
            '- `create`: create a draft for a type (patent | technical-report | slides | paper).\n' +
            '- `quality`: run the profile\'s rule-based checks on a draft (structure coverage + content rules).\n' +
            '- `provenance`: trace output → source → skill → plan → session → evidence.\n' +
            '- `impact`: given a changed claim/evidence id, list affected outputs and what to re-check.\n' +
            '- `profiles`: describe what each output type requires (audience, structure, constraints).',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: status | create | quality | provenance | impact | profiles.',
                enum: ['status', 'create', 'quality', 'provenance', 'impact', 'profiles'],
            },
            id: { type: 'string', description: 'For `quality`/`provenance`: the output id (e.g. patent-001).' },
            type: { type: 'string', description: 'For `create`: output type.', enum: [...OUTPUT_TYPES] },
            title: { type: 'string', description: 'For `create`: the output title.' },
            goal: { type: 'string', description: 'For `create`: what this transformation is meant to achieve.' },
            source_paper: { type: 'string', description: 'For `create`: the paper this output derives from.' },
            source_claims: { type: 'array', items: { type: 'string' }, description: 'For `create`: claim ids used.' },
            source_evidence: { type: 'array', items: { type: 'string' }, description: 'For `create`: evidence ids used.' },
            changed: { type: 'string', description: 'For `impact`: the changed claim/evidence id (e.g. C003).' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Output action failed: ${String(v.error ?? '')}` }];
                if (v.outputs) {
                    const list = v.outputs;
                    if (list.length === 0)
                        return [{ type: 'text', text: 'No research outputs yet (papers, patents, reports, slides).' }];
                    return [
                        {
                            type: 'text',
                            text: ['Research outputs:', ...list.map((o) => `- \`${o.id}\` [${o.status}] v${o.version} (${o.type}) — ${o.title}`)].join('\n'),
                        },
                    ];
                }
                if (v.artifact) {
                    const a = v.artifact;
                    return [{ type: 'text', text: `Created ${a.type} \`${a.id}\` at \`${a.relPath}\` (draft).` }];
                }
                if (v.quality) {
                    const q = v.quality;
                    const lines = [q.passed ? 'Quality checks passed.' : 'Quality checks failed:'];
                    for (const c of q.checks)
                        if (!c.ok)
                            lines.push(`- ✗ ${c.description} → ${c.advice}`);
                    if (q.missingSections.length)
                        lines.push(`- missing sections: ${q.missingSections.join(', ')}`);
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.provenance) {
                    const p = v.provenance;
                    return [{ type: 'text', text: ['Provenance:', ...p.hops.map((h) => `- ${h.kind}: ${h.ref} (${h.relation})`)].join('\n') }];
                }
                if (v.impacts) {
                    const impacts = v.impacts;
                    if (impacts.length === 0)
                        return [{ type: 'text', text: 'No outputs depend on that object.' }];
                    const lines = [];
                    for (const i of impacts) {
                        lines.push(`${i.changed} affects:`);
                        for (const a of i.affected)
                            lines.push(`- ${a.id}: ${a.recommendation}`);
                    }
                    lines.push('', 'These are recommendations only — nothing is rewritten automatically.');
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.profiles) {
                    const ps = v.profiles;
                    return [
                        {
                            type: 'text',
                            text: ps
                                .map((p) => `${p.type} — for ${p.audience}\n  structure: ${p.structure.join(' / ')}`)
                                .join('\n\n'),
                        },
                    ];
                }
                return [{ type: 'text', text: JSON.stringify(v).slice(0, 500) }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? 'status');
            try {
                if (action === 'status') {
                    const summary = outputImpactSummary(ws);
                    return losslessJson({
                        ok: true,
                        outputs: listAllOutputs(ws).map((o) => ({
                            id: o.id,
                            type: o.type,
                            status: o.status,
                            version: o.version,
                            title: o.title,
                        })),
                        summary,
                    });
                }
                if (action === 'create') {
                    const typeRaw = String(a.type ?? '');
                    if (!OUTPUT_TYPES.includes(typeRaw)) {
                        return fail(`Unknown output type "${typeRaw}".`, { allowed: [...OUTPUT_TYPES] });
                    }
                    const created = createOutput(ws, {
                        type: typeRaw,
                        title: String(a.title ?? ''),
                        ...(a.goal ? { goal: String(a.goal) } : {}),
                        source: {
                            ...(a.source_paper ? { paper: String(a.source_paper) } : {}),
                            ...(Array.isArray(a.source_claims) ? { claims: a.source_claims.map(String) } : {}),
                            ...(Array.isArray(a.source_evidence) ? { evidence: a.source_evidence.map(String) } : {}),
                        },
                    });
                    if ('error' in created)
                        return fail(created.error);
                    return losslessJson({
                        ok: true,
                        artifact: { id: created.id, type: created.type, relPath: created.relPath },
                        note: 'Draft created from the type profile. Fill it in, then review/approve it.',
                    });
                }
                if (action === 'quality') {
                    const result = checkOutputQuality(ws, String(a.id ?? ''));
                    if ('error' in result)
                        return fail(result.error);
                    return losslessJson({ ok: true, quality: result });
                }
                if (action === 'provenance') {
                    const prov = traceOutputProvenance(ws, String(a.id ?? ''));
                    if (!prov)
                        return fail(`No output with id \`${String(a.id ?? '')}\`.`);
                    return losslessJson({ ok: true, provenance: prov });
                }
                if (action === 'impact') {
                    const changed = String(a.changed ?? '');
                    if (!changed)
                        return fail('Provide `changed` (a claim or evidence id, e.g. C003).');
                    return losslessJson({
                        ok: true,
                        impacts: analyzeOutputImpact(ws, changed),
                        dependencies: buildOutputDependencyMap(ws).length,
                    });
                }
                if (action === 'profiles') {
                    return losslessJson({ ok: true, profiles: listOutputProfiles() });
                }
                return fail(`Unknown action "${action}".`, {
                    allowed: ['status', 'create', 'quality', 'provenance', 'impact', 'profiles'],
                });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `Research output · ${a.action ?? 'status'}`, kind: 'execute' };
        },
    });
    /* ── Paper（Stage 5：实体 / 缺口 / 能力推荐 / 成熟度 / 修订提案）─────── */
    const paperTool = defineTool({
        name: PAPER_TOOL,
        description: 'Work with the evolving paper entity (not just its manuscript).\n' +
            'Actions:\n' +
            '- `status`: what the paper currently is — version, sections, claim coverage, evidence usage, ' +
            'open gaps, pending revision proposals, maturity. Use this to answer "what is this paper\'s ' +
            'biggest problem right now?".\n' +
            '- `create`: create the paper (only `paper.md` is required; other files appear as needed). ' +
            'If `paper` is omitted, the id is auto-generated from `research_track` and `paper_type` ' +
            '(e.g. paper-d2-method). The new paper is set as active by default.\n' +
            '- `list`: list all papers in the workspace with their track, type, status and active flag.\n' +
            '- `switch`: switch the active paper (the one subsequent paper operations default to). ' +
            'Accepts an id or alias.\n' +
            '- `gaps`: run the rule-based gap check and record what is missing. Gaps only *recommend* a ' +
            'capability — nothing is executed.\n' +
            '- `recommend`: turn open gaps into skill recommendations (never executes).\n' +
            '- `maturity`: read or (re)assess research maturity per dimension.\n' +
            '- `propose_revision`: record a revision PROPOSAL. The manuscript is not changed until the ' +
            'user accepts it — content the agent generates must not silently become a fact in the paper.',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: status | create | list | switch | gaps | recommend | maturity | propose_revision.',
                enum: ['status', 'create', 'list', 'switch', 'gaps', 'recommend', 'maturity', 'propose_revision'],
            },
            paper: {
                type: 'string',
                description: 'Paper id or alias (e.g. d1-benchmark, d2-method). Defaults to the current active paper. Use action "switch" to change active paper.',
            },
            title: { type: 'string', description: 'For `create`: paper title.' },
            research_track: {
                type: 'string',
                description: 'For `create`: research track label (e.g. d1, d2, d3). Used to auto-generate paper id.',
            },
            paper_type: {
                type: 'string',
                description: 'For `create`: paper type (benchmark | method | survey | demo | position | technical-report | system | other). Used to auto-generate paper id.',
                enum: ['benchmark', 'method', 'survey', 'demo', 'position', 'technical-report', 'system', 'other'],
            },
            target_venue: { type: 'string', description: 'For `create`: target venue.' },
            authors: { type: 'string', description: 'For `create`: authors.' },
            set_active: {
                type: 'boolean',
                description: 'For `create`: whether to set the new paper as the active paper (default true).',
            },
            reason: { type: 'string', description: 'For `propose_revision`: why the paper should change.' },
            proposed_changes: {
                type: 'string',
                description: 'For `propose_revision`: the text to add or the change to make.',
            },
            affected_claims: { type: 'array', items: { type: 'string' }, description: 'For `propose_revision`: claim ids.' },
            affected_sections: {
                type: 'array',
                items: { type: 'string' },
                description: 'For `propose_revision`: section names.',
            },
            supporting_evidence: {
                type: 'array',
                items: { type: 'string' },
                description: 'For `propose_revision`: evidence ids backing the change.',
            },
            write: {
                type: 'boolean',
                description: 'For `maturity`: set true to apply the suggested maturity (default false = suggest only).',
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Paper action failed: ${String(v.error ?? '')}` }];
                if (v.summary) {
                    const s = v.summary;
                    const lines = [`Paper ${String(s.paperId)} v${String(s.version)} [${String(s.status)}] — ${String(s.title)}`];
                    const sec = s.sections;
                    lines.push(`Sections: ${sec.substantive}/${sec.total} substantive`);
                    const cl = s.claims;
                    lines.push(`Claims: ${cl.total}${cl.withoutEvidence ? ` (${cl.withoutEvidence} without evidence)` : ''}`);
                    const gp = s.gaps;
                    lines.push(`Open gaps: ${gp.open}${gp.high ? ` (${gp.high} high priority)` : ''}`);
                    lines.push(`Pending revision proposals: ${String(s.openProposals)}`);
                    const m = s.maturity;
                    lines.push(`Maturity established: ${m.established.join(', ') || '(none yet)'}`);
                    if (m.missing.length)
                        lines.push(`Not assessed: ${m.missing.join(', ')}`);
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.gaps) {
                    const gaps = v.gaps;
                    const lines = [`${gaps.length} open gap(s):`];
                    for (const g of gaps.slice(0, 8)) {
                        lines.push(`- [${g.priority}] ${g.id} ${g.type}: ${g.description}${g.suggestedSkill ? ` → try skill \`${g.suggestedSkill}\`` : ''}`);
                    }
                    lines.push('', 'Gaps only recommend capabilities; nothing is executed.');
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.recommendations) {
                    const recs = v.recommendations;
                    if (recs.length === 0)
                        return [{ type: 'text', text: 'No open gaps to recommend for.' }];
                    const lines = recs.map((r) => `- ${r.gapId} → skill \`${r.skillId ?? '(no matching skill)'}\`${r.suggestedPlanPath ? ` · plan: ${r.suggestedPlanPath}` : ''}`);
                    lines.push('', 'These are suggestions. Create a plan if you agree; nothing runs automatically.');
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.maturity) {
                    const m = v.maturity;
                    const lines = [`Paper maturity${v.applied ? ' (written)' : ' (suggested only)'}:`];
                    for (const d of PAPER_MATURITY_DIMENSIONS)
                        lines.push(`- ${d}: ${m[d]?.status ?? 'Unknown'}`);
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.proposal) {
                    const p = v.proposal;
                    return [
                        {
                            type: 'text',
                            text: `Revision proposal ${p.id} recorded (paper: ${String(v.paper ?? '')}). The manuscript is unchanged — the user accepts, edits or rejects it.`,
                        },
                    ];
                }
                if (v.papers) {
                    const papers = v.papers;
                    const lines = [`Papers in workspace (active: ${String(v.active_paper)}):`, ''];
                    for (const p of papers) {
                        const flags = [p.active ? '✅ active' : '', p.track ? `track: ${p.track}` : '', p.type ? `type: ${p.type}` : ''].filter(Boolean).join(' | ');
                        lines.push(`- ${p.active ? '*' : ' '} ${p.id} v${p.version} [${p.status}] — ${p.title ?? '(untitled)'}`);
                        if (flags)
                            lines.push(`    ${flags}`);
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.active_paper && v.action === 'switch') {
                    const lines = [`Switched active paper to: ${String(v.active_paper)}`, ''];
                    if (v.summary) {
                        const s = v.summary;
                        lines.push(`  ${String(s.title)} v${String(s.version)} [${String(s.status)}]`);
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.id && v.action === 'create') {
                    const lines = [`Created new paper: ${String(v.id)}`, ''];
                    if (v.summary) {
                        const s = v.summary;
                        lines.push(`  Title: ${String(s.title ?? '(untitled)')}`);
                        lines.push(`  Status: ${String(s.status)} v${String(s.version)}`);
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                return [{ type: 'text', text: JSON.stringify(v).slice(0, 500) }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? 'status');
            try {
                // list action 不需要paper参数
                if (action === 'list') {
                    const papers = listPapers(ws);
                    const activeId = getActivePaperId(ws);
                    return losslessJson({
                        ok: true,
                        active_paper: activeId,
                        papers: papers.map((p) => ({
                            id: p.id,
                            title: p.metadata.title,
                            status: p.metadata.status,
                            version: p.metadata.version,
                            track: p.metadata.researchTrack,
                            type: p.metadata.paperType,
                            active: p.id === activeId,
                        })),
                    });
                }
                // switch action 切换激活论文
                if (action === 'switch') {
                    const targetParam = typeof a.paper === 'string' ? a.paper.trim() : '';
                    if (!targetParam)
                        return fail('请指定要切换到的论文ID或别名。');
                    const resolvedId = resolvePaperParameter(ws, targetParam);
                    if (!readPaper(ws, resolvedId))
                        return fail(`找不到论文 \`${targetParam}\`。`);
                    setActivePaperId(ws, resolvedId);
                    return losslessJson({
                        ok: true,
                        active_paper: resolvedId,
                        summary: paperStatusSummary(ws, resolvedId),
                    });
                }
                // 其他action解析paper参数
                const paperId = resolvePaperParameter(ws, typeof a.paper === 'string' ? a.paper : undefined);
                if (action === 'status') {
                    if (!readPaper(ws, paperId)) {
                        return losslessJson({ ok: false, error: `No paper \`${paperId}\` in this workspace. Create one with action "create".` });
                    }
                    const summary = paperStatusSummary(ws, paperId);
                    return losslessJson({ ok: true, summary, active: paperId === getActivePaperId(ws) });
                }
                if (action === 'create') {
                    const created = createPaper(ws, {
                        ...(a.id ? { id: String(a.id) } : {}),
                        ...(a.title ? { title: String(a.title) } : {}),
                        ...(a.research_track ? { researchTrack: String(a.research_track) } : {}),
                        ...(a.paper_type ? { paperType: String(a.paper_type) } : {}),
                        ...(a.target_venue ? { targetVenue: String(a.target_venue) } : {}),
                        ...(a.authors ? { authors: String(a.authors) } : {}),
                        ...(a.set_active === false ? { setActive: false } : {}),
                    });
                    if ('error' in created)
                        return fail(created.error);
                    return losslessJson({ ok: true, id: created.id, summary: paperStatusSummary(ws, created.id) });
                }
                if (action === 'gaps') {
                    if (!readPaper(ws, paperId))
                        return fail(`No paper \`${paperId}\`.`);
                    const result = detectAndRecordGaps(ws, paperId);
                    return losslessJson({
                        ok: true,
                        paper: paperId,
                        gaps: prioritizeGaps(result.gaps.filter((g) => !g.resolved)),
                        added: result.added.length,
                        note: 'Recorded in the paper\'s gaps.md. Gaps only recommend capabilities — nothing is executed.',
                    });
                }
                if (action === 'recommend') {
                    const known = listSystemSkills().map((d) => d.id);
                    const existing = listPaperGaps(ws, paperId);
                    // 没有 Gap 时先跑一次检测，保证推荐有依据
                    if (existing.filter((g) => !g.resolved).length === 0)
                        detectAndRecordGaps(ws, paperId);
                    const recommendations = recommendCapabilities(ws, paperId, known);
                    return losslessJson({
                        ok: true,
                        paper: paperId,
                        recommendations,
                        note: 'Suggestions only. Create a plan for one if you agree (plans/), then the user reviews it.',
                    });
                }
                if (action === 'maturity') {
                    if (!readPaper(ws, paperId))
                        return fail(`No paper \`${paperId}\`.`);
                    const suggested = suggestPaperMaturity(ws, paperId);
                    const applied = a.write === true;
                    if (applied)
                        writePaperMaturity(ws, paperId, suggested);
                    return losslessJson({ ok: true, paper: paperId, maturity: applied ? readPaperMaturity(ws, paperId) : suggested, applied });
                }
                if (action === 'propose_revision') {
                    const proposal = proposeRevision(ws, paperId, {
                        reason: String(a.reason ?? ''),
                        proposedChanges: String(a.proposed_changes ?? ''),
                        ...(Array.isArray(a.affected_claims) ? { affectedClaims: a.affected_claims.map(String) } : {}),
                        ...(Array.isArray(a.affected_sections) ? { affectedSections: a.affected_sections.map(String) } : {}),
                        ...(Array.isArray(a.supporting_evidence) ? { supportingEvidence: a.supporting_evidence.map(String) } : {}),
                        trigger: 'evidence-added',
                        proposedBy: 'agent',
                    });
                    if ('error' in proposal)
                        return fail(proposal.error);
                    return losslessJson({
                        ok: true,
                        paper: paperId,
                        proposal: { id: proposal.id, status: proposal.status },
                        note: 'Recorded as a proposal only. The manuscript is unchanged until the user accepts it.',
                    });
                }
                return fail(`Unknown action "${action}".`, {
                    allowed: ['status', 'create', 'list', 'switch', 'gaps', 'recommend', 'maturity', 'propose_revision'],
                });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `Paper · ${a.action ?? 'status'}`, kind: 'execute' };
        },
    });
    /**
     * 文献检索工具（v1 Discovery 的检索能力在 v2 的对应物）。
     *
     * 为什么必须是**工具**而不是靠通用网页检索：学术检索要的是可复现的检索式、
     * 结构化记录与检索时间 —— `literature-search` Skill 的 Evidence Requirements
     * 明确要求 queries / sources / retrieval dates，没有稳定来源就无法追溯。
     */
    const literatureTool = defineTool({
        name: LITERATURE_TOOL,
        description: 'Search the academic literature via OpenAlex. Use this to build an actual retrieved corpus ' +
            'instead of recalling papers from memory.\n' +
            'Returns structured records (title / year / venue / authors / DOI / citation count / abstract ' +
            'snippet) plus a `provenance` block (query, source, retrieval time, de-identified request URL, ' +
            'total hits) — record that provenance when you log a literature finding as evidence, otherwise ' +
            'the finding is not traceable.\n' +
            'Each record also carries full-text links for download: `pdfUrl` (direct PDF), `openAccessUrl` ' +
            '(OA full text), `landingPageUrl` (publisher landing page), `doi` (DOI resolver URL), and ' +
            '`openAccessStatus` (gold/green/hybrid/bronze/closed). To fetch the full text, pass these fields ' +
            'to `research_paper_download` (the record\'s `id` maps to that tool\'s `openalexId`).\n' +
            'Notes: `total` is the number of matches, `returned` is how many came back — a coverage claim ' +
            'needs the query set, not one page of results. Increase `perPage` or narrow the query rather than ' +
            'paging blindly.\n' +
            '`field` controls how wide the search is, and it changes what "no results" means: `any` ' +
            '(default) searches full text and is easily flooded by surveys and textbooks; `title_abstract` ' +
            'restricts to title+abstract and is the recommended default for exploration; `title` is for ' +
            'confirming whether anyone has already used a specific name. The `provenance.field` value records ' +
            'which one was used — quote it, because "not found" under `title` is a much stronger claim than ' +
            'under `any`.\n' +
            'If no API key is configured the request still works through OpenAlex\'s public ' +
            'pool but with lower rate limits. Requests are automatically serialized (one at a time) with a ' +
            'minimum interval, and HTTP 429/5xx are retried with backoff — do not pace or serialize queries ' +
            'yourself.',
        parameters: {
            query: { type: 'string', description: 'The search expression (natural language or OpenAlex boolean syntax).' },
            perPage: {
                type: 'number',
                description: `How many records to return (1..${OPENALEX_MAX_PER_PAGE}, default 20).`,
            },
            field: {
                type: 'string',
                enum: [...LITERATURE_FIELDS],
                description: 'How wide the search is (default any). any = full text (broad, noisy); ' +
                    'title_abstract = title + abstract (recommended for exploration); ' +
                    'title = title only (for "has anyone used this name").',
            },
            yearFrom: { type: 'number', description: 'Earliest publication year (inclusive).' },
            yearTo: { type: 'number', description: 'Latest publication year (inclusive).' },
            sort: {
                type: 'string',
                enum: ['relevance', 'cited', 'recent'],
                description: 'Ordering: relevance (default) / cited (most cited first) / recent (newest first).',
            },
            openAccessOnly: { type: 'boolean', description: 'Only return works with a free full text.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false) {
                    return [{ type: 'text', text: `Literature search failed: ${v.error ?? ''}` }];
                }
                const p = v.provenance ?? {};
                const lines = [
                    `OpenAlex · "${v.query ?? ''}"`,
                    // 字段必须渲染出来：只放进结构化 payload 的话，"未发现"就无法被解释 ——
                    // 全文检索没命中与仅标题没命中，可信度完全不同。
                    `hits ${p.total ?? '?'} · returned ${p.returned ?? '?'} · field ${p.field ?? 'any'} · ` +
                        `key ${p.usedApiKey ? 'yes' : 'no'} · ${p.retrievedAt ?? ''}`,
                ];
                for (const [i, r] of (v.results ?? []).entries()) {
                    // 作者是构建参考文献的必需字段：记录里有，就必须渲染出来 ——
                    // 只放进结构化 payload 而渲染时丢掉，等于模型看不到。
                    const names = (r.authors ?? []).filter(Boolean);
                    const authors = names.length > 0
                        ? names.join(', ') + (r.authorCount !== undefined && r.authorCount > names.length ? ', et al.' : '')
                        : undefined;
                    const bits = [
                        authors,
                        r.year ? String(r.year) : undefined,
                        r.venue,
                        r.citedByCount !== undefined ? `${r.citedByCount} cites` : undefined,
                        r.openAccessStatus ? `OA:${r.openAccessStatus}` : undefined,
                    ].filter(Boolean);
                    // 论文链接：优先 PDF 直链，其次 OA 全文，再落地页/DOI —— 给下载全文用
                    const link = r.pdfUrl ?? r.openAccessUrl ?? r.landingPageUrl ?? r.doi;
                    const linkTag = link ? ` · ${link}` : '';
                    lines.push(`${i + 1}. ${r.title ?? '(untitled)'} — ${bits.join(' · ')}${linkTag}`);
                }
                if (v.coverageNote)
                    lines.push(v.coverageNote);
                return [{ type: 'text', text: lines.join('\n') }];
            },
        },
        isConcurrencySafe: () => true,
        async execute(args) {
            if (!literatureDeps) {
                return fail('文献检索未启用（插件装配时未注入检索依赖）。');
            }
            const a = args;
            const query = {
                query: typeof a.query === 'string' ? a.query : '',
                ...(typeof a.perPage === 'number' ? { perPage: a.perPage } : {}),
                ...(typeof a.yearFrom === 'number' ? { yearFrom: a.yearFrom } : {}),
                ...(typeof a.yearTo === 'number' ? { yearTo: a.yearTo } : {}),
                ...(a.sort === 'relevance' || a.sort === 'cited' || a.sort === 'recent' ? { sort: a.sort } : {}),
                ...(a.openAccessOnly === true ? { openAccessOnly: true } : {}),
                ...(typeof a.field === 'string' && a.field.trim() ? { field: a.field } : {}),
            };
            const outcome = await searchOpenAlex(query, literatureDeps);
            if (isLiteratureError(outcome)) {
                // 失败**带原因**返回：不能把网络/鉴权失败表现成"没检索到"
                return fail(outcome.message, { kind: outcome.kind, status: outcome.status ?? null });
            }
            return {
                ok: true,
                query: outcome.query,
                provenance: {
                    source: outcome.source,
                    retrievedAt: outcome.retrievedAt,
                    total: outcome.total,
                    returned: outcome.returned,
                    requestUrl: outcome.requestUrl,
                    usedApiKey: outcome.usedApiKey,
                    field: outcome.field,
                },
                results: outcome.results,
                coverageNote: outcome.total > outcome.returned
                    ? `命中 ${outcome.total} 条，本次只返回 ${outcome.returned} 条 —— 覆盖度结论需要多组检索式，不能只看这一页。`
                    : `命中 ${outcome.total} 条，已全部返回。`,
            };
        },
        presentCall: (args) => ({
            card: 'generic',
            title: `文献检索 · ${String(args.query ?? '').slice(0, 40)}`,
            kind: 'execute',
        }),
    });
    /**
     * 论文全文下载工具。
     *
     * 做基准 / 基线对比时要从论文全文里抽取数据集、指标、实验设置，摘要不够用。
     * 本工具把 `research_literature_search` 返回的一条记录（或手填的链接）
     * 变成工作区里的全文文件：解析候选 URL → 下载 → 校验 PDF/HTML → 落盘带序号
     * → 登记 manifest。拉不到全文则生成同名占位 `.txt`（含候选链接，用户自取替换）。
     *
     * 全文落在 `research/literature/fulltext/`，manifest 在 `.../manifest.json`。
     */
    const paperDownloadTool = defineTool({
        name: PAPER_DOWNLOAD_TOOL,
        description: 'Download the full text of a paper into the workspace, with a stable sequence number, ' +
            'for later extraction of datasets, baselines and experimental elements that only appear ' +
            'in the full text (not in the abstract).\n' +
            'Give it the link fields from a `research_literature_search` record (`pdfUrl`, ' +
            '`openAccessUrl`, `landingPageUrl`, `doi`, `id`) plus the paper `title`. It resolves ' +
            'candidate download URLs (PDF direct → OA → arXiv → ACL Anthology → landing → DOI), ' +
            'fetches the bytes, validates them as PDF (`%PDF-`) or HTML, and writes the file to ' +
            '`research/literature/fulltext/<NNN>_<title>.pdf|.html` with a manifest entry.\n' +
            'If no open full text can be fetched, it creates a same-named `<NNN>_<title>.txt` ' +
            'placeholder listing the candidate links so the user can download manually and replace ' +
            'the placeholder with the real PDF/HTML.\n' +
            'Actions:\n' +
            '- `download`: fetch the full text for one paper and write it to the workspace.\n' +
            '- `list`: list all full-text files and their manifest entries (seq, title, kind, ' +
            'placeholder, source).\n' +
            '- `candidates`: show which download URLs would be tried for given links, without ' +
            'fetching anything (useful to preview before downloading).',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: download | list | candidates.',
                enum: ['download', 'list', 'candidates'],
            },
            title: {
                type: 'string',
                description: 'Paper title (used for the filename and the manifest entry).',
            },
            pdfUrl: { type: 'string', description: 'Direct PDF URL (from OpenAlex `pdfUrl`).' },
            openAccessUrl: { type: 'string', description: 'Open-access full-text URL (from OpenAlex `openAccessUrl`).' },
            landingPageUrl: { type: 'string', description: 'Publisher landing-page URL (from OpenAlex `landingPageUrl`).' },
            doi: { type: 'string', description: 'DOI URL or bare DOI (from OpenAlex `doi`).' },
            openalexId: { type: 'string', description: 'OpenAlex work id (e.g. `https://openalex.org/W123`).' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Paper download failed: ${v.error ?? ''}` }];
                if (v.action === 'list') {
                    const lines = [`Full-text files: ${v.count ?? 0}`];
                    for (const e of v.entries ?? []) {
                        const tag = e.placeholder ? '占位' : e.kind ?? '?';
                        lines.push(`${e.seq ?? '?'}. [${tag}] ${e.title ?? '(untitled)'} → ${e.filename ?? ''}`);
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.action === 'candidates') {
                    const lines = ['Candidate download URLs:'];
                    for (const c of v.candidates ?? [])
                        lines.push(`- [${c.source ?? '?'}] ${c.url ?? ''}`);
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                const e = v.entry ?? {};
                const status = e.placeholder
                    ? `占位文件已创建（未拿到全文）：${e.reason ?? ''}`
                    : `全文已下载（${e.kind ?? '?'}）`;
                return [
                    {
                        type: 'text',
                        text: `${e.seq ?? '?'}. ${e.title ?? '(untitled)'}\n${status}\n${e.path ?? ''}${e.downloadedFrom ? `\n来源：${e.downloadedFrom}` : ''}`,
                    },
                ];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? 'list');
            try {
                if (action === 'list') {
                    const manifest = readManifest(ws);
                    return losslessJson({
                        ok: true,
                        action: 'list',
                        count: manifest.entries.length,
                        entries: manifest.entries.map((e) => ({
                            seq: e.seq,
                            title: e.title,
                            filename: e.filename,
                            path: e.path,
                            kind: e.kind,
                            placeholder: e.placeholder,
                            ...(e.source ? { source: e.source } : {}),
                            ...(e.bytes ? { bytes: e.bytes } : {}),
                        })),
                    });
                }
                if (action === 'candidates') {
                    const links = {
                        id: typeof a.openalexId === 'string' ? a.openalexId : undefined,
                        doi: typeof a.doi === 'string' ? a.doi : undefined,
                        openAccessUrl: typeof a.openAccessUrl === 'string' ? a.openAccessUrl : undefined,
                        landingPageUrl: typeof a.landingPageUrl === 'string' ? a.landingPageUrl : undefined,
                        pdfUrl: typeof a.pdfUrl === 'string' ? a.pdfUrl : undefined,
                    };
                    const candidates = resolveDownloadCandidates(links);
                    return losslessJson({
                        ok: true,
                        action: 'candidates',
                        candidates: candidates.map((c) => ({ url: c.url, source: c.source })),
                    });
                }
                if (action === 'download') {
                    if (!downloadDeps) {
                        return fail('论文全文下载未启用（插件装配时未注入下载依赖）。');
                    }
                    const links = {
                        id: typeof a.openalexId === 'string' ? a.openalexId : undefined,
                        doi: typeof a.doi === 'string' ? a.doi : undefined,
                        openAccessUrl: typeof a.openAccessUrl === 'string' ? a.openAccessUrl : undefined,
                        landingPageUrl: typeof a.landingPageUrl === 'string' ? a.landingPageUrl : undefined,
                        pdfUrl: typeof a.pdfUrl === 'string' ? a.pdfUrl : undefined,
                    };
                    // 至少要给一个链接锚点，否则无法解析候选
                    if (!links.id && !links.doi && !links.openAccessUrl && !links.landingPageUrl && !links.pdfUrl) {
                        return fail('缺少论文链接：至少提供 openalexId / doi / pdfUrl / openAccessUrl / landingPageUrl 之一。');
                    }
                    const title = typeof a.title === 'string' ? a.title : undefined;
                    const result = await downloadPaper(ws, { title, links }, downloadDeps);
                    return losslessJson({
                        ok: true,
                        action: 'download',
                        entry: {
                            seq: result.seq,
                            title: title,
                            filename: result.filename,
                            path: result.path,
                            kind: result.kind,
                            placeholder: result.placeholder,
                            ...(result.downloadedFrom ? { downloadedFrom: result.downloadedFrom } : {}),
                            ...(result.reason ? { reason: result.reason } : {}),
                        },
                    });
                }
                return fail(`Unknown action "${action}".`, { allowed: ['download', 'list', 'candidates'] });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `论文下载 · ${a.action ?? ''} ${a.title ?? ''}`.trim(), kind: 'execute' };
        },
    });
    /**
     * LaTeX 工具（移植自 ConvFusion-dev `modules/paper/latex`）。
     *
     * v2 的论文手稿是 Markdown（`papers/<id>/paper.md`），但最终交付是 LaTeX。
     * 迁移时只搬来技能、没搬工具，`papers/<id>/latex/` 一直是空目录 —— 本工具补齐这条链路：
     * 组装（Markdown → main.tex）→ 编译（tectonic → PDF）→ 按日志确定性修复 → 结构化错误（供 Agent 精修）。
     *
     * 与旧版的关键差异：旧版有一个自动调 LLM 的 `latex_llm_fixer` 节点；v2 的工具**不能调 LLM**，
     * 因此这里只产出结构化错误与上下文，由 Agent 自己读日志、改文件（Native Harness 原则）。
     */
    const paperLatexTool = defineTool({
        name: PAPER_LATEX_TOOL,
        description: 'Compose the Markdown manuscript into a compilable LaTeX document and compile it to PDF.\n' +
            'Actions:\n' +
            '- `compose`: read `papers/<paperId>/paper.md`, turn its sections into ' +
            '`papers/<paperId>/latex/main.tex` (+ `main_intermediate.tex` keeping raw `[cite_key]` ' +
            'placeholders for human reading). Markdown artefacts, citations and `<<EQ:key>>` ' +
            'placeholders are handled; an existing `main.tex` is backed up first.\n' +
            '- `compile`: run Tectonic on `main.tex` to produce `main.pdf`, returning `{ success, pdfPath, errors }`.\n' +
            '- `repair`: deterministic, LLM-free repair of `main.tex` using the last compile log ' +
            '(escapes stray `%`, fixes double-subscript / math-mode errors). Returns how many lines it fixed.\n' +
            '- `errors`: structured compile errors with line numbers and code context — use this to fix ' +
            'what `repair` could not, then call `compile` again.\n' +
            '- `validate`: list unrecognised LaTeX commands/environments (advisory, not a gate).\n' +
            '- `status`: show what exists in the paper\'s `latex/` directory and the last compile state.\n' +
            'Templates: `conference` (IEEEtran, default) or `journal` (IEEEtran journal option).',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: compose | compile | repair | errors | validate | status.',
                enum: ['compose', 'compile', 'repair', 'errors', 'validate', 'status'],
            },
            paperId: { type: 'string', description: 'Paper id (default: `paper-main`).' },
            template: {
                type: 'string',
                description: 'For `compose`: `conference` (IEEEtran, default) or `journal` (IEEEtran journal).',
                enum: ['conference', 'journal'],
            },
            maxErrors: { type: 'number', description: 'For `errors`: how many errors to return with context (default 15).' },
            contextSize: { type: 'number', description: 'For `errors`: context lines around each error line (default 6).' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `LaTeX action failed: ${v.error ?? ''}` }];
                if (v.action === 'compose') {
                    const lines = [`LaTeX composed: ${v.sections ?? 0} section(s)`, `→ ${v.latexPath ?? ''}`];
                    if (v.intermediatePath)
                        lines.push(`→ ${v.intermediatePath} (raw citation placeholders)`);
                    if (v.backup)
                        lines.push(`previous main.tex backed up → ${v.backup}`);
                    for (const w of v.warnings ?? [])
                        lines.push(`⚠ ${w}`);
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.action === 'compile') {
                    const head = v.success ? `✅ Compile OK → ${v.pdfPath ?? ''}` : `❌ Compile failed${v.reason ? `: ${v.reason}` : ''}`;
                    const lines = [head, `errors: ${v.errors?.length ?? 0}`];
                    for (const e of (v.errors ?? []).slice(0, 8)) {
                        lines.push(`  ${e.line ? `L${e.line}: ` : ''}${e.message ?? ''}`);
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.action === 'repair') {
                    return [
                        {
                            type: 'text',
                            text: `Repaired ${v.fixedCount ?? 0} line(s); ${v.remaining ?? 0} error(s) left for manual fixing. Run \`errors\` to see them.`,
                        },
                    ];
                }
                if (v.action === 'errors') {
                    const lines = [`${v.errors?.length ?? 0} compile error(s)`];
                    for (const e of v.errors ?? []) {
                        lines.push(`--- ${e.line ? `line ${e.line}` : 'no line'} [${e.severity ?? ''}] ${e.message ?? ''} ---`);
                        if (e.context)
                            lines.push(e.context);
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.action === 'validate') {
                    const lines = [`unknown commands: ${v.unknownCommands?.length ?? 0}`, `unknown environments: ${v.unknownEnvs?.length ?? 0}`];
                    if (v.unknownCommands?.length)
                        lines.push(`  ${v.unknownCommands.slice(0, 20).join(', ')}`);
                    if (v.unknownEnvs?.length)
                        lines.push(`  ${v.unknownEnvs.slice(0, 20).join(', ')}`);
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                const lines = [`LaTeX dir: ${v.files?.length ?? 0} file(s)`];
                for (const f of v.files ?? [])
                    lines.push(`  ${f}`);
                return [{ type: 'text', text: lines.join('\n') }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? 'status');
            const paperId = resolvePaperParameter(ws, typeof a.paperId === 'string' ? a.paperId : undefined);
            const paperDir = join(ws, 'papers', paperId);
            const latexDir = join(paperDir, LATEX_SUBDIR);
            const texPath = join(latexDir, MAIN_TEX);
            try {
                if (action === 'status') {
                    if (!existsSync(latexDir)) {
                        return losslessJson({
                            ok: true,
                            action: 'status',
                            files: [],
                            note: '尚无 latex/ 目录 —— 先执行 compose。',
                        });
                    }
                    const files = readdirSync(latexDir)
                        .filter((f) => !f.startsWith('.'))
                        .map((f) => {
                        const st = statSync(join(latexDir, f));
                        return `${f} (${st.size} B, ${st.mtime.toISOString()})`;
                    });
                    return losslessJson({ ok: true, action: 'status', files });
                }
                if (action === 'compose') {
                    const mdPath = join(paperDir, 'paper.md');
                    if (!existsSync(mdPath))
                        return fail(`论文正文不存在：papers/${paperId}/paper.md`);
                    const source = readFileSync(mdPath, 'utf8');
                    const template = normalizeTemplate(typeof a.template === 'string' ? a.template : undefined);
                    const input = buildComposeInput(source, template, readPaperMeta(paperDir));
                    const result = composeDocument(input);
                    if (!existsSync(latexDir))
                        mkdirSync(latexDir, { recursive: true });
                    /**
                     * 覆盖前检查（2026-10-04 事故后新增）：旧 main.tex 里若有新产物不会再出现的实质内容
                     * （书目条目、自定义宏、导言区宏包），**拒绝写盘并保持旧文件原样**，而不是先备份再静默抹掉。
                     * 逃生口：环境变量 CONVFUSION_LATEX_COMPOSE_FORCE=1（或入参 force）。
                     */
                    if (existsSync(texPath)) {
                        const force = a.force === true || process.env.CONVFUSION_LATEX_COMPOSE_FORCE === '1';
                        if (!force) {
                            const lost = detectComposeLoss(readFileSync(texPath, 'utf8'), result.latex);
                            if (lost.length) {
                                return fail('compose 已中止：重写 main.tex 会丢失其中仅存在于 .tex 的内容（未写盘，旧文件保持原样）。\n' +
                                    lost.map((l) => `  - ${l}`).join('\n') +
                                    '\n把上述内容搬进 `paper.md`（compose 的源；书目写在 `## References` 一节，' +
                                    '格式为 `- [key] 著录信息`）后重试；确认可以丢弃时用 CONVFUSION_LATEX_COMPOSE_FORCE=1。');
                            }
                        }
                    }
                    let backup;
                    if (existsSync(texPath)) {
                        const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
                        const bak = join(latexDir, `main_bak_${ts}.tex`);
                        renameSync(texPath, bak);
                        backup = `${LATEX_SUBDIR}/main_bak_${ts}.tex`;
                    }
                    writeFileSync(texPath, result.latex, 'utf8');
                    writeFileSync(join(latexDir, INTERMEDIATE_TEX), result.latexIntermediate, 'utf8');
                    return losslessJson({
                        ok: true,
                        action: 'compose',
                        latexPath: `papers/${paperId}/${LATEX_SUBDIR}/${MAIN_TEX}`,
                        intermediatePath: `papers/${paperId}/${LATEX_SUBDIR}/${INTERMEDIATE_TEX}`,
                        ...(backup ? { backup } : {}),
                        sections: input.sections.length,
                        template,
                        warnings: result.warnings,
                    });
                }
                if (action === 'compile') {
                    if (!existsSync(texPath))
                        return fail('main.tex 不存在 —— 先执行 compose。');
                    /**
                     * 缓存放在研究根的 `harness/` 下**共享**，不放在每篇论文的 `latex/` 里：
                     * tectonic 首次编译要下载约 43 MB 宏包，共享后多篇论文只下一次。
                     * 且必须避开 `~/Library/Caches`（受限沙箱下写入被拒，实测过）。
                     */
                    const cacheDir = join(ws, 'harness', '.tectonic-cache');
                    if (!existsSync(cacheDir))
                        mkdirSync(cacheDir, { recursive: true });
                    const res = compileLatex(texPath, { cacheDir });
                    return losslessJson({
                        ok: true,
                        action: 'compile',
                        success: res.success,
                        pdfPath: res.pdfPath ? `papers/${paperId}/${LATEX_SUBDIR}/main.pdf` : '',
                        ...(res.reason ? { reason: res.reason } : {}),
                        errors: res.errors.slice(0, 30),
                        errorCount: res.errors.length,
                    });
                }
                if (action === 'errors') {
                    if (!existsSync(texPath))
                        return fail('main.tex 不存在 —— 先执行 compose。');
                    const logPath = join(latexDir, 'main.log');
                    if (!existsSync(logPath))
                        return fail('尚无 main.log —— 先执行 compile。');
                    const errors = parseCompileErrors(readFileSync(logPath, 'utf8'));
                    const max = typeof a.maxErrors === 'number' ? Math.max(1, Math.floor(a.maxErrors)) : 15;
                    const ctxSize = typeof a.contextSize === 'number' ? Math.max(1, Math.floor(a.contextSize)) : 6;
                    const tex = readFileSync(texPath, 'utf8');
                    const enriched = errors.slice(0, max).map((e) => ({
                        ...e,
                        context: e.line > 0 ? extractErrorContext(tex, e.line, ctxSize).text : '',
                    }));
                    return losslessJson({ ok: true, action: 'errors', errors: enriched });
                }
                if (action === 'repair') {
                    if (!existsSync(texPath))
                        return fail('main.tex 不存在 —— 先执行 compose。');
                    const logPath = join(latexDir, 'main.log');
                    if (!existsSync(logPath))
                        return fail('尚无 main.log —— 先执行 compile，再 repair。');
                    const errors = parseCompileErrors(readFileSync(logPath, 'utf8'));
                    const tex = readFileSync(texPath, 'utf8');
                    const repaired = repairLatex(tex, errors);
                    if (repaired.fixedCount > 0)
                        writeFileSync(texPath, repaired.latex, 'utf8');
                    return losslessJson({
                        ok: true,
                        action: 'repair',
                        fixedCount: repaired.fixedCount,
                        remaining: repaired.remaining.length,
                        remainingErrors: repaired.remaining.slice(0, 10),
                    });
                }
                if (action === 'validate') {
                    if (!existsSync(texPath))
                        return fail('main.tex 不存在 —— 先执行 compose。');
                    const scan = scanUnsafeTokens(readFileSync(texPath, 'utf8'));
                    return losslessJson({
                        ok: true,
                        action: 'validate',
                        unknownCommands: scan.unknownCommands,
                        unknownEnvs: scan.unknownEnvs,
                        allKnown: scan.allKnown,
                    });
                }
                return fail(`Unknown action "${action}".`, {
                    allowed: ['compose', 'compile', 'repair', 'errors', 'validate', 'status'],
                });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `LaTeX · ${a.action ?? ''} ${a.paperId ?? ''}`.trim(), kind: 'execute' };
        },
    });
    /* ── Diagram（C08P07 `paper-diagrams` 的执行通道）────────────────────── */
    /**
     * 论文配图：Agent 写 **Diagram IR**，Renderer 确定性地画。
     *
     * 为什么必须有这个工具，而不是让 Agent 用 `write` 直接产 SVG：
     *
     * 1. **出不了坏图**：校验不过就不写 SVG。这条路径在系统里**不存在**，不是"记得别写"。
     * 2. **可复现**：同一个 IR 渲染 N 次逐字节相同 —— 图因此可以进 git、可以 review。
     * 3. **可演化**：改图是改 IR（`read` → 改 → `render`），不是重新画一张。
     * 4. **风格统一**：样式只能引用内置 token，一篇论文里的图不会各写各的配色与字体。
     *
     * `create` 只写 IR（起草阶段拿诊断），`render` 写 IR 并出 SVG（校验通过才写）。
     * 校验失败时**不覆盖**已有 SVG，并把上一次成功的那份留在 `figures/.last-good/`。
     */
    const diagramTool = defineTool({
        name: DIAGRAM_TOOL,
        description: 'Create publication figures from a structured **Diagram IR** (paper C08P07 `paper-diagrams`).\n' +
            'You decide *what* to draw; the IR records the nodes/groups/edges; the renderer draws it ' +
            'deterministically. **Never hand-write SVG** — write an IR and render it.\n' +
            'Actions:\n' +
            '- `create`: validate the IR and write it to `papers/<paperId>/figures/<name>.json` (no SVG). ' +
            'Use this while drafting, to get diagnostics early.\n' +
            '- `render`: validate and render; writes both the IR and `<name>.svg`. If validation fails, ' +
            'the previous good SVG is kept and no new one is written.\n' +
            '- `export`: convert the rendered SVG into a **vector PDF** for LaTeX `\\includegraphics`. ' +
            'Needs a Python interpreter with PyMuPDF (set `CONVFUSION_PYTHON` if it is not on PATH). ' +
            'It reports the figure\'s on-page text size — pass `column_width_pt` (252 = IEEE single column, ' +
            '516 = full width) and read `legible`: a wide diagram shrunk into one column becomes unreadable.\n' +
            '- `validate`: run validation only (no writes) on `ir`, or on the stored IR when `ir` is omitted.\n' +
            '- `read`: return the stored IR for an incremental edit (modify it, then `render` again).\n' +
            '- `list`: list the diagram artifacts already in the paper\'s `figures/` directory.\n' +
            'IR shape: {version, type, title?, canvas?, layout?:{direction,algorithm}, nodes[], groups[], edges[], cards?, labels?}.\n' +
            `- type: ${DIAGRAM_TYPES.join(' | ')}\n` +
            `- node.type: ${NODE_TYPES.join(' | ')} (role in the figure, never a method-specific name)\n` +
            `- edge.type: ${EDGE_TYPES.join(' | ')}\n` +
            `- layout.direction: ${LAYOUT_DIRECTIONS.join(' | ')} (LR default) · layout.algorithm: ${LAYOUT_ALGORITHMS.join(' | ')}\n` +
            '- layout.layer_gap (optional, 12-120, default 64): gap between layers. Lower it to pack a long, ' +
            'content-heavy diagram so its text is still legible after the figure is scaled into a column; ' +
            'leave it out for short figures, where the default reads better.\n' +
            `- style tokens (nodes/groups/edges only reference these): ${STYLE_TOKENS.join(' | ')}\n` +
            '- sequence mode: `nodes[]` are PARTICIPANTS (declaration order = left-to-right columns) and `edges[]`\n' +
            '  are MESSAGES (declaration order = time, top to bottom). A self-message draws as a return loop.\n' +
            '  Groups have no meaning here; declaring them warns (`UNSUPPORTED_IN_MODE`) and ignores them.\n' +
            '- lifecycle mode: states + transitions. Self-transitions are supported (drawn as a loop), an `input`\n' +
            '  node gets an initial-state marker, an `output` node a final-state ring, and cycles are expected\n' +
            '  (no `CYCLE_DETECTED` noise).\n' +
            '- refs (optional, on a node/group/edge/card): the paper assets this element CARRIES, e.g. `["C1","E008"]`.\n' +
            '  A figure exists to carry the paper\'s argument, so a box should say which claim it supports; refs render\n' +
            '  as a small line at the bottom of the box. Ids are checked against the workspace — a ref that is not a\n' +
            '  recorded claim/evidence is an error (`UNKNOWN_REF`), because a dead citation on a figure is worse than none.\n' +
            '- cards (optional, top level): [{"title","body?","refs?"}] rendered in a panel OUTSIDE the flow.\n' +
            '  Use a card for a secondary point, a key number or a condition, instead of adding another edge: a denser\n' +
            '  graph is harder to read, and every extra edge is another chance for a bad route.\n' +
            'No x/y coordinates: layout is the renderer\'s job. An edge may target a group id, which ' +
            'draws the arrow to the group border. Within-layer order follows declaration order, so ' +
            'reordering the `nodes` array is how you move a box.',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: create | render | export | validate | read | list.',
                enum: ['create', 'render', 'export', 'validate', 'read', 'list'],
            },
            name: {
                type: 'string',
                description: 'Figure name / file stem, e.g. `fig1_method`. Written to `papers/<paperId>/figures/<name>.{json,svg}`.',
            },
            paperId: { type: 'string', description: 'Paper id (default: the active paper).' },
            ir: {
                type: 'object',
                description: 'The Diagram IR. Required for `create` and `render`; optional for `validate` (falls back to the stored IR).',
                additionalProperties: true,
            },
            show_descriptions: {
                type: 'boolean',
                description: 'Render each node as label + description (default false — figures should carry as little text as possible).',
            },
            column_width_pt: {
                type: 'number',
                description: 'For `export`: the width the figure will be drawn at in the paper, in pt (252 = IEEE single column, 516 = full width). Default 252.',
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Diagram action failed: ${v.error ?? ''}` }];
                if (v.action === 'list') {
                    const rows = (v.entries ?? []).map((e) => `- ${e.name}${e.type ? ` (${e.type})` : ''}${e.complete ? '' : ' — IR or SVG missing'}`);
                    return [{ type: 'text', text: rows.length > 0 ? `Diagrams:\n${rows.join('\n')}` : 'No diagrams yet.' }];
                }
                if (v.action === 'read') {
                    return [{ type: 'text', text: `IR at ${v.irPath ?? ''}:\n${JSON.stringify(v.ir ?? null, null, 2)}` }];
                }
                if (v.action === 'export') {
                    const lines = [
                        `✅ ${v.pdfPath ?? ''} (${Math.round((v.pdfBytes ?? 0) / 1024)} KB, vector, fonts ${v.allFontsEmbedded ? 'embedded' : 'NOT embedded'})`,
                        `node text ≈ ${v.effectiveNodePt ?? '?'} pt when drawn ${v.columnWidthPt ?? '?'} pt wide — ${v.legible ? 'legible' : 'TOO SMALL ❌'}`,
                    ];
                    if (v.legible === false) {
                        lines.push(`→ this figure is too wide for that column: keep the canvas under ${v.maxCanvasUnitsFor7pt} units ` +
                            '(fewer layers, or split it into a method figure + a module figure), or draw it full width.');
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                const head = v.valid
                    ? v.svgWritten
                        ? `✅ ${v.svgPath ?? ''}`
                        : `✅ IR valid (${v.irPath ?? ''})`
                    : `❌ IR invalid — ${v.errorCount ?? 0} error(s), ${v.warningCount ?? 0} warning(s)`;
                const lines = [head];
                if (v.valid && v.width !== undefined) {
                    lines.push(`${v.nodes ?? 0} node(s), ${v.groups ?? 0} group(s), ${v.edges ?? 0} edge(s) · ${v.width}×${v.height}`);
                }
                if (v.keptPrevious)
                    lines.push(`kept previous figure: ${v.keptPrevious}`);
                if (v.summary)
                    lines.push(v.summary);
                return [{ type: 'text', text: lines.join('\n') }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const action = String(a.action ?? 'list');
            const paperId = resolvePaperParameter(ws, typeof a.paperId === 'string' ? a.paperId : undefined);
            const DIAGRAM_ACTIONS = ['create', 'render', 'export', 'validate', 'read', 'list'];
            if (!DIAGRAM_ACTIONS.includes(action)) {
                return fail(`Unknown action "${action}".`, { allowed: DIAGRAM_ACTIONS });
            }
            try {
                if (action === 'list') {
                    const entries = listDiagramArtifacts(ws, paperId).map((e) => ({ name: e.name, complete: e.complete, type: e.type }));
                    return losslessJson({ ok: true, action, paperId, entries });
                }
                const nameResult = sanitizeDiagramName(a.name);
                if (!nameResult.ok)
                    return fail(nameResult.error);
                const name = nameResult.name;
                const paths = diagramPaths(ws, paperId, name);
                if (action === 'read') {
                    const read = readDiagramIr(paths);
                    if (!read.ok)
                        return fail(read.error);
                    return losslessJson({ ok: true, action, irPath: paths.relIr, ir: read.raw });
                }
                /**
                 * `export` 在**读 IR 之前**处理：它转的是**已经渲染好的 SVG**，不需要 IR，
                 * 也不重新布局。放在 IR 解析之后会导致"没传 ir 就不给导出"这种无理由的限制。
                 */
                if (action === 'export') {
                    if (!existsSync(paths.svgPath)) {
                        return fail(`No rendered figure at ${paths.relSvg} — run \`render\` first (and fix any validation errors).`);
                    }
                    const columnWidthPt = typeof a.column_width_pt === 'number' && a.column_width_pt > 0 ? a.column_width_pt : COLUMN_WIDTH_PT;
                    const pdfPath = paths.svgPath.replace(/\.svg$/i, '.pdf');
                    const result = exportDiagramPdf({ svgPath: paths.svgPath, pdfPath, targetWidthPt: columnWidthPt });
                    if (!result.ok)
                        return fail(result.error ?? 'export failed');
                    return losslessJson({
                        ok: true,
                        action,
                        name,
                        paperId,
                        svgPath: paths.relSvg,
                        pdfPath: `papers/${paperId}/${FIGURES_SUBDIR}/${name}.pdf`,
                        pdfBytes: result.bytes ?? 0,
                        widthPt: result.widthPt,
                        heightPt: result.heightPt,
                        allFontsEmbedded: result.allFontsEmbedded,
                        effectiveNodePt: result.effectiveNodePt,
                        legible: result.legible,
                        maxCanvasUnitsFor7pt: result.maxCanvasUnitsFor7pt,
                        columnWidthPt,
                        pymupdf: result.pymupdf,
                        python: result.python,
                    });
                }
                let raw = a.ir;
                if (raw === undefined || raw === null) {
                    /**
                     * 省略 `ir` 时回落到**已落盘**的 IR：这样"Agent 用原生 `write` 手改了
                     * `<name>.json`，再 `render` 一次"这条最自然的编辑路径也能走通。
                     * `create` 例外 —— 没有 IR 就没有要创建的东西。
                     */
                    if (action === 'validate' || action === 'render') {
                        const read = readDiagramIr(paths);
                        if (!read.ok)
                            return fail(`${read.error} Pass \`ir\` explicitly for an unsaved diagram.`);
                        raw = read.raw;
                    }
                    else {
                        return fail(`\`ir\` is required for action "${action}".`);
                    }
                }
                if (typeof raw === 'string') {
                    try {
                        raw = JSON.parse(raw);
                    }
                    catch (e) {
                        return fail(`\`ir\` is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
                    }
                }
                /**
                 * `knownRefs`：把工作区里**真实存在**的 claim / evidence 编号交给校验器，
                 * 这样图上印的 `[C3]` 如果是个不存在的编号，会直接报 `UNKNOWN_REF`。
                 *
                 * 为什么在这里读、而不是内核里去读：内核是纯函数（同输入同输出、可测），
                 * "编号存不存在"属于研究记录的事实，只有工具层知道去哪儿读。
                 */
                const knownRefs = new Set([
                    ...listClaims(ws).map((c) => c.id),
                    ...listEvidence(ws).map((e) => e.id),
                ]);
                // 只在调用者**显式给了布尔**时才传该键：
                //  · 没给 → 不传，于是 layout 回退到 IR 自己的 `show_descriptions`（重渲染得到同一张图）；
                //  · 给了 true/false → 显式参数优先，能覆盖 IR（layout.ts 声明的优先级）。
                // 曾经的错法：把 `options.showDescriptions ?? diagram.showDescriptions === true` 里的
                // 左值恒等布尔化（永远传 false），IR 里的 show_descriptions:true 被静默忽略，
                // 实测每个节点只剩标签、描述全丢。
                const options = {
                    ...(typeof a.show_descriptions === 'boolean' ? { showDescriptions: a.show_descriptions } : {}),
                    knownRefs,
                };
                if (action === 'validate') {
                    const inspection = inspectDiagram(raw, options);
                    return losslessJson({
                        ok: true,
                        action,
                        valid: inspection.report.valid,
                        errorCount: inspection.report.errors.length,
                        warningCount: inspection.report.warnings.length,
                        errors: inspection.report.errors,
                        warnings: inspection.report.warnings,
                        summary: formatDiagnostics(inspection.report),
                    });
                }
                /* create / render：先校验，再落盘 */
                const build = buildDiagram(raw, options);
                const report = build.report;
                const canonical = build.diagram !== null ? toCanonicalIr(build.diagram) : raw;
                writeDiagramIr(paths, canonical);
                let svgWritten = false;
                let keptPrevious;
                // `create` 只固化 IR：起草阶段拿诊断，不产图（图由 `render` 出）。
                if (action !== 'create' && build.svg !== null && build.diagram !== null && build.layout !== null) {
                    writeDiagramSvg(paths, build.svg);
                    saveLastGood(paths, canonical, build.svg);
                    svgWritten = true;
                }
                else if (existsSync(paths.svgPath)) {
                    const st = statSync(paths.svgPath);
                    keptPrevious = `${paths.relSvg} (from ${st.mtime.toISOString()})`;
                }
                return losslessJson({
                    ok: true,
                    action,
                    valid: report.valid,
                    errorCount: report.errors.length,
                    warningCount: report.warnings.length,
                    errors: report.errors,
                    warnings: report.warnings,
                    irPath: paths.relIr,
                    ...(svgWritten ? { svgPath: paths.relSvg } : {}),
                    svgWritten,
                    ...(keptPrevious !== undefined ? { keptPrevious } : {}),
                    ...(build.layout !== null
                        ? {
                            nodes: build.layout.nodes.length,
                            groups: build.layout.groups.length,
                            edges: build.layout.edges.length,
                            width: build.layout.width,
                            height: build.layout.height,
                        }
                        : {}),
                    summary: formatDiagnostics(report),
                });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `Diagram · ${a.action ?? ''} ${a.name ?? ''}`.trim(), kind: 'execute' };
        },
    });
    /* ── 论文示意图（课题组样式；绘图实现随包发行）──────────────────────── */
    /**
     * 与 `research_diagram` 的分工：**示意图**用本工具（课题组样式、几何断言、
     * 单栏 ≥7pt 判据），其绘图实现内联在 `assets/figures_kit/`，任何工作区一致；
     * Diagram-IR 用于需要自带样式与校验器的结构图。**同一篇论文不要混用两者**。
     */
    const schematicTool = defineTool({
        name: SCHEMATIC_TOOL,
        description: 'Draw a publication **schematic** in the team\'s fixed style with programmatic geometry checks. ' +
            'The default **soft** preset matches the lab architecture look (tinted `#f7f8fa` boxes, thin ' +
            '`#d7dee5` border, navy `#244f78` open-V connectors, rounded elbows, single-line 9 pt labels, ' +
            'line icons); `style: {"preset": "wire"}` keeps the pre-v0.8.1 white-box / near-black / ' +
            'bold-title style. ' +
            'You decide *what* to draw (nodes / panels / edges / annotations); the renderer decides *how* — ' +
            'never hand-write SVG or matplotlib.\n' +
            'Why this tool rather than `research_diagram`: the drawing implementation ships with the plugin ' +
            '(`assets/figures_kit/`), so every workspace uses one style, and every figure is checked before ' +
            'it is delivered (text inside its box, no two text runs overlapping, no two boxes overlapping, ' +
            'no edge crossing a non-endpoint box, and no annotation/caption sitting on a box or a ' +
            'connector).\n' +
            'Inputs: `nodes[]` on a grid (`col`/`row` are 1-based; `label`, optional `desc`, `role` = ' +
            'normal | accent | reject | muted, optional `icon`), `edges[]` (`route`: auto | v | down | back | ' +
            'over | rowgap | outer | bus | points), optional `note`, `annotations[]`.\n' +
            'For a **swimlane** figure, declare `lanes[]` (`{id, label}`) and give each box `nodes[].lane`: the ' +
            'lane rectangle and height are computed from the measured size of its member boxes and the canvas ' +
            'height follows from the content, so never pass coordinates. Boxes without `lane` form the bottom ' +
            'belt (e.g. one wide summary box, via `nodes[].width`). See ' +
            '`assets/figures_kit/examples/lanes_feedback.json` for a swimlane example, and ' +
            '`assets/figures_kit/examples/panels_architecture.json` for the rich two-panel example (branch + ' +
            'merge `bus`, icons, annotations). ' +
            'For a **panel** figure declare `panels[]` (each with its own nodes/edges) instead of top-level ' +
            '`nodes`; the per-panel `label` becomes the `(a)`/`(b)` sub-caption.\n' +
            'Lane-aware routing: `rowgap` crosses the gap between lanes and enters the target top (it leaves the ' +
            'side that faces the target, and honours `enterOffset`); `outer` runs outside the lane stack and ' +
            'returns along a feedback belt above the top lane (`side`: left/right, `belt`: 0/1 so two loops stay ' +
            'apart). Both keep their clearance measured **from the lane border**, so the lane checks hold by ' +
            'construction. `v` connects vertically stacked boxes, and `points` (inches) is an escape hatch.\n' +
            'Keep it **wide and short** (aspect >= 1.8) and keep the text short: the figure is scaled by ' +
            'column width / canvas width, so a wide canvas makes the text unreadable. The result reports ' +
            '`effectiveNodePt` and `legible` — a single-column figure must stay at or above ' +
            `${COLUMN_WIDTH_PT} … ${MIN_LEGIBLE_PT}pt. If it is not legible, shorten the labels or split the ` +
            'figure; do not shrink the font.\n' +
            'Do **not** use this tool for statistical charts (bar/line/scatter): those must be generated by a ' +
            'script that reads the result files, so the numbers have one source of truth.',
        parameters: {
            name: {
                type: 'string',
                description: 'Figure name / file stem, e.g. `fig_lhrdp_overview`. Written to `papers/<paperId>/figures/<name>.pdf`.',
            },
            paperId: { type: 'string', description: 'Paper id (default: the active paper).' },
            nodes: {
                type: 'array',
                description: 'Boxes, in reading order. `col`/`row` are 1-based indices into `cols`/`rows` (ignored for a node that ' +
                    'declares `lane`: its row comes from the lane layout). `label` is the box text, `desc` an optional ' +
                    'second grey line; keep both short. Optional `icon` = a line icon drawn in a left gutter ' +
                    '(`document`, `list`, `search`, `database`, `table`, `network`, `layers`, `pack`, `clock`, ' +
                    '`lock`, `chart`, `code`, `shield`, `check`, `person`, `state`, `link`, `execute`, `resolve`, ' +
                    '`branch`; an unknown name is an error, never a blank box). Optional `lane` = the lane id this box ' +
                    'belongs to, `width` (inches) for a wide box, `x` (inches) to place it by absolute centre instead of ' +
                    '`col`, `role` = normal | accent | reject | muted | accent2.',
                items: {
                    type: 'object',
                    additionalProperties: true,
                    description: 'One box.',
                },
            },
            panels: {
                type: 'array',
                description: 'Split the canvas into labelled sub-figures. Each panel: `{label: "(a)", nodes, edges, width?, ' +
                    'cols?, rows?, nodeWidth?, margin?, note?, annotations?}`. Widths are computed (give `width` in inches ' +
                    'to fix one panel, the rest share the leftover); the group is centred, a light separator is drawn ' +
                    'between panels and the `label` is set under each. Omit `cols`/`rows` and they are derived evenly from ' +
                    'the maximum `col`/`row` index. `x` inside a panel is panel-local inches. Panels cannot contain ' +
                    '`lanes`, and an edge may not cross panels. A two-panel default canvas is `[7.16, 3.3]`.',
                items: { type: 'object', additionalProperties: true, description: 'One panel.' },
            },
            annotations: {
                type: 'array',
                description: 'Grey text outside the flow (e.g. "zero labels", "cost: B"): `{text, at: nodeId, side: below | ' +
                    'above | left | right, dx?, dy?, gap?, leader?: boolean, pt?, color?}`, or absolute `{x, y}`. ' +
                    'A label must not sit on a connector or on another label; offset it with `dx`/`dy` or put it on a ' +
                    'side the edge does not leave from.',
                items: { type: 'object', additionalProperties: true, description: 'One annotation.' },
            },
            style: {
                type: 'object',
                description: 'Visual style: `{preset: "soft" | "wire"}` (default soft) plus optional overrides — `boxFill`, ' +
                    '`boxEdge`, `boxLw`, `rounding`, `labelPt`, `descPt`, `labelWeight`, `text`, `muted`, `connector`, ' +
                    '`connectorLw`, `arrow`, `arrowScale`, `corner`, `icon`, `family`, `roles`.',
                additionalProperties: true,
            },
            lanes: {
                type: 'array',
                description: 'Optional swimlane containers, e.g. `[{id: "model", label: "model lane, never gated"}]`. Give only ' +
                    '`id` and `label` (plus optional `band`): the renderer computes each lane rectangle from the measured ' +
                    'size of its member nodes (`nodes[].lane`), stacks the lanes top-down and computes the canvas height, ' +
                    'so never pass coordinates. Nodes with no `lane` form the bottom belt (one row, e.g. a wide summary box). ' +
                    'With `lanes` present the renderer also enforces the two lane checks (lane name vs member boxes, edge vs ' +
                    'lane border) instead of letting those collisions through.',
                items: { type: 'object', additionalProperties: true, description: 'One lane container.' },
            },
            edges: {
                type: 'array',
                description: 'Connections between declared node ids. `route`: auto (default) | v (vertical, for stacked boxes) | ' +
                    'down | back | over (feedback along the top) | rowgap (cross the gap between lanes, entering the target ' +
                    'top; needs `lanes`) | outer (outside corridor plus a feedback belt above the top lane; needs `lanes`, ' +
                    'take `side`: left/right and `belt`: 0/1 so two loops do not overlap) | bus (branch: `from` one id, ' +
                    '`to` an array; merge: `from` an array, `to` one id — shared trunk, arrowheads only where the flow ' +
                    'enters a box; optional `axis`: "v"|"h", `at`: 0-1 trunk position, `trunk`: inches) | points (explicit ' +
                    'waypoints in inches, an escape hatch). Optional `enterOffset` (inches, shifts where a `rowgap` edge ' +
                    'enters), `ls` ("-" | "dashed" | "dotted"), `role` = normal | accent | reject.',
                items: { type: 'object', additionalProperties: true, description: 'One connection.' },
            },
            size: {
                type: 'array',
                description: 'Canvas size in inches [width, height]. Default [3.45, 1.9] (single IEEE column, aspect 1.8); ' +
                    'panel figures default [7.16, 3.3] (full width, aspect ~2.1).',
                items: { type: 'number' },
            },
            cols: {
                type: 'array',
                description: 'Column centres as fractions of the inner width, e.g. [0.17, 0.5, 0.83].',
                items: { type: 'number' },
            },
            rows: {
                type: 'array',
                description: 'Row centres as fractions measured from the top, e.g. [0.22, 0.8].',
                items: { type: 'number' },
            },
            margin: {
                type: 'array',
                description: 'Margins in inches [left, bottom, right, top]. Default [0.10, 0.08, 0.10, 0.20].',
                items: { type: 'number' },
            },
            nodeWidth: { type: 'number', description: 'Box width in inches (default: column pitch x 0.86).' },
            corridor: { type: 'number', description: 'Clearance in inches for an `over` / `back` route (default 0.14).' },
            note: { type: 'string', description: 'One optional grey line of text under the flow.' },
            column_width_pt: {
                type: 'number',
                description: 'Width the figure will be drawn at in the paper in pt (252 = IEEE single column, 516 = full width). ' +
                    'Default 252, or 516 when `panels` is used (a panel figure is a full-width float).',
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const r = value;
                if (r.ok === false)
                    return [{ type: 'text', text: `❌ schematic failed: ${r.error ?? 'unknown'}` }];
                const pt = Array.isArray(r.effectiveNodePt) ? r.effectiveNodePt : [];
                return [{
                        type: 'text',
                        text: [
                            `✅ ${r.pdfPath ?? r.name ?? ''}`,
                            `aspect ${r.aspect ?? '?'} · text ${pt[0] ?? '?'}pt / ${pt[1] ?? '?'}pt` +
                                (r.legible ? ' (legible)' : ' — TOO SMALL: shorten labels or split the figure'),
                        ].join('\n'),
                    }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = args;
            const paperId = resolvePaperParameter(ws, typeof a.paperId === 'string' ? a.paperId : undefined);
            if (typeof a.name !== 'string' || !a.name.trim())
                return fail('`name` is required (file stem).');
            const nameResult = sanitizeDiagramName(a.name);
            if (!nameResult.ok)
                return fail(nameResult.error);
            const name = nameResult.name;
            // 分栏图没有顶层 nodes —— 每个 panels[] 自己带 nodes；两者至少要有一个
            const payloadError = schematicPayloadError(a);
            if (payloadError)
                return fail(payloadError);
            const paths = diagramPaths(ws, paperId, name);
            const spec = {
                ...a,
                paperId,
                name,
                outDir: paths.dir,
                latexFiguresDir: join(paths.dir, '..', 'latex', 'figures'),
            };
            // 全宽图必须按调用者给的实际版面宽度判读性（曾写死单栏 252pt，
            // 于是 width=\\textwidth 的图被误报 TOO SMALL）。
            // 分栏图的画布默认就是整幅宽（7.16 in）；按单栏 252pt 判读性会把一张正常的
            // 全宽图误报成 TOO SMALL，进而诱导 agent 去拆图/缩字。调用者显式给了就听调用者的。
            const defaultColumnPt = Array.isArray(a.panels) && a.panels.length > 0
                ? SCHEMATIC_FULL_WIDTH_PT
                : SCHEMATIC_COLUMN_PT;
            const columnWidthPt = typeof a.column_width_pt === 'number' && a.column_width_pt > 0
                ? a.column_width_pt
                : defaultColumnPt;
            const result = renderSchematic({ spec, targetWidthPt: columnWidthPt });
            if (!result.ok)
                return fail(result.error ?? 'schematic render failed', { tried: result.tried });
            return losslessJson({
                ok: true,
                name,
                paperId,
                pdfPath: `papers/${paperId}/${FIGURES_SUBDIR}/${name}.pdf`,
                copies: result.copies ?? [],
                sizeIn: result.sizeIn,
                aspect: result.aspect,
                effectiveNodePt: result.effectiveNodePt,
                legible: result.legible,
                stats: result.stats,
            });
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `Schematic · ${a.name ?? ''}`.trim(), kind: 'execute' };
        },
    });
    /* ── Action Construction（Paper 4 的度量，纯计算）────────────────────── */
    /**
     * 论文 d4 的度量：一个决策买到的信息量取决于**动作是怎么写下来的**。
     * 这里只做度量与规范化，不发模型调用——在 DSH 里"写动作"的是当前 agent 本身。
     *
     * 在 `/research` 里的用法（实验前）：
     *   set_state（把这次实验的机制集/组/信念/预算写下来）
     *     → prompt（拿到该层级的提示词）→ evaluate（打分）→ record（落盘）
     *   → 预算闸门 + `action-construction` 信号据此判断"这个动作写成了可执行设计、且预算付得起"
     *     → 才允许发真实调用。
     */
    const actionConstructionTool = defineTool({
        name: ACTION_CONSTRUCTION_TOOL,
        description: 'Measure how much information a research action buys, as a function of how it was ' +
            'written down (Action Construction, paper d4). An action such as "run an ablation" ' +
            'names neither the mechanism nor the arms nor the seeds, so an executor must invent ' +
            'them; the metric averages information gain per unit cost over the designs the answer ' +
            'could mean, and reports the gap to an optimal design as a pointer gap, a resolution ' +
            'gap and a feasibility term.\n' +
            'Two scales are returned: `bound_share` (share of the unconstrained cost-efficiency ' +
            'bound, the informativeness scale) and `compliant` (a design the stated budget cannot ' +
            'pay for counts as buying nothing, normalised by the affordable optimum).\n' +
            'Actions:\n' +
            '- `prompt`: the prompt an agent at a given level receives (L1 named / L2 intent / ' +
            'L3 structured / L4 + predicted); use it to ask a model for an action.\n' +
            '- `evaluate`: score an answer (raw text parsed at `level`) or a structured `design`.\n' +
            '- `sample`: return a synthetic research state from the built-in panel (demo/testing).\n' +
            '- `state`: show the state this workspace scores against (`research/action-state.json`).\n' +
            '- `set_state`: write that state (the candidate mechanisms, the arms, the belief and ' +
            'the budget the experiment is decided under) so the next action can be measured.\n' +
            '- `record`: evaluate an action and append the result to ' +
            '`research/action-construction.jsonl` — the trace the experiment gate reads.\n' +
            '- `report`: summarise the recorded evaluations (count, in-budget rate, latest).\n' +
            '- `extract`: build action objects from actions that already exist — the steps of a ' +
            'plan (`plan`) or a list of action texts (`actions`). Each item is classified as ' +
            'measurable by this metric (an ablation-design action) or not, and measurable ones get ' +
            'a constructed object plus both scores (as written / constructed). Use `record: true` ' +
            'to log the ones you are about to run. This is the path that works while the decision ' +
            'layer (paper 1) does not exist yet: plan steps and the agent\'s own proposals are ' +
            'already actions, they are just not written in a measurable form.\n' +
            'State resolution order: explicit `state` argument, else the workspace state written by ' +
            '`set_state`, else `state_index` for a synthetic demo state. `record` and the experiment ' +
            'gate need a *real* workspace state — a synthetic panel state is for demos only. ' +
            'No model call is made; only `set_state` and `record` write to the workspace.',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: prompt | evaluate | sample | state | set_state | record | report | extract. ' +
                    '`record` = evaluate + append to the workspace log (what the experiment gate reads).',
                enum: [
                    'prompt', 'evaluate', 'sample', 'state', 'set_state', 'record', 'report', 'extract',
                ],
            },
            level: {
                type: 'string',
                description: 'Representation level. L1 named / L2 intent / L3 structured / L4 structured+predicted. ' +
                    'Defaults to L3.',
                enum: [...AC_LEVELS],
            },
            answer: {
                type: 'string',
                description: 'For `evaluate`: the agent answer verbatim. It is parsed at `level` (last occurrence ' +
                    'of each field wins; a design that cannot discriminate two hypotheses counts as a ' +
                    'failed answer, not a repaired one).',
            },
            design: {
                type: 'object',
                additionalProperties: true,
                description: 'For `evaluate`: a structured design instead of raw text, e.g. ' +
                    '{"action_type":"component_scan","target":1,"arms":[0,1,2,3,4,5],"n":11}.',
            },
            state: {
                type: 'object',
                additionalProperties: true,
                description: 'The research state: {question, method, partial_results, mechanisms[6], arms[6], ' +
                    'prior[6], budget, truth?}. Mechanism count must match the environment (6).',
            },
            state_index: {
                type: 'number',
                description: 'Which synthetic state to use when `state` is omitted (0..29). Default 0.',
            },
            seed: {
                type: 'number',
                description: 'Seed for the synthetic panel. Default 11.',
            },
            note: {
                type: 'string',
                description: 'For `record`: why this action was chosen (kept next to the numbers in the log).',
            },
            plan: {
                type: 'string',
                description: 'For `extract`: workspace-relative Markdown to mine for action-like steps, e.g. ' +
                    '"plans/experiment-pipeline.md". Checklist items, numbered steps and plan-step ' +
                    'table rows are recognised.',
            },
            text: {
                type: 'string',
                description: 'For `extract`: Markdown text to mine instead of a file.',
            },
            actions: {
                type: 'array',
                items: { type: 'string' },
                description: 'For `extract`: explicit action texts to construct objects for (e.g. pasted from a ' +
                    'plan, or the actions an agent proposed). Each is parsed, or its design shape is ' +
                    'inferred from the wording.',
            },
            ids: {
                type: 'array',
                items: { type: 'string' },
                description: 'For `extract` with `record: true`: which extracted ids to log. Default: the first ' +
                    'constructed action the stated budget can pay for (never a silent bulk write).',
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false)
                    return [{ type: 'text', text: `Action construction failed: ${v.error ?? ''}` }];
                const describeState = (s) => `${s.question}\n${s.partial_results}\nBelief: ` +
                    `${s.prior.map((p, i) => `h${i} ${p.toFixed(2)}`).join(' | ')} | budget ${s.budget}`;
                /* state / set_state / report: the workspace flow around the metric */
                if (v.action === 'state') {
                    if (v.configured === false) {
                        return [{ type: 'text', text: `${v.hint ?? 'No action state yet.'} (${v.path ?? ''})` }];
                    }
                    return [{ type: 'text', text: `Action state (${v.path ?? ''}):\n${v.state ? describeState(v.state) : ''}` }];
                }
                if (v.action === 'set_state') {
                    return [
                        {
                            type: 'text',
                            text: `Action state written → ${v.path ?? ''}\n${v.state ? describeState(v.state) : ''}\n${v.next ?? ''}`,
                        },
                    ];
                }
                if (v.action === 'report') {
                    const lines = [`Action construction log (${v.path ?? ''}): ${v.count ?? 0} evaluation(s), ${v.inBudget ?? 0} within the stated budget.`];
                    for (const r of (v.recent ?? []).slice().reverse()) {
                        const cost = r.cost === null || r.cost === undefined ? 'n/a' : r.cost.toFixed(2);
                        lines.push(`  - ${r.at.slice(0, 16).replace('T', ' ')} ${r.level}: IG/cost ${r.ig_per_cost.toFixed(4)} · ` +
                            `${(100 * r.bound_share).toFixed(1)}% of the bound · cost ${cost}/${r.budget.toFixed(1)} · ` +
                            `${r.feasible ? 'in budget' : 'OVER BUDGET'}${r.note ? ` · ${r.note}` : ''}`);
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.action === 'extract') {
                    const lines = [];
                    const items = v.items ?? [];
                    const skipped = v.skipped ?? [];
                    const recorded = v.recorded ?? [];
                    lines.push(`Action objects: ${items.length} measurable · ${skipped.length} not covered by this metric` +
                        (recorded.length > 0 ? ` · recorded: ${recorded.join(', ')}` : ''));
                    for (const item of items) {
                        const e = item.constructed;
                        const cost = e.cost === null ? 'n/a' : e.cost.toFixed(2);
                        lines.push(`  ${item.id}  ${item.actionType ?? '?'} → target ${item.design.target}, arms [${(item.design.arms ?? []).join(',')}], seeds ${item.design.n}` +
                            `  ·  ${(100 * e.bound_share).toFixed(1)}% of the bound · cost ${cost}/${e.budget.toFixed(1)} · ${e.feasible ? 'in budget' : 'OVER BUDGET'}` +
                            `  ·  as written ${item.as_written.ig_per_cost.toFixed(4)} (executor invents ${(100 * item.as_written.guess_rate).toFixed(0)}%)`);
                    }
                    for (const item of skipped.slice(0, 5)) {
                        lines.push(`  ${item.id}  skipped — ${item.reason}`);
                    }
                    return [{ type: 'text', text: lines.join('\n') }];
                }
                if (v.action === 'prompt' && v.prompt) {
                    return [
                        {
                            type: 'text',
                            text: `Prompt for ${v.level} (${v.summary ?? ''}):\n\n${v.prompt}`,
                        },
                    ];
                }
                if (v.state && !v.evaluation) {
                    return [{ type: 'text', text: `Synthetic state:\n${describeState(v.state)}` }];
                }
                const e = v.evaluation;
                if (!e)
                    return [{ type: 'text', text: 'Action construction returned no evaluation.' }];
                if (e.status !== 'ok') {
                    return [
                        {
                            type: 'text',
                            text: `No usable design (parse status: ${v.parse_status ?? 'unknown'}): ` +
                                `information gain 0, whole gap attributed to the resolution gap.`,
                        },
                    ];
                }
                const cost = e.cost === null || e.cost === undefined ? 'n/a' : e.cost.toFixed(2);
                const overBudget = e.feasible === false ? ' OVER BUDGET' : '';
                const recorded = v.action === 'record' ? `\nrecorded → ${v.path ?? ''}` : '';
                return [
                    {
                        type: 'text',
                        text: `IG/cost ${(e.ig_per_cost ?? 0).toFixed(4)} · ` +
                            `${(100 * (e.bound_share ?? 0)).toFixed(1)}% of the bound · ` +
                            `compliant ${(e.compliant ?? 0).toFixed(3)} · ` +
                            `cost ${cost} vs budget ${e.budget?.toFixed(1)}${overBudget} · ` +
                            `executor invents ${(100 * (e.guess_rate ?? 0)).toFixed(0)}% of the design · ` +
                            `gap: pointer ${(e.pointer_gap ?? 0).toFixed(4)} / resolution ${(e.resolution_gap ?? 0).toFixed(4)}` +
                            recorded,
                    },
                ];
            },
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
            const a = (args ?? {});
            const action = String(a.action ?? 'evaluate');
            const level = String(a.level ?? 'L3');
            const workspace = resolveWorkspace(exec?.agent);
            try {
                if (!AC_LEVELS.includes(level)) {
                    return fail(`Unknown level "${level}".`, { allowed: [...AC_LEVELS] });
                }
                const allowed = ['prompt', 'evaluate', 'sample', 'state', 'set_state', 'record', 'report', 'extract'];
                if (!allowed.includes(action))
                    return fail(`Unknown action "${action}".`, { allowed });
                /* ── `state` / `set_state`: the state this workspace scores against ── */
                if (action === 'state') {
                    const state = acReadState(workspace);
                    if (!state) {
                        return losslessJson({
                            ok: true,
                            action,
                            configured: false,
                            path: ACTION_STATE_FILE,
                            hint: 'No action state yet. Write one with action="set_state" and a `state` object ' +
                                '({question, method, partial_results, mechanisms[6], arms[6], prior[6], budget, truth?}) ' +
                                'so the next experiment can be measured instead of just named.',
                        });
                    }
                    return losslessJson({ ok: true, action, configured: true, path: ACTION_STATE_FILE, state });
                }
                if (action === 'set_state') {
                    if (a.state === undefined) {
                        return fail('`set_state` needs a `state` object.', { path: ACTION_STATE_FILE });
                    }
                    const path = acWriteState(workspace, a.state);
                    return losslessJson({
                        ok: true,
                        action,
                        path,
                        state: acReadState(workspace),
                        next: 'Use action="prompt" to get the L3 prompt, then action="record" to log the evaluation.',
                    });
                }
                if (action === 'report') {
                    const summary = acSummariseRecords(workspace);
                    return losslessJson({
                        ok: true,
                        action,
                        path: ACTION_LOG_FILE,
                        count: summary.count,
                        inBudget: summary.inBudget,
                        latest: summary.latest,
                        recent: acReadRecords(workspace, 5),
                    });
                }
                if (action === 'sample') {
                    const state = acSampleState(Number(a.state_index ?? 0), Number(a.seed ?? 11));
                    return losslessJson({
                        ok: true,
                        action,
                        state,
                        note: 'Synthetic panel state — good for a demo, but `record` and the experiment gate ' +
                            'expect the workspace state (action="set_state").',
                    });
                }
                /* ── state resolution: explicit > workspace > synthetic ── */
                let state = null;
                let source = '';
                if (a.state !== undefined) {
                    state = acNormaliseState(a.state);
                    source = 'argument';
                }
                else {
                    state = acReadState(workspace);
                    source = state ? ACTION_STATE_FILE : '';
                }
                if (!state) {
                    if (a.state_index !== undefined) {
                        state = acSampleState(Number(a.state_index), Number(a.seed ?? 11));
                        source = 'synthetic panel';
                    }
                    else {
                        return fail(`No state to score against: this workspace has no ${ACTION_STATE_FILE}.`, {
                            fix: 'Write one with action="set_state" (recommended), pass `state` explicitly, ' +
                                'or pass `state_index` to try a synthetic state.',
                        });
                    }
                }
                if (action === 'extract') {
                    // Build action objects from actions that already exist in the workspace.  This is
                    // the path that works before the decision layer exists: plan steps and proposals
                    // are actions already, they are just not written in a measurable form.
                    const fromActions = Array.isArray(a.actions)
                        ? a.actions.map((x) => `- [ ] ${String(x)}`).join('\n')
                        : '';
                    let fromPlan = '';
                    let planPath = '';
                    if (a.plan !== undefined) {
                        planPath = String(a.plan);
                        const full = isAbsolute(planPath) ? planPath : join(workspace, planPath);
                        if (!existsSync(full)) {
                            return fail(`Plan not found: ${planPath}`, { workspace });
                        }
                        fromPlan = readFileSync(full, 'utf8');
                    }
                    const fromText = a.text !== undefined ? String(a.text) : '';
                    const markdown = [fromPlan, fromText, fromActions].filter(Boolean).join('\n');
                    if (!markdown.trim()) {
                        return fail('`extract` needs `plan` (a Markdown file), `text` (Markdown) or `actions`.');
                    }
                    const candidates = acExtractCandidates(markdown, planPath || 'actions');
                    const constructed = acConstructFromCandidates(state, candidates);
                    const byId = new Map(constructed.map((item) => [item.candidate.id, item]));
                    let recorded = [];
                    if (a.record === true) {
                        const requested = Array.isArray(a.ids) ? a.ids.map(String) : [];
                        const selected = requested.length > 0
                            ? requested.filter((id) => byId.has(id))
                            : [...byId.values()].filter((item) => item.constructed.feasible).slice(0, 1).map((i) => i.candidate.id);
                        for (const id of selected) {
                            const item = byId.get(id);
                            if (!item)
                                continue;
                            acAppendRecord(workspace, acToRecord(item.constructed, {
                                level,
                                answer: item.candidate.text,
                                design: item.design,
                                note: `${item.candidate.id}: ${item.candidate.text.slice(0, 80)}`,
                            }));
                            recorded.push(id);
                        }
                    }
                    return losslessJson({
                        ok: true,
                        action,
                        level,
                        source,
                        plan: planPath || null,
                        candidates: candidates.length,
                        measurable: constructed.length,
                        items: constructed.map((item) => ({
                            id: item.candidate.id,
                            text: item.candidate.text,
                            actionType: item.candidate.actionType,
                            confidence: item.candidate.confidence,
                            calls: item.candidate.calls,
                            materialisedFrom: item.materialisedFrom ?? null,
                            design: item.design,
                            as_written: item.asWritten,
                            constructed: item.constructed,
                            note: acExplainConstruction(item),
                        })),
                        skipped: candidates
                            .filter((c) => !c.measurable)
                            .map((c) => ({ id: c.id, text: c.text, reason: c.reason ?? 'not an ablation-design action' })),
                        recorded,
                        hint: 'Review the constructed objects (target/arms/seeds), edit the ones you disagree ' +
                            'with, then run. `record: true` logs the selected ids so the experiment gate can ' +
                            'see them.',
                    });
                }
                if (action === 'prompt') {
                    return losslessJson({
                        ok: true,
                        action,
                        level,
                        source,
                        summary: acLevelSummary(level),
                        prompt: acBuildPrompt(state, level),
                        state,
                    });
                }
                /* ── evaluate / record ── */
                if (a.answer === undefined && a.design === undefined) {
                    return fail('`evaluate`/`record` need either `answer` (raw text) or `design` (structured).', {
                        hint: 'Use action="prompt" first to see what the agent is asked to write.',
                    });
                }
                const structured = a.design;
                const answered = a.answer !== undefined;
                const evaluation = answered
                    ? acEvaluateAnswer(state, String(a.answer), level)
                    : acEvaluateDesign(state, (structured ?? null));
                if (action === 'record') {
                    const record = acToRecord(evaluation, {
                        level,
                        answer: answered ? String(a.answer) : null,
                        design: structured ?? null,
                        ...(a.note !== undefined ? { note: String(a.note) } : {}),
                    });
                    const path = acAppendRecord(workspace, record);
                    return losslessJson({
                        ok: true,
                        action,
                        level,
                        source,
                        path,
                        state,
                        evaluation,
                        record,
                    });
                }
                return losslessJson({
                    ok: true,
                    action: 'evaluate',
                    level,
                    source,
                    state,
                    evaluation,
                    parse_status: 'parse_status' in evaluation ? evaluation.parse_status : 'direct',
                });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e));
            }
        },
        presentCall: (args) => {
            const a = args;
            return {
                card: 'generic',
                title: `Action construction · ${a.action ?? 'evaluate'} ${a.level ?? ''}`.trim(),
                kind: 'execute',
            };
        },
    });
    /* ── Research IR Kernel（v0.5.6，dev-notes/v0.5.6-ResearchIR.md）────── */
    const irTool = defineTool({
        name: IR_TOOL,
        description: 'Work with the Research IR — the typed, machine-facing representation that sits between ' +
            'research decisions and execution (IR Kernel). Markdown stays the user interface; the IR is ' +
            'what the kernel validates and constrains.\n' +
            'An IR holds: research identity, question, hypotheses, a *typed* decision (closed set: ' +
            DECISION_TYPES.join(' | ') +
            '), the plan (execution projection) and evidence requirements, plus provenance.\n' +
            'Actions:\n' +
            '- `propose`: submit an IR proposal. It passes three validation layers (structural R0xx, ' +
            'scientific-structure R1xx, transition R2xx) and is saved as `IR###` only when valid. ' +
            'Invalid proposals return structured errors, each with a `repair` hint — fix and re-propose.\n' +
            '- `validate`: validate without saving (the repair loop).\n' +
            '- `delta`: apply an incremental change to an existing IR ({change, target, operations[], ' +
            'reason?}); a new revision is recorded and the old one archived — never overwritten.\n' +
            '- `transition`: execution → evidence → state: record which evidence satisfies which ' +
            'requirements (`satisfies`), which plan steps completed (`completed`), claim adjudications ' +
            '(`claims`). Illegal transitions are refused (claim supported without evidence, requirement ' +
            'satisfied by unknown evidence, completed step without artifact, stale revision).\n' +
            '- `coverage`: required evidence vs produced evidence (computable, not vibes).\n' +
            '- `trace`: the decision trace — state chain S### with parent links, IR revisions, evidence.\n' +
            '- `show` / `list`: read one IR (optionally an archived revision) / list IRs.\n' +
            'What this tool deliberately does NOT do: it never edits `research-state.md` (the ' +
            'user-controlled state keeps its propose/accept gate) and it never deletes history.',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: propose | validate | delta | transition | coverage | trace | show | list.',
                enum: ['propose', 'validate', 'delta', 'transition', 'coverage', 'trace', 'show', 'list'],
            },
            ir: {
                type: 'object',
                additionalProperties: true,
                description: 'For `propose`/`validate`: the IR proposal — {research:{key,title}, question:{statement}, ' +
                    'hypotheses:[{id,statement,observableOutcome?}], decision:{type,objective,alternatives,' +
                    'selected,rationale,baseline?,metric?,...}, plan:{steps:[{id,action,artifact?}]}, ' +
                    'evidenceRequirements:[{id,type,description,step?}]}. Types: ' +
                    EVIDENCE_REQUIREMENT_TYPES.join(' | ') +
                    '. ids are assigned automatically when omitted.',
            },
            id: { type: 'string', description: 'IR id (`IR001`) for `delta` / `transition` / `coverage` / `show`.' },
            delta: {
                type: 'object',
                additionalProperties: true,
                description: 'For `delta`: {change: string, target: string, operations: [{add|update|remove, items?}], ' +
                    'reason?}. Targets: research · question · decision · plan · hypotheses · ' +
                    'evidence_requirements · plan.steps, or an element like `hypotheses.H01`. Object targets: ' +
                    'add=new fields, update=existing fields, remove=fields. Array targets use `items` to ' +
                    'append/merge elements and `remove` for ids.',
            },
            revision: {
                type: 'number',
                description: 'For `transition`: the IR revision you are working from (mismatch → refused, so a stale ' +
                    'update cannot overwrite newer work). For `show`: which archived revision to read.',
            },
            decision_id: {
                type: 'string',
                description: 'For `propose`/`transition`: the decision id (`D001`) this belongs to (provenance).',
            },
            satisfies: {
                type: 'array',
                items: { type: 'object', additionalProperties: true },
                description: 'For `transition`: [{requirement: "ER01", evidence: "E001"}] — evidence satisfying IR requirements.',
            },
            completed: {
                type: 'array',
                items: { type: 'object', additionalProperties: true },
                description: 'For `transition`: [{step: "step-1", artifact: "experiments/x/results/main.json"}] — completed plan steps.',
            },
            claims: {
                type: 'array',
                items: { type: 'object', additionalProperties: true },
                description: 'For `transition`: [{claim: "C001", status: "supported"}] — claim adjudications (needs backing evidence).',
            },
            skill: { type: 'string', description: 'For `propose`: provenance — the skill that produced this IR.' },
            state_id: { type: 'string', description: 'For `propose`: provenance — the state it was decided under (`S001`).' },
            agent: { type: 'string', description: 'For `transition`: who executed it (recorded in provenance).' },
            note: { type: 'string', description: 'Free-form note kept in provenance / trace.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false) {
                    const errs = v.errors ?? v.validation?.errors ?? [];
                    const lines = errs.map((e) => `[${e.code}] ${e.field}: ${e.message} → repair: ${e.repair}`);
                    return [
                        {
                            type: 'text',
                            text: `${v.action ?? 'research_ir'} failed${v.error ? `: ${v.error}` : ''}\n${lines.join('\n')}${v.note ? `\n${v.note}` : ''}`,
                        },
                    ];
                }
                if (v.action === 'coverage') {
                    return [
                        {
                            type: 'text',
                            text: `Evidence coverage: ${v.satisfied ?? 0}/${v.required ?? 0} requirements satisfied (${v.coverage ?? 0}).`,
                        },
                    ];
                }
                if (v.action === 'trace')
                    return [{ type: 'text', text: `Decision trace: ${v.count ?? 0} transition(s).` }];
                if (v.action === 'validate') {
                    const st = v.validation?.status ?? '?';
                    const warn = v.validation?.warnings?.length ?? 0;
                    return [{ type: 'text', text: `Validation: ${st}${warn ? ` · ${warn} warning(s)` : ''}` }];
                }
                if (v.action === 'transition') {
                    return [
                        {
                            type: 'text',
                            text: `State ${v.state?.stateId ?? ''} recorded · ${v.trace?.summary ?? ''}`,
                        },
                    ];
                }
                if (v.ir?.id) {
                    return [
                        {
                            type: 'text',
                            text: `IR ${v.ir.id} r${v.ir.revision ?? 1} (${v.ir.decision?.type ?? '—'}) · validation ${v.validation?.status ?? 'valid'}${v.applied?.length ? ` · applied: ${v.applied.join(', ')}` : ''}${v.note ? `\n${v.note}` : ''}`,
                        },
                    ];
                }
                return [{ type: 'text', text: `${v.count ?? 0} IR(s).` }];
            },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
            const ws = resolveWorkspace(exec?.agent);
            const a = (args ?? {});
            const action = String(a.action ?? '');
            try {
                if (action === 'list') {
                    const items = listIRs(ws);
                    return losslessJson({ ok: true, action, count: items.length, irs: items });
                }
                if (action === 'show') {
                    const id = String(a.id ?? '').trim().toUpperCase();
                    const rev = typeof a.revision === 'number' ? a.revision : undefined;
                    const current = readIR(ws, id);
                    // 当前修订就在 IR###.json；只有历史修订才去 .history/ 找
                    const ir = rev === undefined ? current : current?.revision === rev ? current : readIRRevision(ws, id, rev ?? 0);
                    if (!ir)
                        return fail(`找不到 IR \`${id}\`${rev !== undefined ? ` 修订 r${rev}` : ''}。`, { action });
                    return losslessJson({
                        ok: true,
                        action,
                        ir,
                        revisions: listIRRevisions(ws, id),
                    });
                }
                if (action === 'validate') {
                    if (!a.ir)
                        return fail('`validate` 需要 `ir` 对象。', { action });
                    const { ir, report } = parseIR(a.ir);
                    return losslessJson({
                        ok: report.status === 'valid',
                        action,
                        validation: report,
                        ir,
                        ...(report.status === 'failed' ? { note: 'Not saved — fix the errors (each carries a `repair` hint) and re-submit.' } : {}),
                    });
                }
                if (action === 'propose') {
                    if (!a.ir)
                        return fail('`propose` 需要 `ir` 对象。', { action });
                    const base = normalizeIR(a.ir);
                    const candidate = {
                        ...base,
                        id: '',
                        revision: 1,
                        provenance: {
                            createdAt: new Date().toISOString(),
                            ...(a.skill ? { skill: String(a.skill) } : {}),
                            ...(a.decision_id ? { decisionId: String(a.decision_id) } : {}),
                            ...(a.state_id ? { stateId: String(a.state_id) } : {}),
                            source: 'proposal',
                            ...(a.note ? { note: String(a.note) } : {}),
                        },
                    };
                    const { report } = parseIR(candidate);
                    if (report.status === 'failed') {
                        return losslessJson({
                            ok: false,
                            action,
                            validation: report,
                            note: 'IR not saved — fix the errors (each carries a `repair` hint) and re-propose.',
                        });
                    }
                    const saved = saveIR(ws, candidate);
                    if (isIRWriteError(saved))
                        return fail(saved.error, { action });
                    return losslessJson({
                        ok: true,
                        action,
                        ir: { id: saved.id, revision: saved.revision, decision: { type: saved.decision.type } },
                        validation: report,
                        note: 'IR recorded. Intent is now typed — execution follows the plan projection.',
                    });
                }
                if (action === 'delta') {
                    const id = String(a.id ?? '').trim().toUpperCase();
                    const current = readIR(ws, id);
                    if (!current)
                        return fail(`找不到 IR \`${id}\`。`, { action });
                    if (!a.delta)
                        return fail('`delta` 需要 `delta` 对象。', { action });
                    const delta = a.delta;
                    const res = applyDelta(current, delta);
                    if (!res.ok) {
                        return losslessJson({
                            ok: false,
                            action,
                            errors: res.errors,
                            note: 'Delta rejected — IR unchanged. Fix the errors and retry.',
                        });
                    }
                    const saved = saveIR(ws, res.ir);
                    if (isIRWriteError(saved))
                        return fail(saved.error, { action });
                    return losslessJson({
                        ok: true,
                        action,
                        ir: { id: saved.id, revision: saved.revision, decision: { type: saved.decision.type } },
                        applied: res.applied,
                        delta: summarizeDelta(delta),
                        validation: res.report,
                    });
                }
                if (action === 'transition') {
                    const id = String(a.id ?? '').trim().toUpperCase();
                    const input = {
                        irId: id,
                        ...(typeof a.revision === 'number' ? { revision: a.revision } : {}),
                        ...(a.decision_id ? { decisionId: String(a.decision_id) } : {}),
                        ...(Array.isArray(a.satisfies) ? { satisfies: a.satisfies } : {}),
                        ...(Array.isArray(a.completed) ? { completed: a.completed } : {}),
                        ...(Array.isArray(a.claims) ? { claims: a.claims } : {}),
                        ...(a.agent ? { agent: String(a.agent) } : {}),
                        ...(a.note ? { note: String(a.note) } : {}),
                    };
                    const res = applyTransition(ws, input);
                    if (!res.ok) {
                        return losslessJson({
                            ok: false,
                            action,
                            errors: res.errors,
                            note: 'Transition refused — state unchanged. Fix the errors and retry.',
                        });
                    }
                    return losslessJson({
                        ok: true,
                        action,
                        state: { stateId: res.state.stateId, parentStateId: res.state.parentStateId ?? null },
                        ir: { id: res.ir.id, revision: res.ir.revision, decision: { type: res.ir.decision.type } },
                        trace: res.trace,
                    });
                }
                if (action === 'coverage') {
                    const id = String(a.id ?? '').trim().toUpperCase();
                    const cov = evidenceCoverage(ws, id);
                    if (!cov.ok)
                        return fail(cov.error, { action });
                    return losslessJson({ action, ...cov });
                }
                if (action === 'trace') {
                    const trace = readTrace(ws);
                    const states = listStates(ws).map((s) => ({
                        stateId: s.stateId,
                        parentStateId: s.parentStateId ?? null,
                        irId: s.irId,
                        irRevision: s.irRevision,
                        decisionId: s.decisionId ?? null,
                        evidence: s.evidence,
                    }));
                    return losslessJson({ ok: true, action, count: trace.length, states, trace });
                }
                return fail(`Unknown action "${action}".`, {
                    action,
                    allowed: ['propose', 'validate', 'delta', 'transition', 'coverage', 'trace', 'show', 'list'],
                });
            }
            catch (e) {
                return fail(e instanceof Error ? e.message : String(e), { action });
            }
        },
        presentCall: (args) => {
            const a = args;
            return { card: 'generic', title: `Research IR · ${a.action ?? 'show'}`, kind: 'execute' };
        },
    });
    /** GPU 资源快照 → 几行可读文本（工具卡片用；`null` = 整份读不到，不是 0）。 */
    function usageLines(usage) {
        if (!usage)
            return ['Resource usage: unavailable (Docker workspace unreachable or metrics missing).'];
        const gib = (mib) => `${(mib / 1024).toFixed(1)} GiB`;
        const lines = [];
        const host = [];
        if (usage.cpuPercent !== null)
            host.push(`CPU ${usage.cpuPercent}%`);
        if (usage.memory)
            host.push(`RAM ${gib(usage.memory.usedMiB)} / ${gib(usage.memory.totalMiB)}`);
        if (host.length > 0)
            lines.push(host.join(' · '));
        for (const gpu of usage.gpus) {
            const utilization = gpu.utilizationPercent === null ? 'utilization unavailable' : `util ${gpu.utilizationPercent}%`;
            const vram = gpu.memory ? `VRAM ${gib(gpu.memory.usedMiB)} / ${gib(gpu.memory.totalMiB)}` : 'VRAM unavailable';
            lines.push(`GPU ${gpu.index}: ${utilization} · ${vram}`);
        }
        if (usage.gpus.length === 0)
            lines.push('GPU metrics: unavailable');
        return lines;
    }
    /* ── GPU 主机（账号已分配的算力）────────────────────────────────────── */
    const gpuTool = defineTool({
        name: GPU_TOOL,
        description: 'List the GPU hosts assigned to the signed-in ConvFusion.com account, check current GPU usage, ' +
            'or prepare a pinned SSH connection. The host prepares the SSH config/key on this machine and ' +
            'never connects or transfers files itself.\n' +
            'Actions:\n' +
            '- `list` (default): assigned hosts with GPU model/count, Tailscale share status ' +
            '(`networkAccess`), Docker workspace status (`workspaceStatus`) and whether this device holds ' +
            'the registered key (`localIdentity`). No keys or credentials are returned.\n' +
            '- `connection`: for a host with `workspaceStatus: "ready"`, `localIdentity: true` and ' +
            '`networkAccess` existing/accepted, returns `ssh_argv` (use it verbatim with the native shell, ' +
            'host key verification pinned) and `remote_workspace` (the container experiment directory).\n' +
            '- `activity`: point-in-time shared GPU workload status (`busy` / `idle` / `unknown`) plus, ' +
            'through the assigned Docker workspace SSH connection, a snapshot of CPU, RAM and each visible ' +
            'GPU\'s utilization and VRAM. Missing metrics are unavailable (null), never zero.\n' +
            'Use `activity` for on-demand resource checks and immediately before launching any GPU ' +
            'workload. Summarize the snapshot when the user asks about usage. If it reports `busy`, say ' +
            'another workload is using the host and ask the user before launching (running concurrently in ' +
            'your own container is allowed). If `status` is `unknown` or the call fails, say that shared ' +
            'GPU workload activity could not be verified instead of assuming idle. `idle` is a ' +
            'point-in-time observation.\n' +
            'Execution discipline: keep host key verification enabled; upload only files authorized for ' +
            'remote execution; run a small GPU check before a long training run; retain the exact ' +
            'environment, logs and results; stop only processes that belong to the current experiment. ' +
            'If setup is pending or the local key is missing, direct the user to the GPU tab.',
        parameters: {
            action: {
                type: 'string',
                description: 'One of: list (default) | connection | activity.',
                enum: ['list', 'connection', 'activity'],
            },
            host_id: {
                type: 'string',
                description: 'For `connection` / `activity`: the host id returned by `list`.',
            },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
                const v = value;
                if (v.ok === false) {
                    return [{ type: 'text', text: `GPU host request failed: ${v.error ?? 'unknown error'}${v.code ? ` (${v.code})` : ''}` }];
                }
                if (v.hosts) {
                    if (v.hosts.length === 0)
                        return [{ type: 'text', text: 'No GPU hosts are assigned to this account.' }];
                    const rows = v.hosts.map((h) => {
                        const spec = h.gpuModel ?? (h.gpuCount === null ? 'GPU' : `${h.gpuCount} GPU`);
                        return `${h.name} (${spec}) — tailscale ${h.networkAccess}, workspace ${h.workspaceStatus}, local key ${h.localIdentity ? 'present' : 'missing'} [${h.id}]`;
                    });
                    return [{ type: 'text', text: rows.join('\n') }];
                }
                if (v.ssh_argv) {
                    /*
                     * 命令**单独占一行**：用户会复制这一行去终端执行。把它和主机名拼在同一行
                     * （`host: ssh …`）时，复制很容易带上前缀；2026-12 实测用户复制出别名尾部多两个
                     * 字符，ssh 匹配不到 ssh-config 的 Host，被本机代理接走后报
                     * 「Connection closed by 127.0.0.1 port 7897」。
                     */
                    return [{
                            type: 'text',
                            text: `${v.host_name ?? 'GPU host'}\n${v.ssh_argv.join(' ')}\nRemote workspace: ${v.remote_workspace ?? '/workspace'}`,
                        }];
                }
                const statusLine = `GPU status: ${v.status ?? 'unknown'} (point-in-time)`;
                return [{ type: 'text', text: [statusLine, ...usageLines(v.usage)].join('\n') }];
            },
        },
        isConcurrencySafe: () => true,
        async execute(args) {
            const a = args;
            const action = String(a.action ?? 'list');
            if (action !== 'list' && action !== 'connection' && action !== 'activity') {
                return fail('unknown GPU action; use list, connection or activity.');
            }
            const hostId = typeof a.host_id === 'string' ? a.host_id : undefined;
            if (action !== 'list' && !hostId)
                return fail('host_id is required for connection and activity.');
            if (!gpuDeps)
                return fail('GPU host access is not available on this host.');
            const result = await gpuWorkspaceAccess(gpuDeps.getConfig(), gpuDeps.env ?? process.env, { ...(gpuDeps.net ?? {}), ...(gpuDeps.probeUsage ? { probeUsage: gpuDeps.probeUsage } : {}) }, action, hostId);
            if (!result.ok)
                return fail(result.error.message, { code: result.error.code });
            if (action === 'list') {
                const hosts = result.value.map((h) => ({
                    id: h.id,
                    name: h.name,
                    gpuModel: h.gpuModel ?? null,
                    gpuCount: h.gpuCount ?? null,
                    networkAccess: h.networkAccess,
                    workspaceStatus: h.workspaceStatus,
                    localIdentity: h.localIdentity === true,
                }));
                return losslessJson({ ok: true, hosts });
            }
            if (action === 'activity') {
                const value = result.value;
                return losslessJson({
                    ok: true,
                    status: value.status,
                    usage: value.usage,
                    note: value.status === 'busy'
                        ? 'Another workload is using this host. Tell the user and wait for their decision before launching.'
                        : value.status === 'idle'
                            ? 'Point-in-time observation; it does not guarantee the host stays free.'
                            : 'Shared workload activity could not be verified. Say so instead of assuming idle.',
                });
            }
            const connection = result.value;
            return losslessJson({
                ok: true,
                host_id: connection.hostId,
                host_name: connection.hostName,
                alias: connection.alias,
                config_path: connection.configPath,
                remote_workspace: connection.remoteWorkspace,
                ssh_argv: [...connection.sshArgv],
                command: connection.command,
                note: 'The SSH config pins the host key and disables agent forwarding; use ssh_argv verbatim. ' +
                    'The connection is prepared, not opened — start it from the native shell.',
            });
        },
        presentCall: (args) => ({
            card: 'generic',
            title: args.action === 'connection'
                ? 'GPU connection'
                : args.action === 'activity'
                    ? 'GPU usage'
                    : 'GPU hosts',
            kind: 'search',
        }),
    });
    return [
        projectTool,
        evidenceTool,
        claimTool,
        decisionTool,
        decisionAssistTool,
        stateReadTool,
        stateProposeTool,
        paperTool,
        outputTool,
        literatureTool,
        paperDownloadTool,
        paperLatexTool,
        actionConstructionTool,
        diagramTool,
        schematicTool,
        irTool,
        gpuTool,
    ];
}
/**
 * 从 Markdown 参考文献列表解析 `\bibitem` 条目。
 *
 * 支持 v2 论文里常见的写法：
 *   - `- [smith2024] A. Smith, "Title," Venue, 2024.`
 *   - `[1] A. Smith, ...`（数字引用 → 键 `ref1`，并建 numberToKey 映射）
 *   - `- **[smith2024]** ...`
 */
export function parseBibEntries(text) {
    const entries = [];
    const numberToKey = {};
    const seen = new Set();
    for (const raw of text.split(/\r?\n/)) {
        let line = raw.trim();
        if (!line)
            continue;
        line = line.replace(/^[-*+]\s+/, ''); // 列表标记
        line = line.replace(/\*\*/g, ''); // 粗体包裹（`**[key]**`）
        const m = line.match(/^\[([A-Za-z0-9_:\-.]+)\]\s*(.+)$/);
        if (!m)
            continue;
        let key = m[1];
        const body = m[2].replace(/^\*\*|\*\*$/g, '').trim();
        if (!body)
            continue;
        if (/^\d+$/.test(key)) {
            const num = key;
            key = `ref${num}`;
            numberToKey[num] = key;
        }
        if (seen.has(key))
            continue;
        seen.add(key);
        // thebibliography 非表格环境：作者列表里的 & / % / # 必须转义，否则
        // "Misplaced alignment tab character &" 之类的编译错误。
        // `_` 同理且更容易漏：DOI 里下划线是常态（如 `10.1162/tacl_a_00754`），
        // 不转义会直接报 "Missing $ inserted"，整篇编译失败。
        const safeText = body
            .replace(/\s+/g, ' ')
            .replace(/(?<!\\)&/g, '\\&')
            .replace(/(?<!\\)%/g, '\\%')
            .replace(/(?<!\\)#/g, '\\#')
            .replace(/(?<!\\)_/g, '\\_');
        entries.push({ key, text: safeText });
    }
    return { entries, numberToKey };
}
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
export function readPaperMeta(paperDir) {
    const p = join(paperDir, PAPER_FILES.metadata);
    if (!existsSync(p))
        return {};
    const fm = parseFrontmatter(readFileSync(p, 'utf8'));
    const keywords = (fm.keywords ?? '')
        .split(/[;,]/)
        .map((s) => s.trim())
        .filter(Boolean);
    return {
        ...(fm.authors ? { authors: fm.authors } : {}),
        ...(fm.affiliation ? { affiliation: fm.affiliation } : {}),
        ...(keywords.length > 0 ? { keywords } : {}),
    };
}
export function buildComposeInput(source, template, meta = {}) {
    const body = stripFrontmatter(source);
    const parsed = parseSections(body);
    /**
     * 后置章节按**前缀**取：论文里常写成 `## Abstract`、`## References (to be compiled ...)`，
     * `findSection` 是全等匹配，会漏掉带说明文字的那种（实测漏过 References）。
     */
    const backMatter = (names) => parsed.sections.find((s) => names.some((n) => s.title.trim().toLowerCase().startsWith(n)))?.body ?? '';
    const abstract = backMatter(['abstract']);
    const references = backMatter(['references', 'bibliography']);
    const isBackMatter = (title) => /^(abstract|references|bibliography)\b/i.test(title.trim());
    const sections = parsed.sections.filter((s) => !isBackMatter(s.title));
    const bib = parseBibEntries(references);
    return {
        template: normalizeTemplate(template),
        title: parsed.title ?? 'Untitled',
        // 作者信息来自 `metadata.md` —— 论文正文里没有作者块的位置。
        // 此前这里不读任何来源，模板于是永远渲染默认的 "Authors / Affiliation"：
        // 论文能编译、能读，署名却是空的，属于典型的"事后才发现"缺陷。
        ...(meta.authors ? { authors: meta.authors } : {}),
        ...(meta.affiliation ? { affiliation: meta.affiliation } : {}),
        ...(meta.keywords && meta.keywords.length > 0 ? { keywords: meta.keywords } : {}),
        abstract,
        sections,
        bibliography: bib.entries,
        knownKeys: bib.entries.map((e) => e.key),
        numberToKey: bib.numberToKey,
    };
}
/** 供测试/调试：Open Questions（不经过工具层）。 */
export { openQuestions };
//# sourceMappingURL=research-tools.js.map