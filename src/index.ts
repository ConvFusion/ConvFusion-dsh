/**
 * dsh-convfusion — host half（ConvFusion 2.0 / Stage 1: Harness Runtime）
 *
 * ## 这一版是什么
 *
 * ConvFusion 2.0 是**推倒重来**：不再有 Module / Step / 固定流水线 / 子 Agent 编排 /
 * 自造会话事件 / 自绘原生 UI（v2-Stage0 §6.3、v2-Stage1 §12 / §27）。
 *
 * 本插件现在的唯一职责，是让 Harness 成为 ConvFusion 的**原生 Agent Runtime**
 * （v2-Stage1 §1：Extend Harness, do not wrap Harness）：
 *
 * ```text
 * Research Context   →  ctx.systemPrompt.context()     动态、按需、逐步求值
 * Research Guide     →  ctx.systemPrompt.section()     稳定说明（不含流程）
 * Skills             →  ctx.skills.registerProvider()  白拿 Harness 原生 skill 通道
 * Runtime Observation→  ctx.on('agent/*' | 'tools/*')  只观察，不接管
 * Plan-as-input      →  agent.followup(user message)   原生交接
 * ```
 *
 * Agent Loop / Tool Registry / Session / 流式 / Coding **全部由 Harness 原生提供**，
 * 本插件一行都不实现、也不包装。
 *
 * ## 明确不做（v2-Stage1 §26）
 *
 * 不建 Agent Loop、Workflow Engine、Coding Agent、Tool Registry、Session 系统、
 * 严格 DSL。Skill Library（Stage 2）、Plan System（Stage 3）、Evidence（Stage 4）、
 * Paper Evolution（Stage 5）属后续阶段。
 *
 * ## 已知外部约束（影响设计，勿忘）
 *
 * 外部插件**不能**用 `Session.append` 持久化自定义 session 事件类型：
 * `append` 无法设置 `ignorable`，而持久化读取路径会拒绝未知类型（会话将不可恢复）。
 * **DSH 0.2.1 起多了正门**：`appendPluginRecord(session, 'plugin:<own/name>', data)` /
 * `pluginRecordOf(event)` 可以写**插件自己的**会话记录（`plugin:` 命名空间、ignorable、
 * 不进模型可见面，fork/resume 会带上）。本插件**目前仍只用** Harness 已有的
 * `user/message`（经 `agent.followup`）与 `system/message`（经 system prompt 段）通道，
 * 观测状态只留在**内存**；要不要把运行时观测改成 `appendPluginRecord` 是独立的一次改动
 * （见 `dev-notes/dsh-0.2.1-rc.2-compat.md` §5）。
 */

import type { Context } from '@deepseek-ai/cordis'
import { dirname, join, resolve } from 'node:path'
// 单一版本来源：UA / 标识字符串一律从 package.json 取，
// 避免发版时漏改硬编码版本号（2026-09 事故：literature.ts 的 UA 停留在 0.2，
// 包版本已是 0.3.1）。tsconfig 开启了 resolveJsonModule，tsc 会把该字段内联。
import pkg from '../package.json' with { type: 'json' }
import {
  Config,
  OPENALEX_API_KEY_ENV,
  resolveConfig,
  resolveCustomizationPath,
  resolveServerUrl,
  type Config as ConfigShape,
  type LiveConfig,
  unwrapLiveConfig,
} from './config.js'
import {
  SETTINGS_ROUTE_PREFIX,
  createSettingsRouteHandler,
  normalizeWorkspaceEntities,
} from './settings-rpc.js'
import { createFileCustomizationStore } from './research/skill-customization.js'
import { createFilePublishedStore } from './research/published-store.js'
import {
  createFileWorkIdentityStore,
  readLocalIdentity,
  researchRootFingerprint,
} from './research/work-identity.js'
import { createFileSyncNoteStore } from './research/sync-note.js'
import { createFilePaidBriefStore } from './research/paid-briefs.js'
import { createFileSyncWatermarkStore } from './research/sync-watermarks.js'
import { systemLibraryStatus } from './research/skill-customization.js'
import { ResearchContextService } from './research/context.js'
import { mountEventBridge, type ResearchEventBridge } from './research/runtime-events.js'
import { mountProgressBridge } from './research/progress-bridge.js'
import { effectiveSkillContentById, mountSkillProvider } from './research/library.js'
import { defineResearchCommand } from './research/commands.js'
import { defineResearchTools } from './research/research-tools.js'
import { isResearchWorkspace, researchWorkspaceOf, resolveWorkspace } from './research/workspace.js'
import { resolveSessionWorkspace } from './research/session-workspace.js'
import {
  createTrajectoryService,
  mountTrajectoryHooks,
  type TrajectoryService,
} from './research/trajectory.js'

export const name = 'dsh-convfusion'
export { Config }

/**
 * 依赖声明。
 *
 * 只声明**必需**服务 `tools`；其余（`commands` / `skills` / `agent-loop`）在 apply
 * 内做能力探测后降级。这样本插件在精简 profile（headless、无 web、无 commands）下
 * 也能加载而不崩 —— 这是 v2-Stage1 §13「不破坏 Harness 原生体验」的前提：
 * 一个插件不应让整个 profile 起不来。
 */
/**
 * 依赖声明。
 *
 * ⚠️ **必须列出所有会被访问的服务**。Cordis 的规则是：*未 inject 的服务不可访问*，
 * 直接属性访问会抛 `cannot get property "X" without inject`，而插件加载是
 * **全有或全无**的 —— 一个未声明的服务会让整个 profile 起不来（2026-09-12 实际发生）。
 *
 * 因此这里声明了插件真正用到的三个服务：
 *   - `tools`        注册研究资产工具；
 *   - `systemPrompt` Research Context / Research Guide 的注入点（Stage 1 核心）；
 *   - `skills`       Skill Library 的注册点（Stage 2 核心）。
 *
 * 三者都是本插件功能的核心依赖；缺少它们时插件没有意义，故不做"可降级"处理。
 * 而**可选**能力（`commands`、agent 事件）用 `ctx.inject(...)` / `ctx.on(...)`
 * 按需挂载，不在此列。
 */
export const inject = ['tools', 'systemPrompt', 'skills']

/** 运行时句柄（供设置页 / 调试读取；**不**参与 Agent 决策）。 */
export interface ConvFusionRuntime {
  /** Research Context 服务：当前注入文本、workspace。 */
  research: ResearchContextService
  /** Harness 原生运行时的观测桥（内存环形缓冲）。 */
  events: ResearchEventBridge
  /** 生效配置（设置面板读取）。 */
  config: ConfigShape
  /** 用户定制文件的绝对路径（设置面板展示"定制存在哪里"）。 */
  customizationPath: string
  /** 用户定制存储（设置面板读写）。 */
  customizationStore: import('./research/skill-customization.js').SkillCustomizationStore
  /** 系统 Skill Library 状态（包内资产，只读）。 */
  systemLibrary: { root: string; skillCount: number }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    convfusion: ConvFusionRuntime
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * 可选服务的结构化视图
 *
 * 只声明**我们真正调用**的那几个成员。`dsh-settings` / `dsh-client-connection`
 * 不是本插件的必需依赖（精简 profile 里没有它们），因此不能 import 它们的类型 ——
 * 那会把可选能力变成硬依赖。这里是结构镜像，与 dsh-additive 同款做法。
 * ════════════════════════════════════════════════════════════════════════ */

/**
 * `ctx.settings` 的结构镜像（DSH 0.2.0 的 `SettingsForms`）。
 *
 * ⚠️ **0.2.0 把旧 API 整体移除**：`SettingsProvider` / `register(…)` /
 * `installSection(…)` / `SettingsScope`（`get`/`watch`/`update`）在 0.2.0 中
 * **一个都不存在**，换成 `SettingsForms`：设置文档 = **profile 条目自己的
 * Cordis `config`**，写入走 `update(entryId, patch, expectedRevision?)`。
 *
 * 这里只镜像本插件真正用到的成员（不 import 宿主类型，理由同文件头）。
 */
interface SettingsFormsLike {
  /**
   * 把补丁合并进该条目（`ns` = **profile 条目 id**，本插件即 `convfusion`）的 config。
   *
   * 【ConvFusion.com】登录成功后用它保存 `convfusionApiKey` / `serverUrl` ——
   * 凭据只在本机 profile 配置与宿主内存之间流动，不经过浏览器。
   */
  update: (ns: string, patch: object, expectedRevision?: number) => Promise<void>
  /**
   * 登记本插件的设置页策略。本插件**自带**设置页（客户端 `settings.section`），
   * 所以要 `{ auto: false }` 关掉"按 schema 自动生成表单"，否则同一个插件会在
   * 【设置】里出现两份界面。
   */
  configure?: (presentation: { auto?: boolean }, owner?: unknown) => () => void
}

/**
 * 本插件在 profile 里的**条目 id**（设置写入的命名空间）。
 *
 * ⚠️ 走结构读取、**不** import `@deepseek-ai/cordis-plugin-loader`：`fiber.entry`
 * 是那个包对 cordis `Fiber` 的模块增强，把它写进依赖会给插件加一个硬依赖
 * （同 `WebServerLike` / `ConnectionLike` 的理由）。取不到就返回 `undefined` ——
 * 宁可不启用写入，也不要把凭据写到一个**猜出来的**命名空间上。
 */
function profileEntryId(ctx: Context): string | undefined {
  const fiber = ctx.fiber as unknown as { entry?: { options?: { id?: unknown } } } | undefined
  const id = fiber?.entry?.options?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

interface ConnectionLike {
  /** Harness 的信任 / 鉴权栅栏（返回非 undefined = 拒绝，值为 HTTP 状态码）。 */
  requestRejection: (request: {
    headers: Record<string, string | string[] | undefined>
    method: string
    url: string
  }) => number | undefined
}

/**
 * DSH 的工作区注册表（`@deepseek-ai/dsh-workspace` 的 `ctx.workspaceRegistry`）。
 *
 * ⚠️ 结构性镜像、**不 import**：它是 harness 包，把它写进依赖会让插件在精简 profile
 * 里起不来（同 `ConnectionLike` 的理由）。缺省 = 这台机器没有注册表 → 列表为空。
 */
interface WorkspaceRegistryLike {
  list: () => Array<{ id?: unknown; title?: unknown; path?: unknown; updatedAt?: unknown }>
  /**
   * 在一个**已存在目录**上创建/复用工作区（`dsh-workspace` 的公开 API）。
   *
   * 幂等：同一规范化路径重复调用返回既有实体、不改标题；新建的插到注册表最前。
   * 只按结构声明，不 import 宿主包 —— 与 `list` 同样的处理。
   */
  create?: (path: string, title?: string) => Promise<{ title?: unknown; created?: unknown }>
}

interface WebServerLike {
  register: (route: {
    kind: 'prefix'
    path: string
    handler: (req: unknown, res: unknown) => void | Promise<void>
  }) => () => void
}

export function apply(ctx: Context, liveConfig: Partial<LiveConfig> = {}): void {
  // ── 配置：设置里只有「定制文件名」，内容存独立文件（设置文件不会变大）──
  //
  // ⚠️ **DSH 0.2.0 起配置模型变了**：设置文档 = 本插件 profile 条目
  // （`cordis.patch.yml` 里的 `id: convfusion`）的 Cordis `config`，由宿主**直接传给
  // `apply`**；标了 `.volatile()` 的字段是**稳定引用**，宿主只原地更新其值、**不重挂**
  // 插件（`cordis-plugin-loader` 的 `_commitVolatile` → `updateVolatile`）。
  //
  // 于是 `source()` **每次都现取** → 天然实时：用户在设置页改文件名，下一次
  // `currentConfig()` 就拿到新值（store 的路径本来就是延迟解析的）。旧版的
  // `settings.register()` + `scope.watch()` 那套刷新机制在 0.2.0 已不存在。
  const source: () => ConfigShape = () => resolveConfig(unwrapLiveConfig(liveConfig))
  const currentConfig = (): ConfigShape => source()
  /**
   * 把配置补丁写回 settings 用户层（【ConvFusion.com】登录后保存凭据用）。
   *
   * ⚠️ 声明在这里、赋值在下面的 `ctx.inject(['settings'])` 里，是因为两个注入块的
   * 执行顺序**不保证**（路由块可能先跑）。缺省的实现**明确报错**而不是静默丢弃：
   * "看着登录成功、重启后没了"是最坏的形态。
   */
  let persistConfig: (patch: Partial<ConfigShape>) => Promise<void> = async () => {
    throw new Error('设置命名空间不可用（settings 服务未加载），无法保存凭据。')
  }
  // store 的路径解析是**延迟求值**的：每次读写都按当时生效的文件名解析。
  const customizationStore = createFileCustomizationStore(() =>
    resolveCustomizationPath(currentConfig()),
  )
  /**
   * 「本机研究工作 ↔ 服务器项目」映射（发布过一次才写一行）。
   *
   * 与 Skill 定制同一个目录（都由 `config.ts` 解析），文件名固定：它记录的是
   * **(本机, 本账号, 哪台服务器)** 下的 project_id，不属于研究内容，故不进工作区。
   */
  const publishedStore = createFilePublishedStore(
    () => join(dirname(resolveCustomizationPath(currentConfig())), 'published-projects.json'),
    {
      /*
       * 记录键用**工作身份**（`ws_…`）而不是研究根路径。
       *
       * 为什么：用户会在同一个会话工作区里**换进换出**多项研究（把当前 `workspace/`
       * 改名、把另一项研究改名成 `workspace/`）。键是路径时新占用者会继承旧记录 ——
       * 点【更新研究工作】就会把新工作的状态写进旧工作的服务器项目（覆盖，不可逆）。
       * 身份拿不到（还没发布过）才退回路径，并靠指纹拦"路径换过住户"。
       *
       * ⚠️ `workIdentityStore` 在下面才创建：这个闭包只在 RPC 调用时求值，那时它已就绪。
       */
      workIdOf: (root) => readLocalIdentity(root, workIdentityStore).workspaceId,
      fingerprintOf: researchRootFingerprint,
    },
  )
  /**
   * 「这一项简报已经买过」的本地记忆（与发布记录同目录）。
   *
   * 服务器按 `(viewer, project)` 只收一次钱，但**列表响应里不带这个状态**，
   * 只有读过之后才知道 —— 没有这份记忆，界面会每次都弹"要花 1 Token"的确认框。
   */
  const paidBriefStore = createFilePaidBriefStore(() =>
    join(dirname(resolveCustomizationPath(currentConfig())), 'paid-briefs.json'),
  )
  /**
   * 上一次**归档响应**的水位（导师侧"学生更新了 → 重新下载"的判断依据）。
   *
   * 记录的是**这台服务器上这个项目**我下过的那一版（`X-Source-Updated-At` /
   * `X-File-Count`），与已发布映射同一个目录（`$DSH_HOME/convfusion/`）——
   * 它是本机运行记忆，不属于研究内容，故不进工作区。
   */
  const syncWatermarkStore = createFileSyncWatermarkStore(() =>
    join(dirname(resolveCustomizationPath(currentConfig())), 'sync-watermarks.json'),
  )
  /**
   * **本机工作区 ↔ 服务器上的"一项研究工作"**（`workspace_id`）。
   *
   * 【下载】要用它回答"这个工作区里已有的 `workspace/` 和我下的是不是同一项研究"。
   * 与发布映射同一个目录（`$DSH_HOME/convfusion/`）—— 它记的是 (本机, 本账号, 哪台服务器)
   * 下的事实，不属于研究内容，故不进工作区（工作区内的那份权威标记是
   * `<研究根>/.convfusion/work.json`，见 `research/work-identity.ts`）。
   */
  const workIdentityStore = createFileWorkIdentityStore(() =>
    join(dirname(resolveCustomizationPath(currentConfig())), 'work-identities.json'),
  )
  /*
   * 「待同步便签」：下载成功时记下"这个 ZIP 是服务器上的哪项研究"，
   * `/research sync @这个.zip` 据此判定（同一项 → 融合；另一项 → 先备份再换）。
   * 与身份注册表同目录 —— 都是"本机事实"，不进研究工作区。
   */
  const syncNoteStore = createFileSyncNoteStore(() =>
    join(dirname(resolveCustomizationPath(currentConfig())), 'pending-syncs.json'),
  )
  ctx.logger?.info(
    `[convfusion] user customizations: ${customizationStore.description}` +
      ` · system skills: ${systemLibraryStatus().skillCount}`,
  )

  // ── 接入环境（开发 / 生产）─────────────────────────────────────────────
  // 地址随环境而变（开发 localhost:8000 / 生产 convfusion.apibrowser.com:4747），来源可能是设置文档、
  // 环境变量或配置文件（见 `server-env.ts`）。启动时把**结论**打进日志：
  // "到底连的哪台服务器"是接入类问题里最常被搞错的一条，日志是第一现场。
  {
    const server = resolveServerUrl(currentConfig())
    ctx.logger?.info(
      `[convfusion] server: ${server.url} · env=${server.environment} · source=${server.source}` +
        (server.envFile ? ` · config=${server.envFile}` : ' · (no env config file)') +
        (server.mismatched ? ' ⚠️ 地址与环境不一致，请确认是否要连这台' : ''),
    )
  }

  // ── workspace 解析（**每次求值**，不是启动时固定）──────────────────────
  // v2-Stage1 §6：Research Context 必须是运行时动态上下文。装配阶段拿不到会话，
  // 所以这里维护一个由 `agent/pre-step` 持续同步的 cwd，并返回动态解析函数。
  // v2 无「锚文件」概念：一个研究根目录 = 一个研究；非研究目录会被
  // `isResearchWorkspace` 判否，从而不注入任何研究上下文（会话退化为普通助手）。
  //
  // **两级目录**（v2-Workspace.md §2）：会话工作区是用户的工作区（放用户自己的
  // 论文/数据等），ConvFusion 全部数据文件在会话工作区下的 **`workspace/` 子目录**。
  // `resolveCurrentWorkspace` 返回的是**研究根目录**（`researchWorkspaceOf` 处理
  // 新旧布局兼容）；`resolveCurrentSessionWorkspace` 返回会话工作区本身，
  // 供 Research Context 渲染"文件根目录"提示（新布局下为 `workspace/`）。
  let currentCwd = process.cwd()
  const resolveCurrentSessionWorkspace = (): string => resolveWorkspace(currentCwd, undefined)
  const resolveCurrentWorkspace = (): string => researchWorkspaceOf(resolveCurrentSessionWorkspace())

  // 研究资产工具的 workspace 解析：**按调用所属会话**取（权威来源 = 会话自己的
  // `header.cwd`，见 `session-workspace.ts`）。为什么不能直接用 `resolveCurrentWorkspace`：
  // 它依赖 `agent/pre-step` 持续同步的**全局** `currentCwd` —— 多会话并行时该值可能已被
  // 其它会话覆盖（或从未同步、停留在 DSH 进程启动目录），会把研究数据写进别的工作区
  // （2026-09 实测：一条 state proposal 被写进插件开发仓库根目录）。
  // 拿不到会话身份时退化为全局解析，保持可用性。
  const resolveWorkspaceForAgent = (agent?: { id?: unknown } | null): string => {
    const sessionWs =
      typeof agent?.id === 'string' && agent.id.trim() ? resolveSessionWorkspace(ctx, agent.id) : undefined
    if (sessionWs) return researchWorkspaceOf(sessionWs)
    return resolveCurrentWorkspace()
  }

  // ── 1. Research Context（核心：动态上下文注入）─────────────────────────
  // 过程定义是一个**可定制能力**：读它的"生效正文"必须经过用户覆盖层合成。
  const skillContent = (id: string): string | undefined =>
    effectiveSkillContentById(id, customizationStore)
  const research = new ResearchContextService(
    ctx,
    resolveCurrentWorkspace,
    skillContent,
    resolveCurrentSessionWorkspace,
    // 决策辅助段随每轮组装求值：设置页关掉开关后立刻改成"已关闭"口径。
    () => currentConfig().decisionAssistEnabled !== false,
  )
  ctx.effect(() => {
    const disposers = research.mount()
    return () => {
      for (const d of disposers) {
        try {
          d()
        } catch {
          /* 卸载路径必须健壮：单个取消失败不影响其余 */
        }
      }
    }
  }, 'convfusion:research-context')

  // ── 2. Skill Awareness（注册为 Harness 原生 Skill Provider）────────────
  ctx.effect(() => mountSkillProvider(ctx, customizationStore), 'convfusion:skill-provider')

  // ── 3. Research Runtime 观测桥（只观察，不接管，不写会话日志）───────────
  const { bridge, dispose: disposeBridge } = mountEventBridge(ctx)
  ctx.effect(() => disposeBridge, 'convfusion:runtime-events')

  // ── 3b. 科研轨迹采集（**显式授权**后才工作；默认关闭）───────────────────
  // 采集只在 turn 边界做本机同步入队；网络由后台 uploader 异步发。
  // 授权在服务器（`/trajectory/consent`），本机只缓存 capability。
  const trajectory: TrajectoryService = createTrajectoryService({
    home: dirname(resolveCustomizationPath(currentConfig())),
    getConfig: currentConfig,
    env: process.env,
    pluginVersion: pkg.version,
  })
  ctx.effect(() => mountTrajectoryHooks(ctx, trajectory), 'convfusion:trajectory')

  // ── 3b. 研究进展桥（每轮结束展示一次 Research Progress Snapshot）────────
  // 依据 `v2-Progress.md`：把"这一轮到底让研究前进了多少"显示在本轮对话末尾。
  // 用**已知事件类型** `user/message` + `form:'notice'` 追加（收起行 + 展开正文），
  // 不新增自定义事件类型，也不唤醒新一轮。
  ctx.effect(
    () =>
      mountProgressBridge(ctx, resolveCurrentWorkspace, skillContent, {
        // 每次求值：用户在设置里改完立即生效
        enabled: currentConfig().autoContinue,
        maxRounds: currentConfig().autoContinueMaxRounds,
      }),
    'convfusion:progress-bridge',
  )

  // ── 4. 会话 cwd 感知（动态 workspace）──────────────────────────────────
  // ⚠️ `agent/pre-step` 是 **waterfall**：必须 `return next()` 放行，否则会**阻断
  // Agent 运行**。这里只同步 workspace，不做任何内容注入（注入由 systemPrompt 段负责）。
  //
  // ⚠️ 必须有**兜底**：曾经只读载荷里的 `session.header.cwd`，一旦取不到就静默保留
  // `process.cwd()`（= DSH 服务进程启动目录），于是插件开发仓库的会话会被当成
  // 某个研究项目（2026-09 实测发生）。现在取不到就向会话存储要
  // （`ctx.sessions.get(id).header.cwd`，权威且与会话绑定）。
  //
  // ⚠️ **不要**改成读 `ctx.workingDirectory`（DSH 0.2.1 的"当前目录"服务）：本插件的
  // 研究根按**会话创建目录**解析，模型 `cd` 不移根。理由与后果见
  // `research/session-workspace.ts` 的文件头。
  ctx.on('agent/pre-step', (payload, next) => {
    const p = payload as unknown as {
      agent?: { id?: unknown; session?: { id?: unknown; header?: { cwd?: string } } }
    }
    const direct = p.agent?.session?.header?.cwd
    const fromPayload = typeof direct === 'string' && direct.trim() ? resolve(direct) : undefined
    const sid = p.agent?.id ?? p.agent?.session?.id
    const resolved = fromPayload ?? resolveSessionWorkspace(ctx, sid == null ? undefined : String(sid))
    if (resolved) currentCwd = resolved
    return next()
  })

  // ── 5. `/research` —— ConvFusion 的**唯一**命令 ─────────────────────────
  // 没有 /plan、/skills 等分管理命令：Plan 是每个阶段产出的 Markdown 资产，
  // 用户的"优化"发生在文件里，不由命令操作（见 commands.ts 顶部说明）。
  ctx.inject(['commands'], (cmdCtx) => {
    const disposers = [
      // 传定制 store：`/research 导出研究方法` 要导**生效版本**（基线 + 用户定制）
      ...(defineResearchCommand(
        cmdCtx,
        resolveCurrentWorkspace,
        customizationStore,
        // `/research sync @某.zip` 要用它们：便签（服务器标识）+ 本机标识注册表
        syncNoteStore,
        workIdentityStore,
      ) ?? []),
    ]
    if (disposers.length === 0) return
    cmdCtx.effect(() => () => {
      for (const d of disposers) {
        try {
          d()
        } catch {
          /* 卸载路径必须健壮 */
        }
      }
    }, 'convfusion:research-commands')
  })

  // ── 6. 研究资产工具（Evidence / Claim / Decision / Research State）─────
  // 让 Agent 有**正确通道**记录科研事实：ID 与双向引用由我们保证，
  // 且 `research_state_propose` 支持 propose / list / apply（Stage 4 §20 / §21）。
  ctx.effect(() => {
    // OpenAlex / 论文下载的 UA：从 package.json 读版本，确保跟随发版。
    // 形如 `ConvFusion/0.3.1`；mailto 部分由检索层按 deps.mailto() 追加。
    const convfusionUA = `ConvFusion/${pkg.version}`
    const disposers = defineResearchTools(
      resolveWorkspaceForAgent,
      {
        // OpenAlex Key 从设置（或 OPENALEX_API_KEY 环境变量）**每次调用时**读取：
        // 用户在设置页改完立即生效，不需要重启。
        apiKey: () => currentConfig().openalexApiKey || process.env[OPENALEX_API_KEY_ENV] || '',
        userAgent: convfusionUA,
      },
      // 论文全文下载依赖：复用全局 fetch（与 OpenAlex 检索同一网络栈）。
      // 不需要单独的 API Key —— 下载走论文的开放获取源（arXiv / ACL / OA）。
      // mailto 复用检索同款（进 polite pool），这里暂不注入，留待需要时扩展。
      { fetchImpl: globalThis.fetch as unknown as import('./research/paper-download.js').DownloadFetchLike },
      // 决策辅助（DCRM）：配置（开关 / 服务器 / 凭据）与 fetch 都在这里注入，
      // 工具本身不持有任何凭据。用户关掉开关后，下一次调用立刻走 `skipped/disabled`。
      {
        getConfig: currentConfig,
        net: { fetchImpl: globalThis.fetch as unknown as import('./server-client.js').FetchLike },
      },
      // GPU 主机：与设置页四个 `gpu/*` 端点**同一份**宿主实现（本机密钥 / ssh-config 都在
      // `src/gpu.ts` 里落盘）。工具只拿到摘要与可执行命令，从不接触私钥明文。
      {
        getConfig: currentConfig,
        env: process.env,
        net: { fetchImpl: globalThis.fetch as unknown as import('./server-client.js').FetchLike },
      },
    ).map((tool) => ctx.tools.register(tool))
    return () => {
      for (const d of disposers) {
        try {
          d()
        } catch {
          /* 卸载路径必须健壮 */
        }
      }
    }
  }, 'convfusion:research-tools')

  // ── 7. 设置面：命名空间 + 定制内容 RPC ─────────────────────────────────
  // 【设置】-【ConvFusion】由两半组成，缺一不可：
  //   host  ：提供 /dsh-convfusion RPC（读写定制文件）+ 把凭据写回 profile 配置
  //   client：注册 `settings.section`（浏览器里那一页）
  // 两半都走**可选注入**：精简 profile（无 settings / 无 web）下插件照常工作，
  // 只是没有设置界面 —— 而不是让整个 profile 起不来。
  //
  // ⚠️ **0.2.0 起不再"注册 settings 命名空间"**：配置由 profile 条目直接承载
  // （见 `apply` 开头对 `source()` 的说明）。这里只保留"写回"这一件事。
  ctx.inject(['settings'], (sctx) => {
    // `ctx.get()` 而不是 `sctx.settings`：可选服务的读取统一走"不触发 inject 检查"的
    // 通道，避免"注释说可选、代码却硬访问"这种自相矛盾（客户端踩过一次）。
    const settings = sctx.get('settings') as SettingsFormsLike | undefined
    if (!settings || typeof settings.update !== 'function') return
    // 写入的命名空间 = **本插件的 profile 条目 id**（旧 `settings.yaml` 的
    // `convfusion:` 段会被宿主按同 id 一次性导入，所以 id 必须保持一致）。
    const entryId = profileEntryId(ctx)
    if (entryId === undefined) {
      ctx.logger?.warn('[convfusion] 取不到 profile 条目 id（非 Loader 装配），登录凭据无法保存。')
      return
    }
    // 【ConvFusion.com】登录成功后要把 `convfusionApiKey` / `serverUrl` 落到 profile 配置
    // （凭据只在宿主内存与 profile 配置之间流动，绝不经过浏览器）
    persistConfig = async (patch: Partial<ConfigShape>) => {
      await settings.update(entryId, { ...patch })
    }
    // 本插件**自带**设置页 → 关掉"按 schema 自动生成表单"，避免同一个插件出现两份界面。
    const { configure } = settings
    if (typeof configure === 'function') {
      sctx.effect(() => configure({ auto: false }, ctx.fiber))
    }
  })

  // ── 工作区注册表：**等它出现**，不要一次性探测 ─────────────────────────
  //
  // ⚠️ 真实踩过（2026-09）：`WorkspaceRegistry` 声明了
  // `static inject = ['storageDomain','sessionPersistence']`（dsh-workspace/lib/index.js:314），
  // 服务**要等依赖就绪才注册**；而路由是在 `ctx.inject(['webServer','connection'])` 里建的，
  // 那个时刻更早 —— 一次性 `ctx.get('workspaceRegistry')` 拿到 undefined 后被永久缓存成
  // "注册表不可用"。这与给 dsh-additive 诊断出的 `apply()` 里一次性 `ctx.get('webServer')`
  // 是同一个毛病：**可选服务只能"等到"或"每次现取"，不能"开机探一次就记死"。**
  let workspaceRegistryRef: WorkspaceRegistryLike | undefined
  ctx.inject(['workspaceRegistry'], (rctx) => {
    const registry = rctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    if (!registry || typeof registry.list !== 'function') return
    workspaceRegistryRef = registry
    try {
      rctx.logger?.info(
        `[convfusion] workspaceRegistry 就绪：${registry.list().length} 个工作区` +
          '（【研究工作 · 我的】的数据源）',
      )
    } catch (e) {
      rctx.logger?.warn(`[convfusion] workspaceRegistry.list() 失败：${String(e)}`)
    }
  })

  // ── /dsh-convfusion 路由（设置页的数据通道）──────────────────────────
  //
  // ⚠️ 这里**不用** `connection.rpc.handle()` —— 它在这版 DSH 上对外部插件不可用：
  // 其内部 `owner.webServer` 会抛 `cannot get property "webServer" without inject`
  // （owner 上挂着指向 connection 插件 fiber 的 shadow，那个 fiber 没有 webServer），
  // 而异常被它自己的 effect 吞掉 → 插件报告成功、路由却没注册 → 浏览器收到 405。
  // 详细实测见 `scripts/probe-settings-rpc-route.mjs` 与 `settings-rpc.ts` 文件头。
  //
  // 采用与 `dsh-additive` 相同、并在本 profile 验证过的做法：自己注册 webServer
  // 前缀路由，并用 `connection.requestRejection()` 过一遍 Harness 的信任栅栏。
  ctx.inject(['webServer', 'connection'], (cctx) => {
    const webServer = cctx.get('webServer') as WebServerLike | undefined
    if (!webServer || typeof webServer.register !== 'function') {
      ctx.logger?.warn(
        `[convfusion] webServer 不可用；${SETTINGS_ROUTE_PREFIX} 路由未注册（设置页将无法读取）`,
      )
      return
    }
    const connection = cctx.get('connection') as ConnectionLike | undefined
    /**
     * 取工作区注册表：**每次调用都现取**（inject 缓存 → 当前作用域 → 插件 ctx）。
     * 三条都没命中才算不可用，并把**服务探测结果**带出去 —— 让界面显示
     * "哪个服务看不见"，而不是一句没有信息量的"注册表不可用"。
     */
    const CANDIDATE_SERVICES = [
      'workspaceRegistry',
      'workspaceController',
      'sessionPersistence',
      'storageDomain',
      'sessions',
      'webServer',
    ] as const
    const probeServices = (): string =>
      CANDIDATE_SERVICES.map((name) => {
        let found = false
        for (const c of [cctx, ctx]) {
          try {
            if (c.get(name) != null) {
              found = true
              break
            }
          } catch {
            /* 访问失败也算看不见 */
          }
        }
        return `${name}=${found}`
      }).join(', ')
    const findWorkspaceRegistry = (): WorkspaceRegistryLike | undefined => {
      if (workspaceRegistryRef && typeof workspaceRegistryRef.list === 'function') {
        return workspaceRegistryRef
      }
      for (const c of [cctx, ctx]) {
        try {
          const found = c.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
          if (found && typeof found.list === 'function') {
            workspaceRegistryRef = found
            return found
          }
        } catch {
          /* 继续找下一处 */
        }
      }
      return undefined
    }
    const handler = createSettingsRouteHandler({
      getConfig: currentConfig,
      store: customizationStore,
      // 发布映射（落盘）：同一工作区只建一个服务器项目
      publishedStore,
      // 「简报已经买过」的本地记忆：决定还要不要弹扣费确认框
      paidBriefStore,
      // 上一次归档响应的水位：mentor/list 据此提示"学生更新了，重新下载"
      syncStore: syncWatermarkStore,
      // 目标工作区的身份（判"同一项研究 / 另一项研究"，见 research/work-identity.ts）
      workIdentity: workIdentityStore,
      // 下载便签：写下来，之后 `/research sync @这个.zip` 才不用猜是哪项研究
      syncNotes: syncNoteStore,
      // 注册表读取放在这里（入口持有 ctx），过滤与进度计算在 settings-rpc 里
      /**
       * 读宿主的工作区注册表并归一成纯数据（**与 dsh-additive 的 `listWorkspaces` 同款做法**：
       * 只按结构取服务、不 import 宿主包、不自己扫盘）。归一规则照抄那套已验证的行为：
       *
       *   ① `path` 必填，取不到 → 跳过该条；
       *   ② `id` 缺失回退为 `path`；
       *   ③ 去重：`id` 或 `path` 任一已出现 → 跳过；
       *   ④ 顺序 = 注册表顺序（`list()` 不重排），与侧边栏那份清单一致。
       *
       * 目录是否存在（`missingDir`）与真身路径（realpath）留给 settings-rpc 用 fs 探测 ——
       * 与 Additive 把 `inspectWorkspaceDir` 放在 store 层是同一个分层。
       */
      listLocalWorkspaces: async () => {
        // ⚠️ 每次请求**现取**：注册表可能比本插件晚就绪（见上方注释）
        const registry = findWorkspaceRegistry()
        if (!registry) {
          return {
            available: false,
            reason: `读不到工作区注册表（app.get("workspaceRegistry") 为空）；当前可见服务：${probeServices()}`,
            items: [],
          }
        }
        let entities: ReturnType<WorkspaceRegistryLike['list']> = []
        try {
          entities = registry.list()
        } catch (e) {
          // 列表读不出来 ≠ 没有工作区：如实上报原因（页面显示"注册表不可用"）
          return {
            available: false,
            reason: `工作区注册表读取失败：${e instanceof Error ? e.message : String(e)}`,
            items: [],
          }
        }
        // 归一 + 去重是**同一个函数**（`normalizeWorkspaceEntities`），由离线验证直接覆盖
        return { available: true, items: normalizeWorkspaceEntities(entities) }
      },
      // 【ConvFusion.com】登录：保存凭据（走 settings 用户层）
      setConfig: (patch) => persistConfig(patch),
      // ConvFusion.com 请求在**宿主**侧发出：服务器未开 CORS，且凭据是 secret
      // （见 `server-client.ts` 文件头）。这里注入全局 fetch，测试可替换。
      fetchImpl: globalThis.fetch as unknown as import('./server-client.js').FetchLike,
      // 插件版本（package.json 单一来源）：设置页显示 + GitHub 更新检查共用。
      // 与 UA 同源（`convfusionUA`），改版本只改 package.json 一处。
      version: pkg.version,
      // 「研究进展」按钮按**会话自己的工作区**判定是否研究项目（权威来源，见 session-workspace.ts）
      resolveSessionWorkspace: (sessionId) => resolveSessionWorkspace(ctx, sessionId),
      // 【数据与服务】的轨迹状态：设置页没有会话身份时，退化为"最近一次研究根"
      currentResearchWorkspace: resolveCurrentWorkspace,
      trajectory,
      ...(connection && typeof connection.requestRejection === 'function'
        ? {
            reject: (req: {
              method?: string | undefined
              url?: string | undefined
              headers: Record<string, string | string[] | undefined>
            }) =>
              connection.requestRejection({
                headers: req.headers,
                method: req.method ?? 'GET',
                url: req.url ?? '/',
              }),
          }
        : {}),
    })

    // 先注册（可能抛），再把 disposer 交给 effect —— 分两步是为了让"注册失败"
    // 能被 try/catch 抓住并升级成日志，而不是被 effect 吞掉。
    //
    // ⚠️ **插件重挂载时的竞态（2026-10-23 实际踩到）**：DSH 的
    // `webServer.register()` 遇到同路径会**抛 duplicate prefix route**，而它的
    // disposer 是**按路径** `table.delete(path)` 删除的。于是"新实例先注册、旧实例
    // 后卸载"的顺序会变成：
    //
    //   1. 新实例 register → 抛 duplicate（旧条目还在）→ 我们放弃注册；
    //   2. 旧实例的 disposer 随后把那条路径删掉 → **路由彻底没了**。
    //
    // 症状是"工具/技能/上下文都正常，但设置页报 401/读取失败，直到重启宿主"
    // （0.2.0 与 0.2.1 的 webServer 代码一致，属既有健壮性缺口，不是升级引入）。
    // 处理：撞上 duplicate 时**退避重试**（旧条目消失后就能拿到），有上限、可取消。
    let disposeRoute: (() => void) | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const ROUTE_RETRY_LIMIT = 20
    const ROUTE_RETRY_MS = 250
    const registerRoute = (): void => {
      attempts += 1
      try {
        disposeRoute = webServer.register({
          kind: 'prefix',
          path: SETTINGS_ROUTE_PREFIX,
          handler: handler as unknown as (req: unknown, res: unknown) => void | Promise<void>,
        })
        ctx.logger?.info(
          `[convfusion] settings route ready: ${SETTINGS_ROUTE_PREFIX}` +
            (attempts > 1 ? ` (第 ${attempts} 次尝试)` : ''),
        )
        return
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        const duplicate = /duplicate .*route/i.test(message)
        if (duplicate && attempts < ROUTE_RETRY_LIMIT) {
          ctx.logger?.warn(
            `[convfusion] ${SETTINGS_ROUTE_PREFIX} 被旧实例占用（插件重挂载竞态），` +
              `${ROUTE_RETRY_MS}ms 后重试（第 ${attempts}/${ROUTE_RETRY_LIMIT} 次）：${message}`,
          )
          retryTimer = setTimeout(registerRoute, ROUTE_RETRY_MS)
          // 计时器不能独自把进程钉住（宿主可能在重挂载中途退出）
          ;(retryTimer as unknown as { unref?: () => void }).unref?.()
          return
        }
        // 静默失败是这里最坏的形态（曾经就是）：宁可吵，也不要"看起来成功了"。
        ctx.logger?.error(`[convfusion] ${SETTINGS_ROUTE_PREFIX} 路由注册失败：${message}`)
      }
    }
    registerRoute()
    cctx.effect(() => () => {
      try {
        if (retryTimer !== undefined) clearTimeout(retryTimer)
      } catch {
        /* 卸载路径必须健壮 */
      }
      try {
        disposeRoute?.()
      } catch {
        /* 卸载路径必须健壮 */
      }
    }, 'convfusion:settings-route')
  })

  // ── 服务注册（供设置页 / 调试观察；**不**参与决策）─────────────────────
  // ⚠️ 必须是 `ctx.provide()` 而不是 `ctx.set()`：`set()` 只能改写**已经存在**的
  // 服务，用来首次发布会抛 `cannot set property "convfusion" without provide`，
  // 而插件加载是全有或全无的 —— 整个 profile 起不来（2026-09-12 实际发生）。
  // `provide()` 由当前 fiber 持有、随 fiber 卸载自动回收。
  ctx.provide('convfusion', {
    research,
    events: bridge,
    // 配置与定制路径用 getter：设置页改文件名后，调试读取立刻反映新值
    get config() {
      return currentConfig()
    },
    get customizationPath() {
      return resolveCustomizationPath(currentConfig())
    },
    customizationStore,
    systemLibrary: systemLibraryStatus(),
  })

  const ws = resolveCurrentWorkspace()
  ctx.logger?.info(
    '[convfusion] Stage 1 runtime mounted — research context + skill provider + event bridge' +
      (isResearchWorkspace(ws) ? ` · workspace ${ws}` : ' · (not a research workspace)'),
  )
}
