/**
 * ConvFusion 2.0 — 三个会话 Tab 的**闸门**（按会话条件注册 / 注销）
 *
 * ```text
 * 对话 | 轨迹 | 研究进展（19） | 科V社区（20） | GPU 主机（21）
 *                └─ 只在研究工作区出现，一起注册 / 一起注销
 * ```
 *
 * ## 为什么会有这么一个文件
 *
 * 用户 2026-10 拍板：两个 ConvFusion 页面都放进会话 tab（顶部的两个按钮随之移除，
 * 「只留 tab」），**只在当前会话的工作区是有效研究工作区时**才出现 —— 判据就是宿主
 * `progress/workspace` 的 `research`（按会话自己的 cwd 判定）。而 `conversation.view`
 * 的 roster 是**全局**的：
 *
 * ```text
 * dsh-client-ui-conversation: viewTabs()
 *   for (entry of slots.entries("conversation.view"))
 *     if (entry.id === "trajectory" && !developerTools) continue   ← 唯一的"按会话"过滤，且是硬编码的
 *     tabs.push({ id, label })
 * ```
 *
 * 也就是说 **tab 条没有"按会话显隐"的接口**（roster 由所有会话共用，选中哪个 tab 才是按会话存的）。
 * 所以"只在研究工作区显示"只能通过**随当前显示的会话注册 / 注销这几条**实现。
 *
 * ## 「当前显示的会话」怎么拿（不自己造全局状态）
 *
 * 用会话服务里 DSH 自己就在用的判据：`list.byId` 中 `retainedBy.mainView > 0` 的那一个
 * （`dsh-client-ui-workspace` 三处、`dsh-client-ui-layout` 的 DocumentTitle 都这么算；
 * `ui-workspace` 的 `replaceMain()` 正是以 `source: 'mainView'` 保留被显示的会话）。
 * 保留态一变，服务会推送新的 list 快照，所以订阅它就能跟上会话切换。
 *
 * ## 注销是安全的（已核实，不会留空白）
 *
 * 会话的视图选择按会话持久化（`dsh.conversation.<sessionId>.view`）。当我们的条目被注销：
 *
 * ```text
 * DefaultConversationViews:  active = resolveActiveView(tabs, store.view)
 *                            viewId = view ?? active?.id          // 主面板的 <Views /> 不带 view
 * resolveActiveView:         tabs 里找不到 → 回落到 chat
 * ```
 *
 * ⇒ 被我们条目选中过的会话**回落到显示对话**（不是空白页），且 `store.view` 未被改写
 * （`restoreView()` 只 `activate`，只有点击 tab 的 `selectView()` 才写 store）；
 * 条目重新注册后 `store.view` 仍是我们的 id ⇒ **自动恢复**。注销/重注册因此是自愈的。
 *
 * ## 六条纪律
 *
 * 1. **失败即隐藏**：没有会话服务、宿主不可达、协议号过旧 → 不注册（不猜）。
 * 2. **按会话缓存判定**：再次进入已知的研究会话时**同步**注册，不留"先闪一下对话"的窗口；
 *    未知会话则等探针（一次本机 POST）返回后再注册。
 * 3. **只有明确的答案才改状态**：探针返回 `research: false` 才注销；异常一律按"否"处理。
 * 4. **不碰别人的槽位**：只注册/注销自己这几条 `conversation.view`。
 * 5. **百分比进 tab 文案**：`research` 与百分比来自**同一次**探针，所以面板没挂载时 tab 上也有数；
 *    而 roster 只在槽位/语言变化时重读 label —— 数值变了必须**重注册**（`applyAnswer()`），
 *    没变则一动不动（不抖 roster）。⚠️ 重注册会**重建 tab 正文**（DSH 按 entry 对象给 React key，
 *    新 entry ⇒ 新 key ⇒ remount），所以：同一次例行重判**不先摘**条目（`registeredSessionId`），
 *    且任何弹窗开着时**推迟**这次文案更新（`isOtherModalOpen()`）—— 否则用户正在填的对话框会被冲掉。
 * 6. **一次注册 / 一次注销**：两个 tab 同进同退，任何时刻 roster 里要么两条都在、要么都不在。
 *
 * 轮询：注册期间挂一个 `PROGRESS_REFRESH_MS` 的低频定时器（工作区与资产都可能变），
 * 它随插件卸载一起清掉 —— 没 tab 的时候不问宿主。
 */

import React from 'react'
import { CONVFUSION_LOCALE_NS, type Translate } from './i18n/index.js'
import { fetchSettingsSend } from './settings.js'
import { PROGRESS_REFRESH_MS, ResearchProgressView, readProgressValue } from './progress-panel.js'
import { isOtherModalOpen } from './modal-state.js'
import { CommunityView } from './community-view.js'
import { GpuHostsView } from './gpu-view.js'

/* ════════════════════════════════════════════════════════════════════════
 * 契约（镜像，不 import DSH 客户端包：见 ./index.tsx 文件头第 2 条）
 * ════════════════════════════════════════════════════════════════════════ */

/** 「研究进展」tab 的 id。 */
export const PROGRESS_VIEW_ID = 'convfusion-progress'

/**
 * 「研究进展」的排序键。
 *
 * 官方两个 tab：`chat` = 0、`trajectory` = 10；我们的两个排在它们之后，
 * 其中研究进展 = **19**、科V社区 = **20**（用户 2026-10 指定：研究进展在科V社区之前）。
 */
export const PROGRESS_VIEW_ORDER = 19

/** 「科V社区」tab 的 id。 */
export const COMMUNITY_VIEW_ID = 'convfusion-community'

/** 「科V社区」的排序键（20，紧接研究进展之后）。 */
export const COMMUNITY_VIEW_ORDER = 20

/** 「GPU 主机」tab 的 id。 */
export const GPU_VIEW_ID = 'convfusion-gpu'

/**
 * 「GPU 主机」的排序键（21）—— 三个 ConvFusion tab 依次排在官方两个之后：
 *
 * ```text
 * 对话(0) | 轨迹(10) | 研究进展(19) | 科V社区(20) | GPU 主机(21)
 * ```
 *
 * ⚠️ 与另外两个 tab **同进同退**（同一个 `show()` 循环注册）：台账里要么三条都在、
 * 要么都不在。GPU 是账号级资源，但入口跟着"研究工作区"走 —— 与 codex 把 GPU 放在
 * 工作台 tab 里的取舍一致（用户 2026-12 拍板）。
 */
export const GPU_VIEW_ORDER = 21

/** 我们占用的槽位 key（两个 tab 都在这一槽位里）。 */
export const CONVFUSION_VIEW_SLOT = 'conversation.view'

/** 一行会话摘要里我们**只用**这两个字段（其余字段不镜像，避免跟着上游漂）。 */
interface SessionRowLike {
  id?: string
  retainedBy?: Record<string, number> | undefined
}

/** 会话服务的最小切片（`ctx.sessions` 的公开面）。 */
export interface SessionsLike {
  list: {
    getSnapshot(): { byId?: Record<string, SessionRowLike> | undefined }
    subscribe(listener: () => void): () => void
  }
}

/** 我们一条 `conversation.view` 的注册项（字段与 DSH `SlotRegisterOptions` 同形）。 */
export interface ConvFusionViewRegistration {
  name: string
  id: string
  order: number
  label: () => string
  locale: string
}

/** 一个 tab 的声明：id / 顺序 / 文案（可读进度值）/ 正文组件。 */
export interface ConvFusionTabSpec {
  id: string
  order: number
  /**
   * 文案：拿得到百分比时带上它（「研究进展 62%」）。
   *
   * ⚠️ roster 只在**槽位变更 / 语言切换**时重读 label，所以数值变化时必须
   * **重新注册**一次这条目 —— 见 `applyAnswer()` 里的 percent 比较。
   */
  label: (percent: string | undefined) => string
  component: unknown
}

/** 一次探针的答案：是不是研究工作区 + 可选的成熟度折算（tab 文案用）。 */
export interface GateAnswer {
  research: boolean
  /** 已格式化的百分比（如 `62%`）；宿主没给报告时为 undefined。 */
  percent?: string | undefined
}

interface SlotsLike {
  inject(key: string, fn: () => void | (() => void)): unknown
  /**
   * 注册项写具体形状而**不是** `Record<string, unknown>`：DSH 的 `SlotRegisterOptions`
   * 是 interface（无隐式索引签名），`Record<string, unknown>` 会让它不可赋值。
   */
  register(options: ConvFusionViewRegistration, component: unknown): () => void
}

/** 闸门用得上的那部分客户端上下文（镜像，不 import DSH 包）。 */
export interface ConvFusionHost {
  slots: SlotsLike
  /** 读服务（不声明依赖）。⚠️ 默认 strict：提供者未 ACTIVE 时返回 undefined。 */
  get?(name: string): unknown
  /** cordis 作用域注入：服务 ACTIVE 后回调。闸门用它等服务，而不是读一次就放弃。 */
  inject?(deps: string[], callback: (scope: ConvFusionHost) => void): unknown
  /** 可选日志（诊断用；缺省静默）。 */
  logger?: { warn?(message: unknown): void } | undefined
}

/**
 * 一个真的会话服务长什么样。
 *
 * 形状不对就当作"没有"：宁可不显示 tab，也不要让闸门在半路上抛出一个异步异常
 * （那种失败是静默的 —— 不注册、不报错、也没有 tab）。
 */
function asSessions(value: unknown): SessionsLike | undefined {
  const candidate = value as SessionsLike | undefined
  const list = candidate?.list
  if (typeof list?.getSnapshot !== 'function' || typeof list.subscribe !== 'function') return undefined
  return candidate
}

/** 从宿主读会话服务（严格：提供者未 ACTIVE 就是 undefined）。 */
function readSessions(host: ConvFusionHost): SessionsLike | undefined {
  return asSessions(host.get?.('sessions'))
}

/* ════════════════════════════════════════════════════════════════════════
 * 纯函数（可离线测试）
 * ════════════════════════════════════════════════════════════════════════ */

/**
 * 「当前显示在中央列的那个会话」。
 *
 * 与 DSH 自己一致：`retainedBy.mainView > 0` 的那一行。拿不到就返回 `undefined`
 * （没有会话被显示 → 不该有 tab）。
 */
export function currentMainSessionId(list: { byId?: Record<string, SessionRowLike> | undefined } | undefined): string | undefined {
  const rows = list?.byId
  if (!rows) return undefined
  for (const row of Object.values(rows)) {
    if ((row?.retainedBy?.mainView ?? 0) > 0 && typeof row.id === 'string') return row.id
  }
  return undefined
}

/* ════════════════════════════════════════════════════════════════════════
 * 闸门
 * ════════════════════════════════════════════════════════════════════════ */

/* ════════════════════════════════════════════════════════════════════════
 * 闸门
 * ════════════════════════════════════════════════════════════════════════ */

export interface ConvFusionGateOptions {
  /** DSH Slot 标准注入（`ctx.locale.bind(CONVFUSION_LOCALE_NS)`）。 */
  t: Translate
  /** 会话服务（**显式覆盖**：正常路径由闸门自己从宿主读/等）。 */
  sessions?: SessionsLike | undefined
  /** 判定实现（缺省 = 问宿主 `progress/workspace`）。可注入以便离线测试。 */
  probe?: ((sessionId: string) => Promise<GateAnswer>) | undefined
  /** 要一起注册/注销的 tab（缺省 = 研究进展 + 科V社区）。 */
  tabs?: readonly ConvFusionTabSpec[] | undefined
}

/** 百分比文本（与 `./progress-panel.js` 里的 `pct()` 同一个口径：四舍五入到整数）。 */
export function percentText(overall: number | undefined): string | undefined {
  return typeof overall === 'number' && Number.isFinite(overall) ? `${Math.round(overall * 100)}%` : undefined
}

/**
 * 默认判定：宿主答案 = 答案。
 *
 * 与「研究进展」面板同一个端点、同一份数据 —— tab 文案里的百分比也从这里取，
 * 这样"tab 上有数"不依赖面板是否被挂载。任何异常 / 协议过旧 / 非研究 → `research: false`。
 */
async function defaultProbe(sessionId: string): Promise<GateAnswer> {
  try {
    const probe = readProgressValue(await fetchSettingsSend('progress/workspace', { sessionId }))
    if (probe.kind !== 'shown') return { research: false }
    return { research: true, percent: percentText(probe.report?.overall) }
  } catch {
    return { research: false }
  }
}

/**
 * 三个 tab 的声明（顺序即 `order`：研究进展 19 → 科V社区 20 → GPU 主机 21）。
 *
 * @param t - 绑定到 convfusion namespace 的翻译函数。
 */
export function convfusionTabSpecs(t: Translate): readonly ConvFusionTabSpec[] {
  return [
    {
      id: PROGRESS_VIEW_ID,
      order: PROGRESS_VIEW_ORDER,
      label: (percent) =>
        percent === undefined ? t('progress.name') : t('progress.tab.label', { percent }),
      component: ResearchProgressView as unknown as React.ComponentType<unknown>,
    },
    {
      id: COMMUNITY_VIEW_ID,
      order: COMMUNITY_VIEW_ORDER,
      label: () => t('community.entry.label'),
      component: CommunityView as unknown as React.ComponentType<unknown>,
    },
    {
      id: GPU_VIEW_ID,
      order: GPU_VIEW_ORDER,
      label: () => t('gpu.name'),
      component: GpuHostsView as unknown as React.ComponentType<unknown>,
    },
  ]
}

/**
 * 视口可见性来源（与 `./nav-icon.js` 同一套防御写法：环境不支持 DOM 时返回空实现，
 * 离线测试可以喂一个极小的假 document）。
 */
function visibilitySource(): {
  onVisible: (callback: () => void) => () => void
} {
  const doc = (globalThis as unknown as { document?: Document | undefined }).document
  if (doc === undefined || typeof doc.addEventListener !== 'function') {
    return { onVisible: () => () => {} }
  }
  return {
    onVisible: (callback) => {
      const handler = (): void => {
        if (doc.visibilityState === 'visible') callback()
      }
      doc.addEventListener('visibilitychange', handler)
      return () => doc.removeEventListener('visibilitychange', handler)
    },
  }
}

/**
 * 装上闸门：跟随当前显示的会话，决定 `conversation.view` 里我们这几条在不在。
 *
 * @param host - 客户端上下文（用到 `slots`；`get`/`inject`/`logger` 可选：读不到会话服务时靠它们等/报）。
 * @param options - 文案注入、（可选的）会话服务覆盖、判定实现、tab 列表。
 */
export function installConvFusionTabs(host: ConvFusionHost, options: ConvFusionGateOptions): void {
  // ① 服务已在（apply 依赖了 sessions；HMR 重载时也一定在）→ 直接装上。
  const immediate = options.sessions ?? readSessions(host)
  if (immediate !== undefined) {
    attach(host, immediate, options)
    return
  }
  // ② 还没就绪（例如调用方没有把 sessions 写进 inject）→ **等服务**，而不是读一次就放弃。
  //    这是 2026-10 那次"冷启动后两个 tab 静默消失"的根因修复：cordis 的 `ctx.get` 默认
  //    strict，提供者 fiber 未 ACTIVE 时返回 undefined；`ctx.inject` 才会等到它就绪。
  if (typeof host.inject === 'function') {
    host.inject(['sessions'], (scope) => {
      const late = readSessions(scope)
      if (late !== undefined) attach(host, late, options)
      else host.logger?.warn?.('[convfusion] sessions service has an unexpected shape: session tabs not registered.')
    })
    return
  }
  // ③ 既读不到、又不会等 → 不注册（不猜），但留一条诊断，免得下次又是静默消失。
  host.logger?.warn?.('[convfusion] sessions service unavailable: session tabs not registered.')
}

/** 真正装上闸门（拿到会话服务之后）。 */
function attach(
  host: ConvFusionHost,
  sessions: SessionsLike,
  options: ConvFusionGateOptions,
): void {
  const probe = options.probe ?? defaultProbe
  const tabs = options.tabs ?? convfusionTabSpecs(options.t)
  // 会话 → 答案（本页生命周期内）。缓存让"再次进入已知会话"**同步**注册。
  const cache = new Map<string, GateAnswer>()
  const { onVisible } = visibilitySource()

  host.slots.inject(CONVFUSION_VIEW_SLOT, () => {
    /** 当前已注册条目的注销函数（空 = 没注册）。 */
    let disposeEntries: Array<() => void> = []
    /** 已注册时用的百分比 —— 变了就重注册，让 roster 重读 label。 */
    let registeredPercent: string | undefined
    /**
     * 已注册条目**是为哪个会话**注册的（`undefined` = 没注册 / 不知道）。
     *
     * 用途只有一个：分得清"同一次重判"和"换了会话"。
     * - 换会话 → 先摘掉（宁可晚出现一次，也不在非研究会话里闪出一个 tab）；
     * - 同一个会话的例行重判（60 秒轮询 / 窗口重新可见）→ **保持注册不动**，
     *   答案回来再落定。这条是 2026-11 那个 bug 的正面修复：旧写法每次重判都先
     *   `hide()`，于是 tab 正文被**卸载再挂载**（`applyAnswer` 之后的重注册会拿到新的
     *   entry 对象，而 DSH 按 entry 对象给 React key ⇒ 这是 remount，不是 re-render），
     *   用户正在填的对话框随之消失。
     */
    let registeredSessionId: string | undefined
    let disposed = false
    /** 竞态护栏：每次判定自增，异步探针回来时只认最新一代。 */
    let generation = 0
    /** 轮询句柄（仅在注册期间存在 —— 没 tab 就不必问宿主）。 */
    let poll: number | undefined

    const show = (percent: string | undefined, sessionId: string | undefined): void => {
      if (disposed || disposeEntries.length > 0) return
      registeredPercent = percent
      registeredSessionId = sessionId
      for (const spec of tabs) {
        disposeEntries.push(
          host.slots.register(
            {
              name: CONVFUSION_VIEW_SLOT,
              id: spec.id,
              order: spec.order,
              // label 是**读取时求值**的 thunk，所以它必须读"当前"百分比；
              // 数值变化由 `applyAnswer()` 用重注册来触发 roster 重算。
              label: () => spec.label(registeredPercent),
              locale: CONVFUSION_LOCALE_NS,
            },
            spec.component,
          ),
        )
      }
    }

    const hide = (): void => {
      for (const dispose of disposeEntries) dispose()
      disposeEntries = []
      registeredPercent = undefined
      registeredSessionId = undefined
    }

    /**
     * 落定一次判定结果：该显示就显示，百分比变了就重注册（tab 文案跟着变）。
     *
     * ⚠️ **重注册 = 重建 tab 正文**（DSH 的 roster 按 entry 对象给 React key）。
     * 所以有弹窗开着时**推迟**这一次文案更新：留着旧的注册项（标签上那个百分比暂时旧一点，
     * 下一次判定会补上），不要为了一个数字把用户正在填的对话框冲掉。
     */
    const applyAnswer = (answer: GateAnswer, sessionId: string | undefined): void => {
      if (!answer.research) {
        hide()
        return
      }
      if (disposeEntries.length > 0 && answer.percent === registeredPercent) return
      if (disposeEntries.length > 0 && isOtherModalOpen()) return
      hide()
      show(answer.percent, sessionId)
    }

    /**
     * 判定一次。
     *
     * @param force - 忽略缓存，重新问宿主（窗口重新可见 / 轮询时用：工作区与资产都可能刚变）。
     */
    const decide = async (force = false): Promise<void> => {
      const generationAt = ++generation
      try {
        const sessionId = currentMainSessionId(sessions.list.getSnapshot())
        if (sessionId === undefined) {
          hide()
          return
        }
        const known = force ? undefined : cache.get(sessionId)
        if (known !== undefined) {
          // 已知答案 → 同步落定（进入会话时不等探针，避免闪一下对话）
          applyAnswer(known, sessionId)
          return
        }
        /*
         * 未知会话 **或换了会话**：先不显示（宁可晚出现一次，也不在非研究会话里闪出一个
         * tab），等探针。同一个会话的例行重判则**保持注册** —— 见 `registeredSessionId`。
         */
        if (registeredSessionId !== sessionId) hide()
        const answer = await probe(sessionId)
        if (disposed || generationAt !== generation) return
        cache.set(sessionId, answer)
        applyAnswer(answer, sessionId)
      } catch (error) {
        // 判定失败 → 摘掉这一轮的 tab（fail closed），并留一条诊断。
        // 不这样做的话，异常会变成**未处理的 rejection**：界面无提示、tab 状态还可能停在错的答案上。
        hide()
        host.logger?.warn?.(`[convfusion] session tab decision failed: ${String(error)}`)
      }
    }

    const offList = sessions.list.subscribe(() => {
      void decide()
    })
    const offVisible = onVisible(() => {
      /*
       * 弹窗开着时不重判（与下面的轮询同一个理由）：切回窗口是最常见的"重判"时刻，
       * 而重判有可能为了新百分比重注册 ⇒ 把用户正在填的对话框冲掉。
       */
      if (isOtherModalOpen()) return
      void decide(true)
    })
    // 低频轮询：tab 文案里的百分比要跟上研究资产的变化（与面板同一个间隔常数）。
    poll = globalThis.setInterval(() => {
      // 弹窗开着时不重判：重注册会把 tab 正文（含用户正在填的对话框）重建一遍。
      if (!isOtherModalOpen()) void decide(true)
    }, PROGRESS_REFRESH_MS)
    void decide()

    return () => {
      disposed = true
      generation += 1
      if (poll !== undefined) globalThis.clearInterval(poll)
      poll = undefined
      offList()
      offVisible()
      hide()
    }
  })
}
