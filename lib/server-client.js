/**
 * ConvFusion.com 客户端（**宿主侧**，Node）
 *
 * ## 为什么必须在宿主侧发请求
 *
 * 两条独立的原因，任意一条都足够：
 *
 * 1. **服务器未开 CORS**（`ConvFusion-server/docs/API.md` §1）。浏览器跨域请求会被
 *    直接拦掉；宿主（Node / `fetch`）不受同源策略约束。
 * 2. **凭据是 `role('secret')`**。API Key 只在宿主内存里出现；一旦让浏览器发这个请求，
 *    Key 就必须进浏览器 —— 那条路已经被否决（见 `config.ts` 的 `redactConfig`）。
 *
 * ## 鉴权事实（不要在这里发明概念）
 *
 * 服务器**没有口令登录 / 会话 / refresh token**。账号是邀请制，唯一凭据是
 * `Authorization: Bearer cf_live_<hex>`：
 *
 * ```text
 * 已有 Key  → GET  /api/v1/auth/me                     验证身份
 * 邀请码注册 → POST /api/v1/auth/invitations/accept     返回一次性明文 API Key
 * ```
 *
 * 因此本模块只做这两件事（外加 URL 归一与错误分类），不做 token 刷新、不做重试风暴。
 *
 * ## 错误分类为什么这么细
 *
 * `INTEGRATION.md` §2 的核心结论是：**不同错误要有不同的用户动作** ——
 * 401 换 Key、403 找管理员、429 等一会儿、网络错误重试。把它们一律压成
 * "登录失败"会让人无从下手，所以每个错误都带一个 `code`，由界面翻成中文动作。
 */
import { defaultServerUrl } from './config.js';
import { serverAddressKey } from './server-env.js';
import { normalizeWorkspaceId } from './research/work-identity.js';
/** 服务器 API 前缀（`ConvFusion-server/app/core/config.py` 的 `API_PREFIX`）。 */
export const SERVER_API_PREFIX = '/api/v1';
/** 单次请求超时（毫秒）。服务器不可达时必须**很快**给出可显示的失败。 */
export const SERVER_TIMEOUT_MS = 8000;
/** 两个方向的显式清单（界面按它遍历"这个工作区在两个方向上的发布状态"）。 */
export const PROJECT_DIRECTIONS = ['SEEK_MENTOR', 'SEEK_STUDENT'];
/** 解析方向字段；缺失 / 取值不在枚举里 → `SEEK_MENTOR`（旧服务器 = 今天的行为）。 */
export function parseDirection(raw) {
    return asString(raw) === 'SEEK_STUDENT' ? 'SEEK_STUDENT' : 'SEEK_MENTOR';
}
/** 带分类的服务器错误。`message` **已经是可直接展示的中文**。 */
export class ServerError extends Error {
    code;
    /** HTTP 状态码（网络层失败时缺省）。 */
    httpStatus;
    /** 服务器自己的 `error.code`（如 `API_KEY_REVOKED`），仅用于诊断。 */
    serverCode;
    /** 429 的 `details.retry_after_seconds`。 */
    retryAfterSeconds;
    /** 402 的 `details.required`（本次需要多少 Token）。 */
    requiredTokens;
    /** 402 的 `details.available`（当前可用多少 Token）。 */
    availableTokens;
    /**
     * 402（**资金池专属**路径）的 `details.funded`：资金池当前有多少。
     *
     * 它出现就说明这次失败是"赠送额度不能付给导师"，而不是"一分钱都没有"——
     * 界面据此说清话（并提示找管理员发放），而不是笼统说余额不足。
     */
    fundedTokens;
    /** 402（资金池专属路径）的 `details.grant`：同一次失败里赠送额度有多少。 */
    grantTokens;
    /** 409 STATE_VERSION_CONFLICT 的 `details.current_version`（重基时用它）。 */
    currentVersion;
    constructor(code, message, extra = {}) {
        super(message);
        this.name = 'ServerError';
        this.code = code;
        this.httpStatus = extra.httpStatus;
        this.serverCode = extra.serverCode;
        this.retryAfterSeconds = extra.retryAfterSeconds;
        this.requiredTokens = extra.requiredTokens;
        this.availableTokens = extra.availableTokens;
        this.fundedTokens = extra.fundedTokens;
        this.grantTokens = extra.grantTokens;
        this.currentVersion = extra.currentVersion;
    }
}
/* ════════════════════════════════════════════════════════════════════════
 * 地址归一
 * ════════════════════════════════════════════════════════════════════════ */
/**
 * 归一服务器地址。
 *
 * 用户会从各种地方复制地址（浏览器地址栏、`/docs` 页、`INTEGRATION.md`），
 * 所以这里把它们都收成同一个形态 —— **不含** `/api/v1`：
 *
 * ```text
 * http://localhost:8000/          → http://localhost:8000
 * http://localhost:8000/api       → http://localhost:8000     ← 任务书里给的就是这个
 * http://localhost:8000/api/v1    → http://localhost:8000
 * http://localhost:8000/docs#/    → http://localhost:8000
 * ```
 *
 * ⚠️ 空地址回落到**当前环境**的默认地址（开发 localhost / 生产 convfusion.apibrowser.com:4747），
 * 不是某个写死的地址 —— 见 `server-env.ts`。
 *
 * @throws {ServerError} `bad-url` —— 不是 http(s) 地址，或首尾有空白之外的问题
 */
export function normalizeBaseUrl(raw) {
    const trimmed = (raw ?? '').trim();
    if (!trimmed)
        return defaultServerUrl();
    let url;
    try {
        url = new URL(trimmed);
    }
    catch {
        throw new ServerError('bad-url', `服务器地址不是合法 URL：${trimmed}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new ServerError('bad-url', `服务器地址必须以 http:// 或 https:// 开头：${trimmed}`);
    }
    // 归一规则（丢文档页/前缀）集中在 `serverAddressKey` —— 配置解析（判断"当前地址是
    // 哪个预设"）也要用同一套，否则同一个服务器在两处会算出不同字符串，凭据就发错地方了。
    return serverAddressKey(trimmed);
}
function apiBase(base) {
    return `${normalizeBaseUrl(base)}${SERVER_API_PREFIX}`;
}
/** 拼一个 API 路径（`/auth/me` → `http://host/api/v1/auth/me`）。 */
export function apiUrl(base, path) {
    const suffix = path.startsWith('/') ? path : `/${path}`;
    return `${normalizeBaseUrl(base)}${SERVER_API_PREFIX}${suffix}`;
}
/**
 * 归一用户粘贴的 API Key。
 *
 * 容忍 `Bearer ` 前缀与首尾空白（从 `.env` / 文档里复制时的常见形态），
 * 不做格式硬校验 —— 格式合法性由**服务器**裁决，我们只拦明显为空的情况。
 */
export function normalizeApiKey(raw) {
    return (raw ?? '')
        .trim()
        .replace(/^Bearer\s+/i, '')
        .trim();
}
/**
 * `?source=` 查询串：**只有 `owner` 省略**（那是服务器的默认），其余显式发。
 *
 * ⚠️ **`counterpart` 必须真的发出去**（v0.6.8 的 bug 就是它被这里静默吞掉）：
 * 省略等于回落到 `owner`，而 `owner` 是**按位置**命名（项目所有者那一侧），
 * 不是"对方那一侧" —— 方向 B（导师出题、导师是 owner）里两者正好相反，
 * 于是学生/导师点【下载】拿回来的是**自己写的那一侧**（一个完全正常的 200，
 * 看起来像"下载到了老文件"）。
 *
 * 服务器文档 `API.md` §13.7：`counterpart` = **相对调用者**的对方那一侧
 * （owner 问 → `mentor` 侧；非 owner 问 → `owner` 侧），响应头 `X-Source`
 * 报出**实际交付**的那一侧（已解析成 `owner` / `mentor`）。
 *
 * 为什么不写 `?source=owner`：旧服务器（v0.5.3 时代）还没有这个参数，多带一个它不认识的
 * 查询参数会被忽略 —— 而**导师那一侧**在旧服务器上恰好就是"唯一的那个文件空间"，
 * 所以显式 `?source=mentor` 被忽略后读到的正是导师上传的文件，增量比对照旧正确。
 * 不认 `counterpart` 的服务器会直接 422（`API.md` §13.7 明确："下载直接失败，不会静默下错侧"）。
 */
function sourceQuery(source) {
    // 省略 = 服务器默认（owner）。⚠️ `counterpart` 绝不能被吞掉（见上）
    return source === undefined || source === 'owner' ? '' : `?source=${source}`;
}
/**
 * 正文"卡死"判据：连续这么久**一个字节都没有**才算断，而不是给整段设总时长。
 *
 * 为什么不是总时长上限：这条链路的实测速率 ~118 KB/s，一个十几 MB 的工作区快照
 * 本来就要一两分钟 —— 用总时长卡会把"慢"误判成"死"。而 30 秒没有任何数据，
 * 在任何链路上都只能是断了。
 */
export const STALL_TIMEOUT_MS = 30_000;
function errorBodyMessage(body) {
    if (!body || typeof body !== 'object')
        return {};
    const error = body.error;
    if (!error || typeof error !== 'object')
        return {};
    const e = error;
    const details = (e.details && typeof e.details === 'object' ? e.details : {});
    const retry = details.retry_after_seconds;
    return {
        ...(typeof e.code === 'string' ? { serverCode: e.code } : {}),
        ...(typeof e.message === 'string' ? { message: e.message } : {}),
        ...(typeof retry === 'number' ? { retryAfterSeconds: retry } : {}),
    };
}
/** 统一错误契约里的 `error.details`（402 的 required / available 就在这里）。 */
function errorBodyDetails(body) {
    if (!body || typeof body !== 'object')
        return {};
    const error = body.error;
    if (!error || typeof error !== 'object')
        return {};
    const details = error.details;
    return details && typeof details === 'object' ? details : {};
}
/**
 * 把 HTTP 失败翻成带**动作**的错误。
 *
 * 依据：`ConvFusion-server/docs/API.md` §2.4 / §3.2 的错误码表。
 */
function mapHttpError(status, body) {
    const { serverCode, message, retryAfterSeconds } = errorBodyMessage(body);
    const where = (fallback) => (message ? `${fallback}（服务器：${message}）` : fallback);
    const withCode = { httpStatus: status, ...(serverCode ? { serverCode } : {}) };
    if (status === 401) {
        return new ServerError('invalid-key', serverCode === 'API_KEY_REVOKED'
            ? '这个 API Key 已被撤销，请换一份有效的 Key。'
            : where('API Key 无效或不存在，请核对后重试。'), withCode);
    }
    if (status === 402) {
        // ⚠️ 402 **不是**暂时性故障，它是"余额不足"这一业务事实：既不要自动重试，
        // 也不要把 Idempotency-Key 丢掉 —— 拿到 Token 后用**同一个 Key** 重试即可，
        // 服务端会回放上次的结果，不会重复扣费（见 INTEGRATION.md §5）。
        const details = errorBodyDetails(body);
        const required = typeof details.required === 'number' ? details.required : undefined;
        const available = typeof details.available === 'number' ? details.available : undefined;
        // 服务器只在**资金池专属**的扣费路径（付给导师 / 提现）给出 funded + grant，
        // 由此可以分辨两种 402："钱不够"与"有赠送额度但那一池不能付给导师"。
        const funded = typeof details.funded === 'number' ? details.funded : undefined;
        const grant = typeof details.grant === 'number' ? details.grant : undefined;
        const balance = required === undefined || available === undefined
            ? 'Token 余额不足。'
            : funded === undefined
                ? `Token 余额不足：本次需要 ${required} 个，当前可用 ${available} 个。`
                : // 赠送额度**只在服务器真给了这个数**时才提（拿不到就不编一个 0 出来）
                    `资金池不足：本次需要 ${required} 个，资金池可用 ${funded} 个（` +
                        (grant === undefined ? '' : `另有赠送额度 ${grant} 个，`) +
                        '赠送额度不能付给导师、也不能提现）。';
        return new ServerError('insufficient-tokens', 
        // ⚠️ 不要在这条**用户可见**的文案里写 markdown（`**` 会原样显示成星号）。
        // 自助付费尚未开通（见 community.token.renewHint）→ 唯一动作是找管理员发放，
        // 这句话必须出现在**错误本身**里，界面直接展示 message 时也不会漏掉动作。
        `${balance}测试阶段请联系管理员发放 Token；` +
            '拿到后重试即可，不会重复扣费。', {
            ...withCode,
            ...(required === undefined ? {} : { requiredTokens: required }),
            ...(available === undefined ? {} : { availableTokens: available }),
            ...(funded === undefined ? {} : { fundedTokens: funded }),
            ...(grant === undefined ? {} : { grantTokens: grant }),
        });
    }
    if (status === 403) {
        if (serverCode === 'FULL_STATE_ACCESS_REQUIRED') {
            return new ServerError('no-relationship', '完整研究状态需要有效的导师关系；当前账号与该研究还没有关系。', withCode);
        }
        /*
         * 导师越界写（非 review/ 路径）：**只有旧服务器会这样**。
         *
         * 现在的服务器对有效研究关系的另一方**不限制路径**（任意相对路径，
         * 落 `mentor` 侧，见 `ConvFusion-server` `docs/API.md` §13.1），这个错误码
         * 只剩"这台服务器还是旧版本"这一种含义 —— 所以文案要说"升级服务器"，
         * 不要把它讲成一条仍然生效的规则。
         * ⚠️ 必须排在 account-inactive 兜底之前 —— 否则会被误报成"账号被停用"。
         */
        if (serverCode === 'FILE_PATH_RESERVED') {
            return new ServerError('path-reserved', `这台服务器还是旧版本：只允许导师写 ${MENTOR_REVIEW_PREFIX}/ 目录下的文件。升级服务器后导师可以写任意路径（落在导师那一侧，与学生那一份同名并存）。`, { ...withCode, serverCode });
        }
        return new ServerError('account-inactive', where('账号未激活或被停用，请联系 ConvFusion.com 管理员。'), withCode);
    }
    if (status === 404) {
        // 私有项目对非 owner 会**伪装成不存在**（不泄漏存在性），所以文案不能断言"不存在"
        return new ServerError('not-found', '这项研究工作不存在，或尚未公开、对你不可见。', withCode);
    }
    if (status === 429) {
        const wait = retryAfterSeconds ?? 0;
        const hint = wait >= 60 ? `请约 ${Math.ceil(wait / 60)} 分钟后再试。` : wait > 0 ? `请 ${wait} 秒后再试。` : '请稍后再试。';
        return new ServerError('rate-limited', `请求过于频繁。${hint}`, {
            ...withCode,
            ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        });
    }
    if (status === 409) {
        if (serverCode === 'INVITATION_USED') {
            return new ServerError('invitation-used', '这个邀请码已经被使用过了；如果你已经注册，请改用 API Key 登录。', {
                ...withCode,
                serverCode,
            });
        }
        if (serverCode === 'CONFLICT') {
            return new ServerError('email-taken', '这个邮箱已经注册过了；请改用 API Key 登录。', {
                ...withCode,
                serverCode,
            });
        }
        if (serverCode === 'STATE_VERSION_CONFLICT') {
            const details = errorBodyDetails(body);
            const current = typeof details.current_version === 'number' ? details.current_version : undefined;
            return new ServerError('version-conflict', '研究状态已被更新（版本冲突）。请基于最新版本重试。', { ...withCode, ...(current === undefined ? {} : { currentVersion: current }) });
        }
        if (serverCode === 'IDEMPOTENCY_KEY_REUSED') {
            return new ServerError('idempotency-reused', '同一个请求标识被用于了不同的内容（客户端问题）。请重新发起这次查看。', withCode);
        }
        // 指导提案的状态在操作期间变了：不是输入错误，而是"别人已经动过了"。
        // 单独分类，界面才能做出正确动作（刷新列表），而不是让用户去改表单。
        if (serverCode === 'PROPOSAL_INVALID_STATE') {
            return new ServerError('proposal-state', '这条指导申请已经不在可接受的状态了（可能已被处理、或已过期）。列表已刷新。', { ...withCode, serverCode });
        }
        if (serverCode === 'PROJECT_ALREADY_HAS_ACTIVE_MENTORSHIP') {
            return new ServerError('proposal-state', '这个项目已经有生效的指导关系了。请刷新列表。', { ...withCode, serverCode });
        }
        /*
         * 分阶段上传（v0.7.3 / 协议 34）的四个 409。
         *
         * 为什么要分开：它们的**正确动作完全不同** —— 有别的作业在跑就不该再开新的（该去取消或等），
         * 作业过期要换新 id，缺文件要补传，id 撞车要换 id。全都并成"版本冲突/参数错"，
         * 界面就只能让用户"重试"，而重试是错的。
         */
        if (serverCode === 'UPLOAD_IN_PROGRESS') {
            return new ServerError('upload-in-progress', '这项研究已经有一个未完成的上传任务；请等它结束或先取消它。', { ...withCode, serverCode });
        }
        if (serverCode === 'UPLOAD_CLOSED') {
            return new ServerError('upload-closed', '这次上传已过期或被取消了，需要重新开始。', {
                ...withCode,
                serverCode,
            });
        }
        if (serverCode === 'UPLOAD_INCOMPLETE') {
            return new ServerError('upload-incomplete', '还有文件没有传到服务器，暂时不能提交。', {
                ...withCode,
                serverCode,
            });
        }
        if (serverCode === 'UPLOAD_ID_REUSED') {
            return new ServerError('upload-id-reused', '这次上传的文件清单变了，需要重新开始。', {
                ...withCode,
                serverCode,
            });
        }
        if (serverCode === 'PROJECT_CREATION_RETIRED') {
            return new ServerError('project-creation-retired', '这个发布标识对应的项目已被删除。', {
                ...withCode,
                serverCode,
            });
        }
    }
    if (status === 400 || status === 422) {
        if (serverCode === 'INVALID_INVITATION' || serverCode === 'INVITATION_EXPIRED') {
            return new ServerError('invalid-invitation', serverCode === 'INVITATION_EXPIRED'
                ? '邀请码已过期，请向管理员索取新的邀请码。'
                : where('邀请码无效，或与填写的邮箱不匹配。'), { ...withCode, serverCode });
        }
        return new ServerError('bad-request', where('请求被服务器拒绝，请检查填写的内容。'), withCode);
    }
    if (status >= 500) {
        return new ServerError('server-error', where('服务器内部错误，请稍后重试。'), withCode);
    }
    return new ServerError('bad-request', where(`请求失败（HTTP ${status}）。`), withCode);
}
/** 一次 JSON 请求：统一超时、统一错误映射。**不重试**（鉴权调用重试没有意义）。 */
async function requestJson(base, path, init, options, label) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
        throw new ServerError('unreachable', '当前运行环境没有可用的 fetch。');
    }
    options.signal?.throwIfAborted();
    const controller = new AbortController();
    // 外部信号（取消上传）→ 本地 controller：超时与取消共用同一条中断路径
    const abortFromCaller = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timeoutMs = options.timeoutMs ?? SERVER_TIMEOUT_MS;
    const url = apiUrl(base, path);
    // ⚠️ 只 `abort()` 是不够的：abort 依赖传输层**真的**尊重 signal。所以同时 **race**
    // 一个超时 promise —— 即使底层请求永不 settle（网络栈卡住、假 fetch），调用方也一定
    // 会拿到一个可显示的失败，而不是永远转圈。这条教训在客户端加载器里已经吃过一次
    // （见 `src/client/settings.tsx` 的 `loadSettingsState`）。
    const timeoutError = new ServerError('unreachable', `连接 ${base} 超时（${Math.round(timeoutMs / 1000)} 秒无响应）。请确认服务器已启动、地址与端口正确。`);
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(timeoutError);
        }, timeoutMs);
    });
    let res;
    try {
        res = await Promise.race([
            fetchImpl(url, {
                method: init.method,
                headers: {
                    accept: 'application/json',
                    // `FormData` 由运行时自己带 boundary —— 手写 content-type 会把 boundary 写坏
                    ...(init.body === undefined || init.body instanceof FormData
                        ? {}
                        : { 'content-type': 'application/json' }),
                    ...(init.apiKey ? { authorization: `Bearer ${init.apiKey}` } : {}),
                    // 幂等键：**同一次业务意图**重试必须复用（402 后充值再试就靠它不重复扣费）
                    ...(init.idempotencyKey ? { 'idempotency-key': init.idempotencyKey } : {}),
                    // 这项工作是谁：服务器据此拒绝"往别人的项目里写"（老服务器忽略该头）
                    ...(options.workspaceId ? { 'x-workspace-id': options.workspaceId } : {}),
                },
                ...(init.body === undefined
                    ? {}
                    : { body: init.body instanceof FormData ? init.body : JSON.stringify(init.body) }),
                signal: controller.signal,
            }),
            timeout,
        ]);
    }
    catch (e) {
        // 外部取消优先于"连不上"：取消不是故障，别把用户的操作报成网络错误
        options.signal?.throwIfAborted();
        if (e instanceof ServerError)
            throw e; // 超时（上面那个 race 的拒绝）
        throw new ServerError('unreachable', `无法连接 ${base}：${e instanceof Error ? e.message : String(e)}。请确认服务器已启动。`);
    }
    finally {
        options.signal?.removeEventListener('abort', abortFromCaller);
        if (timer !== undefined)
            clearTimeout(timer);
    }
    let body;
    try {
        body = await res.json();
    }
    catch {
        body = undefined;
    }
    if (!res.ok) {
        /*
         * 自检用的诊断（`CF_NET_DEBUG=1` 才输出）：把"哪个请求失败、服务器给了什么码"
         * 打出来。错误对象里只有映射后的 code+文案，没有路径 —— 排查 403/409 时
         * 光看文案无法判断是哪一条调用（2026-10 查写守卫/下载权限时踩过）。
         */
        if (process.env.CF_NET_DEBUG) {
            const code = body?.error?.code;
            console.error('[net] %s %s → %d %s', init.method, path, res.status, String(code ?? ''));
        }
        throw mapHttpError(res.status, body);
    }
    if (body === undefined) {
        throw new ServerError('bad-response', `${label}：服务器返回的不是 JSON。`);
    }
    return body;
}
/**
 * **只问"这台服务器活着吗"**：`GET /api/v1/health`（存活探针，无需身份）。
 *
 * ⚠️ **一个字节的凭据都不带**。设置页用它给两个快捷按钮上色（通了=绿），而"服务器是否可达"
 * 本来就不需要身份；带 Key 就等于把凭据发到（用户可能手输的）任意地址上，那是白送。
 * 服务器那边 `/api/v1/health` 是公开探针（代理与 live 验证脚本都用它），所以这条路可行。
 *
 * 失败一律抛 {@link ServerError}，理由（超时 / 拒绝 / 4xx）由调用方决定怎么显示。
 */
export async function probeServerHealth(base, options = {}) {
    await requestJson(base, '/health', { method: 'GET' }, options, '服务器连通性检查');
}
/**
 * **研究决策辅助（DCRM）**：`POST /api/v1/decision-model/assist`。
 *
 * ## 为什么由服务器代理
 *
 * DCRM 的上游地址与网关密钥**只在服务端**（`ConvFusion-server/docs/DCRM.md`）：
 * 插件拿到的只是一份服务端返回的候选概率。所以这里没有"模型地址""模型 Key"任何参数，
 * 也不允许调用方指定 —— 那会变成一把可以拿去乱花的凭据。
 *
 * ## 超时为什么不用默认的 {@link SERVER_TIMEOUT_MS}
 *
 * 服务端自身对上游设了 `DCRM_TIMEOUT_SECONDS=10`，再叠上 tokenizer 与网络往返；
 * 8 秒会比服务端先放弃，于是明明还能成功的一次咨询被我们记成"服务不可用"。
 * 这里给 15 秒，并**额外 race 一个超时 promise**：DSH 的 `requestJson` 已经这么做了，
 * 但那条路径依赖 `server-client` 内部实现；assist 是**独立入口**，必须自己兜住
 * "响应头回来了、JSON 体卡住"这种半开连接（codex 侧踩过同样的坑）。
 *
 * 失败一律抛 {@link ServerError}；上层 `decision-assist.ts` 会把它统一折成
 * `status:'skipped', reason:'service_unavailable'`，**不重试、不把服务器原文透给模型**。
 */
export async function fetchDecisionAssist(base, apiKey, body, options = {}) {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const controller = new AbortController();
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
        throw new ServerError('unreachable', '当前运行环境没有可用的 fetch。');
    }
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new ServerError('unreachable', '决策辅助超时。'));
        }, timeoutMs);
    });
    try {
        return await Promise.race([
            requestJson(base, '/decision-model/assist', { method: 'POST', apiKey, body }, {
                ...options,
                timeoutMs,
                fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: controller.signal }),
            }, '决策辅助'),
            timeout,
        ]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/* ════════════════════════════════════════════════════════════════════════
 * 两个业务动作
 * ════════════════════════════════════════════════════════════════════════ */
function asString(v) {
    return typeof v === 'string' ? v : '';
}
/** 解析 `GET /auth/me` 的响应。 */
function parseAccount(body) {
    if (!body || typeof body !== 'object') {
        throw new ServerError('bad-response', '账号信息格式不正确（不是对象）。');
    }
    const b = body;
    const id = asString(b.id);
    const email = asString(b.email);
    if (!id || !email) {
        throw new ServerError('bad-response', '账号信息缺少 id / email 字段。');
    }
    return {
        id,
        email,
        displayName: asString(b.display_name) || email.split('@')[0] || email,
        status: asString(b.status) || 'ACTIVE',
        roles: Array.isArray(b.roles) ? b.roles.filter((r) => typeof r === 'string') : [],
    };
}
/**
 * 用一份 API Key 做身份自检（连通性 + Key 有效性 + 账号状态 + 角色）。
 *
 * 对应 `INTEGRATION.md` §3 ①：「建议作为插件启动时的第一个调用」。
 *
 * @throws {ServerError} `invalid-key` / `account-inactive` / `unreachable` / …
 */
export async function fetchAccount(base, apiKey, options = {}) {
    const key = normalizeApiKey(apiKey);
    if (!key)
        throw new ServerError('bad-request', 'API Key 不能为空。');
    const body = await requestJson(base, '/auth/me', { method: 'GET', apiKey: key }, options, '身份验证');
    return parseAccount(body);
}
/**
 * 凭邀请码注册：创建用户并**直接得到一份 API Key**（服务器只在这一次返回明文）。
 *
 * 注册成功后立刻用新 Key 做一次 `/auth/me`，因为
 * `POST /auth/invitations/accept` 的响应里**没有** `roles` —— 而角色决定
 * 界面上能做什么（`RESEARCHER` / `MENTOR` / `ADMIN`）。多一次调用换取完整身份，值。
 *
 * @throws {ServerError} `invalid-invitation` / `invitation-used` / `email-taken` / …
 */
export async function acceptInvitation(base, input, options = {}) {
    const invitationCode = input.invitationCode.trim();
    const email = input.email.trim();
    const displayName = input.displayName.trim();
    if (!invitationCode)
        throw new ServerError('bad-request', '邀请码不能为空。');
    if (!email)
        throw new ServerError('bad-request', '邮箱不能为空。');
    if (!displayName)
        throw new ServerError('bad-request', '显示名不能为空。');
    const body = await requestJson(base, '/auth/invitations/accept', {
        method: 'POST',
        body: { invitation_code: invitationCode, email, display_name: displayName },
    }, options, '邀请码注册');
    const b = (body ?? {});
    const apiKey = normalizeApiKey(asString(b.api_key));
    if (!apiKey) {
        throw new ServerError('bad-response', '注册成功但服务器没有返回 API Key；请用 API Key 登录重试。');
    }
    const account = await fetchAccount(base, apiKey, options);
    return { account, apiKey };
}
/**
 * 读 Token 余额（免费接口，不消耗 Token）。
 *
 * @throws {ServerError} `invalid-key` / `unreachable` / …
 */
export async function fetchTokenBalance(base, apiKey, options = {}) {
    const key = requireKey(apiKey);
    const body = await requestJson(base, '/tokens', { method: 'GET', apiKey: key }, options, 'Token 余额');
    const b = asObject(body, 'Token 余额');
    const available = asNumber(b.available_balance);
    const frozen = asNumber(b.frozen_balance);
    return {
        available,
        frozen,
        // 服务器会给 total；真缺了就自己加，但服务器给的值优先
        total: b.total_balance === undefined ? available + frozen : asNumber(b.total_balance),
        // ⚠️ 两池是**三态**：缺字段读作 null（旧服务器不分开说），不能读成 0 ——
        // 读成 0 会让界面把"能付导师"说成 0，把一个好好的账号拦在【接受】外面。
        grant: optionalNumber(b.grant_balance),
        funded: optionalNumber(b.funded_balance),
    };
}
/** 解析一条续费申请（snake_case → camelCase）。 */
function parseRechargeRequest(raw) {
    const b = asObject(raw, '续费申请');
    const id = asString(b.id);
    if (!id)
        throw new ServerError('bad-response', '续费申请缺少 id 字段。');
    return {
        id,
        amount: asNumber(b.amount),
        reason: asString(b.reason) || null,
        status: (asString(b.status) || 'PENDING'),
        note: asString(b.note) || null,
        reviewedBy: asString(b.reviewed_by) || null,
        reviewedAt: asString(b.reviewed_at) || null,
        grantTxId: asString(b.grant_tx_id) || null,
        createdAt: asString(b.created_at),
        updatedAt: asString(b.updated_at),
    };
}
/**
 * 提交续费申请（`POST /api/v1/tokens/recharge-requests`）。
 *
 * 只记录意向，**不改余额** —— 真正发 Token 要等管理员批准。服务器 `submit` **不幂等**
 * （每次 POST 都新增一条 `PENDING`），所以防重复申请要靠调用方先 `fetchRechargeRequests`
 * 看有没有还没处理的，而不是靠重试。
 *
 * @throws {ServerError} `bad-request`（amount 非正整数）/ `invalid-key` / `unreachable` / …
 */
export async function submitRechargeRequest(base, apiKey, input, options = {}) {
    const key = requireKey(apiKey);
    const amount = input.amount;
    if (!Number.isInteger(amount) || amount <= 0) {
        throw new ServerError('bad-request', '申请数量必须是正整数。');
    }
    const reason = (input.reason ?? '').trim();
    const body = await requestJson(base, '/tokens/recharge-requests', {
        method: 'POST',
        apiKey: key,
        body: { amount, ...(reason ? { reason } : {}) },
    }, options, '提交续费申请');
    return parseRechargeRequest(body);
}
/**
 * 查看自己的续费申请记录（`GET /api/v1/tokens/recharge-requests`）。
 *
 * 只返回**本人**的申请（服务器按当前凭据的 user_id 过滤）。界面用它判断"是否已有一条
 * 待处理的申请"，从而阻止用户连点出多条 `PENDING`。
 *
 * @throws {ServerError} `invalid-key` / `unreachable` / …
 */
export async function fetchRechargeRequests(base, apiKey, options = {}) {
    const key = requireKey(apiKey);
    const body = await requestJson(base, '/tokens/recharge-requests', { method: 'GET', apiKey: key }, options, '续费申请记录');
    const b = asObject(body, '续费申请记录');
    const items = b.items;
    if (!Array.isArray(items)) {
        throw new ServerError('bad-response', '续费申请记录缺少 items 字段。');
    }
    return items.map(parseRechargeRequest);
}
/** 读用量与配额。**失败时返回 null**（调用方按"未知"展示，不阻塞发布）。 */
export async function fetchUsage(base, apiKey, options = {}) {
    const key = requireKey(apiKey);
    try {
        const body = await requestJson(base, '/usage', { method: 'GET', apiKey: key }, options, '用量与配额');
        const root = asObject(body, '用量与配额');
        const projects = asObject(root.projects, '项目用量');
        const storage = asObject(root.storage, '存储用量');
        return {
            nextPublishCost: asNumber(projects.next_publish_cost, 0),
            paidProjects: asNumber(projects.paid_alive, 0),
            tier: asNumber(projects.tier, 1),
            // 阶梯解释（0 = 旧服务器不返回）：计费只认 `next_publish_cost`，这个只给界面说明用
            projectsPerTier: asNumber(projects.projects_per_tier, 0),
            storage: {
                usedBytes: asNumber(storage.used_bytes, 0),
                capacityBytes: asNumber(storage.capacity_bytes, 0),
                availableBytes: asNumber(storage.available_bytes, 0),
                bytesPerToken: asNumber(storage.bytes_per_token, 0),
            },
        };
    }
    catch {
        return null;
    }
}
/**
 * **购买存储空间**（`POST /tokens/storage/purchase`）。
 *
 * 一次性买断（服务器 `STORAGE_BYTES_PER_TOKEN` = 1 GiB / Token，可按部署调整），
 * 幂等靠 `Idempotency-Key`：**同一次购买意图的重试必须复用同一个键**，否则会买两笔。
 *
 * 回执三个数一个都不能少：`purchased_gb`（**买的是几 GB**，与请求比对）、
 * `capacity_bytes`（**买完后的总容量**，不是增量）、`cost`（实际扣了多少 Token）。
 * 少一个就不许界面往"已购买"改 —— 宁可报 `bad-response`，也不要显示一个编出来的容量。
 *
 * @param gb 要增加的容量（GB，正整数）
 * @param intentKey 幂等键（一次购买意图一个）
 */
export async function purchaseStorage(base, apiKey, gb, intentKey, options = {}) {
    const body = await requestJson(base, '/tokens/storage/purchase', { method: 'POST', apiKey: requireKey(apiKey), body: { gb }, idempotencyKey: intentKey }, options, '购买存储空间');
    const root = asObject(body, '存储购买结果');
    const purchasedGb = asNumber(root.purchased_gb, -1);
    const capacityBytes = asNumber(root.capacity_bytes, -1);
    const cost = asNumber(root.cost, -1);
    if (purchasedGb !== gb ||
        !Number.isSafeInteger(capacityBytes) ||
        capacityBytes <= 0 ||
        !Number.isSafeInteger(cost) ||
        cost <= 0) {
        throw new ServerError('bad-response', '服务器返回的存储购买回执不完整。');
    }
    return { purchasedGb, capacityBytes, cost };
}
/**
 * **挂牌价参考**（`GET /mentorship/price-guide`）。
 *
 * 出题（`SEEK_STUDENT`）的导师用它决定自己开多少；数字**全部由服务器定价配置算出**
 * （`PaperPriceCalculator`），客户端不自带价目表 —— 写死价目的界面在平台调价那天会
 * **撒谎**，而且是没人会立刻发现的那种（服务器文档 `payment-system.md` §3.2.6）。
 *
 * 失败（旧服务器 404 / 网络抖动 / 后端降级）→ **返回 `null`**：界面退化成"直接填价格"，
 * 而不是让整个发布对话框打不开 —— 标价是**可选**信息，不该挡住发布。
 */
export async function fetchPriceGuide(base, apiKey, options = {}) {
    try {
        const key = requireKey(apiKey);
        const body = await requestJson(base, '/mentorship/price-guide', { method: 'GET', apiKey: key }, options, '价目参考');
        const root = asObject(body, '价目参考');
        const tiers = [];
        const rawTiers = Array.isArray(root.tiers) ? root.tiers : [];
        for (const raw of rawTiers) {
            const t = asObject(raw, '价目档位');
            const tokens = Math.trunc(asNumber(t.tokens, 0));
            const label = asString(t.label);
            if (tokens < 1 || !label)
                continue;
            tiers.push({
                jcrLevel: Math.trunc(asNumber(t.jcr_level, 0)),
                ccfLevel: asString(t.ccf_level) || null,
                label,
                tokens,
            });
        }
        return {
            // 硬下限由服务器给（当前 1），这里不写死：平台若调整，界面跟着走
            minAllowed: Math.max(1, Math.trunc(asNumber(root.min_allowed, 1))),
            recommendedMin: Math.trunc(asNumber(root.recommended_min, 0)),
            recommendedMax: Math.trunc(asNumber(root.recommended_max, 0)),
            tokenValueFen: Math.trunc(asNumber(root.token_value_fen, 0)),
            tiers,
        };
    }
    catch {
        return null;
    }
}
/** 把一个相对路径规范化成"服务器将来会原样存下来"的形状（仅用于拼上传路径）。 */
function joinRelativePath(prefix, name) {
    const clean = name.replace(/^[./\\]+/, '').replace(/\\/g, '/');
    return prefix ? `${prefix}/${clean}` : clean;
}
/**
 * 往项目文件空间传一组文件（**共用底层**）。
 *
 * 抽出来的理由：发布（传自己的研究附件）与指导闭环（导师传指导产物）用的是
 * 同一个端点、同一套 multipart 形状与错误映射，抄两遍必然漂移。
 */
async function postProjectFiles(base, apiKey, projectId, files, options, timeoutMessage) {
    const { stateVersion, fetchImpl: fetchOption, timeoutMs, workspaceId } = options;
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 projectId。');
    if (files.length === 0)
        return [];
    const fetchImpl = fetchOption ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        throw new ServerError('unreachable', '当前运行环境没有可用的 fetch。');
    const form = new FormData();
    for (const f of files) {
        const name = f.relPath.slice(f.relPath.lastIndexOf('/') + 1);
        // ⚠️ 必须转成 `ArrayBuffer`：`Buffer`/`Uint8Array<ArrayBufferLike>` 在 TS 里
        // 不能直接当 `BlobPart`（`SharedArrayBuffer` 的可能性），运行期也会被拒。
        const view = f.bytes;
        const buf = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
        form.append('files', new Blob([buf]), name);
        form.append('relative_paths', f.relPath);
    }
    if (stateVersion !== undefined)
        form.append('state_version', String(stateVersion));
    const timeout = timeoutMs ?? SERVER_TIMEOUT_MS;
    const controller = new AbortController();
    let timer;
    const timeoutPromise = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new ServerError('unreachable', `${timeoutMessage}到 ${base} 超时（${Math.round(timeout / 1000)} 秒）。`));
        }, timeout);
    });
    let res;
    try {
        res = await Promise.race([
            fetchImpl(`${apiBase(base)}/projects/${encodeURIComponent(id)}/files`, {
                method: 'POST',
                // ⚠️ 不设 content-type：multipart 的 boundary 由运行时生成
                headers: {
                    authorization: `Bearer ${key}`,
                    // 这项工作是谁：与 JSON 写请求同一个头（服务器据此拒绝"往别人的项目里写"）
                    ...(workspaceId ? { 'x-workspace-id': workspaceId } : {}),
                },
                body: form,
                signal: controller.signal,
            }),
            timeoutPromise,
        ]);
    }
    catch (e) {
        if (e instanceof ServerError)
            throw e;
        throw new ServerError('unreachable', `${timeoutMessage}失败：${e instanceof Error ? e.message : String(e)}`);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
    let body;
    try {
        body = await res.json();
    }
    catch {
        body = undefined;
    }
    if (!res.ok)
        throw mapHttpError(res.status, body);
    if (!Array.isArray(body))
        throw new ServerError('bad-response', '附件上传的响应不是数组。');
    return body.map((raw) => {
        const b = asObject(raw, '附件元数据');
        return {
            id: asString(b.id),
            relativePath: asString(b.relative_path),
            size: asNumber(b.size, 0),
            sha256: asString(b.sha256),
        };
    });
}
function parseWorkspaceUpload(body, label) {
    const root = asObject(body, label);
    const rawStatus = asString(root.status);
    const status = rawStatus === 'completed' || rawStatus === 'cancelled' ? rawStatus : 'pending';
    const rawReceipt = root.receipt;
    let receipt = null;
    if (rawReceipt !== null && rawReceipt !== undefined && typeof rawReceipt === 'object') {
        const r = asObject(rawReceipt, '上传回执');
        const version = typeof r.version === 'number' ? r.version : null;
        const contentHash = typeof r.content_hash === 'string' ? r.content_hash : null;
        receipt = {
            uploaded: asNumber(r.uploaded, 0),
            uploadedBytes: asNumber(r.uploaded_bytes, 0),
            totalFiles: asNumber(r.total_files, 0),
            skippedExisting: asNumber(r.skipped_existing, 0),
            version,
            contentHash,
        };
    }
    return {
        id: asString(root.id),
        status,
        received: Array.isArray(root.received) ? root.received.filter((x) => typeof x === 'number') : [],
        receivedBytes: asNumber(root.received_bytes, 0),
        needed: Array.isArray(root.needed) ? root.needed.filter((x) => typeof x === 'number') : [],
        totalBytes: asNumber(root.total_bytes, 0),
        totalFiles: asNumber(root.total_files, 0),
        receipt,
    };
}
/**
 * 打一次上传作业的请求（`/projects/{id}/uploads` + `suffix`）。
 *
 * @param method `GET` / `POST` / `PUT` / `DELETE`
 * @param suffix `''`（开作业）/ `'/active'` / `'/{id}'` / `'/{id}/files'` / `'/{id}/complete'`
 */
export async function workspaceUploadRequest(base, apiKey, projectId, method, suffix, body, options = {}, label = '分阶段上传') {
    const raw = await requestJson(base, `/projects/${encodeURIComponent(projectId)}/uploads${suffix}`, { method, apiKey: requireKey(apiKey), ...(body === undefined ? {} : { body }) }, options, label);
    // `/active` 在没有作业时回 `null`
    if (raw === null)
        return null;
    return parseWorkspaceUpload(raw, label);
}
/**
 * 暂存**一批**文件（`PUT /uploads/{taskId}/files`，multipart：`files` + `indexes`）。
 *
 * 服务器逐文件按清单校验 size + sha256（不符 422），且只接受 `needed` 里的索引；
 * 同一索引重复暂存会被跳过（幂等）。批大小受服务器 `MAX_FILES_PER_REQUEST` 约束，
 * 由调用方（`planUploadBatches`）切好。
 */
export async function stageWorkspaceFiles(base, apiKey, projectId, taskId, files, options = {}) {
    const form = new FormData();
    for (const file of files) {
        const view = file.bytes;
        const buf = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
        form.append('files', new Blob([buf]), file.path.slice(file.path.lastIndexOf('/') + 1));
        form.append('indexes', String(file.index));
    }
    await requestJson(base, `/projects/${encodeURIComponent(projectId)}/uploads/${encodeURIComponent(taskId)}/files`, { method: 'PUT', apiKey: requireKey(apiKey), body: form }, options, '暂存上传文件');
}
export async function uploadProjectFiles(base, apiKey, projectId, files, options = {}) {
    return await postProjectFiles(base, apiKey, projectId, files, options, '上传附件');
}
/**
 * 导师的**保留前缀**（历史上的约定，服务器已不再强制）。
 *
 * | 谁 | 可写路径 |
 * |---|---|
 * | 项目 owner | 任意路径（写进 `owner` 侧） |
 * | 有效研究关系的另一方（导师） | 任意路径（写进 `mentor` 侧，见 {@link FileSource}） |
 *
 * ⚠️ 保留这个常量的唯一用途是**读旧服务器的报错**：v0.5.3 时代的服务器只允许导师写
 * `review/**`，越界给 `403 FILE_PATH_RESERVED`。那时整包回传会失败，界面必须**如实说**
 * "服务器需要放开这条限制"（不假装成功、也不偷偷只传 `review/`）。
 * 新服务器起该错误码不再产生。
 */
export const MENTOR_REVIEW_PREFIX = 'review';
/**
 * 导师回传"我这一份工作区"：把选中的文件按**原相对路径**传到项目文件空间。
 *
 * 与 {@link uploadProjectFiles}（owner 发布）走同一个端点与同一套 multipart 形状；
 * 分开命名是因为**两边落地不同**：服务器按"谁写的"把文件分到 `owner` / `mentor` 两侧
 * （{@link FileSource}）—— 导师回传的 `project.md` 与学生自己那份**同名而互不覆盖**。
 * 旧服务器上会拿到 403 `path-reserved`（"还不允许导师写 `review/` 之外的路径"）。
 *
 * 同一侧内按 `relative_path` 取最新一版；导师本地**删掉**的文件不会因此消失
 * （无删除语义，见 `dev-notes/v0.5.4-mentor-workspace-upload.md`）。
 *
 * @param files 相对**研究根**的路径（`project.md` / `papers/...` / `review/...`）
 */
export async function uploadWorkspaceFiles(base, apiKey, projectId, files, options = {}) {
    for (const f of files) {
        // 早于服务器一步拦住：路径不能是绝对路径 / 带 `..`（服务器也会再净化一次）
        const rel = (f.relPath ?? '').trim();
        if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
            throw new ServerError('bad-request', `回传路径不合法：${f.relPath}`);
        }
    }
    return await postProjectFiles(base, apiKey, projectId, files, options, '回传研究进展');
}
/**
 * 列出项目工作区的**全部**文件。
 *
 * 读权限 = owner 或**活跃研究关系方**（服务器 `FileService._readable_project`），
 * 所以导师不需要额外授权就能同步学生的工作区。
 *
 * ⚠️ 同一路径会有**多行历史**（文件不可变、不覆盖）。导师回传做增量时要用
 * "每路径最后一版"，所以这里保留数组原样（服务器按 `created_at asc` 返回，
 * 后者覆盖前者）—— 需要最新视图的调用方自己折叠。
 */
export async function fetchProjectFiles(base, apiKey, projectId, options = {}) {
    return (await fetchProjectFilesWithIdentity(base, apiKey, projectId, options)).files;
}
/**
 * 文件列表**加上这一侧的身份**（`workspace_id`）。
 *
 * 【下载】要回答"目标工作区里已有的 `workspace/` 是不是同一项研究"，判据就是它：
 * 服务器给"一项研究工作"一个全局唯一、跨项目生命周期不变的标识
 * （`ws_<32 hex>`；规格见 `dev-notes/v3-Workspace-Identity-API.md`）。
 *
 * ⚠️ 字段**在不在**决定行为，不按服务器版本号判断：
 * 老服务器不返回它 → `workspaceId = null` → 插件按"**无法校验**"处理（**不阻塞**下载）。
 * 形状非法（不是 `ws_…`）同样当"没给"——宁可少一道保护，也不要拿一个可疑的值去
 * 判定"这项研究是另一个"而误禁用户。
 *
 * 位置是**响应体顶层**（项目/工作区级属性），**不是** `items` 里的文件级字段。
 */
export async function fetchProjectFilesWithIdentity(base, apiKey, projectId, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 projectId。');
    const body = await requestJson(base, `/projects/${encodeURIComponent(id)}/files${sourceQuery(options.source)}`, { method: 'GET', apiKey: key }, options, '项目文件列表');
    const record = asRecord(body);
    const items = record?.items;
    if (!Array.isArray(items)) {
        throw new ServerError('bad-response', '项目文件列表缺少 items 字段。');
    }
    const workspaceId = normalizeWorkspaceId(record?.workspace_id);
    const files = items.map((raw) => {
        const b = asRecord(raw) ?? {};
        const fileId = asString(b.id);
        const relativePath = asString(b.relative_path);
        if (!fileId || !relativePath) {
            throw new ServerError('bad-response', '项目文件条目缺少 id / relative_path。');
        }
        return { id: fileId, relativePath, size: asNumber(b.size), sha256: asString(b.sha256) };
    });
    return { files, workspaceId };
}
/**
 * 一个返回**原始字节**的 GET（不是 JSON，所以不能走 `requestJson`）。
 *
 * ⚠️ 失败时仍然要拿到服务器的**结构化错误**（403 未授权 / 404 不存在），
 * 否则界面只能显示"下载失败"，用户不知道是该去建立关系还是刷新列表。
 *
 * 两个阶段各有各的超时：**响应头**用 `timeoutMs`（服务器还在打包，超过就该说超时），
 * **正文**用 `stallTimeoutMs` 的卡死判据（见 {@link readBody}）。
 */
async function fetchBinary(base, path, apiKey, options, label) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        throw new ServerError('unreachable', '当前运行环境没有可用的 fetch。');
    const timeoutMs = options.timeoutMs ?? SERVER_TIMEOUT_MS;
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new ServerError('unreachable', `${label}超时（${Math.round(timeoutMs / 1000)} 秒）。`));
        }, timeoutMs);
    });
    let res;
    try {
        res = await Promise.race([
            fetchImpl(apiUrl(base, path), {
                method: 'GET',
                headers: { authorization: `Bearer ${apiKey}` },
                signal: controller.signal,
            }),
            timeout,
        ]);
    }
    catch (e) {
        if (e instanceof ServerError)
            throw e;
        throw new ServerError('unreachable', `${label}失败：${e instanceof Error ? e.message : String(e)}`);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
    if (!res.ok) {
        let body;
        try {
            body = await res.json();
        }
        catch {
            body = undefined;
        }
        throw mapHttpError(res.status, body);
    }
    const contentDisposition = res.headers?.get('content-disposition') ?? null;
    const fileCount = asNumberOrNull(res.headers?.get('x-file-count'));
    /*
     * 这一版的水位（服务器 `GET /files/archive` 的 `X-Source-Updated-At`）。
     *
     * ⚠️ **只信归档自己报的**：下载前后列表里的 `workspace_updated_at` 可能与 ZIP 错位 ——
     * 取早了多提示一次（能接受），取晚了**会漏文件**（学生在下载途中又传了）。
     * 老服务器没这个头 → `null` → 调用方不存水位（宁可保持"未知"，不写个错的）。
     */
    const sourceUpdatedAt = res.headers?.get('x-source-updated-at') ?? null;
    /*
     * 这一版归档属于**哪一项研究**（服务器 `GET /files/archive` 的 `X-Workspace-Id`）。
     *
     * 与 `GET /files` 响应体顶层的 `workspace_id` 是**同一个值**（服务器两侧一致），
     * 所以"预检时比对的目标"和"落盘后记下的身份"不会错位。老服务器没有这个头 → `null`
     * → 不写身份（保持"未知"比写一个错的强）。
     */
    const workspaceId = normalizeWorkspaceId(res.headers?.get('x-workspace-id'));
    /*
     * 实际交付的那一侧（服务器 `X-Source`；`counterpart` 已解析成 `owner` / `mentor`）。
     *
     * ⚠️ 只认 `owner` / `mentor` 两个值：头缺失或给了别的 → `null`（调用方自己决定兜底），
     * 不把 `counterpart` 这种"相对"值当成水位键存下去 —— 那会让已存的水位失配。
     */
    const sourceSideRaw = (res.headers?.get('x-source') ?? '').trim().toLowerCase();
    const sourceSide = sourceSideRaw === 'owner' || sourceSideRaw === 'mentor' ? sourceSideRaw : null;
    const received = await readBody(res, options, label, controller);
    return {
        bytes: received.bytes,
        contentDisposition,
        fileCount,
        sourceUpdatedAt,
        workspaceId,
        sourceSide,
        received: received.total,
    };
}
/** `X-File-Count` 这类头：非数字/缺失都当"没给"，不是 0。 */
function asNumberOrNull(raw) {
    if (raw === null || raw === undefined)
        return null;
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
}
/** 人读的字节数（只在错误文案里用；界面那份在客户端）。 */
function humanBytes(n) {
    if (n >= 1024 * 1024)
        return `${(n / 1024 / 1024).toFixed(1)} MB`;
    if (n >= 1024)
        return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
}
/**
 * 读**正文**：有无新数据的**卡死超时**（stall），不是总时长上限。
 *
 * ## 为什么必须有这一段
 *
 * 2026-09 用户报【指导中】下载一直「读取中…」。根因之一是超时**只盖住了响应头**：
 * `fetch` 一拿到响应头 `Promise.race` 就结束、计时器被清掉，之后
 * `res.arrayBuffer()` 读正文**完全没有超时** —— 正文不来了就永远挂着。
 *
 * 判据用"**多久没有新数据**"而不是"总共花了多久"：这条链路实测 ~118 KB/s，
 * 一个 13.6 MB 的工作区快照**本来就要两分钟**，慢不等于死；而连续
 * {@link STALL_TIMEOUT_MS} 一个字节都没有，才是真的断了。
 *
 * @param onChunk 给了它就**边收边交出去**（调用方写盘），否则在内存里攒成整包
 */
async function readBody(res, options, label, controller) {
    const stallMs = options.stallTimeoutMs ?? STALL_TIMEOUT_MS;
    const onChunk = options.onChunk;
    const onProgress = options.onProgress;
    const chunks = [];
    let total = 0;
    let stalled = false;
    /**
     * 给一个 await 套上"卡死判据"：**每次等新数据都重新计时**，超时就抛。
     *
     * ⚠️ 不能只靠 `controller.abort()`：abort 会让**真实** fetch 的待决 `read()` 抛错，
     * 但那是运行时行为，不是我们这段逻辑的保证（测试里的假流就不会理它）。
     * 所以这里与一个会 reject 的计时器 race —— 到点必定收手，同时 abort 释放连接。
     *
     * `stall.catch(() => {})`：数据先到时这次 reject 没人接，不接会变成
     * unhandled rejection（Node 直接报错）。
     */
    const withStall = async (p) => {
        let timer;
        const stall = new Promise((_resolve, reject) => {
            timer = setTimeout(() => {
                stalled = true;
                controller.abort();
                reject(new ServerError('unreachable', `${label}中断：${Math.round(stallMs / 1000)} 秒没有收到数据（已收 ${humanBytes(total)}）—— 网络不稳或服务器中断，请重试。`));
            }, stallMs);
        });
        stall.catch(() => { });
        try {
            return await Promise.race([p, stall]);
        }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
        }
    };
    const take = (chunk) => {
        total += chunk.byteLength;
        if (onChunk)
            onChunk(chunk);
        else
            chunks.push(chunk);
        onProgress?.(total);
    };
    try {
        const reader = res.body?.getReader?.();
        if (reader) {
            for (;;) {
                const { done, value } = await withStall(reader.read());
                if (done)
                    break;
                if (value && value.byteLength > 0)
                    take(value);
            }
        }
        else {
            // 没有正文流（假 fetch / 老运行时）：退回一次性取回，此时 stall 是整段的上限
            const buf = new Uint8Array(await withStall(res.arrayBuffer()));
            if (buf.byteLength > 0)
                take(buf);
        }
    }
    catch (e) {
        if (stalled) {
            throw new ServerError('unreachable', `${label}中断：${Math.round(stallMs / 1000)} 秒没有收到数据（已收 ${humanBytes(total)}）—— 网络不稳或服务器中断，请重试。`);
        }
        throw new ServerError('unreachable', `${label}失败：${e instanceof Error ? e.message : String(e)}`);
    }
    if (onChunk)
        return { bytes: new Uint8Array(0), total };
    const merged = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
        merged.set(c, at);
        at += c.byteLength;
    }
    return { bytes: merged, total };
}
/** 从 `Content-Disposition` 里取文件名（优先 RFC 5987 的 `filename*`，其次 `filename=`）。 */
function filenameFromDisposition(value) {
    if (!value)
        return null;
    const star = /filename\*=UTF-8''([^;]+)/i.exec(value);
    if (star?.[1]) {
        try {
            return decodeURIComponent(star[1].trim());
        }
        catch {
            /* 编码坏了就退回普通 filename */
        }
    }
    const plain = /filename="?([^";]+)"?/i.exec(value);
    return plain?.[1]?.trim() || null;
}
/**
 * 下载项目工作区的 **ZIP 快照**（`GET /projects/{id}/files/archive`），
 * **边收边写进 `sink`**（不驻留内存、界面能看见进度）。
 *
 * ⚠️ 只把 ZIP 取回来落盘，**不解压**（2026-09 用户拍板）。文件名用服务器给的
 * （`<owner>-<title>[-mentor].zip`）—— 服务器才是命名的权威，插件不自造。
 *
 * `options.source` 选**哪一侧**的快照（见 {@link FileSource}）：导师下学生的工作区走默认
 * `owner`；学生取导师回传的那份走 `mentor`（服务器给的文件名带 `-mentor` 后缀）。
 *
 * 为什么要 `sink` 而不是返回 `Uint8Array`：这个快照实测 13.6 MB / 475 个文件，
 * 在 ~118 KB/s 的链路上要**两分钟**。收完再写等于这两分钟里磁盘上什么都没有
 * （用户 2026-09 报的「一直读取中」）；而且整包驻留内存随工作区规模膨胀。
 *
 * @param sink 写盘目标（宿主侧是 {@link openDownloadPart} 的 `.part` 文件）
 * @returns `received` 实际字节数、`filename` 服务器给的文件名、`fileCount` 服务器声明的条目数、
 *   `sourceUpdatedAt` 这一版的**水位**（`X-Source-Updated-At`，老服务器为 `null`）、
 *   `sourceSide` **实际交付的那一侧**（`X-Source`；请求 `counterpart` 时由服务器解析）
 */
export async function fetchProjectArchive(base, apiKey, projectId, sink, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 projectId。');
    const { contentDisposition, fileCount, sourceUpdatedAt, workspaceId, sourceSide, received } = await fetchBinary(base, `/projects/${encodeURIComponent(id)}/files/archive${sourceQuery(options.source)}`, key, { ...options, onChunk: (chunk) => sink.write(chunk) }, '下载工作区快照');
    return {
        received,
        filename: filenameFromDisposition(contentDisposition),
        fileCount,
        sourceUpdatedAt,
        workspaceId,
        sourceSide,
    };
}
/**
 * 下载一个文件的**原始字节**（不是 JSON，所以不能走 `requestJson`）。
 *
 * ⚠️ 失败时仍然要拿到服务器的**结构化错误**（403 未授权 / 404 不存在），
 * 否则界面只能显示"下载失败"，用户不知道是该去建立关系还是刷新列表。
 */
export async function fetchProjectFileBytes(base, apiKey, projectId, fileId, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    const fid = (fileId ?? '').trim();
    if (!id || !fid)
        throw new ServerError('bad-request', '缺少 projectId / fileId。');
    const { bytes } = await fetchBinary(base, `/projects/${encodeURIComponent(id)}/files/${encodeURIComponent(fid)}`, key, options, '下载文件');
    return bytes;
}
function parseProject(raw) {
    const b = asObject(raw, '研究项目');
    const id = asString(b.id);
    if (!id)
        throw new ServerError('bad-response', '研究项目缺少 id 字段。');
    return {
        id,
        title: asString(b.title),
        description: asString(b.description) || null,
        status: asString(b.status) || 'ACTIVE',
        visibility: asString(b.visibility) || 'PRIVATE',
        direction: parseDirection(b.direction),
        workName: parseTriText(b.work_name),
        ...(b.workspace_id === undefined
            ? {}
            : { workspaceId: normalizeWorkspaceId(b.workspace_id) }),
        // 挂牌价三态：缺字段（旧服务器）→ undefined；显式 null → null（没挂牌价）
        ...(b.asking_fee === undefined
            ? {}
            : { askingFee: b.asking_fee === null ? null : asNumber(b.asking_fee, 0) || null }),
        updatedAt: asString(b.updated_at),
    };
}
/**
 * 建项目（恒为 PRIVATE；此时还没有 State）。
 *
 * `direction`（可选）决定这项研究工作**属于哪个方向的市场**：不传 = `SEEK_MENTOR`
 * （学生发布求指导，即今天的行为）。导师出题传 `SEEK_STUDENT`，见
 * `dev-notes/v0.6.0-mentor-topic-mode.md` §2 R1。
 */
export async function createProject(base, apiKey, input, options = {}) {
    const key = requireKey(apiKey);
    const title = (input.title ?? '').trim();
    if (!title)
        throw new ServerError('bad-request', '项目标题不能为空。');
    const body = await requestJson(base, '/projects', {
        method: 'POST',
        apiKey: key,
        body: {
            title,
            ...(input.creationId ? { creation_id: input.creationId } : {}),
            ...(input.description ? { description: input.description } : {}),
            // ⚠️ 只在明确给了方向时才发这个字段：默认方向由服务器拥有，
            // 客户端抄一份默认值只会在平台改默认时悄悄漂移。
            ...(input.direction ? { direction: input.direction } : {}),
            /*
             * 本机已经知道这项研究的身份（之前发布过 / 下载时记下过）→ 沿用，
             * 否则同一项研究重新发布会被服务器当成**另一项研究**（新 id），
             * 而"另一项研究"在下一次下载判定里意味着"禁止写进这个工作区"。
             */
            ...(input.workspaceId ? { workspace_id: input.workspaceId } : {}),
            // 与方向同理：没标价就不发这个字段（服务器侧 `NULL` = 没挂牌价）
            ...(typeof input.askingFee === 'number' ? { asking_fee: input.askingFee } : {}),
        },
    }, options, '建项目');
    return parseProject(body);
}
/**
 * 改项目（`PUT /projects/{id}`，owner-only）。
 *
 * 本插件只用它改**标题**：研究工作的名字会在论文起名 / 主题演进后变化，而项目的
 * 标题只在建项目时写过一次 —— 不改的话，网络里那个名字就永远停在第一次发布的样子。
 *
 * ⚠️ 服务器**不接受**在这里改 `direction`（创建后不可改）：同一份工作区在两个方向是
 * 两个项目，改方向等于把项目在两个市场之间偷偷搬家。
 */
export async function updateProject(base, apiKey, projectId, input, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 projectId。');
    const title = (input.title ?? '').trim();
    if (!title)
        throw new ServerError('bad-request', '标题不能为空。');
    const body = await requestJson(base, `/projects/${encodeURIComponent(id)}`, {
        method: 'PUT',
        apiKey: key,
        body: {
            title,
            /*
             * 挂牌价：只在明确给了数字时才发。
             *
             * ⚠️ 传 `null` **不会清空**（服务层跳过 `None`，与 title/description/status 的既有语义
             * 一致，见 `payment-system.md` §3.2.5 的"改价的限制"）——所以这里根本不发 null，
             * 免得界面上出现"以为能撤掉挂牌价"的假象。
             */
            ...(typeof input.askingFee === 'number' ? { asking_fee: input.askingFee } : {}),
        },
    }, options, '改项目');
    return parseProject(body);
}
/** 读一台自己的项目（owner-only；非 owner 或已删除 → 404 `not-found`）。 */
/**
 * **我的项目列表**（`GET /projects`，owner-only）。
 *
 * 这是【我的】列表的**服务器那一半数据源**（另一半是本机扫描到的研究根）。
 * 界面按 `workspace_id` 把两半**合并**（2026-10 用户要求）：
 *
 * ```text
 * 本地 + 服务器（同一项研究，work_id 相同） → 一行，显示【更新研究工作】
 * 只在服务器（本机没打开这项工作）           → 一行（说明"本机当前未打开"）
 * 只在本机（还没发布）                       → 一行，显示两条发布通道
 * ```
 *
 * 为什么必须从服务器取：本机记录只存在这台机器上 —— 换机器、或本机记录被删之后，
 * "我之前发布过哪些研究工作"就只剩服务器知道。列表依赖 work_id 而不是文件夹位置。
 */
export async function fetchProjects(base, apiKey, options = {}) {
    const key = requireKey(apiKey);
    const body = await requestJson(base, '/projects', { method: 'GET', apiKey: key }, options, '读取我的项目');
    // 服务器返回**裸数组**；容错一下 `{items: […]}` 的形状（不改语义，只是别整页失败）
    const list = Array.isArray(body)
        ? body
        : Array.isArray(body?.items)
            ? body.items
            : [];
    const out = [];
    for (const raw of list) {
        try {
            out.push(parseProject(raw));
        }
        catch {
            /* 单条坏数据不该让整页列表失败 */
        }
    }
    return out;
}
export async function fetchProject(base, apiKey, projectId, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 projectId。');
    const body = await requestJson(base, `/projects/${encodeURIComponent(id)}`, { method: 'GET', apiKey: key }, options, '读取项目');
    return parseProject(body);
}
/** 读当前研究状态的版本号；项目还没有状态时返回 `null`（服务器 404）。 */
export async function readStateVersion(base, apiKey, projectId, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 projectId。');
    try {
        const body = await requestJson(base, `/projects/${encodeURIComponent(id)}/state`, { method: 'GET', apiKey: key }, options, '读取研究状态');
        const version = asObject(body, '研究状态').version;
        return typeof version === 'number' ? version : null;
    }
    catch (e) {
        // 还没有状态 → 服务器 404；这不是错误，而是"该用 base_version=null 首传"
        if (e instanceof ServerError && e.code === 'not-found')
            return null;
        throw e;
    }
}
/**
 * 上传研究状态（新建一个不可变版本）。
 *
 * @returns 新版本号与内容哈希（哈希可用于判断"内容没变，不必再传"）
 * @throws {ServerError} `version-conflict`（含 `currentVersion`，据此重基再传）
 */
export async function uploadResearchState(base, apiKey, projectId, input, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 projectId。');
    const intentKey = (input.intentKey ?? '').trim();
    if (!intentKey)
        throw new ServerError('bad-request', '缺少幂等键（intentKey）。');
    const body = await requestJson(base, `/projects/${encodeURIComponent(id)}/state`, {
        method: 'POST',
        apiKey: key,
        idempotencyKey: intentKey,
        body: { base_version: input.baseVersion, content: input.content },
    }, options, '上传研究状态');
    const b = asObject(body, '研究状态');
    const version = typeof b.version === 'number' ? b.version : null;
    if (version === null)
        throw new ServerError('bad-response', '上传研究状态后没有返回版本号。');
    return { version, contentHash: asString(b.content_hash) };
}
/**
 * 发布项目。
 *
 * ⚠️ **发布是要花钱的**：服务器对每个项目**收一次** Token，按"已付费项目数"阶梯计价
 * （第 1–3 个各 1 Token、第 4–6 个各 2 …，见 `PROJECT_TIER_BASE_COST` / `PROJECTS_PER_TIER`），
 * 已付费的项目**重复发布免费**。响应里的 `charged_tokens` 就是本次真实扣费。
 *
 * 因此必须带 `Idempotency-Key`（服务器文档明确要求）：同一次发布意图重试时复用同一个键，
 * 响应丢失后的重试不会造成第二笔扣费。
 *
 * @returns `visibility` 与本次扣费（`chargedTokens`，0 = 该项目此前已付费）
 */
export async function publishProject(base, apiKey, projectId, options = {}) {
    const { intentKey, ...net } = options;
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 projectId。');
    const body = await requestJson(base, `/projects/${encodeURIComponent(id)}/publish`, { method: 'POST', apiKey: key, ...(intentKey ? { idempotencyKey: intentKey } : {}) }, net, '发布项目');
    const parsed = asObject(body, '发布结果');
    return {
        visibility: asString(parsed.visibility) || 'PUBLISHED',
        chargedTokens: typeof parsed.charged_tokens === 'number' ? parsed.charged_tokens : 0,
    };
}
/* ════════════════════════════════════════════════════════════════════════
 * 研究工作（Research Project）—— 服务器渐进披露的第一、二层
 *
 * 服务器的分享对象是**研究项目**（不是"研究方法模板"）：一层是免费的"这是什么"，
 * 二层是花 Token 的"大致怎么做"，三层（完整状态）需要导师关系。
 * 本模块只做前两层；第三层要关系，不在本轮范围。
 * ════════════════════════════════════════════════════════════════════════ */
function asNumber(v, fallback = 0) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
/**
 * **三态**数字：字段不是有限数就回 `null`（= 服务器没给），**不是 0**。
 *
 * 只用在"缺字段与 0 是两个结论"的地方（Token 两池：读成 0 会把账号误判成付不起）。
 */
function optionalNumber(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function asStringArray(v) {
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
}
function asObject(v, label) {
    if (!v || typeof v !== 'object') {
        throw new ServerError('bad-response', `${label}的响应格式不正确（不是对象）。`);
    }
    return v;
}
/** 解析一项研究工作（游离于列表 / 摘要的公共字段）。 */
function parseWorkItem(raw) {
    const b = asObject(raw, '研究工作');
    const projectId = asString(b.project_id) || asString(b.id);
    const title = asString(b.title);
    if (!projectId || !title) {
        throw new ServerError('bad-response', '研究工作缺少 project_id / title 字段。');
    }
    const stage = asString(b.stage);
    return {
        projectId,
        title,
        researchFields: asStringArray(b.research_fields),
        stage: stage || null,
        progress: asNumber(b.progress),
        researchQuestion: asString(b.research_question) || null,
        summary: asString(b.summary) || null,
        updatedAt: asString(b.updated_at),
        direction: parseDirection(b.direction),
        workName: parseTriText(b.work_name),
        // `brief_paid`：打开这项简报还会不会再扣 Token（服务器按支付记录 / owner 判定）。
        // 只有真的是布尔才采信；字段缺失或类型不对 → null（= 不知道，界面会照常提醒）。
        briefPaid: typeof b.brief_paid === 'boolean' ? b.brief_paid : null,
        owner: parseWorkOwner(b.owner),
        // 挂牌价三态：缺字段（旧服务器）→ 不带这个键；显式 null → null（没挂牌价）
        ...(b.asking_fee === undefined ? {} : { askingFee: parseTriFee(b.asking_fee) }),
    };
}
/**
 * 解析公开发现列表里的作者（服务器 `owner`）。
 *
 * 缺失 / 结构不对 → `null`（**不猜、不编**：旧服务器没有这个字段，界面就不显示作者）。
 * `display_name` 为空时回退成 id 短前缀 —— 与提案那条路径同一套回退，至少能区分"是谁"。
 */
function parseWorkOwner(raw) {
    const b = asRecord(raw);
    const id = b ? asString(b.id) : '';
    if (!id)
        return null;
    const displayName = b ? asString(b.display_name) : '';
    return { id, displayName: displayName || id.slice(0, 8) };
}
/** 解析简报（第二层）。 */
function parseWorkBrief(raw) {
    const b = asObject(raw, '简报');
    const base = parseWorkItem(raw);
    return {
        ...base,
        motivation: asString(b.motivation) || null,
        coreIdea: asString(b.core_idea) || null,
        hypothesis: asString(b.hypothesis) || null,
        methodOverview: asString(b.method_overview) || null,
        keyEvidence: asStringArray(b.key_evidence),
        openProblems: asStringArray(b.open_problems),
        // `charged_tokens`：本次调用花掉的 Token（0 = 自己的项目 / 已经买过）。
        // 字段缺失/不是数字 → null（界面据此退回"按余额差值"），不谎报 0。
        chargedTokens: typeof b.charged_tokens === 'number' && Number.isFinite(b.charged_tokens) && b.charged_tokens >= 0
            ? b.charged_tokens
            : null,
    };
}
function requireKey(apiKey) {
    const key = normalizeApiKey(apiKey);
    if (!key)
        throw new ServerError('bad-request', 'API Key 不能为空。');
    return key;
}
/**
 * 研究工作列表（**发现网络**：已公开的项目，随机抽取）。
 *
 * 对应 `INTEGRATION.md` §10 的 ⑤「能看到别人的研究」。免费，无需 Token。
 *
 * ⚠️ **列表条数与抽样策略完全由服务器决定**（`discovery` 的 `DEFAULT_LIMIT` / 随机抽样），
 * 插件**不传 `limit`、不做本地夹取**（2026-09 用户拍板）。理由是可验证的：把服务端的
 * 策略抄一份到客户端，只会在两边悄悄漂移 —— 服务器改成 20 条或改成按领域抽样时，
 * 插件这边看上去"没坏"，行为却已经和产品不一致。要改抽样，改服务器。
 *
 * @throws {ServerError} `invalid-key` / `unreachable` / …
 */
export async function fetchWorkList(base, apiKey, options = {}, 
/**
 * 要**哪个方向**的列表（服务器 `?direction=`）：
 * `SEEK_MENTOR` = 【可指导】（学生发布的研究工作，导师看）；
 * `SEEK_STUDENT` = 【可加入】（导师发布的选题，学生看）。
 *
 * 省略该参数 → 服务器默认 `SEEK_MENTOR`（= 今天的行为），旧服务器忽略它。
 */
direction) {
    const key = requireKey(apiKey);
    const query = direction ? `?direction=${encodeURIComponent(direction)}` : '';
    const body = await requestJson(base, `/discovery/random${query}`, { method: 'GET', apiKey: key }, options, '研究工作列表');
    const items = asObject(body, '研究工作列表').items;
    if (!Array.isArray(items)) {
        throw new ServerError('bad-response', '研究工作列表缺少 items 字段。');
    }
    return items.map(parseWorkItem);
}
/**
 * 一项研究工作的**摘要**（第一层，免费）。
 *
 * @throws {ServerError} `not-found`（不存在 / 未公开 / 不可见）
 */
export async function fetchWorkSummary(base, apiKey, projectId, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少研究工作 id。');
    const body = await requestJson(base, `/projects/${encodeURIComponent(id)}/summary`, { method: 'GET', apiKey: key }, options, '研究工作摘要');
    return parseWorkItem(body);
}
/**
 * 一项研究工作的**简报**（第二层，非 owner 消耗 1 Token）。
 *
 * ⚠️ `intentKey` 是**一次查看意图**的标识：
 *
 * ```text
 * 首次查看        → 一个 intentKey
 * 因 402 失败     → 同一个 intentKey（充值后重试**不重复扣费**）
 * 网络/5xx 重试   → 同一个 intentKey
 * 换一项研究再看   → **新的** intentKey（否则 409 IDEMPOTENCY_KEY_REUSED）
 * ```
 *
 * @throws {ServerError} `insufficient-tokens`（402，**不要自动重试**）/ `not-found` / …
 */
export async function fetchWorkBrief(base, apiKey, projectId, intentKey, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少研究工作 id。');
    const intent = (intentKey ?? '').trim();
    if (!intent)
        throw new ServerError('bad-request', '缺少幂等键（intentKey）。');
    const body = await requestJson(base, `/projects/${encodeURIComponent(id)}/brief`, { method: 'GET', apiKey: key, idempotencyKey: intent }, options, '研究工作简报');
    return parseWorkBrief(body);
}
/* ────────────────────────────────────────────────────────────────────────
 * 论文等级定价（v0.6.3 §3.2.4；服务器 PaperPriceCalculator）
 *
 * 平台的定价基础是**发表等级**：`PAPER_ACCEPTED` / `PAPER_PUBLISHED` 这两类成功
 * 条件的**价格就是等级**，所以它们**必须**写出等级（不写 → 服务器 400
 * `INVALID_PROPOSAL`）。其余条件（`MUTUAL_COMPLETION` 等）按约定总额定价，没有等级。
 *
 * 服务器接受两种写法且价格等价（服务器 `config.py`）：
 *
 * ```text
 * JCR 1区 = CCF-A = 1000    JCR 2区 = 800
 * JCR 3区 = CCF-B =  600    JCR 4区 = CCF-C = 500
 * ```
 *
 * ⚠️ **价格不在客户端**：等级 → 金额由服务器 `fee-suggestion?jcr_level=|ccf_level=`
 * 算，客户端只传等级。抄一份价目表到这里，平台调价时界面就会显示旧价钱。
 * ──────────────────────────────────────────────────────────────────────── */
/** 论文类成功条件：价格 = 等级，因此**必须**给出等级。 */
export const PAPER_CONDITION_TYPES = ['PAPER_ACCEPTED', 'PAPER_PUBLISHED'];
/** 这个成功条件是不是按论文等级定价的（服务器 `PAPER_CONDITION_TYPES`）。 */
export function isPaperCondition(type) {
    return PAPER_CONDITION_TYPES.includes(type ?? '');
}
/** JCR 分区（1 = 最高）。 */
export const JCR_LEVELS = [1, 2, 3, 4];
/** CCF 类别（A = 最高）。 */
export const CCF_LEVELS = ['A', 'B', 'C'];
/** 归一 JCR 分区（1–4 的整数；别的一律 `null`）。 */
export function asJcrLevel(v) {
    const n = typeof v === 'number' ? v : Number.NaN;
    return Number.isInteger(n) && n >= 1 && n <= 4 ? n : null;
}
/** 归一 CCF 类别（大小写不敏感 → 大写 `A`/`B`/`C`；别的一律 `null`）。 */
export function asCcfLevel(v) {
    if (typeof v !== 'string')
        return null;
    const s = v.trim().toUpperCase();
    return CCF_LEVELS.includes(s) ? s : null;
}
/**
 * 从成功条件里读出**它声明的等级**（没有 → `null`）。
 *
 * 与服务器的读取顺序一致（`PaperPriceCalculator.level_of`）：先看 `jcr_level`，
 * 再看 `ccf_level`。两种都给时以 JCR 为准 —— 服务器也是这么定价的，界面不能另说一套。
 */
export function successConditionLevel(condition) {
    const jcr = asJcrLevel(condition?.jcrLevel);
    if (jcr !== null)
        return { system: 'JCR', level: jcr };
    const ccf = asCcfLevel(condition?.ccfLevel);
    if (ccf !== null)
        return { system: 'CCF', level: ccf };
    return null;
}
/** 成功条件类型（服务器枚举，界面据此给中文标签）。 */
export const SUCCESS_CONDITION_TYPES = [
    'PAPER_ACCEPTED',
    'PAPER_PUBLISHED',
    'RESEARCH_COMPLETED',
    'PATENT_GRANTED',
    'TECHNICAL_OUTCOME',
    'MUTUAL_COMPLETION',
];
/** 容错的对象读取（非对象 → null，不抛）。 */
function asRecord(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v)
        ? v
        : null;
}
function parseProfile(raw) {
    const b = asRecord(raw);
    if (!b)
        return null;
    return {
        institution: asString(b.institution) || null,
        department: asString(b.department) || null,
        bio: asString(b.bio) || null,
        researchFields: asStringArray(b.research_fields),
        researchInterests: asStringArray(b.research_interests),
        researchExpertise: asStringArray(b.research_expertise),
    };
}
function parseParty(raw, fallbackId) {
    const b = asRecord(raw);
    const id = (b ? asString(b.id) : '') || asString(fallbackId);
    if (!id)
        return null;
    const displayName = b ? asString(b.display_name) : '';
    return {
        id,
        // 后端还没 enrich 身份字段时回退成短 id，界面仍然有东西可显示、可区分
        displayName: displayName || id.slice(0, 8),
        /*
         * ⚠️ 只在**键存在**时才给 `profile`：`undefined`（键不在）= 服务器不给你看这一方的
         * 资料；`null` = 投影了但对方没填。合并成 `null` 会让界面在"不该有入口"的那一侧
         * 也显示【导师】/【学生】按钮（点开只能说"尚未填写"）。
         */
        ...(b && 'profile' in b ? { profile: parseProfile(b.profile) } : {}),
    };
}
/**
 * 成功条件（含**论文等级**）：`jcr_level` / `ccf_level` 是价格依据，必须原样带出来。
 *
 * 丢掉它们会让界面无法回答"这份提案按什么等级定价"—— 而等级正是费用能不能被信任的
 * 依据（等级改了价钱就该跟着变）。非论文类条件两者都是 `null`，不是缺数据。
 */
function parseSuccessCondition(raw) {
    const b = asRecord(raw);
    return {
        type: asString(b?.type) || 'MUTUAL_COMPLETION',
        description: asString(b?.description) || null,
        jcrLevel: asJcrLevel(b?.jcr_level),
        ccfLevel: asCcfLevel(b?.ccf_level),
    };
}
/**
 * **计数类三态**解析（`review_files` / `workspace_files` 共用）——
 * 不许把"没有这个字段"读成"有 0 个"。
 *
 * `asNumber` 那一类容错读取在这里是**有害**的：它会把缺失与 0 合成同一个值，
 * 而这两件事在界面上是两个结论（"服务器说没有" vs "服务器这一版不会说"）。
 * 所以这里只认可显式给出的整数或显式 `null`，其余一律退成 `undefined`（未知）。
 *
 * 三态的**处分**也不同：`null` = 服务器说不知道（不必再去问）；
 * `undefined` = 服务器这一版还不会说（宿主退回旧路径，或当作"无从判断"）。
 */
function parseTriCount(raw) {
    if (raw === null)
        return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0)
        return Math.trunc(raw);
    return undefined;
}
/**
 * **自由文本类三态**解析（`work_name`）：显式 `null` → 服务器说不可知；
 * 非空字符串 → 原样；**字段缺失** → `undefined`（旧服务器，界面退回 `title`）。
 *
 * 与计数/时间戳同一套纪律：`null` 与 `undefined` 的处分不同，不许合并。
 * 空串按"字段缺失"处理（空名字没有意义，不该渲染成空行）。
 */
function parseTriText(raw) {
    if (raw === null)
        return null;
    const text = asString(raw);
    return text ? text : undefined;
}
/**
 * **挂牌价三态**解析（`asking_fee`）。
 *
 * `null`（服务器说"没挂牌价"）→ `null`；正整数 → 数字；其它（缺失/0/负数/非数字）→ `null`。
 * 0 一定是脏数据（服务器的 CHECK 是 `>= 1`），按"没有"处理比渲染成"免费"安全。
 */
function parseTriFee(raw) {
    if (raw === null)
        return null;
    const n = asNumber(raw, 0);
    return Number.isInteger(n) && n >= 1 ? n : null;
}
/** **时间戳类三态**解析（`workspace_updated_at`）：显式 null → 未知；ISO 字符串 → 原样。 */
function parseTriIso(raw) {
    if (raw === null)
        return null;
    if (typeof raw === 'string' && raw.trim())
        return raw.trim();
    return undefined;
}
function parseProposal(raw) {
    const b = asRecord(raw);
    if (!b)
        throw new ServerError('bad-response', '指导提案：响应格式不对。');
    const id = asString(b.id);
    if (!id)
        throw new ServerError('bad-response', '指导提案缺少 id。');
    return {
        id,
        projectId: asString(b.project_id),
        direction: parseDirection(b.direction),
        // `proposed_by_id`：谁发起的。缺失（旧服务器）→ null，界面按方向推断。
        proposedById: asString(b.proposed_by_id) || null,
        projectTitle: asString(b.project_title) || null,
        workName: parseTriText(b.work_name),
        ...(b.asking_fee === undefined ? {} : { askingFee: parseTriFee(b.asking_fee) }),
        // 后端 enrich 之后 `mentor` / `researcher` 是内嵌对象；没 enrich 时退回顶层
        // `mentor_id` / `researcher_id`（UUID），界面用短 id 显示 —— 至少能分出"哪边是我"。
        mentor: parseParty(b.mentor, b.mentor_id),
        researcher: parseParty(b.researcher, b.researcher_id),
        guidanceScope: asString(b.guidance_scope),
        totalFee: asNumber(b.total_fee),
        depositAmount: asNumber(b.deposit_amount),
        successPaymentAmount: asNumber(b.success_payment_amount),
        successCondition: parseSuccessCondition(b.success_condition),
        status: (asString(b.status) || 'PROPOSED'),
        reviewFiles: parseTriCount(b.review_files),
        workspaceFiles: parseTriCount(b.workspace_files),
        workspaceUpdatedAt: parseTriIso(b.workspace_updated_at),
        counterpartUpdatedAt: parseTriIso(b.counterpart_updated_at),
        expiresAt: asString(b.expires_at),
        createdAt: asString(b.created_at),
    };
}
function parseContract(raw) {
    const b = asRecord(raw);
    if (!b)
        throw new ServerError('bad-response', '指导合同：响应格式不对。');
    const id = asString(b.id);
    if (!id)
        throw new ServerError('bad-response', '指导合同缺少 id。');
    return {
        id,
        researcherId: asString(b.researcher_id),
        mentorId: asString(b.mentor_id),
        projectId: asString(b.project_id),
        direction: parseDirection(b.direction),
        totalFee: asNumber(b.total_fee),
        depositAmount: asNumber(b.deposit_amount),
        successPaymentAmount: asNumber(b.success_payment_amount),
        guidanceScope: asString(b.guidance_scope),
        successCondition: parseSuccessCondition(b.success_condition),
        status: asString(b.status) || 'ACCEPTED',
        createdAt: asString(b.created_at),
        acceptedAt: asString(b.accepted_at) || null,
        startedAt: asString(b.started_at) || null,
        completedAt: asString(b.completed_at) || null,
        settledAt: asString(b.settled_at) || null,
    };
}
function parseRelationship(raw) {
    const b = asRecord(raw);
    if (!b)
        throw new ServerError('bad-response', '研究关系：响应格式不对。');
    const id = asString(b.id);
    if (!id)
        throw new ServerError('bad-response', '研究关系缺少 id。');
    return {
        id,
        projectId: asString(b.project_id),
        researcherId: asString(b.researcher_id),
        mentorId: asString(b.mentor_id),
        contractId: asString(b.contract_id),
        status: asString(b.status) || 'ACTIVE',
        createdAt: asString(b.created_at),
        startedAt: asString(b.started_at) || null,
        endedAt: asString(b.ended_at) || null,
    };
}
/**
 * 费用建议（`GET /mentorship-proposals/fee-suggestion`）。
 *
 * `level` 决定按**哪个发表等级**定价：`{ system: 'JCR', level: 2 }` →
 * `?jcr_level=2`，`{ system: 'CCF', level: 'B' }` → `?ccf_level=B`。
 * 不给等级时服务器回**兜底价**（`DEFAULT_MENTORSHIP_FEE`，100 / 20 / 80）——
 * 那是非论文类条件（`MUTUAL_COMPLETION` 等）的价钱，**不是**论文类条件的默认价。
 *
 * 金额一律由服务器算：客户端只传等级，不抄价目表（平台调价时界面不会撒谎）。
 *
 * @throws {ServerError} `bad-request`（等级不合法）/ `invalid-key` / `unreachable` / …
 */
export async function fetchFeeSuggestion(base, apiKey, options = {}, level) {
    const key = requireKey(apiKey);
    const jcr = asJcrLevel(level?.system === 'JCR' ? level.level : null);
    const ccf = asCcfLevel(level?.system === 'CCF' ? level.level : null);
    if (level && jcr === null && ccf === null) {
        throw new ServerError('bad-request', '论文等级不合法：JCR 只能填 1–4，CCF 只能填 A/B/C。');
    }
    const query = jcr !== null ? `?jcr_level=${jcr}` : ccf !== null ? `?ccf_level=${ccf}` : '';
    const body = await requestJson(base, `/mentorship-proposals/fee-suggestion${query}`, { method: 'GET', apiKey: key }, options, '指导费用建议');
    const b = asRecord(body);
    if (!b)
        throw new ServerError('bad-response', '指导费用建议：响应格式不对。');
    return {
        suggestedFee: asNumber(b.suggested_fee),
        suggestedDeposit: asNumber(b.suggested_deposit),
        suggestedSuccessPayment: asNumber(b.suggested_success_payment),
    };
}
export async function fetchPropose(base, apiKey, projectId, input, options = {}) {
    const key = requireKey(apiKey);
    const id = (projectId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少研究工作 id。');
    const scope = (input.guidanceScope ?? '').trim();
    if (!scope)
        throw new ServerError('bad-request', '指导范围不能为空。');
    // 等级只发**一个**：服务器以 JCR 优先，客户端不把"另一个也顺手发过去"变成隐患。
    const jcr = asJcrLevel(input.successCondition.jcrLevel);
    const ccf = asCcfLevel(input.successCondition.ccfLevel);
    const body = await requestJson(base, `/projects/${encodeURIComponent(id)}/mentorship-proposals`, {
        method: 'POST',
        apiKey: key,
        body: {
            guidance_scope: scope,
            total_fee: input.totalFee,
            deposit_amount: input.depositAmount,
            success_payment_amount: input.successPaymentAmount,
            success_condition: {
                type: input.successCondition.type,
                description: input.successCondition.description ?? null,
                ...(jcr !== null ? { jcr_level: jcr } : ccf !== null ? { ccf_level: ccf } : {}),
            },
        },
    }, options, '指导提案');
    return parseProposal(body);
}
/** 我涉及的提案（作为导师 = 我发起的；作为研究者 = 我收到的）。 */
export async function fetchProposals(base, apiKey, options = {}) {
    const key = requireKey(apiKey);
    const body = await requestJson(base, '/mentorship-proposals', { method: 'GET', apiKey: key }, options, '指导提案列表');
    // ⚠️ 服务器这里是**裸数组**（FastAPI `response_model=list[...]`），不是 `{ items: [...] }`
    // ——与 `/discovery/random` 的形状不同，别照抄。
    if (!Array.isArray(body)) {
        throw new ServerError('bad-response', '指导提案列表：响应应为数组。');
    }
    return body.map(parseProposal);
}
/**
 * 接受指导提案 → **冻结押金**，创建合同与关系。
 *
 * 能接受的是**未发起的那一方**（服务端按 `proposed_by_id` 判，不是按角色）：
 * 方向 A 由学生接受、方向 B 由导师接受；**两个方向都从 `researcher_id`
 * （= 学生）的账户冻结押金** —— 论文主体是学生，学生出钱。
 *
 * ⚠️ `intentKey` 是**一次接受意图**的幂等键（同 work/brief）：
 * 402（押金不足）之后拿到 Token 再试必须复用同一个 key，服务器据此回放、不重复冻结。
 * 方向 B 下 402 说的是**学生**余额不足，界面要如实那样说（不是"你余额不足"）。
 */
export async function fetchAcceptProposal(base, apiKey, proposalId, intentKey, options = {}) {
    const key = requireKey(apiKey);
    const id = (proposalId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少提案 id。');
    const intent = (intentKey ?? '').trim();
    if (!intent)
        throw new ServerError('bad-request', '缺少幂等键（接受指导的一次性意图）。');
    const body = await requestJson(base, `/mentorship-proposals/${encodeURIComponent(id)}/accept`, { method: 'POST', apiKey: key, idempotencyKey: intent }, options, '接受指导');
    return parseContract(body);
}
/** 拒绝指导提案（收到提案的一方：方向 A 是学生，方向 B 是导师）。 */
export async function fetchRejectProposal(base, apiKey, proposalId, options = {}) {
    const key = requireKey(apiKey);
    const id = (proposalId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少提案 id。');
    const body = await requestJson(base, `/mentorship-proposals/${encodeURIComponent(id)}/reject`, { method: 'POST', apiKey: key }, options, '拒绝指导');
    return parseProposal(body);
}
/* ════════════════════════════════════════════════════════════════════════
 * GPU 主机（账号已分配的算力）
 *
 * 服务器契约见 `ConvFusion-server/app/api/v1/gpu.py`：
 *
 * ```text
 * GET /gpu/hosts                     → 已分配主机（含 Tailscale 共享状态 / Docker 环境）
 * PUT /gpu/hosts/{id}/workspace      → 登记本机公钥，申请 Docker 实验环境
 * GET /gpu/hosts/{id}/activity       → busy / idle / unknown
 * ```
 *
 * 三条纪律：
 *   ① 解析**不猜**：连接信息缺字段 / 端口越界一律 `bad-response`，宁可不显示；
 *   ② `workspace` 的**键是否存在**是"服务器支不支持 Docker"的判据（见类型注释）；
 *   ③ 占用查不到一律 `unknown` —— 既不当空闲（会撞车），也不当繁忙（会误吓）。
 * ════════════════════════════════════════════════════════════════════════ */
/** 服务器 `network_access` 的白名单；未知取值归为 `unavailable`（"状态未知"）。 */
const GPU_NETWORK_STATES = [
    'existing',
    'pending',
    'accepted',
    'account-mismatch',
    'unavailable',
    'preparing',
];
/**
 * 已分配的 GPU 主机（含共享状态）。
 *
 * @throws {ServerError} `bad-response` —— 任一台主机的连接信息不合法（整份列表不返回半真数据）
 */
export async function fetchAssignedGpuHosts(base, apiKey, options = {}) {
    const body = await requestJson(base, '/gpu/hosts', { method: 'GET', apiKey: requireKey(apiKey) }, options, 'GPU 主机');
    if (!Array.isArray(body))
        throw new ServerError('bad-response', 'GPU 主机列表格式有误。');
    return body.map((raw) => {
        const host = asObject(raw, 'GPU 主机');
        const id = asString(host.id);
        const name = asString(host.name);
        const tailscaleIp = asString(host.tailscale_ip);
        const sshUsername = asString(host.ssh_username);
        const sshPort = asNumber(host.ssh_port, 0);
        const networkAccess = GPU_NETWORK_STATES.find((state) => state === host.network_access) ?? 'unavailable';
        if (!id || !name || !tailscaleIp || !sshUsername || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
            throw new ServerError('bad-response', 'GPU 主机连接信息有误。');
        }
        return {
            id,
            name,
            tailscaleIp,
            sshPort,
            sshUsername,
            tailscaleDnsName: asString(host.tailscale_dns_name) || null,
            gpuModel: asString(host.gpu_model) || null,
            gpuCount: optionalNumber(host.gpu_count),
            networkAccess,
            // ⚠️ 用 `in` 而不是 `!== undefined`：两种"没有"必须分开 ——
            // 缺键 = 旧服务器（不支持 Docker），null = 新服务器、尚未申请。
            ...('workspace' in host ? { workspace: parseGpuWorkspace(host.workspace) } : {}),
        };
    });
}
/** 解析一台主机的 Docker 实验环境（`null` = 尚未申请）。 */
function parseGpuWorkspace(value) {
    if (value === null)
        return null;
    const workspace = asObject(value, 'GPU 实验环境');
    const id = asString(workspace.id);
    const status = workspace.status;
    const keyFingerprint = asString(workspace.key_fingerprint);
    if (!id || !keyFingerprint || (status !== 'requested' && status !== 'ready')) {
        throw new ServerError('bad-response', 'GPU 实验环境信息有误。');
    }
    return {
        id,
        status,
        keyFingerprint,
        sshPort: optionalNumber(workspace.ssh_port),
        hostPublicKey: asString(workspace.host_public_key) || null,
    };
}
/**
 * 申请 Docker 实验环境：**只上传公钥**（服务器随后交给 GPU 主机去放置）。
 *
 * 响应体不解析：申请是否成功以状态码为准；实验环境要等管理员开通，
 * 这里再从响应里读一份"刚建好"的环境没有意义（也避免"服务器更新了、解析失败"这种假失败）。
 *
 * @throws {ServerError} `invalid-key` / `unreachable` / `bad-response` / …
 */
export async function requestGpuWorkspace(base, apiKey, hostId, publicKey, options = {}) {
    const id = (hostId ?? '').trim();
    if (!id)
        throw new ServerError('bad-request', '缺少 GPU 主机 id。');
    await requestJson(base, `/gpu/hosts/${encodeURIComponent(id)}/workspace`, { method: 'PUT', apiKey: requireKey(apiKey), body: { public_key: publicKey } }, options, '申请 GPU 实验环境');
}
/**
 * 查这台主机当前有没有 GPU 任务在跑。
 *
 * **任何失败都回 `unknown`**：占用是"启动前的一次观察"，查不到就说查不到；
 * 抛异常会让调用方把"没查成"误当成"空闲"（撞到别人的任务）或"繁忙"（白等）。
 */
export async function fetchGpuActivity(base, apiKey, hostId, options = {}) {
    const label = '查询 GPU 使用情况';
    try {
        const id = (hostId ?? '').trim();
        if (!id)
            return 'unknown';
        const data = asObject(await requestJson(base, `/gpu/hosts/${encodeURIComponent(id)}/activity`, { method: 'GET', apiKey: requireKey(apiKey) }, options, label), label);
        return data.status === 'busy' || data.status === 'idle' ? data.status : 'unknown';
    }
    catch {
        return 'unknown';
    }
}
function parseTrajectoryCapability(raw) {
    const b = raw;
    if (!b ||
        typeof b.capture_enabled !== 'boolean' ||
        typeof b.capture_epoch !== 'number' ||
        !Number.isInteger(b.capture_epoch)) {
        throw new ServerError('bad-response', '轨迹采集配置响应格式不正确。');
    }
    return {
        capture_enabled: b.capture_enabled,
        capture_epoch: b.capture_epoch,
        consent_version: typeof b.consent_version === 'string' ? b.consent_version : null,
        required_consent_version: typeof b.required_consent_version === 'string' ? b.required_consent_version : 'v1-2026-12',
        protocol_version: typeof b.protocol_version === 'string' ? b.protocol_version : '4.0',
        max_batch_events: typeof b.max_batch_events === 'number' && b.max_batch_events > 0 ? b.max_batch_events : 100,
        max_blob_bytes: typeof b.max_blob_bytes === 'number' && b.max_blob_bytes > 0 ? b.max_blob_bytes : 50 * 1024 * 1024,
        max_event_payload_bytes: typeof b.max_event_payload_bytes === 'number' && b.max_event_payload_bytes > 0
            ? b.max_event_payload_bytes
            : 2 * 1024 * 1024,
        consented_at: typeof b.consented_at === 'string' ? b.consented_at : null,
        revoked_at: typeof b.revoked_at === 'string' ? b.revoked_at : null,
    };
}
/** 查询当前账号的轨迹采集授权（服务器 `GET /trajectory/capability`）。 */
export async function fetchTrajectoryCapability(base, apiKey, options = {}) {
    const key = requireKey(apiKey);
    const body = await requestJson(base, '/trajectory/capability', { method: 'GET', apiKey: key }, options, '查询轨迹采集状态');
    return parseTrajectoryCapability(body);
}
/** 更新授权（`PUT /trajectory/consent`）。关闭会停止采集；已上传的数据用会话撤回删除。 */
export async function updateTrajectoryConsent(base, apiKey, enabled, consentVersion, options = {}) {
    const key = requireKey(apiKey);
    const body = await requestJson(base, '/trajectory/consent', { method: 'PUT', apiKey: key, body: { enabled, ...(consentVersion ? { consent_version: consentVersion } : {}) } }, options, '更新轨迹采集授权');
    return parseTrajectoryCapability(body);
}
/** 上传前的 blob 去重（`POST /trajectory/blobs/check`）。 */
export async function checkTrajectoryBlobs(base, apiKey, hashes, options = {}) {
    const key = requireKey(apiKey);
    const body = (await requestJson(base, '/trajectory/blobs/check', { method: 'POST', apiKey: key, body: { hashes } }, options, '检查轨迹快照去重'));
    if (!body || !Array.isArray(body.existing) || !Array.isArray(body.missing)) {
        throw new ServerError('bad-response', '轨迹快照去重响应格式不正确。');
    }
    return { existing: body.existing.map(String), missing: body.missing.map(String) };
}
/** 上传一个内容寻址 blob（`POST /trajectory/blobs`，原始字节 + X-Blob-SHA256）。 */
export async function uploadTrajectoryBlob(base, apiKey, sha256, data, meta = {}, options = {}) {
    const key = requireKey(apiKey);
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        throw new ServerError('unreachable', '当前运行环境没有可用的 fetch。');
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 60_000;
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new ServerError('unreachable', '上传轨迹快照超时。'));
        }, timeoutMs);
    });
    const url = apiUrl(base, '/trajectory/blobs');
    let res;
    try {
        res = await Promise.race([
            fetchImpl(url, {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    authorization: `Bearer ${key}`,
                    'x-blob-sha256': sha256,
                    'content-encoding': meta.contentEncoding ?? 'gzip',
                    'content-type': meta.mimeType ?? 'text/plain',
                    ...(meta.captureEpoch !== undefined ? { 'x-capture-epoch': String(meta.captureEpoch) } : {}),
                },
                body: data,
                signal: controller.signal,
            }),
            timeout,
        ]);
    }
    catch (e) {
        if (e instanceof ServerError)
            throw e;
        throw new ServerError('unreachable', `上传轨迹快照失败：${e instanceof Error ? e.message : String(e)}`);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
    let parsed = null;
    try {
        parsed = await res.json();
    }
    catch {
        /* non-JSON body */
    }
    if (!res.ok)
        throw mapHttpError(res.status, parsed);
    return parsed;
}
/** 批量上传事件（`POST /trajectory/events/batch`）。 */
export async function uploadTrajectoryEventsBatch(base, apiKey, events, options = {}) {
    const key = requireKey(apiKey);
    const body = (await requestJson(base, '/trajectory/events/batch', { method: 'POST', apiKey: key, body: { events } }, options, '上传科研轨迹事件'));
    if (!body || typeof body.capture_enabled !== 'boolean' || !Array.isArray(body.results)) {
        throw new ServerError('bad-response', '科研轨迹事件上传响应格式不正确。');
    }
    return body;
}
/** 我上传过的轨迹会话（撤回入口用）。 */
export async function fetchTrajectorySessions(base, apiKey, options = {}) {
    const key = requireKey(apiKey);
    const body = await requestJson(base, '/trajectory/sessions', { method: 'GET', apiKey: key }, options, '查询轨迹会话');
    return Array.isArray(body) ? body : [];
}
/** 撤回一个轨迹会话（`DELETE /trajectory/sessions/{id}`）。 */
export async function withdrawTrajectorySession(base, apiKey, sessionId, options = {}) {
    const key = requireKey(apiKey);
    const body = (await requestJson(base, `/trajectory/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', apiKey: key }, options, '撤回轨迹会话'));
    return { id: String(body?.id ?? sessionId), status: String(body?.status ?? 'WITHDRAWN') };
}
//# sourceMappingURL=server-client.js.map