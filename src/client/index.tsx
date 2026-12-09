/**
 * ConvFusion 2.0 — browser half（设置页 + 顶部品牌入口 + 两个会话 Tab）
 *
 * 这个文件只做装配：
 *
 * ```text
 * settings.section                       ← 【设置】-【ConvFusion】（本体在 ./settings.js）
 * conversation.session.header.utilities  ← 顶部「图标 + 科V社区」（order -1，本体在 ./community-panel.js）
 * conversation.view                      ← 会话 Tab「研究进展」（order 19，本体在 ./progress-panel.js）
 *                                        ← 会话 Tab「科V社区」（order 20，本体在 ./community-view.js）
 *
 * 会话 Tab 是**条件注册**的（只在研究工作区出现），闸门在 ./convfusion-tab.js。
 * 顶部入口是**品牌入口**（任何会话都有，2026-10 用户要求恢复，位置在「…」之前）。
 * ```
 *
 * ## 两个容易踩的坑（重建时必看，来自 v0.1.5 的实测记录）
 *
 * 1. `inject` 里的**每一个**服务都必须真实存在。任一缺失，整个客户端条目会停在
 *    `pending (waiting for service: X)` —— 界面不出现，且不会被当成错误报出来。
 *    数据面走同源 `fetch`，因此这里只需要渲染用的两个服务。
 * 2. `slots` / `configForms` 由 DSH 的客户端包提供，不 value-import 它们 ——
 *    它们本来就是 bundle 的 external，import 值只会在运行期炸。
 */

import type React from 'react'
import logoUrl from '../../assets/favicon.svg'
import { CONVFUSION_LOCALE_NS, dictionaries, type Translate } from './i18n/index.js'
import { ConvFusionProjectSettings, loadSettingsState } from './settings.js'
import { applyNavIcon, installNavIcon } from './nav-icon.js'
import { COMMUNITY_BUTTON_ORDER, ConvFusionComButton } from './community-panel.js'
import { CommunityView } from './community-view.js'
import {
  COMMUNITY_VIEW_ID,
  COMMUNITY_VIEW_ORDER,
  CONVFUSION_VIEW_SLOT,
  GPU_VIEW_ID,
  GPU_VIEW_ORDER,
  PROGRESS_VIEW_ID,
  PROGRESS_VIEW_ORDER,
  convfusionTabSpecs,
  currentMainSessionId,
  installConvFusionTabs,
  percentText,
} from './convfusion-tab.js'
import {
  ResearchProgressPanel,
  ResearchProgressView,
  readProgressValue,
  shortenPath,
} from './progress-panel.js'
import { GpuHostsPanel } from './gpu-panel.js'
import { GpuHostsView } from './gpu-view.js'
import { GPU_BUTTON_ORDER, ConvFusionGpuButton } from './gpu-button.js'

/** 供离线测试直接调用（bundle 的 `apply`/`inject` 之外再导出这些）。 */
export { loadSettingsState, applyNavIcon, installNavIcon, logoUrl }
export { preferredCategory, preferredSection, preferredSkill } from './settings.js'
/** 【ConvFusion.com】这一页的正文：设置页与会话 Tab 两处共用同一份（离线验证也要能拿到）。 */
export { CommunityTab, DownloadDialog } from './settings.js'
/**
 * 两个**没有 hook** 的对话框（状态都在 `CommunityTab` 里）——导出给离线自检**真的渲染**
 * 一遍：资金池不够时按钮是否禁用、余额弹窗是否真的分列两池，这些只有遍历产出的树才算数。
 */
export { AcceptConfirmDialog, TokenDialog } from './settings.js'
/**
 * 发布确认对话框：同样**无 hook**（状态都在 `CommunityTab` 里），导出给离线自检渲染 ——
 * "【更新】时不出现挂牌价、首次发布才出现"这条只有遍历产出的树才算数。
 */
export { PublishDialog } from './settings.js'
/** 退出登录确认框（无 hook）：离线渲染断言"取消 / 确认两个动作都在、文案走 i18n"。 */
export { SignOutConfirmDialog } from './settings.js'
/**
 * 上传清单的**目录树**：纯逻辑 + 纯渲染，导出给离线自检（`verify-settings-page.mjs`
 * 直接构建树、并渲染第一层/展开后的行 —— "目录整枝勾选"这条交互只有遍历产出的树才算数）。
 */
/**
 * 【指导中】的"能不能下载"与"下载哪一侧"：**同一份**判据，导出给离线自检跑真值表
 * （v0.6.7 的 bug 就是提示与按钮各算一套 —— 现在两者必须指向同一个函数）。
 */
/**
 * 导师出题的**挂牌价**行（纯视图）：离线自检直接渲染，断言"档位来自服务器 / 默认入门档 /
 * 自定义可填 / 非法时把原因说清"这些只有遍历产出的树才算数。
 */
export { PriceGuideRow, askingFeeText } from './settings.js'
/**
 * 【价格体系】面板（纯视图）：离线自检直接渲染，断言"等级价来自服务器 / 推荐不等于成交 /
 * 其他支出说明齐全"这些只有遍历产出的树才算数。
 */
export { PricingPanel } from './settings.js'
/** 【数据与服务】面板（纯视图）：离线自检渲染 DCRM + 轨迹授权/状态/退出。 */
export { DataServicesPanel } from './settings.js'
export { defaultPriceOf, priceOptionsOf, normalizePrice, validatePrice, formatTokenYuan } from './price-guide.js'
export {
  canDownloadProposal,
  canUploadProposal,
  downloadSideCount,
} from './settings.js'
export { CategoryFileTreeView } from './settings.js'
/**
 * 「展开配额截断后哪些文件是新出现的」：两个对话框（发布 / 回传）共用同一份判据，
 * 导出给离线自检跑真值表（差集算错就会把用户手动取消的勾重新勾上）。
 */
export { newlyListedFiles } from './settings.js'
/**
 * 「谁在弹窗里」（`./modal-state.js`）：导出给离线自检断言"弹窗开着时轮询/重注册跳过"。
 */
export { enterModal, exitModal, isOtherModalOpen, openModalIds } from './modal-state.js'
export { buildUploadTree, folderState, nodeFilePaths, treeFilePaths } from './upload-tree.js'
export { readProgressValue, shortenPath }
/** 顶部品牌入口（本体单独导出：离线验证直接渲染它，不必穿透整页容器）。 */
export { COMMUNITY_BUTTON_ORDER, ConvFusionComButton }
/** 两个会话 Tab 的正文（面板本体单独导出：离线验证直接渲染它，不必穿透整页容器）。 */
export { ResearchProgressPanel }
export { ResearchProgressView }
/**
 * GPU 主机面板 / 会话 Tab 正文 / 顶部入口 + 纯逻辑（离线自检直接渲染/求值）。
 * 三个入口渲染的是**同一份** `GpuHostsPanel`。
 */
export { GpuHostsPanel }
export { GpuHostsView }
export { GPU_BUTTON_ORDER, ConvFusionGpuButton }
export { canUseHost, gpuSpecText, networkReady } from './gpu-panel.js'
export { CommunityView }
/**
 * 「整合提示词」的构建（**纯函数**）：离线自检直接调它断言模板与占位符，
 * 不必去渲染整个对话框。
 */
export { syncCommandLine } from './sync-command.js'
/** 闸门（按会话条件注册 / 注销）与它的常量。 */
export {
  COMMUNITY_VIEW_ID,
  COMMUNITY_VIEW_ORDER,
  CONVFUSION_VIEW_SLOT,
  GPU_VIEW_ID,
  GPU_VIEW_ORDER,
  PROGRESS_VIEW_ID,
  PROGRESS_VIEW_ORDER,
  convfusionTabSpecs,
  currentMainSessionId,
  installConvFusionTabs,
  percentText,
}

/* ════════════════════════════════════════════════════════════════════════
 * 服务的结构化契约（镜像，不 import：见文件头第 2 条）
 * ════════════════════════════════════════════════════════════════════════ */

interface ScopeSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: { customizationFile?: string; customizationDir?: string } | undefined
  writable: boolean
}

interface SettingsScopeLike {
  getSnapshot(): ScopeSnapshot
  subscribe(listener: () => void): () => void
  /** 0.2.0 起写操作返回"宿主是否接受"，不再是无返回值的 `void`。 */
  set(field: string, value: unknown): Promise<boolean>
  unset(field: string): Promise<boolean>
}

interface SlotRegisterOptions {
  name: string
  id?: string
  order?: number
  label?: () => string
  locale?: string
  inject?: () => Record<string, unknown>
  priority?: number
  /**
   * chain 型槽位（如 `conversation.chat.turnTail`）的选择器：
   * 按升序尝试，**首个返回非 null** 的条目渲染，全为 null 则回落到拥有者的默认。
   *
   * ⚠️ **不要用它做"按会话判定"**：selector 只拿得到 owner props（例如 turnTail 的
   * `{turn, seq, openFile}`），**不含会话身份**；用它路由就得引入进程级全局变量，
   * 结果会命中所有会话（2026-09 实测故障，见 `progress-panel.tsx` 文件头）。
   * 按会话的显隐请用 **session 作用域的 list 槽位**（组件能拿到 `sessionId`）。
   */
  select?: (owner: unknown) => unknown | null
}

interface SlotsService {
  inject(key: string, fn: () => unknown): unknown
  register(options: SlotRegisterOptions, component: unknown): () => void
}

interface ClientContext {
  slots: SlotsService
  /**
   * DSH 0.2.0 的设置服务。
   *
   * ⚠️ **旧 `settingsScope.bind({ namespace })` 已被整体删除**：0.2.0 里客户端
   * 服务名与形状都变了，换成 `configForms.get(entryId)`（`entryId` = **profile 条目
   * id**，与宿主 `SettingsForms.update` 的 `ns` 是同一个值）。
   *
   * ⚠️ 服务名写错的后果**不是报错**：cordis 的 fiber 会因为 inject 的服务缺失而
   * 永久停在 `INACTIVE`，`apply` 从不执行 —— 整页（设置页 + 进展面板）静默消失。
   * 所以这里的名字必须与新宿主一致。
   */
  configForms: {
    get(entryId: string): SettingsScopeLike
  }
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind(namespace: string): Translate
  }
  effect(callback: () => void | (() => void), label?: string): void
  /**
   * 读一个服务而**不**声明依赖。
   *
   * ⚠️ cordis 的这个方法默认 `strict = true`：提供者 fiber 不是 ACTIVE 时返回
   * `undefined`（源码 `_getImpl`）。所以**不能**用它做"启动时读一次"的判定 ——
   * 2026-10 实测：闸门这样读 `sessions`，冷启动时读不到，两个 tab 静默消失
   * （HMR 重载时其它插件已 ACTIVE，所以只在那里正常）。要用的服务请写进 `inject`。
   *
   * ⚠️ 也**不要**写成 `ctx.X`：Cordis 的 get 代理会把「未 inject 的属性访问」抛成
   * `cannot get property "X" without inject`，而客户端条目 apply 抛错 = 整页加载失败
   * （2026-09-12 实际发生：DSH 里报 `Failed to load plugins / dsh-convfusion`）。
   */
  get(name: string): unknown
  /**
   * cordis 的**作用域注入**：等服务到位（ACTIVE）后在子作用域里回调。
   *
   * 本插件用它兜住"服务还没就绪"的窗口 —— 而不是读一次就放弃。失败只影响这个回调，
   * 不像 `inject` 数组那样会把整个客户端条目卡在 `pending`。
   */
  inject(deps: string[], callback: (scope: ClientContext) => void): unknown
  /** 可选日志（诊断用；缺省静默）。 */
  logger?: { warn?(message: unknown): void } | undefined
}

/**
 * 硬依赖。
 *
 * ⚠️ `sessions` 是**必须**列在这里的（2026-10 实测踩过）：cordis 的 `ctx.get(name)`
 * 默认 `strict = true` —— 提供者 fiber 不是 ACTIVE 时返回 `undefined`。全新启动时
 * 我们的 apply 可能早于会话控制器激活，于是"读一次就放弃"会让两个 tab **静默消失**
 * （HMR 重载时其它插件早已 ACTIVE，所以那时是好的）。声明成依赖 = 等它就绪。
 * 这也是 DSH 自己的写法：`dsh-client-ui-workspace` 的 inject 里就有 `"sessions"`。
 */
export const inject = ['slots', 'configForms', 'locale', 'sessions']

/**
 * 【设置】导航里的位置。
 *
 * 官方：General `0` / Models `10` / Plugins `15`；同目录的 Additive 用 `50`。
 * ConvFusion 取 `60` —— **排在 Additive 之后**，且不与任何现有条目抢位置。
 */
const SECTION_ORDER = 60

export function apply(ctx: ClientContext): void {
  ctx.effect(
    () => ctx.locale.register(CONVFUSION_LOCALE_NS, dictionaries),
    'convfusion: browser dictionaries',
  )
  const t = ctx.locale.bind(CONVFUSION_LOCALE_NS)
  // 设置命名空间 = **profile 条目 id**（`cordis.patch.yml` 的 `id: convfusion`）。
  const scope = ctx.configForms.get('convfusion')

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'convfusion',
        order: SECTION_ORDER,
        label: () => t('settings.nav'),
        locale: CONVFUSION_LOCALE_NS,
        inject: () => ({ scope }),
      },
      ConvFusionProjectSettings as unknown as React.ComponentType<unknown>,
    ),
  )

  // ── 顶部品牌入口（图标 + 科V社区；order -1 = 「…」之前）──────────────────
  //
  // 2026-10 用户要求恢复：顶部要有一个**看得见**的 ConvFusion 入口（品牌效果），
  // 位置在右上角「…」（更多操作）**之前**。
  //
  // ⚠️ 顺序靠 `order` 排，不靠 DOM 补丁：官方那两个占用（open-in-app -10、
  // schedule-catalog -5）在更左边，「…」（session-log-export）**没写 order** ⇒ 取默认 0。
  // 所以我们取 -1，正好落在「…」左侧。改数字前先读 `./community-panel.js` 的文件头。
  //
  // 与三个会话 Tab 的区别：它**不按工作区判定**（账号 / 研究网络在任何会话都可能要用），
  // 因此不经过 `installConvFusionTabs` 那套闸门，直接注册一条。
  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'convfusion-community',
        order: COMMUNITY_BUTTON_ORDER,
        locale: CONVFUSION_LOCALE_NS,
      },
      ConvFusionComButton as unknown as React.ComponentType<unknown>,
    ),
  )

  // ── 顶部「GPU 主机」入口（order -0.5：科V社区右侧、「…」左侧）──────────────
  //
  // 显示规则与「科V社区」**相同**：任何会话都可见（不按工作区判定）。
  // 排序必须落在 (-1, 0) 之间 —— DSH 的槽位排序是 `(a.order ?? 0) - (b.order ?? 0)`，
  // 小数合法；改成 0 会跑到「…」右侧。见 `./gpu-button.js` 文件头。
  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'convfusion-gpu-header',
        order: GPU_BUTTON_ORDER,
        locale: CONVFUSION_LOCALE_NS,
      },
      ConvFusionGpuButton as unknown as React.ComponentType<unknown>,
    ),
  )

  // ── 三个会话 Tab（研究进展 19 → 科V社区 20 → GPU 21；**只在研究工作区出现**）──
  // 为什么要一整套闸门：`conversation.view` 的 roster 是**全局**的（所有会话共用，
  // 唯一的按会话过滤是官方硬编码的 trajectory + 开发者工具开关），所以"只在研究工作区
  // 显示"只能靠**随当前显示的会话注册 / 注销**实现。判据用宿主 `progress/workspace`
  // 的 `research`（主机按会话自己的 cwd 判定）；tab 文案里的百分比也取自同一次探针，
  // 因此面板没挂载时 tab 上也有数。会话服务缺失（老宿主）→ 一条都不注册：宁可不显示，也不猜。
  // ⚠️ 顶部只留品牌入口（科V社区 + GPU 主机）：研究进展仍在 tab 上（它按会话的工作区判定，
  // 挂在顶部就得引入跨会话全局状态，那是 v0.5.2 的故障根因）。
  // `sessions` 走 inject 依赖（见上面的说明），闸门内部仍会"读不到就等服务"再兜一层。
  installConvFusionTabs(ctx, { t })

  // ── 导航图标 ────────────────────────────────────────────────────────
  // 壳层的导航图标是硬编码的（只有 models / agent-presets / plugins 有专属图标），
  // 外部插件无法通过 slot 契约提供 —— 详见 `./nav-icon.js` 的说明。
  // 这是一个**纯装饰性**补丁：失效即静默，可随壳层改版随时删除。
  try {
    installNavIcon(logoUrl)
  } catch {
    /* 装饰失败绝不影响设置页功能 */
  }
}
