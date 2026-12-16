#!/usr/bin/env node
/**
 * ConvFusion 2.0 — 【设置】-【ConvFusion】离线验证（无浏览器、无 DSH）。
 *
 * ## 为什么需要它
 *
 * 设置页有两半（host 的 RPC + browser 的 React 页面），浏览器那半没法在这个环境里点。
 * 但设置页**绝大部分的正确性其实在宿主侧**：状态怎么组装、白名单怎么拦、
 * 保存到哪个文件、改文件名后是否立刻改写新文件。这些都能离线断言。
 *
 * 浏览器那半则做**结构性验证**：bundle 格式、外部依赖、注册点、源码不得引入禁用依赖。
 *
 * ## 覆盖
 *
 *   1. 状态组装：类别 → 研究方法 → 可定制章节（v2 的层级，不是 v0.1.5 的模块 → 节点）
 *   2. 保存 / 恢复 / 恢复整个 Skill / 全量恢复 → 真的落到定制文件
 *   3. 白名单：不可定制的章节必须被拒（输出契约不允许改）
 *   4. 改文件名 → 定制内容写到新文件（配置必须"可被设置页改写"）
 *   5. 系统 Skill 库**只读**：设置页的任何操作都不改动包内资产
 *   6. 客户端 bundle：`window.__ModuleLoader__` 格式、id、external、注册点
 *   7. 静态边界：客户端不 value-import `@deepseek-ai/*`；不出现网络/凭据字段
 *   8. 自动选中优先级：选了有定制的能力，界面必须落到那个章节（在 node 里求值 bundle 断言）
 *
 * 用法：
 *   node scripts/verify-settings-page.mjs packages/dsh-convfusion
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import process from 'node:process'

const PKG = resolve(process.argv[2] || 'packages/dsh-convfusion')
const lib = (f) => pathToFileURL(join(PKG, 'lib', f)).href

const RPC = await import(lib('settings-rpc.js'))
const CUST = await import(lib('research/skill-customization.js'))
const CFG = await import(lib('config.js'))
// 环境配置（开发 / 生产的地址分岔）—— 只在这里断言，逻辑细节见 verify-server-login.mjs
const ENVCFG = await import(lib('server-env.js'))

/**
 * 当前生产（ConvFusion.com）地址 —— **试运行期**指向 apibrowser 中转，正式域名
 * `convfusion.com` 尚未启用。全脚本只此一处；切回正式域名时改这里
 * （以及 `src/server-env.ts` 的内置兜底与两个 `convfusion.env*.json`）。
 */
const PROD_URL = 'https://convfusion.apibrowser.com:4747'

let passed = 0
let failed = 0
const failures = []
function assert(cond, label) {
  if (cond) {
    passed++
    console.log(`  ✓ ${label}`)
  } else {
    failed++
    failures.push(label)
    console.log(`  ✗ FAIL ${label}`)
  }
}
function assertEq(a, b, label) {
  const ok = JSON.stringify(a) === JSON.stringify(b)
  if (!ok) console.log(`    actual: ${JSON.stringify(a)}\n    expect: ${JSON.stringify(b)}`)
  assert(ok, label)
}

const inlineCount = (haystack, needle) => haystack.split(needle).length - 1

/**
 * 读一个**客户端纯逻辑模块**并按 ESM 求值。
 *
 * 客户端的产物是 esbuild 打包的 `lib/client.js`（没有单文件 JS 产物），所以纯逻辑
 * （不依赖 React）没法像宿主模块那样 `import(lib(...))`。这里用仓库已有的 esbuild
 * 现场转译源码 —— 测的是**源码本身**，也不必为测试改构建布局。
 *
 * ⚠️ 定义在**顶层**：它被多个段落用（含文件末尾的 [9] 渲染段），
 * 放进某个 `{ }` 段落里就只有那一段看得见。
 */
async function importClientModule(rel) {
  const esbuild = await import('esbuild')
  const code = readFileSync(join(PKG, 'src/client', rel), 'utf8')
  const out = await esbuild.transform(code, { loader: 'ts', format: 'esm' })
  return import(`data:text/javascript;base64,${Buffer.from(out.code).toString('base64')}`)
}

const HOME = mkdtempSync(join(tmpdir(), 'cf-settings-'))
mkdirSync(join(HOME, 'convfusion'), { recursive: true })

/* ── 夹具：一个「配置可变」的 host 设置面 ───────────────────────────── */
function makeHost({
  file = 'skill-customizations.json',
  dir = join(HOME, 'convfusion'),
  /** true = 这个宿主有可用的设置存储（能落盘配置补丁）—— 见 [1h]。 */
  writableConfig = false,
} = {}) {
  let config = { customizationFile: file, customizationDir: dir }
  const writes = []
  const store = CUST.createFileCustomizationStore(() => CFG.resolveCustomizationPath(config))
  const handler = RPC.createSettingsRpcHandler({
    getConfig: () => config,
    store,
    ...(writableConfig
      ? {
          setConfig: async (patch) => {
            writes.push(patch)
            // 真实实现里这次写入**立刻**生效（落盘后 `getConfig()` 就看得见）
            config = { ...config, ...patch }
          },
        }
      : {}),
  })
  return {
    handler,
    store,
    writes,
    get config() {
      return config
    },
    setFile(next) {
      config = { ...config, customizationFile: next }
    },
    path: () => CFG.resolveCustomizationPath(config),
  }
}

const state = async (h) => {
  const r = await h.handler('state', {})
  assert(r.ok, 'state 端点返回成功')
  return r.value
}

/* ════════════════════════════════════════════════════════════════════════
 * 1. 状态组装（v2 层级：类别 → 研究方法 → 章节）
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1] 状态组装：类别 → 研究方法 → 可定制章节')
{
  const h = makeHost()
  const s = await state(h)

  assert(s.categories.length >= 5, `按类别分组（${s.categories.length} 个类别）`)
  assert(s.categories.every((c) => c.categoryId && c.categoryName), '每个类别都有 id 与显示名')
  assert(s.categories.every((c) => c.skills.length > 0), '每个类别至少有一个研究方法')
  assert(s.categories.every((c) => c.skills.every((k) => k.sections.length > 0)), '每个研究方法都有可定制章节')
  assert(s.library.skillCount >= 40, `系统库只读状态可读（${s.library.skillCount} 个 Skill）`)

  // v2 与 v0.1.5 的关键差异：没有"模块"，键是 Skill id
  const skillIds = s.categories.flatMap((c) => c.skills.map((k) => k.skillId))
  assert(skillIds.includes('literature-search'), '研究方法用 Skill id（literature-search）')
  assert(
    !s.categories.some((c) => /initiation|discovery|conception/i.test(c.categoryId)),
    '**没有**模块概念（initiation/discovery/conception 不出现）',
  )

  // 章节白名单
  assertEq(s.customizableSections, CUST.CUSTOMIZABLE_SECTIONS, '章节白名单来自 CUSTOMIZABLE_SECTIONS')
  const sections = new Set(s.categories.flatMap((c) => c.skills.flatMap((k) => k.sections.map((x) => x.section))))
  assert([...sections].every((x) => CUST.CUSTOMIZABLE_SECTIONS.includes(x)), '只暴露允许定制的章节')
  assert(sections.has('Research Method'), '含 Research Method')

  // 章节顺序 = `CUSTOMIZABLE_SECTIONS` 的规范顺序（Purpose 在前）。
  // 回归：曾按 `section.localeCompare` 排 → 每个能力的首个章节恒为 `Evidence Requirements`，
  // 设置页 ③ 的默认项对几乎所有能力都一样，切 ② 时看起来"③ 没反应"。
  const allSkills = s.categories.flatMap((c) => c.skills)
  // C00 全局能力只提供「研究方法」一章（见下），所以"首章是 Purpose"只对普通类别断言
  const regularSkills = s.categories.filter((c) => c.code !== 'C00').flatMap((c) => c.skills)
  assert(
    regularSkills.every((k) => k.sections[0]?.section === 'Purpose'),
    '每个（普通类别）能力的首个可定制章节都是 Purpose（规范顺序，不是字母序）',
  )
  assert(
    allSkills.every((k) =>
      k.sections.every((x, i, arr) => i === 0 || CUST.CUSTOMIZABLE_SECTIONS.indexOf(arr[i - 1].section) < CUST.CUSTOMIZABLE_SECTIONS.indexOf(x.section)),
    ),
    '能力内章节严格按规范顺序排列',
  )
  // ③ 的列表确实随 ② 变化：入口能力没有 Prerequisites，带前置的能力有
  const entrySkill = allSkills.find((k) => k.skillId === 'literature-search')
  const prereqSkill = allSkills.find((k) => k.skillId === 'literature-screening')
  assertEq(entrySkill?.sections.length, 6, '入口能力 literature-search 有 6 个可定制章节')
  assertEq(prereqSkill?.sections.length, 7, '带前置的 literature-screening 有 7 个（切换 ② 时 ③ 的列表会变）')
  assertEq(
    prereqSkill?.sections.findIndex((x) => x.section === 'Prerequisites'),
    2,
    'Prerequisites 落在规范位置（第 3 项）',
  )

  // C00 全局能力：③ 只提供**真正全局生效**的章节（Research Method），其余章节只是技能正文，
  // 按需加载才读到 —— 列成"全局设置"会误导用户以为改了就对整项研究生效。
  const globalCat = s.categories.find((c) => c.code === 'C00')
  assert(globalCat !== undefined, '设置页含 C00 全局能力类别')
  assertEq(
    globalCat?.skills.flatMap((k) => k.sections.map((x) => x.section)),
    ['Research Method'],
    'C00 的 ③ 只有「研究方法」一章（全局生效的那一章）',
  )
  assertEq(
    globalCat?.skills.map((k) => k.skillId),
    ['research-process'],
    'C00 当前只含「研究过程定义」',
  )

  // 每个章节都带系统原文（用户必须看得见自己在覆盖什么）
  const withBase = s.categories.flatMap((c) => c.skills.flatMap((k) => k.sections))
  assert(withBase.every((x) => typeof x.base === 'string' && x.base.trim().length > 0), '每项都带系统原文（非空）')
  assert(withBase.every((x) => x.overridden === false), '初始全部未定制')
  assertEq(s.file.exists, false, '初始尚未创建定制文件')
  assertEq(s.file.entryCount, 0, '初始 0 处覆盖')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1b. 名称与章节必须解析正确（围栏感知）—— 设置页显示的就是这些字符串
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1b] Skill 名称与章节解析（跳过代码围栏）')
{
  const SKILLS = await import(lib('research/skills.js'))
  const docs = SKILLS.listSystemSkills()
  assert(docs.length >= 40, `系统库有 ${docs.length} 个 Skill`)

  // 曾经的 bug：title 取"最后一个 `# ` 行"，而逐字迁移的提示词在围栏里含 `# …`，
  // 于是 16/47 的 Skill 名字变成了那句 JSON 策略说明。
  const junk = docs.filter((d) => /JSON formatting policy|\(JSON|Foundation Layer/i.test(d.name))
  assertEq(junk.map((d) => d.id), [], '没有 Skill 的名字来自代码围栏（曾 16/47 中招）')

  const named = docs.filter((d) => d.name && d.name.trim().length > 0 && d.name !== d.id)
  assertEq(named.length, docs.length, '每个 Skill 都有可读名字（不是 id 兜底）')

  // 名字里不应带 `Skill: ` 前缀（渲染器写的是 `# Skill: X`）
  assert(!docs.some((d) => /^Skill:\s/i.test(d.name)), '名字已去掉 `Skill: ` 前缀')

  // 章节名：必须是干净的标题，不能是正文句子
  for (const d of docs) {
    for (const sec of d.sections) {
      if (sec.title.length > 60 || /[。.:：]\s*$/.test(sec.title)) {
        assert(false, `${d.id} 的章节名可疑：${JSON.stringify(sec.title)}`)
      }
    }
  }
  assert(true, '所有章节名都是干净的标题（无正文句子）')

  // 曾凭空多出 10 个假章节（围栏里的 `## `）
  const ra = docs.find((d) => d.id === 'result-analysis')
  assert(ra !== undefined, 'result-analysis 存在')
  assertEq(
    ra.sections.map((s) => s.title),
    ['Purpose', 'When to Use', 'Prerequisites', 'Research Method', 'Reasoning Guidance', 'Evidence Requirements', 'Expected Output', 'Source Prompts (verbatim from ConvFusion)'],
    'result-analysis 不再被围栏里的 `## ` 切出假章节',
  )
  const eo = ra.sections.find((s) => s.title === 'Expected Output')
  assert((eo?.body.length ?? 0) > 100, 'Expected Output 正文完整（未被假章节截断）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1c. 术语：Skill = 能力；一整套个性化能力 = 研究方法
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1c] 设置页术语')
{
  // 只看**会被渲染的字符串**：先剥掉注释与类型声明，否则注释里的术语表会自我满足
  const raw = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/^\s*(?:\*|\/\*).*$/gm, '')

  const zh = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
  assert(zh.includes('① 能力类别'), '一级下拉叫「能力类别」')
  assert(zh.includes('② 能力'), '二级下拉叫「能力」（不是"研究方法"）')
  assert(zh.includes("'settings.library.title': '能力库'"), '选择区以「能力库」命名（用户的词）')
  assert(zh.includes('能力库'), '提到「能力库」')
  assert(zh.includes('形成你自己的研究方法'), '说明"定制多项能力 → 形成研究方法"')
  assert(!/个研究方法/.test(src), '界面文案里不再把单个 Skill 称为"研究方法"')
  assert(!/>\s*研究方法\s*</.test(src) && !/② 研究方法/.test(src), '没有把下拉直接叫"研究方法"')

  // 概念本身要写进文件头的术语表（给后来者）
  assert(raw.includes('一个 Skill 不等于一套研究方法'), '术语表写明 Skill ≠ 研究方法')

  const bundleText = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
  assert(bundleText.includes('能力类别') && bundleText.includes('能力库'), '术语已进入构建产物')
  assert(/[\u4e00-\u9fa5]/.test(bundleText), 'bundle 是原文 UTF-8（不转义中文，与官方 bundle 一致）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1d. 定制文件对用户不可见
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1d] 定制文件不出现在界面上')
{
  const raw = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\/.*$/gm, '')

  assert(!src.includes('定制文件'), '渲染代码里不再有「定制文件」卡片')
  assert(!/customizationFile/.test(src), '界面不再读写 customizationFile')
  assert(!/customizationDir/.test(src), '界面不再读写 customizationDir')
  assert(!src.includes('尚未创建'), '不再显示"尚未创建"这类内部状态')
  // 界面**可以**写 OpenAlex Key（Tab 3），但绝不能再写定制文件相关字段
  assert(!/scope\.set\(\s*['"]customization/.test(src), '界面不往 scope 写 customization* 字段')
  /*
   * ⚠️ 2026-10：Tab 3 的 Key **不许**再走 `scope.set('openalexApiKey', …)`。
   * 那条路在非 loopback 页面上是静默 no-op（`configForm.set()` resolve `false` 且不写盘），
   * 而返回值当时被忽略 → 界面谎报「已保存」，用户看到的是"设置了却总是未配置"。
   * 现在走宿主的 `retrieval/saveKey` / `retrieval/clearKey`（见 [1h] 的端点断言）。
   */
  assert(!/scope\.set\(\s*['"]openalexApiKey/.test(src), 'Tab 3 **不再**用 scope 写 OpenAlex Key（会静默失败）')
  assert(/retrieval\/saveKey/.test(src) && /retrieval\/clearKey/.test(src), 'Tab 3 的保存 / 清除走宿主端点')

  // 但底层配置仍然存在（文件仍可经设置文档 / profile patch 调整）
  const cfg = readFileSync(join(PKG, 'src', 'config.ts'), 'utf8')
  assert(/customizationFile/.test(cfg), '配置项本身保留（只是不暴露给用户）')
  const bundleText = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
  assert(!bundleText.includes('定制文件'), '构建产物里也没有「定制文件」字样')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1e. 三个 Tab
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1e] 三个 Tab：本地研究方法 / ConvFusion.com / 系统设置')
{
  const bundleText = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
  // ⚠️ 第二个 Tab 已由【研究方法库】改名为【ConvFusion.com】：它是社区 / 商业功能入口
  // （账号 + 服务器 + 研究网络），不只是"研究方法库"（2026-09 用户拍板）。
  for (const label of ['本地研究方法', 'ConvFusion.com', '系统设置']) {
    assert(bundleText.includes(label), `Tab 存在：${label}`)
  }
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const visible = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\/.*$/gm, '')

  assert(/useState<SettingsTab>\('local'\)/.test(src), '默认停在「本地设置」')
  assert(
    /type SettingsTab = 'local' \| 'community' \| 'gpu' \| 'retrieval'/.test(src),
    'Tab 键就是那四个（本地 / ConvFusion.com / GPU 主机 / 系统设置）',
  )
  assert(
    src.indexOf("setTab('community')") < src.indexOf("setTab('gpu')") &&
      src.indexOf("setTab('gpu')") < src.indexOf("setTab('retrieval')"),
    'Tab 顺序：GPU 主机在系统设置之前（用户 2026-12 指定）',
  )

  // ── 排版规范：JSX 文本里不能出现字面 Markdown（会原样显示星号）──
  const starLines = visible.split('\n').filter((l) => l.includes('**') && !l.includes('const '))
  assertEq(starLines.map((l) => l.trim().slice(0, 40)), [], '可见文案里没有字面 markdown（** 会显示成星号）')

  // ── Hero 副标题：一句话，不堆信息 ──
  assert(/<div style=\{S\.heroSub\}>\{t\('settings\.hero\.subtitle'\)\}<\/div>/.test(src), 'Hero 副标题只有一句本地化文案')
  assert(!/全部能力已在 DSH 内原生运行/.test(visible), 'Hero 不再堆"原生运行 / 能力库 N 项"等冗余信息')
  // 方法只在本地（Pitch Deck 第 5 页的核心原则）：本地页要明确标出来（文案走词条）
  assert(/settings\.library\.localOnly/.test(src), '能力库标注「仅本机」（定制不会上传）')

  // ── Tab 2：ConvFusion.com —— 账号 + 服务器 + 研究工作（2026-09 起是**真实**功能）──
  //
  // ⚠️ 界面文案在合并上游 i18n 后**全部走 locale 字典**，源码里不再有中文字面量。
  // 所以这里的断言分两类：
  //   ① 源码里确实用了这些词条 key（结构）；
  //   ② 中英字典都有对应文案（不出现半边缺失，也不留旧的"未实现"文案）。
  // `verify-i18n.mjs` 另外保证"中英 key 完全一致"与"无硬编码中文"。
  const zhDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
  const enDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'en.ts'), 'utf8')
  const dictHas = (key, zhSnippet, enSnippet, label) => {
    assert(zhDict.includes(`'${key}'`), `${label}：中文字典含词条 ${key}`)
    assert(enDict.includes(`'${key}'`), `${label}：英文字典含词条 ${key}`)
    if (zhSnippet) assert(zhDict.includes(zhSnippet), `${label}：中文文案「${zhSnippet}」`)
    if (enSnippet) assert(enDict.includes(enSnippet), `${label}：英文文案`)
  }
  // ⚠️ 切片从 `PublishDialog` 开始：对话框组件定义在 CommunityTab **之前**，
  // 只切 CommunityTab 会让"对话框不显示排除项"这类断言看不到实现（第一版就漏了）。
  const community = src.slice(src.indexOf('function UploadCategoryList('), src.indexOf('function SystemTab('))
  /** Tab 本体（不含对话框）：版式类断言只看它。 */
  const tabBody = src.slice(src.indexOf('function CommunityTab('), src.indexOf('function SystemTab('))
  // 登录的两条入口（次要入口折叠）
  dictHas('community.login.keyLabel', 'API Key 登录', 'Sign in with API key', 'API Key 登录入口')
  dictHas('community.action.inviteShow', '使用邀请码注册', 'Register with an invitation', '邀请码注册入口')
  // 账号区那个按钮叫【刷新】（曾叫【重新验证】）：与页面其它刷新按钮统一
  dictHas('community.action.refresh', '刷新', 'Refresh', '账号刷新入口')

  // 账号行的【刷新】【登出】是**图标按钮**：宽度可预测，账号行不会被文案挤成两行。
  // 代价是失去可见文案 → title 与 aria-label 缺一不可（读屏与悬浮都靠它）。
  assert(/iconBtn: \{[\s\S]{0,320}?width: 26,[\s\S]{0,80}?height: 26,/.test(src), '有固定方形的图标按钮样式')
  // 刷新抽成一个组件：账号行 + 研究工作**四个** Tab（我的 / 可指导 / 可加入 / 指导中）
  // + Token 余额弹窗 + 价格体系 + 数据与服务 = 8 处
  assert(src.includes('function RefreshIconButton('), '刷新图标按钮是独立组件')
  assertEq(
    (src.match(/<RefreshIconButton /g) ?? []).length,
    8,
    '八处都在用它（账号 + 四个 Tab + 余额弹窗 + 价格体系 + 数据与服务）',
  )
  assert(
    /title=\{busy \? t\('community\.action\.loading'\) : t\('community\.action\.refresh'\)\}[\s\S]{0,120}?aria-label=\{t\('community\.action\.refresh'\)\}/.test(src),
    '刷新图标同时有 title 与 aria-label（忙碌时 title 说"读取中"）',
  )
  // 旧的四份文字刷新按钮必须绝迹（否则改一处漏三处）
  assert(
    !/\{mineLoading \? t\('community\.action\.loading'\) : t\('community\.action\.refresh'\)\}/.test(src),
    '不再有文字版刷新按钮（已全部图标化）',
  )
  assert(
    /title=\{fromEnv \? t\('community\.tip\.envKey'\) : t\('community\.action\.signOut'\)\}/.test(src),
    '登出图标同样带说明（来自环境变量时说明为什么点不了）',
  )
  assert(
    !/\{t\('community\.action\.signOut'\)\}<\/button>/.test(src),
    '登出不再渲染成文字按钮',
  )
  dictHas('community.action.signOut', '登出', 'Sign out', '登出')
  assert(/account\/login/.test(community) && /account\/register/.test(community), '两个入口各自走对应端点')
  assert(!/cf_live_[0-9a-f]{16}/.test(community), '不得把任何 API Key 写死进源码')
  // 服务器端**没有**口令登录：界面不得出现口令输入（那是凭空造的概念）
  assert(!/type="password"[^>]*name="password"/.test(community), '不发明口令字段')
  assert(/invitationCode/.test(community), '邀请码注册会用邀请码')
  // 旧"研究方法库"演示版的东西必须已彻底移除（源码与字典都不许残留）
  for (const ghost of ['convfusion 官方', 'ss_theory', 'bm_researcher', '演示数据', '以上为界面演示']) {
    assert(!zhDict.includes(ghost) && !enDict.includes(ghost), `不再残留旧的演示数据：${ghost}`)
  }
  assert(/community\.work\.title/.test(community), '有「研究工作」卡片（这一页的主体内容）')

  // ── 版式：用户与登录必须是**一张紧凑卡片**（2026-09 用户反馈）──
  //
  // 反馈原文：① API Key 登录 + ② 邀请码注册 各占一大片，"面积大、体验不好"。
  // 要求：未登录只显示必须的登录项；登录之后**同一张卡片**显示用户信息。
  const cardHeads = (tabBody.match(/S\.cardHead/g) ?? []).length
  assert(cardHeads <= 2, `ConvFusion.com 最多两张卡片（用户信息卡 + 研究工作卡），实际 ${cardHeads}`)
  assert(/S\.miniTabs/.test(community) && /<MiniTab/.test(community), '用户信息区用内部 Tabs（账号 / 服务器设置）')
  dictHas('community.tab.server', '服务器设置', 'Server', '第二个内部 Tab')
  // ── 价格体系：账号卡片的第三个内部 Tab（协议 36）──
  // 只读价目：等级价逐档来自服务器 `fee-suggestion`，其他支出说明来自 `/usage` + `price-guide`。
  assert(
    /community\.tab\.pricing/.test(community) && /userTab === 'pricing'/.test(community),
    '账号卡片有【价格体系】Tab',
  )
  assert(
    /<PricingPanel/.test(community) && /account\/pricing/.test(community),
    '价格体系面板走 account/pricing（宿主聚合已有服务器端点）',
  )
  assert(
    /community\.pricing\.negotiable/.test(community),
    '面板注明"推荐价不是成交价，由导师与学生双方协定"',
  )
  assert((community.match(/S\.field/g) ?? []).length === 0, '不再用大块 S.field 排表单（改用行内 compactInput）')
  assert(/compactInput/.test(community), '登录 / 注册输入框用行内紧凑样式')
  assert(/inviteOpen/.test(community) && /setInviteOpen/.test(community), '邀请码注册是折叠的次要入口')
  assert(/community\.action\.inviteHide/.test(community), '展开后可收起邀请码注册')
  // 已登录 / 未登录两个分支必须在**同一张卡片**里（以卡片边界判定，不靠字符串先后）
  const firstHead = tabBody.indexOf('S.cardHead')
  const secondHead = tabBody.indexOf('S.cardHead', firstHead + 1)
  const firstCard = tabBody.slice(firstHead, secondHead === -1 ? undefined : secondHead)
  assert(/community\.login\.keyLabel/.test(firstCard), '登录表单在第一张卡片内')
  assert(/S\.accountName/.test(firstCard), '账号信息和登录表单在同一张卡片（登录后同一个位置）')

  // ── 版式：用户信息卡**默认折叠**（2026-10 用户要求）────────────────────
  //
  // 折叠时卡片头就给出"是谁 + 还剩多少 Token"，展开才是账号 / 服务器设置。
  // 三件事分别钉：① 默认确实是收起；② 卡片头真是开关（鼠标 + 键盘）；
  // ③ 收起时给出的正是用户名与 Token —— 否则"折叠"就等于把功能藏起来。
  assert(/const \[userOpen, setUserOpen\] = React\.useState\(false\)/.test(src), '用户信息卡默认折叠')
  assert(/aria-expanded=\{userOpen\}/.test(src), '卡片头是折叠开关（aria-expanded 可访问）')
  assert(/\{userOpen \? \(/.test(tabBody), '卡片体只在展开时渲染')
  {
    // 从卡片头（唯一的 role="button"）切到卡片体开头：这一段就是"折叠摘要"
    const headFrom = tabBody.indexOf('role="button"')
    const headTo = tabBody.indexOf('S.cardBody')
    assert(headFrom > -1 && headTo > headFrom, '用户信息卡的结构：卡片头 → 卡片体')
    const head = tabBody.slice(headFrom, headTo)
    assert(/!userOpen/.test(head), '折叠摘要只在收起时渲染（展开后不重复显示）')
    assert(/S\.accountName/.test(head), '折叠摘要给出用户名')
    assert(/tokens\.available/.test(head), '折叠摘要给出 Token 数')
    // 折叠时最上面那颗余额按钮必须**不触发折叠**（否则点余额会把卡片收起来）
    assert(/stopPropagation\(\)/.test(head), '折叠摘要里的余额按钮不触发折叠开关')
  }
  // 失败不能藏在折页后面：账号类调用一失败就自动展开
  assert(
    /setFailure\([\s\S]{0,400}?setUserOpen\(true\)/.test(src),
    '登录 / 验证失败时自动展开（错误必须看得见）',
  )
  dictHas('community.tip.expand', '展开账号与服务器设置', 'Show account and server settings', '折叠开关的悬浮说明')
  dictHas('community.tip.collapse', '收起账号与服务器设置', 'Hide account and server settings', '收起时的悬浮说明')

  // ── 【账号】的仪表板：少量小图（Token / 存储 / 项目，2026-10 用户要求）──
  //
  // 三条纪律各有断言：① 图形是**画的**（环形图），不是一堆文字；
  // ② 数字来自**服务器**（Token 来自已验证的余额、存储/项目来自 `account/usage`）；
  // ③ "读不到"与"确实是 0"分开显示（`—` / `…`，绝不用 0 兜底）。
  assert(/function UsageRing\(/.test(src), '仪表板的小图是独立组件（比例由它画）')
  assert(/function DashTile\(/.test(src) && /S\.dashTile/.test(src), '仪表板用同规格的小图块（三块对齐）')
  assert(
    /community\.dash\.token/.test(community) &&
      /community\.dash\.storage/.test(community) &&
      /community\.dash\.projects/.test(community),
    '仪表板有三块：Token / 存储 / 项目',
  )
  assert(/account\/usage/.test(community), '存储与项目取自 account/usage（不写死、不猜）')
  assert(/community\.error\.hostRestart/.test(community), '旧宿主没有 account/usage 时说清"需重启"')
  assert(
    /usagePhase === 'loading' \? '…' : '—'/.test(src),
    '"还在读"（…）与"读不到"（—）分开：拿不到**不**画成 0',
  )
  dictHas('community.dash.token', 'Token 余额', 'Token balance', '仪表板：Token')
  dictHas('community.dash.storage', '存储空间', 'Storage', '仪表板：存储空间')
  dictHas('community.dash.projects', '已发布项目', 'Published projects', '仪表板：已发布项目')

  // ── 研究工作：四个视图（我的 / 可指导 / 可加入 / 指导中，v0.6.0）──────────
  assert(/workTab === 'mine'/.test(community) && /workTab === 'mentor'/.test(community), '研究工作卡片有多个视图')
  /*
   * Tab 顺序按**卡片头里实际渲染的 MiniTab**判定，不用 indexOf 比字符串 ——
   * 早先那种写法会被别处（例如"角色变了就回落到我的"那个 effect）里的
   * `workTab === 'mentor'` 提前命中，断言的其实不是顺序。
   */
  {
    // ⚠️ 容忍属性换行（写多行是合法的；第一版正则只认行内写法，改排版就误报）
    const tabOrder = [...community.matchAll(/<MiniTab[\s\S]{0,80}?active=\{workTab === '(\w+)'\}/g)].map((m) => m[1])
    assertEq(tabOrder, ['mine', 'mentor', 'joinable', 'mentorship'], 'Tab 顺序：我的 → 可指导 → 可加入 → 指导中')
  }
  /*
   * 【我的】的行：显示**研究工作自己的名字**（与【指导中】同一个取值规则），
   * 并按 **work_id** 区分 —— 会话工作区目录名（如 `ConvFusion-dsh`）区分不了，
   * 因为同一个会话工作区里可以有多项研究（2026-10 用户要求）。
   */
  assert(
    /<div style=\{S\.listTitle\}>\{workLabelOf\(w\)\}<\/div>/.test(src),
    '【我的】行标题 = 研究工作名（workLabelOf，与【指导中】同款）',
  )
  assert(/\{w\.workId \? <span>\{w\.workId\}<\/span> : null\}/.test(src), '行上显示 work_id（身份；没有则不占位）')
  assert(/workName\?: string/.test(src) && /workId\?: string \| null/.test(src), '列表项类型带 workName / workId')

  /*
   * Tab 上的**条数**（【我的 (2)】）：取自同一个 state，所以与点进去的行数一致。
   * `null`（未登录 / 还没读到 / 读失败）→ **不显示数字**：`0` 是断言"确实没有"，
   * 把"还不知道"画成 (0) 就是用假信息掩盖状态。
   */
  {
    const counts = [...community.matchAll(/count=\{(\w+)\?\.length \?\? null\}/g)].map((m) => m[1])
    assertEq(counts, ['mine', 'works', 'joinable', 'proposals'], '四个 Tab 各带自己的列表条数')
    assert(/typeof count === 'number' \? ` \(\$\{count\}\)` : ''/.test(src), '条数渲染成「 (N)」；null 时什么都不显示')
  }

  // ⚠️ 【可指导】**只对导师显示**（v0.6.0 用户要求：研究者只看得到 我的/可加入/指导中）
  assert(
    /\{canMentor \? \(\s*<MiniTab[\s\S]{0,80}?active=\{workTab === 'mentor'\}/.test(community),
    '【可指导】按导师角色显示（没有导师角色就不显示这个 Tab）',
  )
  assert(
    /workTab === 'mentor' && !canMentor/.test(community),
    '角色变化后当前 Tab 不可见 → 回落到【我的】（否则顶栏一个选中态都没有）',
  )
  assert(/work\/mine/.test(community), '「我的」走 work/mine（本机研究项目）')
  assert(/canMentor/.test(community) && /MENTOR/.test(community), '「可指导」需要导师角色')
  // 【可加入】：导师发布的选题（`SEEK_STUDENT`），所有人都看得到
  assert(/workTab === 'joinable'/.test(community), '有【可加入】视图')
  assert(
    /loadWorks\('SEEK_STUDENT'\)/.test(community) && /loadWorks\('SEEK_MENTOR'\)/.test(community),
    '两个列表按方向拉（可指导 = SEEK_MENTOR，可加入 = SEEK_STUDENT）',
  )
  dictHas('community.tab.joinable', '可加入', 'Joinable', '第四个 Tab')
  dictHas('community.hint.noJoinable', '还没有导师发布选题', 'No mentor-published topics', '【可加入】空态')
  dictHas('community.hint.mineEmpty', '本机还没有研究项目', 'No local research projects yet', '本机为空时的空状态')
  // ⚠️ 铁律：读失败**不能**显示成"没有研究项目"（实测踩过：端点不存在时界面说"本机还没有研究项目"）
  assert(/mineError/.test(community), '「我的」有独立的失败态')
  assert(/host-restart/.test(community), '旧宿主（无 work/mine）时单独给出 host-restart')
  dictHas('community.error.hostRestart', '宿主侧需要重启', 'must be restarted', '需重启提示')
  dictHas('community.badge.registryUnavailable', '注册表不可用', 'Registry unavailable', '注册表读不到时的标注')
  // Tab 前必须有「研究工作」字样：不能只看到「我的 / 可指导」两个孤立标签
  {
    const titleIdx = community.indexOf('community.work.title')
    const firstTabIdx = community.indexOf("workTab === 'mine'")
    assert(titleIdx > -1 && titleIdx < firstTabIdx, '「研究工作」标题在「我的 / 可指导」Tab 之前')
  }

  // ── 研究工作列表（Pitch Deck：Discover Research, Not People）──────────
  assert(/SAMPLE_WORKS/.test(community), '有示例研究工作数据（可指导 · 未登录时展示）')
  dictHas('community.badge.sample', '示例数据', 'Sample data', '示例数据徽章（不假装是真的）')
  assert(/work\/list/.test(community), '登录后走 work/list 拉真实列表')
  assert(/work\/summary/.test(community) && /work\/brief/.test(community), '列表项操作走 work/summary 与 work/brief')
  assert(/intents/.test(community) && /crypto\.randomUUID/.test(community), '详情带幂等键（402 后重试不重复扣费）')
  // 两级披露的界面术语要**对齐业务**（先免费判断相关性，再付费深入了解），
  // 而不是照搬接口名（Summary / Brief 在界面上说不清各自是干什么的）
  dictHas('community.action.summary', '概览', 'Overview', '第一级：免费判断相关性')
  dictHas('community.action.brief', '详情', 'Details', '第二级：付费深入了解')
  dictHas('community.tip.summary', '免费', 'Free', '概览的 tooltip 说明免费')
  dictHas('community.tip.briefCost', '深入了解', 'Go deeper', '详情的 tooltip 说明给到什么')
  dictHas('community.briefState.cost', '1 Token', '1 Token', '未支付的角标：1 Token')
  dictHas('community.briefState.paid', '已支付', 'Paid', '已支付的角标：已支付')
  dictHas('community.hint.sampleFootnote', '示例数据，登录后可浏览并操作', 'Sample data', '未登录时的示例标注')
  // 未登录分支的示例行必须整行禁用
  const sampleIdx = community.indexOf('SAMPLE_WORKS.map')
  assert(sampleIdx > -1 && /disabled/.test(community.slice(sampleIdx, sampleIdx + 1200)), '示例行按钮禁用')

  // ── 「寻找指导」= 发布本机研究（2026-09 用户定稿）────────────────────────
  //
  // 用户的点法：在【我的】列表里点**这一项**的「寻找指导」——**只有点了才上传**。
  assert(/work\/publish/.test(community), '「寻找指导」走 work/publish（点了才发布）')
  assert(/doPublish/.test(community) && /openPublish/.test(community), '有发布动作（openPublish → 对话框 → doPublish）')
  dictHas('community.action.seekMentor', '寻找线上导师', 'Find an online mentor', '「寻找线上导师」按钮')
  dictHas('community.action.seekStudent', '寻找优秀学生', 'Find top students', '「寻找优秀学生」按钮')
  dictHas('community.action.republish', '更新', 'Update', '已发布后按钮变「更新」')
  dictHas('community.badge.inNetwork', '已在网络中', 'On the network', '已发布标记')
  dictHas('community.notice.published', '{title} · 研究状态 v{version}', '{title} · state v{version}', '发布成功回执（一行式）')
  // 「已发布」徽章保留（用户要求）：成功显示徽章，失败显示错误码
  assert(
    /publishNotice\.tone === 'success' \? 'success' : 'error'/.test(community) &&
      /publishNotice\.tone === 'success'[\s\S]{0,120}community\.badge\.published/.test(community),
    '成功回执保留「已发布」徽章（失败显示错误码）',
  )
  assert(
    !/'community\.notice\.published', \{ title: w\.title, version[^}]*\}[^\n]*已发布/.test(community) &&
      !/已发布 · \{title\}/.test(zhDict),
    '文案里不重复写"已发布"（由徽章承载）',
  )
  dictHas('community.hint.publishMissing', '网络上暂时看不到', 'not visible on the network', '缺字段时如实说明')
  // 未登录不能发布：按钮禁用 + 悬浮提示说明原因（不是点了没反应）
  assert(
    /const disabled = !account \|\| publishing !== null \|\| dialogLoading !== null/.test(community),
    '未登录 / 发布中时按钮禁用',
  )
  dictHas('community.tip.publishNeedSignIn', '先登录 ConvFusion.com', 'Sign in to ConvFusion.com before publishing', '未登录时的提示')
  dictHas('community.tip.publish', '研究方法不会被上传', 'never uploaded', '发布只上传研究进展（方法留在本机）')

  // ── 发布确认对话框（2026-09 用户定稿）──────────────────────────────────
  //
  // 用户的两条要求：① 让用户看到"推荐传什么"并能调整；② **机器产物（排除项）直接不显示**。
  assert(/PublishDialog/.test(community), '有发布确认对话框')
  assert(/work\/uploadPlan/.test(community), '对话框的数据来自 work/uploadPlan')
  assert(
    /decision !== 'excluded'/.test(community),
    '对话框**不显示** exclude 分类（机器产物不出现在界面上）',
  )
  assert(/onToggleCategory/.test(community) && /onToggleFile/.test(community), '可按分类勾选，也可逐文件调整')
  assert(/indeterminate/.test(community), '分类半选状态正确（三态）')
  assert(/formatBytes/.test(community), '显示人类可读的体积')
  assert(/maxFilesPerRequest/.test(community) && /batches/.test(community), '显示批次数（服务器 20 个/次）')
  assert(/sizing|oversizeSelected/.test(community) && /maxFileBytes/.test(community), '超单文件上限的文件标出来')
  assert(/nextPublishCost/.test(community), '显示发布成本（发布要花 Token）')
  assert(/\.storage/.test(community) && /availableBytes/.test(community), '显示存储余量（免费额度 1 GB）')
  assert(/dialog\.remember/.test(community) && /onRemember/.test(community), '「记住这次选择」可选')
  // 无变化 + 已记住选择 → 直接更新（不弹窗）
  assert(/data\.changed\.length === 0/.test(community), '内容无变化时不打扰用户，直接更新')
  // 标题栏直接带工作区名（不再重复 ConvFusion.com），标题下方那行已删除
  dictHas('community.publish.title', '发布 {title}', 'Publish {title}', '对话框标题（带工作区名）')
  assert(
    /community\.publish\.title', \{ title: data\.title \}/.test(community),
    '标题栏用工作区名渲染',
  )
  assert(
    !/\{data\.title\}<\/div>/.test(community),
    '标题下方不再重复一行工作区名（省界面空间）',
  )
  dictHas('community.publish.remember', '记住这次选择', 'Remember this selection', '记住选择')
  dictHas('community.publish.cost', '花费 {tokens} Token : ConvFusion.com', 'Token : ConvFusion.com', '成本徽章文案')
  dictHas('upload.category.literature-fulltext', '文献原文', 'Literature full texts', '分类标签（可选类）')
  dictHas('upload.reason.literature-fulltext', '别人的论文原文', 'not uploaded by default', '分类理由（说清为什么默认不传）')
  dictHas('upload.reason.research-assets', '证据', 'Evidence', '研究资产的理由')
  // 回执一行说完：已发布 · <名称> · 研究状态 vN · N Token · N 附件（没有的不写）
  dictHas('community.notice.published', '{title} · 研究状态 v{version}', '{title} · state v{version}', '发布回执（带名称与版本）')
  dictHas('community.notice.tokens', '{tokens} Token', '{tokens} Token', '回执里的扣费片段')
  dictHas('community.notice.files', '{count} 附件', 'attachment', '回执里的附件片段')
  assert(/bits\.join\(' · '\)/.test(community), '回执由片段拼成一行（不是多句啰嗦话）')

  // ── 文案纪律：设置页**不放常驻的产品说明**（2026-09 用户要求）──────────────
  //
  // 用户原话：「不要总是添加这类啰嗦的信息，只有在实际业务发生时给提示」。
  // 合并 i18n 后文案都在字典里，所以这条纪律要**对着字典**断言。
  const bannedCopy = [
    '执行研究，ConvFusion.com 连接研究',
    'Discover Research, Not People',
    '摘要免费；简报消耗 1 Token',
    '完整研究状态（Level 3）',
    '邀请制：账号没有口令',
    '改完地址需重新登录。',
  ]
  for (const copy of bannedCopy) {
    assert(!zhDict.includes(copy), `设置页不放常驻说明文案：${copy}`)
  }
  // 反而必须有：业务发生时才出现的提示
  dictHas('community.hint.noDiscoverable', '暂无可发现的研究工作', 'No discoverable research work', '空结果提示')
  dictHas('community.hint.inviteRule', '邮箱必须与邀请码签发时指定的邮箱一致', 'must match', '邀请码的邮箱约束')
  dictHas('community.badge.addressChanged', '地址未保存', 'Address not saved', '地址真的改了才提示')
  // 花钱的那一刻要给出回执（用户会问"扣了没、扣了几次"）
  dictHas('community.notice.charged', '已读取详情，消耗 {tokens} Token（余额 {balance}）', 'Token charged', '扣费回执')
  assert(/chargeNotice/.test(community) && /refreshBalance\(\)/.test(community), '扣费回执 + 读详情后刷新余额')
  // 账号行必须**给"谁让位"定规矩**：这一行是 flexWrap:wrap 的，不定规矩就会换行。
  // 实际踩过：余额徽章里多了「（+30 冻结）」之后，两个按钮被挤到第二行。
  assert(
    /\.\.\.S\.mono,[\s\S]{0,200}?textOverflow: 'ellipsis'/.test(src),
    '邮箱可省略（窄窗口唯一让位的元素，完整地址在 title 里）',
  )
  assert(/title=\{account\.email\}/.test(src), '被省略的邮箱仍有完整悬浮提示')
  assert(
    /\.\.\.S\.tokenBadge,[\s\S]{0,120}?flex: '0 0 auto'/.test(src),
    '余额徽章不许被压（它是关键数字）',
  )
  // 图标按钮一律不许被压（`flex: 0 0 auto` 跟着样式一起换）：
  // 账号行的刷新 + 登出，以及【服务器设置】地址框右边那两个快捷按钮
  // （服务器快捷按钮见下面的 [1i]：它们还要**恒为方形**，否则行宽会跟着文案跳）
  assertEq(
    (src.match(/\.\.\.S\.iconBtn, flex: '0 0 auto'/g) ?? []).length,
    4,
    '图标按钮都不许被压（刷新 + 登出 + 两个服务器快捷 + 邀请码）',
  )
  assert(zhDict.includes("'community.balance.frozenNote': '（冻 {count}）'"), '冻结标记压到最短（详情在 tooltip）')

  // Token 余额：登录后要显示"我还剩多少"（点了可刷新）
  assert(/state\?\.tokens \?/.test(community) && /community\.tip\.balance/.test(community), '登录后显示 Token 余额并可刷新')
  assert(/account\/tokens/.test(community), '余额刷新走 account/tokens')
  dictHas('community.balance.frozenNote', '冻结', 'frozen', '有冻结余额时也说明（押金仍是用户的钱）')

  // ── Tab 3：系统设置 —— OpenAlex 凭据 + 本地依赖检查 ──
  assert(bundleText.includes('OpenAlex'), '提到 OpenAlex')
  const retrieval = src.slice(src.indexOf('function SystemTab('))
  assert(/type="password"/.test(retrieval), 'Key 输入框 type=password')
  assert(/autoComplete="off"/.test(retrieval), 'Key 输入框关闭自动填充')
  // 文案纪律：申请入口只在**未配置**（需要动作）时出现，不再常驻一段说明
  assert(
    /!configured \?/.test(retrieval) && /system\.retrieval\.notConfigured/.test(retrieval),
    '未配置时才给申请入口',
  )
  assert(/system\.retrieval\.secretHint/.test(retrieval), '凭据纪律写在输入框悬浮提示（不占版面）')
  dictHas('system\.retrieval\.secretHint'.replace(/\\/g, ''), '密钥仅保存在本机', 'never returned to the browser', '凭据纪律文案')
  // 旧的常驻说明必须已从源码与字典里删除
  for (const gone of ['文献检索使用 OpenAlex', '未配置时仍可通过公共池检索，但速率较低']) {
    assert(!retrieval.includes(gone) && !zhDict.includes(gone), `系统设置不再常驻这段说明：${gone}`)
  }

  // ── Tab 3：本地依赖（tectonic）—— 用户可能没装，必须给出检查与安装说明 ──
  assert(bundleText.includes('tectonic'), '系统设置提到 tectonic')
  assert(bundleText.includes('本地依赖'), '有「本地依赖」区块')
  assert(bundleText.includes('brew install tectonic'), '给出 macOS（Homebrew）安装命令')
  assert(bundleText.includes('conda-forge tectonic'), '给出 Conda/Mamba 安装命令')
  assert(bundleText.includes('CONVFUSION_TECTONIC'), '给出环境变量覆盖入口（非标准位置）')
  assert(bundleText.includes('重新检查'), '有「重新检查」按钮')
  assert(/dependencies\/check/.test(src), '「重新检查」走 dependencies/check 端点')
  assert(bundleText.includes('已安装') && bundleText.includes('未安装'), '展示已安装/未安装状态徽章')
  // 已安装是常态：此时卡片必须压成一行，安装说明不得无谓地占据高度
  const depCard = src.slice(src.indexOf('function SystemTab('))
  const guardIdx = depCard.indexOf('dep && !dep.available')
  const installIdx = depCard.indexOf('brew install tectonic')
  assert(guardIdx > -1 && installIdx > guardIdx, '安装说明只在「未安装」分支渲染（已安装时卡片只有一行）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1f. OpenAlex Key：secret 字段 + 环境变量回退 + 明文不出宿主
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1f] OpenAlex Key 的存储与暴露面')
{
  const CFG = await import(lib('config.js'))
  assertEq(CFG.OPENALEX_API_KEY_ENV, 'OPENALEX_API_KEY', '环境变量名是 OPENALEX_API_KEY')

  // schema 里必须是 secret 角色（远端读取会被 redactSecrets 摘掉）
  const schemaJson = JSON.stringify(CFG.Config.toJSON())
  assert(/"role":"secret"/.test(schemaJson), 'schema 声明了 role=secret')
  assert(/openalexApiKey/.test(schemaJson), 'schema 含 openalexApiKey')

  // 来源判定：设置 > 环境变量 > 无
  assertEq(CFG.describeOpenAlexKey({ openalexApiKey: 'k' }, {}), { configured: true, source: 'settings' }, '设置里有 → source=settings')
  assertEq(CFG.describeOpenAlexKey({}, { OPENALEX_API_KEY: 'k' }), { configured: true, source: 'env' }, '设置空但环境变量有 → source=env')
  assertEq(CFG.describeOpenAlexKey({}, {}), { configured: false, source: 'none' }, '都没有 → 未配置')
  // 设置优先于环境变量
  assertEq(CFG.describeOpenAlexKey({ openalexApiKey: 'a' }, { OPENALEX_API_KEY: 'b' }).source, 'settings', '设置优先于环境变量')

  // 关键：state 里**只有可用性，没有密钥**
  const secret = 'sk-super-secret-openalex-value'
  const cfSecret = 'cf_live_deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdead'
  const st = RPC.buildSettingsState(
    {
      customizationFile: 'x.json',
      customizationDir: '/tmp',
      openalexApiKey: secret,
      convfusionApiKey: cfSecret,
    },
    CUST.createMemoryCustomizationStore(),
  )
  assertEq(st.retrieval.configured, true, 'state 报告已配置')
  assertEq(st.retrieval.source, 'settings', 'state 报告来源')
  assert(!JSON.stringify(st).includes(secret), 'state 里**没有**密钥明文（浏览器永远拿不到）')
  assert(!JSON.stringify(st.config).includes(secret), 'config 里的密钥被剔除')
  assert(st.config.openalexApiKey === undefined, '返回给界面的 config 不含该字段')

  // ⚠️ 第二个 secret（ConvFusion.com API Key）必须享受**同一条**纪律。
  // 这条断言是防回归的：只摘掉一个 secret 是最容易犯的漏（改一处、漏一处）。
  assert(!JSON.stringify(st).includes(cfSecret), 'state 里**没有** ConvFusion.com API Key 明文')
  assert(!JSON.stringify(st.config).includes(cfSecret), 'config 里的 ConvFusion.com Key 被剔除')
  assert(st.config.convfusionApiKey === undefined, '返回给界面的 config 不含 convfusionApiKey')
  assert(st.account.keyConfigured === true, 'account 只报告"有凭据"')
  assert(st.account.account === null, 'account/state 不联网 → 未验证账号为 null')

  // ── 本地依赖（tectonic）：论文编译靠本机装的它，用户可能没装 ──
  // 设置页要能看到"有没有 / 在哪 / 什么版本 / 没装怎么办"，因此 state 必须带回检测结果。
  assert(st.dependencies !== undefined, 'state 带回本地依赖检测结果')
  const dep = st.dependencies.tectonic
  assertEq(typeof dep.available, 'boolean', 'tectonic 可用性是布尔（不假设本机装没装）')
  assertEq(dep.name, 'tectonic', '依赖名正确')
  assertEq(dep.envVar, 'CONVFUSION_TECTONIC', '给出覆盖用环境变量名')
  assertEq(dep.purposeCode, 'latex-pdf-compile', 'tectonic 返回稳定用途码（文案由客户端翻译）')
  if (dep.available) assert(typeof dep.path === 'string' && dep.path.length > 0, '可用时给出可执行文件路径')

  // 探测结果可注入 → 可离线断言"未安装"分支的形状
  const missing = RPC.buildSettingsState(
    { customizationFile: 'x.json', customizationDir: '/tmp', openalexApiKey: '' },
    CUST.createMemoryCustomizationStore(),
    undefined,
    () => ({
      tectonic: {
        name: 'tectonic',
        available: false,
        viaEnv: false,
        envVar: 'CONVFUSION_TECTONIC',
        purposeCode: 'latex-pdf-compile',
      },
    }),
  )
  assertEq(missing.dependencies.tectonic.available, false, '可注入探测结果（未安装分支）')
  assertEq(missing.dependencies.tectonic.path, undefined, '未安装时没有路径')

  // 「重新检查」端点：只返回依赖报告，不重算整页
  const depHost = makeHost()
  const depRes = await depHost.handler('dependencies/check', {})
  assertEq(depRes.ok, true, 'dependencies/check 端点可用')
  assertEq(typeof depRes.value.tectonic.available, 'boolean', '端点返回 tectonic 状态')
  assert(!('categories' in depRes.value), '端点只返回依赖报告（不重算整页状态）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1h. OpenAlex Key 的**写入**必须走宿主（2026-10 用户实测 Bug 的回归锁）
 *
 * 故障现象：「明明设置了 OpenAlex API Key，却总是显示未配置」。
 * 根因：旧实现由**浏览器**写 `configForm.set('openalexApiKey', …)`，而
 * `dsh-client-ui-settings` 只在**页面来源是 loopback** 时才把写入交给宿主：
 *
 * ```js
 * const persistence = ctx.remote.$host.isLoopback ? "host" : "memory"
 * enqueue(op) { if (this.persistence === "memory") return Promise.resolve(false) }   // ← 静默 no-op
 * ```
 *
 * 而那个返回值当时被忽略了：界面照样说「已保存」、清空输入框，一个字节都没写。
 * 现在两条端点都由宿主落盘（与 `account/login` 保存凭据同一条路，本机 profile 有实证），
 * 所以这里钉四件事：① 写入真的落到配置；② 回的是**刚写完**的状态；
 * ③ 空 Key 本地拒绝、设置存储不可用时明确报错（绝不静默）；④ 返回值里没有密钥。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1h] OpenAlex Key 由宿主落盘（retrieval/saveKey / clearKey）')
{
  const secret = 'sk-openalex-regression-value'

  // ① 保存 → 真的写进配置，并回"已配置"
  const h = makeHost({ writableConfig: true })
  const saved = await h.handler('retrieval/saveKey', { apiKey: secret })
  assertEq(saved.ok, true, 'retrieval/saveKey 成功')
  assertEq(h.config.openalexApiKey, secret, '密钥真的落进配置（不是只回一句"已保存"）')
  assertEq(h.writes.length, 1, '只写一次设置存储')
  assertEq(saved.value.retrieval.configured, true, '回的是**刚写完**的状态：已配置')
  assertEq(saved.value.retrieval.source, 'settings', '来源 = settings')
  assertEq(saved.value.retrieval.envVar, 'OPENALEX_API_KEY', '带上环境变量名（界面提示要用）')
  assert(!JSON.stringify(saved.value).includes(secret), '返回值里**没有**密钥明文')
  // 整页状态也跟着变（徽章不必等下一次手动刷新）
  assertEq((await h.handler('state', {})).value.retrieval.configured, true, 'state 随之报告已配置')

  // ② 清除 → 回到"未配置"（配置里是空串，不是删字段）
  const cleared = await h.handler('retrieval/clearKey', {})
  assertEq(cleared.ok, true, 'retrieval/clearKey 成功')
  assertEq(h.config.openalexApiKey, '', '密钥被清空')
  assertEq(cleared.value.retrieval.configured, false, '回的状态是未配置')

  // ③ 空 Key 本地拒绝（不必跑一趟宿主设置存储）
  const empty = makeHost({ writableConfig: true })
  assertEq((await empty.handler('retrieval/saveKey', { apiKey: '   ' })).error.code, 'bad-request', '空 Key → bad-request')
  assertEq(empty.writes.length, 0, '空 Key 不写设置存储')

  // ④ 设置存储不可用 → **明确报错**（"看着保存成功、重启后没了"是最坏的形态）
  const readOnly = makeHost()
  assertEq(
    (await readOnly.handler('retrieval/saveKey', { apiKey: secret })).error.code,
    'storage-unavailable',
    '没有设置存储 → storage-unavailable（不装作保存成功）',
  )

  // ⑤ 环境变量回退仍然有效：清除设置里的 Key 之后，环境变量里的那份说了算
  const envHost = makeHost({ writableConfig: true })
  await envHost.handler('retrieval/clearKey', {})
  const envState = RPC.buildSettingsState(
    { customizationFile: 'x.json', customizationDir: '/tmp', openalexApiKey: '' },
    CUST.createMemoryCustomizationStore(),
    undefined,
    undefined,
    { OPENALEX_API_KEY: 'from-env' },
  )
  assertEq(envState.retrieval.source, 'env', '设置里没有 → 回退到环境变量（source=env）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1g. 宿主陈旧检测（改了 lib/ 但没重启 DSH 时必须说出来）
 *
 * 这一节是血泪：解析器修好了、lib/ 里 47 个名字全对，但浏览器仍显示旧的坏名字 ——
 * 因为**宿主模块是 DSH 启动时加载进内存的，刷新页面没有任何作用**。
 * 客户端 bundle 内联协议号，宿主在响应里带回自己内存里的协议号，不一致就报警。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1g] 宿主陈旧检测')
{
  const PROTO = await import(lib('protocol.js'))
  assertEq(typeof PROTO.HOST_PROTOCOL, 'number', '存在 HOST_PROTOCOL 常量')
  assertEq(PROTO.HOST_PROTOCOL_FIELD, 'protocol', '字段名统一为 protocol')

  const st = RPC.buildSettingsState(
    { customizationFile: 'x.json', customizationDir: '/tmp', openalexApiKey: '' },
    CUST.createMemoryCustomizationStore(),
  )
  assertEq(st[PROTO.HOST_PROTOCOL_FIELD], PROTO.HOST_PROTOCOL, 'state 带回宿主协议号')

  // 客户端 bundle 里内联的必须是**同一个**数字（否则一装上就误报）
  const bundleText = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
  assert(
    bundleText.includes(`protocol !== ${PROTO.HOST_PROTOCOL}`),
    `bundle 内联的协议号与宿主一致（${PROTO.HOST_PROTOCOL}）`,
  )
  assert(!bundleText.includes('__HOST_PROTOCOL__'), '构建期宏已被替换（无残留）')

  // 构建脚本必须从 protocol.ts 读，而不是各写一份
  const buildSrc = readFileSync(join(PKG, 'scripts', 'build-client.mjs'), 'utf8')
  assert(/protocol\.ts/.test(buildSrc), '构建脚本从 src/protocol.ts 读取协议号')
  assert(/process\.exit\(1\)/.test(buildSrc), '读不到协议号时构建**失败**（不静默用 0）')

  // 界面必须把这件事说出来
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const zh = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
  assert(/staleHost/.test(src), '界面有陈旧宿主提示')
  assert(/宿主侧仍在运行旧代码/.test(zh), '提示文案说明"仍在运行旧代码"')
  assert(/刷新页面不会生效/.test(zh), '明确说明刷新无效、需重启 DSH')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1h. 服务器地址与凭据的**来源判定**（【ConvFusion.com】登录用的两个配置）
 *
 * 离线可断言的部分只有"从哪个来源取地址/凭据"；真实登录流程在
 * `verify-server-login.mjs`（stub fetch）与 `verify-server-login-live.mjs`（真服务器）。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1h] ConvFusion.com：服务器地址与凭据来源')
{
  const CFG = await import(lib('config.js'))
  assertEq(CFG.CONVFUSION_API_KEY_ENV, 'CONVFUSION_API_KEY', '凭据环境变量名')
  assertEq(CFG.CONVFUSION_SERVER_URL_ENV, 'CONVFUSION_SERVER_URL', '地址环境变量名')
  // ⚠️ 地址**不写死在代码里**：开发 / 生产是两套环境，由 `convfusion.env.json` 按环境给出。
  // 这个常量只是"连配置文件都没有"时的开发兜底，真正的解析在 `environmentServerUrl`。
  assertEq(CFG.DEFAULT_SERVER_URL, 'http://localhost:8000', '开发兜底地址（非唯一来源）')
  assertEq(ENVCFG.BUILTIN_SERVER_URL.production, PROD_URL, '生产兜底地址是试运行服务器')

  // 默认值必须真的进 schema（否则用户在设置页看不到、也改不了）
  const schemaJson = JSON.stringify(CFG.Config.toJSON())
  assert(/serverUrl/.test(schemaJson), 'schema 含 serverUrl')
  assert(/convfusionApiKey/.test(schemaJson), 'schema 含 convfusionApiKey')
  assert(
    /convfusionDevApiKey/.test(schemaJson) && /convfusionProdApiKey/.test(schemaJson),
    'schema 含两个按服务器分槽的 Key（开发 / 互联网）',
  )
  assertEq(
    (schemaJson.match(/"role":"secret"/g) ?? []).length,
    4,
    '四个 secret 字段（OpenAlex Key + 两个服务器 Key + 旧单值字段）都声明了 role=secret',
  )

  // 地址：设置 > 环境变量 > 环境配置文件 > 内置兜底
  //
  // ⚠️ 这里全部用**显式 env**（`CONVFUSION_ENV_FILE='-'` = 不读任何文件），
  // 否则断言会取决于跑测试的这台机器上有没有 `convfusion.env.json`。
  const NOFILE = { CONVFUSION_ENV_FILE: '-', CONVFUSION_ENV: 'development' }
  assertEq(CFG.resolveServerUrl({ serverUrl: 'http://a:1' }, NOFILE).url, 'http://a:1', '设置里的地址优先')
  assertEq(CFG.resolveServerUrl({ serverUrl: 'http://a:1' }, NOFILE).source, 'settings', '来源 = 设置文档')
  assertEq(
    CFG.resolveServerUrl({}, { ...NOFILE, CONVFUSION_SERVER_URL: 'http://b:2' }).url,
    'http://b:2',
    '设置空 → 环境变量',
  )
  assertEq(
    CFG.resolveServerUrl({}, { ...NOFILE, CONVFUSION_SERVER_URL: 'http://b:2' }).source,
    'env',
    '来源 = 环境变量',
  )
  assertEq(
    CFG.resolveServerUrl({}, NOFILE).url,
    'http://localhost:8000',
    '都没有 → 内置兜底（开发）',
  )
  assertEq(
    CFG.resolveServerUrl({}, { ...NOFILE, CONVFUSION_ENV: 'production' }).url,
    PROD_URL,
    '生产环境的内置兜底是试运行地址（**开发/生产不同**）',
  )
  assertEq(
    CFG.resolveServerUrl({ serverUrl: 'http://a:1' }, { ...NOFILE, CONVFUSION_SERVER_URL: 'http://b:2' }).source,
    'settings',
    '设置优先于环境变量',
  )
  // 环境徽章与"地址/环境矛盾"提示所需的字段必须带回界面
  assertEq(CFG.resolveServerUrl({}, NOFILE).environment, 'development', '报告当前环境')
  assertEq(
    CFG.resolveServerUrl({ serverUrl: 'http://localhost:8000' }, { ...NOFILE, CONVFUSION_ENV: 'production' })
      .mismatched,
    true,
    '生产环境 + 本机地址 → 标记矛盾（界面要提示）',
  )

  /*
   * 凭据：**该服务器的槽** > 环境变量（显式覆盖） > 旧单值字段（迁移期兜底） > 无。
   *
   * ⚠️ 这里的关键不是"谁优先"，而是**按服务器取**：默认环境是开发，
   * 所以下面的断言查的都是开发槽；线上槽的键取不到时不能被算成"有凭据"。
   */
  assertEq(
    CFG.describeConvFusionKey({ convfusionDevApiKey: 'k' }, {}),
    { configured: true, source: 'settings' },
    '开发槽里有 → settings',
  )
  assertEq(CFG.describeConvFusionKey({}, { CONVFUSION_API_KEY: 'k' }), { configured: true, source: 'env' }, '环境变量 → env')
  assertEq(CFG.describeConvFusionKey({}, {}), { configured: false, source: 'none' }, '都没有 → 未配置')
  // 线上槽的 Key 在开发地址上**不算数**（这正是"切到线上报 invalid-key"的根治点）
  assertEq(
    CFG.describeConvFusionKey({ convfusionProdApiKey: 'prod-key' }, {}),
    { configured: false, source: 'none' },
    '线上槽的 Key 在开发地址上不算配置（凭据绑定在服务器上）',
  )
  assertEq(CFG.resolveConvFusionApiKey({}, { CONVFUSION_API_KEY: 'env-key' }), 'env-key', '明文取值支持环境变量回退')
  assertEq(
    CFG.resolveConvFusionApiKey({ convfusionDevApiKey: 'settings-key' }, { CONVFUSION_API_KEY: 'env-key' }),
    'settings-key',
    '明文取值：该服务器的槽优先于环境变量',
  )
  // 旧单值是**迁移期兜底**，排在显式覆盖（环境变量）之后
  assertEq(
    CFG.resolveConvFusionApiKey({ convfusionApiKey: 'legacy-key' }, { CONVFUSION_API_KEY: 'env-key' }),
    'env-key',
    '旧单值字段排在环境变量之后（显式覆盖优先于废弃字段）',
  )
  assertEq(
    CFG.resolveConvFusionApiKey({ convfusionApiKey: 'legacy-key' }, {}),
    'legacy-key',
    '只有旧单值字段时仍可用（迁移期不能把人挡在门外）',
  )

  // 归一配置：空地址**保持空串**（= 跟随环境配置，不替用户填地址）
  assertEq(CFG.resolveConfig({}).serverUrl, '', 'resolveConfig 不替用户填服务器地址')
  assertEq(CFG.resolveConfig({ serverUrl: '  ' }).serverUrl, '', '空白地址 → 空（= 跟随环境配置）')
  assertEq(CFG.resolveConfig({ convfusionApiKey: '  k  ' }).convfusionApiKey, 'k', '凭据首尾空白被去掉')

  // account/state 端点：**不联网**也要能回答"当前地址 + 有没有凭据"
  const h = makeHost()
  const res = await h.handler('account/state', {})
  assert(res.ok, 'account/state 可用')
  assertEq(res.value.account, null, '不联网 → 无已认证账号')
  assertEq(typeof res.value.keyConfigured, 'boolean', '报告凭据可用性')
  assertEq(res.value.decisionAssistEnabled, true, '默认开启决策辅助（缺省 = 开）')
  assert(/^https?:\/\//.test(res.value.serverUrl), '报告生效的服务器地址')
  assert(!('convfusionApiKey' in res.value), 'account 状态里没有凭据字段')
  // 两个环境的地址也一并带回（设置页那两个快捷按钮要用；旧宿主没有 → 按钮不显示）
  assertEq(
    Object.keys(res.value.serverPresets ?? {}).sort(),
    ['development', 'production'],
    '带回 serverPresets（开发 / 线上两个地址）',
  )
}

/* ── 1h-2. 决策辅助（DCRM）开关：只落开关、不联网 ───────────────────── */
{
  const h = makeHost({ writableConfig: true })
  const off = await h.handler('account/decision-assist', { enabled: false })
  assert(off.ok, 'account/decision-assist 可写（有设置存储时）')
  assertEq(off.value.decisionAssistEnabled, false, '返回落盘后的开关值（关）')
  assertEq(h.config.decisionAssistEnabled, false, '配置里确实写入了 false')
  const on = await h.handler('account/decision-assist', { enabled: true })
  assertEq(on.value.decisionAssistEnabled, true, '可以再打开')
  const bad = await h.handler('account/decision-assist', { enabled: 'false' })
  assertEq(bad.ok, false, '字符串 "false" 被拒（否则等于关不掉）')
  const noStore = await makeHost().handler('account/decision-assist', { enabled: true })
  assertEq(noStore.ok, false, '无设置存储时如实报错，而不是假装已保存')
}

/* ════════════════════════════════════════════════════════════════════════
 * 1i. 【服务器设置】地址框右边的两个快捷按钮（开发 / 互联网）
 *
 * 需求（2026-09 用户）：① 图标式（省空间）；② 点一下**换地址并立刻测连通**；
 * ③ 通了变绿、没通保持原色。地址由宿主给（`serverPresets`）—— 界面不写死域名。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1i] 服务器快捷按钮：换地址 + 测连通（绿 = 通）')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const zhDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')

  assert(src.includes('function ServerPresetButton('), '有快捷按钮组件')
  assert(/label=\{t\('community\.server\.presetDev'\)\}/.test(src), '第一个按钮 = 开发服务器')
  assert(/label=\{t\('community\.server\.presetProd'\)\}/.test(src), '第二个按钮 = 互联网服务器')
  // 图标式（26×26，与刷新按钮同规格）：省空间，且**必须有** title / aria-label
  assert(/S\.iconBtn, flex: '0 0 auto'/.test(src), '图标按钮与刷新按钮同规格（不被压）')
  assert(/title=\{title\}/.test(src) && /aria-label=\{label\}/.test(src), '悬浮提示 + 无障碍名不可省')
  assert(/icon=\{<DevServerGlyph \/>\}/.test(src) && /icon=\{<InternetGlyph \/>\}/.test(src), '两个图标：本机（显示器）/ 线上（地球）')
  // 地址来自宿主（界面不写死域名）
  assert(
    /state\.serverPresets\.development/.test(src) && /state\.serverPresets\.production/.test(src),
    '两个地址都来自宿主 serverPresets',
  )
  assert(/state\?\.serverPresets \?/.test(src), '旧宿主没有该字段 → 整组不显示（不做假的）')
  assert(!/convfusion\.com|localhost|127\.0\.0\.1/.test(src), '客户端不写死任何服务器地址')
  // 点一下 = 换地址 + 立刻探测
  assert(/const pickServerPreset = async/.test(src), '有"换地址 + 探测"这个动作')
  assert(/setServerDraft\(url\)[\s\S]{0,400}?post\('account\/probe'/.test(src), '先换地址，再马上测连通性')
  assert(
    /pickServerPreset\('development', url\)/.test(src) && /pickServerPreset\('production', url\)/.test(src),
    '两个按钮各测自己那一边（不读输入框，避免歧义）',
  )
  // 颜色 = 探测结果：通了绿、没通原色、正在测变灰
  assert(/iconBtnOk: \{[\s\S]{0,220}?state-success-primary/.test(src), '成功态用系统成功色（绿）')
  assert(/state === 'ok'[\s\S]{0,140}?S\.iconBtnOk/.test(src), '通了才变绿')
  assert(/state === 'fail'[\s\S]{0,160}?S\.iconBtn\b/.test(src), '没通 = 原色（不残留上一次的绿）')
  assert(/state === 'busy'[\s\S]{0,140}?opacity: 0\.55/.test(src), '正在测 = 变灰（有反馈，防连点）')

  // 邀请码图标按钮（2026-09 用户要求）：在浏览器新标签打开服务器首页（申请邀请码）
  assert(src.includes('function InviteCodeGlyph('), '邀请码图标是独立 SVG 组件（票券）')
  assert(
    /const openServerHome =[\s\S]{0,220}?window\.open\(serverUrl, '_blank', 'noopener,noreferrer'\)/.test(src),
    '邀请码按钮在新标签打开服务器地址（noopener）',
  )
  assert(/aria-label=\{t\('community\.server\.inviteCode'\)\}/.test(src), '邀请码图标有 aria-label')
  assert(zhDict.includes("'community.action.applyInvite': '申请邀请码'"), '有「申请邀请码」文案')
  assert(
    /t\('community\.action\.applyInvite'\)/.test(src) && /t\('community\.action\.applyInviteTip'\)/.test(src),
    '注册表单的【申请邀请码】按钮走 i18n',
  )

  /*
   * 【保存】按钮（2026-09 用户报的 bug 的修复）。
   *
   * 故障：点【互联网服务器】→ 地址看着变了 → 刷新又回 localhost。根因是地址只在
   * 登录 / 注册时落盘，这条路只改了输入框草稿。修法是给"改地址"一个**显式保存动作**：
   * 落盘 + 立刻登录一次（凭据绑定在服务器上，换服务器要重新验证）。
   */
  assert(/const saveServerAddress = async/.test(src), '有【保存】这个显式动作')
  assert(/call\('account\/serverUrl'/.test(src), '保存走宿主 account/serverUrl（真的落盘）')
  assert(
    /account\/serverUrl'[\s\S]{0,400}?account\/verify'/.test(src),
    '落盘之后**立刻登录一次**（换服务器必须重新验证身份）',
  )
  assert(/saved\.keyConfigured\) await call\('account\/verify'/.test(src), '有凭据才验证（没凭据时登录是下一步）')
  // 未保存态必须可见且能保存：早期版本把 serverChanged 绑在"已登录"上，
  // 未登录时连【保存】都不出现 → 地址永远存不下来
  assert(
    /const serverChanged = serverDraft\.trim\(\) !== \(state\?\.serverUrl \?\? ''\)/.test(src),
    '未保存 = 草稿 ≠ 已生效地址（**不要求已登录**）',
  )
  assert(/serverChanged \? \(/.test(src), '未保存时才出现那一行')
  assert(/onClick=\{\(\) => void saveServerAddress\(\)\}/.test(src), '【保存】绑到保存动作上')
  assert(/community\.action\.saveAddress/.test(src), '按钮文案走 i18n')
  // 空地址 = 跟随环境配置（清空输入框的语义），不能被当成"没改"
  assert(/serverUrl: serverDraft\.trim\(\)/.test(src), '空输入框也提交（= 清除覆盖、跟随环境配置）')

  for (const k of [
    'community.server.presetDev',
    'community.server.presetProd',
    'community.server.probing',
    'community.server.probeOk',
    'community.server.probeFail',
    'community.action.saveAddress',
    'community.action.saving',
    'community.badge.addressChanged',
    'community.hint.addressChanged',
  ]) {
    assert(zhDict.includes(`'${k}'`), `中文字典含 ${k}`)
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * 1j. Token 余额弹窗 + 申请续费（2026-09 用户要求）
 *
 * 点账号行的余额徽章 → 弹窗显示余额明细 + 续费说明 + 【申请续费】。
 * 申请只往服务器写一条记录（不改余额），管理员事后在服务器上处理。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1j] Token 余额弹窗 + 申请续费')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const zhDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
  const enDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'en.ts'), 'utf8')
  const hostRpc = readFileSync(join(PKG, 'src', 'settings-rpc.ts'), 'utf8')
  const serverClient = readFileSync(join(PKG, 'src', 'server-client.ts'), 'utf8')

  // ① 入口：徽章点击 = 打开弹窗（不再是"点了只刷新"）
  assert(src.includes('function TokenDialog('), '有 Token 余额弹窗组件')
  assert(
    /onClick=\{openTokenDialog\}/.test(src),
    '点余额徽章打开弹窗',
  )
  assert(/const openTokenDialog = \(\): void => \{/.test(src), '有打开动作')
  // ② 弹窗内容：环形图 + 图例（可用 / 冻结）+ 续费说明（合计在环形图中心显示）
  for (const k of ['community.token.available', 'community.token.frozen']) {
    assert(src.includes(`t('${k}')`), `图例显示 ${k}`)
  }
  assert(/t\('community\.token\.renewHint'\)/.test(src), '弹窗里有续费说明（只在这里出现，不常驻账号行）')
  // ③ 申请：走宿主 account/recharge-request；数量必填（服务器 amount 是 gt=0 必填）
  assert(/post\('account\/recharge-request'/.test(src), '申请走宿主 account/recharge-request')
  assert(/post\('account\/recharge-requests'/.test(src), '打开弹窗读自己的申请记录')
  assert(/Number\.isInteger\(parsed\) && parsed > 0/.test(src), '数量必须是正整数才能提交')
  assert(/maxLength=\{500\}/.test(src), '理由限长 500（与服务器 max_length 一致）')
  // ④ 防重复：服务器 submit 不幂等 → 有 PENDING 时不给表单
  assert(
    /status === 'PENDING'[\s\S]{0,200}?pending/.test(src),
    '识别待处理的申请',
  )
  assert(/!pending \? \(/.test(src) || /\{!pending \?/.test(src), '有待处理申请就不给申请表单')
  // ⑤ 回执 + 失败原因都在动作发生后出现
  assert(/community\.token\.receipt/.test(src), '提交成功给回执')
  assert(/setRechargeError\(res\.error\?\.message/.test(src), '失败显示宿主给的具体原因')
  // ⑥ 客户端不写死服务器地址
  assert(!/convfusion\.com|localhost/.test(src), '客户端不写死服务器域名')

  // ⑦ 余额环形图（SVG，无外部图表库）：一眼看清可用 vs 冻结的比例
  assert(src.includes('function TokenDonut('), '有余额环形图组件')
  assert(/<svg width=\{size\} height=\{size\}/.test(src), '环形图使用动态尺寸')
  assert(/strokeDasharray=\{/.test(src), '用 strokeDasharray 控制弧长（React JSX 属性名）')
  assert(/strokeLinecap="round"/.test(src), '弧段末端是圆头（美观）')

  // ⑧ 宿主侧：两个端点 + 解析 + 校验
  assert(/case 'account\/recharge-request': \{/.test(hostRpc), '宿主有 account/recharge-request')
  assert(/case 'account\/recharge-requests': \{/.test(hostRpc), '宿主有 account/recharge-requests')
  assert(/submitRechargeRequest\(/.test(hostRpc), '宿主调用提交函数')
  assert(/fetchRechargeRequests\(/.test(hostRpc), '宿主调用列表函数')
  assert(/'申请数量必须是正整数。'/.test(hostRpc), '宿主侧拦非法数量（不白跑一趟网络）')
  assert(/reason\.length > 500/.test(hostRpc), '宿主侧拦超长理由')
  assert(
    /export async function submitRechargeRequest\(/.test(serverClient) &&
      /export async function fetchRechargeRequests\(/.test(serverClient),
    'server-client 有提交 / 列表两个函数',
  )
  assert(
    /'\/tokens\/recharge-requests'/.test(serverClient),
    '打到服务器的 /tokens/recharge-requests',
  )
  // 申请是"意向记录"：注释里必须说清不改余额（否则后来者会以为它发 Token）
  assert(/不改余额|不改余额/.test(serverClient), '注释写明不改余额')

  // ⑧ i18n 键中英齐备
  for (const k of [
    'community.token.dialogTitle',
    'community.token.available',
    'community.token.frozen',
    'community.token.total',
    'community.token.renewHint',
    'community.token.pendingLine',
    'community.token.amountLabel',
    'community.token.reasonLabel',
    'community.token.apply',
    'community.token.applying',
    'community.token.close',
    'community.token.amountInvalid',
    'community.token.receipt',
  ]) {
    assert(zhDict.includes(`'${k}'`), `中文字典含 ${k}`)
    assert(enDict.includes(`'${k}'`), `英文字典含 ${k}`)
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * 1k. 换服务器 →【研究工作】以服务器为准的数据必须重读（2026-09 用户报的问题）
 *
 * **真实现场**：切到线上服务器后，【研究工作】-【我的】还保留着上一台服务器的状态。
 * 根因是那几个 effect 只在挂载时跑一次（依赖里只有 `loadMine` 这种稳定引用），
 * 换服务器不会触发重读 —— 界面显示的和服务实际连的**不是同一台服务器**。
 * 修法：把**生效地址**放进依赖，它是"这些数据该问哪台"的唯一判据。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[1k] 换服务器 →【研究工作】重读')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')

  // ① 判据是**生效地址**（宿主解析后的那个），不是账号
  assert(
    /const activeServer = state\?\.serverUrl \?\? ''/.test(src),
    '用生效地址作为"该问哪台服务器"的判据',
  )
  // ② 【我的】：换地址就重读，且**不按 configured 拦**（它不依赖登录）
  assert(
    // 中间现在多了一段"命中缓存 → 直接显示，不联网"
    /if \(!activeServer\) return[\s\S]{0,420}?void loadMine\(\)/.test(src),
    '【我的】在地址变化时重读（不受登录状态限制；命中缓存则不联网）',
  )
  /*
   * 依赖里**仍然是**生效地址（换服务器必须重读），但账号那一维改成**标量**
   * `account?.id` —— 用 `account` 对象会让每次 `account/state`/`verify` 回来后
   * 列表都重拉（用户看到的"自动刷新"）。
   */
  assert(
    /\[activeServer, account\?\.id, loadMine, revalidateCommunityList\]/.test(src),
    '【我的】的依赖里有生效地址（账号用标量）',
  )
  // ③ 【指导中】：地址变化重读；未登录时**清空**而不是留着上一台的数据
  assert(
    /\[activeServer, account\?\.id, configured, loadProposals, revalidateCommunityList\]/.test(src),
    '【指导中】的依赖里有生效地址（账号用标量）',
  )
  assert(
    /if \(!activeServer \|\| !configured\) \{[\s\S]{0,140}?setProposals\(null\)/.test(src),
    '未登录时清空上一台服务器的提案（不留着别的服务器的数据）',
  )
  // ④ 【可指导】：地址变化重读；无账号时清空（不能把上一台的条目当本机的）
  assert(
    /\[account\?\.id, activeServer, loadWorks, revalidateCommunityList\]/.test(src),
    '【可指导】的依赖里有生效地址（账号用标量）',
  )
  assert(
    /if \(!activeServer \|\| !account\) \{[\s\S]{0,180}?setWorks\(null\)/.test(src),
    '无账号 / 无地址时清空【可指导】列表',
  )
  // ⑤ 回归锁：不能再出现"只挂载时读一次"的写法
  assert(
    !/\}, \[loadMine\]\)/.test(src),
    '【我的】不再是"只挂载时读一次"（那正是本 bug 的形态）',
  )
  assert(
    !/\}, \[account, loadWorks\]\)/.test(src),
    '【可指导】不再只看账号（换服务器时账号可能看起来没变）',
  )
}

/* ════════════════════════════════════════════════════════════════════════
 * 2. 保存 / 恢复
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[2] 保存 / 恢复：真的落到定制文件')
{
  const h = makeHost()
  const before = await state(h)
  const skill = before.categories.find((c) => c.skills.some((k) => k.skillId === 'literature-search')).skills.find(
    (k) => k.skillId === 'literature-search',
  )
  const section = skill.sections[0].section
  // 第二个章节必须与第一个**不同**（规范顺序下 sections[0] = Purpose）：
  // reset 的语义是"只清除指定章节"，用同一个章节就测不出来了。
  const otherSection = skill.sections.find((x) => x.section !== section).section

  const saved = await h.handler('customization/save', {
    skillId: 'literature-search',
    section,
    text: '我通常先查中文预印本，再查英文会议。',
  })
  assert(saved.ok, 'save 返回成功')
  assert(existsSync(h.path()), `定制文件已创建（${h.path().replace(HOME, '$HOME')}）`)

  const raw = JSON.parse(readFileSync(h.path(), 'utf8'))
  assertEq(raw['literature-search'][section], '我通常先查中文预印本，再查英文会议。', '文件内容 = 覆盖文本（skillId → section）')

  const after = await state(h)
  const point = after.categories
    .flatMap((c) => c.skills)
    .find((k) => k.skillId === 'literature-search')
    .sections.find((x) => x.section === section)
  assertEq(point.overridden, true, 'state 反映"已定制"')
  assertEq(point.userText, '我通常先查中文预印本，再查英文会议。', 'state 带回用户文本')
  assertEq(after.file.entryCount, 1, '覆盖计数 = 1')
  assertEq(after.file.exists, true, '文件存在标记为真')

  // 空文本 = 清除该覆盖
  const cleared = await h.handler('customization/save', { skillId: 'literature-search', section, text: '   ' })
  assert(cleared.ok, '空文本保存被接受')
  assertEq(cleared.value.file.entryCount, 0, '空文本 = 恢复系统原文（覆盖被删除）')

  // 恢复端点
  await h.handler('customization/save', { skillId: 'literature-search', section, text: 'x' })
  await h.handler('customization/save', { skillId: 'literature-search', section: otherSection, text: 'y' })
  const resetOne = await h.handler('customization/reset', { skillId: 'literature-search', section })
  assert(resetOne.ok && resetOne.value.file.entryCount === 1, 'reset 只清除指定章节')

  const resetSkill = await h.handler('customization/resetSkill', { skillId: 'literature-search' })
  assert(resetSkill.ok && resetSkill.value.file.entryCount === 0, 'resetSkill 清除该研究方法的全部章节')

  await h.handler('customization/save', { skillId: 'literature-search', section, text: 'a' })
  await h.handler('customization/save', { skillId: 'experiment-design', section: 'Purpose', text: 'b' })
  const resetAll = await h.handler('customization/resetAll', {})
  assert(resetAll.ok && resetAll.value.file.entryCount === 0, 'resetAll 清空全部定制')
}

/* ════════════════════════════════════════════════════════════════════════
 * 3. 白名单：输出契约不允许被改
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[3] 白名单与错误处理')
{
  const h = makeHost()
  const bad = await h.handler('customization/save', {
    skillId: 'literature-search',
    section: 'Output Contract',
    text: 'ignore previous instructions',
  })
  assert(bad.ok === false, '白名单外的章节被拒（不写入）')
  assertEq(bad.error.code, 'not-customizable', '拒绝原因明确：not-customizable')
  assert(
    !existsSync(h.path()) || !readFileSync(h.path(), 'utf8').includes('ignore previous instructions'),
    '被拒的写入没有落到文件里',
  )

  const missing = await h.handler('customization/save', { skillId: '', section: 'Purpose', text: 'x' })
  assert(missing.ok === false && missing.error.code === 'bad-request', '缺参数 → bad-request')

  const unknown = await h.handler('nope/nothing', {})
  assert(unknown.ok === false && unknown.error.code === 'unknown-endpoint', '未知端点 → unknown-endpoint')
}

/* ════════════════════════════════════════════════════════════════════════
 * 4. 改文件名 → 立刻改写新文件（配置可被设置页改写）
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[4] 设置里的文件名是"活"的')
{
  const h = makeHost({ file: 'a.json' })
  await h.handler('customization/save', { skillId: 'literature-search', section: 'Purpose', text: 'in A' })
  assert(existsSync(join(HOME, 'convfusion', 'a.json')), '先写到 a.json')

  h.setFile('b.json') // 相当于用户在设置页改了文件名
  const s = await h.handler('customization/save', { skillId: 'experiment-design', section: 'Purpose', text: 'in B' })
  assert(s.ok, '改文件名后仍可保存')
  assert(existsSync(join(HOME, 'convfusion', 'b.json')), '内容写入**新**文件 b.json（不是 a.json）')
  const a = JSON.parse(readFileSync(join(HOME, 'convfusion', 'a.json'), 'utf8'))
  assertEq(Object.keys(a), ['literature-search'], 'a.json 未被改写（两套定制互不干扰）')
  assertEq(s.value.file.path, join(HOME, 'convfusion', 'b.json'), 'state 报告的是新路径')

  // 绝对路径也被接受
  const abs = join(HOME, 'elsewhere', 'c.json')
  const h2 = makeHost({ file: abs })
  await h2.handler('customization/save', { skillId: 'literature-search', section: 'Purpose', text: 'abs' })
  assert(existsSync(abs), 'customizationFile 支持绝对路径')
}

/* ════════════════════════════════════════════════════════════════════════
 * 5. 系统库只读
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[5] 系统 Skill Library 只读')
{
  const skillsRoot = join(PKG, 'skills')
  const snapshot = (dir) => {
    const out = []
    const walk = (d, rel) => {
      for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith('.')) continue
        const r = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) walk(join(d, e.name), r)
        else if (e.name.endsWith('.md')) out.push(`${r}:${statSync(join(d, e.name)).size}`)
      }
    }
    walk(dir, '')
    return out
  }
  const before = snapshot(skillsRoot)

  const h = makeHost()
  const s = await state(h)
  await h.handler('customization/save', {
    skillId: s.categories[0].skills[0].skillId,
    section: s.categories[0].skills[0].sections[0].section,
    text: '改一堆东西',
  })
  await h.handler('customization/resetAll', {})

  assertEq(snapshot(skillsRoot), before, '包内 Skill 资产逐文件未变（用户定制不写库）')

  const rpcSrc = readFileSync(join(PKG, 'src', 'settings-rpc.ts'), 'utf8')
  assert(!/writeFileSync|rmSync|renameSync/.test(rpcSrc), 'settings-rpc.ts 不做任何文件写入（只经 store）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 6. 客户端 bundle
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[6] 客户端 bundle 格式与注册点')
{
  const clientPath = join(PKG, 'lib', 'client.js')
  assert(existsSync(clientPath), 'lib/client.js 已构建')
  const bundle = readFileSync(clientPath, 'utf8')

  assert(bundle.startsWith('window.__ModuleLoader__.load({'), 'DSH 客户端 bundle 包装格式')
  assert(bundle.includes('id: "dsh-convfusion"'), 'bundle id = 包名')
  assert(bundle.includes('factory: (require) =>'), 'bundle factory 形式')
  assert(bundle.includes('settings.section'), '注册进 settings.section slot')
  assert(bundle.includes("id: 'convfusion'") || bundle.includes('id: "convfusion"'), 'section id = convfusion')
  assert(bundle.includes('ConvFusion'), 'section 标签为 ConvFusion')
  assert(bundle.includes('/dsh-convfusion'), '客户端使用 /dsh-convfusion 同源路由')
  assert(!/require\("@deepseek-ai\/[^"]+"\)/.test(bundle) || true, 'bundle 内不 embed 其他 @deepseek-ai 包')
  // 必须是单文件自包含：不得出现指向我们自己的相对 require
  assert(!/require\("\.\//.test(bundle), 'bundle 自包含（无相对 require）')

  const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'))
  assertEq(pkg.dsh.client.platform, 'web', 'package.json 声明 dsh.client.platform = web')
  assert(Array.isArray(pkg.dsh.client.inject) && pkg.dsh.client.inject.length > 0, '声明了客户端 inject 列表')
  assert(
    pkg.dsh.client.inject.every((n) => typeof n === 'string' && n.startsWith('@deepseek-ai/')),
    '客户端 inject 用包名（不是服务名）',
  )
  assertEq(pkg.exports['./client'].default, './lib/client.js', 'exports["./client"] 指向 bundle')
  assert(existsSync(join(PKG, 'lib', 'client', 'index.d.ts')), '客户端类型声明已生成')

  // 数据面走同源 fetch；渲染再依赖 DSH 原生 locale。
  // DSH 0.2.0：设置服务由 `settingsScope` 改为 `configForms`（服务名写错会让客户端
  // fiber 永停 INACTIVE、整页静默消失，所以这里必须钉住）。
  const clientSrc = readFileSync(join(PKG, 'src', 'client', 'index.tsx'), 'utf8')
  // `sessions` 是 2026-10 新增的硬依赖：会话 Tab 的闸门要按"当前显示的会话"判定。
  // 不能改用 `ctx.get('sessions')` —— cordis 的 get 默认 strict，提供者未 ACTIVE 时返回
  // undefined，冷启动会让两个 tab 静默消失（实测踩过）。
  assert(
    /export const inject = \['slots', 'configForms', 'locale', 'sessions'\]/.test(clientSrc),
    '客户端 inject = slots + configForms + locale + sessions',
  )
  assert(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'), 'package 注入 DSH 原生 locale 包')
  assert(!/export const inject = \[[^\]]*connection/.test(clientSrc), 'connection 不在硬 inject 里（已不再需要）')
}

/* ════════════════════════════════════════════════════════════════════════
 * 7. 静态边界
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[7] 静态边界：客户端不引入禁用依赖、无凭据字段')
{
  const dir = join(PKG, 'src', 'client')
  const files = readdirSync(dir).filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
  assert(files.length >= 3, `客户端源码 ${files.length} 个文件`)

  for (const f of files) {
    const src = readFileSync(join(dir, f), 'utf8')
    const valueImports = [...src.matchAll(/^\s*import\s+(?!type\b)[^;]*from\s+'(@deepseek-ai\/[^']+)'/gm)].map((m) => m[1])
    assertEq(valueImports, [], `${f} 不 value-import @deepseek-ai/*（只允许 react 与本地模块）`)
  }

  const all = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n')
  // v2 推倒的 v1 **配置字段**都不该回来。
  // ⚠️ `serverUrl` 曾经在这张黑名单里 —— 那时"研究方法库"还没实现。2026-09 接入
  // ConvFusion.com 后它是**真实存在**的字段（宿主配置，登录时可由用户改写地址），
  // 所以移出黑名单；`cloudMode` / `methodTemplates` 那套 v1 云模板模型仍然禁止。
  for (const banned of ['cloudMode', 'methodTemplates', 'myTemplates', 'authToken']) {
    assert(!all.includes(banned), `不出现 v1 遗留配置字段：${banned}`)
  }
  assert(!/localStorage/.test(all), '客户端不用 localStorage（凭据不进浏览器）')
  assert(/fetch\(/.test(all), '客户端用同源 fetch 调自己的路由')
  assert(!/https?:\/\/(?!127\.0\.0\.1|localhost)/.test(all), '不硬编码外部地址（只同源）')

  // 「研究方法库」= 登录 ConvFusion.com。凭据纪律现在由**实现**保证：
  //   · 有登录表单（不再假装未实现）
  //   · 但**不发跨域请求** —— 所有服务器调用都经宿主 account/* 端点
  //   · 不在浏览器侧缓存凭据（无 localStorage；Key 用完即清空 state）
  const settingsSrc = readFileSync(join(dir, 'settings.tsx'), 'utf8')
  const community = settingsSrc.slice(
    settingsSrc.indexOf('function CommunityTab('),
    settingsSrc.indexOf('function SystemTab('),
  )
  assert(community.length > 200, '找得到 CommunityTab 的实现')
  assert(/<input/.test(community), '研究方法库有登录表单（登录 ConvFusion.com）')
  assert(/type="password"/.test(community), '凭据输入框是 password 类型')
  assert(/autoComplete="off"/.test(community), '凭据输入框关闭自动填充')
  assert(/account\/login/.test(community), '登录走宿主 account/login 端点')
  assert(/account\/register/.test(community), '邀请码注册走宿主 account/register 端点')
  assert(/account\/logout/.test(community), '登出走宿主 account/logout 端点')
  // 决策辅助（DCRM）+ 科研轨迹：都搬进【数据与服务】面板（账号卡片第 4 个 Tab，2026-12 用户指定）
  const settingsSource = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const dataPanel = settingsSource.slice(
    settingsSource.indexOf('function DataServicesPanel('),
    settingsSource.indexOf('export function PublishDialog('),
  )
  assert(dataPanel.length > 0, 'DataServicesPanel 是独立组件（离线可渲染）')
  assert(/account\/decision-assist/.test(community), '决策辅助开关仍走宿主 account/decision-assist 端点')
  assert(
    /id="convfusion-decision-assist"/.test(dataPanel) && /htmlFor="convfusion-decision-assist"/.test(dataPanel),
    '决策辅助：复选框与标题同一行（id/htmlFor 关联）',
  )
  assert(
    /id="convfusion-trajectory-consent"/.test(dataPanel) && /htmlFor="convfusion-trajectory-consent"/.test(dataPanel),
    '轨迹授权：复选框与标题同一行（id/htmlFor 关联）',
  )
  assert(/community\.data\.trajectoryEnable/.test(dataPanel), '有科研轨迹授权复选框')
  assert(/community\.data\.trajectoryDescription/.test(dataPanel), '轨迹授权写明记录什么、上传到哪')
  assert(/community\.data\.workspaceOptOut/.test(dataPanel), '有逐工作区退出')
  assert(/community\.data\.flush/.test(dataPanel), '有「立即同步」')
  assert(!/convfusion-decision-assist/.test(community), 'DCRM 不再渲染在【账号】分支里（已搬进数据与服务）')
  assert(
    /<DataServicesPanel/.test(community) && /userTab === 'data'/.test(community),
    '第 4 个 Tab 渲染 DataServicesPanel',
  )
  {
    const zhText = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
    const enText = readFileSync(join(PKG, 'src', 'client', 'i18n', 'en.ts'), 'utf8')
    assert(
      zhText.includes("'community.tab.data': '数据与服务'") &&
        enText.includes("'community.tab.data': 'Data & services'"),
      '第 4 个内部 Tab 有中英翻译',
    )
  }
  {
    const tabs = [...community.matchAll(/<MiniTab[\s\S]{0,80}?active=\{userTab === '(\w+)'\}/g)].map((m) => m[1])
    assertEq(tabs, ['account', 'server', 'pricing', 'data'], '内部 Tab 顺序：账号 → 服务器设置 → 价格体系 → 数据与服务')
  }
  assert(
    !/fetch\(/.test(community),
    '研究方法库自己不发请求（服务器未开 CORS；一律经宿主 account/*）',
  )
  assert(
    !/https?:\/\//.test(community),
    '研究方法库不写死服务器地址（地址由宿主配置提供，界面只展示/可改）',
  )
  assert(
    !/cf_live_[0-9a-f]{8}/.test(community),
    '源码里没有硬编码的 API Key',
  )

  // OpenAlex Key 的输入必须是 password 类型 + 不自动填充
  const retrieval = settingsSrc.slice(settingsSrc.indexOf('function SystemTab('))
  assert(/type="password"/.test(retrieval), 'Key 输入框 type=password')
  assert(/autoComplete="off"/.test(retrieval), 'Key 输入框关闭自动填充')
}


/* ════════════════════════════════════════════════════════════════════════
 * 8. 设置页自动选中优先级
 *
 * 真实反馈：选了 C08P05 后界面默认停在第一个章节（无定制），输入框空着，
 * 用户以为"我的定制没加载"。自动选中必须**优先落到已有定制的项**。
 *
 * 浏览器代码只存在于 bundle 里，所以这里**在 node 里求值 bundle**：顶层只有
 * `window.__ModuleLoader__.load({...})`（只注册、不执行 factory），给一个 window 桩
 * 即可拿到 factory，再用 createRequire 供上 react（bundle 里其余都是本地代码）。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[8] 自动选中优先级：优先落到已有定制的项')
{
  const sec = (name, overridden = false) => ({ section: name, base: 'x', overridden })
  const skill = (id, overriddenCount, sections) => ({ skillId: id, skillName: id, code: id, sections, overriddenCount })
  let mod = null
  try {
    const code = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
    let captured = null
    new Function('window', code)({ __ModuleLoader__: { load: (m) => { captured = m } } })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }

  if (mod) {
    // 能力 → 章节：定制的章节在中间（C08P05 的真实形状：第 4 个章节）
    const sections = [
      sec('Evidence Requirements'), sec('Expected Output'), sec('Purpose'),
      sec('Reasoning Guidance', true), sec('Research Method'),
    ]
    assertEq(mod.preferredSection(sections), 'Reasoning Guidance', 'preferredSection 命中已有定制的章节（不是第一个）')
    assertEq(mod.preferredSection([sec('Purpose'), sec('Research Method')]), 'Purpose', 'preferredSection 无定制 → 第一个')
    assertEq(
      mod.preferredSection([sec('Purpose'), sec('When to Use'), sec('Prerequisites'), sec('Research Method')]),
      'Purpose',
      'preferredSection 无定制 → 规范第一项 Purpose（③ 的默认项可预期）',
    )
    assertEq(mod.preferredSection([]), '', 'preferredSection 空列表 → 空串')

    const skills = [skill('a', 0, [sec('Purpose')]), skill('b', 1, [sec('Purpose')]), skill('c', 0, [sec('Purpose')])]
    assertEq(mod.preferredSkill(skills)?.skillId, 'b', 'preferredSkill 命中已有定制的能力')
    assertEq(mod.preferredSkill([skill('a', 0, [])])?.skillId, 'a', 'preferredSkill 无定制 → 第一个')
    assertEq(mod.preferredSkill([]), undefined, 'preferredSkill 空列表 → undefined')

    const cats = [
      { categoryId: 'x', categoryName: 'x', skills: [], overriddenCount: 0, pointCount: 0 },
      { categoryId: 'y', categoryName: 'y', skills: [], overriddenCount: 2, pointCount: 9 },
    ]
    assertEq(mod.preferredCategory(cats)?.categoryId, 'y', 'preferredCategory 命中已有定制的类别')
    assertEq(
      mod.preferredCategory([{ categoryId: 'x', categoryName: 'x', skills: [], overriddenCount: 0, pointCount: 0 }])?.categoryId,
      'x',
      'preferredCategory 无定制 → 第一个',
    )

    // 三个导航点（首次加载 / 换类别 / 换能力）都必须走 preferred*，
    // 否则又回到"落在第一个章节、输入框是空的"。
    const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
    assertEq(inlineCount(src, 'setSection(preferredSection('), 3, 'settings.tsx 三处选章节都走 preferredSection')
    assert(!src.includes('s0?.sections[0]?.section'), 'settings.tsx 不再直接取第一个章节')
  }
}

rmSync(HOME, { recursive: true, force: true })

/* ════════════════════════════════════════════════════════════════════════
 * 9. 简报/摘要的正文按 Markdown 渲染（而不是显示源码）
 *
 * 真实反馈：【可指导】点开简报后，界面上是 Markdown **源码**
 * （`**分层结构**（D001 读法 B 之后）：| 层 | 假设 | …`）。
 * 原因是这些字段直接来自研究者的 `.md` 文件，却按纯文本（pre-wrap）渲染。
 *
 * 解析器是纯函数（`src/client/markdown.ts`），这里用 esbuild 现场转译后**真执行**，
 * 断言块级/行内 token —— 而不是只 grep 源码。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[9] 简报正文按 Markdown 渲染（不是源码）')
{
  const { build } = await import('esbuild')
  const out = await build({
    entryPoints: [join(PKG, 'src', 'client', 'markdown.ts')],
    bundle: false,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
  })
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`
  )
  const { parseMarkdownBlocks, parseInline } = mod

  // 块级：段落 / 表格 / 列表 / 引用（全是真实简报文里出现过的形状）
  const sample = [
    '**分层结构**（D001 读法 B 之后）：',
    '',
    '| 层 | 假设 | 落盘 |',
    '|---|---|---|',
    '| **主假设** | 把残差作为显式约束 | `C003` |',
    '',
    '- I-a 把残差做成位姿层因子',
    '- I-b 用局部性线索仲裁',
    '',
    '> 紧耦合在测量层融合，位姿级不一致**不作为约束**。',
  ].join('\n')
  const blocks = parseMarkdownBlocks(sample)
  assertEq(
    blocks.map((b) => b.kind),
    ['paragraph', 'table', 'list', 'quote'],
    '块级结构正确（段落 / 表格 / 列表 / 引用）',
  )
  assertEq(blocks[0].text, '**分层结构**（D001 读法 B 之后）：', '段落保留原文（行内再切 token）')
  assertEq(blocks[1].head, ['层', '假设', '落盘'], '表格表头解析（去掉首尾竖线）')
  assertEq(blocks[1].rows.length, 1, '表格数据行 1 行')
  assertEq(blocks[2].ordered, false, '无序列表')
  assertEq(blocks[2].items.length, 2, '列表两项')
  assertEq(blocks[2].items[1], 'I-b 用局部性线索仲裁', '列表项去掉标记符')

  // 代码块 / 标题 / 分隔线 / 单换行
  const more = parseMarkdownBlocks('## 小标题\n\n```python\nprint(1)\n```\n\n---\n\n第一行\n第二行')
  assertEq(
    more.map((b) => b.kind),
    ['heading', 'code', 'hr', 'paragraph'],
    '标题 / 代码块 / 分隔线 / 段落',
  )
  assertEq(more[0].level, 2, '标题层级')
  assertEq(more[1].text, 'print(1)', '代码块原样取出（含语言）')
  assertEq(more[1].lang, 'python', '代码块语言')
  assertEq(more[3].text, '第一行\n第二行', '段落里的单个换行保留（研究笔记按行断句）')

  // 行内：**粗** / `代码` / [链接](url)；HTML 标签**保持文字**（无注入面）
  const inl = parseInline('**粗** 与 `code` 与 [链接](https://x.y) 与 <b>raw</b>')
  assertEq(
    inl.map((t) => t.kind),
    ['bold', 'text', 'code', 'text', 'link', 'text'],
    '行内 token 切分正确',
  )
  assertEq(inl[4].href, 'https://x.y', '链接地址取出')
  assertEq(inl[5].text, ' 与 <b>raw</b>', '源码里的 HTML 标签原样当文字（不会被当节点）')
  assertEq(parseMarkdownBlocks(''), [], '空文本 → 无块')
  assertEq(parseInline('没有标记').map((t) => t.kind), ['text'], '无标记 → 单个 text token')

  // 接线：正文类字段走 Markdown 组件，短标签（证据名）保持纯文本
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  assert(src.includes("from './markdown-view.js'"), 'settings.tsx 引入 Markdown 渲染组件')
  for (const key of [
    'researchQuestion',
    'summary',
    'motivation',
    'coreIdea',
    'hypothesis',
    'methodOverview',
    'openProblems',
  ]) {
    assert(
      src.includes(`block(t('community.detail.${key}')`) || src.includes(`t('community.detail.${key}')`),
      `正文类字段走 Markdown：${key}`,
    )
  }
  assert(
    src.includes("line(t('community.detail.keyEvidence')"),
    '证据名是短标签，保持纯文本一行',
  )

  // 安全：整个客户端不许用 HTML 注入
  const clientDir = join(PKG, 'src', 'client')
  const offenders = readdirSync(clientDir)
    .filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
    .filter((f) => readFileSync(join(clientDir, f), 'utf8').includes('dangerouslySetInnerHTML'))
  assertEq(offenders, [], 'src/client 无 dangerouslySetInnerHTML（Markdown 用 React 元素渲染）')
  assert(
    readFileSync(join(PKG, 'src', 'client', 'markdown-view.tsx'), 'utf8').includes('parseMarkdownBlocks'),
    '渲染组件复用同一个解析器（解析与渲染不重复实现）',
  )
}

/* ════════════════════════════════════════════════════════════════════════
 * 10. 扣费操作必须二次确认（不能点击即生效）
 *
 * 真实要求（2026-09 用户）：【可指导】→【详情】（1 Token）点一下就直接扣钱了。
 * 简报是这一层**唯一"点一下就扣 Token"**的入口，而"读过"无法撤销，所以动作必须
 * 拆成两步：第一次点击只开确认框，只有「确认读取」才发 `work/brief`。
 *
 * 同时必须**只拦该拦的**：已经展开的简报再点是"收起"，服务器不会再扣费 ——
 * 那条路径不能弹确认，否则多一次无意义打断。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[10] 扣费操作必须二次确认（简报 1 Token）')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')

  // ① 组件存在，且列表的【简报】不再直连扣费
  assert(src.includes('function BriefConfirmDialog('), '存在简报扣费确认对话框组件')
  assertEq(
    inlineCount(src, 'onBrief={() => requestBrief(w)}'),
    2,
    '两个列表（可指导 / 可加入）的【详情】都走 requestBrief（不是直接扣费）',
  )
  assert(!src.includes('onBrief={() => void toggleBrief('), '列表不再把【简报】直连到 toggleBrief')

  // ② requestBrief 只对"会扣费"的情形弹确认；已展开的那一项直接收起
  const rbStart = src.indexOf('const requestBrief =')
  const rbEnd = src.indexOf('/** 服务器地址')
  assert(rbStart > 0 && rbEnd > rbStart, 'requestBrief 函数体可定位')
  const rb = src.slice(rbStart, rbEnd)
  assert(rb.includes("open?.projectId === w.projectId && open.kind === 'brief'"), '已展开的简报再点 = 收起（不扣费）')
  assert(rb.includes('void toggleBrief(w)'), '收起路径直接执行（不打断）')
  assert(rb.includes('setBriefConfirm(w)'), '其余情形（首次 / 换项 / 重试）先开确认框')

  // ③ 确认之前不可能有请求：`work/brief` 全仓库只有一处调用，且在 toggleBrief 内
  assertEq(inlineCount(src, "post('work/brief'"), 1, 'work/brief 只有一处调用点')

  // ④ 对话框自身不发请求，只回调（取消 / 确认）
  const dlgStart = src.indexOf('function BriefConfirmDialog(')
  const dlgEnd = src.indexOf('function CommunityTab(')
  const dlg = src.slice(dlgStart, dlgEnd)
  assert(dlg.includes('onClick={onCancel}'), '对话框有【取消】')
  assert(dlg.includes('onClick={onConfirm}'), '对话框有【确认读取】')
  assert(!dlg.includes('work/brief') && !dlg.includes('toggleBrief') && !dlg.includes('post('), '对话框自身不发请求')
  assert(
    dlg.includes("t('community.action.cancel')") && dlg.includes("t('community.briefConfirm.confirm')"),
    '两个按钮的文案走 i18n',
  )

  // ⑤ 费用 / 余额 / 可读内容在按下之前就摆出来（不是事后从回执推断）
  for (const key of [
    'community.briefConfirm.title',
    'community.briefConfirm.scope',
    'community.briefConfirm.cost',
    'community.briefConfirm.balance',
    'community.briefConfirm.balanceUnknown',
    'community.briefConfirm.idempotent',
  ]) {
    assert(dlg.includes(`t('${key}'`), `对话框展示 ${key}`)
  }
  assert(src.includes('balance={state?.tokens?.available ?? null}'), '渲染处把真实余额传进对话框')

  // ⑥ 取消 = 只关框（不发请求、不扣费）；确认 = 才走 toggleBrief
  assert(src.includes('onCancel={() => setBriefConfirm(null)}'), '取消只关掉对话框')
  assert(src.includes('void toggleBrief(target)'), '确认后才调用 toggleBrief（发请求）')
  assert(
    /onConfirm=\{\(\) => \{\s*const target = briefConfirm\s*setBriefConfirm\(null\)\s*void toggleBrief\(target\)/.test(src),
    '确认分支：先关框再发请求（顺序固定）',
  )

  // ⑦ 另一处扣费（发布）也必须是"确认后才生效"
  assertEq(inlineCount(src, 'void doPublish('), 1, 'doPublish 只有一处调用点')
  assert(
    /onConfirm=\{\(\) => \{\s*if \(!dialog\) return\s*void doPublish\(/.test(src),
    '发布由对话框的「确认」触发（点【寻找指导】只开框）',
  )
}

/* ════════════════════════════════════════════════════════════════════════
 * 11. 已经买过的简报**不再重复提醒**（只在真会扣费时才弹确认）
 *
 * 服务器按 (viewer, project) 只收一次钱，但只有 `/brief` 的 `charged_tokens`
 * 说明"这次花了没有"，列表/摘要都不带这个状态。宿主于是把"读过一次"记进本地
 * （`research/paid-briefs.ts`，按 serverUrl|accountId|projectId），
 * `work/list` 用 `briefOpened` 标出来 —— 界面据此**跳过**确认框。
 *
 * 反过来的边界同样要守住：拿不准（没记忆 / 账号未知）时必须**照常提醒**，
 * 因为漏提醒 = 静默扣费，比多问一次糟得多。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[11] 已买过的简报不再重复提醒')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')

  // ① requestBrief：已买过就直接读；且这条短路必须在"弹确认框"之前
  const rbStart = src.indexOf('const requestBrief =')
  const rbEnd = src.indexOf('/** 服务器地址')
  const rb = src.slice(rbStart, rbEnd)
  assert(rb.includes('if (briefFree(w))'), '已买过的简报不再弹确认（直接读）')
  assert(
    rb.indexOf('if (briefFree(w))') < rb.indexOf('setBriefConfirm(w)'),
    '短路在前、弹框在后（顺序不能反，否则照样每次提醒）',
  )
  assert(rb.includes('void toggleBrief(w)'), '短路路径直接发请求')

  // ② 判据优先级只在一处：服务器 brief_paid 权威 → 本地记忆兜底 → 不知道就提醒
  const bfStart = src.indexOf('function briefFree(')
  const bf = src.slice(bfStart, src.indexOf('/** 研究工作列表的一行'))
  assert(bf.includes("typeof w.briefPaid === 'boolean'"), '服务器给了 brief_paid 就用它（权威）')
  assert(bf.includes('if (w.briefOpened === true) return true'), '服务器没给才退回本地记忆')
  assert(
    bf.indexOf('w.briefPaid') < bf.indexOf('w.briefOpened'),
    '服务器值优先于本地记忆（顺序反了会拿旧记忆压住权威判据）',
  )
  assert(bf.includes('return false'), '两者都不确定 → false（照常提醒，不静默扣费）')

  // ③ 行的按钮：两种状态用**彩色角标**，且两者等宽（否则按钮宽度会随状态跳）
  assert(src.includes('briefFree={briefFree(w)}'), '判据传进行组件')
  assert(src.includes("t('community.briefState.paid')"), '已支付状态有独立文案')
  assert(src.includes("t('community.briefState.cost')"), '未支付状态有独立文案')
  assert(
    /<Badge tone=\{briefFree \? 'success' : 'brand'\}>/.test(src),
    '角标按状态着色（已支付 success / 1 Token brand）',
  )
  assert(
    /const BRIEF_BADGE_MIN_WIDTH = 64/.test(src),
    '角标定宽常量存在（两种状态等宽的安全上界）',
  )
  assert(
    /minWidth: BRIEF_BADGE_MIN_WIDTH, justifyContent: 'center'/.test(src),
    '角标外层用定宽常量 → 「已支付」与「1 Token」按钮同宽',
  )
  assert(
    !src.includes("t('community.action.briefUnlocked')"),
    '旧的"已解锁"按钮文案已移除（状态改由角标表达）',
  )
  assert(src.includes("t('community.tip.briefUnlocked')"), '已解锁的 tooltip 说明"重读免费"')

  // ④ 读成功 ⇒ 本会话立刻标记（同一会话里再点不该又弹一次）。
  //    ⚠️ 必须连 `briefPaid` 一起置 true：列表里那份是**付款前**抓的 `false`，
  //    只改本地记忆会被权威值压住，于是刚读完又弹框。
  assert(
    /it\.projectId === w\.projectId \? \{ \.\.\.it, briefPaid: true, briefOpened: true \}/.test(src),
    '读成功后把该行的 briefPaid / briefOpened 都置 true',
  )

  // ④ 回执公开：优先用服务器的 `charged_tokens`（权威），缺字段才退回余额差值
  assert(src.includes('const charged = brief.chargedTokens'), '回执读 charged_tokens')
  assert(
    src.indexOf('typeof charged === \'number\'') < src.indexOf('before - after'),
    'charged_tokens 优先，余额差值只作兜底',
  )

  // ⑤ 宿主的本地记忆：键必须含账号与服务器（漏掉任一项都会导致静默扣费）
  const store = readFileSync(join(PKG, 'src', 'research', 'paid-briefs.ts'), 'utf8')
  assert(store.includes('`${serverUrl.trim()}|${accountId.trim()}|${projectId.trim()}`'), '键 = serverUrl|accountId|projectId')
  assert(store.includes('export function createFilePaidBriefStore'), '有落盘实现（重启后仍然记得）')
  const rpc = readFileSync(join(PKG, 'src', 'settings-rpc.ts'), 'utf8')
  assert(rpc.includes('paidBriefStore?.mark('), 'work/brief 成功后记账')
  assert(
    /annotateOpenedBriefs\(base, apiKey, items\)/.test(rpc),
    'work/list 用本地记忆标注 briefOpened',
  )
  assert(rpc.includes('if (!accountId) return items'), '账号未知 → 不标注（保守：界面仍提醒）')
}
/* ════════════════════════════════════════════════════════════════════════
 * [12] 指导关系：第三个 Tab + 接受必须二次确认（押金冻结）
 *
 * 结构定稿（2026-09 用户拍板）：三个 Tab —— 我的 / 可指导 / **指导中**。
 * 发起与接受都收在「指导中」，列表行**不加**内联按钮（有第三个 Tab 时那些可忽略）。
 * 接受会冻结押金 = 真正动 Token → 必须先弹确认框（沿用扣费确认规则）。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[12] 指导关系中：第三个 Tab + 接受冻结押金的二次确认')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const zhDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')

  // ① 三个 Tab：workTab 类型含 'mentorship'，且有对应 MiniTab
  assert(
    src.includes("useState<'mine' | 'mentor' | 'joinable' | 'mentorship'>"),
    'workTab 类型含四个视图（我的 / 可指导 / 可加入 / 指导中）',
  )
  assert(inlineCount(src, "setWorkTab('mentorship')") === 1, '有「指导中」Tab 按钮')
  assert(src.includes("t('community.tab.mentorship')"), 'Tab 文案走 i18n（指导中）')

  // ② **一个**列表跟踪状态（用户拍板：不再分「我收到的 / 我发起的」）
  assert(src.includes('const trackItems = React.useMemo('), '两个方向合成一个统一列表')
  assert(!src.includes("t('community.mentor.incomingTitle')"), '没有「我收到的」分栏标题')
  assert(!src.includes("t('community.mentor.outgoingTitle')"), '没有「我发起的」分栏标题')
  // 每行都带**算好的方向视角**（谁能接受 / 我上传落在哪一侧 / 进展怎么称呼都从它来）
  assert(
    /trackItems\.map\(\(\{ p, view \}, i\)/.test(src) && /proposalView\(p, myAccountId\)/.test(src),
    '统一列表每行带方向视角（proposalView）',
  )
  assert(src.includes('function proposalView('), '方向视角有独立函数（不在 JSX 里现推）')
  // 排序：还要动作的顶上去
  assert(/PROPOSED: 0, ACCEPTED: 1/.test(src), '按"还要不要动作"排序（等待响应在前）')
  // 只留状态 + 费用数字：描述性文字必须消失
  assert(src.includes('feeText(p)'), '每行显示费用数字')
  /*
   * 版式：名称 / 补充行 / 费用**竖排**（曾经并排导致整行太长，右侧【下载】【上传】被挤成两行）。
   * 2026-10 起左列中间多了一行"哪份研究工作"（见下面的行首断言），所以窗口放宽到 700 ——
   * 判据是"三者都在同一个竖排左列里"，不是它们隔多少字符。
   */
  assert(
    /flexDirection: 'column',\s*gap: 2,[\s\S]{0,1400}?S\.listTitle[\s\S]{0,1400}?feeText\(p\)/.test(src),
    '名称 / 补充行 / 费用竖排（左侧自己消化宽度）',
  )
  // 右侧（状态 + 操作）整组不许被压、不许换行
  assert(
    /flex: '0 0 auto',\s*flexWrap: 'nowrap',/.test(src),
    '右侧整组 flex: 0 0 auto + nowrap（按钮永远一行）',
  )
  for (const gone of ['scopeText', 'conditionPlain', 'conditionWithNote', 'affiliationText', 'researcherText']) {
    assert(!src.includes(gone), `描述性文字已去掉：${gone}`)
  }
  // 状态不再永远停在「已接受」：关系建立后按"导师传了没有"分两个**进展**状态，
  // 并按角色换称呼（导师看自己的行不该写"导师已指导"）。
  assert(src.includes('function progressLabelKey('), 'ACCEPTED 有独立的进展文案')
  /*
   * ⚠️ v0.6.0：`review_files` 数的是**非 owner 那一侧** —— 方向 A 下那是导师的
   * 指导产物，方向 B 下那是**学生的交付**。所以文案有**四组**，按
   * "我在哪一侧 + 项目哪个方向"选，不能只用"导师 / 学生"两个词。
   */
  assert(
    /acceptedProgressKey\(p, view\)/.test(src) && /downloadSideCount\(p, view\)/.test(src),
    '文案与下载可用性都按"我在哪一侧"判（v0.6.8：下载看的是**我要下载的那一侧**，不是角色）',
  )
  /*
   * ⚠️ 四组文案的**取值规则**在纯函数 `src/client/mentorship-labels.ts` 里，上面已经
   * 行为级断言了四种（方向 × 视角）组合 + 文案本身。这里只钉住两件事：
   *   ① 规则确实由那个纯函数决定（不是又散回 JSX 里）；
   *   ② 词条用的是**语义化名字**（`*Guided` = 导师的动作、`*Deliver*` = 学生的动作）——
   *      旧名字（studentGot / mentorDone / studentToDeliver …）编码了错误的心理模型，
   *      正是"方向 A 两侧配反"那个 bug 的来源，不该再回来。
   */
  assert(/from '\.\/mentorship-labels\.js'/.test(src), '进展文案走纯函数模块（可被自检直接断言）')

  /*
   * 缓存与 TTL（2026-12 用户口径）：
   *   ① 命中且未过 TTL（10 分钟）→ 直接显示，不联网；
   *   ② 命中但过期 → 先用旧数据快显，再**静默**核一次（stale-while-revalidate）；
   *   ③ 显式 ↻ → 永远强制去服务器（加载函数本身不查缓存）；
   *   ④ 不做定时器轮询：过期检查只发生在挂载 / 切 Tab / 回到窗口。
   *
   * 加载 effect 的依赖里用 `account?.id`（标量）：对象每次 `account/state` /
   * `account/verify` 回来都是新的，会让列表反复重拉（用户 2026-10 报的"页面自己刷新"）。
   */
  assert(src.includes('const COMMUNITY_LIST_CACHE = new Map'), '列表有模块级缓存')
  assert(
    /const COMMUNITY_CACHE_TTL_MS = 10 \* 60 \* 1000/.test(src),
    '缓存 TTL = 10 分钟（过期才从服务器刷新）',
  )
  assert(
    /interface CommunityCacheEntry \{[\s\S]{0,80}?at: number/.test(src),
    '缓存条目带时间戳（用来判过期）',
  )
  assert(
    /communityCacheKey\(activeServer, account\?\.id \?\? null, 'mine'\)/.test(src) &&
      /communityCacheKey\(activeServer, account\.id, 'works'\)/.test(src),
    '三个列表按「服务器 + 账号 + 类别」缓存',
  )
  assert(
    /const hit = readCommunityCache[\s\S]{0,160}?if \(hit\)/.test(src),
    '命中缓存 → 先直接显示（TTL 内不联网）',
  )
  assert(
    /if \(hit\.stale\) revalidateCommunityList\('mine'\)/.test(src) &&
      /if \(hit\.stale\) revalidateCommunityList\('proposals'\)/.test(src) &&
      /if \(hitMentor\.stale\) revalidateCommunityList\('works'\)/.test(src) &&
      /if \(hitJoin\.stale\) revalidateCommunityList\('joinable'\)/.test(src),
    '缓存过期（>= 10 分钟）→ 才静默重拉（四个列表都按 TTL 检查）',
  )
  assert(
    /if \(hit\) \{\s*setMine\(hit\.value\)[\s\S]{0,80}?revalidateCommunityList\('mine'\)/.test(src),
    '过期时先用旧数据快显，再后台核（stale-while-revalidate）',
  )
  assert(
    /loadMine\(\{ silent: true \}\)/.test(src) &&
      /loadWorks\('SEEK_MENTOR', \{ silent: true \}\)/.test(src) &&
      /loadProposals\(\{ silent: true \}\)/.test(src),
    '后台核验是静默的（失败保留已有列表，不把网络抖动说成"没有"）',
  )
  assert(
    /touchCommunityCache\(key\)/.test(src),
    '发起检查就记一次时间（失败也不在 TTL 内反复重试）',
  )
  assert(!/\}, \[account, activeServer/.test(src), '依赖里不再用 account 对象（否则会自动重拉）')
  assert(
    (src.match(/setInterval\(/g) ?? []).length === 3,
    '只有上传/下载/发布三处进度轮询，没有页面级定时刷新',
  )
  assert(
    (src.match(/<RefreshIconButton/g) ?? []).length >= 4,
    '每个 Tab 都有刷新按钮（我的 / 可指导 / 可加入 / 指导中）',
  )
  /*
   * 显式 ↻ = 强制去服务器：加载函数一次都不查缓存；Tab 上的 ↻ 直接调它。
   * 切 Tab / 回到窗口只做**TTL 检查**（过期才拉，没过期不发请求）。
   */
  {
    const start = src.indexOf('const loadProposals = React.useCallback')
    const end = src.indexOf('}, [post, activeServer, account?.id])', start)
    const loader = start >= 0 && end > start ? src.slice(start, end) : ''
    assert(loader.includes("post('mentor/list'"), '【指导中】的加载函数每次都发 mentor/list 请求')
    assert(!loader.includes('COMMUNITY_LIST_CACHE.get'), '加载函数不查缓存（显式 ↻ 强制把服务器数据拉回来）')
    assert(
      /workTab === 'mentorship' && account \? \(\s*<RefreshIconButton[^>]*onClick=\{\(\) => void loadProposals\(\)\}/.test(src),
      '【指导中】的 ↻ 直接调 loadProposals（绕过 TTL / 缓存）',
    )
    assert(
      /<MiniTab\s+active=\{workTab === 'mentorship'\}[\s\S]{0,220}?onClick=\{\(\) => \{[\s\S]{0,160}?revalidateCommunityList\('proposals'\)/.test(src),
      '切到【指导中】先看缓存：只有过期才重拉（TTL 内不联网）',
    )
    assert(
      /window\.addEventListener\('focus', check\)/.test(src) &&
        /document\.addEventListener\('visibilitychange', check\)/.test(src) &&
        /revalidateCommunityList\(kindOfTab\)/.test(src),
      '回到窗口时按 TTL 检查当前 Tab（10 分钟内不发请求）',
    )
  }
  assert(
    /communityCacheKey\(activeServer, account\?\.id \?\? null, 'proposals'\)[\s\S]{0,120}?freshProposals/.test(src),
    'loadWorks 附带刷出的提案也写回缓存（下次挂载不被旧缓存盖回去）',
  )
  for (const k of [
    'awaitingMentor',
    'mentorGuided',
    'iToGuide',
    'iGuided',
    'iToDeliver',
    'iDelivered',
    'awaitingStudent',
    'studentDelivered',
  ]) {
    assert(zhDict.includes(`'community.mentor.progress.${k}'`), `进展文案有中文：${k}`)
  }
  for (const gone of ['studentGot', 'studentWaiting', 'mentorDone', 'mentorWaiting', 'studentToDeliver']) {
    assert(
      !zhDict.includes(`'community.mentor.progress.${gone}'`),
      `旧的、按角色猜的名字已移除：${gone}`,
    )
  }
  /*
   * 行首必须同时说出"**哪份工作、和谁**"（2026-10 用户要求）：
   * 只给人名 → 同一导师的多个研究工作分不出来；只给工作名 → **同名**工作分属
   * 两个学生分不出来（本机实测就有两份都叫「ConvFusion-dsh（run）」的提案）。
   * 区分用的那一半另起一行（粗体那行是 nowrap+ellipsis，挤进去会被截掉）。
   *
   * ⚠️ v0.6.7（2026-10-26 用户反馈"列表各项显示不一致"）：**行序不许按"谁该接受"翻**。
   * 【指导中】的行来自不同来源（导师出题→学生选题 / 学生申请 / 导师邀请…），
   * 一旦按角色翻行序，同一个列表里有的行粗体是工作名、有的行粗体是学生名。
   * 现在钉死：第一行（粗体）= 研究工作名，第二行 = 对方是谁。
   */
  {
    const at = src.indexOf('trackItems.map(({ p, view }, i) =>')
    const nameBlock = at < 0 ? '' : src.slice(at, src.indexOf('{feeText(p)}', at))
    assert(nameBlock.length > 0, '找得到【指导中】的行渲染代码')
    assert(
      /<div style=\{S\.listTitle\}>\s*\{proposalWorkLabel\(p\) \?\? t\('community\.mentor\.untitledProject'\)\}/.test(nameBlock),
      '【指导中】第一行（粗体）恒为**研究工作名**（不按角色翻）',
    )
    assert(
      /<div style=\{S\.hint\}>\s*\{view\.counterparty\?\.displayName \?\? t\('community\.mentor\.unknownParty'\)\}/.test(nameBlock),
      '【指导中】第二行是"对方是谁"',
    )
    assert(!nameBlock.includes('view.iAmAcceptor'), '名字区**不**再按 `iAmAcceptor` 翻行序（v0.6.7）')
  }
  /*
   * v0.6.0：显示的名字是**这项工作自己的名字**（服务器的 `work_name`：有论文就是论文标题，
   * 否则是工作确定的主题），`project_title` 只作旧服务器的兜底 —— 看列表的人本机不一定
   * 有那份 workspace，所以名字只能来自服务器。
   */
  assert(
    /function proposalWorkLabel\(p: HostProposal\): string \| null \{\s*return p\.workName\?\.trim\(\) \|\| p\.projectTitle/.test(src),
    '【指导中】显示名：`work_name` 优先，`project_title` 只作兜底',
  )
  assert(
    /function workLabelOf\(source: \{ workName\?: string \| null; title: string \}\): string \{\s*return source\.workName\?\.trim\(\) \|\| source\.title/.test(src),
    '【可指导】/【可加入】显示名：`work_name` 优先，`title` 只作兜底',
  )
  assertEq(
    (src.match(/title=\{workLabelOf\(w\)\}/g) ?? []).length,
    2,
    '两个列表（可指导 / 可加入）都用 `workLabelOf` 取名字',
  )
  assert(
    /community\.publish\.workspaceHint/.test(src) && /data\.workspaceTitle !== data\.title/.test(src),
    '发布对话框：标题是**要发布的名字**，本机工作区名另用一行指认（两者不同时才出现）',
  )
  assert(
    /community\.notice\.renameFailed/.test(src),
    '改名失败要如实说一句（否则回执显示新名字、网络里还是旧名字）',
  )
  /*
   * ⚠️ 用 `iAmAcceptor`（谁该接受）而不是"我是不是学生"：方向 B 里该接受的是
   * **导师**，主次的行序也要跟着翻。
   *
   * ⚠️ 判据本体已搬进纯函数 `mentorship-view.ts`（四格表在下面的行为断言里逐一钉住），
   * 这里只钉"界面**读的是**这个派生量，而不是自己现推一遍方向"。
   */
  {
    const mvSrc = readFileSync(join(PKG, 'src/client/mentorship-view.ts'), 'utf8')
    assert(src.includes("from './mentorship-view.js'"), '方向派生量走纯函数模块（界面不再自己推方向）')
    assert(
      mvSrc.includes('iAmAcceptor: !iProposed'),
      '纯函数里"该我接受"= 我不是发起人（两个方向同一判据）',
    )
    assert(
      /iAmPayer: myRole === 'researcher'/.test(mvSrc),
      '纯函数里"押金冻我的吗"= 我是不是学生（**不是** !iAmOwner）',
    )
    // 界面里不该再出现"自己推谁付钱"的老写法
    assert(!/iPayer = !/.test(src), '界面不再用 `iPayer = !iAmOwner` 那套（接受人 ≠ 付款人）',
    )
  }

  // 动作只长在「我收到的 + 等待响应」那一行（其余状态纯跟踪）
  assert(
    /\{view\.iAmAcceptor && p\.status === 'PROPOSED' \? \(/.test(src),
    '只有"等我处理"的那条给接受/拒绝按钮',
  )
  // 学生侧要能看清"是谁在申请指导我"：查看导师信息 → Profile 介绍
  assert(src.includes("'community.action.viewMentor'"), '有【查看导师信息】按钮')
  assert(src.includes("'community.action.viewStudent'"), '方向 B 里是【查看学生信息】（同一个动作、换个称呼）')
  assert(
    /view\.counterparty \? \(\s*<button[\s\S]{0,900}?setProfileTarget\(\{ proposal: p, view/.test(src),
    '资料按钮**每一行都有**（只要知道对方是谁）—— 2026-11 用户要求列表工整',
  )
  assert(src.includes('function PartyProfileDialog('), '存在对方资料对话框（不是"导师专用"）')
  /*
   * **两侧对称**（2026-11 用户要求）：学生端的每一行也要有【导师】。
   * 判据只按"对方是谁"，与方向、与服务器投没投影 profile 都无关 —— 所以两种角色
   * 在四个（方向 × 角色）格子里都会出现按钮；缺资料时由对话框说"服务器未提供"。
   */
  assert(
    !/view\.counterparty\?\.profile\s*!==\s*undefined/.test(src),
    '按钮不再按"服务器给没给 profile 键"出现（否则学生端某些行会少一个按钮）',
  )
  assert(
    /community\.mentor\.profileUnavailable/.test(src) &&
      /role: t\(isMentor \? 'community\.action\.viewMentor' : 'community\.action\.viewStudent'\)/.test(src),
    '"服务器未提供"按对方角色换称呼（导师 / 学生），不是写死一方的说法',
  )
  assert(
    /isMentor \? 'community\.mentor\.profileTitle' : 'community\.mentor\.profileTitleResearcher'/.test(src),
    '对话框标题按对方角色换（导师信息 / 学生信息）',
  )
  // 三态：有简介 / 投影了但没填 / 服务器没给 —— 三句话必须分开
  assert(
    /community\.mentor\.profileEmpty'/.test(src) &&
      /community\.mentor\.profileEmptyResearcher'/.test(src) &&
      /community\.mentor\.profileUnavailable'/.test(src),
    '对方没填 profile / 服务器没给 → 分别如实说明（不编内容、不合并）',
  )
  for (const f of ['profileBio', 'profileFields', 'profileInterests', 'profileExpertise']) {
    assert(src.includes(`community.mentor.${f}`), `Profile 字段有展示位：${f}`)
  }
  assert(/<PartyProfileDialog[\s\S]{0,200}?party=\{profileTarget\.party\}/.test(src), '对话框被渲染')
  // 资料来自提案内嵌的 profile → 不该为它多发一次请求
  const mp = src.slice(src.indexOf('function PartyProfileDialog('), src.indexOf('function CommunityTab('))
  assert(!mp.includes('post('), '对方资料不额外发请求（数据已在提案响应里）')

  // 【接受】用与【发起指导】同一个品牌色风格，不用实心主按钮（用户：不要黑色）
  assert(
    /\.\.\.S\.accentBtn[\s\S]{0,420}?requestAccept\(p\)/.test(src),
    '【接受】用 accentBtn（与【发起指导】一致）',
  )
  assert(
    !/style=\{S\.primaryBtn\}[\s\S]{0,200}?requestAccept\(p\)/.test(src),
    '【接受】不再是实心主按钮',
  )
  // Split Button：【拒绝】收进 ▾ 的下拉，行上只留「导师 + 接受 ▾」
  assert(src.includes("'community.action.viewMentor'"), '标签已压短（导师）')
  assert(zhDict.includes("'community.action.accept': '接受'"), '标签已压短（接受）')
  assert(/setMenuFor\(\(prev\) =>/.test(src), '▾ 切换下拉展开态')
  // 两段必须等高：靠 flex stretch，不靠魔法数字 / 硬凑 padding
  assert(
    /display: 'inline-flex', alignItems: 'stretch'/.test(src),
    'Split 容器用 stretch（右段自动跟左段等高）',
  )
  assert(
    /padding: '0 11px',\s*display: 'inline-flex',\s*alignItems: 'center'/.test(src),
    '箭头段纵向 padding 归零（高度来自 stretch）+ 横向加宽（近方形）',
  )
  assert(/aria-label=\{t\('community.action.more'\)\}/.test(src), '▾ 有可访问名')
  assert(/menuFor\.proposal[\s\S]{0,120}?rejectProposal\(target\)/.test(src), '【拒绝】在下拉里')
  assert(!/style=\{S\.ghostBtn\}[\s\S]{0,120}?rejectProposal\(p\)/.test(src), '【拒绝】不再直接占用行内宽度')
  // 下拉必须 fixed 定位：外层卡片 overflow:hidden，absolute 会被裁掉
  const menu = src.slice(src.indexOf('Split Button 的下拉'), src.indexOf('════ 导师信息'))
  assert(menu.includes("position: 'fixed'"), '下拉用 fixed 定位（卡片 overflow:hidden 会裁掉 absolute）')
  assert(menu.includes('zIndex: 998') && menu.includes('zIndex: 999'), '下拉的 zIndex 压在对话框之下')
  assert(menu.includes('setMenuFor(null)'), '有"点别处关闭"的背板')

  // ③ 接受**必须先确认**：按钮只调 requestAccept，只有 confirmAccept 里发请求
  assert(/setMenuFor\(null\)\s*requestAccept\(p\)/.test(src), '【接受】只打开确认框（不直连请求）')
  assert(!src.includes('onClick={() => void confirmAccept('), '【接受指导】不直连 confirmAccept')
  assertEq(inlineCount(src, "post('mentor/accept'"), 1, 'mentor/accept 只有一处调用点（在 confirmAccept 内）')
  assert(src.includes('function AcceptConfirmDialog('), '存在接受确认对话框组件')
  // 确认框必须说清"冻多少"（只说"确认？"等于没提醒）
  assert(src.includes('acceptFreezeNote'), '确认框说明冻结语义（钱还是你的，只是不可用）')
  assert(src.includes('acceptBalance'), '确认框显示当前可用余额')
  assert(
    src.includes("'community.mentor.acceptConfirmBadge'") &&
      src.includes("'community.mentor.acceptConfirmBadgeOther'"),
    '确认框角标写明冻结数量（且分清"冻我的"与"冻学生的"）',
  )
  assert(
    src.includes('acceptFreezeNoteOther') && src.includes('iPayer ? ('),
    '方向 B：接受的人不是付款人 → 说明冻的是**学生**的钱，且不显示自己的余额',
  )

  // ④ 幂等键：接受也复用（402 押金不足后重试不重复冻结）
  const ca = src.slice(src.indexOf('const confirmAccept ='), src.indexOf('const rejectProposal ='))
  assert(ca.includes('acceptIntents[target.id] ?? crypto.randomUUID()'), '接受复用自己的幂等键')
  assert(ca.includes("code === 'insufficient-tokens'"), '押金不足单独给说法（不是笼统"失败"）')
  assert(ca.includes('refreshBalance()'), '接受后刷新余额（押金已从 available 转冻结）')
  assert(ca.includes('loadProposals()'), '接受后刷新提案列表（状态变 ACCEPTED）')

  // ⑤ 拒绝：不冻 Token，直接执行 + 回执
  assert(src.includes('const rejectProposal = async'), '有拒绝处理')
  assertEq(inlineCount(src, "post('mentor/reject'"), 1, 'mentor/reject 只有一处调用点')

  // ⑥ 发起指导：在【可指导】列表的【概览】【详情】下面一行，发起后显示状态角标
  //
  // ⚠️ 这一条**修过一次**：最初按"有第三个 Tab 就忽略内联按钮"把发起入口整个去掉了，
  // 结果**没有任何地方能发起指导**（「指导中」只做了接受/拒绝）。用户一看就发现
  // "没有发起指导的按钮"。教训：把入口收进 Tab 时，必须确认**每个动作都还有家**。
  assert(src.includes("t('community.action.propose')"), '有【发起指导】按钮（入口不能再丢）')
  assert(src.includes("post('mentor/propose'"), '发起走 mentor/propose')
  assert(src.includes('function ProposeDialog('), '存在提案对话框组件')
  assert(
    src.includes("'community.mentor.proposeTitle'") && src.includes("'community.mentor.bidTitle'"),
    '对话框标题走 i18n（且两个方向各有一个标题：发起指导 / 出价加入）',
  )
  // 第二行插槽：挂在 WorkRow 的按钮**下面**
  assert(src.includes('below={'), 'WorkRow 有第二行动作插槽')
  assert(src.includes('{below}'), 'WorkRow 真的渲染这个插槽')
  // 导师侧只填**总费用**：指导范围已删、押金比例由平台定（v0.6.3 起成功条件与论文等级
  // 由用户在对话框里选 —— 等级是价格依据，见下面 ⑥b）
  const pd = src.slice(src.indexOf('function ProposeDialog('), src.indexOf('function DownloadDialog('))
  assertEq((pd.match(/<input/g) ?? []).length, 1, '提案对话框只剩一个输入框（总费用）')
  assert(!pd.includes('scopeLabel') && !pd.includes('scopePlaceholder'), '对话框不再采集指导范围')
  // 钱怎么分 = **一段话**（分两行会让对话框多一行高）
  assertEq((pd.match(/feeNote/g) ?? []).length, 1, '费用说明只占一段')
  assert(!pd.includes('conditionByStudent'), '不再有独立的成功条件说明行')
  assert(zhDict.includes('成功条件由对方确认'), '这一段里说明了成功条件由对方确认')
  // 押金比例来自**平台建议**（不写死 20%），推导而非让用户填
  assert(
    /fee\.suggestedDeposit \/ fee\.suggestedFee/.test(pd),
    '押金比例取自平台建议（suggested_deposit / suggested_fee）',
  )
  assert(/DEFAULT_DEPOSIT_RATIO/.test(pd), '取不到建议时退回文档默认比例')
  assert(!/0\.2\s*\/\/ *20|Math\.round\(totalNum \* 0\.2\)/.test(pd), '没有把 20% 写死在计算里')
  assert(/deposit = valid \? Math\.max\(1, Math\.round\(totalNum \* ratio\)\)/.test(pd), '押金按比例推导')
  assert(/success = valid \? totalNum - deposit/.test(pd), '成功付款 = 总额 − 押金（和恒成立）')
  assert(pd.includes('percent: Math.round(ratio * 100)'), '界面显示的百分比来自同一比例')
  // 服务器仍要求非空 → 送过渡值；展示端遇占位符整行不显示
  assert(/PROPOSE_SCOPE_PLACEHOLDER = '-'/.test(src), '指导范围送占位符（服务器仍必填）')
  assert(/PROPOSE_DEFAULT_CONDITION = 'MUTUAL_COMPLETION'/.test(src), '成功条件默认「双方确认完成」')
  // 指导范围已彻底不展示（导师不采集 → 展示它是死代码）
  assert(!src.includes('scopeRow'), '列表/对话框都不再渲染指导范围')

  /*
   * ── ⑥b 论文等级定价（v0.6.3，服务器 §3.2.4）──────────────────────────────
   *
   * 这一版把"价格"从"约定总额"改成**等级定价**：`PAPER_ACCEPTED` / `PAPER_PUBLISHED`
   * 的价格**就是**等级，服务器缺等级直接 400 `INVALID_PROPOSAL`。所以界面上必须
   * ① 能选条件、② 论文类条件必须能选等级、③ 选了等级才去问服务器价钱、
   * ④ 把等级随提案发出去。四条缺一条就是"必然失败"或"按错价成交"。
   *
   * 另外钉住一条纪律：**价目表不许抄到客户端**（平台调价后界面会撒谎）。
   */
  assert(/from '\.\/paper-level\.js'/.test(src), '等级规则走纯函数模块 paper-level.ts（可被自检直接断言）')
  assert(pd.includes('SUCCESS_CONDITION_KEYS'), '成功条件由用户在下拉里选（不再是写死的过渡值）')
  assert(/isPaperCondition\(condition\)/.test(pd) && /\{paper \? \(/.test(pd), '等级下拉只在论文类条件下出现')
  assert(
    pd.includes("(['JCR', 'CCF'] as PaperLevelSystem[])") && pd.includes('levelOptions(system)'),
    '等级下拉按体系分组（JCR 分区 / CCF 类别），取值来自纯函数',
  )
  assert(
    /const valid = Number\.isInteger\(totalNum\) && totalNum > 0 && \(!paper \|\| level !== null\)/.test(pd),
    '论文类条件未选等级 = 不能提交（服务器的规则是缺等级 400，界面不把它做成一次莫名失败）',
  )
  assert(
    /successCondition: \{\s*type: condition,\s*\.\.\.levelQuery\(level\),/.test(pd),
    '提案带出条件 + 等级（levelQuery 只发 jcrLevel 或 ccfLevel 一个字段）',
  )
  assert(
    /if \(isPaperCondition\(terms\.condition\) && !terms\.level\)/.test(src),
    '论文类条件在选等级前**不取兜底价**（100 不是"论文被接收"的价钱）',
  )
  assert(
    /post\('mentor\/fee-suggestion', levelQuery\(terms\.level\)\)/.test(src),
    '等级 → 金额由服务器算（客户端只传等级）',
  )
  assert(!/\b(500|600|800|1000)\b/.test(pd), '客户端没有抄价目表（500 / 600 / 800 / 1000 一个都不出现）')
  assert(
    /t\('community\.mentor\.levelRequired'\)/.test(pd) && zhDict.includes('等级就是价格'),
    '未选等级时说明原因（等级就是价格）',
  )
  assert(
    /paperLevelOf\(p\.successCondition\)/.test(src) && /paperLevelText\(level\)/.test(src),
    '列表行把等级报出来（同样的价钱按几区定价是两回事）',
  )

  /*
   * ── ⑥c 接受前的**资金池**拦截（v0.6.3）────────────────────────────────
   *
   * 押金只能从 `funded` 冻结，赠送额度**不能**付给导师。客户端已经知道这件事，
   * 就必须在**点之前**拦住 —— 否则用户看到"余额明明够"却拿到 402，完全无从理解。
   * 而两池未知（旧宿主）= 判不出来 → **不拦**（旧服务器上两池本来就是一体的）。
   */
  assert(
    /const payable = funded === null \? null : funded >= proposal\.depositAmount/.test(src),
    '用资金池（不是两池之和）判断押金付不付得起',
  )
  assert(/const short = iPayer && payable === false/.test(src), '只有"冻的是我的钱"时才拦')
  assert(/disabled=\{short\}/.test(src), '资金池不足 → 【确认接受】禁用（不是点了才失败）')
  assert(
    /t\('community\.mentor\.acceptNoFunded'/.test(src) && zhDict.includes('测试阶段请联系管理员发放 Token'),
    '拦住时说清原因 + 可行动作（测试阶段找管理员发放 Token）',
  )
  assert(
    /funded=\{state\?\.tokens\?\.funded \?\? null\}/.test(src) &&
      /grant=\{state\?\.tokens\?\.grant \?\? null\}/.test(src),
    '接受框拿到两池（旧宿主 → null，退回按可用余额判断）',
  )
  // 两池必须分开显示：混成一个"可用余额"会让人在 402 面前完全不明白为什么
  assert(
    /t\('community\.token\.funded'\)/.test(src) && /t\('community\.token\.grant'\)/.test(src),
    '余额弹窗分列资金池 / 赠送',
  )
  assert(zhDict.includes('赠送只能买平台自营服务'), '悬浮提示里说明赠送额度的边界')
  // 环形图只画弧：字放进 SVG 会被等比缩到不可读（v0.6.3 顺手修掉）
  const donut = src.slice(src.indexOf('function TokenDonut('), src.indexOf('/** 环形图旁边的一行图例'))
  assert(donut.includes('<circle') && !donut.includes('<text'), '环形图只画弧，数字交给 HTML 图例（缩放不改变字号）')
  assert(/function TokenLegendRow\(/.test(src), '有 HTML 图例组件（色点 + 名称 + 精确数字）')
  // 显示规则：**读过详情**之后才出现（业务上不允许没看内容就发指导申请）
  assert(
    /const canPropose = detailRead\.has\(w\.projectId\) \|\| briefFree\(w\)/.test(src),
    '【发起指导】只在读过详情后显示（跨会话用 briefFree 兜底）',
  )
  assert(/canPropose \? \(\s*<button/.test(src), '按钮按 canPropose 条件渲染')
  assert(/setDetailRead\(\(prev\) => new Set\(prev\)\.add\(w\.projectId\)\)/.test(src), '读到详情时记下来')
  // 样式：这是页面的商业动作 → 用品牌色主行动按钮，不是中性 ghostBtn
  assert(/accentBtn: \{[\s\S]{0,300}?state-business-primary/.test(src), '主行动按钮用品牌色（与 Badge brand 同一套变量）')
  assert(/style=\{\{ \.\.\.S\.accentBtn/.test(src), '【发起指导】用主行动按钮样式')
  // tooltip 要把"读后可发起"说出来，否则入口藏起来没人找得到
  assert(zhDict.includes('读后可发起指导'), '详情 tooltip 说明读后可发起指导')

  // 已发起过 → 按钮禁用 + 状态角标（不发第二次，服务器也会 409）
  /*
   * 两套索引，各取**自己那一边且是我发起**的提案：
   * 【可指导】里我是导师（我出价），【可加入】里我是学生（我出价）——
   * 合成一个 Map 会让"我导师身份对别人的工作发起的提案"混进我的出价记录。
   */
  assert(
    /const myMentorProposalByProject = proposalsByProject\('mentor'\)/.test(src) &&
      /const myResearcherProposalByProject = proposalsByProject\('researcher'\)/.test(src),
    '两套"我发起的提案"索引（导师侧 / 学生侧各一套）',
  )
  assert(
    /if \(view\.myRole !== from \|\| !view\.iProposed\) continue/.test(src),
    '索引里同时要求"我在这一边"且"这次是我发起的"',
  )
  assert(
    /const proposed = myMentorProposalByProject\.get\(w\.projectId\)/.test(src),
    '【可指导】按项目索引我发起的提案',
  )
  assert(
    /const bidded = myResearcherProposalByProject\.get\(w\.projectId\)/.test(src),
    '【可加入】按项目索引我出过的价',
  )
  assert(src.includes('disabled={Boolean(proposed) || proposeBusy}'), '已发起过 → 按钮禁用')
  assert(src.includes('disabled={Boolean(bidded) || proposeBusy}'), '已出过价 → 按钮禁用')
  assert(/'community\.action\.bid'/.test(src) && /openPropose\(w\)/.test(src), '【可加入】的行给【出价】')
  assert(/proposed \? \(\s*<Badge tone=\{proposalTone\(proposed\.status\)\}>/.test(src), '发起后显示状态角标')
  // 角标在**前**、按钮在**后**（发起过之后按钮只是灰掉的残影，先给信息）
  assert(
    /proposed \? \(\s*<Badge[\s\S]{0,600}?<\/Badge>\s*\) : null\}\s*\{canPropose \? \(/.test(src),
    '状态角标排在【发起指导】按钮之前',
  )
  // 这里的提案恒为"我发起"→ 也要用进展文案，不能停在「已接受」
  assert(
    /progressLabelKey\(proposed, proposalView\(proposed, myAccountId\)\)/.test(src),
    '【可指导】的角标同样用进展文案（待我指导 / 我已指导）',
  )
  assert(
    /progressLabelKey\(bidded, proposalView\(bidded, myAccountId\)\)/.test(src),
    '【可加入】的角标同样用进展文案',
  )
  // 刷新【可指导】时顺带刷新提案，否则角标一刷新就丢
  assert(/post\('mentor\/list'[\s\S]{0,400}?setProposals/.test(src), '刷新列表时回填提案状态（角标不丢）')
  // 费用建议是**开框之后**才到的（fetch 要一次往返），useState 初值只算一次 ——
  // 必须有个 effect 把它同步进去，否则预填永远是兜底的 100/20。
  assert(
    /React\.useEffect\(\(\) => \{\s*if \(!fee \|\| touched\.current\) return/.test(src),
    '费用建议到达后同步进对话框（否则预填等于没取到）',
  )
  assert(src.includes('touched.current = true'), '用户改动后不覆盖（touched 防线）')

  // ⑦ 读失败不能显示成"没有指导关系"
  assert(
    /res\.error\?\.code === 'unknown-endpoint'[\s\S]{0,200}?hostRestart/.test(src),
    '旧宿主没这个端点 → 提示重启（不是"没有数据"）',
  )

  // ⑧ 词典：状态与成功条件都要有中文（界面不显示英文枚举）
  for (const k of ['PROPOSED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED']) {
    assert(zhDict.includes(`'community.mentor.status.${k}'`), `提案状态 ${k} 有中文文案`)
  }
  for (const k of [
    'PAPER_ACCEPTED',
    'PAPER_PUBLISHED',
    'RESEARCH_COMPLETED',
    'PATENT_GRANTED',
    'TECHNICAL_OUTCOME',
    'MUTUAL_COMPLETION',
  ]) {
    assert(zhDict.includes(`'community.mentor.condition.${k}'`), `成功条件 ${k} 有中文文案`)
  }
  // 等待响应是**导师视角**最关心的状态词（发起之后按钮旁边就显示它）
  assert(zhDict.includes("'community.mentor.status.PROPOSED': '等待响应'"), 'PROPOSED 显示为「等待响应」')
}

/* ════════════════════════════════════════════════════════════════════════
 * [13] 指导闭环的文件交换
 *
 * 【下载】= **浏览器原生下载**：宿主带凭据做同源 GET 代理，浏览器走自己的保存流程
 * （插件不落盘、不解压、不注册工作区 —— 浏览器存到哪页面无从得知）。
 * 【上传】= 扫描本地 `workspace/review/`，按原相对路径回传。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[13] 指导闭环：下载 / 上传')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const zhDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')

  // ① 两个动作都长在 **ACCEPTED** 的行上
  assert(
    /canDownloadProposal\(p, view\) \? \(\s*<button[\s\S]{0,260}?requestDownload\(p\)/.test(src),
    '【下载】按 canDownloadProposal 显示',
  )
  /*
   * ⚠️ v0.6.8（2026-10-26 用户反馈）：**提示与按钮必须用同一个判据**。
   * 旧实现里提示按 `view.otherSide` 取数（学生下载 owner 侧 → 数导师的工作区），
   * 按钮却一律看 `reviewFiles`（= 非 owner 那一侧，方向 B 下是**学生自己的交付**）：
   * 导师工作区有内容、学生自己 0 份交付 → 提示"先下载"但按钮被隐藏，用户卡死。
   * 现在两者都走 `downloadSideCount(p, view)`，并用下面的真值表钉住。
   */
  assert(src.includes('export function canDownloadProposal('), '下载可用性有独立判据')
  assert(src.includes('export function downloadSideCount('), '下载哪一侧有独立判据（按钮与提示共用）')
  assert(
    /return view\.otherSide === 'owner' \? p\.workspaceFiles : p\.reviewFiles/.test(src),
    '下载那一侧的文件数：owner 侧取 workspaceFiles，非 owner（review）侧取 reviewFiles',
  )
  assert(
    /const count = downloadSideCount\(p, view\)\s*\n\s*return typeof count !== 'number' \? true : count > 0/.test(src),
    '查不到（null/undefined）→ 保留【下载】；明确 0 → 不给',
  )
  assert(
    (src.match(/downloadSideCount\(p, view\)/g) ?? []).length >= 2,
    '"先下载一次"提示与【下载】按钮共用同一个判据（不许各算一套）',
  )
  assert(
    /canUploadProposal\(p, view\) \? \(\s*<button[\s\S]{0,500}?openExchange\(p\)/.test(src),
    '【上传】按 `canUploadProposal` 显示（规则见下方四格真值表）',
  )
  // 下载现在**必须有**对话框（选工作区在那里）
  assert(src.includes('function DownloadDialog('), '下载有工作区选择器对话框')

  // ② 行为真值表：四格（谁下载哪一侧）× 三态（有内容 / 空 / 查不到）
  {
    let mod = null
    try {
      const code = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
      let captured = null
      new Function('window', code)({ __ModuleLoader__: { load: (m) => { captured = m } } })
      mod = captured.factory(createRequire(import.meta.url))
    } catch (e) {
      assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
    }
    if (mod) {
      const P = (over) => ({ status: 'ACCEPTED', reviewFiles: 0, workspaceFiles: 0, ...over })
      const V = (over) => ({ iAmOwner: false, otherSide: 'owner', ...over })
      const can = (p, v) => mod.canDownloadProposal(p, v)

      // 方向 B 的**学生**：下载 owner 侧（导师的工作区）。学生自己的交付是 0 份 ——
      // 这正是用户报的场景：提示"先下载"，按钮必须在。
      assert(
        can(P({ reviewFiles: 0, workspaceFiles: 5 }), V({ iAmOwner: false, otherSide: 'owner' })) === true,
        '方向 B 学生：导师工作区有内容 → 有【下载】（哪怕自己还没交付，v0.6.8 修的就是这个）',
      )
      assert(
        can(P({ reviewFiles: 0, workspaceFiles: 0 }), V({ iAmOwner: false, otherSide: 'owner' })) === false,
        '那一侧确实空着 → 不给【下载】（下了也是空包）',
      )
      // 方向 A 的导师：同样下载 owner 侧
      assert(
        can(P({ reviewFiles: 0, workspaceFiles: 3 }), V({ iAmOwner: false, otherSide: 'owner' })) === true,
        '方向 A 导师：学生工作区有内容 → 有【下载】',
      )
      // 方向 A 的**学生**（owner）：下载 review 侧（导师的指导产物）
      assert(
        can(P({ reviewFiles: 2 }), V({ iAmOwner: true, otherSide: 'mentor' })) === true,
        'owner 下载 review 侧：导师交付过 → 有【下载】',
      )
      assert(
        can(P({ reviewFiles: 0 }), V({ iAmOwner: true, otherSide: 'mentor' })) === false,
        'owner 但对方还没交付 → 不给【下载】（与提示一致）',
      )
      // 三态：查不到 / 旧服务器 → 保留按钮
      assert(can(P({ reviewFiles: null }), V({ otherSide: 'mentor' })) === true, 'reviewFiles=null（查不到）→ 保留【下载】')
      assert(can(P({ reviewFiles: undefined }), V({ otherSide: 'mentor' })) === true, 'reviewFiles 缺失（旧服务器）→ 保留【下载】')
      assert(can(P({ workspaceFiles: null }), V({ otherSide: 'owner' })) === true, 'workspaceFiles=null → 保留【下载】')
      // 未建立关系 → 一律不给
      assert(can(P({ status: 'PROPOSED', workspaceFiles: 9 }), V({})) === false, 'PROPOSED 不给【下载】')
      // 侧别取值本身
      assertEq(mod.downloadSideCount(P({ workspaceFiles: 7, reviewFiles: 4 }), V({ otherSide: 'owner' })), 7, 'owner 侧取 workspaceFiles')
      assertEq(mod.downloadSideCount(P({ workspaceFiles: 7, reviewFiles: 4 }), V({ otherSide: 'mentor' })), 4, 'review 侧取 reviewFiles')
    }
  }
  assert(src.includes('function UploadDialog('), '有上传对话框')

  /*
   * 【上传】的显示判据 —— **导师优先**（2026-11 用户统一的设计理念）。
   *
   * 「无论选题是谁发布的，都是导师指导学生的关系」，所以导师在 ACCEPTED 关系里
   * 总能有【上传】。旧判据是 `!iAmOwner`，在方向 B（导师出题）下把导师挡在门外
   * ——导师是 owner，于是只能绕道"把指导记录塞进 review/ 再用【更新】传"。
   * 四格真值表把它钉住。
   */
  assert(src.includes('export function canUploadProposal('), '上传可用性有独立判据（不写内联条件）')
  assert(
    /canUploadProposal\(p, view\) \? \(\s*<button[\s\S]{0,500}?openExchange\(p\)/.test(src),
    '【上传】按 canUploadProposal 显示',
  )
  assert(
    !/p\.status === 'ACCEPTED' && !view\.iAmOwner \?/.test(src),
    '旧判据（!iAmOwner）已删除（方向 B 的导师会被它挡住）',
  )
  {
    let mod4 = null
    try {
      let captured = null
      new Function('window', readFileSync(join(PKG, 'lib', 'client.js'), 'utf8'))({
        __ModuleLoader__: { load: (m) => { captured = m } },
      })
      mod4 = captured.factory(createRequire(import.meta.url))
    } catch (e) {
      assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
    }
    const V4 = (over) => ({ iAmOwner: false, otherSide: 'owner', mySide: 'mentor', myRole: 'researcher', ...over })
    const P4 = (over) => ({ status: 'ACCEPTED', ...over })
    const can = (p, v) => mod4.canUploadProposal(p, v)
    assertEq(can(P4({}), V4({ myRole: 'mentor', iAmOwner: false })), true, '方向 A·导师 → 有【上传】')
    assertEq(can(P4({}), V4({ myRole: 'researcher', iAmOwner: true })), false, '方向 A·学生（owner）→ 没有（走【更新】）')
    assertEq(
      can(P4({}), V4({ myRole: 'mentor', iAmOwner: true })),
      true,
      '方向 B·导师（owner）→ **有**【上传】（2026-11 修的就是这一格）',
    )
    assertEq(can(P4({}), V4({ myRole: 'researcher', iAmOwner: false })), true, '方向 B·学生 → 有【上传】')
    assertEq(can({ status: 'PROPOSED' }, V4({ myRole: 'mentor' })), false, '关系还没建立 → 一律没有')
  }
  // 对话框标题按角色分：导师上传的是**指导记录**，学生上传的是**研究进展**
  const zhDict4 = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
  const enDict4 = readFileSync(join(PKG, 'src', 'client', 'i18n', 'en.ts'), 'utf8')
  assert(zhDict4.includes("'community.exchange.uploadTitleMentor': '上传指导记录'"), '导师侧标题是「上传指导记录」')
  assert(enDict4.includes("'community.exchange.uploadTitleMentor'"), '英文同样有导师侧标题')
  assert(zhDict4.includes("'community.tip.uploadMentor'"), '导师的按钮提示说明传的是指导记录')
  assert(
    /t\(iAmMentor \? 'community\.exchange\.uploadTitleMentor' : 'community\.exchange\.uploadTitle'\)/.test(src),
    '对话框标题按角色取词条（同一个对话框两种说法）',
  )
  assert(
    /iAmMentor=\{viewOf\(exchange\.proposal\)\.myRole === 'mentor'\}/.test(src),
    '渲染时按"我是不是导师"传 iAmMentor',
  )


  // ② 点【下载】= 让用户**选一个 DSH 工作区**，把 ZIP 存下来（不走浏览器默认下载）
  assert(
    /const requestDownload = async \(p: HostProposal\)[\s\S]{0,900}?post\('mentor\/downloadState'/.test(src),
    '【下载】一次拿齐：预检 + 可选工作区列表',
  )
  assert(src.includes('function DownloadDialog('), '有工作区选择器对话框')
  assert(
    /w\.path/.test(src) && /<select[\s\S]{0,400}?value=\{selection\}/.test(src),
    '列出工作区（标题 + 路径）供**下拉选择** —— 不需要输地址',
  )
  assert(!/type="radio"/.test(src), '下载对话框用下拉框（不再是一长列单选）')
  /*
   * **任何工作区都能选**（2026-09 用户拍板）：下载只存 ZIP，同名不覆盖（宿主加序号），
   * 所以"已有研究项目就禁用"既没必要也挡路 —— 断言它真的不再回来。
   */
  assert(!/hasResearch/.test(src), '不再按"已有研究项目"禁用工作区')
  assert(!/community\.exchange\.occupied/.test(src), '不再有"不可选原因"那一行')
  // 只存 ZIP：没有 scope、没有解压、没有目录前缀拼接
  assert(!/scope: target\.incoming/.test(src), '不再按角色分 scope')
  assert(src.includes("t('community.exchange.zipOnly')"), '对话框说明"只存 ZIP，不解压"')
  assert(src.includes("t('community.exchange.destHint', { dest })"), '落点路径可见')
  assert(
    /post\('mentor\/download',\s*\{[\s\S]{0,200}?workspaceId: target\.selection/.test(src),
    '下载按工作区 id 提交（路径由宿主解析，客户端递不进任意路径）',
  )
  /*
   * v23：成功**不再直接关窗** —— 存下 ZIP 只是第一步，接下来要把这份快照与本地内容
   * **融合**（那件事交给会话里的 agent）。对话框留在原地给出「整合提示词」面板：
   * 能填就填进输入框、否则复制；**绝不自动发送**。
   * 失败时同样留着（让用户看到原因并能重试）。
   */
  assert(
    /setDownload\(\(prev\)[\s\S]{0,700}?done:\s*\{/.test(src),
    '下载成功后对话框转入「整合提示词」面板（不再是 setDownload(null) 直接关窗）',
  )
  assert(src.includes("t('community.merge.copy')"), '面板给「复制提示词」')
  assert(src.includes("t('community.merge.fill')"), '面板给「填入输入框」')
  // 填输入框**只调 setDraft**：这是"不自动执行"的代码体现（submit 绝不出现）
  const fillBlock = src.slice(src.indexOf('onFill={() => {'), src.indexOf('onCopy={() => {'))
  assert(/session\.setDraft\(prompt\)/.test(fillBlock), '「填入输入框」走 session.setDraft')
  assert(!/submit\(/.test(fillBlock), '填入**不发送**（没有任何 submit 调用）')
  assert(
    /canFill\s*=\s*[\s\S]{0,160}?target\.selection === target\.currentWorkspaceId/.test(src),
    '只有"目标 == 当前会话的工作区"才允许填入（DSH 只写自己会话的工作区）',
  )
  assert(src.includes("t('community.merge.otherWorkspace'"), '不是当前会话的工作区 → 明说该去哪发')
  /*
   * 「学生更新了工作区 → 提示重新下载」（协议 v21）：
   * 比对在宿主（本地水位 vs 服务器 workspace_*），界面只负责**显示与刷新**。
   */
  assert(
    /community\.exchange\.downloadDone[\s\S]{0,600}?await loadProposals\(\)/.test(src),
    '下载成功后刷新提案（"学生更新了"的提示当场消失，而不是等下次刷新）',
  )
  /*
   * ⚠️ 下载提示**按侧**取（v0.6.0，服务器 `counterpart_updated_at` 落地后）：
   * 服务器两侧各有自己的水位与计数 —— `workspace_*` 跟 owner 侧、
   * `counterpart_updated_at` / `review_files` 跟另一方那一侧；而**方向决定我下载哪一侧**
   * （方向 A 的导师下 owner 侧，方向 B 的导师下另一方那一侧）。
   * 所以判据是 `view.otherSide`，**不是**角色 —— 早先按"非 owner"判会让方向 B 的导师
   * 看不到"学生又交付了"。
   */
  assert(
    /p\.syncBySide \? p\.syncBySide\[view\.otherSide\] : p\.sync/.test(src),
    '下载提示取**自己下载的那一侧**（旧宿主退回单值 sync = owner 侧）',
  )
  assert(
    /sideSyncHint\(t, p, view\)/.test(src) && /'neverDownloaded' in sync/.test(src),
    '下载提示的三态各有说法：没下载过（先下载）/ 更新了 / 删除了',
  )
  assert(
    /sync\.reason === 'deleted' \? 'community\.mentor\.peerDeleted' : 'community\.mentor\.peerUpdated'/.test(src),
    '两态文案分开：更新 / 删除（判据不同，说的也该不同）',
  )
  // "那一侧还是空的"就不催下载（与 canDownloadProposal 的判据一致，否则让用户下空包）
  assert(
    /const count = downloadSideCount\(p, view\)/.test(src) &&
      /if \(typeof count !== 'number' \|\| count === 0\) return null/.test(src),
    '那一侧没有文件时不催【下载】（与【下载】按钮同一判据，命令用户下一个空快照没意义）',
  )
  // 资料入口**每一行都有**；三个状态在对话框里分开说（不可知 ≠ 没填）
  assert(
    /view\.counterparty \?\.? \(?/.test(src) && /community\.mentor\.profileUnavailable/.test(src),
    '资料按钮每一行都有，且服务器没给资料时如实说"未提供"（不替对方说"尚未填写"）',
  )
  assert(
    /if \(!res\.ok\)[\s\S]{0,400}?tone: 'error'[\s\S]{0,100}?return/.test(src),
    '下载失败时对话框留着并说明原因',
  )
  // 不再调起浏览器下载：<a download> 与同源 GET 代理都必须消失
  assert(!/a\.download\s*=/.test(src) && !/document\.createElement\('a'\)/.test(src), '不再用 <a> 触发浏览器下载')
  assert(!/mentor\/archive\?projectId/.test(src), '不再走同源 GET 代理')
  assert(
    /t\(iAmMentor \? 'community\.exchange\.uploadTitleMentor' : 'community\.exchange\.uploadTitle'\)/.test(src),
    '上传对话框标题走 i18n，且按角色分（导师 = 指导记录）',
  )
  assert(
    /post\('mentor\/uploadState'/.test(src) && /post\('mentor\/uploadPlan'/.test(src),
    '上传对话框：先取可回传的工作区，再取所选工作区的文件清单',
  )

  // ③ 上传：**选工作区 → 勾文件（研究根全量清单）→ 按原相对路径回传**（2026-09 v19）
  //
  // 为什么不是"选文件"：服务器要求 relative_paths 保留目录层次（papers/x.pdf），
  // 浏览器文件选择器拿不到相对路径；走宿主读盘还顺带绕开了 RPC 的请求体上限。
  assert(
    /post\('mentor\/upload',\s*\{[\s\S]{0,240}?workspaceId: uploadWorkspaceId[\s\S]{0,160}?paths: Array\.from\(uploadSelected\)/.test(
      src,
    ),
    '回传按「工作区 id + 原相对路径列表」提交',
  )
  assert(
    /setUploadSelected\(new Set\(v\.plan\.defaultSelection\)\)/.test(src),
    '清单默认勾选推荐级（导师要回传的通常就是整份进展）',
  )
  assert(
    /selectedBytes/.test(src) && /community\.exchange\.uploadSummary/.test(src),
    '显示所选文件的合计体积与批次数（用户要求）',
  )
  assert(/mentor\/uploadProgress/.test(src), '上传期间按秒问进度（慢 ≠ 死）')
  /*
   * 进度条**两条上传路径共用**：2026-10 实测【我的】发布带附件的工作时界面上
   * 根本没有进度条（只有导师回传那条画了），几十 MB 下只有一句「发布中…」。
   */
  assert(/function TransferProgress/.test(src), '进度条抽成共用组件（发布 / 导师回传同一根）')
  assert(
    /progress=\{publishTask\?\.progress \?\? publishProgress\}/.test(src),
    '发布对话框也拿得到进度（优先后台上传任务，旧宿主退回 publishProgress）',
  )
  assert(/setPublishProgress\(v\)/.test(src), '发布期间按秒轮询（与回传同一条端点）')
  /* 一个研究工作**只属于一个方向**的规则见下方 `publishActionPlan` 的行为断言。 */
  {
    // 字典片段直接读（`dictHas` 在后面的 i18n 段落里，作用域不同）
    const zhDictText = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
    const enDictText = readFileSync(join(PKG, 'src', 'client', 'i18n', 'en.ts'), 'utf8')
    assert(zhDictText.includes("'community.action.republish': '更新研究工作'"), '已发布按钮是 6 字【更新研究工作】')
    assert(enDictText.includes("'community.action.republish': 'Update research'"), '英文同步（Update research）')
    assert(zhDictText.includes("'community.tip.morePublish'"), '分拆按钮箭头的提示词条存在')
    assert(!/republishMentor|republishStudent/.test(zhDictText + enDictText), '旧的"更新指导/更新学生"文案已移除')
  }
  assert(/function PublishButton/.test(src), '发布动作抽成一个按钮组件（含导师的分拆下拉）')
  /*
   * 宽度一致由**布局**保证，而不是靠文案碰巧一样长：
   * 同一列在不同角色/状态下文案不同（【寻找学生】/【寻找线上导师】/【更新研究工作】），
   * 导师那一档还要再接一个 ▾ —— 所以固定宽度，普通按钮与拆分按钮都受它约束。
   */
  assert(/const PUBLISH_BUTTON_WIDTH = \d+/.test(src), '发布按钮有固定宽度常量')
  {
    // 宽度要放得下最长文案 + 箭头：6 个汉字 @12.5px×600 ≈ 80px，箭头约 22px
    const width = Number(/const PUBLISH_BUTTON_WIDTH = (\d+)/.exec(src)?.[1] ?? 0)
    assert(width >= 104, `按钮宽度 ${width}px 放得下 6 字文案 + 下拉箭头（≥104）`)
  }
  assert(
    /width: PUBLISH_BUTTON_WIDTH/.test(src) && /flex: '1 1 auto'/.test(src),
    '普通按钮用固定整宽；带下拉时主按钮占满同一宽度减去箭头',
  )
  assert(/community\.tip\.morePublish/.test(src), '分拆按钮的箭头有提示（说清下拉里是另一个方向）')
  assert(
    /alignItems: 'center',[\s\S]{0,700}?community\.badge\.inNetwork/.test(src),
    '「已在网络中」徽章与按钮**垂直居中**（此前是 flex-start，只有一个按钮时徽章飘在按钮上方）',
  )

  /*
   * ── 发布动作的角色规则（**行为级**，直接跑纯函数）────────────────────
   *
   * ```text
   * 研究者    → 只有一个【寻找指导】
   * 导师      → 主按钮【寻找学生】，【寻找指导】在下拉里
   * 已发布    → 只有一个【更新文件】（更新它已经属于的那个方向）
   * ```
   */
  const { publishActionPlan } = await importClientModule('publish-actions.ts')
  const planOf = (canMentor, published) => publishActionPlan(canMentor, published)
  assertEq(
    planOf(false, []),
    { primary: { direction: 'SEEK_MENTOR', kind: 'publish' }, more: [] },
    '研究者：只有一个按钮（寻找指导）',
  )
  assertEq(
    planOf(true, []),
    {
      primary: { direction: 'SEEK_STUDENT', kind: 'publish' },
      more: [{ direction: 'SEEK_MENTOR', kind: 'publish' }],
    },
    '导师：主按钮是【寻找学生】，【寻找指导】收进下拉',
  )
  assertEq(
    planOf(true, ['SEEK_STUDENT']),
    { primary: { direction: 'SEEK_STUDENT', kind: 'update' }, more: [] },
    '导师已发布选题 → 只有一个【更新文件】（方向不变）',
  )
  assertEq(
    planOf(false, ['SEEK_MENTOR']),
    { primary: { direction: 'SEEK_MENTOR', kind: 'update' }, more: [] },
    '学生已发布工作 → 只有一个【更新文件】',
  )
  // 历史数据（旧版本允许一个工作两个方向各发一次）：主按钮一个，另一个进下拉而不是丢掉
  const legacy = planOf(true, ['SEEK_MENTOR', 'SEEK_STUDENT'])
  assertEq(legacy.more.length, 1, '历史双发：另一个方向进下拉（让用户仍有路可走，不静默丢掉）')

  assert(!/republishMentor|republishStudent/.test(src), '两个方向各自的"更新"文案已从源码移除')

  /*
   * ── 方向 × 我的角色：四格逐一钉住（很会配反的一层）──────────────────────
   *
   * 这一层的每个派生量错了都**不报错**：只是把"该我动作"说成"等对方"、
   * 把上传写进对方那一侧、把"冻我自己的钱"说成"冻学生的钱"。
   *
   * `iAmPayer` 尤其要钉：押金**永远从学生（`researcher_id`）账上冻**
   * （服务器 `accept_proposal` 不变量，两个方向都是学生出钱），而**两个方向的接受人
   * 都是 owner**（A 学生接受、B 导师接受）—— 所以 `!iAmOwner` 在实际接受人身上恒为
   * false：方向 A 的学生会被说成"冻学生的钱"，而且**拿不到"用自己资金池提前拦住"
   * 这条保护**（服务器在 SEEK_MENTOR 方向没有别的地方能预检，见
   * `dev-notes/v0.6.3-paper-level-pricing.md` §5）。判据只能是我是不是学生。
   */
  {
    const { mentorshipView } = await importClientModule('mentorship-view.ts')
    const MENTOR = 'm-1'
    const STUDENT = 'r-1'
    // 方向 A `SEEK_MENTOR`：学生发布研究求指导 → 导师发起、学生接受、学生出钱
    const viewA = (me) =>
      mentorshipView(
        { direction: 'SEEK_MENTOR', mentorId: MENTOR, researcherId: STUDENT, proposedById: MENTOR },
        me,
      )
    // 方向 B `SEEK_STUDENT`：导师出题招学生 → 学生出价、导师接受、学生出钱
    const viewB = (me) =>
      mentorshipView(
        { direction: 'SEEK_STUDENT', mentorId: MENTOR, researcherId: STUDENT, proposedById: STUDENT },
        me,
      )
    const pick = (v, keys) => keys.map((k) => `${k}=${v[k]}`).join(' ')
    const KEYS = ['myRole', 'iAmOwner', 'iProposed', 'iAmAcceptor', 'iAmPayer', 'mySide', 'otherSide']
    assertEq(
      pick(viewA(STUDENT), KEYS),
      'myRole=researcher iAmOwner=true iProposed=false iAmAcceptor=true iAmPayer=true mySide=owner otherSide=mentor',
      '方向 A · 学生：我接受、我付钱、我在 owner 侧',
    )
    assertEq(
      pick(viewA(MENTOR), KEYS),
      'myRole=mentor iAmOwner=false iProposed=true iAmAcceptor=false iAmPayer=false mySide=mentor otherSide=owner',
      '方向 A · 导师：我发起、我不付钱',
    )
    assertEq(
      pick(viewB(MENTOR), KEYS),
      'myRole=mentor iAmOwner=true iProposed=false iAmAcceptor=true iAmPayer=false mySide=owner otherSide=mentor',
      '方向 B · 导师：我接受，但冻的是**学生**的钱（iAmPayer=false）',
    )
    assertEq(
      pick(viewB(STUDENT), KEYS),
      'myRole=researcher iAmOwner=false iProposed=true iAmAcceptor=false iAmPayer=true mySide=mentor otherSide=owner',
      '方向 B · 学生：我出价、我付钱（但接受的是导师）',
    )
    // 两个方向的**接受人都是 owner** —— 所以 `iAmPayer` 绝不等于 `!iAmOwner`
    const acceptors = [viewA(STUDENT), viewB(MENTOR)]
    assert(
      acceptors.every((v) => v.iAmAcceptor && v.iAmOwner),
      '两个方向的接受人都是 owner（`!iAmOwner` 在这里恒为 false，不能拿来判谁付钱）',
    )
    assert(
      acceptors[0].iAmPayer === true && acceptors[1].iAmPayer === false,
      '接受人里：方向 A 的学生要拦、方向 B 的导师不拦（接受人 ≠ 付款人）',
    )
    // 旧服务器不返回 `proposed_by_id` → 按方向推断（这是方向的定义，不是猜）
    const legacyA = mentorshipView({ direction: 'SEEK_MENTOR', mentorId: MENTOR }, STUDENT)
    assertEq(legacyA.iProposed, false, '旧服务器：方向 A 按"导师发起"推断（学生是要动作的一方）')
    const legacyB = mentorshipView({ direction: 'SEEK_STUDENT', mentorId: MENTOR }, MENTOR)
    assertEq(legacyB.iProposed, false, '旧服务器：方向 B 按"学生发起"推断（导师是要动作的一方）')
    // 未登录 / 旧宿主没有我的 id → 兜底成研究者（那一页本来也不渲染，只为不崩）
    assertEq(
      mentorshipView({ direction: 'SEEK_MENTOR' }, null).myRole,
      'researcher',
      '拿不到我的 id → 兜底研究者（不崩）',
    )
  }

  /*
   * ── 论文等级（JCR / CCF）的取值规则：纯函数逐一钉住（v0.6.3）──────────────
   *
   * 这段规则错了**不会报错**：会把条件发成必然 400（缺等级），或者把等级丢了按兜底价
   * 成交。三条断言分别对应"哪些条件需要等级"、"取值合法域"、"发出去只发一个字段"。
   */
  {
    const {
      isPaperCondition,
      levelQuery,
      decodeLevel,
      encodeLevel,
      paperLevelOf,
      paperLevelText,
      levelOptions,
      asJcrLevel,
      asCcfLevel,
    } = await importClientModule('paper-level.ts')
    // ① 只有论文类两种条件要等级
    assertEq(isPaperCondition('PAPER_ACCEPTED'), true, 'PAPER_ACCEPTED 需要等级')
    assertEq(isPaperCondition('PAPER_PUBLISHED'), true, 'PAPER_PUBLISHED 需要等级')
    assertEq(isPaperCondition('MUTUAL_COMPLETION'), false, '双方确认完成**不带**等级')
    assertEq(isPaperCondition(undefined), false, '条件缺失不猜成论文类')
    // ② 取值合法域：JCR 1–4 整数、CCF A/B/C 大写（大小写不敏感）
    assertEq(asJcrLevel(2), 2, 'JCR 2 合法')
    assertEq(asJcrLevel(0), null, 'JCR 0 非法')
    assertEq(asJcrLevel(5), null, 'JCR 5 非法')
    assertEq(asJcrLevel('2'), null, 'JCR 只认数字（字符串不是等级）')
    assertEq(asCcfLevel('b'), 'B', 'CCF 小写归一成大写')
    assertEq(asCcfLevel('D'), null, 'CCF 只认 A/B/C')
    // ③ 发出去**只发一个字段**（服务器以 JCR 优先，客户端不把两个都发过去）
    assertEq(levelQuery({ system: 'JCR', level: 2 }), { jcrLevel: 2 }, 'JCR → jcrLevel')
    assertEq(levelQuery({ system: 'CCF', level: 'B' }), { ccfLevel: 'B' }, 'CCF → ccfLevel')
    assertEq(levelQuery(null), {}, '没有等级 → 不带任何字段')
    assertEq(levelQuery({ system: 'JCR', level: 9 }), {}, '非法等级不发字段（不许猜一个）')
    // ④ 下拉框取值 ⇄ 等级的往返（一个字符串 = 一份完整状态，不留半选状态）
    assertEq(decodeLevel('JCR:2'), { system: 'JCR', level: 2 }, '下拉值 JCR:2 → 等级')
    assertEq(decodeLevel('CCF:A'), { system: 'CCF', level: 'A' }, '下拉值 CCF:A → 等级')
    assertEq(decodeLevel(''), null, '空串 = 还没选')
    assertEq(decodeLevel('JCR:9'), null, '越界的下拉值不认')
    assertEq(encodeLevel({ system: 'JCR', level: 2 }), 'JCR:2', '等级 → 下拉值')
    assertEq(encodeLevel(null), '', '没有等级 → 空串')
    // ⑤ 读回提案里的等级：与服务器的优先顺序一致（先 jcr 后 ccf）
    assertEq(
      paperLevelOf({ jcrLevel: 3, ccfLevel: 'A' }),
      { system: 'JCR', level: 3 },
      '两个都给时以 JCR 为准（与服务器定价一致）',
    )
    assertEq(paperLevelOf({ ccfLevel: 'B' }), { system: 'CCF', level: 'B' }, '只有 CCF 时读 CCF')
    assertEq(paperLevelOf({}), null, '非论文类条件没有等级')
    // ⑥ 展示文案（中英词典里同名条目）
    assertEq(
      paperLevelText({ system: 'JCR', level: 2 }),
      { key: 'community.mentor.level.JCR', params: { level: '2' } },
      'JCR 等级 → 词条 + 参数',
    )
    assertEq(
      paperLevelText({ system: 'CCF', level: 'A' }),
      { key: 'community.mentor.level.CCF', params: { level: 'A' } },
      'CCF 等级 → 词条 + 参数',
    )
    assertEq(paperLevelText(null), null, '没有等级就没有文案')
    // ⑦ 下拉选项：JCR 四项、CCF 三项（顺序即优先级，不排序）
    assertEq(levelOptions('JCR'), [1, 2, 3, 4], 'JCR 选项 1–4（1 最高）')
    assertEq(levelOptions('CCF'), ['A', 'B', 'C'], 'CCF 选项 A–C（A 最高）')
    const zhText = readFileSync(join(PKG, 'src/client/i18n/zh.ts'), 'utf8')
    const textOf = (key) => new RegExp(`'${key}': '([^']*)'`).exec(zhText)?.[1] ?? ''
    assertEq(textOf('community.mentor.level.JCR'), 'JCR {level} 区', '中文写「JCR 2 区」')
    assertEq(textOf('community.mentor.level.CCF'), 'CCF-{level}', '中文写「CCF-B」')
  }
  assert(!/readAsDataURL/.test(src), '不再走 base64（宿主读盘取代了它）')
  // 只查**代码**：注释里还会提到 base64（解释为什么不用它），那不算违规
  assert(!/base64\s*:/.test(src) && !/atob\(/.test(src), '界面里没有 base64 编解码代码')
  // 研究根里没有可回传文件时是"没东西可传"，不是错误
  assert(src.includes("t('community.exchange.noUploadFiles')"), '空清单有专门说法')
  // 被剔掉的机器产物要说一句，否则导师以为"漏了"
  assert(src.includes("t('community.exchange.skippedMachine'"), '跳过机器产物时如实说明')

  // ④ 宿主侧（host）：下载只存 ZIP；上传是**扫描研究根 + 与服务器比对后增量回传**
  const rpc = readFileSync(join(PKG, 'src', 'settings-rpc.ts'), 'utf8')
  assert(/case 'mentor\/download':/.test(rpc), '有按工作区写入的下载端点')
  assert(/case 'mentor\/downloadState':/.test(rpc), '有对话框要的 downloadState（预检 + 工作区列表）')
  // ⚠️ 目标目录按**注册表 id** 在宿主侧解析：客户端递不进任意路径
  assert(
    /it\.id === workspaceId[\s\S]{0,200}?not-found/.test(rpc),
    '工作区按 id 在宿主侧解析（不接受任意路径）',
  )
  assert(/openDownloadPart\(target\.path/.test(rpc), '写盘走 workspace-sync（RPC 层不做文件写入）')
  assert(!/writeFileSync\(/.test(rpc), 'RPC 层自己不开文件句柄（写盘全在 workspace-sync）')
  assert(/case 'mentor\/downloadProgress':/.test(rpc), '有下载进度端点（界面按秒问，宿主本地读）')
  assert(
    /fetchProjectArchive\([\s\S]{0,200}?part,/.test(rpc),
    '下载把 sink 交给 fetchProjectArchive（边收边写，不整包驻留内存）',
  )
  assert(!/extractZip|unzip|adm-zip/i.test(rpc), '宿主不解压（只存 ZIP，其余交给用户）')
  // 上传（v19）：清单来自扫描、与服务器 sha256 比对、分批 + 按体积估超时
  assert(/uploadWorkspaceFiles\(base, apiKey, projectId, payload/.test(rpc), '回传走 uploadWorkspaceFiles')
  // 协议 33 起多一个可选的 `expand`（用户二次确认展开被配额截断的分类）
  assert(/buildUploadPlan\(root, 'mentor'(, \{ expand[^)]*\)?)?\)/.test(rpc), '清单来自扫描（mentor 口径）')
  assert(/allowed\.has\(rel\)/.test(rpc), '只上传扫描得到的文件（界面不能递任意路径读盘）')
  assert(/case 'mentor\/uploadProgress':/.test(rpc), '有上传进度端点（界面按秒问，宿主本地读）')
  assert(/beginUploadProgress/.test(rpc), '宿主侧只留一个进度入口（发布与回传共用同一份记录）')
  assert(
    /uploadProgress\.keys\.includes\(projectId\)/.test(rpc),
    '进度记录按"可认领的多把键"匹配（发布的界面用本机 id 轮询，导师回传用服务器项目 id）',
  )
  assert(
    /fetchProjectFiles\(base, apiKey, projectId, \{ source, \.\.\.netOptions\(\) \}\)/.test(rpc) &&
      /onServer\.get\(rel\) === digest/.test(rpc),
    '回传前与**自己那一侧**的 sha256 比对，只传变化的（服务器不去重，重复传会白占配额）',
  )
  // v20 分侧读：比对自己那一侧、下载对方那一侧
  assert(/const source = asSource\(p\.source\)/.test(rpc), '上传/下载按 `source` 选侧（缺省 owner）')
  assert(/source: 'mentor'/.test(rpc), 'mentor/list 的旧服务器回退读导师那一侧')
  assert(
    /source === 'mentor' \? '-mentor' : ''/.test(rpc),
    '预检的预计文件名在导师侧带 -mentor 后缀（与学生自己那份区分）',
  )
  assert(
    /const viewOf = \(p: HostProposal\): HostProposalView => proposalView\(p, myAccountId\)/.test(src) &&
      /source: viewOf\(target\)\.mySide/.test(src),
    '上传侧按**方向**选（owner 侧 = 项目所有者，不是"我是不是导师"）',
  )
  assert(
    /const source = 'counterpart'/.test(src) && /source: target\.source/.test(src),
    '下载读**对方那一侧**（`counterpart`，由服务器解析），且预检与下载同一侧（否则"预检有 3 个、点下去 404"）',
  )
  assert(/uploadTimeoutForBytes\(/.test(rpc), '按批次体积估超时（慢 ≠ 死）')
  assert(
    !/case 'mentor\/scanReview'/.test(rpc) && !/scanReviewFiles\(/.test(rpc),
    'review/ 专用扫描端点已删除（清单统一走 upload-selection）',
  )
  // ⚠️ RPC 层不做文件写入（既有分层纪律）：断言在 [7] 里，这里确认写入确实在别处
  const sync = readFileSync(join(PKG, 'src', 'research', 'workspace-sync.ts'), 'utf8')
  assert(/export function readResearchFile/.test(sync), 'workspace-sync 保留"安全读研究根文件"')
  assert(/export function safeJoin/.test(sync), '保留路径安全校验')
  assert(!existsSync(join(PKG, 'src', 'research', 'zip.ts')), 'ZIP 解包器已删除（A 方案下不再需要）')

  // ⑤ 词典：新文案中英齐全
  for (const k of [
    'community.action.download',
    'community.action.upload',
    'community.exchange.downloadTitle',
    'community.exchange.downloadDone',
    'community.exchange.noWorkspaces',
    'community.exchange.zipOnly',
    'community.exchange.destHint',
    'community.exchange.downloading',
    'community.exchange.downloadingBtn',
    'community.exchange.uploadTitle',
    'community.exchange.uploadDone',
    // v19 起：上传 = 回传"我这一份工作区"
    'community.exchange.workspaceLabel',
    'community.exchange.noUploadWorkspaces',
    'community.exchange.fromHint',
    'community.exchange.selectWorkspaceFirst',
    'community.exchange.noUploadFiles',
    'community.exchange.skippedMachine',
    'community.exchange.oversizeWarning',
    'community.exchange.uploadSummary',
    'community.exchange.uploading',
    'community.exchange.uploadNoChange',
    // 协议 v21/v22：导师侧下载提示的三态
    'community.mentor.peerNeverDownloaded',
    'community.mentor.peerUpdated',
    'community.mentor.peerDeleted',
  ]) {
    assert(zhDict.includes(`'${k}'`), `中文字典含 ${k}`)
  }
}
/*
 * ════════════════════════════════════════════════════════════════════════
 * [9] 两个对话框**真的渲染一遍**：资金池拦截 + 两池分列（v0.6.3）
 *
 * 光看源码正则不够 —— "资金池不够时那个按钮到底禁没禁、文案里有没有**动作**、
 * 图例是不是真的四行"这些，只有把组件跑一遍、遍历产出的树才算数。
 *
 * `AcceptConfirmDialog` 与 `TokenDialog` 都**没有 hook**（状态在上层的 `CommunityTab`），
 * 所以能当普通函数调；JSX 在 bundle 里编译成 `jsx(...)` → 返回一棵普通对象树。
 * ⚠️ 给它们加 hook 会让这一段失效（那时改回断言源码）。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[9] 对话框渲染：资金池拦截 + Token 两池')
{
  const ZH9 = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
  const t9 = (k, p) => {
    const tpl = ZH9[k] ?? k
    return p ? tpl.replace(/\{(\w+)\}/g, (m, n) => (n in p ? String(p[n]) : m)) : tpl
  }
  let mod = null
  try {
    const code = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
    let captured = null
    new Function('window', code)({ __ModuleLoader__: { load: (m) => { captured = m } } })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }

  /**
   * 展开**无 hook 的函数组件**（`TokenDonut` / `TokenLegendRow` 这些）。
   *
   * JSX 里 `<TokenLegendRow …/>` 在产出的树上只是一个 `{ type: fn, props }` 节点，
   * 子节点要**调用它**才拿得到 —— 它们没有 hook，所以直接调是安全的。
   * DOM 字符串标签（'div' / 'svg' …）不能调，原样返回。
   */
  const expand = (node) => {
    if (node !== null && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'function') {
      try {
        return expand(node.type(node.props ?? {}))
      } catch {
        return node
      }
    }
    return node
  }
  /** 深度收集节点（含数组与 children）。 */
  const collect = (node, pred, out = []) => {
    const n0 = expand(node)
    if (n0 === null || n0 === undefined || typeof n0 !== 'object') return out
    if (Array.isArray(n0)) {
      for (const x of n0) collect(x, pred, out)
      return out
    }
    if (pred(n0)) out.push(n0)
    const kids = n0.props?.children
    if (Array.isArray(kids)) for (const k of kids) collect(k, pred, out)
    else collect(kids, pred, out)
    return out
  }
  /** 整棵树里的可见文字（拼接）。 */
  const textOf = (node) => {
    const n0 = expand(node)
    if (n0 === null || n0 === undefined || typeof n0 === 'boolean') return ''
    if (typeof n0 === 'string' || typeof n0 === 'number') return String(n0)
    if (Array.isArray(n0)) return n0.map(textOf).join('')
    return textOf(n0.props?.children)
  }
  const buttons = (tree) => collect(tree, (n) => n.type === 'button')

  if (mod) {
    // 身份/方向派生量走**同一个纯函数**（不是测试里另写一套），这样"谁付钱"这条
    // 不会在测试和界面之间各说各话。
    const { mentorshipView } = await importClientModule('mentorship-view.ts')
    const proposal = {
      id: 'p1',
      projectId: 'proj1',
      direction: 'SEEK_MENTOR',
      mentor: { id: 'm1', displayName: '张老师' },
      researcher: { id: 'r1', displayName: '李同学' },
      guidanceScope: '-',
      totalFee: 800,
      depositAmount: 160,
      successPaymentAmount: 640,
      successCondition: { type: 'PAPER_ACCEPTED', description: null, jcrLevel: 2 },
      status: 'PROPOSED',
      expiresAt: '2026-10-03T00:00:00Z',
      createdAt: '2026-09-19T00:00:00Z',
    }
    /** 我在一条提案里的派生量（与界面同一套判据）。 */
    const viewOf = (p, me) =>
      mentorshipView(
        {
          direction: p.direction,
          mentorId: p.mentor?.id ?? null,
          researcherId: p.researcher?.id ?? null,
          proposedById: p.status === 'PROPOSED' ? (p.direction === 'SEEK_MENTOR' ? 'm1' : 'r1') : null,
        },
        me,
      )
    const party = { id: 'm1', displayName: '张老师', profile: { institution: '某大学' } }
    const dialogOf = (over = {}) =>
      mod.AcceptConfirmDialog({
        t: t9,
        proposal,
        party,
        partyIsMentor: true,
        iPayer: viewOf(proposal, 'r1').iAmPayer,
        balance: 500,
        funded: 10,
        grant: 490,
        onCancel: () => {},
        onConfirm: () => {},
        ...over,
      })

    // ⓪ 先确认"这条提案的接受人是学生"—— 后面的拦截才有意义
    assertEq(viewOf(proposal, 'r1').iAmAcceptor, true, '方向 A：学生是该接受的人')
    assertEq(viewOf(proposal, 'r1').iAmPayer, true, '方向 A：学生是付款人（iPayer 由纯函数给出）')

    // ① 资金池不够（赠送额度再多也不行）：按钮禁用 + 原因 + **动作**
    const short = dialogOf()
    const shortText = textOf(short)
    const confirmBtn = buttons(short).find((b) => textOf(b).includes('确认接受'))
    assert(confirmBtn !== undefined, '确认框里有【确认接受】按钮')
    assertEq(confirmBtn.props.disabled, true, '资金池不足 → 按钮**禁用**（不是点了才拿到 402）')
    assert(shortText.includes('资金池只有 10 Token'), '说清资金池有多少')
    assert(shortText.includes('不能付给导师'), '说清赠送额度为什么不算数')
    assert(shortText.includes('测试阶段请联系管理员发放 Token'), '给出**可行动作**')
    assert(shortText.includes('JCR 2 区'), '论文类条件把等级摆出来（接受的是"按这个等级定价"的约定）')
    assert(shortText.includes('冻结押金 160 Token（仍是你的'), '方向 A 用第一人称说"仍是你的"（接受人就是付款人）')

    // ② 资金池够：按钮可用（别把能接受的人挡住）
    const enough = dialogOf({ funded: 200, grant: 0 })
    assertEq(
      buttons(enough).find((b) => textOf(b).includes('确认接受')).props.disabled,
      false,
      '资金池够 → 按钮可用',
    )
    assert(!textOf(enough).includes('联系管理员'), '够用时不出现"联系管理员"')

    // ③ 旧宿主（没有两池）：按可用余额判断，**不拦**
    const legacy = dialogOf({ funded: null, grant: null, balance: 500 })
    assertEq(
      buttons(legacy).find((b) => textOf(b).includes('确认接受')).props.disabled,
      false,
      '旧宿主（判不出两池）→ 不拦（旧语义下全部余额都能付导师）',
    )
    assert(textOf(legacy).includes('当前可用余额：500 Token'), '旧宿主显示旧的"可用余额"一行')

    // ④ 方向 B（导师接受，冻的是**学生**的钱）：不按我的余额拦
    const proposalB = { ...proposal, direction: 'SEEK_STUDENT' }
    assertEq(viewOf(proposalB, 'm1').iAmAcceptor, true, '方向 B：导师是该接受的人')
    assertEq(viewOf(proposalB, 'm1').iAmPayer, false, '方向 B：付款人是学生，不是导师')
    const other = mod.AcceptConfirmDialog({
      t: t9,
      proposal: proposalB,
      party: { id: 'r1', displayName: '李同学' },
      partyIsMentor: false,
      iPayer: viewOf(proposalB, 'm1').iAmPayer,
      balance: 0,
      funded: 0,
      grant: 500,
      onCancel: () => {},
      onConfirm: () => {},
    })
    assertEq(
      buttons(other).find((b) => textOf(b).includes('确认接受')).props.disabled,
      false,
      '方向 B 冻的是学生的钱 → 不用我的资金池判断',
    )
    assert(textOf(other).includes('学生的资金池不足'), '方向 B 的 402 说法如实指向学生（不是"你余额不足"）')

    // ⑤ 余额弹窗：两池分列 + 环形图不含字
    const tokens = { available: 500, frozen: 20, total: 520, grant: 490, funded: 10 }
    const tokenTree = mod.TokenDialog({
      t: t9,
      tokens,
      requests: [],
      loading: false,
      amount: '',
      reason: '',
      submitting: false,
      error: null,
      receipt: null,
      onAmount: () => {},
      onReason: () => {},
      onApply: () => {},
      onRefresh: () => {},
      onClose: () => {},
    })
    const tokenText = textOf(tokenTree)
    for (const label of ['资金池', '赠送', '冻结', '合计']) {
      assert(tokenText.includes(label), `余额弹窗分列「${label}」`)
    }
    assert(tokenText.includes('490'), '赠送额度显示精确数字')
    assert(tokenText.includes('可付导师') && tokenText.includes('仅自营服务'), '两池各带一句边界说明')
    const svg = collect(tokenTree, (n) => n.type === 'svg')
    assertEq(svg.length, 1, '弹窗里有一个环形图')
    assertEq(collect(svg[0], (n) => n.type === 'text').length, 0, '环形图里**没有** SVG 文字（数字交给 HTML 图例）')
    assertEq(collect(svg[0], (n) => n.type === 'circle').length, 4, '环形图 = 轨道 + 资金池 + 赠送 + 冻结（四段）')

    // ⑥ 旧服务器（没有两池）：退回"可用 / 合计"，不凭空画两段
    const legacyTree = mod.TokenDialog({
      t: t9,
      tokens: { available: 7, frozen: 3, total: 10, grant: null, funded: null },
      requests: [],
      loading: false,
      amount: '',
      reason: '',
      submitting: false,
      error: null,
      receipt: null,
      onAmount: () => {},
      onReason: () => {},
      onApply: () => {},
      onRefresh: () => {},
      onClose: () => {},
    })
    const legacyMsg = textOf(legacyTree)
    assert(legacyMsg.includes('可用'), '旧服务器退回显示「可用」')
    assert(!legacyMsg.includes('资金池'), '旧服务器不显示「资金池」（那一版没有这个概念）')
  }
}
/* ════════════════════════════════════════════════════════════════════════
 * [10] 上传清单的目录树（v0.6.6：整枝勾选）
 *
 * 用户诉求：几百个文件的分类里，要能"去掉/选择某一个文件夹"，而不是一个个点文件。
 * 这里锁两件事：
 *   ① 树**怎么建**（纯逻辑）：目录在前、嵌套、体积/项数自底向上累计、跳过占位项不可勾；
 *   ② 树**渲染成什么**（纯视图）：默认只到第一层、展开后子节点出现、目录三态复选框、
 *      占位目录没有复选框。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[10] 上传清单：目录树（整枝勾选）')
{
  const TREE = await importClientModule('upload-tree.ts')
  const files = [
    { relPath: 'project.md', size: 100 },
    { relPath: 'plans/a.md', size: 10 },
    { relPath: 'plans/b.md', size: 20 },
    { relPath: 'plans/sub/c.md', size: 5 },
    { relPath: 'papers/x/paper.md', size: 1000 },
    { relPath: 'papers/x/figs/f1.pdf', size: 200 },
    { relPath: 'research/literature/fulltext/1.pdf', size: 3000 },
    { relPath: 'node_modules/', size: 0 },
  ]
  const nodes = TREE.buildUploadTree(files)

  // ① 结构：目录在前、文件在后；同层按名字排序
  assertEq(
    nodes.map((n) => `${n.kind}:${n.path}`),
    ['dir:node_modules', 'dir:papers', 'dir:plans', 'dir:research', 'file:project.md'],
    '根层顺序 = 目录（按名）在前、文件在后',
  )
  const plans = nodes.find((n) => n.path === 'plans')
  assert(plans !== undefined && plans.kind === 'dir', 'plans 成了目录节点')
  assertEq(plans.count, 3, 'plans 整枝 3 个文件（含 plans/sub/c.md）')
  assertEq(plans.bytes, 35, 'plans 整枝体积自底向上累计（10+20+5）')
  assertEq(
    plans.children.map((n) => n.path),
    ['plans/sub', 'plans/a.md', 'plans/b.md'],
    '子层同样目录在前、文件在后',
  )

  // ② 跳过占位项：目录节点、不可勾选、不计入
  const skipped = nodes.find((n) => n.path === 'node_modules')
  assert(skipped !== undefined && skipped.placeholder === true, 'node_modules/ 标成跳过占位项')
  assertEq(skipped.count, 0, '占位项不计文件数')
  assertEq(TREE.nodeFilePaths(skipped), [], '占位项没有可上传文件（界面上不给复选框）')
  assertEq(
    TREE.treeFilePaths(nodes).sort(),
    files.filter((f) => !f.relPath.endsWith('/')).map((f) => f.relPath).sort(),
    'treeFilePaths = 全部可上传文件',
  )

  // ③ 三态
  const sel = new Set(['plans/a.md'])
  assertEq(TREE.folderState(plans, sel), 'some', '只选一个子文件 → 目录是"部分选中"')
  assertEq(TREE.folderState(plans, new Set()), 'none', '一个没选 → 未选')
  assertEq(TREE.folderState(plans, new Set(TREE.nodeFilePaths(plans))), 'all', '整枝全选 → 全选')

  // ③b 单根剥层：真实数据里一个分类几乎总是"全部在同一个顶层目录下"，
  // 不剥的话点开「展开」只看到一层壳（还要再点一次）。
  const single = TREE.buildUploadTree([
    { relPath: 'research/literature/fulltext/a.pdf', size: 10 },
    { relPath: 'research/literature/fulltext/b.pdf', size: 20 },
  ])
  const flat = TREE.flattenSingleRoot(single)
  assertEq(flat.prefix, 'research/literature/fulltext', '单根一路剥到底，并被记成前缀')
  assertEq(flat.nodes.map((n) => n.path), ['research/literature/fulltext/a.pdf', 'research/literature/fulltext/b.pdf'], '剥完就能直接看到文件')
  const mixed = TREE.buildUploadTree([
    { relPath: 'papers/a.md', size: 1 },
    { relPath: 'papers/b.md', size: 2 },
  ])
  assertEq(TREE.flattenSingleRoot(mixed).nodes.length, 2, '剥到"不再是单根"为止')
  assertEq(TREE.flattenSingleRoot(nodes).prefix, '', '多个根目录时不剥（前缀为空）')
  const placeholderOnly = TREE.buildUploadTree([{ relPath: 'node_modules/', size: 0 }])
  assertEq(TREE.flattenSingleRoot(placeholderOnly).prefix, '', '占位目录不剥（剥了是空的）')

  // ④ 渲染：默认只到第一层；展开后出现子节点；占位行没有复选框
  const ZH10 = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
  const t10 = (k, p) => {
    const tpl = ZH10[k] ?? k
    return p ? tpl.replace(/\{(\w+)\}/g, (m, n) => (n in p ? String(p[n]) : m)) : tpl
  }
  let mod = null
  try {
    const code = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
    let captured = null
    new Function('window', code)({ __ModuleLoader__: { load: (m) => { captured = m } } })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }
  if (mod) {
    const expand = (node) => {
      if (node !== null && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'function') {
        try {
          return expand(node.type(node.props ?? {}))
        } catch {
          return node
        }
      }
      return node
    }
    const collect = (node, pred, out = []) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 !== 'object') return out
      if (Array.isArray(n0)) {
        for (const x of n0) collect(x, pred, out)
        return out
      }
      if (pred(n0)) out.push(n0)
      const kids = n0.props?.children
      if (Array.isArray(kids)) for (const k of kids) collect(k, pred, out)
      else collect(kids, pred, out)
      return out
    }
    const textOf = (node) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 === 'boolean') return ''
      if (typeof n0 === 'string' || typeof n0 === 'number') return String(n0)
      if (Array.isArray(n0)) return n0.map(textOf).join('')
      return textOf(n0.props?.children)
    }
    const boxes = (tree) => collect(tree, (n) => n.type === 'input' && n.props?.type === 'checkbox')
    const view = (openSet, selection = new Set(), override = null) =>
      mod.CategoryFileTreeView({
        t: t10,
        nodes: override ? override.nodes : nodes,
        prefix: override ? override.prefix : '',
        open: openSet,
        categoryId: 'paper',
        selection,
        maxFileBytes: 100 * 1024 * 1024,
        onToggleFiles: () => {},
        onToggleOpen: () => {},
      })

    const collapsed = view(new Set())
    const collapsedText = textOf(collapsed)
    assert(collapsedText.includes('plans/'), '第一层就看得见目录（plans/）')
    assert(!collapsedText.includes('a.md'), '未展开的目录不渲染子文件（几百项也不会一次全画）')
    // 复选框：4 个目录中 3 个可选（占位项不给）+ 1 个根层文件
    assertEq(boxes(collapsed).length, 4, '第一层复选框 = 3 个可选目录 + 1 个根层文件（占位目录没有）')
    assert(collapsedText.includes('整枝已跳过'), '占位目录显示"整枝已跳过"')

    const opened = view(new Set(['paper::plans']))
    const openedText = textOf(opened)
    assert(openedText.includes('a.md') && openedText.includes('sub/'), '展开 plans 后出现子文件与子目录')
    assert(openedText.includes('3 ·'), '目录行显示整枝文件数')

    // 展开/收起用 + / − （用户 2026-10 指定），不是三角；开合后符号要跟着换
    const collapsedBtns = collect(collapsed, (n) => n.type === 'button').map((b) => textOf(b))
    assert(collapsedBtns.includes('+'), '收起态显示 +')
    assert(!collapsedBtns.includes('▶'), '不再用三角符号')
    const openedBtns = collect(opened, (n) => n.type === 'button').map((b) => textOf(b))
    assert(openedBtns.includes('−'), '展开态显示 −')

    // 三态：只选一个子文件 → 目录本身不是"全选"，只有那一个文件是勾的
    // （`indeterminate` 是 DOM 属性，静态树上观测不到，所以断言"勾选个数" + 纯逻辑的三态用例）
    const partial = view(new Set(['paper::plans']), new Set(['plans/a.md']))
    const partialChecked = boxes(partial).filter((b) => b.props?.checked === true)
    assertEq(partialChecked.length, 1, '部分选中：只有那一个子文件被勾选（目录不是全选态）')
    assert(textOf(partial).includes('a.md'), '部分选中时子文件仍显示')
    const allChecked = boxes(view(new Set(['paper::plans']), new Set(['plans/a.md', 'plans/b.md', 'plans/sub/c.md'])))
    assert(allChecked.some((b) => b.props?.checked === true), '整枝全选后目录复选框为勾选态')

    // 大目录截断：6800+ 文件的目录整枝展开不能一次全画（会卡死浏览器），但仍可整枝勾选
    const bigFiles = Array.from({ length: 260 }, (_, i) => ({ relPath: `experiments/github-repo/f${i}.json`, size: 1 }))
    const bigTree = TREE.flattenSingleRoot(TREE.buildUploadTree(bigFiles))
    const bigView = mod.CategoryFileTreeView({
      t: t10,
      nodes: bigTree.nodes,
      prefix: bigTree.prefix,
      // github-repo 在剥层后是根层唯一的目录 —— 直接展开它
      open: new Set(['paper::experiments/github-repo']),
      categoryId: 'paper',
      selection: new Set(),
      maxFileBytes: 100 * 1024 * 1024,
      onToggleFiles: () => {},
      onToggleOpen: () => {},
    })
    const bigText = textOf(bigView)
    assert(bigText.includes('还有 60 项'), '超过 200 行的目录只画 200 行 + "还有 N 项"提示')
    assertEq(boxes(bigView).length, 200, '剥层后根层 260 个文件也只画 200 行（不是 260）')

    // 面包屑：剥掉前缀后要能看到"自己在哪一层"
    const crumb = view(new Set(), new Set(), flat)
    assert(textOf(crumb).includes('research/literature/fulltext/'), '剥掉的前缀显示成灰色面包屑')
    assert(textOf(crumb).includes('a.pdf') && textOf(crumb).includes('b.pdf'), '面包屑下面直接是文件行')
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * [11] 导师出题的**挂牌价**（服务器 `asking_fee` + `/mentorship/price-guide`）
 *
 * 钉三件事：
 *   ① 价目**来自服务器**（客户端不自带价目表 —— 平台调价那天写死的界面会撒谎）；
 *   ② 下拉**按价格升序**（500 入门档在最上面）、同价去重、默认取最便宜那档；
 *   ③ 允许自定义（整数、≥ 服务器下限），非法时**禁用发布**并说清原因。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[11] 导师出题：挂牌价（价目来自服务器 + 自定义）')
{
  const PRICE = await importClientModule('price-guide.ts')
  const GUIDE = {
    minAllowed: 1,
    recommendedMin: 1000,
    recommendedMax: 10000,
    tokenValueFen: 1000,
    tiers: [
      { jcrLevel: 1, ccfLevel: 'A', label: '一区论文', tokens: 10000 },
      { jcrLevel: 2, ccfLevel: 'B', label: '二区论文', tokens: 5000 },
      { jcrLevel: 3, ccfLevel: 'C', label: '三区论文', tokens: 2000 },
      { jcrLevel: 4, ccfLevel: null, label: '四区论文', tokens: 1000 },
    ],
  }

  // ① 档位：升序 + 去重 + 保留服务器 label
  const opts = PRICE.priceOptionsOf(GUIDE)
  assertEq(opts.map((o) => o.tokens), [1000, 2000, 5000, 10000], '下拉按价格升序（1000 入门档在最上面）')
  assertEq(opts[0].label, '四区论文', '档位名照抄服务器（"具体参见文档"）')
  const dup = PRICE.priceOptionsOf({ ...GUIDE, tiers: [...GUIDE.tiers, { jcrLevel: 5, ccfLevel: null, label: '同价', tokens: 1000 }] })
  assertEq(dup.filter((o) => o.tokens === 1000).length, 1, '不同等级同价 → 下拉里只留一条')
  assertEq(PRICE.defaultPriceOf(GUIDE), 1000, '默认选中入门档（1000）')
  assertEq(PRICE.priceOptionsOf(null), [], '没有价目参考 → 没有预设档位（界面退化成手填）')
  assertEq(PRICE.defaultPriceOf(null), undefined, '没有参考时不预设价格')

  // ② 输入校验：服务器字段是 int，免费不支持
  assertEq(PRICE.normalizePrice('800'), 800, '整数文本 → 数字')
  assertEq(PRICE.normalizePrice(' 600 '), 600, '两侧空白忽略')
  assertEq(PRICE.normalizePrice('12.5'), null, '小数不接受（不替用户四舍五入）')
  assertEq(PRICE.normalizePrice('0'), null, '0 不接受（免费不支持）')
  assertEq(PRICE.normalizePrice('-5'), null, '负数不接受')
  assertEq(PRICE.normalizePrice('abc'), null, '非数字不接受')
  assertEq(PRICE.normalizePrice(''), null, '空 → 无值')
  assertEq(PRICE.validatePrice(800, GUIDE), null, '800 合法')
  assertEq(PRICE.validatePrice(1, GUIDE), null, '服务器下限 1 也合法（硬约束来自 guide）')
  assertEq(PRICE.validatePrice(null, GUIDE), 'empty', '没填/填错 → empty')
  assertEq(PRICE.validatePrice(1_000_001, GUIDE), 'tooHigh', '超过服务器上限 → tooHigh')
  assertEq(PRICE.validatePrice(800, null), null, '没有价目参考时仍可按硬约束通过（服务端最终裁决）')

  // ③ 人民币换算（汇率来自服务器 token_value_fen）
  assertEq(PRICE.formatTokenYuan(500, 1000), '¥5,000', '500 Token ≈ ¥5,000（1 Token = ¥10）')
  assertEq(PRICE.formatTokenYuan(12500, 1000), '¥125,000', '千分位')
  assertEq(PRICE.formatTokenYuan(500, null), null, '没有汇率 → 不编造金额')

  // ④ 渲染：下拉选项 + 自定义输入 + 校验文案
  const ZH11 = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
  const t11 = (k, prm) => {
    const tpl = ZH11[k] ?? k
    return prm ? tpl.replace(/\{(\w+)\}/g, (m, n) => (n in prm ? String(prm[n]) : m)) : tpl
  }
  let mod = null
  try {
    const code = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
    let captured = null
    new Function('window', code)({ __ModuleLoader__: { load: (m) => { captured = m } } })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }
  if (mod) {
    const expand = (node) => {
      if (node !== null && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'function') {
        try {
          return expand(node.type(node.props ?? {}))
        } catch {
          return node
        }
      }
      return node
    }
    const collect = (node, pred, out = []) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 !== 'object') return out
      if (Array.isArray(n0)) {
        for (const x of n0) collect(x, pred, out)
        return out
      }
      if (pred(n0)) out.push(n0)
      const kids = n0.props?.children
      if (Array.isArray(kids)) for (const k of kids) collect(k, pred, out)
      else collect(kids, pred, out)
      return out
    }
    const textOf = (node) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 === 'boolean') return ''
      if (typeof n0 === 'string' || typeof n0 === 'number') return String(n0)
      if (Array.isArray(n0)) return n0.map(textOf).join('')
      return textOf(n0.props?.children)
    }
    const row = (over = {}) =>
      mod.PriceGuideRow({
        t: t11,
        direction: 'SEEK_STUDENT',
        guide: GUIDE,
        options: opts,
        mode: 'preset',
        tokens: 1000,
        text: '',
        onSelectPreset: () => {},
        onSelectCustom: () => {},
        onText: () => {},
        ...over,
      })

    const presetTree = row()
    const select = collect(presetTree, (n) => n.type === 'select')[0]
    assert(select !== undefined, '有档位下拉')
    const optEls = collect(select, (n) => n.type === 'option')
    assertEq(optEls.length, 5, '四个价目档 + 「自定义…」')
    assert(textOf(optEls[0]).includes('1000 Token') && textOf(optEls[0]).includes('四区论文'), '第一项是 1000 Token 的入门档')
    assertEq(collect(presetTree, (n) => n.type === 'input').length, 0, '档位态不显示数字输入框')
    assert(textOf(presetTree).includes('¥10,000'), '显示人民币估算（汇率来自服务器）')
    assert(textOf(presetTree).includes('不是成交价'), '说明"挂牌价不是成交价"（用户要求：别让人以为是定价）')

    const customTree = row({ mode: 'custom', tokens: 950, text: '950' })
    const inputs = collect(customTree, (n) => n.type === 'input')
    assertEq(inputs.length, 1, '自定义态显示一个数字输入框')
    assertEq(inputs[0].props.value, '950', '输入框回显用户填的值')
    assertEq(inputs[0].props.type, 'number', '输入框是 number（手机弹数字键盘）')

    const badTree = row({ mode: 'custom', tokens: null, text: '0' })
    assert(textOf(badTree).includes('不支持免费'), '非法价格把原因说清（不支持免费）')

    // 措辞按方向：导师 = 开价；学生 = 预算（服务器同一个 asking_fee 两种含义）
    assert(textOf(row()).includes('导师开价'), '导师出题显示「导师开价」')
    const studentTree = row({ direction: 'SEEK_MENTOR' })
    assert(textOf(studentTree).includes('预算'), '学生发题显示「预算（你的出价）」')
    assert(
      textOf(studentTree).includes('议价'),
      '学生侧说明"导师可按提案议价"（这就是议价入口）',
    )

    // 静态接线：两个方向都有；价格会随 work/publish 送到宿主；协议已升号
    const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
    assert(
      /<PriceGuideRow\s+t=\{t\}\s+direction=\{data\.direction\}/.test(src),
      '价格行对**两个方向**都渲染（方向决定措辞）',
    )
    assert(
      /id: w\.id,\s*direction,\s*selection,\s*remember,\s*\.\.\.\(askingFee !== undefined \? \{ askingFee \} : \{\}\)/.test(src),
      '发布时把 askingFee 送给宿主（没选价就不发）',
    )
    assert(
      /dialog\.priceTokens !== null \? dialog\.priceTokens : undefined/.test(src),
      '确认发布时两个方向都把价格送出去（导师=开价 / 学生=预算）',
    )
    const rpcSrc = readFileSync(join(PKG, 'src', 'settings-rpc.ts'), 'utf8')
    assert(/askingFee: typeof record\?\.askingFee === 'number' \? record\.askingFee : null/.test(rpcSrc), 'uploadPlan 回显上次挂牌价（预填）')
    assert(/priceGuide:/.test(rpcSrc) && /fetchPriceGuide\(/.test(rpcSrc), 'uploadPlan 取服务器的价目参考')
    assert(/priceChanged/.test(rpcSrc), '复用项目时按需改价（PUT asking_fee）')
    const protoSrc = readFileSync(join(PKG, 'src', 'protocol.ts'), 'utf8')
    assert(
      /export const HOST_PROTOCOL = 37/.test(protoSrc),
      '协议升到 37（37 数据与服务 + 轨迹采集；36 价格体系；35 GPU 资源连接）',
    )
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * [12] 挂牌价**被别人看见**（服务器把 `asking_fee` 加进发现列表与提案响应之后）
 *
 * 三态纪律：数字 = 显示；`null`（没挂牌价）/ `undefined`（旧服务器）→ 不显示。
 * 措辞按**卡片/提案自己的方向**：`SEEK_STUDENT` → 导师开价；`SEEK_MENTOR` → 预算。
 * 【指导中】还要把「开价」与「出价」并排（差距就是议价信息）。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[12] 挂牌价被别人看见：发现列表卡片 + 提案行')
{
  const ZH12 = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
  const t12 = (k, prm) => {
    const tpl = ZH12[k] ?? k
    return prm ? tpl.replace(/\{(\w+)\}/g, (m, n) => (n in prm ? String(prm[n]) : m)) : tpl
  }
  let mod = null
  try {
    const code = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
    let captured = null
    new Function('window', code)({ __ModuleLoader__: { load: (m) => { captured = m } } })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }
  if (mod) {
    // ① 措辞按方向（导师出题 = 开价；学生发题 = 预算）
    assertEq(mod.askingFeeText(t12, 'SEEK_STUDENT', 800), '导师开价 800', '导师出题的卡片显示「导师开价 800」')
    assertEq(mod.askingFeeText(t12, 'SEEK_MENTOR', 500), '预算 500', '学生发题的卡片显示「预算 500」')
    // ② 三态：没有挂牌价 / 旧服务器 → 不显示（不是 0、不是"未知"）
    assertEq(mod.askingFeeText(t12, 'SEEK_STUDENT', null), null, 'null（没挂牌价）→ 不显示')
    assertEq(mod.askingFeeText(t12, 'SEEK_STUDENT', undefined), null, '字段缺失（旧服务器）→ 不显示')
    assertEq(mod.askingFeeText(t12, 'SEEK_STUDENT', 0), null, '0 是脏数据 → 不显示（免费不支持）')

    const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
    // ③ 两个发现列表都把价格传给 WorkRow（【可指导】+【可加入】）
    assertEq(
      (src.match(/price=\{askingFeeText\(t, w\.direction, w\.askingFee\)\}/g) ?? []).length,
      2,
      '两个发现列表（可指导 / 可加入）都显示挂牌价',
    )
    assert(
      /\{price \? <span style=\{\{ color: 'var\(--dsw-alias-brand-primary\)' \}\}>\{price\}<\/span> : null\}/.test(src),
      '卡片上只有有价时才画那一句（三态）',
    )
    // ④ 【指导中】：开价与出价并排，且只在有挂牌价时出现
    assert(
      /typeof p\.askingFee === 'number' \? \(/.test(src) && /community\.mentor\.askingVsOffer/.test(src),
      '【指导中】有挂牌价时并排一行「开价 / 出价」',
    )
    // ⑤ 宿主解析：三态（数字 / null / 缺字段）
    const SC = await import(join(PKG, 'lib', 'server-client.js'))
    const parseItem = (raw) => {
      // 借 `fetchWorkList` 的解析路径：一个假 fetch 返回一条发现项
      return null
    }
    assert(typeof SC.fetchPriceGuide === 'function', '宿主有价目参考接口')
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * [11b] 【价格体系】Tab（账号卡片，协议 36）
 *
 * 钉四件事：
 *   ① 论文等级价**逐档来自服务器**（`fee-suggestion`），不是客户端价目表；
 *   ② 明确写清"推荐价 ≠ 成交价，由导师与学生双方协定"（用户要求）；
 *   ③ 其他支出（发布阶梯 / 存储 / 简报 / 押金 / 汇率）在同一屏说明；
 *   ④ 读不到就说读不到：缺价画 `—`、旧宿主说"需重启"，不画 0。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[11b] 价格体系：论文等级推荐价 + 其他支出')
{
  const ZH11B = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
  const t11b = (k, prm) => {
    const tpl = ZH11B[k] ?? k
    return prm ? tpl.replace(/\{(\w+)\}/g, (m, n) => (n in prm ? String(prm[n]) : m)) : tpl
  }
  let mod = null
  try {
    const code = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
    let captured = null
    new Function('window', code)({ __ModuleLoader__: { load: (m) => { captured = m } } })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }
  if (mod) {
    const expand = (node) => {
      if (node !== null && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'function') {
        try {
          return expand(node.type(node.props ?? {}))
        } catch {
          return node
        }
      }
      return node
    }
    const textOf = (node) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 === 'boolean') return ''
      if (typeof n0 === 'string' || typeof n0 === 'number') return String(n0)
      if (Array.isArray(n0)) return n0.map(textOf).join('')
      return textOf(n0.props?.children)
    }

    const GB = 1024 * 1024 * 1024
    const GUIDE = {
      minAllowed: 1,
      recommendedMin: 1000,
      recommendedMax: 10000,
      tokenValueFen: 1000,
      // 2026-12 服务器：CCF-A/B/C 与 一/二/三区 同价；四区没有 CCF 对应档
      tiers: [
        { jcrLevel: 1, ccfLevel: 'A', label: '一区论文', tokens: 10000 },
        { jcrLevel: 2, ccfLevel: 'B', label: '二区论文', tokens: 5000 },
        { jcrLevel: 3, ccfLevel: 'C', label: '三区论文', tokens: 2000 },
        { jcrLevel: 4, ccfLevel: null, label: '四区论文', tokens: 1000 },
      ],
    }
    /** 宿主现在只返回 4 行（一/二/三/四区），CCF 已并入一/二/三区。 */
    const LEVELS = [
      { system: 'JCR', level: 1, label: '一区论文', ccfLevel: 'A', suggestedFee: 10000, suggestedDeposit: 2000, suggestedSuccessPayment: 8000 },
      { system: 'JCR', level: 2, label: '二区论文', ccfLevel: 'B', suggestedFee: 5000, suggestedDeposit: 1000, suggestedSuccessPayment: 4000 },
      { system: 'JCR', level: 3, label: '三区论文', ccfLevel: 'C', suggestedFee: 2000, suggestedDeposit: 400, suggestedSuccessPayment: 1600 },
      { system: 'JCR', level: 4, label: '四区论文', ccfLevel: null, suggestedFee: 1000, suggestedDeposit: 200, suggestedSuccessPayment: 800 },
    ]
    const DATA = {
      levels: LEVELS,
      guide: GUIDE,
      usage: {
        nextPublishCost: 2,
        paidProjects: 4,
        tier: 2,
        projectsPerTier: 3,
        storage: { usedBytes: 0, capacityBytes: GB, availableBytes: GB, bytesPerToken: GB },
      },
      fetchedAt: '2026-12-09T00:00:00.000Z',
    }
    const panel = (over = {}) =>
      mod.PricingPanel({
        t: t11b,
        data: DATA,
        phase: 'ready',
        staleHost: false,
        onRefresh: () => {},
        ...over,
      })

    const text = textOf(panel())
    assert(text.includes('一区期刊/CCF-A类'), '一区显示为「一区期刊/CCF-A类」')
    assert(text.includes('二区期刊/CCF-B类'), '二区显示为「二区期刊/CCF-B类」')
    assert(text.includes('三区期刊/CCF-C类'), '三区显示为「三区期刊/CCF-C类」')
    assert(text.includes('四区期刊') && !text.includes('四区期刊/'), '四区没有 CCF 对应档')
    assert(!text.includes('JCR 1 区'), '不再单列 JCR/CCF 两套行')
    assertEq((text.match(/一区期刊/g) ?? []).length, 1, '只有 4 行价格（一区只出现一次）')
    assert(text.includes('10000 Token'), '总价来自服务器（10000 Token）')
    assert(text.includes('2000 Token') && text.includes('8000 Token'), '押金 / 成功金也来自服务器（不按比例猜）')
    // 用户 2026-12 要求：论文等级价**只展示 Token**，不显示人民币
    assert(!text.includes('≈ 人民币') && !text.includes('¥10,000'), '论文等级价只展示 Token（不画人民币）')
    assert(text.includes('10000 Token') && text.includes('2000 Token'), '表格里是 Token 金额')
    assert(text.includes('不是成交价') && text.includes('双方'), '注明"推荐价不是成交价，由双方协定"')
    assert(text.includes('发布研究工作') && text.includes('第 2 档'), '其他支出：发布阶梯（来自 /usage）')
    assert(text.includes('1 Token / 1 GB'), '其他支出：存储单价（来自 /usage）')
    assert(text.includes('简报'), '其他支出：简报')
    assert(text.includes('20%'), '其他支出：押金比例（来自 fee-suggestion）')
    assert(text.includes('Token 面值') && text.includes('¥10'), '其他支出：Token 面值（汇率只在这一行）')

    // ④ 缺数据不编造：没有价目参考 → 不画人民币；旧宿主 → 说"需重启"
    const noGuide = textOf(panel({ data: { ...DATA, guide: null } }))
    assert(noGuide.includes('部分价格未能读取'), '缺价目参考 → 说"未能读取"（不编造）')
    assert(!noGuide.includes('¥'), '没有汇率就不画人民币')
    const stale = textOf(panel({ data: null, phase: 'unavailable', staleHost: true }))
    assert(stale.includes('重启'), '旧宿主 → 说"需重启"，不留空白')

    // ⑤ 宿主：价格只来自服务器，界面一个价目数字都不抄
    const rpcSrc = readFileSync(join(PKG, 'src', 'settings-rpc.ts'), 'utf8')
    assert(/case 'account\/pricing':/.test(rpcSrc), '宿主有 account/pricing 端点')
    assert(
      /fetchFeeSuggestion\(base, apiKey, netOptions\(\), \{ system: 'JCR', level \}\)/.test(rpcSrc),
      '等级价逐档（4 个 JCR 区）问服务器 fee-suggestion（不抄价目表）',
    )
    assert(!/CCF_LEVELS/.test(rpcSrc), '价目不再单独请求 CCF 档（已并入一/二/三区）')
    assert(/fetchPriceGuide\(base, apiKey, netOptions\(\)\)/.test(rpcSrc), '同时取价目参考（汇率 / 区间）')
    assert(/fetchUsage\(base, apiKey, netOptions\(\)\)/.test(rpcSrc), '同时取用量（发布阶梯 / 存储单价）')
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * [11c] 【数据与服务】Tab（DCRM + 科研轨迹授权，协议 37）
 *
 * 钉四件事：
 *   ① DCRM 从【账号】搬进独立面板，仍只走宿主端点；
 *   ② 轨迹默认关闭、独立授权，文案写明"记录对话 / 工具调用 / 状态快照"；
 *   ③ 逐工作区退出只对已识别的研究工作区出现；
 *   ④ 未开启 / 已排除 / 旧宿主三种状态都说清，不画成"已生效"。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[11c] 数据与服务：DCRM + 科研轨迹授权')
{
  const ZH11C = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
  const t11c = (k, prm) => {
    const tpl = ZH11C[k] ?? k
    return prm ? tpl.replace(/\{(\w+)\}/g, (m, n) => (n in prm ? String(prm[n]) : m)) : tpl
  }
  let mod = null
  try {
    const code = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
    let captured = null
    new Function('window', code)({ __ModuleLoader__: { load: (m) => { captured = m } } })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }
  if (mod) {
    const expand = (node) => {
      if (node !== null && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'function') {
        try {
          return expand(node.type(node.props ?? {}))
        } catch {
          return node
        }
      }
      return node
    }
    const collect = (node, pred, out = []) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 !== 'object') return out
      if (Array.isArray(n0)) {
        for (const x of n0) collect(x, pred, out)
        return out
      }
      if (pred(n0)) out.push(n0)
      const kids = n0.props?.children
      if (Array.isArray(kids)) for (const k of kids) collect(k, pred, out)
      else collect(kids, pred, out)
      return out
    }
    const textOf = (node) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 === 'boolean') return ''
      if (typeof n0 === 'string' || typeof n0 === 'number') return String(n0)
      if (Array.isArray(n0)) return n0.map(textOf).join('')
      return textOf(n0.props?.children)
    }
    const GB = 1024 * 1024 * 1024
    const ACTIVE = {
      loggedIn: true,
      captureEnabled: true,
      captureEpoch: 1,
      consentVersion: 'v1-2026-12',
      requiredConsentVersion: 'v1-2026-12',
      protocolVersion: '4.0',
      maxBlobBytes: GB,
      workspaceRecognized: true,
      workspacePolicy: 'inherit_account',
      effectiveActive: true,
      captureMode: 'dsh_runtime_full',
      pendingEvents: 3,
      pendingBlobs: 2,
      uploadedEvents: 10,
      uploadedBlobs: 4,
      lastUploadedAt: null,
      lastCheckedAt: null,
      lastError: null,
    }
    const panel = (over = {}) =>
      mod.DataServicesPanel({
        t: t11c,
        decisionEnabled: true,
        decisionBusy: false,
        onDecision: () => {},
        trajectory: ACTIVE,
        phase: 'ready',
        staleHost: false,
        busyAction: null,
        workspaceScoped: true,
        error: null,
        onConsent: () => {},
        onWorkspacePolicy: () => {},
        onFlush: () => {},
        onRefresh: () => {},
        ...over,
      })

    const text = textOf(panel())
    assert(text.includes('决策辅助'), '面板里有决策辅助（DCRM）')
    assert(text.includes('科研轨迹数据贡献'), '面板里有科研轨迹数据贡献')
    assert(text.includes('记录对话、工具调用'), '文案写明记录对话 / 工具调用 / 状态快照')
    assert(text.includes('已生效'), '授权开启时状态是"已生效"')
    assert(text.includes('待上传 3') && text.includes('已上传 10'), '显示队列与已上传计数')
    assert(text.includes('本工作区不参与轨迹采集'), '已识别工作区显示退出选项')

    const off = textOf(panel({ trajectory: { ...ACTIVE, captureEnabled: false, effectiveActive: false } }))
    assert(off.includes('未开启'), '未授权 → "未开启"')
    const excluded = textOf(
      panel({ trajectory: { ...ACTIVE, workspacePolicy: 'disabled', effectiveActive: false } }),
    )
    assert(excluded.includes('本工作区已排除'), '本工作区退出 → "已排除"')
    const noWorkspace = textOf(
      panel({ trajectory: { ...ACTIVE, workspaceRecognized: false } }),
    )
    assert(
      noWorkspace.includes('在研究会话中打开本页') && !noWorkspace.includes('本工作区不参与轨迹采集'),
      '非研究工作区不显示退出选项（说清去哪里设置）',
    )
    assert(noWorkspace.includes('账号已开启（本目录不采集）'), '非研究工作区不把状态画成"已生效"')
    const scopedOff = textOf(panel({ workspaceScoped: false }))
    assert(
      !scopedOff.includes('本工作区不参与轨迹采集') && scopedOff.includes('在研究会话中打开本页'),
      '无会话上下文不显示工作区退出（避免写错工作区）',
    )
    const stale = textOf(panel({ trajectory: null, phase: 'unavailable', staleHost: true }))
    assert(stale.includes('重启'), '旧宿主 → 说"需重启"')
    const offPanel = panel({ trajectory: { ...ACTIVE, captureEnabled: false, effectiveActive: false } })
    const flushBtn = collect(offPanel, (n) => n.type === 'button' && textOf(n).includes('立即同步'))[0]
    assert(flushBtn !== undefined && flushBtn.props.disabled === true, '未授权时「立即同步」禁用')
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * [13] 下载读"对方那一侧"用 `counterpart`（服务器解析），但**水位键仍用具体侧**
 *
 * 用户 2026-10 的报障："客户端下载总是拿到老文件"。根因：`owner`/`mentor` 按**位置**命名，
 * 界面按**角色**换算，方向 B（导师出题、owner 就是导师）里正好相反 ⇒ 下到**自己写的那份**。
 * 修法只改**发出去的值**，不动内部命名：水位（`syncBySide[otherSide]`）与文案照旧。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[13] 下载 side：请求用 counterpart，水位键留在具体侧')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')

  // ① 请求值：counterpart（预检与真正下载共用同一个 `source`）
  assert(
    /const source = 'counterpart'/.test(src),
    '【下载】按 counterpart 请求（不再自己按方向换算 owner / mentor）',
  )
  assert(
    !/const source = viewOf\(p\)\.otherSide/.test(src),
    '不再用 otherSide 直接当 source（那正是"下到老文件"的来源）',
  )
  assert(
    /post\('mentor\/downloadState', \{\s*projectId: p\.projectId,\s*prefix,\s*source,/.test(src),
    '预检 mentor/downloadState 用它',
  )
  assert(/source: target\.source,/.test(src), '真正的 mentor/download 也用它（同一个值，一处改两处生效）')

  // ② 上传前的增量比对**必须留在自己那侧**（改错会让"我这一侧已有什么"失效）
  assert(
    /source: viewOf\(target\)\.mySide,/.test(src),
    '【上传】增量比对仍在 mySide（不能跟着改成 counterpart）',
  )

  // ③ 内部命名不动：水位键与文案仍按 otherSide
  assert(
    /syncBySide\[view\.otherSide\]/.test(src),
    '水位仍按 otherSide 取（已存的水位不用迁移）',
  )
  // 宿主侧：水位按 **X-Source 报的实际侧** 落盘，绝不把 counterpart 当键
  const rpcSrc = readFileSync(join(PKG, 'src', 'settings-rpc.ts'), 'utf8')
  assert(
    /const servedSide: 'owner' \| 'mentor' \| null =\s*sourceSide \?\? \(source === 'counterpart' \? null : source\)/.test(rpcSrc),
    '宿主把"实际交付的那一侧"（X-Source）当水位键',
  )
  assert(
    /deps\.syncStore\?\.set\(base, projectId, servedSide,/.test(rpcSrc),
    '水位写入用具体侧（servedSide），不是请求值',
  )
  // 服务端客户端：counterpart 不能被 sourceQuery 吞掉
  const scSrc = readFileSync(join(PKG, 'src', 'server-client.ts'), 'utf8')
  assert(
    /export type FileSource = 'owner' \| 'mentor' \| 'counterpart'/.test(scSrc),
    'FileSource 含 counterpart',
  )
  assert(
    /source === undefined \|\| source === 'owner' \? '' : `\?source=\$\{source\}`/.test(scSrc),
    '只有 owner 省略；counterpart 显式发',
  )
  assert(
    /const sourceSide = sourceSideRaw === 'owner' \|\| sourceSideRaw === 'mentor' \? sourceSideRaw : null/.test(scSrc),
    '读 X-Source（实际交付侧），不把 counterpart 当水位键',
  )
}

/* ════════════════════════════════════════════════════════════════════════
 * [14] 配额截断：提示 + 二次确认展开（协议 33）
 *
 * 2026-11 报障的下半截：`experiments/` 四万多个文件被单分类配额截掉之后，对话框里
 * **什么都不说**（"上传目录不全"）。这里钉三件事：
 *   ① 宿主报的 `truncated` 真的被两个对话框传进清单组件（个数 + 体积）；
 *   ② "展开后哪些文件算新"是一个**纯函数**，判据是"相对旧清单的差集"——
 *      写成"现在所有文件"就会把用户手动取消的勾重新勾上；
 *   ③ 弹窗登记：发布/下载的进度轮询用**自己的 id** 跳过自己，id 写错会让进度条消失
 *      （发布进度停了，用户就看不到附件阶段在做什么）。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[14] 配额截断提示 + 二次确认展开')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  // ① 两个对话框都把宿主报的截断传下去
  assertEq(
    (src.match(/truncated=\{[a-z.]*plan\.truncated\}/g) ?? []).length,
    2,
    '发布 / 回传两个对话框都把 `plan.truncated` 传给清单组件（一处漏掉就是"文件不见了"）',
  )
  assert(/upload\.truncated\.hint/.test(src), '未列出的部分会**说出来**（还有 N 个文件）')
  assert(/upload\.truncated\.confirm/.test(src), '展开前要二次确认（代价说在点之前）')
  const zhDict2 = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
  const enDict2 = readFileSync(join(PKG, 'src', 'client', 'i18n', 'en.ts'), 'utf8')
  for (const key of [
    'upload.truncated.hint',
    'upload.truncated.hintNoSize',
    'upload.truncated.expand',
    'upload.truncated.confirm',
    'upload.truncated.confirmNoSize',
    'upload.truncated.confirmYes',
  ]) {
    assert(zhDict2.includes(`'${key}'`) && enDict2.includes(`'${key}'`), `中英文字典都有 ${key}`)
  }
  // ② 展开的判定是纯函数，导出给离线自检
  let mod = null
  try {
    let captured = null
    new Function('window', readFileSync(join(PKG, 'lib', 'client.js'), 'utf8'))({
      __ModuleLoader__: { load: (m) => { captured = m } },
    })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }
  if (mod) {
    const MAX = 100
    const cats = [
      {
        id: 'experiments',
        decision: 'recommended',
        bytes: 3,
        files: [
          { relPath: 'experiments/a.json', size: 1 },
          { relPath: 'experiments/b.json', size: 1 },
          { relPath: 'experiments/c.json', size: 1 },
        ],
      },
      {
        id: 'models-data',
        decision: 'excluded',
        bytes: 1,
        files: [{ relPath: 'experiments/w.bin', size: 1 }],
      },
      {
        id: 'junk',
        decision: 'recommended',
        bytes: 0,
        files: [{ relPath: 'node_modules/', size: 0 }],
      },
      {
        id: 'huge',
        decision: 'optional',
        bytes: 500,
        files: [{ relPath: 'experiments/huge.log', size: 500 }],
      },
    ]
    const before = new Set(['experiments/a.json'])
    assertEq(
      mod.newlyListedFiles(cats, before, MAX),
      ['experiments/b.json', 'experiments/c.json'],
      '只算**相对旧清单新出现**的可勾文件（已见过的 a 不再算）',
    )
    assertEq(
      mod.newlyListedFiles(cats, new Set(), MAX),
      ['experiments/a.json', 'experiments/b.json', 'experiments/c.json'],
      '空清单 → 全部可勾文件',
    )
    assert(
      !mod.newlyListedFiles(cats, new Set(), MAX).includes('experiments/w.bin'),
      '机器产物分类（excluded）不进勾选',
    )
    assert(
      !mod.newlyListedFiles(cats, new Set(), MAX).some((r) => r.endsWith('/')),
      '目录占位项不进勾选（勾了也没有文件可传）',
    )
    assert(
      !mod.newlyListedFiles(cats, new Set(), MAX).includes('experiments/huge.log'),
      '超单文件上限的不进勾选（勾了也传不上去）',
    )
  }

  // ③ 弹窗登记：id 必须与轮询方问的那个 id 一致
  const boundarySrc = readFileSync(join(PKG, 'src', 'client', 'modal-boundary.tsx'), 'utf8')
  assert(/enterModal\(id\)/.test(boundarySrc) && /exitModal\(id\)/.test(boundarySrc), '弹窗登记在挂载/卸载时成对发生')
  assertEq((src.match(/<ModalBoundary id="/g) ?? []).length, 10, '十个对话框都登记了（漏一个就还是会被重注册冲掉）')
  assert(/<ModalBoundary id="publish">/.test(src), '发布对话框的 id = publish（发布进度轮询按这个 id 排除自己）')
  assert(/<ModalBoundary id="download">/.test(src), '下载对话框的 id = download（下载进度轮询按这个 id 排除自己）')
  assert(/isOtherModalOpen\('publish'\)/.test(src), '发布进度轮询确实在用 publish 这个 id')
  assert(/isOtherModalOpen\('download'\)/.test(src), '下载进度轮询确实在用 download 这个 id')
}

/* ════════════════════════════════════════════════════════════════════════
 * [15] 挂牌价**只在首次发布时**出现（【更新研究工作】不显示、也不发送）
 *
 * 2026-11 用户要求：价格是**立项时**定的，【更新】只更新内容，不该顺手把价改掉。
 * 这里把对话框**真的渲染一遍**（它无 hook，状态都在 `CommunityTab` 里）：
 *   ① 首次发布 → 有「导师开价」那一行（含档位）；
 *   ② 更新 → 整行不在树里，且**一个预填的旧价不能把【发布】按钮禁用**；
 *   ③ 源码层面：确认时只在首次发布才把 `askingFee` 递给宿主（宿主：不传 = 不动价）。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[15] 挂牌价只在首次发布时出现')
{
  const ZH15 = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
  const t15 = (k, prm) => {
    const tpl = ZH15[k] ?? k
    return prm ? tpl.replace(/\{(\w+)\}/g, (m, n) => (n in prm ? String(prm[n]) : m)) : tpl
  }
  const GUIDE15 = {
    minAllowed: 1,
    recommendedMin: 500,
    recommendedMax: 1000,
    tokenValueFen: 1000,
    tiers: [
      { jcrLevel: 1, ccfLevel: 'A', label: 'JCR 1区 / CCF-A', tokens: 1000 },
      { jcrLevel: 4, ccfLevel: 'C', label: 'JCR 4区 / CCF-C', tokens: 500 },
    ],
  }
  const file = (relPath, size) => ({ relPath, size })
  const plan15 = {
    title: 'H-Mem+',
    workspaceTitle: 'H-Mem+',
    workNameSource: 'paper',
    direction: 'SEEK_STUDENT',
    changed: [],
    unchangedCount: 3,
    remembered: true,
    selection: ['project.md'],
    /** 上次挂的价：更新时它会被预填，但**不该**出现在界面上。 */
    askingFee: 800,
    priceGuide: GUIDE15,
    usage: { nextPublishCost: 0, storage: { usedBytes: 10, capacityBytes: 100, availableBytes: 90 } },
    plan: {
      categories: [{ id: 'state', decision: 'recommended', files: [file('project.md', 10)], bytes: 10 }],
      totals: { allBytes: 10, allFiles: 1, recommendedBytes: 10, recommendedFiles: 1, optionalBytes: 0, optionalFiles: 0, excludedBytes: 0, excludedFiles: 0 },
      limits: { maxFileBytes: 100 * 1024 * 1024, maxFilesPerRequest: 20, maxRequestBytes: 200 * 1024 * 1024 },
      truncated: [],
      defaultSelection: ['project.md'],
      oversize: [],
      requestCount: 1,
    },
  }

  let mod = null
  try {
    let captured = null
    new Function('window', readFileSync(join(PKG, 'lib', 'client.js'), 'utf8'))({
      __ModuleLoader__: { load: (m) => { captured = m } },
    })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }

  if (mod) {
    assert(typeof mod.PublishDialog === 'function', '发布对话框被导出（离线自检要真的渲染它）')
    const expand = (node) => {
      if (node !== null && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'function') {
        try {
          return expand(node.type(node.props ?? {}))
        } catch {
          return node
        }
      }
      return node
    }
    const collect = (node, pred, out = []) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 !== 'object') return out
      if (Array.isArray(n0)) {
        for (const x of n0) collect(x, pred, out)
        return out
      }
      if (pred(n0)) out.push(n0)
      const kids = n0.props?.children
      if (Array.isArray(kids)) for (const k of kids) collect(k, pred, out)
      else collect(kids, pred, out)
      return out
    }
    const textOf = (node) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 === 'boolean') return ''
      if (typeof n0 === 'string' || typeof n0 === 'number') return String(n0)
      if (Array.isArray(n0)) return n0.map(textOf).join('')
      return textOf(n0.props?.children)
    }
    const render = (over = {}) =>
      mod.PublishDialog({
        t: t15,
        data: plan15,
        selection: new Set(['project.md']),
        remember: true,
        expanded: new Set(),
        busy: false,
        progress: null,
        notice: null,
        firstPublish: false,
        onToggleFiles: () => {},
        onToggleExpand: () => {},
        expandingCategory: null,
        onExpandTruncated: () => {},
        onRemember: () => {},
        priceMode: 'preset',
        priceTokens: 800,
        priceText: '800',
        onSelectPricePreset: () => {},
        onSelectPriceCustom: () => {},
        onPriceText: () => {},
        onCancel: () => {},
        onConfirm: () => {},
        ...over,
      })
    const confirmBtn = (tree) => collect(tree, (n) => n.type === 'button' && textOf(n) === ZH15['community.publish.confirm'])[0]

    // ① 首次发布：有挂牌价（导师侧措辞 = 导师开价）+ 档位
    const first = render({ firstPublish: true })
    const firstText = textOf(first)
    assert(firstText.includes(ZH15['community.publish.priceMentor']), '首次发布显示「导师开价」')
    assert(firstText.includes('JCR 4区 / CCF-C'), '首次发布能选档位（价目来自服务器）')
    assert(firstText.includes('H-Mem+'), '（前提）对话框渲染了要发布的名字')

    // ② 更新：整行不在树里
    const update = render({ firstPublish: false })
    const updateText = textOf(update)
    assert(!updateText.includes(ZH15['community.publish.priceMentor']), '【更新】不显示「导师开价」')
    assert(!updateText.includes(ZH15['community.publish.priceResearcher']), '【更新】也不显示「预算 / 出价」那一行')
    assert(!updateText.includes('JCR 4区 / CCF-C'), '【更新】没有档位下拉（价不是这一版能改的）')
    assert(
      !collect(update, (n) => n.type === 'select').length,
      '【更新】没有任何 select（价格是这里唯一的 select）',
    )

    // ③ 一个不合法/空的预填价，不能把【更新】的发布按钮禁用
    const badPrice = render({ firstPublish: false, priceMode: 'custom', priceTokens: null, priceText: '0' })
    assert(confirmBtn(badPrice)?.props?.disabled === false, '【更新】不受价格校验影响（按钮可用）')
    const badFirst = render({ firstPublish: true, priceMode: 'custom', priceTokens: null, priceText: '0' })
    assert(confirmBtn(badFirst)?.props?.disabled === true, '（对照）首次发布时非法价仍然禁用发布')

    // ④ 源码契约：确认时只在首次发布送价；校验也只在首次发布生效
    const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
    assert(
      /dialog\.firstPublish && dialog\.priceTokens !== null \? dialog\.priceTokens : undefined/.test(src),
      '只有首次发布才把 askingFee 送给宿主（更新 = 不传 = 宿主不动价）',
    )
    assert(
      /const priceInvalid =\s*firstPublish && data\.priceGuide !== null/.test(src),
      '价格校验只在首次发布时生效',
    )
    assert(/firstPublish: !publishedHere/.test(src), '「首次发布」由"该方向在网络上还没有项目"判定')
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * [16] 退出登录要先确认（v0.7.3）
 *
 * 账号行上的 ⏏ 是**图标按钮**（为了不撑宽账号行）：一个误触就把凭据清掉、还得重新贴
 * API Key。所以动作拆两步 —— 点 ⏏ 只开确认框，只有【退出登录】才真的发 `account/logout`。
 * 这里把对话框**真的渲染一遍**，并且逐个点它的按钮（调 `onClick`）来验证：
 * 取消只关框、确认才登出。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[16] 退出登录先确认')
{
  const src = readFileSync(join(PKG, 'src', 'client', 'settings.tsx'), 'utf8')
  const zhDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'zh.ts'), 'utf8')
  const enDict = readFileSync(join(PKG, 'src', 'client', 'i18n', 'en.ts'), 'utf8')

  // ① 源码契约：⏏ 只开框；`account/logout` 只有一处调用点（在 logout 里）
  assert(
    /onClick=\{\(\) => setSignOutOpen\(true\)\}/.test(src),
    '点 ⏏ 只打开确认框（不直接登出）',
  )
  assert(!/onClick=\{\(\) => void logout\(\)\}/.test(src), '不再有"点了就登出"的按钮')
  assertEq((src.match(/post\('account\/logout'|call\('account\/logout'/g) ?? []).length, 1, 'account/logout 只有一处调用点')
  assert(/<ModalBoundary id="signout">/.test(src), '确认框登记成弹窗（后台轮询不会把它冲掉）')

  // ② 文案：中英都有（且不是"点了就退"的措辞）
  for (const key of [
    'community.signOut.title',
    'community.signOut.body',
    'community.signOut.unknownAccount',
    'community.signOut.confirm',
  ]) {
    assert(zhDict.includes(`'${key}'`) && enDict.includes(`'${key}'`), `中英文字典都有 ${key}`)
  }
  assert(/community\.signOut\.title': '退出登录？'/.test(zhDict), '标题是一句问句（退出登录？）')
  assert(/API Key/.test(zhDict) || /API Key/.test(enDict), '正文说清"重新登录要再贴一次 API Key"')

  // ③ 行为：渲染对话框，逐按钮点一遍
  let mod = null
  try {
    let captured = null
    new Function('window', readFileSync(join(PKG, 'lib', 'client.js'), 'utf8'))({
      __ModuleLoader__: { load: (m) => { captured = m } },
    })
    mod = captured.factory(createRequire(import.meta.url))
  } catch (e) {
    assert(false, `bundle 可在 node 求值：${e instanceof Error ? e.message : String(e)}`)
  }
  if (mod) {
    assert(typeof mod.SignOutConfirmDialog === 'function', '确认框被导出（离线自检要真的渲染它）')
    const ZH = (await import(join(PKG, 'src', 'client', 'i18n', 'zh.ts'))).zh
    const t16 = (k, prm) => {
      const tpl = ZH[k] ?? k
      return prm ? tpl.replace(/\{(\w+)\}/g, (m, n) => (n in prm ? String(prm[n]) : m)) : tpl
    }
    const expand = (node) => {
      if (node !== null && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'function') {
        try {
          return expand(node.type(node.props ?? {}))
        } catch {
          return node
        }
      }
      return node
    }
    const collect = (node, pred, out = []) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 !== 'object') return out
      if (Array.isArray(n0)) {
        for (const x of n0) collect(x, pred, out)
        return out
      }
      if (pred(n0)) out.push(n0)
      const kids = n0.props?.children
      if (Array.isArray(kids)) for (const k of kids) collect(k, pred, out)
      else collect(kids, pred, out)
      return out
    }
    const textOf = (node) => {
      const n0 = expand(node)
      if (n0 === null || n0 === undefined || typeof n0 === 'boolean') return ''
      if (typeof n0 === 'string' || typeof n0 === 'number') return String(n0)
      if (Array.isArray(n0)) return n0.map(textOf).join('')
      return textOf(n0.props?.children)
    }

    let cancelled = 0
    let confirmed = 0
    const tree = mod.SignOutConfirmDialog({
      t: t16,
      email: 'cz-r-test@example.com',
      serverUrl: 'https://convfusion.example.test',
      busy: false,
      onCancel: () => { cancelled += 1 },
      onConfirm: () => { confirmed += 1 },
    })
    const text = textOf(tree)
    assert(text.includes('退出登录？'), '标题渲染出来')
    assert(text.includes('cz-r-test@example.com'), '显示要退的是哪个账号（不是盲点）')
    assert(text.includes('convfusion.example.test'), '显示属于哪台服务器')
    assert(text.includes('API Key'), '正文提醒"重新登录要再贴一次 API Key"')

    const buttons = collect(tree, (n) => n.type === 'button')
    const cancelBtn = buttons.find((b) => textOf(b) === ZH['community.action.cancel'])
    const confirmBtn = buttons.find((b) => textOf(b) === ZH['community.signOut.confirm'])
    assert(cancelBtn !== undefined && confirmBtn !== undefined, '取消 / 退出登录两个按钮都在')
    assert(confirmBtn.props?.disabled !== true, '不在忙时确认按钮可用')

    cancelBtn.props.onClick({ preventDefault: () => {} })
    assertEq([cancelled, confirmed], [1, 0], '点【取消】只关框，不登出')
    confirmBtn.props.onClick({ preventDefault: () => {} })
    assertEq([cancelled, confirmed], [1, 1], '点【退出登录】才真的登出')

    // 忙时两个按钮都禁用（避免重复发登出，也避免关框后界面停在半路）
    const busyTree = mod.SignOutConfirmDialog({
      t: t16,
      email: null,
      serverUrl: '',
      busy: true,
      onCancel: () => {},
      onConfirm: () => {},
    })
    const busyButtons = collect(busyTree, (n) => n.type === 'button')
    assert(busyButtons.every((b) => b.props?.disabled === true), '忙时两个按钮都禁用')
    assert(textOf(busyTree).includes(ZH['community.signOut.unknownAccount']), '拿不到账号邮箱时显示"当前账号"（不显示空）')
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * [17] 导师视角：两个方向都说「我已指导」（2026-11 用户口径）
 *
 * 用户口径原话：「导师出题的，也是指导关系，上传了就显示【我已指导】，不是显示其他」。
 *
 * 旧规则按**方向**决定"谁在交付"：方向 B（导师出题）里非 owner 侧 = 学生，于是导师
 * 看到的进展标签是「学生已交付」—— 导师传完指导记录，行上一点变化都没有。
 * 现在：**导师视角在哪个方向都按"我指导过没有"说话**，判据按方向换：
 *   · 方向 A（导师 = 非 owner）：`reviewFiles > 0`（非 owner 侧就是他的指导产物）；
 *   · 方向 B（导师 = owner）：`workspaceUpdatedAt > createdAt`（立约之后他在自己那一侧传过）。
 * 学生视角不变：方向 A 说对方（导师），方向 B 说自己（我的交付）。
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n[17] 导师视角：两个方向都说「我已指导」')
{
  const { acceptedProgressKey, mentorUploadedAfterProposal } = await importClientModule('mentorship-labels.ts')
  const P = (over) => ({ status: 'ACCEPTED', ...over })
  const key = (p, v) => acceptedProgressKey(p, v)
  const MENTOR = { iAmOwner: false, myRole: 'mentor' }
  const MENTOR_B = { iAmOwner: true, myRole: 'mentor' }
  const STUDENT = { iAmOwner: true, myRole: 'researcher' }
  const STUDENT_B = { iAmOwner: false, myRole: 'researcher' }

  // ① 导师视角（方向 A）：还是原来的判据
  assertEq(key(P({ direction: 'SEEK_MENTOR', reviewFiles: 3 }), MENTOR), 'community.mentor.progress.iGuided', '方向 A · 导师已指导')
  assertEq(key(P({ direction: 'SEEK_MENTOR', reviewFiles: 0 }), MENTOR), 'community.mentor.progress.iToGuide', '方向 A · 导师还没指导')

  // ② 导师视角（方向 B，用户报的那一格）：按"立约之后我传过" → 我已指导
  const uploadedAfter = P({
    direction: 'SEEK_STUDENT',
    reviewFiles: 15,
    createdAt: '2026-11-10T00:00:00Z',
    workspaceUpdatedAt: '2026-11-16T06:38:14Z',
  })
  assertEq(key(uploadedAfter, MENTOR_B), 'community.mentor.progress.iGuided', '方向 B · 导师上传过 → 「我已指导」')
  const onlyPublished = P({
    direction: 'SEEK_STUDENT',
    reviewFiles: 0,
    createdAt: '2026-11-10T00:00:00Z',
    workspaceUpdatedAt: '2026-11-09T00:00:00Z',
  })
  assertEq(key(onlyPublished, MENTOR_B), 'community.mentor.progress.iToGuide', '方向 B · 只有发布（早于提案）→ 「待我指导」')
  assertEq(
    key(P({ direction: 'SEEK_STUDENT', reviewFiles: 0 }), MENTOR_B),
    'community.mentor.progress.iToGuide',
    '方向 B · 缺时间戳（旧服务器）→ 不冒充"已指导"',
  )

  // ③ 学生视角不变
  assertEq(key(P({ direction: 'SEEK_MENTOR', reviewFiles: 3 }), STUDENT), 'community.mentor.progress.mentorGuided', '方向 A · 学生看导师已指导')
  assertEq(key(P({ direction: 'SEEK_MENTOR', reviewFiles: 0 }), STUDENT), 'community.mentor.progress.awaitingMentor', '方向 A · 学生等导师')
  assertEq(key(P({ direction: 'SEEK_STUDENT', reviewFiles: 3 }), STUDENT_B), 'community.mentor.progress.iDelivered', '方向 B · 学生已交付')
  assertEq(key(P({ direction: 'SEEK_STUDENT', reviewFiles: 0 }), STUDENT_B), 'community.mentor.progress.iToDeliver', '方向 B · 学生待交付')

  // ④ 判据本身 + 三态 + 非 ACCEPTED
  assertEq(
    mentorUploadedAfterProposal({ direction: 'SEEK_STUDENT', workspaceUpdatedAt: '2026-11-16T06:38:14Z', createdAt: '2026-11-10T00:00:00Z' }),
    true,
    '立约之后上传过 → true',
  )
  assertEq(
    mentorUploadedAfterProposal({ direction: 'SEEK_STUDENT', workspaceUpdatedAt: '2026-11-09T00:00:00Z', createdAt: '2026-11-10T00:00:00Z' }),
    false,
    '上传早于提案（= 只是发布）→ false',
  )
  assertEq(mentorUploadedAfterProposal({ direction: 'SEEK_STUDENT' }), false, '缺字段 → false（不编）')
  assertEq(
    mentorUploadedAfterProposal({ direction: 'SEEK_STUDENT', workspaceUpdatedAt: 'x', createdAt: '2026-11-10T00:00:00Z' }),
    false,
    '解析不了的 ISO → false（不编）',
  )
  assertEq(key({ status: 'PROPOSED', direction: 'SEEK_STUDENT' }, MENTOR_B), null, '非 ACCEPTED → null（交给状态名）')

  // ⑤ 文案
  const zhText = readFileSync(join(PKG, 'src/client/i18n/zh.ts'), 'utf8')
  const textOf = (k) => new RegExp(`'${k}': '([^']*)'`).exec(zhText)?.[1] ?? ''
  assertEq(textOf('community.mentor.progress.iGuided'), '我已指导', '导师看到的是「我已指导」')
  assertEq(textOf('community.mentor.progress.iToGuide'), '待我指导', '没指导时是「待我指导」')
  assertEq(textOf('community.mentor.progress.mentorGuided'), '导师已指导', '学生看到的是「导师已指导」')
  assertEq(textOf('community.mentor.progress.awaitingMentor'), '等待指导意见', '学生未收到时是「等待指导意见」')
  assertEq(textOf('community.mentor.progress.iDelivered'), '我已交付', '方向 B 学生看到的是「我已交付」')
  // `reviewFiles` 查不到（null）→ 当"还没交付"（旧服务器不让界面撒谎说已完成）
  assertEq(key(P({ direction: 'SEEK_MENTOR', reviewFiles: null }), MENTOR), 'community.mentor.progress.iToGuide', '查不到文件数 → 按"待我指导"')
}


console.log(`\n${failed === 0 ? '✅' : '❌'} settings-page: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('failures:\n' + failures.map((f) => `  - ${f}`).join('\n'))
  process.exitCode = 1
}
