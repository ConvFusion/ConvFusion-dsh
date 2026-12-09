/**
 * ConvFusion 2.0 — 设置面 RPC（渠道 `/convfusion`）
 *
 * ## 它服务谁
 *
 * 【设置】-【ConvFusion】-【本地研究方法】（浏览器半边）通过**自己的同源 HTTP 路由**
 * 读/写用户定制：
 *
 * ```text
 * client: fetch('/dsh-convfusion/<endpoint>', { method: 'POST', body: { payload } })
 * host  : ctx.webServer.register({ kind: 'prefix', path: '/dsh-convfusion', handler })
 * ```
 *
 * ## 为什么不用 Connection 的 RPC 渠道（重要，别再试一次）
 *
 * 一开始用的是 `connection.rpc.handle('/convfusion', dispatch)` —— 它**看起来**是
 * 正确且更"原生"的选择，但在这版 DSH 上对**外部插件不可用**：
 *
 * ```js
 * // dsh-client-connection 内部
 * register(owner, channel, handler) {
 *   return owner.effect(() => owner.webServer.register(route), …)
 * }
 * ```
 *
 * 其中 `owner = this.ctx`（服务的 traceable ctx）。实测（见
 * `scripts/probe-settings-rpc-route.mjs`）：
 *
 * ```text
 * owner.fiber.name        : consumer          ← 看着是我们
 * owner[shadow].fiber.name: connection-plugin ← 但属性访问从 shadow 起步
 * owner.webServer         → THROW cannot get property "webServer" without inject
 * owner.get('webServer')  → true
 * ```
 *
 * 即：`owner` 上挂着指向 **connection 插件自身 fiber** 的 shadow，而那个 fiber 的
 * inject 里没有 `webServer`，于是 `owner.webServer` 必然抛错。**再加 inject 也救不了**
 * （四种组合实测全失败）。更糟的是异常被它自己的 `effect()` 吞掉：插件报告装配成功、
 * 路由却从未注册，浏览器 POST 落到 frontend-static 的 fallback 上收到 **HTTP 405**。
 *
 * `rpc.intercept('/api', …)` 也不行：共享通道只允许**一个** interceptor，已被
 * `dsh-api-gateway` 占用（`dsh-base` 层）。
 *
 * 所以采用与 `dsh-additive` 相同、且在本 profile 里**已验证可用**的做法：
 * 自己注册 `webServer` 前缀路由 + 浏览器同源 `fetch`，并用
 * `connection.requestRejection()` 过一遍 Harness 的信任/鉴权栅栏。
 *
 * ## 为什么定制内容不走 settings 文档
 *
 * 用户拍板：**设置里只配置文件名**，定制内容存独立文件。理由是可验证的：
 * 设置文档（`$DSH_HOME/settings.yaml`）每次提交都会整体序列化并落盘，
 * 55 个 Skill × 7 个可定制章节的正文塞进去会让它膨胀到不可读、不可手改。
 *
 * 因此本渠道分两类端点，不要混淆：
 *
 * | 类 | 落盘位置 | 端点 |
 * |---|---|---|
 * | **配置**（文件名 / 目录） | profile 条目 `convfusion` 的 config（客户端经 `configForms` 读写，不经本渠道） | — |
 * | **定制内容**（章节覆盖文本） | `$DSH_HOME/convfusion/<file>.json` | `customization/*` |
 *
 * ## v2 与 v0.1.5 的结构差异（重建时最容易错的地方）
 *
 * v0.1.5 的层级是 `模块 → 提示词节点`（8 模块 / 110 节点，管线里的 Python 提示词）。
 * v2 没有模块，**Skill 库有类别**，层级是：
 *
 * ```text
 * 类别（taxonomy 的 9 个大类）
 *   └── 研究方法 Skill（如 research-gap-analysis）
 *         └── 可定制章节（Purpose / When to Use / Research Method / …）
 * ```
 *
 * 所以 v0.1.5 的 `methodTemplates[module][promptId]` 在 v2 里就是
 * `customizations[skillId][section]` —— 存储形态没变，变的只是键的语义。
 */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { CONVFUSION_API_KEY_ENV, OPENALEX_API_KEY_ENV, defaultServerUrl, serverUrlPresets, serverSlotOf, serverAddressKey, } from './config.js';
import { gpuWorkspaceAccess } from './gpu.js';
import { HOST_PROTOCOL, HOST_PROTOCOL_FIELD } from './protocol.js';
import { checkSideChange } from './research/sync-watermarks.js';
import { judgeWorkspace, makeWorkIdentity, normalizeWorkspaceId, readLocalIdentity, researchRootFingerprint, writeWorkMarker, } from './research/work-identity.js';
import { CUSTOMIZABLE_SECTIONS, clearAllCustomizations, listCustomizationPoints, systemLibraryStatus, } from './research/skill-customization.js';
import { effectiveSkillContentById } from './research/library.js';
import { openDownloadPart, readResearchFile, safeDirName, } from './research/workspace-sync.js';
import { describeConvFusionKey, describeOpenAlexKey, redactConfig, resolveConvFusionApiKey, resolveCustomizationPath, resolveServerUrl, } from './config.js';
import { acceptInvitation, createProject, fetchAcceptProposal, fetchAccount, fetchProjectArchive, fetchProjectFiles, fetchProjectFilesWithIdentity, fetchFeeSuggestion, fetchProposals, fetchPropose, fetchRejectProposal, fetchTokenBalance, asCcfLevel, asJcrLevel, JCR_LEVELS, fetchWorkBrief, fetchWorkList, fetchWorkSummary, normalizeApiKey, normalizeBaseUrl, fetchUsage, fetchProject, fetchProjects, probeServerHealth, publishProject, readStateVersion, fetchPriceGuide, updateProject, submitRechargeRequest, fetchRechargeRequests, PROJECT_DIRECTIONS, SERVER_TIMEOUT_MS, ServerError, uploadProjectFiles, uploadWorkspaceFiles, uploadResearchState, purchaseStorage, workspaceUploadRequest, } from './server-client.js';
import { isResearchWorkspace, researchWorkspaceOf } from './research/workspace.js';
import { transferWorkspace } from './research/workspace-upload.js';
import { latestTurnReport } from './research/progress-bridge.js';
import { buildWorkspaceProgress, captureProgress } from './research/progress.js';
import { buildPublishContent } from './research/publish-content.js';
import { researchWorkName } from './research/work-name.js';
import { buildUploadPlan, planUploadBatches, } from './research/upload-selection.js';
import { createMemoryPublishedStore, } from './research/published-store.js';
import { findTectonic, tectonicVersion, TECTONIC_ENV } from './research/latex-compile.js';
/**
 * 四个 GPU 端点 → `gpuWorkspaceAccess` 的动作名。
 *
 * 单列一张表（而不是散在 switch 里）：端点名是**浏览器契约**，动作名是**域逻辑**，
 * 两者对不上时只需要改这里一处。
 */
const GPU_ENDPOINT_ACTIONS = {
    'gpu/workspaces': 'list',
    'gpu/workspace-request': 'request',
    'gpu/workspace-connection': 'connection',
    'gpu/workspace-activity': 'activity',
    'gpu/workspace-usage': 'usage',
};
/**
 * 设置面的 HTTP 路由前缀（客户端必须用同一个）。
 *
 * 用 `dsh-` 前缀避免与 Harness 自己的路径空间冲突（同 `dsh-additive` 的做法）。
 */
export const SETTINGS_ROUTE_PREFIX = '/dsh-convfusion';
/** 请求体上限（状态是只读的，写请求也很小；4 MiB 足够且能挡住误用）。 */
export const SETTINGS_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** 更新检查：GitHub Releases API（`releases/latest`；尚无任何 release 时返回 404）。 */
const GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/ConvFusion/ConvFusion-dsh/releases/latest';
/** 更新检查结果缓存时长（进一次设置页就打一次 GitHub 没必要）。 */
const VERSION_CHECK_TTL_MS = 10 * 60 * 1000;
/** 更新检查单次请求超时（GitHub 不可达时静默降级，绝不阻塞设置页）。 */
const VERSION_CHECK_TIMEOUT_MS = 5000;
function fail(code, message) {
    return { ok: false, error: { code, message, details: {} } };
}
/**
 * 把宿主工作区注册表的**原始实体**归一成纯数据。
 *
 * 规则照抄 `dsh-additive` 的 `listWorkspaces`（那套已经在跑，行为经过验证）：
 *
 * ```text
 * ① path 必填，取不到 → 跳过该条
 * ② id 缺失 → 回退为 path
 * ③ 去重：id 或 path 任一已出现 → 跳过
 * ④ 顺序 = 注册表顺序（list() 不重排），与侧边栏那份清单一致
 * ```
 *
 * 只做纯数据归一：目录是否存在 / 真身路径由 fs 探测（见 `work/mine`），
 * 标题的友好缺省也留给端点（研究根永远叫 `workspace`，不能拿它当标题）。
 */
export function normalizeWorkspaceEntities(entities) {
    const out = [];
    const seen = new Set();
    for (const entity of entities) {
        const path = typeof entity?.path === 'string' ? entity.path.trim() : '';
        if (!path)
            continue;
        const id = (typeof entity?.id === 'string' && entity.id.trim() ? entity.id : path).trim();
        if (seen.has(id) || seen.has(path))
            continue;
        seen.add(id);
        seen.add(path);
        out.push({
            id,
            title: typeof entity?.title === 'string' ? entity.title : '',
            path,
            updatedAt: typeof entity?.updatedAt === 'string' ? entity.updatedAt : '',
        });
    }
    return out;
}
/**
 * 查一个候选目标工作区。
 *
 * 与 `collectLocalWorks` 的**区别**（所以没复用它）：那个只保留"有效研究项目"，
 * 而下载目标必须**包含没有研究的工作区** —— "空工作区"正是最常见的合法目标
 * （导师第一次指导学生、或另存为新研究根）。
 */
export function inspectDownloadTarget(path) {
    let canonical = resolve(path);
    let isDir = false;
    try {
        canonical = realpathSync(path);
        isDir = statSync(canonical).isDirectory();
    }
    catch {
        isDir = false;
    }
    // 无研究定义时 researchWorkspaceOf 会返回 `<ws>/workspace`（还不存在的路径）—— 靠 isResearchWorkspace 区分
    const root = isDir ? researchWorkspaceOf(canonical) : null;
    const hasResearch = root !== null && isResearchWorkspace(root);
    const layout = !hasResearch
        ? null
        : root === canonical
            ? 'legacy'
            : 'nested';
    return {
        exists: isDir,
        canonical,
        // ⚠️ 没有研究时**也**给出根目录（"将会是"）：整理提示词的目标就是它
        researchRoot: root,
        layout,
    };
}
/**
 * 把"注册表条目 + 服务器给的标识"判成一个目标项。
 *
 * @param item 注册表条目（id/title/path）。
 * @param remoteWorkspaceId 本次下载项在服务器上的标识；`null` = 服务器没给（老服务器）。
 * @param store 插件侧注册表（第二级身份）；缺省 = 只有工作区内标记这一级。
 */
export function buildDownloadTarget(item, remoteWorkspaceId, store) {
    const info = inspectDownloadTarget(item.path);
    // 只有**真的有研究根**时才去读身份：`new` 时那个路径还不存在，读到什么都是噪声
    const identity = info.layout !== null && info.researchRoot
        ? readLocalIdentity(info.researchRoot, store)
        : { workspaceId: null, source: null, conflict: false };
    const status = judgeWorkspace({
        exists: info.exists,
        hasResearch: info.layout !== null,
        localWorkspaceId: identity.workspaceId,
        remoteWorkspaceId,
    });
    return {
        id: item.id,
        title: item.title,
        path: item.path,
        exists: info.exists,
        researchRoot: info.researchRoot,
        layout: info.layout,
        status,
        localWorkspaceId: identity.workspaceId,
        identityConflict: identity.conflict,
        canonical: info.canonical,
    };
}
/** 去掉宿主侧的 `canonical` 再回给界面。 */
export function toWireTarget(built) {
    const { canonical: _canonical, ...wire } = built;
    return wire;
}
/**
 * 组装登录状态（纯函数，可离线验证）。
 *
 * @param config 生效配置（**可含明文 Key** —— 本函数只读它的"有没有"，不把它放进结果）
 * @param env 环境变量（测试注入）
 * @param account 已验证的账号（未验证传 null）
 * @param options.fresh 忽略环境配置文件的进程内缓存（测试用）
 */
export function buildAccountState(config, env = process.env, account = null, options = {}) {
    const server = resolveServerUrl(config, env, options);
    const key = describeConvFusionKey(config, env);
    return {
        serverUrl: server.url,
        defaultServerUrl: defaultServerUrl(env),
        serverUrlSource: server.source,
        serverPresets: serverUrlPresets(env, options),
        environment: server.environment,
        serverUrlMismatch: server.mismatched,
        keyConfigured: key.configured,
        keySource: key.source,
        apiKeyEnvVar: CONVFUSION_API_KEY_ENV,
        decisionAssistEnabled: config.decisionAssistEnabled !== false,
        account,
        tokens: options.tokens ?? null,
    };
}
/**
 * 检测本地外部依赖。
 *
 * **每次调用都重新探测**（用户可能刚装完就回来看），且只做只读检查（`--version`）。
 */
export function describeLocalDependencies(env = process.env) {
    const override = (env[TECTONIC_ENV] ?? '').trim();
    const bin = findTectonic(env);
    return {
        tectonic: {
            name: 'tectonic',
            available: Boolean(bin),
            ...(bin ? { path: bin } : {}),
            ...(bin ? { version: tectonicVersion(bin) } : {}),
            viaEnv: Boolean(override && bin === override),
            envVar: TECTONIC_ENV,
            purposeCode: 'latex-pdf-compile',
        },
    };
}
/**
 * 组装整页状态（纯函数：给定 store 与配置即可算出，便于离线验证）。
 *
 * 分组在这里做，客户端只负责渲染 —— 设置页不该自己理解 Skill 的存储结构。
 */
export function buildSettingsState(config, store, resolvePath = resolveCustomizationPath, probeDependencies = describeLocalDependencies, env = process.env, version = '0.0.0') {
    const customizations = store.load();
    const path = resolvePath(config);
    const categories = listCustomizationPoints('', customizations).map((cat) => {
        const bySkill = new Map();
        for (const point of cat.points) {
            const skill = bySkill.get(point.skillId) ?? {
                skillId: point.skillId,
                skillName: point.skillName,
                ...(point.skillCode ? { code: point.skillCode } : {}),
                ...(point.skillLabel ? { label: point.skillLabel } : {}),
                sections: [],
                overriddenCount: 0,
            };
            skill.sections.push({
                section: point.section,
                base: point.base,
                overridden: point.overridden,
                ...(point.userText ? { userText: point.userText } : {}),
            });
            if (point.overridden)
                skill.overriddenCount += 1;
            bySkill.set(point.skillId, skill);
        }
        return {
            categoryId: cat.categoryId,
            categoryName: cat.categoryName,
            ...(cat.categoryCode ? { code: cat.categoryCode } : {}),
            ...(cat.categoryLabel ? { label: cat.categoryLabel } : {}),
            // ⚠️ 按**编号**排序（`CxxPyy`），不是 skillName 字母序 ——
            // 这是设置页技能列表的实际顺序来源；字母序会让实验阶段的方法排到最前面。
            skills: [...bySkill.values()].sort((a, b) => (a.code ?? 'Z').localeCompare(b.code ?? 'Z')),
            overriddenCount: cat.overriddenCount,
            pointCount: cat.points.length,
        };
    });
    const entryCount = Object.values(customizations).reduce((n, sections) => n + Object.keys(sections).length, 0);
    // 存在性检查要容错：路径可能指向尚未创建的目录
    let exists = false;
    try {
        exists = existsSync(path);
    }
    catch {
        exists = false;
    }
    return {
        // 宿主内存中的协议版本（与客户端 bundle 内联的那份对比，见 protocol.ts）
        [HOST_PROTOCOL_FIELD]: HOST_PROTOCOL,
        version,
        // 注意 redactConfig：这条路不经过 DSH 的远端脱敏，必须自己摘掉 secret
        config: redactConfig(config),
        file: { path, exists, skillCount: Object.keys(customizations).length, entryCount },
        library: systemLibraryStatus(),
        customizableSections: [...CUSTOMIZABLE_SECTIONS],
        categories,
        retrieval: {
            // ⚠️ 把 `env` 传进去：与 `buildAccountState(config, env)` 同一个口径。
            // 漏传时它会回落到 `process.env`（生产行为一样，但测试注入的 env 会被无视，
            // 于是"环境变量回退"这条分支在自检里测不到）。
            ...describeOpenAlexKey(config, env),
            envVar: OPENALEX_API_KEY_ENV,
        },
        // 【ConvFusion.com】：只给"服务器地址 + 有没有凭据"。⚠️ 不联网、不带凭据。
        account: buildAccountState(config, env),
        dependencies: probeDependencies(),
    };
}
/* ════════════════════════════════════════════════════════════════════════
 * 分发
 * ════════════════════════════════════════════════════════════════════════ */
/** 文件内容指纹（与服务器 `FileMetadata.sha256` 同格式）。 */
async function fileDigest(absPath) {
    const { createHash } = await import('node:crypto');
    const { readFile } = await import('node:fs/promises');
    const buf = await readFile(absPath);
    return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}
/**
 * 上传一批文件时估算的**最低吞吐**（50 KB/s），只用来把"总超时"折算成体积的函数。
 *
 * 为什么不能沿用 `SERVER_TIMEOUT_MS`（8 秒）：那个常数管的是"服务器还活着吗"，
 * 对表单查询合适；而上传是**整批读完才回响应**，8 秒连 1 MB 都传不完。
 * 实测那条细链路约 120 KB/s —— 30 MB 的一批要 4 分钟以上，用 8 秒超时只会
 * 让每一次回传都稳定失败（而且看起来像"服务器挂了"）。
 *
 * 取 50 KB/s 而不是 120 KB/s：宁可等久一点，也不要在大文件上假失败。
 */
export const MIN_UPLOAD_BYTES_PER_SEC = 50 * 1024;
/** 单批上传的硬上限（30 分钟）：再慢也该报错，不能无限挂着。 */
export const UPLOAD_TIMEOUT_MAX_MS = 30 * 60 * 1000;
/**
 * 一批文件的**总超时**（毫秒）：`基础超时 + 体积/最低吞吐`。
 *
 * 判据是"这批字节在最慢可接受的链路下要多久" —— 与下载那次修复同一个思路：
 * **慢 ≠ 死**，超时阈值必须跟着体积走，否则大文件永远传不上去。
 */
export function uploadTimeoutForBytes(bytes, minBytesPerSec = MIN_UPLOAD_BYTES_PER_SEC) {
    const byVolume = Math.ceil((Math.max(0, bytes) / minBytesPerSec) * 1000);
    return Math.min(UPLOAD_TIMEOUT_MAX_MS, SERVER_TIMEOUT_MS + byVolume);
}
function asString(v) {
    return typeof v === 'string' ? v.trim() : '';
}
/**
 * 归一 `source`（服务器 `?source=owner|mentor|counterpart`，见 `server-client.ts` 的
 * {@link FileSource} 与服务器 `API.md` §13.7）。
 *
 * 缺省 = `owner`：这与服务器的默认一致，也是旧客户端（不带这个字段）的行为 ——
 * 新宿主配旧界面时只会"读到学生那一侧"，不会因为参数缺失而报错。
 *
 * ⚠️ **`counterpart` 必须原样透传**（v0.6.8 的 bug 就在这一层把非 `mentor` 一律归成
 * `owner`，于是界面明明要"对方那一侧"，请求却静默变成"owner 那一侧"，方向 B 下
 * 正好是**自己写的那份** —— 表现就是"下载到老文件"）。其他取值仍当缺省（不递怪值给服务器）。
 */
function asSource(v) {
    const s = asString(v);
    return s === 'mentor' || s === 'counterpart' ? s : 'owner';
}
/**
 * 归一研究方向（`SEEK_MENTOR` / `SEEK_STUDENT`）。
 *
 * 缺省 = `SEEK_MENTOR`：这是"学生发布研究求指导"的方向，也是**今天唯一存在的行为**
 * —— 旧界面（不带这个字段）点【寻找指导】时走的正是它。
 * 其它取值一律当缺省处理，不把奇怪的值递给服务器。
 */
function asDirection(v) {
    return asString(v) === 'SEEK_STUDENT' ? 'SEEK_STUDENT' : 'SEEK_MENTOR';
}
/** 正整数（费用类字段：0 / 负数 / 非数字一律视为无效）。 */
function asInt(v) {
    return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0;
}
/**
 * 归一"已二次确认展开的分类"（`buildUploadPlan` 的 `expand`）。
 *
 * 只当字符串数组收：界面递来的分类 id 是扫描器自己产生的（`experiments` 之类），
 * 未知值只会让扫描器什么都不展开 —— 不需要在这里校验白名单。多余的类型直接丢掉，
 * 不把奇怪的值递给扫描器。
 */
function asCategoryIds(v) {
    if (!Array.isArray(v))
        return [];
    return v.filter((x) => typeof x === 'string' && x.length > 0);
}
/** 普通对象读取（非对象 → null，不抛）。 */
function asRecordLike(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v)
        ? v
        : null;
}
/**
 * 比较两个版本串（容忍 `v` 前缀与 `-rc.x` 后缀）：按点分数字段比较，
 * 返回 `-1 | 0 | 1`。解析失败按 0 处理（防御即可，版本串都是自己维护的）。
 */
export function compareVersions(a, b) {
    const parse = (v) => v
        .trim()
        .replace(/^[vV]/, '')
        .split(/[-+]/)[0]
        .split('.')
        .map((n) => {
        const x = Number.parseInt(n, 10);
        return Number.isNaN(x) ? 0 : x;
    });
    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const x = pa[i] ?? 0;
        const y = pb[i] ?? 0;
        if (x > y)
            return 1;
        if (x < y)
            return -1;
    }
    return 0;
}
/**
 * 查 GitHub 上最新的 Release（`releases/latest`）。
 *
 * ⚠️ 失败（离线 / 超时 / 尚无任何 release → 404）一律返回 null：
 * 更新检查是**增值**能力，绝不能因 GitHub 不可达而让设置页报错或变慢。
 */
async function fetchLatestRelease(fetchImpl, timeoutMs) {
    if (typeof fetchImpl !== 'function')
        return null;
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new Error('timeout'));
        }, timeoutMs);
    });
    try {
        const res = (await Promise.race([
            fetchImpl(GITHUB_LATEST_RELEASE_URL, {
                headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-convfusion' },
                signal: controller.signal,
            }),
            timeout,
        ]));
        if (!res || !res.ok || res.status === 404)
            return null;
        const body = (await res.json());
        if (typeof body?.tag_name !== 'string' || !body.tag_name)
            return null;
        return {
            // 统一去掉 `v` 前缀：客户端渲染时自己加 `v`，两边口径一致
            latest: body.tag_name.replace(/^[vV]/, ''),
            url: typeof body.html_url === 'string' ? body.html_url : '',
        };
    }
    catch {
        return null;
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/**
 * 建立一个端点分发器。
 *
 * 端点表（客户端约定，改名即破坏设置页）：
 *
 * | endpoint | payload | 说明 |
 * |---|---|---|
 * | `state` | `{}` | 整页状态（类别 → Skill → 章节） |
 * | `dependencies/check` | `{}` | 重新探测本地外部依赖（tectonic），供【系统设置】的"重新检查" |
 * | `retrieval/saveKey` | `{ apiKey }` | 保存 OpenAlex API Key（**宿主侧落盘**，见端点实现里的理由）；回检索状态 |
 * | `retrieval/clearKey` | `{}` | 清除 OpenAlex API Key（回到"跟随环境变量"）；回检索状态 |
 * | `version/check` | `{}` | 插件更新检查（GitHub Releases `latest`；离线/无 release 时 `latest:null`） |
 * | `customization/save` | `{ skillId, section, text }` | 写入覆盖（空文本 = 清除） |
 * | `customization/reset` | `{ skillId, section }` | 清除一个章节的覆盖 |
 * | `customization/resetSkill` | `{ skillId }` | 清除一个 Skill 的全部覆盖 |
 * | `customization/resetAll` | `{}` | 清除全部定制（回到全系统原文） |
 * | `account/state` | `{}` | 【ConvFusion.com】登录状态（**不联网**） |
 * | `account/probe` | `{ serverUrl? }` | **只测连通性**（匿名 `/health`，最长 8 秒）；`reachable` 是结果不是错误 |
 * | `account/serverUrl` | `{ serverUrl }` | 保存服务器地址（空串 = 跟随环境配置）；只改地址**不动凭据** |
 * | `account/decision-assist` | `{ enabled }` | 保存决策辅助（DCRM）开关；不联网、不动凭据 |
 * | `account/login` | `{ apiKey, serverUrl? }` | 用 API Key 登录（联网验证后落盘） |
 * | `account/register` | `{ invitationCode, email, displayName, serverUrl? }` | 凭邀请码注册并登录 |
 * | `account/verify` | `{}` | 用已保存的凭据重新验证身份（联网） |
 * | `account/logout` | `{}` | 清除凭据（账号信息随之消失） |
 * | `account/tokens` | `{}` | 重新读 Token 余额（登录后显示 / 花完 Token 后刷新） |
 * | `account/usage` | `{}` | 用量与配额（存储空间已用 / 总额 + 项目阶梯 + 下次发布花费）；读不到 = `usage:null` |
 * | `account/pricing` | `{}` | 【价格体系】一屏价目：逐档 `fee-suggestion`（等级推荐价 / 押金 / 成功金）+ `price-guide`（汇率 / 区间）+ `usage`（发布阶梯 / 存储单价）；只聚合已有接口 |
 * | `trajectory/state` | `{ sessionId?, refresh? }` | 【数据与服务】轨迹状态：授权 / 采集模式 / 待上传 / 已上传 / 本工作区策略 |
 * | `trajectory/consent` | `{ enabled, sessionId? }` | 账号级轨迹授权（写服务器 `PUT /trajectory/consent`）；独立于 DCRM |
 * | `trajectory/workspace-policy` | `{ policy, sessionId? }` | 本工作区退出 / 恢复采集（写 `.convfusion/work.json`） |
 * | `trajectory/flush` | `{ sessionId? }` | 立即同步本地队列（后台 uploader） |
 * | `account/recharge-request` | `{ amount, reason? }` | 提交**续费申请**（只记录意向，不改余额；管理员事后批准） |
 * | `account/recharge-requests` | `{}` | 查看**本人**的续费申请记录（判断有没有待处理的） |
 * | `work/mine` | `{}` | **本机**研究工作（有效研究项目的工作区；不联网、不需登录） |
 * | `work/uploadPlan` | `{ id }` | 发布前的**上传计划**（分类/体积/默认选择）+ 用量与配额 |
 * | `work/publish` | `{ id, selection?, remember? }` | 发布：建项目 → 传状态 → **传附件** → 发布 |
 * | `work/list` | `{}` | 研究网络里已公开的研究工作（需登录；条数由服务器定） |
 * | `work/summary` | `{ projectId }` | 一项研究工作的摘要（免费） |
 * | `work/brief` | `{ projectId, intentKey }` | 一项研究工作的简报（非 owner 花 1 Token） |
 * | `mentor/fee-suggestion` | `{ jcrLevel?, ccfLevel? }` | 指导费用建议：给论文等级（JCR 1–4 / CCF A–C）→ **该等级的价格**；不给 → 兜底价（100 / 20 / 80，非论文类条件用） |
 * | `mentor/propose` | `{ projectId, guidanceScope, totalFee, depositAmount, successPaymentAmount, successCondition }` | 发起指导提案（免费；同一项目同一导师只能有一个生效提案）。**论文类条件必须带等级**（`successCondition.jcrLevel` / `ccfLevel`），服务器缺等级直接 400 |
 * | `mentor/list` | `{}` | 我涉及的指导提案（我发起的 + 我收到的）；ACCEPTED 的带 `reviewFiles`（导师已上传几份，服务器 `review_files`）与 **`sync`**（"学生更新了工作区吗"：与本地水位比对的结果，`null` = 无从判断） |
 * | `mentor/accept` | `{ proposalId, intentKey }` | 接受指导（研究者）→ **冻结押金**、建合同与关系 |
 * | `mentor/reject` | `{ proposalId }` | 拒绝指导（研究者） |
 * | `mentor/downloadState` | `{ projectId, prefix, source? }` | 【下载】对话框一次拿齐：预检（文件数 / 体积 / 预计文件名）+ **全部**可选工作区（`source` 选哪一侧，省略 = `owner`） |
 * | `mentor/download` | `{ projectId, workspaceId, prefix, source? }` | 只把 ZIP 存进所选工作区（**流式落盘、不解压、不覆盖**，同名加序号） |
 * | `mentor/downloadProgress` | `{ projectId }` | 下载期间的实时进度 `{ received, running }`（界面按秒问；本地读，不触网） |
 * | `mentor/uploadState` | `{}` | 【上传】对话框的工作区下拉：本机**含研究定义**的工作区（`<ws>/workspace/` 或旧布局 `<ws>`） |
 * | `mentor/uploadPlan` | `{ workspaceId }` | 所选工作区的**文件清单**（`mentor` 口径分类 + 默认勾选 + 体积 + 超限项） |
 * | `mentor/upload` | `{ projectId, workspaceId, paths, source? }` | 回传"我这一份工作区"：与**自己那一侧**的 `sha256` 比对 → 只传变化的 → 分批上传 |
 * | `mentor/uploadProgress` | `{ projectId }` | 上传期间的实时进度 `{ doneFiles, totalFiles, sentBytes, totalBytes, running }`（本地读、不触网） |
 *
 * ⚠️ **两侧并存**（协议 v20，服务器 `?source=owner|mentor`）：项目文件空间里同一路径可以
 * 同时存在学生自己那份（`owner`）与导师回传那份（`mentor`），**互不覆盖**。规矩是
 * **比对自己那一侧、下载对方那一侧**（表见 `server-client.ts` 的 `FileSource`）。
 * 不带 `source` → 一律按 `owner`（= 服务器默认，也是 v19 界面的行为：不会出错，
 * 但学生读不到导师那份）。
 *
 * ⚠️ 回传**按原相对路径**写进项目文件空间的**导师那一侧**（v20 起两侧并存，
 * 与学生那份同名而互不覆盖）—— 因此需要服务器允许导师写 `review/` 之外的路径
 * （见 `server-client.ts` 的 `MENTOR_REVIEW_PREFIX` 与
 * `dev-notes/v0.5.4-mentor-workspace-upload.md`）。旧服务器上会拿到 403
 * `FILE_PATH_RESERVED` → `path-reserved`，界面**如实说**"服务器需放开"。
 *
 * ℹ️ v19 删除了 `mentor/pickDirectory` 与 `mentor/scanReview`：上传源不再是"用户手选的
 * 磁盘目录 + 只扫 `review/`"，而是**注册表里的工作区 + 研究根全量清单**。
 *
 * ⚠️ **凭据纪律**（改动这里前先读 `server-client.ts` 文件头）：
 * 服务器地址与 API Key 只出现在**宿主**与**服务器**之间；本渠道的任何返回值都不得
 * 包含 `cf_live_…`。`account/*` 一律返回 {@link AccountState}（只有可用性 + 账号信息）。
 */
export function createSettingsRpcHandler(deps) {
    const env = () => deps.env ?? process.env;
    const state = () => buildSettingsState(deps.getConfig(), deps.store, deps.resolvePath ?? resolveCustomizationPath, describeLocalDependencies, env(), deps.version);
    /** 服务器请求参数（统一注入 fetch / 超时 / 环境变量）。 */
    /**
     * 服务器调用的公共选项。
     *
     * @param workspaceId 这项工作在本机的身份（`ws_…`）——**写请求带上它**，
     *   服务器据此拒绝"往别人的项目里写"（本机映射指错时唯一的兜底，
     *   见 `server-client.ts` 的 `ServerRequestOptions.workspaceId`）。
     */
    const netOptions = (workspaceId) => ({
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.serverTimeoutMs === undefined ? {} : { timeoutMs: deps.serverTimeoutMs }),
        ...(workspaceId ? { workspaceId } : {}),
    });
    /**
     * 【下载】的**实时进度**（`mentor/downloadProgress` 读它）。
     *
     * 为什么要有：浏览器↔宿主是**一次请求一次响应**，而下载一个十几 MB 的工作区快照
     * 在细链路上要一两分钟 —— 那段时间里界面只有一句「读取中…」，用户分不清慢和死
     * （2026-09 真实反馈）。宿主是下载的那一方，只有它知道"已经收了多少字节"，
     * 所以它在自己进程里记着，界面按秒来问。
     *
     * 只记**最近一次**下载：同一时刻界面只允许开一个下载对话框（按钮 busy 期间禁用）。
     */
    let downloadProgress = null;
    /**
     * 【上传】的**实时进度**（`mentor/uploadProgress` 读它）。
     *
     * 与下载对称、理由相同：传一整个工作区是"几十个文件 / 几十 MB"的一串请求，
     * 浏览器那一次 `post` 要等到**全部批次**做完才返回。没有进度的话，用户面对的
     * 就是一分钟以上的「上传中…」——分不清慢和死（2026-09 下载那次的原话）。
     *
     * ⚠️ **两个流程共用这一份记录**（都按 `projectId` 区分，所以不会互相读到）：
     *   1. 导师回传文件（`mentor/upload`）；
     *   2. **发布研究工作**（`work/publish` 的附件阶段）。
     * 界面把两者画成同一根进度条 —— 之前只有 (1) 上报，于是【我的】里发布一个带附件的
     * 工作时完全没有进度（2026-10 用户实测报告）。
     *
     * 只记**最近一次上传**：界面在 busy 期间禁用按钮，同一时刻只有一次。
     */
    let uploadProgress = null;
    /**
     * 开始记录一次文件上传（返回**正在被递增的那个对象**，调用方按批更新它）。
     *
     * `totalFiles` / `totalBytes` 允许先给 0（"还不知道要传什么，但活已经开始了"）：
     * 界面据此先显示"进行中"的进度条，等文件清单算出来再变成确定的百分比。
     */
    const beginUploadProgress = (keys, totalFiles, totalBytes) => {
        const record = { keys: [...new Set(keys.filter(Boolean))], doneFiles: 0, totalFiles, sentBytes: 0, totalBytes, running: true };
        uploadProgress = record;
        return record;
    };
    /**
     * **这台服务器支不支持分阶段上传**（`/projects/{id}/uploads`，v0.7.3）。
     *
     * 判据是一次**只读**探测（`GET /uploads/active`）：
     *   · 支持 → 回作业或 `null`；
     *   · 旧服务器 → 路由不存在，FastAPI 回 404 **但错误体里没有 `error.code`**
     *     （我们的 `mapHttpError` 只在有 `error.code` 时给 `serverCode`），据此区分
     *     "服务器没这个接口"与"项目不存在"（后者带 `PROJECT_NOT_FOUND`）。
     *
     * 结果按 `服务器|key指纹` 缓存：一次会话里同一台服务器只探一次。其它异常
     * （网络、项目已删）**不写缓存** —— 那不代表服务器不支持。
     */
    const uploadCapability = new Map();
    const canUseStagedUploads = async (base, apiKey, projectId, options) => {
        if (deps.workspaceUploads === false)
            return false;
        const scope = `${base}|${createHash('sha256').update(apiKey).digest('hex')}`;
        const known = uploadCapability.get(scope);
        if (known !== undefined)
            return known;
        try {
            await workspaceUploadRequest(base, apiKey, projectId, 'GET', '/active', undefined, options, '能力探测');
            uploadCapability.set(scope, true);
            return true;
        }
        catch (e) {
            if (e instanceof ServerError && e.code === 'not-found' && !e.serverCode) {
                uploadCapability.set(scope, false);
                return false;
            }
            // 说不准（网络 / 项目刚被删）：这一次退回老路径，但不把服务器记成"不支持"
            return false;
        }
    };
    /**
     * 把**老路径**的进度记录镜像到作业的 `progress`（界面统一问 `upload/status`）。
     *
     * 为什么需要：服务器不支持分阶段上传时，作业壳里跑的仍是老的分批上传，
     * 进度写在模块级 `uploadProgress` 里（老的 `mentor/uploadProgress` 读它）。
     * 不镜像的话，新界面的进度条会一直停在 0。
     */
    const mirrorProgress = (control, record) => {
        if (!control)
            return;
        control.progress.doneFiles = record.doneFiles;
        control.progress.totalFiles = record.totalFiles;
        control.progress.sentBytes = record.sentBytes;
        control.progress.totalBytes = record.totalBytes;
        control.progress.running = record.running;
    };
    const uploadJobs = new Map();
    /**
     * 更新检查：进程内缓存 + 静默降级（见 {@link fetchLatestRelease}）。
     * 缓存失败结果同样防抖 —— 不可达时也不能每次进设置页都重试。
     */
    let versionCheckCache = null;
    const checkGitHubVersion = async () => {
        const current = deps.version ?? '0.0.0';
        const now = Date.now();
        const cached = versionCheckCache && now - versionCheckCache.at < VERSION_CHECK_TTL_MS ? versionCheckCache : null;
        if (cached) {
            return {
                current,
                latest: cached.latest,
                outdated: cached.latest !== null && compareVersions(cached.latest, current) > 0,
                url: cached.url,
                checkedAt: new Date(cached.at).toISOString(),
            };
        }
        const found = await fetchLatestRelease(deps.fetchImpl, VERSION_CHECK_TIMEOUT_MS);
        versionCheckCache = { at: now, latest: found?.latest ?? null, url: found?.url ?? null };
        return {
            current,
            latest: versionCheckCache.latest,
            outdated: versionCheckCache.latest !== null && compareVersions(versionCheckCache.latest, current) > 0,
            url: versionCheckCache.url,
            checkedAt: new Date(now).toISOString(),
        };
    };
    /**
     * 当前凭据对应的账号 id（"这一项简报买过没有"要按**账号**分开记）。
     *
     * 缓存的键**含凭据**：同一台服务器换账号登录绝不会命中上一个人的记录 ——
     * 复用别人的"已买过"会导致**静默扣费**，正是要避免的事。
     *
     * 解析失败一律返回 `null`（= 不知道）：界面照常弹确认框。宁可多问一次。
     */
    const accountIdCache = new Map();
    const resolveAccountId = async (base, apiKey) => {
        const cacheKey = `${base}\u0000${apiKey}`;
        const cached = accountIdCache.get(cacheKey);
        if (cached)
            return cached;
        try {
            const me = await fetchAccount(base, apiKey, netOptions());
            accountIdCache.set(cacheKey, me.id);
            return me.id;
        }
        catch {
            return null;
        }
    };
    /**
     * 给列表补上"这一项的简报已经买过"（本地记忆，见 `paid-briefs.ts`）。
     *
     * 拿不到账号时**不标注**（`briefOpened` 保持缺省）—— 界面会照常提醒，
     * 只是多问一次，而不会漏问。
     */
    const annotateOpenedBriefs = async (base, apiKey, items) => {
        if (!deps.paidBriefStore || items.length === 0)
            return items;
        const accountId = await resolveAccountId(base, apiKey);
        if (!accountId)
            return items;
        return items.map((item) => ({
            ...item,
            briefOpened: deps.paidBriefStore.has(base, accountId, item.projectId),
        }));
    };
    /**
     * 把凭据（以及可选的服务器地址）写回设置，并返回**写完之后**的登录状态。
     *
     * ⚠️ 不能写回后再 `getConfig()` 读一遍：`settings.update()` 是异步提交，
     * 宿主还要等下一轮才把新值写进 volatile 引用 —— 立刻重读会拿到旧值，
     * 界面会显示"未登录"，看起来像失败。
     * 所以这里用 patch 与旧配置**显式合并**出返回值。
     */
    const persist = async (patch, account, tokens = null) => {
        if (!deps.setConfig) {
            return fail('storage-unavailable', '设置存储当前不可用，无法保存 ConvFusion.com 凭据。请检查 DSH 的设置服务是否正常。');
        }
        try {
            await deps.setConfig(patch);
        }
        catch (e) {
            return fail('storage-unavailable', `保存凭据失败：${e instanceof Error ? e.message : String(e)}`);
        }
        const merged = { ...deps.getConfig(), ...patch };
        return { ok: true, value: buildAccountState(merged, env(), account, { tokens }) };
    };
    /**
     * 把一个配置补丁落进本机设置文档（**不含**凭据语义的通用写入）。
     *
     * 与 {@link persist} 的区别只有一个：不组装账号状态。失败一律翻成
     * `storage-unavailable` —— "看着保存成功、重启后没了"是最坏的形态，
     * 所以设置存储不可用时**明确报错**，绝不静默丢弃。
     */
    const persistConfigPatch = async (patch) => {
        if (!deps.setConfig) {
            return fail('storage-unavailable', '设置存储当前不可用，无法保存。请检查 DSH 的设置服务是否正常。');
        }
        try {
            await deps.setConfig(patch);
        }
        catch (e) {
            return fail('storage-unavailable', `保存失败：${e instanceof Error ? e.message : String(e)}`);
        }
        return { ok: true, value: {} };
    };
    /** 检索凭据状态（回给浏览器的形态：只有"能不能用 + 从哪来"，**没有密钥**）。 */
    const retrievalStatus = (config) => ({
        ...describeOpenAlexKey(config, env()),
        envVar: OPENALEX_API_KEY_ENV,
    });
    /**
     * 读余额，**尽力而为**：失败返回 null（不抛出）。
     *
     * 余额是登录成功的"附加信息"：把它做成硬依赖，会让一次网络抖动把已经成功的登录
     * 变成失败（用户看到的是"登录失败"，实际凭据已经验证通过并落盘）——
     * 那是最容易让人误判的形态。拿不到就不显示，用户点「重新验证」即可。
     */
    const tryBalance = async (base, apiKey) => {
        try {
            return await fetchTokenBalance(base, apiKey, netOptions());
        }
        catch {
            return null;
        }
    };
    /** 把 `ServerError` 变成设置面的失败信封（code 原样带出，界面据此给动作）。 */
    const serverFail = (e) => {
        if (e instanceof ServerError)
            return fail(e.code, e.message);
        return fail('internal', e instanceof Error ? e.message : String(e));
    };
    /**
     * 定这次登录/注册要连哪台服务器。
     *
     * 请求里给了地址就用它（用户在界面上改过），否则用**当前生效**的地址 ——
     * 即 `resolveServerUrl` 的完整优先级（设置文档 > 环境变量 > 环境配置文件 > 内置兜底）。
     * 不能退化成"内置兜底"：那会让"没填地址"在生产环境里指向开发机。
     *
     * @throws {ServerError} `bad-url`
     */
    const requestBase = (raw) => {
        const given = typeof raw === 'string' ? raw.trim() : '';
        if (given)
            return normalizeBaseUrl(given);
        return normalizeBaseUrl(resolveServerUrl(deps.getConfig(), env()).url);
    };
    /**
     * 把一把 Key 写进**它所属服务器**的槽，并顺手完成旧单值结构（`convfusionApiKey`）的迁移。
     *
     * 背景（2026-09 用户报的 bug）：凭据是**绑定在服务器上**的，但配置里只有一份。
     * 换到线上后宿主仍把那份开发 Key 发过去，服务器当然不认，用户看到的却是一句
     * 「API Key 无效或不存在，请核对后重试」—— 话没说错，但完全指错了方向。
     * 现在分两个槽（`convfusionDevApiKey` / `convfusionProdApiKey`），按地址取用。
     *
     * ⚠️ **迁移方向：旧单值字段 → 开发槽**。单值时代只有开发服务器（生产域名当时还没开通），
     * 那份 Key 必然属于开发服务器。写进开发槽有两个好处：① 保住它，切回本机就能直接用；
     * ② 绝不会被发到线上 —— 把开发 Key 发给线上服务器就是白送凭据。
     *
     * 槽的赋值排在迁移**之后**，保证本次登录的 Key 一定落到正确的槽里，不被迁移覆盖。
     */
    const credentialPatch = (config, base, apiKey) => {
        const slot = serverSlotOf(base, env());
        const legacy = (config.convfusionApiKey ?? '').trim();
        const migration = {};
        if (legacy) {
            if (!(config.convfusionDevApiKey ?? '').trim())
                migration.convfusionDevApiKey = legacy;
            // 迁移完成：旧字段清空，避免同一份凭据在两处长期并存（也就不再被误读）
            migration.convfusionApiKey = '';
        }
        return {
            ...migration,
            serverUrl: base,
            ...(slot === 'development' ? { convfusionDevApiKey: apiKey } : { convfusionProdApiKey: apiKey }),
        };
    };
    /**
     * 本机研究工作的映射存储。
     *
     * 入口会注入**落盘**的实现；没注入时退回内存表（重启即失）——
     * 这样精简 profile / 测试里插件仍能工作，只是不会记住"已发布"。
     */
    const publishedStore = deps.publishedStore ?? createMemoryPublishedStore();
    /**
     * 与"上次已上传的指纹"对比，算出**新增/变化**的文件。
     *
     * ⚠️ 服务器**不去重**（同路径重复上传 = 新行 + 新字节），所以「更新」只能靠
     * 本地指纹做增量 —— 否则每点一次「更新」，185 个文件就在服务器上多一份。
     */
    const diffAgainstUploaded = async (researchRoot, record) => {
        const known = record?.files ?? {};
        const changed = [];
        const unchanged = [];
        for (const [relPath, digest] of Object.entries(known)) {
            const abs = resolve(researchRoot, relPath);
            if (!existsSync(abs))
                continue; // 本地已删除：这里不处理（服务器侧删除要显式 DELETE）
            const now = await fileDigest(abs);
            if (now === digest)
                unchanged.push(relPath);
            else
                changed.push(relPath);
        }
        return { changed, unchanged };
    };
    /**
     * 收集本机研究工作（注册表 → 有效研究项目 → 进展快照）。
     *
     * `work/mine` 与 `work/publish` 共用：**进度只算一次**（读盘不便宜），
     * 发布时就地把同一份快照组装成服务器的内容 Envelope。
     */
    /**
     * 这条发布记录**属于现在住在这个路径上的研究**吗？
     *
     * ## 为什么需要（2026-10 实测的故障）
     *
     * 用户在同一个会话工作区里换进换出多项研究。新研究占用旧路径时，旧记录会"贴"到它身上
     * ——界面显示"已在网络中"，点【更新研究工作】就会把**新研究的状态写进旧研究的项目**。
     * 记录键已经改成 work_id，但**旧记录（v0.6.2 之前写的）没有 `workId`、也没有指纹**，
     * 光看它无法自证 —— 于是必须靠**当前研究根**一侧的证据来判：
     *
     * ```text
     * mine     记录里的 workId / 指纹与当前研究根一致；或旧记录但**工作名未变**
     * not-mine 记录里的 workId / 指纹与当前研究根**不一致**（明确是另一项研究）
     * unknown  旧记录 + 当前研究根**有身份**（说明这项研究发布过，那旧记录就是别人留下的）
     * ```
     *
     * 只有 `mine` 才允许：显示"已在网络中" / 出现【更新研究工作】 / 复用它做增量与写项目。
     * `not-mine` / `unknown` 一律当"未发布"——重新发布是安全的一侧（多一个项目）
     * 远远好过写错项目（覆盖，不可逆）。
     *
     * @param record 发布记录
     * @param workId 当前研究根的身份（`null` = 还没发布过）
     * @param fingerprint 当前研究根的指纹（`project.md` 的 `created_at`）
     * @param workName 当前研究工作名（旧记录只有这一条可比对的证据）
     */
    const attributeRecord = async (root, record, workId, fingerprint, workName) => {
        // 有身份就按身份判（最强判据）
        if (record.workId) {
            if (!workId)
                return 'not-mine'; // 记录说是某项已发布的研究，而这个路径上的研究没发布过
            return record.workId === workId ? 'mine' : 'not-mine';
        }
        // 其次按研究根指纹
        if (record.rootFingerprint) {
            if (!fingerprint)
                return 'unknown';
            return record.rootFingerprint === fingerprint ? 'mine' : 'not-mine';
        }
        /*
         * 旧记录（两个字段都没有）：先用**文件指纹**当证据 ——
         * 记录里存着上次上传的 `relPath → sha256`，抽几个当前文件重新算一遍：
         *   · 有一个对得上 → 同一项研究（**能扛改名**：论文改名不影响文件内容）；
         *   · 查得到却没一个对得上 → **另一项研究**（比如换进了一个新建的研究）；
         *   · 一个都查不到（文件都删了/挪了）→ 只能退回名字。
         */
        /*
         * ⚠️ 文件指纹只能当**正面**证据：对得上 ⇒ 同一项研究（内容没变过）；
         * 对不上**不能反证** —— 用户两次发布之间本来就在改文件（这是常态）。
         * 第一版把"对不上"当成"另一项研究"，于是只要改过 `project.md`，那项工作就会被判成
         * "未发布"（自检当场抓到：连测试夹具里的假指纹都命中）。
         */
        for (const [relPath, digest] of Object.entries(record.files ?? {}).slice(0, 3)) {
            try {
                if ((await fileDigest(resolve(root, relPath))) === digest)
                    return 'mine';
            }
            catch {
                /* 读不到不算证据（文件可能已被删/改名） */
            }
        }
        /*
         * 没有文件证据 → 只能看名字：**相同就认**，不同则 `unknown`（无法排除"另一项研究"）。
         *
         * 连名字都没有 = **一点可比对的证据都没有**（极简/极老记录）→ 维持旧行为（认）。
         * 这一侧必须宽：否则历史数据会集体变成"未发布"，用户会以为自己的研究工作丢了；
         * 而真正危险的场景（换进一项新研究）必然带着**不同的名字与不同的文件**，
         * 前两条证据就能拦住。
         */
        const nameAtPublish = (record.title ?? '').trim();
        if (!nameAtPublish)
            return 'mine';
        return nameAtPublish === workName.trim() ? 'mine' : 'unknown';
    };
    const collectLocalWorks = async () => {
        const listed = deps.listLocalWorkspaces
            ? await deps.listLocalWorkspaces()
            : { available: false, reason: '宿主未提供工作区注册表读取接口', items: [] };
        const skillContent = (id) => effectiveSkillContentById(id, deps.store);
        const items = [];
        const sources = new Map();
        for (const w of listed.items) {
            /**
             * 目录真身 + 是否存在。
             *
             * ⚠️ 用 `realpath` 而不是直接用注册表里的字符串：注册表存的是**登记时的路径**，
             * 它可能是符号链接。Additive 的 `inspectWorkspaceDir` 就是同一语义 ——
             * 列表显示登记值，**实际读写走真身**。
             */
            let canonical = resolve(w.path);
            let isDir = false;
            try {
                canonical = realpathSync(w.path);
                isDir = statSync(canonical).isDirectory();
            }
            catch {
                isDir = false;
            }
            const missingDir = !isDir;
            const root = researchWorkspaceOf(canonical);
            // 只列**有效**研究项目：目录不在、或没有 project.md / research-state.md 的都跳过
            if (missingDir || !isResearchWorkspace(root))
                continue;
            let progress = null;
            try {
                progress = buildWorkspaceProgress(captureProgress(root, skillContent));
            }
            catch {
                /* 读不动就当"未知"，不把这个工作区从列表里抹掉 */
            }
            const title = w.title.trim() || basename(canonical);
            /*
             * 两个方向各读一条记录 —— 一个工作区可以**同时**是"学生求指导的研究"和
             * "导师招学生的选题"（服务器上是两个项目）。没有的方向就不出现在数组里，
             * 界面据此把该按钮显示成「寻找…」而不是「更新…」。
             */
            const workNameForAttr = researchWorkName(root, title).name;
            const idForAttr = readLocalIdentity(root, deps.workIdentity).workspaceId;
            const fingerprintForAttr = researchRootFingerprint(root);
            const published = await (async () => {
                const rows = [];
                for (const direction of PROJECT_DIRECTIONS) {
                    const record = publishedStore.get(root, direction);
                    if (!record)
                        continue;
                    // 归属不明的记录一律当"未发布"：宁可让用户重新发布，也不写错项目（覆盖不可逆）
                    const mine = await attributeRecord(root, record, idForAttr, fingerprintForAttr, workNameForAttr);
                    if (mine !== 'mine')
                        continue;
                    rows.push({
                        direction,
                        projectId: record.projectId,
                        version: record.version,
                        updatedAt: record.updatedAt,
                        serverUrl: record.serverUrl,
                        accountId: record.accountId,
                    });
                }
                return rows;
            })();
            if (progress)
                sources.set(w.id, { root, title, progress });
            /*
             * 研究工作自己的名字与身份。
             *
             * - 名字：论文标题 > 已采纳主题 > 注册表标题兜底（与发布时上送的名字**同源**，
             *   所以界面上看到的与网络里看到的是同一个名字）；
             * - 身份：本机标记/注册表里的 `workspace_id`；新建的研究还没有 → `null`
             *   （发布之后由服务器返回并落盘）。
             */
            const workName = researchWorkName(root, title).name;
            const workId = readLocalIdentity(root, deps.workIdentity).workspaceId;
            items.push({
                id: w.id,
                // 缺省标题用**会话工作区**的目录名（`.../proj-b`），不是研究根
                // —— 研究根永远叫 `workspace`，拿它当标题等于每个项目同名
                title,
                workName,
                workId,
                // path 保留注册表里的**登记值**；researchRoot 是真身路径上的研究根
                path: w.path,
                researchRoot: root,
                missingDir,
                stage: progress?.progress.stage ?? null,
                overall: progress?.overall ?? 0,
                counts: progress?.counts ?? [],
                paper: progress?.paper ?? false,
                clarity: progress?.need.clarity ?? 'unknown',
                updatedAt: w.updatedAt,
                published,
            });
        }
        return {
            available: listed.available,
            ...(listed.reason ? { reason: listed.reason } : {}),
            items,
            sources,
        };
    };
    /**
     * 让「已在网络中」这个标记**以服务器为准**（本地记录只能说明"我传过"）。
     *
     * 服务器删了项目、或把项目取消发布，本地文件不会自己知道 —— 于是界面会一直挂着
     * 一个已经不存在的项目，点「更新」还会去写一个死掉的 `project_id`。所以列
     * 【研究工作 · 我的】时核一次（每个已记录的工作区一次 `GET /projects/{id}`）：
     *
     * | 服务器回答 | 显示标记 | 本地记录 |
     * |---|---|---|
     * | `visibility = PUBLISHED` | 是 | 回写 `serverVisibility` + `checkedAt` |
     * | 其它 visibility（如 `PRIVATE`） | 否 | 回写（下次发布仍复用同一项目） |
     * | `404`（项目已删） | 否 | **删掉**（否则永远撞死 id） |
     * | 查不通（离线/未登录/超时） | 按本地记录 | 不动 —— "读不到"不等于"服务器上没有" |
     */
    const verifyPublished = async (items, apiKey, base) => {
        /*
         * ① 先按**当前服务器**归位，这一步**与有没有凭据无关**。
         *
         * ⚠️ 早先的写法是"没凭据就直接原样返回"，于是切到另一台服务器（那里还没登录）时，
         * 【我的】仍然带着**上一台服务器**的发布记录 —— 界面显示"已在网络中"，
         * 而当前这台服务器上其实什么都没有。用户看到的和服务实际连的不是同一台。
         *
         * ⚠️ 逐**方向**过滤：两个方向的记录可能分属两台服务器（先在开发服发布、
         * 后在生产服发布），不能一起丢。
         */
        const baseKey = serverAddressKey(base);
        const scoped = items.map((it) => ({
            ...it,
            published: it.published.filter((r) => serverAddressKey(r.serverUrl) === baseKey),
        }));
        if (!apiKey)
            return scoped;
        const targets = scoped.flatMap((it) => it.published.map((r) => ({ item: it, record: r })));
        if (targets.length === 0)
            return scoped;
        const checkedAt = new Date().toISOString();
        const checks = await Promise.all(targets.map(async ({ item, record }) => {
            try {
                const project = await fetchProject(base, apiKey, record.projectId, netOptions());
                return { item, record, visibility: project.visibility, workspaceId: project.workspaceId, gone: false };
            }
            catch (e) {
                // 只有"服务器明确说不存在"才算消失；网络/超时/其它错误一律不下结论
                return {
                    item,
                    record,
                    visibility: null,
                    workspaceId: undefined,
                    gone: e instanceof ServerError && e.code === 'not-found',
                };
            }
        }));
        // 服务器说什么就写回什么（`serverVisibility` / `checkedAt`）—— 本地记录里的
        // "我传过什么"（files / selection / version）在核对时不改
        for (const c of checks) {
            if (c.visibility === null && !c.gone)
                continue;
            const record = publishedStore.get(c.item.researchRoot, c.record.direction);
            if (!record)
                continue;
            if (c.gone)
                publishedStore.remove(c.item.researchRoot, c.record.direction);
            else
                publishedStore.set(c.item.researchRoot, { ...record, serverVisibility: c.visibility, checkedAt });
        }
        /*
         * ② 顺带**对齐身份**：这次核对本来就回查了项目（`GET /projects/{id}`），
         * 而它是规格里"回查已发布项目时对齐身份"的那一处。
         *
         * 为什么必须有：界面要按 **work_id** 区分研究工作（不是按会话工作区目录名），
         * 而"老版本插件发布的工作"本机没有 id —— 不对齐的话那份工作永远显示不出身份，
         * 直到用户再点一次发布。**本机已经有值时不覆盖**：值不同属于冲突，
         * 交给既有冲突判定去说（见 `readLocalIdentity` 的纪律），这里不静默改。
         */
        for (const c of checks) {
            if (!c.workspaceId)
                continue;
            try {
                if (readLocalIdentity(c.item.researchRoot, deps.workIdentity).workspaceId)
                    continue;
                const identity = makeWorkIdentity({
                    workspaceId: c.workspaceId,
                    projectId: c.record.projectId,
                    serverUrl: base,
                    accountId: c.record.accountId,
                    role: 'owner',
                    ...(researchRootFingerprint(c.item.researchRoot)
                        ? { rootFingerprint: researchRootFingerprint(c.item.researchRoot) }
                        : {}),
                });
                deps.workIdentity?.set(c.item.researchRoot, identity);
                writeWorkMarker(c.item.researchRoot, identity);
            }
            catch {
                /* 记账失败不该让列表失败 */
            }
        }
        for (const c of checks) {
            // 服务器上没有 / 已取消发布 → 这个方向不再显示"已在网络中"
            const visible = !c.gone && (c.visibility === null || c.visibility === 'PUBLISHED');
            if (!visible)
                c.item.published = c.item.published.filter((r) => r !== c.record);
        }
        /*
         * 身份是**上一步刚写下去的**（本次调用里 `items` 是在此之前构造的），
         * 所以这里补一次：否则界面要等下一次刷新才看得到 work_id。
         */
        for (const it of scoped) {
            if (it.workId)
                continue;
            it.workId = readLocalIdentity(it.researchRoot, deps.workIdentity).workspaceId;
        }
        /*
         * ③ **有 id 才谈"更新"**（2026-10 用户拍板）：服务器支持身份、而这项工作本机拿不到 id
         * → 那条发布记录无法归属到它（可能是**路径换过住户**留下的），一律当"未发布"处理：
         * 界面因此显示【寻找…】（不会出现【更新研究工作】），也就不会把内容写进别人的项目。
         *
         * 只在服务器**确实有身份概念**时这么做（`workspaceId !== undefined`）：
         * 老服务器没有这个概念 → 保持原行为（否则会让老用户重新发布，反而多出一个项目）。
         */
        const serverHasIds = checks.some((c) => c.workspaceId !== undefined);
        if (serverHasIds) {
            for (const it of scoped) {
                if (!it.workId && it.published.length > 0)
                    it.published = [];
            }
        }
        return scoped;
    };
    /**
     * 读**当前服务器**的发布记录（服务器不匹配就等于"没发布过"）。
     *
     * ⚠️ 发布记录是**绑定在服务器上**的（`record.serverUrl`）。同一个工作区在两台服务器上
     * 都发布过时，拿另一台的记录去做"增量上传"会**漏传** —— `previousFiles[relPath]` 里那些
     * 指纹是在**另一台**上传出来的，新服务器上根本没有这些附件，但比对结果是"没变化"，
     * 于是被跳过。界面上的"已在网络中"同样会是假的。
     *
     * ⚠️ 方向也要对得上：两个方向是服务器上**两个不同的项目**，拿"求指导"那份记录去给
     * "找学生"做增量，比对的项目根本不是同一个。
     *
     * 地址比较走 `serverAddressKey`：配置文件里可能带末尾斜杠，字符串直接比会错判成两台。
     */
    const recordOn = async (item, base, direction) => {
        const root = item.root;
        const record = publishedStore.get(root, direction);
        if (!record)
            return undefined;
        if (serverAddressKey(record.serverUrl) !== serverAddressKey(base))
            return undefined;
        /*
         * ⚠️ 还要过**归属判定**：这条记录可能属于曾住在这个路径上的**另一项研究**
         * （用户换进换出多项研究）。归属不明时**不能**当"上次发布"用 —— 否则
         * 新研究的发布会把状态写进旧研究的项目（覆盖，不可逆）。
         */
        const mine = await attributeRecord(root, record, readLocalIdentity(root, deps.workIdentity).workspaceId, researchRootFingerprint(root), researchWorkName(root, item.title).name);
        return mine === 'mine' ? record : undefined;
    };
    /**
     * 服务器的工作列表（【可指导】/【可加入】）也是**服务器**的状态；顺带把本地记录对齐。
     *
     * 列表里出现的项目必然是"在网络上可见"的，所以若它的 `project_id` 正好是本机
     * 一条发布记录（自己的工作也出现在列表里），就把那条记录刷新为 `PUBLISHED`。
     * 列表是抽样、不是全集，所以**只在命中时更新，绝不由"没出现"推断删除**。
     */
    const syncRecordsFromWorkList = (items) => {
        if (items.length === 0)
            return;
        const ids = new Set(items.map((it) => it.projectId));
        const checkedAt = new Date().toISOString();
        for (const record of Object.values(publishedStore.all())) {
            if (!ids.has(record.projectId))
                continue;
            if (record.serverVisibility === 'PUBLISHED' && record.checkedAt)
                continue;
            // 键可能是**身份**也可能是路径（迁移期）→ 必须按项目原地更新，不能"解析键再 set"
            publishedStore.updateByProject(record.projectId, { serverVisibility: 'PUBLISHED', checkedAt });
        }
    };
    /**
    * 解析【数据与服务】要操作的**研究根**。
    *
    * 会话内（社区 Tab）优先用该会话自己的工作区（权威）；设置页没有会话身份时，
    * 退化为"最近一次解析出的研究根"。两者都不是研究根 → `undefined`（界面隐藏工作区级操作，
    * 而不是写错工作区）。
    */
    const trajectoryWorkspaceRoot = (p) => {
        const sessionId = asString(p.sessionId);
        const sessionWorkspace = sessionId ? deps.resolveSessionWorkspace?.(sessionId) : undefined;
        if (sessionWorkspace) {
            const root = researchWorkspaceOf(sessionWorkspace);
            return isResearchWorkspace(root) ? root : undefined;
        }
        const fallback = deps.currentResearchWorkspace?.();
        return fallback && isResearchWorkspace(fallback) ? fallback : undefined;
    };
    const dispatch = async (endpoint, payload, upload) => {
        const p = (payload ?? {});
        try {
            switch (endpoint) {
                case 'state':
                    return { ok: true, value: state() };
                /**
                 * 重新探测本地外部依赖。
                 *
                 * 用户可能刚装完 tectonic 就回到设置页 —— 整页 `state` 重载较重，
                 * 这里只返回依赖检测结果，供"重新检查"按钮就地刷新。
                 */
                case 'dependencies/check':
                    return { ok: true, value: describeLocalDependencies() };
                /*
                 * ── OpenAlex 检索凭据（2026-10 修：改由**宿主**落盘）──────────────
                 *
                 * ⚠️ 这两条端点的存在理由是一个实测出来的故障：**浏览器那侧的
                 * `configForm.set()` 会静默不写**。
                 *
                 * `dsh-client-ui-settings` 只在**页面来源是 loopback** 时把写入交给宿主：
                 *
                 * ```js
                 * const persistence = ctx.remote.$host.isLoopback ? "host" : "memory"
                 * …
                 * enqueue(op) { if (this.persistence === "memory") return Promise.resolve(false) }
                 * ```
                 *
                 * 即：非 loopback 页面上 `set()` 不抛错、只是 resolve `false` 且**一个字节都不写**。
                 * 而界面当时忽略了这个布尔值、照样回一句「已保存」并清空输入框 —— 用户看到的
                 * 就是"明明设置了 OpenAlex API Key，却总是显示未配置"（2026-10 用户实测报告）。
                 *
                 * 宿主这条路是**本来就在用**的：`account/login` 就是用 `deps.setConfig` 把
                 * `serverUrl` / `convfusionProdApiKey` 落进 profile 配置（本机 profile 里有实证）。
                 * 走它有三个好处：① 不依赖页面来源；② 凭据只在「profile 配置 ↔ 宿主内存」之间
                 * 流动，不回浏览器（同 `account/*` 的纪律）；③ 写完能立刻回一个**准确的**
                 * 检索状态，界面不用等下一次整页读。
                 */
                case 'retrieval/saveKey': {
                    const apiKey = asString(p.apiKey).trim();
                    if (!apiKey)
                        return fail('bad-request', '请填写 OpenAlex API Key。');
                    const saved = await persistConfigPatch({ openalexApiKey: apiKey });
                    if (!saved.ok)
                        return saved;
                    // 用"刚写进去的值"算状态：`setConfig` 提交后 `getConfig()` 未必立刻反映新值
                    // （与 `persist()` 同一个理由，见那里的说明）
                    return { ok: true, value: { retrieval: retrievalStatus({ ...deps.getConfig(), openalexApiKey: apiKey }) } };
                }
                case 'retrieval/clearKey': {
                    const cleared = await persistConfigPatch({ openalexApiKey: '' });
                    if (!cleared.ok)
                        return cleared;
                    return { ok: true, value: { retrieval: retrievalStatus({ ...deps.getConfig(), openalexApiKey: '' }) } };
                }
                /**
                 * 插件更新检查：比较当前版本与 GitHub 最新 Release。
                 *
                 * 离线 / 超时 / 尚无任何 release → `latest: null`（界面不显示更新提醒），
                 * 这是**增值**能力，GitHub 不可达绝不能让设置页报错或变慢。
                 */
                case 'version/check':
                    return { ok: true, value: await checkGitHubVersion() };
                /* ── 研究进展（顶部「研究进展」按钮的面板）─────────────────────────
                 *
                 * `v2-Progress.md` 的三段式，但改由**顶部按钮**承载（2026-09 用户拍板）：
                 * 回合尾部的链式槽位（`conversation.chat.turnTail`）的 selector **拿不到会话身份**
                 * （owner 只有 `{turn, seq, openFile}`），只能靠进程级全局变量猜"当前是不是研究会话"，
                 * 于是会命中**所有**会话；按钮挂在 `conversation.session.header.utilities`
                 * （session 作用域，组件拿得到自己的 `sessionId`），判定天然按会话正确。
                 *
                 * 端点只落在**当前会话自己的工作区**上（`ctx.sessions.get(id).header.cwd`）：
                 *
                 * ```text
                 * research=false → report/lastTurn 都是 null，界面连按钮都不显示
                 * research=true  → report = 从磁盘重算的"现在到哪了"
                 *                  lastTurn = 本会话最近一轮的"这轮改变了什么"（可能还没有）
                 * ```
                 */
                case 'progress/workspace': {
                    const sessionId = asString(p.sessionId);
                    const sessionWorkspace = deps.resolveSessionWorkspace?.(sessionId);
                    // 研究根目录（新布局 = 会话工作区下的 `workspace/`，见 workspace.ts）
                    const root = sessionWorkspace ? researchWorkspaceOf(sessionWorkspace) : undefined;
                    if (!root || !isResearchWorkspace(root)) {
                        return {
                            ok: true,
                            value: {
                                protocol: HOST_PROTOCOL,
                                sessionId,
                                workspace: sessionWorkspace ?? null,
                                research: false,
                                report: null,
                                lastTurn: null,
                            },
                        };
                    }
                    // 过程判定要读**生效**的能力正文（用户可在设置里定制 `research-process`）
                    const skillContent = (id) => effectiveSkillContentById(id, deps.store);
                    const snapshot = captureProgress(root, skillContent);
                    return {
                        ok: true,
                        value: {
                            protocol: HOST_PROTOCOL,
                            sessionId,
                            workspace: root,
                            research: true,
                            report: buildWorkspaceProgress(snapshot),
                            lastTurn: latestTurnReport(sessionId) ?? null,
                        },
                    };
                }
                case 'customization/save': {
                    const skillId = asString(p.skillId);
                    const section = asString(p.section);
                    if (!skillId || !section)
                        return fail('bad-request', 'skillId 与 section 都不能为空。');
                    if (!CUSTOMIZABLE_SECTIONS.includes(section)) {
                        // 白名单之外的章节不允许覆盖：Skill 的结构是可靠性基础
                        return fail('not-customizable', `\`${section}\` 不是允许定制的章节。`);
                    }
                    const text = typeof p.text === 'string' ? p.text : '';
                    deps.store.set(skillId, section, text);
                    return { ok: true, value: state() };
                }
                case 'customization/reset': {
                    const skillId = asString(p.skillId);
                    const section = asString(p.section);
                    if (!skillId || !section)
                        return fail('bad-request', 'skillId 与 section 都不能为空。');
                    deps.store.set(skillId, section, '');
                    return { ok: true, value: state() };
                }
                case 'customization/resetSkill': {
                    const skillId = asString(p.skillId);
                    if (!skillId)
                        return fail('bad-request', 'skillId 不能为空。');
                    clearAllCustomizations(deps.store, skillId);
                    return { ok: true, value: state() };
                }
                case 'customization/resetAll': {
                    clearAllCustomizations(deps.store);
                    return { ok: true, value: state() };
                }
                /* ── ConvFusion.com 登录（账号）──────────────────────────────────────
                 *
                 * 服务器**没有口令登录**：账号是邀请制，唯一凭据是 API Key。所以这里的两条入口是
                 * 「已有 Key → 验证身份」与「有邀请码 → 注册并直接拿到 Key」。
                 *
                 * 三件事必须始终成立：
                 *   ① 网络请求只在这里发（宿主侧；服务器未开 CORS）；
                 *   ② 明文 Key 只在 `deps.getConfig()` / patch 里流动，**绝不进入返回值**；
                 *   ③ 任何失败都**不改动**已保存的凭据（只有成功才写盘）。
                 */
                case 'account/state':
                    // 不联网：服务器挂了也要能打开设置页（因此也没有余额）
                    return { ok: true, value: buildAccountState(deps.getConfig(), env(), null) };
                /*
                 * ── GPU 主机（账号已分配的算力）──────────────────────────────────
                 *
                 * 四个端点共用 `src/gpu.ts` 的一份实现。**为什么必须由宿主做**：私钥、ssh-config、
                 * known_hosts 都在本机文件系统上；浏览器与模型只该拿到"摘要"与"可执行命令"。
                 *
                 * 契约（客户端 `gpu-panel.tsx` 只用这四个）：
                 *   gpu/workspaces            {}           → GpuWorkspaceSummary[]
                 *   gpu/workspace-request     { hostId }   → { requested: true }（幂等）
                 *   gpu/workspace-connection  { hostId }   → GpuConnection（含 sshArgv）
                 *   gpu/workspace-activity    { hostId }   → { status: busy|idle|unknown }
                 *
                 * 错误码的界面语义：`not-configured` = 未登录；`gpu-hosts-unavailable` = 服务器太旧；
                 * 其余由界面按"这次动作失败"处理（不猜原因，直接显示宿主给的中文）。
                 */
                case 'gpu/workspaces':
                case 'gpu/workspace-request':
                case 'gpu/workspace-connection':
                case 'gpu/workspace-activity':
                case 'gpu/workspace-usage': {
                    const action = GPU_ENDPOINT_ACTIONS[endpoint];
                    const hostId = typeof p.hostId === 'string' && p.hostId.trim() ? p.hostId.trim() : undefined;
                    if (action !== 'list' && hostId === undefined)
                        return fail('bad-request', '缺少 GPU 主机 id。');
                    const result = await gpuWorkspaceAccess(deps.getConfig(), env(), {
                        ...(netOptions() ?? {}),
                        ...(deps.probeGpuUsage ? { probeUsage: deps.probeGpuUsage } : {}),
                    }, action, hostId);
                    return result.ok
                        ? { ok: true, value: result.value }
                        : fail(result.error.code, result.error.message);
                }
                case 'account/probe': {
                    /*
                     * **只测连通性**（设置页两个服务器快捷按钮上色用：通了=绿）。
                     *
                     * 与 `account/verify` 的区别：这里是**匿名**的 —— 一个字节的凭据都不带。
                     * 换地址发生在"还没登录 / 正要换账号"的时候，那时凭据可能根本不属于这台服务器；
                     * 而且把 Key 发到用户手输的地址上就是白送凭据。
                     *
                     * 返回 `ok: true` + `reachable`（"连不上"是**结果**，不是 RPC 失败）；只有地址
                     * 本身非法才是 `bad-request`。失败原因原样带回，界面放进悬浮提示。
                     */
                    let base;
                    try {
                        base = requestBase(p.serverUrl);
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                    try {
                        const opts = netOptions() ?? {};
                        await probeServerHealth(base, {
                            ...opts,
                            // 探活是**按钮上的一次反馈**，不能让人等 30 秒：最长 8 秒就下结论
                            timeoutMs: Math.min(opts.timeoutMs ?? SERVER_TIMEOUT_MS, SERVER_TIMEOUT_MS),
                        });
                        return { ok: true, value: { reachable: true, url: base, reason: null } };
                    }
                    catch (e) {
                        return {
                            ok: true,
                            value: { reachable: false, url: base, reason: e instanceof Error ? e.message : String(e) },
                        };
                    }
                }
                /*
                 * ── 保存服务器地址（2026-09 用户要求）──────────────────────────────
                 *
                 * 之前地址**只在登录 / 注册时**才落盘，于是"点【互联网服务器】按钮 → 刷新又变回
                 * localhost"——按钮看起来生效了，其实只改了输入框里的草稿（`serverDraft`），
                 * 一个字都没写进配置。这条端点把"改地址"做成一个**独立动作**。
                 *
                 * 语义：
                 *   - 有值 → 归一后落盘（用户可能粘贴带 `/api`、`/docs` 的地址）；
                 *   - 空串 → **清除覆盖**，回到"跟随环境配置"（界面清空输入框就是这个意思）。
                 *
                 * ⚠️ 只改地址、**不动凭据**。换服务器后原 Key 很可能不属于那台服务器，但清掉它
                 * 是破坏性的（用户会失去已保存的 Key，切回去还得重新输入）。所以这里落盘后返回
                 * `account: null`（**不猜**身份），由界面紧接着调一次 `account/verify` 去实打实
                 * 验证 —— 通了显示"已登录"，没通就把服务器的原因摆出来。
                 */
                case 'account/serverUrl': {
                    const raw = asString(p.serverUrl).trim();
                    let base = '';
                    if (raw) {
                        try {
                            base = requestBase(raw);
                        }
                        catch (e) {
                            return serverFail(e);
                        }
                    }
                    return await persist({ serverUrl: base }, null);
                }
                /*
                 * ── 研究决策辅助（DCRM）开关（v0.7.0）──────────────────────────────
                 *
                 * 语义与 `account/serverUrl` 同款：**只落一个开关，不联网、不动凭据**。
                 * 为什么走端点而不是让设置页直接改 config：DSH 的设置页只能改本插件声明的
                 * `configForms` 字段，而这一项的语义是"数据是否出本机"，必须与登录状态放在
                 * 一起、由宿主统一写入（同一份 profile 条目）。
                 *
                 * ⚠️ 严格校验：`enabled` 必须是布尔。字符串 `"false"` 很诱人（表单值），
                 * 但它在这里会被当成"真"，等于**关不掉**——宁可报错。
                 */
                case 'account/decision-assist': {
                    const enabled = p.enabled;
                    if (typeof enabled !== 'boolean')
                        return fail('bad-request', 'enabled 必须是布尔值。');
                    return await persist({ decisionAssistEnabled: enabled }, null);
                }
                case 'account/login': {
                    const apiKey = normalizeApiKey(asString(p.apiKey));
                    if (!apiKey)
                        return fail('bad-request', '请填写 ConvFusion.com 的 API Key（cf_live_…）。');
                    // 地址先归一（用户可能粘贴带 /api 或 /docs 的地址）；非法地址在联网前就报错
                    let base;
                    try {
                        base = requestBase(p.serverUrl);
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                    try {
                        const account = await fetchAccount(base, apiKey, netOptions());
                        // 余额与身份一起拿到（失败不影响登录成功）
                        const tokens = await tryBalance(base, apiKey);
                        // 只有验证通过才落盘 —— 失败绝不留下一份坏凭据
                        return await persist(credentialPatch(deps.getConfig(), base, apiKey), account, tokens);
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'account/register': {
                    const invitationCode = asString(p.invitationCode);
                    const email = asString(p.email);
                    const displayName = asString(p.displayName);
                    if (!invitationCode)
                        return fail('bad-request', '请填写邀请码（cf_inv_…）。');
                    if (!email)
                        return fail('bad-request', '请填写邮箱（必须与邀请码指定的邮箱一致）。');
                    if (!displayName)
                        return fail('bad-request', '请填写显示名。');
                    let base;
                    try {
                        base = requestBase(p.serverUrl);
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                    try {
                        // 注册成功即拿到一次性明文 Key → 直接存下来，用户不需要再复制粘贴一次
                        const { account, apiKey } = await acceptInvitation(base, { invitationCode, email, displayName }, netOptions());
                        // 新账号余额为 0，但仍然要问一次服务器（不要自己假定）
                        const tokens = await tryBalance(base, apiKey);
                        return await persist(credentialPatch(deps.getConfig(), base, apiKey), account, tokens);
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'account/verify': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const base = resolveServerUrl(config, env()).url;
                    try {
                        const account = await fetchAccount(base, apiKey, netOptions());
                        const tokens = await tryBalance(base, apiKey);
                        return { ok: true, value: buildAccountState(config, env(), account, { tokens }) };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'account/tokens': {
                    // 单独刷新余额：读完简报（扣 1 Token）之后界面用它把数字改对
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const base = resolveServerUrl(config, env()).url;
                    try {
                        const tokens = await fetchTokenBalance(base, apiKey, netOptions());
                        return { ok: true, value: { tokens } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                /*
                 * 用量与配额（`GET /usage`）：存储空间已用 / 总额、项目阶梯、下次发布花费。
                 * 【账号】卡片的仪表板用它画"存储空间 / 项目"那两块。
                 *
                 * ⚠️ 与发布预检（`work/uploadPlan`）里那一份是**同一个调用**（`fetchUsage`），
                 * 而它是**尽力而为**的：失败返回 null（服务器没答 / 字段不对）。
                 * 这里也照此返回 `{ usage: null }` —— 界面显示"未知"，**绝不**画成 0
                 * （把"读不到"画成"还剩 0 字节"是同一类假信息，见协议 v7 的余额口径）。
                 */
                case 'account/usage': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const base = resolveServerUrl(config, env()).url;
                    const usage = await fetchUsage(base, apiKey, netOptions());
                    return { ok: true, value: { usage } };
                }
                /**
                 * **平台价目**（账号卡片的【价格体系】Tab）。
                 *
                 * 一屏四行：**一 / 二 / 三 / 四区论文**。每行的 CCF 对齐（A/B/C 或无）
                 * 由服务器的 `price-guide.tiers` 决定 —— 2026-12 服务器把 CCF 改为与
                 * 一/二/三区同价、四区无 CCF 对应，这里**不抄一份对齐表**，只按
                 * `jcr_level` 取服务器给的那一行。
                 *
                 * 数字来源：
                 *   · 总价 / 押金 / 成功金 —— 逐行问 `fee-suggestion`（`PaperPriceCalculator`）；
                 *   · 行标签与 CCF 对齐 —— `price-guide.tiers`；
                 *   · 汇率 / 推荐区间 —— `price-guide`；
                 *   · 发布阶梯 / 存储单价 —— `usage`。
                 *
                 * 失败策略：单行失败 → 该行留 `null`（界面画 `—`），总价可退到 `price-guide.tokens`；
                 * 全部失败、且连价目参考都拿不到 → 把服务器错误原样带出。
                 * 服务器没有新增接口，用的都是已有端点。
                 */
                case 'account/pricing': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const base = resolveServerUrl(config, env()).url;
                    /** 第一处失败（只有"全都失败"时才需要把它变成界面上的错误）。 */
                    let firstError = null;
                    const [guide, usage, ...quotes] = await Promise.all([
                        fetchPriceGuide(base, apiKey, netOptions()),
                        fetchUsage(base, apiKey, netOptions()),
                        ...JCR_LEVELS.map(async (level) => {
                            try {
                                const s = await fetchFeeSuggestion(base, apiKey, netOptions(), { system: 'JCR', level });
                                return {
                                    fee: s.suggestedFee,
                                    deposit: s.suggestedDeposit,
                                    success: s.suggestedSuccessPayment,
                                };
                            }
                            catch (e) {
                                if (firstError === null)
                                    firstError = e;
                                return null;
                            }
                        }),
                    ]);
                    if (quotes.every((q) => q === null) && !guide) {
                        if (firstError instanceof ServerError)
                            return serverFail(firstError);
                        return fail('internal', '暂时无法读取平台价目。');
                    }
                    /*
                     * 固定 4 行（一/二/三/四区），标签与 CCF 对齐取自服务器同一 jcr_level 的 tier。
                     * 服务器若改了价格或对齐关系，下一次打开这个 Tab 就跟着变。
                     */
                    const levels = JCR_LEVELS.map((level, i) => {
                        const tier = guide?.tiers.find((t) => t.jcrLevel === level);
                        const quote = quotes[i];
                        return {
                            system: 'JCR',
                            level,
                            /** 服务器给的行标签（"一区论文"…）；旧服务器没有 → `null`。 */
                            label: tier?.label || null,
                            /** 该行对应的 CCF 级别（A/B/C）；四区 / 旧服务器 → `null`。 */
                            ccfLevel: tier?.ccfLevel ?? null,
                            suggestedFee: quote?.fee ?? (tier && tier.tokens > 0 ? tier.tokens : null),
                            suggestedDeposit: quote?.deposit ?? null,
                            suggestedSuccessPayment: quote?.success ?? null,
                        };
                    });
                    return { ok: true, value: { levels, guide, usage, fetchedAt: new Date().toISOString() } };
                }
                /* ── 科研轨迹数据贡献（服务器 v4.0；独立授权、默认关闭）────────────
                 *
                 * 这里只做"读状态 / 改授权 / 逐工作区退出 / 立即同步"四件事；
                 * 采集在 `research/trajectory.ts` 的 turn 事件里，上传由它自己的后台任务做。
                 */
                case 'trajectory/state': {
                    const service = deps.trajectory;
                    if (!service)
                        return fail('trajectory-unavailable', '宿主尚未提供科研轨迹采集服务。');
                    try {
                        const status = await service.getStatus(trajectoryWorkspaceRoot(p), p.refresh === true);
                        return { ok: true, value: { status } };
                    }
                    catch (e) {
                        return e instanceof ServerError ? serverFail(e) : fail('internal', e instanceof Error ? e.message : String(e));
                    }
                }
                case 'trajectory/consent': {
                    const service = deps.trajectory;
                    if (!service)
                        return fail('trajectory-unavailable', '宿主尚未提供科研轨迹采集服务。');
                    if (typeof p.enabled !== 'boolean')
                        return fail('bad-request', '缺少 enabled（是否授权）。');
                    try {
                        const status = await service.setConsent(p.enabled, trajectoryWorkspaceRoot(p));
                        return { ok: true, value: { status } };
                    }
                    catch (e) {
                        return e instanceof ServerError ? serverFail(e) : fail('internal', e instanceof Error ? e.message : String(e));
                    }
                }
                case 'trajectory/workspace-policy': {
                    const service = deps.trajectory;
                    if (!service)
                        return fail('trajectory-unavailable', '宿主尚未提供科研轨迹采集服务。');
                    /*
                     * 必须带会话身份：设置页没有"当前工作区"概念，退化到"最近一次研究根"可能把
                     * 退出策略写到**用户没想到的那个**工作区上。界面在无会话时也不显示这个开关。
                     */
                    const policySessionId = asString(p.sessionId);
                    if (!policySessionId)
                        return fail('bad-request', '请从研究会话打开本页，再设置工作区采集策略。');
                    const policySessionWs = deps.resolveSessionWorkspace?.(policySessionId);
                    if (!policySessionWs)
                        return fail('bad-request', '定位不到当前会话的工作区，请重新打开研究会话。');
                    const root = researchWorkspaceOf(policySessionWs);
                    if (!isResearchWorkspace(root))
                        return fail('bad-request', '当前不在研究工作区，无法设置本工作区的采集策略。');
                    const policy = p.policy === 'disabled' ? 'disabled' : p.policy === 'inherit_account' ? 'inherit_account' : null;
                    if (!policy)
                        return fail('bad-request', 'policy 只能是 disabled 或 inherit_account。');
                    try {
                        const status = service.setWorkspacePolicy(root, policy);
                        return { ok: true, value: { status } };
                    }
                    catch (e) {
                        return fail('internal', e instanceof Error ? e.message : String(e));
                    }
                }
                case 'trajectory/flush': {
                    const service = deps.trajectory;
                    if (!service)
                        return fail('trajectory-unavailable', '宿主尚未提供科研轨迹采集服务。');
                    try {
                        const status = await service.flush(trajectoryWorkspaceRoot(p));
                        return { ok: true, value: { status } };
                    }
                    catch (e) {
                        return e instanceof ServerError ? serverFail(e) : fail('internal', e instanceof Error ? e.message : String(e));
                    }
                }
                /**
                 * **购买存储空间**（v0.7.3 / 协议 34）。
                 *
                 * 这是这一层里**第二个"点一下就花钱"**的入口（第一个是读简报），所以纪律与它一致：
                 * 界面先确认、宿主再**核一遍价与账号**、然后才发请求。核不上的三种情况各有一个错误码，
                 * 因为界面的动作不同（重新报价 / 重新登录 / 稍后再试）。
                 *
                 * ⚠️ 幂等键由**界面**生成并持久化（同一次购买意图重试必须复用），宿主只校验形状 ——
                 * 宿主每次新生成就等于没有幂等：ACK 丢失后的重试会买两笔。
                 */
                case 'account/storage-purchase': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const base = resolveServerUrl(config, env()).url;
                    const gb = typeof p.gb === 'number' ? p.gb : NaN;
                    const bytesPerToken = typeof p.bytesPerToken === 'number' ? p.bytesPerToken : NaN;
                    const accountId = asString(p.accountId);
                    const intentKey = asString(p.intentKey);
                    if (!Number.isInteger(gb) || gb < 1 || gb > 10_000 ||
                        !Number.isSafeInteger(bytesPerToken) || bytesPerToken <= 0 ||
                        !accountId ||
                        !/^[a-zA-Z0-9-]{1,128}$/.test(intentKey)) {
                        return fail('bad-request', '存储购买参数有误。');
                    }
                    // 界面上看到的服务器/账号必须还是现在这个：否则按旧价扣到另一个账号上
                    if (asString(p.serverUrl) !== base) {
                        return fail('storage-account-changed', '服务器已切换，请重新确认购买。');
                    }
                    try {
                        const account = await fetchAccount(base, apiKey, netOptions());
                        if (account.id !== accountId) {
                            return fail('storage-account-changed', '登录账号已切换，请重新确认购买。');
                        }
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                    // 单价核对：界面报的价与服务器当前定价不一致时**不许扣钱**
                    const usage = await fetchUsage(base, apiKey, netOptions());
                    if (!usage)
                        return fail('storage-price-unavailable', '暂时无法读取存储价格。');
                    if (usage.storage.bytesPerToken !== bytesPerToken) {
                        return fail('storage-price-changed', '存储单价已更新，请核对费用后再购买。');
                    }
                    try {
                        const receipt = await purchaseStorage(base, apiKey, gb, intentKey, netOptions());
                        return { ok: true, value: receipt };
                    }
                    catch (e) {
                        if (e instanceof ServerError && e.httpStatus === 404) {
                            return fail('storage-purchase-unavailable', '当前服务器暂不支持购买存储空间。');
                        }
                        if (e instanceof ServerError && e.httpStatus && e.httpStatus < 500) {
                            // 402（余额不足）等业务失败：原样透传，界面据此说人话
                            return serverFail(e);
                        }
                        // 5xx / 网络 / 超时：**结果未知**。界面必须保留幂等键让用户重试同一笔，
                        // 而不是让用户以为没买成、再点一次又买一笔。
                        return fail('storage-purchase-unconfirmed', '暂时无法确认购买结果。');
                    }
                }
                case 'account/logout': {
                    /*
                     * 只清凭据，保留服务器地址（下次登录还要用）。
                     *
                     * ⚠️ 只清**当前服务器那一槽**：账号行显示的是当前地址上的身份，登出就登出这一个。
                     * 把两槽都清掉会顺带把另一台服务器的登录态也抹掉 —— 用户没要求、还会丢凭据。
                     *
                     * ⚠️ 清开发槽时必须**连旧单值字段一起清**：迁移期那份旧 Key 也算开发槽的凭据
                     * （见 `resolveConvFusionApiKey`），只清新字段的话它会立刻"复活" —— 用户点了登出
                     * 却还是登录状态。
                     */
                    const config = deps.getConfig();
                    const slot = serverSlotOf(resolveServerUrl(config, env()).url, env());
                    return await persist(slot === 'development'
                        ? { convfusionDevApiKey: '', convfusionApiKey: '' }
                        : { convfusionProdApiKey: '' }, null);
                }
                /*
                 * ── 续费申请（Token 不够时向管理员要）──────────────────────────────
                 *
                 * 两个动作都不动余额：`submit` 只往服务器的 `token_recharge_requests` 写一条
                 * `PENDING`，真正发 Token 要等管理员批准（服务器侧 `admin/users/{id}/recharge-requests/*`）。
                 *
                 * ⚠️ 服务器 `submit` **不幂等**（每次 POST 新增一条），所以防重复申请是**客户端**
                 * 的责任：先 `list` 看有没有还没处理的 `PENDING`，有就不让再提交。
                 * 这里不在宿主侧做去重 —— 宿主无状态，跨会话/多窗口去重会漏。
                 */
                case 'account/recharge-request': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    // 数量在宿主侧就校验：非法值不必往服务器跑一趟（也能给出具体理由）
                    const amount = Number(p.amount);
                    if (!Number.isInteger(amount) || amount <= 0) {
                        return fail('bad-request', '申请数量必须是正整数。');
                    }
                    const reason = asString(p.reason).trim();
                    if (reason.length > 500) {
                        return fail('bad-request', '申请理由最多 500 字。');
                    }
                    const base = resolveServerUrl(config, env()).url;
                    try {
                        const request = await submitRechargeRequest(base, apiKey, { amount, ...(reason ? { reason } : {}) }, netOptions());
                        return { ok: true, value: { request } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'account/recharge-requests': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const base = resolveServerUrl(config, env()).url;
                    try {
                        const items = await fetchRechargeRequests(base, apiKey, netOptions());
                        return { ok: true, value: { items } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                /* ── 研究工作（发现网络）──────────────────────────────────────────
                 *
                 * 服务器的分享对象是**研究项目**，披露分三层：摘要（免费）/ 简报（1 Token）/
                 * 完整状态（需导师关系）。本轮接前两层 —— 完整状态需要关系，没有入口就先不做。
                 *
                 * 这三条都需要凭据：未登录时界面**自己**显示示例列表（不发请求），
                 * 所以这里的 `not-configured` 是给"凭据刚被清掉"这种竞态兜底的。
                 */
                /* ── 研究工作 · 我的（**本机**）───────────────────────────────────
                 *
                 * 数据源是 DSH 的工作区注册表（`ctx.workspaceRegistry`），过滤条件是
                 * "该工作区里存在有效的 research workspace"（`project.md` 或
                 * `research-state.md`，见 `isResearchWorkspace`）。
                 *
                 * ⚠️ 这一条**不联网、不需要登录**：本机有哪几个研究项目是本地事实。
                 * 服务器上"我发布了什么"是另一回事（需要先有上传 / 发布流程）。
                 */
                /* ── 研究工作 · 我的（**本机**）───────────────────────────────────
                 *
                 * 数据源是 DSH 的工作区注册表（`ctx.workspaceRegistry`），过滤条件是
                 * "该工作区里存在有效的 research workspace"（`project.md` 或
                 * `research-state.md`，见 `isResearchWorkspace`）。
                 *
                 * ⚠️ 这一条**不联网、不需要登录**：本机有哪几个研究项目是本地事实。
                 * 服务器上"我发布了什么"是另一回事（见 `work/publish`）。
                 */
                case 'work/mine': {
                    const listed = await collectLocalWorks();
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    const base = resolveServerUrl(config, env()).url;
                    const items = await verifyPublished(listed.items, apiKey, base);
                    /*
                     * ── 【我的】= **两个数据源合并**（2026-10 用户要求）──────────────────
                     *
                     *   ① 服务器：我已经发布到网络上的研究工作（`GET /projects`，owner-only）；
                     *   ② 本机：当前会话工作区里扫描到的研究根。
                     *
                     * 合并判据是 **`workspace_id`**（不是文件夹位置）：同一项研究只出现一行并显示
                     * 【更新研究工作】；只在服务器上的（本机没打开这项工作）也出现一行；
                     * 只在本机的（还没发布）显示两条发布通道。
                     *
                     * 为什么服务器那一半不能省：本机记录只在这台机器上 —— 换机器、或记录被删之后，
                     * "我之前发布过哪些研究工作"只剩服务器知道。
                     */
                    /*
                     * ⚠️ 读不到就当没有（不是"列表为空"）：老服务器 / 网络抖动 / 端点缺失时，
                     * 【我的】必须仍然用本机记录正常显示 —— 这是**降级**，不是失败。
                     */
                    const serverProjects = apiKey
                        ? await fetchProjects(base, apiKey, netOptions()).catch(() => [])
                        : [];
                    const publishedRemote = serverProjects.filter((p) => p.visibility === 'PUBLISHED');
                    /*
                     * 还**在网络上、但本机当前没打开**的研究工作也要显示（用户 2026-10 要求）：
                     * 列表按 **work_id** 归属，而不是按"文件夹现在在不在这个会话工作区里"。
                     *
                     * 用户会把不同的研究换进换出 `workspace/`；被换出去的那项研究（以及它的备份目录）
                     * 不在本机列表里，但它确实还发布在网络上 —— 不显示的话，用户会以为"我的研究工作
                     * 丢了"。这类行标 `detached`：只给名字 + work_id，不给发布/更新按钮
                     * （没有文件就没有可上传的内容）。
                     */
                    /*
                     * 去重的判据是 **projectId**（而不是 workId）：老记录可能还没有 workId
                     * （v0.6.2 之前写的），但它同样是对应"一项已经在网络上的研究工作" ——
                     * 用户换出那项研究之后，这一行必须还在（否则会以为研究工作丢了）。
                     */
                    const attachedProjects = new Set(items.flatMap((it) => it.published.map((r) => r.projectId)));
                    const baseKey = serverAddressKey(base);
                    const detachedById = new Map();
                    /*
                     * 服务器那一半已经出现过的项目 id。
                     *
                     * ⚠️ 去重必须按 **projectId**，不能按 map 的键：本机记录可能还没有 `workId`
                     * （v0.6.2 之前写的），它的键是 `project:<id>`，而服务器那条的键是 `ws_…`
                     * —— 按键去重会让**同一个项目出现两行**（用户 2026-10 实测：H-MEM 显示了两次）。
                     */
                    const servedProjects = new Set();
                    // ① 服务器那一半：按 work_id 认领本地行；认不到的单独成行（本机没打开这项工作）
                    const byWorkId = new Map();
                    for (const it of items) {
                        if (it.workId)
                            byWorkId.set(it.workId, it);
                    }
                    for (const p of publishedRemote) {
                        const workId = p.workspaceId ?? null;
                        const local = workId ? byWorkId.get(workId) : undefined;
                        const recordRow = {
                            direction: p.direction,
                            projectId: p.id,
                            version: 0,
                            updatedAt: p.updatedAt,
                            serverUrl: base,
                            accountId: '',
                        };
                        if (local) {
                            // 同一项研究 → 合并成一行（本地行 + 服务器事实）
                            if (!local.published.some((r) => r.projectId === p.id))
                                local.published.push(recordRow);
                            attachedProjects.add(p.id);
                            continue;
                        }
                        const name = (p.workName ?? '').trim() || p.title || workId || p.id;
                        const key = workId ?? `project:${p.id}`;
                        servedProjects.add(p.id);
                        const existing = detachedById.get(key);
                        if (existing) {
                            if (!existing.published.some((r) => r.projectId === p.id))
                                existing.published.push(recordRow);
                            continue;
                        }
                        detachedById.set(key, {
                            id: `published:${key}`,
                            title: name,
                            workName: name,
                            workId,
                            path: '',
                            researchRoot: '',
                            missingDir: true,
                            stage: null,
                            overall: 0,
                            counts: [],
                            paper: false,
                            clarity: 'unknown',
                            updatedAt: p.updatedAt,
                            published: [recordRow],
                            detached: true,
                        });
                    }
                    for (const record of Object.values(publishedStore.all())) {
                        if (attachedProjects.has(record.projectId))
                            continue;
                        // 服务器那一半已经给出这个项目 → 不再造第二行（按 projectId，不按键）
                        if (servedProjects.has(record.projectId))
                            continue;
                        if (serverAddressKey(record.serverUrl) !== baseKey)
                            continue;
                        servedProjects.add(record.projectId);
                        const key = record.workId ?? `project:${record.projectId}`;
                        const existing = detachedById.get(key);
                        const row = {
                            direction: record.direction,
                            projectId: record.projectId,
                            version: record.version,
                            updatedAt: record.updatedAt,
                            serverUrl: record.serverUrl,
                            accountId: record.accountId,
                        };
                        if (existing) {
                            existing.published.push(row);
                            continue;
                        }
                        const name = (record.title ?? '').trim() || record.workId || record.projectId;
                        detachedById.set(key, {
                            id: `published:${key}`,
                            title: name,
                            workName: name,
                            workId: record.workId ?? null,
                            // 没有研究根：它现在不在这个会话工作区里
                            path: '',
                            researchRoot: '',
                            missingDir: true,
                            stage: null,
                            overall: 0,
                            counts: [],
                            paper: false,
                            clarity: 'unknown',
                            updatedAt: record.updatedAt,
                            published: [row],
                            detached: true,
                        });
                    }
                    return {
                        ok: true,
                        value: {
                            items: [...items, ...detachedById.values()],
                            registry: {
                                available: listed.available,
                                ...(listed.reason ? { reason: listed.reason } : {}),
                            },
                        },
                    };
                }
                /* ── 发布本机研究到网络（「寻找指导」）──────────────────────────────
                 *
                 * 用户的点法：在【研究工作 · 我的】里点**这一项**的「寻找指导」——
                 * **只有这时**才把该项目的研究状态发到服务器（不是后台自动上传）。
                 *
                 * 顺序照 `docs/projects.md` §6：建项目 → 传状态 → 发布。
                 * 文档明确警告：**不要发布没有状态的项目**（网络里会出现空卡片），
                 * 所以这里把三件事当成一次操作，上传失败就绝不发布。
                 */
                /* ── 发布前的上传计划（对话框的数据源）────────────────────────────
                 *
                 * 返回**体积核算 + 默认选择 + 记住的选择 + 用量/成本**，一次拿全 ——
                 * 对话框打开即可显示"这次传什么、多少、要花几个 Token、服务器还剩多少空间"。
                 *
                 * ⚠️ 计划里包含 `excluded` 分类（机器产物），但**界面不显示它们**
                 * （2026-09 用户要求：排除项直接不出现，不影响选择）。保留在数据里是为了
                 * 对账（"全部 = 推荐 + 可选 + 排除"）与将来做"高级模式"。
                 */
                case 'work/uploadPlan': {
                    const id = asString(p.id);
                    if (!id)
                        return fail('bad-request', '缺少研究工作 id。');
                    const direction = asDirection(p.direction);
                    const listed = await collectLocalWorks();
                    const source = listed.sources.get(id);
                    if (!source)
                        return fail('not-found', '找不到这个本机研究项目（或其研究状态读不出来）。');
                    // `expand` = 用户在对话框里**二次确认**展开的分类（见 upload-selection 的 UploadPlanOptions）
                    const plan = buildUploadPlan(source.root, 'publish', { expand: asCategoryIds(p.expand) });
                    /*
                     * 对话框头部显示**要发布到网络的那个名字**（这项研究工作自己的名字），
                     * 而不是本机工作区名 —— 用户点的是【寻找指导/寻找学生】，他看到的名字
                     * 应该就是网络上会出现的那个。本机工作区名另给（`workspaceTitle`），
                     * 界面在两者不同时用一行提示说明"这是哪个本机工作区"。
                     */
                    const workName = researchWorkName(source.root, source.title);
                    // ⚠️ 只认**当前服务器 + 当前方向**的记录：别的服务器、另一个方向的"已上传指纹"
                    // 在这里都不成立（会漏传，或把两个项目的附件算在一起）
                    const base = resolveServerUrl(deps.getConfig(), env()).url;
                    const record = await recordOn(source, base, direction);
                    // 记住的选择 ∪ 规则推荐（新文件自动并入，否则新增证据会静默漏传）
                    const remembered = record?.selection ?? null;
                    const recommended = plan.categories
                        .filter((c) => c.decision === 'recommended')
                        .flatMap((c) => c.files.filter((f) => !f.relPath.endsWith('/')).map((f) => f.relPath));
                    const exist = new Set([...recommended, ...plan.categories.filter((c) => c.decision === 'optional').flatMap((c) => c.files.map((f) => f.relPath))]);
                    const effective = remembered === null
                        ? recommended
                        : [...new Set([...remembered.filter((r) => exist.has(r)), ...recommended])];
                    const diff = await diffAgainstUploaded(source.root, record);
                    // "变化" = 已记录但内容变了 + 选择里从未上传过的（新增文件）
                    const knownFiles = record?.files ?? {};
                    const added = effective.filter((r) => !(r in knownFiles));
                    const changedAll = [...new Set([...diff.changed, ...added])];
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    const usage = apiKey
                        ? await fetchUsage(resolveServerUrl(config, env()).url, apiKey, netOptions())
                        : null;
                    return {
                        ok: true,
                        value: {
                            projectId: id,
                            root: source.root,
                            /** 要发布的名字 = 这项研究工作自己的名字（有论文用论文标题）。 */
                            title: workName.name,
                            /** 本机工作区名（注册表标题）—— 与 `title` 不同时界面用它指认"是哪个工作区"。 */
                            workspaceTitle: source.title,
                            /** 名字是从哪来的（`paper` / `topic` / `fallback`），诊断与回执用。 */
                            workNameSource: workName.source,
                            /** 本次要发布到哪个方向（界面把它显示在标题上，免得两个按钮分不清）。 */
                            direction,
                            plan,
                            /** 对话框的初始勾选。 */
                            selection: effective,
                            remembered: remembered !== null,
                            /** 与"上次已上传"相比的变化（新增 + 内容变化）；空数组 = 无变化。 */
                            changed: changedAll,
                            unchangedCount: diff.unchanged.filter((r) => effective.includes(r)).length,
                            usage,
                            /*
                             * **挂牌价**（只对导师出题 `SEEK_STUDENT` 有意义）：数值取自本机发布记录
                             * （上次发布时用的价格），用于把对话框预填成"现在网络上挂的那个价"。
                             * `null` = 还没挂过价。旧记录没有这个字段 → 也是 `null`，界面用价目参考的默认档。
                             */
                            askingFee: typeof record?.askingFee === 'number' ? record.askingFee : null,
                            /**
                             * **价目参考**（服务器 `/mentorship/price-guide`）：下拉列表的档位来源。
                             *
                             * ⚠️ 客户端**不自带价目表**（服务器文档明确要求）：平台调价那天，写死价目的
                             * 界面会撒谎且没人立刻发现。取不到（旧服务器 / 网络抖动）→ `null`，
                             * 界面退化成"直接填价格"，不挡发布。
                             *
                             * **两个方向都取**：导师出题看的是"开价"，学生发题看的是"预算 / 出价" ——
                             * 服务器同一份价目参考对两者都适用（同一个 `asking_fee` 字段、同一套档位）。
                             */
                            priceGuide: apiKey
                                ? await fetchPriceGuide(resolveServerUrl(config, env()).url, apiKey, netOptions())
                                : null,
                        },
                    };
                }
                case 'work/publish': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const id = asString(p.id);
                    if (!id)
                        return fail('bad-request', '缺少研究工作 id。');
                    /*
                     * 发布到哪个方向（【寻找指导】/【寻找学生】）—— 由界面在按钮上决定。
                     *
                     * ⚠️ 两个方向是服务器上**两个不同的项目**（各自一条本地记录、各自一套已上传
                     * 指纹），所以 `direction` 从查记录、建项目到回写记录**全程都要带上**。
                     */
                    const direction = asDirection(p.direction);
                    /*
                    * **挂牌价**（导师出题时界面选的 `asking_fee`）。
                    *
                    * 规则（与服务器一致，且**在宿主这里先挡一次**，让用户看到人话而不是 422）：
                    *   · 只有 `SEEK_STUDENT`（导师出题）才认这个字段 —— 学生发题这次没做挂牌价输入，
                    *     误传一个数字会被静默当成"预算"，那是界面没说过的语义；
                    *   · 必须 `>= 1` 的整数（**免费不支持**：押金为 0 时结算链会断，服务器已有 CHECK）；
                    *   · 上限 1_000_000，与服务器 `Field(maximum=…)` 对齐，早一步拒绝而不是吃 422；
                    *   · 没传 / `null` → **不改**（服务器 `null` 也不会清空，见 `payment-system.md` §3.2.5）。
                    */
                    const askingFeeRaw = p.askingFee;
                    let askingFee;
                    if (direction === 'SEEK_STUDENT' && askingFeeRaw !== undefined && askingFeeRaw !== null) {
                        const n = typeof askingFeeRaw === 'number' ? askingFeeRaw : Number(askingFeeRaw);
                        if (!Number.isInteger(n) || n < 1) {
                            return fail('bad-request', '挂牌价必须是 ≥ 1 的整数 Token（不支持免费）。');
                        }
                        if (n > 1_000_000)
                            return fail('bad-request', '挂牌价超出了服务器允许的上限。');
                        askingFee = n;
                    }
                    const listed = await collectLocalWorks();
                    const source = listed.sources.get(id);
                    if (!source)
                        return fail('not-found', '找不到这个本机研究项目（或其研究状态读不出来）。');
                    const base = resolveServerUrl(config, env()).url;
                    /**
                     * 附件选择：界面在对话框里确认后传进来。
                     *
                     * - 显式给了 `selection`（含空数组）→ 就用它；
                     * - 没给 → 沿用**记住的选择**；再没有 → 用规则推荐集（`work/uploadPlan` 的默认）。
                     *   （「更新」路径不弹窗时走的是这条，所以不能退化成"什么都不传"。）
                     */
                    const selectionProvided = Array.isArray(p.selection);
                    const remember = p.remember !== false;
                    try {
                        const me = await fetchAccount(base, apiKey, netOptions());
                        const { content, missing, workName } = buildPublishContent({
                            researchRoot: source.root,
                            workspaceTitle: source.title,
                            progress: source.progress,
                            generatedAt: new Date().toISOString(),
                        });
                        // ⚠️ 同上：另一台服务器 / 另一个方向的记录不能当"上次传过"用
                        const previous = await recordOn(source, base, direction);
                        /*
                         * 一个研究工作**只属于一个方向**（2026-10 用户拍板）。
                         *
                         * "求指导"与"招学生"不是同一份工作的两种发布方式，而是**两种身份**：
                         * 前者是学生发布自己的工作，后者是导师发布一个选题。同一个工作不可能
                         * 既是这个又是那个，所以发布过一种就**不允许**再发另一种
                         * （否则网络上同一个工作会以两个身份各出现一次，状态与附件还各传一份）。
                         *
                         * 拒绝而不是静默再建项目：界面上已经不会再给另一个方向的按钮，
                         * 但缓存过的旧界面 / 别的客户端仍可能发过来 —— 那时必须明确说清原因。
                         * ⚠️ 判据按**服务器**分：换一台服务器是另一个网络，两边各自成立。
                         */
                        const otherDirection = PROJECT_DIRECTIONS.find((d) => d !== direction);
                        const otherRecord = otherDirection ? await recordOn(source, base, otherDirection) : undefined;
                        if (otherRecord && !previous) {
                            const otherLabel = otherDirection === 'SEEK_STUDENT' ? '导师出题（招学生）' : '学生发布工作（求指导）';
                            return fail('already-published', `这项工作已经以「${otherLabel}」发布过了。一个研究工作只能属于一个方向 —— ` +
                                `要继续更新请点同一个按钮（【更新】），不能改发到另一个方向。`);
                        }
                        // 只有同一台服务器 + 同一个账号才重用项目；否则新建
                        // （服务器 GET /projects/{id} 是 owner-only，重用别人的 id 只会 404）
                        const reusable = previous && previous.serverUrl === base && previous.accountId === me.id;
                        let projectId = reusable ? previous.projectId : '';
                        let created = false;
                        /**
                         * 上一个被服务器**删掉**的项目 id（只在"删除后重建"那一支里非空）。
                         *
                         * 它参与 `creationId` 的哈希：否则重建时会算出**同一个** `creation_id`，
                         * 服务器按 `uuid5(owner, creation_id)` 定项目 id，直接撞上那个已删除的项目
                         * （409 `PROJECT_CREATION_RETIRED`）—— 等于永远发不出去。
                         */
                        let retiredProjectId;
                        /** 改名失败的原因（`null` = 改名成功或不需要改名）—— 回执要如实说。 */
                        let renameFailed = null;
                        /*
                         * 这项研究**在本机的身份**（`<研究根>/.convfusion/work.json` → 插件侧注册表）。
                         *
                         * 用途有三个，缺一不可：
                         *   ① 建项目时**沿用**已有身份（否则同一项研究重新发布会被服务器当成"另一项研究"）；
                         *   ② 新建项目后把服务器**返回**的身份写回本机（下次就有了）；
                         *   ③ 界面上用它区分"这是哪一项研究"（工作区名区分不了 —— 同一个会话工作区里
                         *      可以有多项研究，见 2026-10 用户要求）。
                         */
                        const localIdentity = readLocalIdentity(source.root, deps.workIdentity);
                        /**
                         * 本次发布认定的工作身份：本机已有的（沿用）或建项目时服务器新给的。
                         *
                         * ⚠️ 传状态 / 传附件 / 发布三个写请求都要带上它 —— 服务器只要有一个环节
                         * 能校验，就能拦住"往别人的项目里写"（覆盖不可逆）。
                         */
                        let workIdForWrite = localIdentity.workspaceId;
                        /** 把服务器给的身份落到本机（标记 + 注册表）；没有值就**什么都不写**。 */
                        const rememberIdentity = (workspaceId) => {
                            const id = normalizeWorkspaceId(workspaceId);
                            if (!id)
                                return;
                            const identity = makeWorkIdentity({
                                workspaceId: id,
                                projectId,
                                serverUrl: base,
                                accountId: me.id,
                                // 发布方 = 这项研究的 owner（学生自己的工作是 owner；导师出题也是 owner）
                                role: 'owner',
                                // 注册表按路径存 → 记下"这条身份属于当时住在这里的那项研究"
                                ...(researchRootFingerprint(source.root)
                                    ? { rootFingerprint: researchRootFingerprint(source.root) }
                                    : {}),
                            });
                            try {
                                deps.workIdentity?.set(source.root, identity);
                            }
                            catch {
                                /* 记账失败不该让发布失败：状态与附件都已经发出去了 */
                            }
                            writeWorkMarker(source.root, identity);
                        };
                        const create = async () => {
                            /*
                             * 建项目的**幂等标识**（只在分阶段上传那条路用）：首次发布是"建项目 → 传状态/附件 →
                             * 发布"，中间任何一步的 ACK 丢了，重试都会再建一个项目（网络里出现两项一样的
                             * 研究）。带一个由"谁 + 哪台服务器 + 哪个方向 + 哪份工作"决定的 UUID，重试就落到
                             * 同一个项目上；被删过的那个 id 也拼进来（见 `retiredProjectId`）。
                             */
                            const creationId = upload === undefined
                                ? undefined
                                : createHash('sha256')
                                    .update(JSON.stringify([
                                    base,
                                    me.id,
                                    direction,
                                    researchRootFingerprint(source.root) ?? source.root,
                                    retiredProjectId ?? '',
                                ]))
                                    .digest('hex')
                                    .slice(0, 32);
                            const project = await createProject(base, apiKey, {
                                // **这项研究工作自己的名字**（有论文用论文标题）——不是本机工作区名：
                                // 网络里的列表都显示它，而看列表的人本机不一定有这份 workspace。
                                title: workName,
                                description: content.summary ? content.summary : undefined,
                                // 只在非默认方向时显式发：默认方向归服务器所有（见 createProject 注释）
                                ...(direction === 'SEEK_STUDENT' ? { direction } : {}),
                                // 已有身份 → 沿用（服务器保证同一 id 跨项目生命周期不变）
                                ...(localIdentity.workspaceId ? { workspaceId: localIdentity.workspaceId } : {}),
                                // 挂牌价（只在导师出题且界面给了值时）
                                ...(askingFee !== undefined ? { askingFee } : {}),
                                ...(creationId ? { creationId } : {}),
                            }, netOptions());
                            created = true;
                            // 服务器给的才是权威：本机没有就记下，本机有但不同则**以服务器为准**（同一次发布）
                            rememberIdentity(project.workspaceId);
                            workIdForWrite = normalizeWorkspaceId(project.workspaceId) ?? workIdForWrite;
                            return project.id;
                        };
                        if (!projectId)
                            projectId = await create();
                        /*
                         * 复用旧项目、但本机**没有**身份（老版本插件发的，或标记文件被删）→ 回查一次对齐。
                         *
                         * 只在确实缺身份时才发这一次请求：已经有身份时它对发布没有任何影响，
                         * 而"缺身份"会让界面无法区分这项研究、也会让下一次发布被服务器当成新研究。
                         */
                        if (!created && !localIdentity.workspaceId) {
                            try {
                                const project = await fetchProject(base, apiKey, projectId, netOptions());
                                rememberIdentity(project.workspaceId);
                                workIdForWrite = workIdForWrite ?? normalizeWorkspaceId(project.workspaceId);
                            }
                            catch {
                                /* 回查失败不影响发布：下一次发布还会再试 */
                            }
                        }
                        // ── 上传计划与选择（分阶段 / 老路共用）──────────────────────────
                        // 与 `work/uploadPlan` 同口径：展开过的分类必须一起放开，否则用户刚确认纳入的文件
                        // 会被这里重算的白名单挡掉（白名单只用于默认选择，显式 selection 不受它过滤）。
                        const plan = buildUploadPlan(source.root, 'publish', { expand: asCategoryIds(p.expand) });
                        const recommendedFiles = plan.categories
                            .filter((c) => c.decision === 'recommended')
                            .flatMap((c) => c.files.filter((f) => !f.relPath.endsWith('/')).map((f) => f.relPath));
                        const optionalFiles = plan.categories
                            .filter((c) => c.decision === 'optional')
                            .flatMap((c) => c.files.map((f) => f.relPath));
                        const selectable = new Set([...recommendedFiles, ...optionalFiles]);
                        const selected = selectionProvided
                            ? p.selection.filter((x) => typeof x === 'string')
                            : (previous?.selection ?? []).length > 0
                                ? [...new Set([...(previous?.selection ?? []).filter((r) => selectable.has(r)), ...recommendedFiles])]
                                : recommendedFiles;
                        /** 状态版本 + 内容指纹（两条路都产出它，后面的发布要用 `version` 做幂等键）。 */
                        let uploaded;
                        let uploadedFiles = 0;
                        let uploadedBytes = 0;
                        /** 服务器已经有（内容未变）、因此跳过的文件数。 */
                        let skippedExisting = 0;
                        /** 超过服务器单文件上限、没能上传的文件。 */
                        let skipped = [];
                        /** 本次上传的文件指纹（写进本地发布记录，用于"这次有什么变化"）。 */
                        let digests = {};
                        /*
                         * **分阶段上传**（v0.7.3，服务器支持时）：清单 → 只传缺的 → complete。
                         * 与老路最大的不同是**状态与附件在同一次作业里提交**：
                         * 服务器按内容去重（不再依赖本地指纹），并回执里直接给 `version` / `content_hash`。
                         */
                        const control = upload;
                        const staged = control !== undefined &&
                            (await canUseStagedUploads(base, apiKey, projectId, netOptions(workIdForWrite)));
                        if (staged && control) {
                            if (selected.some((path) => !selectable.has(path))) {
                                return fail('bad-request', '所选文件已变更，请重新打开上传清单。');
                            }
                            const runOnce = async (baseVersion) => transferWorkspace({
                                base,
                                apiKey,
                                projectId,
                                root: source.root,
                                paths: selected,
                                options: { ...netOptions(workIdForWrite), signal: control.signal },
                                control,
                                state: { content: content, baseVersion },
                                timeoutForBytes: uploadTimeoutForBytes,
                            });
                            let result;
                            try {
                                result = await runOnce(await readStateVersion(base, apiKey, projectId, netOptions()));
                            }
                            catch (e) {
                                if (e instanceof ServerError && e.code === 'version-conflict') {
                                    /*
                                     * 版本冲突发生在 `complete`：清单里的 `base_version` 已经过期。
                                     * ⚠️ **不能**拿同一个作业 id 重发 —— 清单变了，服务器会回
                                     * `UPLOAD_ID_REUSED`。`transferWorkspace` 失败时已经把旧作业 DELETE 掉了，
                                     * 所以这里重开一笔是安全的。
                                     */
                                    result = await runOnce(e.currentVersion ?? (await readStateVersion(base, apiKey, projectId, netOptions())));
                                }
                                else if (e instanceof ServerError && e.code === 'not-found' && reusable) {
                                    // 映射指向的项目已被服务器删除：忘掉映射、重建（`creationId` 里带上被删的 id）
                                    publishedStore.remove(source.root, direction);
                                    retiredProjectId = projectId;
                                    projectId = await create();
                                    result = await runOnce(await readStateVersion(base, apiKey, projectId, netOptions()));
                                }
                                else {
                                    throw e;
                                }
                            }
                            const receipt = result.receipt;
                            if (receipt.version === null || receipt.contentHash === null) {
                                return fail('bad-response', '服务器没有返回这次发布的研究状态版本。');
                            }
                            uploaded = { version: receipt.version, contentHash: receipt.contentHash };
                            uploadedFiles = receipt.uploaded;
                            uploadedBytes = receipt.uploadedBytes;
                            skippedExisting = receipt.skippedExisting;
                            skipped = result.oversize;
                            digests = Object.fromEntries(result.manifest.map((file) => [file.path, file.sha256]));
                        }
                        else {
                            // ── 老路（旧服务器）：状态一次、附件分批 ────────────────────────
                            // 一次保存意图一个幂等键；因 409 重基后 payload 变了 → 换新键
                            const saveState = async (baseVersion) => uploadResearchState(base, apiKey, projectId, {
                                baseVersion,
                                content: content,
                                intentKey: crypto.randomUUID(),
                            }, netOptions(workIdForWrite));
                            const saveStateWithRebase = async (version) => {
                                try {
                                    return await saveState(version);
                                }
                                catch (e) {
                                    if (!(e instanceof ServerError) || e.code !== 'version-conflict')
                                        throw e;
                                    // 409：拉最新版本，基于它**重新上传**（换新 key —— payload 已变）
                                    const latest = e.currentVersion ?? (await readStateVersion(base, apiKey, projectId, netOptions()));
                                    return await saveState(latest);
                                }
                            };
                            // 以**服务器**的当前版本为准（本地记录可能过期：另一个客户端也传过）
                            try {
                                uploaded = await saveStateWithRebase(await readStateVersion(base, apiKey, projectId, netOptions()));
                            }
                            catch (e) {
                                // 映射指向的项目已被服务器删除（本地记录不会自己知道）：忘掉它、新建项目重来一次
                                if (!reusable || !(e instanceof ServerError) || e.code !== 'not-found')
                                    throw e;
                                publishedStore.remove(source.root, direction);
                                retiredProjectId = projectId;
                                projectId = await create();
                                uploaded = await saveStateWithRebase(await readStateVersion(base, apiKey, projectId, netOptions()));
                            }
                            // ── 附件：状态传完再传（服务器要求 state_version 存在）──────────
                            // 增量：只传新增/变化的（老服务器不去重，重复传会翻倍占空间）
                            const previousFiles = previous?.files ?? {};
                            const toUpload = [];
                            digests = { ...previousFiles };
                            for (const relPath of selected) {
                                const abs = resolve(source.root, relPath);
                                let digest;
                                try {
                                    digest = await fileDigest(abs);
                                }
                                catch {
                                    continue; // 文件不存在/读不动：跳过，不阻塞发布
                                }
                                digests[relPath] = digest;
                                if (previousFiles[relPath] !== digest)
                                    toUpload.push(relPath);
                            }
                            const { batches, skipped: oversize } = planUploadBatches(source.root, toUpload);
                            skipped = oversize;
                            skippedExisting = selected.length - toUpload.length;
                            /*
                             * 发布也**上报进度**（与导师回传同一根进度条）。
                             *
                             * 为什么必须报：附件阶段是"几十个文件 / 几十 MB"的一串请求，浏览器那一次
                             * `post('work/publish')` 要等全部批次做完才返回 —— 之前这里什么都不报，
                             * 【我的】里发布一个带附件的工作时就只有按钮上的「发布中…」。
                             */
                            const sizes = new Map();
                            for (const c of plan.categories)
                                for (const f of c.files)
                                    sizes.set(f.relPath, f.size);
                            const skippedSet = new Set(skipped.map((x) => x.relPath));
                            const sending = toUpload.filter((rel) => !skippedSet.has(rel));
                            // 两个 id 都放进去：界面用**本机工作区 id** 轮询（那时服务器 id 还不知道）
                            const progress = beginUploadProgress([projectId, id], sending.length, sending.reduce((n, rel) => n + (sizes.get(rel) ?? 0), 0));
                            mirrorProgress(control, progress);
                            for (const batch of batches) {
                                const payload = [];
                                for (const relPath of batch) {
                                    try {
                                        const { readFile } = await import('node:fs/promises');
                                        payload.push({ relPath, bytes: await readFile(resolve(source.root, relPath)) });
                                    }
                                    catch {
                                        /* 读不到就跳过该文件 */
                                    }
                                }
                                if (payload.length === 0)
                                    continue;
                                const results = await uploadProjectFiles(base, apiKey, projectId, payload, {
                                    stateVersion: uploaded.version,
                                    ...netOptions(workIdForWrite),
                                    ...(control ? { signal: control.signal } : {}),
                                });
                                uploadedFiles += results.length;
                                uploadedBytes += results.reduce((n, r) => n + r.size, 0);
                                progress.doneFiles = uploadedFiles;
                                progress.sentBytes = uploadedBytes;
                                mirrorProgress(control, progress);
                            }
                            // 附件传完 → 不再"进行中"（后面的发布/改名很快，不需要进度条）
                            progress.running = false;
                            mirrorProgress(control, progress);
                        }
                        // 上传成功后才发布（顺序不能反：先发布会留下空卡片）。
                        // 幂等键由 (项目, 版本) 决定：同一次发布的重试不会重复扣费。
                        const { visibility, chargedTokens } = await publishProject(base, apiKey, projectId, {
                            intentKey: `convfusion-dsh-publish-${projectId}-v${uploaded.version}`,
                            ...netOptions(workIdForWrite),
                        });
                        /*
                         * 复用时按需 `PUT`：**改名**（名字会随论文 / 主题演进变化）或**改价**（导师调整挂牌价）。
                         *
                         * ⚠️ 判据用**上次存下的记录**（`previous.title` / `previous.askingFee`），不是先 GET
                         * 一次项目：一次额外往返换一个几乎总是"没变"的结论不划算；代价是"别的客户端改了名
                         * 或改了价"时我们会把它改回来（这本来也是我们要的语义 —— 本机是这项工作的发布方）。
                         * 老记录没有对应字段（`title` 是 v0.6.0 之前、`askingFee` 是这次之前）→ 无从比较，
                         * 发一次并记下来。
                         *
                         * 两者合并成一次请求：服务器同一个端点收 `title` + `asking_fee`，分两次发只是
                         * 多一次往返，而且中间那一瞬会出现"新名字 + 旧价格"的中间态。
                         */
                        const priceChanged = reusable && askingFee !== undefined && previous?.askingFee !== askingFee;
                        if (reusable && (previous?.title !== workName || priceChanged)) {
                            try {
                                await updateProject(base, apiKey, projectId, {
                                    title: workName,
                                    ...(priceChanged && askingFee !== undefined ? { askingFee } : {}),
                                }, netOptions());
                            }
                            catch (e) {
                                /*
                                 * ⚠️ 改名**不是发布的前提**：它失败不该让整次发布失败（状态与附件都还没传）。
                                 *
                                 * 两种情形分开：
                                 *   · `not-found`：项目已被删（本地记录不知道）→ 下面的状态上传会走
                                 *     "忘掉旧映射、新建项目"那条路，而**新建时本来就带正确的名字**，
                                 *     所以这一支是自愈的，不算失败；
                                 *   · 其它（5xx / 超时 / 服务器不接受 PUT）：名字没改成，但工作照发 ——
                                 *     回执里如实说一句，用户下次发布还会再试。
                                 */
                                if (!(e instanceof ServerError && e.code === 'not-found')) {
                                    renameFailed = e instanceof ServerError ? e.message : String(e);
                                }
                            }
                        }
                        const now = new Date().toISOString();
                        const record = {
                            direction,
                            projectId,
                            // 这次用的名字（下次用它判断"要不要改名"）
                            title: workName,
                            serverUrl: base,
                            accountId: me.id,
                            version: uploaded.version,
                            contentHash: uploaded.contentHash,
                            publishedAt: reusable ? previous?.publishedAt || now : now,
                            updatedAt: now,
                            // 已上传附件的指纹（增量上传的依据）
                            files: digests,
                            // 「记住这次选择」：下次不弹窗时沿用它（新文件仍会按规则并入）
                            ...(remember ? { selection: selected } : {}),
                        };
                        publishedStore.set(source.root, record);
                        return {
                            ok: true,
                            value: {
                                published: {
                                    /** 本次发布到哪个方向（界面据此把回执说对）。 */
                                    direction,
                                    /** 这次在网络里用的名字（回执显示它 —— 用户点完就知道名字对不对）。 */
                                    title: workName,
                                    /**
                                     * 名字**没改成功**的原因（`null` / 缺省 = 改好了或不需要改）。
                                     *
                                     * 界面据此如实补一句 —— 否则回执会显示一个新名字，而网络里还是旧名字。
                                     */
                                    ...(renameFailed ? { renameFailed } : {}),
                                    projectId,
                                    version: uploaded.version,
                                    visibility,
                                    created,
                                    updatedAt: now,
                                    /** 本次真实扣费（0 = 该项目此前已付费，重复发布免费）。 */
                                    chargedTokens,
                                },
                                /** 本次附件上传统计（增量：`skippedExisting` = 内容未变、跳过的）。 */
                                attachments: {
                                    selected: selected.length,
                                    uploaded: uploadedFiles,
                                    uploadedBytes,
                                    skippedExisting,
                                    /** 超过服务器单文件上限（100 MB）而没能上传的。 */
                                    oversize: skipped,
                                },
                                /** 本机没有的字段（界面据此如实说明"网络上只看得到哪几项"）。 */
                                missing,
                            },
                        };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'work/list': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    /*
                     * 要哪个方向的列表：省略 = `SEEK_MENTOR`（【可指导】，= 今天的行为）。
                     * 【可加入】传 `SEEK_STUDENT`（导师发布的选题）。
                     *
                     * ⚠️ 旧服务器不认识这个参数 → 会**原样返回同一个列表**。这是可接受的降级
                     * （那份列表确实是"网络里已公开的研究工作"，只是方向没分开），
                     * 界面不为此额外辩解；服务器落地后自动正确。
                     */
                    const direction = p.direction === undefined ? undefined : asDirection(p.direction);
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        // ⚠️ 不传 limit：列表条数与抽样策略由**服务器**决定（见 fetchWorkList 注释）
                        const items = await fetchWorkList(base, apiKey, netOptions(), direction);
                        // 顺带把命中的本地发布记录对齐到服务器的可见性
                        syncRecordsFromWorkList(items);
                        // 「这一项简报买过没有」服务器列表里没有，补本地记忆 →
                        // 界面据此决定还要不要弹"要花 1 Token"的确认框
                        return { ok: true, value: { items: await annotateOpenedBriefs(base, apiKey, items) } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'work/summary': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const projectId = asString(p.projectId);
                    if (!projectId)
                        return fail('bad-request', '缺少 projectId。');
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        const work = await fetchWorkSummary(base, apiKey, projectId, netOptions());
                        return { ok: true, value: { work } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'work/brief': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const projectId = asString(p.projectId);
                    if (!projectId)
                        return fail('bad-request', '缺少 projectId。');
                    // ⚠️ intentKey 由界面持有：402 之后充值再用**同一个** key 重试，不会重复扣费。
                    // 这里不做任何自动重试 —— 402 是业务事实，重试只会刷日志。
                    const intentKey = asString(p.intentKey);
                    if (!intentKey)
                        return fail('bad-request', '缺少 intentKey（一次查看意图的幂等键）。');
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        const brief = await fetchWorkBrief(base, apiKey, projectId, intentKey, netOptions());
                        // 成功读过 ⇒ 服务器已保证"同一项以后不再扣费"（`has_paid_brief`）。
                        // 记下来，下次直接读、不再弹确认框。
                        const accountId = await resolveAccountId(base, apiKey);
                        if (accountId)
                            deps.paidBriefStore?.mark(base, accountId, projectId);
                        return { ok: true, value: { brief } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'mentor/fee-suggestion': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    /*
                     * 等级 → 金额由**服务器**算（平台唯一的价目表）。宿主只把等级原样递过去：
                     * 校验取值（JCR 1–4 / CCF A–C），不合法就当场拒绝，省一次必然失败的往返。
                     *
                     * 两个体系都给时**以 JCR 为准**（服务器也是这个优先级，见 fetchFeeSuggestion）。
                     */
                    const jcr = asJcrLevel(p.jcrLevel);
                    const ccf = asCcfLevel(p.ccfLevel);
                    const level = jcr !== null ? { system: 'JCR', level: jcr } : ccf !== null ? { system: 'CCF', level: ccf } : null;
                    if (level === null && (p.jcrLevel !== undefined || p.ccfLevel !== undefined)) {
                        return fail('bad-request', '论文等级不合法：JCR 只能填 1–4，CCF 只能填 A/B/C。');
                    }
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        const suggestion = await fetchFeeSuggestion(base, apiKey, netOptions(), level);
                        return { ok: true, value: { suggestion } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'mentor/propose': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const projectId = asString(p.projectId);
                    if (!projectId)
                        return fail('bad-request', '缺少 projectId。');
                    const guidanceScope = asString(p.guidanceScope);
                    if (!guidanceScope)
                        return fail('bad-request', '指导范围不能为空。');
                    const totalFee = asInt(p.totalFee);
                    const depositAmount = asInt(p.depositAmount);
                    const successPaymentAmount = asInt(p.successPaymentAmount);
                    const condition = asRecordLike(p.successCondition);
                    if (!totalFee || !depositAmount || !condition) {
                        return fail('bad-request', '费用或成功条件不完整。');
                    }
                    if (depositAmount + successPaymentAmount !== totalFee) {
                        return fail('bad-request', '押金 + 成功付款必须等于总费用。');
                    }
                    const type = asString(condition.type);
                    if (!type)
                        return fail('bad-request', '缺少成功条件类型。');
                    /*
                     * 论文类条件**必须**带等级（服务器把"等级就是价格"这条规则放在服务层，
                     * 缺了直接 400 `INVALID_PROPOSAL`）。宿主只校验**取值**是否合法 ——
                     * 界面已经先拦了一次，这里是给"绕过界面直接调端点"准备的第二道闸，
                     * 但"必须给等级"这条规则只由服务器裁决，宿主不复制规则、只转发。
                     */
                    const jcr = asJcrLevel(condition.jcrLevel);
                    const ccf = asCcfLevel(condition.ccfLevel);
                    if ((condition.jcrLevel !== undefined && jcr === null) || (condition.ccfLevel !== undefined && ccf === null)) {
                        return fail('bad-request', '论文等级不合法：JCR 只能填 1–4，CCF 只能填 A/B/C。');
                    }
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        const proposal = await fetchPropose(base, apiKey, projectId, {
                            guidanceScope,
                            totalFee,
                            depositAmount,
                            successPaymentAmount,
                            successCondition: {
                                type,
                                description: asString(condition.description) || null,
                                ...(jcr === null ? {} : { jcrLevel: jcr }),
                                ...(ccf === null ? {} : { ccfLevel: ccf }),
                            },
                        }, netOptions());
                        return { ok: true, value: { proposal } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'mentor/list': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        const proposals = await fetchProposals(base, apiKey, netOptions());
                        /*
                         * 指导进展（导师传了几份指导结果）—— **服务器已经在列表里给出了**
                         * （`review_files`，三态 `n` / `0` / `null`），所以「指导中」刷新
                         * 只需这一条请求。
                         *
                         * 只有**旧服务器**（`review_files` 落地之前的版本）才退回老办法：
                         * 对每个 ACCEPTED 提案各读一次 `/files`，自己数 `review/` 前缀
                         * （1 + N 次请求，其中一次差点是 482 KB —— 正是这条路径慢的原因）。
                         *
                         * 判据是**字段在不在**，不是值好不好看：
                         *   · `reviewFiles` 是 `undefined` → 这个响应里没有这个字段 → 旧服务器 → 兜底；
                         *   · 是 `null` → 服务器说"不可知"（无读权限 / 项目已软删除）→ **不要去问**，
                         *     问也是 403；照抄 `null`，界面保守处理；
                         *   · 是 `0` / `n` → 服务器已经数过了，直接用（去重口径还比本地数行更准）。
                         */
                        const withReview = await Promise.all(proposals.map(async (p) => {
                            if (p.status !== 'ACCEPTED')
                                return p;
                            if (p.reviewFiles !== undefined)
                                return p;
                            try {
                                // ⚠️ 读**导师那一侧**（v20 起两侧并存）：旧服务器忽略 `source`
                                // （那时导师的交付就在同一侧），新服务器上则正是导师回传的那一份。
                                const files = await fetchProjectFiles(base, apiKey, p.projectId, {
                                    source: 'mentor',
                                    ...netOptions(),
                                });
                                return { ...p, reviewFiles: files.filter((f) => f.relativePath.startsWith('review/')).length };
                            }
                            catch {
                                return { ...p, reviewFiles: null };
                            }
                        }));
                        /*
                         * "对方更新了工作区吗"（要提示**重新下载**）—— 判据在宿主：
                         * 服务器给**两侧各自**的水位与计数，宿主与**本地存的水位**
                         * （上一次归档响应的 `X-Source-Updated-At` / `X-File-Count`）**按侧**比对。
                         *
                         * | 侧 | 列表字段 |
                         * |---|---|
                         * | `owner`（项目所有者写的） | `workspace_updated_at` / `workspace_files` |
                         * | `mentor`（另一方写的） | `counterpart_updated_at` / `review_files` |
                         *
                         * ⚠️ **两侧都算好**、由界面取自己那一侧（`otherSide`）：
                         *   ① 宿主不知道"我"是谁，为此多发一次 `fetchAccount` 正是 review_files
                         *      那轮刚消掉的 1+N 里的那个 N；
                         *   ② 更要紧的是**方向决定谁下载哪一侧**：方向 A 的导师下 owner 侧，
                         *      方向 B 的导师下 `mentor` 侧（学生交付的进展）。所以只有一侧不够用。
                         *
                         * ⚠️ 三态纪律：从没下载过 / 旧服务器没这些字段 / 服务器说不可知 → `null`，
                         * 界面**不提示**（查不到 ≠ 没更新，也不编造"有更新"）。
                         */
                        const withSync = withReview.map((p) => {
                            if (p.status !== 'ACCEPTED')
                                return p;
                            /*
                             * 没有水位存储（精简环境 / 离线测试）= 这台机器**记不住下载过什么** →
                             * 两侧都 `null`（无从判断）。这与"没有水位记录"是两件事：后者是**记得**、
                             * 只是没下过 → `{ neverDownloaded: true }`（该下载）。
                             */
                            if (!deps.syncStore)
                                return { ...p, syncBySide: null };
                            return {
                                ...p,
                                syncBySide: {
                                    owner: checkSideChange(deps.syncStore.get(base, p.projectId, 'owner'), p.workspaceUpdatedAt, p.workspaceFiles),
                                    mentor: checkSideChange(deps.syncStore.get(base, p.projectId, 'mentor'), p.counterpartUpdatedAt, p.reviewFiles),
                                },
                            };
                        });
                        return { ok: true, value: { proposals: withSync } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'mentor/accept': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const proposalId = asString(p.proposalId);
                    if (!proposalId)
                        return fail('bad-request', '缺少 proposalId。');
                    // ⚠️ 幂等键由界面持有：402（押金不足）之后拿到 Token 再用**同一个** key 重试，
                    // 服务器据此回放、不会重复冻结。这里不做自动重试。
                    const intentKey = asString(p.intentKey);
                    if (!intentKey)
                        return fail('bad-request', '缺少 intentKey（一次接受意图的幂等键）。');
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        const contract = await fetchAcceptProposal(base, apiKey, proposalId, intentKey, netOptions());
                        return { ok: true, value: { contract } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'mentor/reject': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const proposalId = asString(p.proposalId);
                    if (!proposalId)
                        return fail('bad-request', '缺少 proposalId。');
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        const proposal = await fetchRejectProposal(base, apiKey, proposalId, netOptions());
                        return { ok: true, value: { proposal } };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'mentor/uploadState': {
                    /*
                     * 【上传】对话框的**工作区下拉**：本机有哪些工作区可以回传。
                     *
                     * 只列**含研究定义**的（`<ws>/workspace/project.md|research-state.md`，旧布局则是
                     * `<ws>` 本身）：别的 DSH 工作区里没有研究工作，列出来只会让导师猜
                     * "为什么这个传上去是空的"。
                     *
                     * 目录是否存在 / 真身路径全在宿主侧判定（与 `mentor/download` 同一条纪律：
                     * 客户端只能递**注册表 id**，递不进路径）。
                     */
                    const listed = deps.listLocalWorkspaces ? await deps.listLocalWorkspaces() : null;
                    const items = [];
                    for (const w of listed?.items ?? []) {
                        let canonical = resolve(w.path);
                        try {
                            canonical = realpathSync(w.path);
                            if (!statSync(canonical).isDirectory())
                                continue;
                        }
                        catch {
                            continue; // 目录已被删/搬走：不列出来（选了也没法读）
                        }
                        const root = researchWorkspaceOf(canonical);
                        if (!isResearchWorkspace(root))
                            continue;
                        items.push({ id: w.id, title: w.title, path: canonical, root });
                    }
                    /*
                     * **当前会话的工作区**（与 `mentor/downloadState` 同一判据）：界面用它把下拉
                     * **默认选中"我正在用的这一个"** —— 导师回传的通常就是手上这份研究，默认落到
                     * 别的工作区会让导师以为传错了。比对走 `realpath`（注册表存的是登记路径，
                     * 可能是符号链接）。`null` = 会话工作区不在可回传列表里（此时界面不预选）。
                     */
                    const sessionId = asString(p.sessionId);
                    const sessionWorkspace = sessionId ? deps.resolveSessionWorkspace?.(sessionId) : undefined;
                    let currentCanonical = null;
                    if (sessionWorkspace) {
                        try {
                            currentCanonical = realpathSync(sessionWorkspace);
                        }
                        catch {
                            currentCanonical = null;
                        }
                    }
                    const current = currentCanonical ? items.find((it) => it.path === currentCanonical) : undefined;
                    return {
                        ok: true,
                        value: {
                            available: listed?.available ?? false,
                            // ⚠️ 读不到 ≠ 没有：`reason` 必须说清是"读不到"（否则界面会显示成"本机没有研究工作区"）
                            reason: listed?.reason ?? (listed ? null : '宿主未提供工作区注册表读取接口'),
                            items,
                            /** 当前会话所在工作区的注册表 id（界面预选用）；`null` = 会话工作区不可回传。 */
                            currentWorkspaceId: current?.id ?? null,
                        },
                    };
                }
                case 'mentor/uploadPlan': {
                    /*
                     * 选中某个工作区之后，把它的**文件清单**一次拿全：分类（`mentor` 口径）、
                     * 默认勾选（= 推荐级）、体积、超单文件上限的项 —— 对话框据此渲染勾选框，
                     * 并在底部显示"已选 N 个文件 · X MB"。
                     *
                     * 扫描是**读盘**（可能上千个文件），所以与 `uploadState` 分开：下拉列表要秒开，
                     * 清单只算选中的那一个工作区。
                     */
                    const workspaceId = asString(p.workspaceId);
                    if (!workspaceId)
                        return fail('bad-request', '请先选择要回传的工作区。');
                    const listed = deps.listLocalWorkspaces ? await deps.listLocalWorkspaces() : null;
                    const target = listed?.items.find((it) => it.id === workspaceId);
                    if (!target)
                        return fail('not-found', '找不到这个工作区（可能已被删除）。刷新后重试。');
                    let canonical = resolve(target.path);
                    try {
                        canonical = realpathSync(target.path);
                    }
                    catch {
                        return fail('not-found', '这个工作区的目录已经不存在了。');
                    }
                    const root = researchWorkspaceOf(canonical);
                    if (!isResearchWorkspace(root)) {
                        return fail('no-research', '这个工作区里没有研究工作（需要 <工作区>/workspace/ 下有 project.md 或 research-state.md）。');
                    }
                    try {
                        const plan = buildUploadPlan(root, 'mentor', { expand: asCategoryIds(p.expand) });
                        return {
                            ok: true,
                            value: { workspaceId, title: target.title, path: canonical, root, plan },
                        };
                    }
                    catch (e) {
                        return fail('bad-request', e instanceof Error ? e.message : String(e));
                    }
                }
                case 'mentor/upload': {
                    /*
                     * 回传"我这一份工作区"：按**原相对路径**写进学生的项目文件空间。
                     *
                     * 用户要的语义是"替换掉学生原来那份"（学生在自己的 workspace/ 之外没有别的副本），
                     * 而服务器按路径覆盖（latest-per-path）—— 所以逐文件上传就等于替换，
                     * 且**不需要**先删除（删了就可能在半途把学生的东西弄丢）。
                     *
                     * 三条硬约束（都是既有的纪律，不是新发明）：
                     *   1. 工作区按**注册表 id** 在宿主侧解析，客户端递不进任意路径；
                     *   2. 上传路径必须是**扫描结果**里的（`allowed` 白名单），不接受界面递来的路径；
                     *   3. **增量**：本地 `sha256` 与服务器该路径最新一版一致就跳过 ——
                     *      服务器不去重（同路径再传 = 新行 + 新字节，配额照涨），而回传的多数文件没动过。
                     *      旧服务器不给 `sha256` 时比对必然不等 → 保守地全传（宁可多传，不可漏传）。
                     */
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const projectId = asString(p.projectId);
                    if (!projectId)
                        return fail('bad-request', '缺少 projectId。');
                    const workspaceId = asString(p.workspaceId);
                    if (!workspaceId)
                        return fail('bad-request', '请先选择要回传的工作区。');
                    const wanted = Array.isArray(p.paths) ? p.paths.map((x) => asString(x)).filter(Boolean) : [];
                    if (wanted.length === 0)
                        return fail('bad-request', '没有选择要回传的文件。');
                    const listed = deps.listLocalWorkspaces ? await deps.listLocalWorkspaces() : null;
                    const target = listed?.items.find((it) => it.id === workspaceId);
                    if (!target)
                        return fail('not-found', '找不到这个工作区（可能已被删除）。刷新后重试。');
                    let canonical = resolve(target.path);
                    try {
                        canonical = realpathSync(target.path);
                    }
                    catch {
                        return fail('not-found', '这个工作区的目录已经不存在了。');
                    }
                    const root = researchWorkspaceOf(canonical);
                    if (!isResearchWorkspace(root)) {
                        return fail('no-research', '这个工作区里没有研究工作，无法回传。');
                    }
                    try {
                        // 白名单 = 扫描得到的**可选**文件（recommended / optional 两级；机器产物不收）
                        // 展开过的分类必须一起放开：否则用户二次确认纳入的文件会被白名单挡掉。
                        const plan = buildUploadPlan(root, 'mentor', { expand: asCategoryIds(p.expand) });
                        const allowed = new Set(plan.categories
                            .filter((c) => c.decision !== 'excluded')
                            .flatMap((c) => c.files.map((f) => f.relPath))
                            .filter((rel) => !rel.endsWith('/')));
                        const picked = wanted.filter((rel) => allowed.has(rel));
                        if (picked.length === 0) {
                            return fail('bad-request', '选择的文件不在这个工作区的研究目录里（或属于机器产物）。');
                        }
                        const base = resolveServerUrl(config, env()).url;
                        /*
                         * 增量比对要读**自己那一侧**（v20 起服务器按"谁写的"分两侧，同名互不覆盖）：
                         * 导师回传 → `mentor` 侧；学生上传 → `owner` 侧（默认）。
                         * 服务器上"每个路径的最新一版"：`list_for_project` 按 created_at asc，后者覆盖前者。
                         */
                        /*
                         * **分阶段上传**（v0.7.3，服务器支持时）：
                         *   · 服务器按内容去重（`needed`），不再依赖本地"与服务器比对"这一步；
                         *   · **不带 `state`** —— 非 owner 带研究状态会被服务器 404（回传只传文件）；
                         *   · 取消 / 查询走作业层（`upload/*`）。
                         */
                        if (upload) {
                            if (picked.length !== wanted.length) {
                                return fail('bad-request', '所选文件已变更，请重新打开上传清单。');
                            }
                            if (await canUseStagedUploads(base, apiKey, projectId, netOptions())) {
                                const result = await transferWorkspace({
                                    base,
                                    apiKey,
                                    projectId,
                                    root,
                                    paths: picked,
                                    options: { ...netOptions(), signal: upload.signal },
                                    control: upload,
                                    timeoutForBytes: uploadTimeoutForBytes,
                                });
                                return {
                                    ok: true,
                                    value: {
                                        selected: picked.length,
                                        uploaded: result.receipt.uploaded,
                                        uploadedBytes: result.receipt.uploadedBytes,
                                        skippedExisting: result.receipt.skippedExisting,
                                        oversize: result.oversize,
                                    },
                                };
                            }
                        }
                        const source = asSource(p.source);
                        const remote = await fetchProjectFiles(base, apiKey, projectId, { source, ...netOptions() });
                        const onServer = new Map();
                        for (const f of remote)
                            onServer.set(f.relativePath, f.sha256);
                        const changed = [];
                        /** 内容与服务器**当前那一版**一致的文件数（不重传，但也不算"失败"）。 */
                        let unchanged = 0;
                        /** 相对路径 → 体积（进度与"本次传了多少"都用扫描给的数字，不再重复 stat）。 */
                        const sizes = new Map();
                        for (const c of plan.categories)
                            for (const f of c.files)
                                sizes.set(f.relPath, f.size);
                        for (const rel of picked) {
                            let digest;
                            try {
                                digest = await fileDigest(resolve(root, rel));
                            }
                            catch {
                                // 读不动 / 已被删除：既不算"已传"也不算"未变"，直接略过（不阻塞其余文件）
                                continue;
                            }
                            if (onServer.get(rel) === digest)
                                unchanged += 1;
                            else
                                changed.push(rel);
                        }
                        const { batches, skipped } = planUploadBatches(root, changed);
                        const totalBytes = changed.reduce((n, rel) => n + (sizes.get(rel) ?? 0), 0);
                        // 超单文件上限的会被 planUploadBatches 摘掉，不该算进"要传的"
                        const progress = beginUploadProgress([projectId], changed.length - skipped.length, totalBytes);
                        mirrorProgress(upload, progress);
                        let uploadedFiles = 0;
                        let uploadedBytes = 0;
                        try {
                            for (const batch of batches) {
                                const payload = [];
                                let batchBytes = 0;
                                for (const rel of batch) {
                                    try {
                                        payload.push({ relPath: rel, bytes: readResearchFile(root, rel) });
                                        batchBytes += sizes.get(rel) ?? 0;
                                    }
                                    catch {
                                        /* 读不到就跳过该文件 */
                                    }
                                }
                                if (payload.length === 0)
                                    continue;
                                const results = await uploadWorkspaceFiles(base, apiKey, projectId, payload, {
                                    // 慢 ≠ 死：这批字节按最低吞吐折算超时（见 uploadTimeoutForBytes）
                                    timeoutMs: uploadTimeoutForBytes(batchBytes),
                                    ...netOptions(),
                                    ...(upload ? { signal: upload.signal } : {}),
                                });
                                uploadedFiles += results.length;
                                uploadedBytes += results.reduce((n, r) => n + r.size, 0);
                                progress.doneFiles = uploadedFiles;
                                progress.sentBytes = uploadedBytes;
                                mirrorProgress(upload, progress);
                            }
                        }
                        finally {
                            progress.running = false;
                        }
                        return {
                            ok: true,
                            value: {
                                /** 选中的文件数（界面据此说"其中 N 个没变，跳过"）。 */
                                selected: picked.length,
                                uploaded: uploadedFiles,
                                uploadedBytes,
                                /** 内容与服务器一致、没有重复上传的。 */
                                skippedExisting: unchanged,
                                /** 超过服务器单文件上限（100 MB）而传不上去的。 */
                                oversize: skipped,
                            },
                        };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'mentor/uploadProgress': {
                    /*
                     * 上传进度（界面在上传期间按秒问）。
                     *
                     * 只回**这一次上传**的数字：项目对不上就回 0/未在跑 —— 免得把上一次的
                     * 计数当成这一次的。这个端点不做网络与磁盘操作，慢链路下也必须秒回。
                     */
                    const projectId = asString(p.projectId);
                    const mine = uploadProgress && projectId && uploadProgress.keys.includes(projectId) ? uploadProgress : null;
                    // ⚠️ 回**副本**：`uploadProgress` 还在被上传循环改，直接把引用递出去
                    // 会让调用方看到"未来的值"（离线测试实测踩到：第二批问到的却是最终状态）。
                    // 也**不回 `keys`**：那是宿主内部的认领键，界面契约里没有它。
                    return {
                        ok: true,
                        value: mine
                            ? {
                                doneFiles: mine.doneFiles,
                                totalFiles: mine.totalFiles,
                                sentBytes: mine.sentBytes,
                                totalBytes: mine.totalBytes,
                                running: mine.running,
                            }
                            : { doneFiles: 0, totalFiles: 0, sentBytes: 0, totalBytes: 0, running: false },
                    };
                }
                case 'mentor/downloadState': {
                    /*
                     * 【下载】对话框要的三样：可选工作区列表、预检（多少文件/多大）、
                     * 以及**预计保存成什么文件名**（服务器命名 `<owner>-<title>.zip`）。
                     * 合成一次调用：少一次往返，也少一处不一致。
                     */
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const projectId = asString(p.projectId);
                    if (!projectId)
                        return fail('bad-request', '缺少 projectId。');
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        /*
                         * 预检读**要下哪一侧**（v20）：导师下学生的工作区 → 默认 `owner`；
                         * 学生取导师的交付 → `mentor`。口径与下载本身必须一致 ——
                         * 否则会出现"预检说有 3 个文件、点下去 404"。
                         */
                        const source = asSource(p.source);
                        /*
                         * 读列表**连同这一侧的身份**（`workspace_id`，服务器可选给）。
                         *
                         * ⚠️ 老服务器不返回它 → `remoteWorkspaceId = null` → 每一项都会判成
                         * `unverifiable`（**允许下载，但界面明说"无法校验"**）—— 不阻塞，
                         * 也不假装校验过。字段在不在决定行为，插件不看服务器版本号。
                         */
                        const page = await fetchProjectFilesWithIdentity(base, apiKey, projectId, {
                            source,
                            ...netOptions(),
                        });
                        const files = page.files;
                        const remoteWorkspaceId = page.workspaceId;
                        /*
                         * 口径必须与**归档**一致：`/files` 返回的是全部历史行（`file_metadata` 不可变、
                         * 不覆盖，同一路径重复上传会留多行），而服务器打包时是"每个 `relative_path`
                         * 只取最新"（`build_archive` 的 latest-per-path）。按行相加会高估
                         * 文件数与体积，界面那个「N 个文件 · X MB」也就跟着虚高。
                         *
                         * 顺序与服务器同源：`list_for_project` 按 `created_at asc`，所以**后者覆盖前者**。
                         */
                        const latest = new Map();
                        for (const f of files)
                            latest.set(f.relativePath, f.size);
                        const listed = deps.listLocalWorkspaces ? await deps.listLocalWorkspaces() : null;
                        /*
                         * **逐项校验目标工作区**（这一步是 v23 的全部意义）：
                         *   · 有研究工作区 + 标识相同 → `same`（允许，之后融合）
                         *   · 有研究工作区 + 标识不同 → `other`（**禁止**）
                         *   · 没有研究工作区           → `new`（允许，按新建处理）
                         *   · 判不出来（缺一端）       → `unknown` / `unverifiable`（不猜成"不同"）
                         */
                        const built = (listed?.items ?? []).map((it) => buildDownloadTarget(it, remoteWorkspaceId, deps.workIdentity));
                        /*
                         * **当前会话的工作区**：界面用它（a）预选、（b）判断"下载完能不能把整合提示词
                         * 填进这个会话的输入框"（只有目标 == 当前会话的工作区时，agent 才写得进去 ——
                         * DSH 的写权限按会话自己的工作区收窄）。
                         * 比对走 `realpath`：注册表里存的是登记路径，可能是符号链接。
                         */
                        const sessionId = asString(p.sessionId);
                        const sessionWorkspace = sessionId ? deps.resolveSessionWorkspace?.(sessionId) : undefined;
                        const currentCanonical = sessionWorkspace
                            ? inspectDownloadTarget(sessionWorkspace).canonical
                            : null;
                        const current = currentCanonical
                            ? built.find((it) => it.canonical === currentCanonical)
                            : undefined;
                        return {
                            ok: true,
                            value: {
                                files: latest.size,
                                bytes: [...latest.values()].reduce((sum, size) => sum + size, 0),
                                available: listed?.available ?? false,
                                reason: listed?.reason ?? null,
                                /*
                                 * 文件名只有**预检**能提前看到；真正的名字以服务器响应头为准。
                                 * 导师那一侧加 `-mentor` 后缀（与学生自己那份区分开）—— 与服务器
                                 * `archive_download_name` 同一规则。
                                 */
                                expectedName: `${safeDirName(asString(p.prefix), 'workspace')}${source === 'mentor' ? '-mentor' : ''}.zip`,
                                items: built.map(toWireTarget),
                                /** 本次下载项在服务器上的身份；`null` = 服务器没给（界面按"无法校验"处理）。 */
                                remoteWorkspaceId,
                                /** 当前会话所在工作区的注册表 id（界面预选 + 决定提示词能不能填）。 */
                                currentWorkspaceId: current?.id ?? null,
                                /**
                                 * 宿主协议号：界面据此判断"这个宿主会不会校验"。
                                 * < 23 的旧宿主不返回这一坨字段 → 界面**完全不显示状态**（退回旧行为，
                                 * 不假装校验过）。
                                 */
                                [HOST_PROTOCOL_FIELD]: HOST_PROTOCOL,
                            },
                        };
                    }
                    catch (e) {
                        return serverFail(e);
                    }
                }
                case 'mentor/download': {
                    const config = deps.getConfig();
                    const apiKey = resolveConvFusionApiKey(config, env());
                    if (!apiKey)
                        return fail('not-configured', '尚未登录 ConvFusion.com。');
                    const projectId = asString(p.projectId);
                    if (!projectId)
                        return fail('bad-request', '缺少 projectId。');
                    const workspaceId = asString(p.workspaceId);
                    if (!workspaceId)
                        return fail('bad-request', '请先选择要保存到的工作区。');
                    /*
                     * **只把 ZIP 存下来，其余交给用户**（2026-09 用户拍板）。
                     *
                     * 因此这里没有解压、没有 scope、没有"这个工作区里有没有研究"的判断：
                     *   · 目标目录按**注册表 id 在宿主侧解析**（客户端递不进任意路径）；
                     *   · 文件写在**工作区根目录**（用户材料，不进 `<工作区>/workspace/` 研究数据区）；
                     *   · 同名**不覆盖**，自动加序号 → 所选工作区里原有的东西一个都不动，
                     *     所以任何工作区都能选，不需要禁用。
                     * 文件名用服务器给的（`<owner>-<title>.zip`）；服务器没给才用客户端传的前缀兜底。
                     */
                    const listed = deps.listLocalWorkspaces ? await deps.listLocalWorkspaces() : null;
                    const target = listed?.items.find((it) => it.id === workspaceId);
                    if (!target) {
                        return fail('not-found', '找不到这个工作区（可能已被删除）。刷新后重试。');
                    }
                    /*
                     * **写盘前再判一次**（v23）。
                     *
                     * 打开对话框 → 点下载之间用户可能已经把**另一项研究**解压进了这个工作区；
                     * 预检时是 `new`，此刻已经是 `other`。判定结果**不拦下载**（2026-10 用户拍板：
                     * 插件端只构建提示词），但必须**在落盘那一刻准确** —— 它决定填进输入框的那段
                     * 提示词是"融合"、"备份后新建"还是"先盘查再定"。
                     */
                    const remoteClaimed = normalizeWorkspaceId(p.remoteWorkspaceId);
                    const inspected = buildDownloadTarget({ id: target.id, title: target.title, path: target.path }, remoteClaimed, deps.workIdentity);
                    const fallback = `${safeDirName(asString(p.prefix), 'workspace')}.zip`;
                    /*
                     * **边收边写**：临时文件 `.part` 先接字节，校验通过才改名成正式名字。
                     *
                     * 这一步是 2026-09 那次「一直读取中」的直接产物 —— 旧写法 `arrayBuffer()`
                     * 收完再写，一个 13.6 MB 的快照在细链路上要两分钟，那两分钟里磁盘上空空如也、
                     * 界面也只有一个转圈。现在进度是真的（字节确实在盘上），失败也**不留半成品**。
                     */
                    const source = asSource(p.source);
                    const part = openDownloadPart(target.path, fallback);
                    const progress = { projectId, received: 0, running: true };
                    downloadProgress = progress;
                    try {
                        const base = resolveServerUrl(config, env()).url;
                        const { received, filename, fileCount, sourceUpdatedAt, workspaceId: archivedId, sourceSide, } = await fetchProjectArchive(base, apiKey, projectId, part, {
                            source,
                            ...netOptions(),
                            onProgress: (n) => {
                                progress.received = n;
                            },
                        });
                        /*
                         * **归档头是权威**：服务器在响应头里再报一次身份（`X-Workspace-Id`），
                         * 与预检那边是同一个值。两端都有值且**不一致**时，以**归档**为准重算一次判定 ——
                         * 提示词必须描述"我实际下到的这份"，而不是"我以为要下的那份"。
                         *
                         * 不报错、不放弃（插件不拦下载）：最坏情况下提示词会退化成"先盘查再定"，
                         * 由 agent 在只读盘查那一步看实际情况，比在这里硬猜准。
                         */
                        const authoritative = archivedId ?? remoteClaimed;
                        const settled = archivedId && remoteClaimed && archivedId !== remoteClaimed
                            ? buildDownloadTarget({ id: target.id, title: target.title, path: target.path }, archivedId, deps.workIdentity)
                            : inspected;
                        // 校验（ZIP 完整性 + 条目数）在这一步：不合格会抛错，半成品同时被清掉
                        const saved = part.commit(filename ?? fallback, { fileCount });
                        /*
                         * 存下**这一版**的水位 —— 两个值都取自**本次归档响应**本身，
                         * 不取下载前后列表里的：下载前的可能比 ZIP 旧（多提示一次、不漏），
                         * 下载后再拉的可能比 ZIP 新（**会漏文件**，对方在下载途中又传了一个）。
                         *
                         * ⚠️ **按侧存**（v0.6.0）：下载的是哪一侧，就记哪一侧的水位。
                         * 方向 A 的导师下 owner 侧、方向 B 的导师下 `mentor` 侧 —— 同一台机器上
                         * 两个方向的水位不能互相顶掉（顶掉的结果是该提示时不提示、或误提示）。
                         * 老服务器没有 `X-Source-Updated-At` → 不写：保持"未知"比写一个错的水位强。
                         */
                        /*
                         * ⚠️ **水位按"实际交付的那一侧"落**（`X-Source`），不是按请求里的 `counterpart`：
                         * 请求值是**相对调用者**的（服务器才知道它解析成哪一侧），拿它当键会让已存的水位
                         * （`owner` / `mentor`）全部失配 —— 后果是所有人都被提示"还没下载过，先下载一次"。
                         * 老服务器没有 `X-Source` 时：请求若本来就是具体侧就用它，`counterpart` 则**不写**
                         * （保持"未知"比写个错键强）。
                         */
                        const servedSide = sourceSide ?? (source === 'counterpart' ? null : source);
                        if (sourceUpdatedAt && servedSide !== null) {
                            deps.syncStore?.set(base, projectId, servedSide, {
                                updatedAt: sourceUpdatedAt,
                                fileCount,
                                downloadedAt: new Date().toISOString(),
                            });
                        }
                        /*
                         * **落身份**（v23）：把"这个工作区属于哪一项研究"记下来，下次下载就能判定。
                         *
                         * 两级都写（研究根已存在时）：
                         *   · 插件注册表 —— 解压**之前**就能判定（下一次打开对话框时立刻有效）；
                         *   · 工作区内标记 `<研究根>/.convfusion/work.json` —— **权威且可移植**：
                         *     工作区被复制、搬到另一台机器后仍然自证身份。
                         * 目标还没有研究根（新工作区）→ 什么都不写：等整合提示词让 agent 建根时一起落
                         * （提示词里带着同一份 JSON，见 `markerJson`）。
                         *
                         * 身份取归档响应头（权威）优先，其次取客户端回传的预检值；两者都没有 → 不写
                         * （保持"未知"比写一个错的强）。
                         */
                        const identityId = authoritative;
                        /*
                         * ⚠️ **只在 `same` 时写**。
                         *
                         * 身份记录的含义是"这个工作区属于哪一项研究"。`other` 时这个工作区里现在还是
                         * **另一项**研究的内容（要等 agent 备份 + 解压之后才换过来），此时写下去等于
                         * 把两项研究认成一项 —— 下一次下载的判定就全错了。`unknown` / `unverifiable`
                         * 同理：还没确认，就不写（由提示词里的 agent 在整合完成后写）。
                         */
                        /*
                         * ⚠️ 拿不到"实际交付的那一侧"（老服务器没有 `X-Source`）时**不写身份**：
                         * 角色只能由那一侧推出来，写错角色比没有更糟（下一个会话会按错角色摆界面）。
                         */
                        if (identityId &&
                            settled.status === 'same' &&
                            settled.layout !== null &&
                            settled.researchRoot &&
                            servedSide !== null) {
                            const identity = makeWorkIdentity({
                                workspaceId: identityId,
                                projectId,
                                serverUrl: base,
                                accountId: (await resolveAccountId(base, apiKey)) ?? '',
                                /*
                                 * 下 `owner` 侧 = 我在别人的研究里当导师（拿的是学生的工作区）；反之亦然。
                                 *
                                 * ⚠️ 用**实际交付的那一侧**（`servedSide`），不是请求值：请求 `counterpart`
                                 * 时具体侧由服务器解析，用请求值（`'counterpart'`）算角色会把方向 B 的导师
                                 * 记成 owner。
                                 */
                                role: servedSide === 'owner' ? 'mentor' : 'owner',
                                // 注册表按路径存 → 记下"这条身份属于当时住在这里的那项研究"
                                ...(researchRootFingerprint(settled.researchRoot)
                                    ? { rootFingerprint: researchRootFingerprint(settled.researchRoot) }
                                    : {}),
                            });
                            try {
                                deps.workIdentity?.set(settled.researchRoot, identity);
                            }
                            catch {
                                /* 记账失败不该让下载失败：文件已经在盘上了 */
                            }
                            writeWorkMarker(settled.researchRoot, identity);
                        }
                        /*
                         * 记一张**待同步便签**：`/research sync @这个.zip` 靠它知道"这是服务器上的哪项研究"。
                         *
                         * 为什么必须在这里记：本机那份研究读得到标识（`.convfusion/work.json`），
                         * 而**下载的这份**只有此刻才知道 —— 它来自归档响应头（`identityId`）。
                         * 查不到便签也不致命：那时同步退化为"先只读盘查、再判断"那一支；
                         * 记账失败更不该让下载失败（ZIP 已经在盘上了）。
                         */
                        try {
                            deps.syncNotes?.put({
                                zipPath: saved.path,
                                remoteWorkspaceId: identityId,
                                projectId,
                                projectTitle: asString(p.projectTitle) || null,
                                serverUrl: base,
                                // 同上：便签存**具体侧**（`counterpart` 是相对的，留着重读时无从解释）
                                source: servedSide ?? 'owner',
                                savedAt: new Date().toISOString(),
                            });
                        }
                        catch {
                            /* 便签只是"更好的判定"，不是下载的一部分 */
                        }
                        progress.received = received;
                        progress.running = false;
                        return {
                            ok: true,
                            value: {
                                dir: target.path,
                                ...saved,
                                // 界面用它组织"整合提示词"（目标研究根 / 身份 / 是不是新建）
                                researchRoot: settled.researchRoot,
                                workspaceStatus: settled.status,
                                /** 布局（提示词在旧布局下要换一套备份说法）。 */
                                workspaceLayout: settled.layout,
                                workspaceId: identityId,
                            },
                        };
                    }
                    catch (e) {
                        part.abort();
                        progress.running = false;
                        return serverFail(e);
                    }
                }
                case 'mentor/downloadProgress': {
                    /*
                     * 下载进度（界面在下载期间按秒问）。
                     *
                     * 只回**这一次下载**的数字：项目对不上就回 0/未在跑 —— 免得把上一次下载的
                     * 字节数当成这一次的。这个端点不做任何网络与磁盘操作，慢链路下也必须秒回。
                     */
                    const projectId = asString(p.projectId);
                    const mine = downloadProgress && downloadProgress.projectId === projectId ? downloadProgress : null;
                    return {
                        ok: true,
                        value: { received: mine?.received ?? 0, running: mine?.running ?? false },
                    };
                }
                default:
                    return fail('unknown-endpoint', `未知端点：${endpoint}`);
            }
        }
        catch (e) {
            return fail('internal', e instanceof Error ? e.message : String(e));
        }
    };
    /* ══════════════════════════════════════════════════════════════════════
     * 上传作业层（v0.7.3 / 协议 34）：`upload/start` · `upload/status` · `upload/cancel`
     *
     * 为什么要作业：一次发布 / 一次回传要几十秒到几分钟（几十 MB）。老路径是**阻塞**的
     * 一次 `post`，界面只能看着"上传中…"，用户既不能取消、关掉页面也不知道结果。
     * 作业化之后：
     *   · `start` **立即返回**（真正的活在后台跑），重复点返回同一个作业；
     *   · `status` 回进度 + 终点结果，界面按秒问；
     *   · `cancel` 中断本地读盘/请求，并 `DELETE` 服务器上的作业（pending 会连暂存一起清掉）。
     *
     * 作业键 = `[服务器, sha256(key), kind, id]`：换服务器 / 换账号 / 换工作都不会认错作业。
     * ══════════════════════════════════════════════════════════════════════ */
    /** 界面递过来的作业定位（`mentor` 用服务器项目 id，`publish` 用本机工作 id）。 */
    const uploadTargetOf = (p) => {
        const kind = asString(p.kind);
        if (kind !== 'mentor' && kind !== 'publish')
            return null;
        const id = asString(kind === 'mentor' ? p.projectId : p.id);
        return id ? { kind, id } : null;
    };
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    return async (endpoint, payload) => {
        if (endpoint !== 'upload/start' && endpoint !== 'upload/status' && endpoint !== 'upload/cancel') {
            return dispatch(endpoint, payload);
        }
        const p = (payload ?? {});
        const target = uploadTargetOf(p);
        if (!target)
            return fail('bad-request', '上传参数缺少类型或研究工作标识。');
        const config = deps.getConfig();
        const apiKey = resolveConvFusionApiKey(config, env());
        if (!apiKey)
            return fail('not-configured', '尚未登录 ConvFusion.com。');
        const base = resolveServerUrl(config, env()).url;
        const scope = JSON.stringify([
            base,
            createHash('sha256').update(apiKey).digest('hex'),
            target.kind,
            target.id,
        ]);
        const intent = asString(p.intent);
        if (endpoint === 'upload/start' && !intent)
            return fail('bad-request', '缺少上传请求标识。');
        let job = uploadJobs.get(scope);
        /*
         * 只有**上一个作业已经结束、且没有残留的远端动作**时，才允许用新的 intent 开新作业。
         * 否则重复点【上传】会各自开一份（同一工作区只能有一个 pending，第二份必然 409）。
         */
        if (endpoint === 'upload/start' &&
            (!job ||
                (job.intent !== intent && job.result && !job.control.cancelRemote && !job.cancellation))) {
            const abort = new AbortController();
            const control = {
                signal: abort.signal,
                finishing: false,
                progress: { doneFiles: 0, totalFiles: 0, sentBytes: 0, totalBytes: 0, running: true },
            };
            const current = { intent, abort, control };
            uploadJobs.set(scope, current);
            job = current;
            void dispatch(target.kind === 'mentor' ? 'mentor/upload' : 'work/publish', payload, control)
                .then((result) => {
                current.result = result;
                // 成功之后不再有"远端可取消的东西"（服务器那边作业已经 completed）
                if (result.ok)
                    current.control.cancelRemote = undefined;
            })
                .finally(() => {
                current.control.progress.running = false;
            });
        }
        /*
         * 本地没有这个作业（宿主重启过 / 换了台机器）：只有 `mentor` 能去问服务器 ——
         * 它的 id 就是服务器项目 id；`publish` 用的是本机工作 id，服务器不认识。
         */
        if (!job && target.kind === 'mentor' && (endpoint === 'upload/status' || endpoint === 'upload/cancel')) {
            try {
                const remote = await workspaceUploadRequest(base, apiKey, target.id, 'GET', '/active', undefined, netOptions(), '查询上传作业');
                if (remote) {
                    if (endpoint === 'upload/cancel') {
                        const cancelled = await workspaceUploadRequest(base, apiKey, target.id, 'DELETE', `/${remote.id}`, undefined, netOptions(), '取消上传作业');
                        // 服务器已经提交的作业不能"取消"—— 必须如实说，不能让用户以为撤销了
                        if (cancelled?.status === 'completed') {
                            return fail('upload-completed', '服务器已提交这次上传，无法取消。');
                        }
                        return { ok: true, value: null };
                    }
                    return {
                        ok: true,
                        value: {
                            progress: {
                                doneFiles: remote.received.length,
                                totalFiles: remote.totalFiles,
                                sentBytes: remote.receivedBytes,
                                totalBytes: remote.totalBytes,
                                running: false,
                            },
                            result: null,
                            cancelling: false,
                            canCancel: true,
                            /** 服务器上有一个**本机没有**的未完成作业（真实存在，不是猜的）。 */
                            orphaned: true,
                        },
                    };
                }
            }
            catch (e) {
                // 旧服务器没有这个路由（404 且无 error.code）→ 当作"没有作业"
                if (!(e instanceof ServerError && e.code === 'not-found'))
                    return serverFail(e);
            }
        }
        if (!job)
            return { ok: true, value: null };
        if (endpoint === 'upload/cancel' && !job.control.finishing && (!job.result || job.control.cancelRemote)) {
            const current = job;
            current.abort.abort(new Error('upload cancelled'));
            if (!current.cancellation) {
                const cleanup = async () => {
                    // 等后台那一路真正收尾（它会自己尽力 `DELETE` 服务器作业，见 transferWorkspace）
                    while (!current.result)
                        await sleep(50);
                    if (current.control.cancelRemote) {
                        try {
                            const remote = await current.control.cancelRemote();
                            if (remote?.status === 'completed')
                                throw new Error('服务器已提交这次上传，无法取消。');
                        }
                        catch (error) {
                            if (!(error instanceof ServerError && error.httpStatus === 404))
                                throw error;
                        }
                    }
                    current.control.cancelRemote = undefined;
                    // 取消 = 停止后续批次；服务器上已暂存的部分会随 `DELETE` 一起清掉
                    current.result = fail('upload-cancelled', '上传已取消（已传部分会被丢弃，需要重新传）。');
                };
                current.cancellation = cleanup()
                    .catch((error) => {
                    current.result = fail('upload-cancel-failed', error instanceof Error ? error.message : String(error));
                })
                    .finally(() => {
                    current.cancellation = undefined;
                });
            }
        }
        return {
            ok: true,
            value: {
                progress: { ...job.control.progress },
                /*
                 * 取消**收尾期间**不把中间结果交出去：abort 会让后台那一路先以 `internal`
                 * （"操作已中止"）结束，界面若先看到它，就会闪一条莫名其妙的错误，
                 * 然后才被 `upload-cancelled` 覆盖。等收尾完再给结果。
                 */
                result: job.cancellation ? null : (job.result ?? null),
                cancelling: Boolean(job.cancellation),
                canCancel: !job.control.finishing && (!job.result || Boolean(job.control.cancelRemote)),
                orphaned: false,
            },
        };
    };
}
function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(payload)),
        'cache-control': 'no-store',
    });
    res.end(payload);
}
/** 从 URL pathname 取出渠道内的端点名（`/dsh-convfusion/a/b` → `a/b`）。 */
export function endpointFromPath(pathname) {
    if (!pathname.startsWith(SETTINGS_ROUTE_PREFIX))
        return undefined;
    const rest = pathname.slice(SETTINGS_ROUTE_PREFIX.length).replace(/^\/+|\/+$/g, '');
    if (!rest || rest.includes('..'))
        return undefined;
    return decodeURIComponent(rest);
}
async function readBody(req, maxBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes)
            throw new Error(`请求体超过 ${maxBytes} 字节上限`);
        chunks.push(Buffer.from(chunk));
    }
    if (total === 0)
        return {};
    const text = Buffer.concat(chunks).toString('utf8');
    const parsed = JSON.parse(text);
    // 信封 `{ payload }`（与客户端约定）；也容忍直接给 payload
    if (parsed && typeof parsed === 'object' && 'payload' in parsed) {
        return parsed.payload;
    }
    return parsed;
}
/**
 * 建立 webServer 路由处理器。
 *
 * 端点表与 {@link createSettingsRpcHandler} 完全一致，只是外面多了一层 HTTP 信封。
 */
export function createSettingsRouteHandler(deps) {
    const dispatch = createSettingsRpcHandler(deps);
    return async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase();
        const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
        const endpoint = endpointFromPath(pathname);
        if (endpoint === undefined) {
            sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '未知路径。' } });
            return;
        }
        // Harness 的信任 / 鉴权栅栏：没有它就是一个本机可写的裸端点。
        // ⚠️ 必须在**任何**分支（含下面的 GET 下载）之前过一遍。
        if (deps.reject) {
            const rejection = deps.reject(req);
            if (rejection !== undefined) {
                sendJson(res, rejection, {
                    ok: false,
                    error: { code: 'rejected', message: rejection === 401 ? '未认证。' : '不受信任的来源。' },
                });
                return;
            }
        }
        if (method !== 'POST') {
            sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '只接受 POST。' } });
            return;
        }
        let payload;
        try {
            payload = await readBody(req, SETTINGS_MAX_BODY_BYTES);
        }
        catch (e) {
            sendJson(res, 400, {
                ok: false,
                error: { code: 'bad-body', message: e instanceof Error ? e.message : String(e) },
            });
            return;
        }
        const result = await dispatch(endpoint, payload);
        // 端点级失败仍是 200（信封里表达），4xx/5xx 只留给传输层问题 —— 客户端据此区分
        sendJson(res, 200, result);
    };
}
//# sourceMappingURL=settings-rpc.js.map