<p align="center">
  <img src="./assets/favicon.svg" width="200" alt="ConvFusion Logo">
</p>

<h1 align="center">ConvFusion for DeepSeek Harness</h1>

<p align="center"><strong>专为 DeepSeek Harness 打造的科研操作系统插件</strong></p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.8.2-4a43ea" alt="Version 0.8.2">
  <img src="https://img.shields.io/badge/DeepSeek_Harness-plugin-4a43ea" alt="DeepSeek Harness Plugin">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-22c55e" alt="MIT License"></a>
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-v0.8.2-6b7280" alt="版本记录"></a>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README_EN.md">English</a>
</p>

---

ConvFusion 是专为 DeepSeek Harness 打造的科研操作系统插件，为 AI 研究助手提供系统化的研究方法论、工作流管理和资产追踪能力。

> ConvFusion 完全基于 DeepSeek Harness 原生扩展机制构建，不额外实现 Agent 运行时、不封装工具系统，只专注于提供科研领域的专业能力。

## ✨ 核心功能

- **科研上下文注入**：自动维护研究项目状态，动态注入系统提示，让 AI 助手始终了解研究进展
- **专业技能库**：内置 57 个经过验证的研究方法技能，分 10 类（全局能力 · 理解输入 · 文献调研 · 创新假设 · 研究计划 · 资源估计 · 研究决策 · 实验验证 · 论文写作 · 工作评阅），覆盖文献综述、实验设计（含硬件不足时先出仿真结果）、结果分析、论文写作等科研全流程
- **论文配图（确定性绘图）**：Agent 写结构化 **Diagram IR**，校验器先判结构/视觉是否有效，渲染器再把同一个 IR **确定性地**画成 SVG，最后转成**矢量 PDF** 进 LaTeX（字体内嵌、逐字节可复现）—— 坏图出不了门，好图可复现、可 diff、可增量修改；导出还会回报图在论文里的实际字号，避免「能编译但没人看得清」（`research_diagram`）
- **研究决策辅助（DCRM）**：在研究决策节点（下一步行动 / 证据充分性 / 主张一致性 / 研究方向）把所需研究状态的**有界投影**发给 ConvFusion 决策服务，取回候选项的候选内归一化概率与推荐项；咨询只读、不写研究资产，建议与采纳情况留痕在 `research/decision-assists/`，设置页可一键关闭
- **研究资产追踪**：原生支持证据（Evidence）、主张（Claim）、决策（Decision）的结构化记录与追溯
- **计划管理系统**：自然语言驱动的研究计划生命周期管理，支持草稿、评审、执行状态流转
- **论文演化支持**：论文作为持续演化实体，支持修订提案、缺口分析、版本管理
- **多类型成果输出**：统一管理学术论文、专利、技术报告、演示文稿等多种研究产出
- **GPU 资源连接**：账号在 ConvFusion.com 被分配的 GPU 主机直接出现在会话 Tab「GPU 主机」里——主机与 Tailscale 共享状态、Docker 实验环境申请、一条 pin 了主机公钥的 SSH 连接命令；Agent 通过 `research_gpu_hosts` 发现主机、启动前查占用（busy 先问人）、只按宿主生成的 SSH 配置连接，私钥与 API Key 从不进入浏览器或对话
- **数据与服务**：账号卡片第 4 个 Tab，集中管理**决策辅助（DCRM）**与**科研轨迹数据贡献**。轨迹贡献默认关闭、独立授权，开启后仅对已识别且未排除的研究工作区记录对话 / 工具调用 / 研究状态快照，经本机私有队列后台上传；逐工作区可一键退出
- **原生 UI 集成**：提供可视化设置页面，支持技能个性化定制

## 🚀 安装

使用 [DSH-Launcher](https://github.com/ConvFusion/DSH-Launcher) 安装并启动 DeepSeek Harness，然后在 DSH-Launcher 的插件管理页面中输入以下命令进行安装：

```text
github:ConvFusion/ConvFusion-dsh
```

## 📖 快速开始

安装完成后，你只需要一个命令即可开始使用：

```text
/research 你的研究主题或需求
```

例如：

- `/research 我想做一个关于无人机视觉-LiDAR 跨模态定位的研究`
- `/research 帮我设计一个实验验证我的假设`
- `/research 现在研究到哪一步了，接下来应该做什么？`

ConvFusion 会自动：

1. 为你创建规范的研究工作区结构
2. 根据当前研究阶段推荐合适的方法
3. 追踪所有研究资产和决策过程
4. 引导你完成从选题到成果输出的完整科研流程

## 📂 工作区结构

ConvFusion 使用标准化的研究工作区布局：

```text
<your-research-project>/
├── project.md          # 研究定义与范围
├── plans/              # 各阶段研究计划
├── experiments/        # 实验代码、数据与结果
├── research/           # 证据、主张、决策等结构化资产
├── papers/             # 论文草稿与演化记录
└── outputs/            # 专利、报告、演示文稿等成果
```

## 🔌 接入 ConvFusion.com（可选）

> **ConvFusion-dsh 执行研究，ConvFusion.com 连接研究。**
> 默认情况下，你的研究方法与提示词**只留在本机**，上网络的只有研究进展（Research State）。
> 若在【数据与服务】显式开启「科研轨迹数据贡献」，研究会话的对话与工具调用也会上传（默认关闭）。

【设置】-【ConvFusion】里有四个 Tab：**本地研究方法**（仅本机）、**ConvFusion.com**（研究网络）、
**GPU 主机**与**系统设置**。
后者是社区 / 商业功能入口：登录账号、配置服务器、浏览网络上的研究工作。

### 登录

ConvFusion.com 采用**邀请制**，账号没有口令 —— 凭据是一份 API Key（`cf_live_…`），两条入口：

1. **已有 API Key** → 粘贴后由本机宿主验证身份并保存；
2. **有邀请码**（`cf_inv_…`）→ 填邀请码 + 邮箱 + 显示名，注册成功后 Key 直接保存在本机。

凭据只保存在**本机**（DSH 设置用户层），**不会**回传到浏览器，也不会进入对话内容。
不登录不影响任何本地功能；未登录时研究工作列表显示**标注清楚的示例数据**且不可操作。
登录后账号行会显示当前 **Token 余额**（点一下可刷新；读完简报这类花钱的操作会自动刷新）。
卡片展开后有【账号 / 服务器设置 / **价格体系** / **数据与服务**】四个小 Tab：
【价格体系】列出论文等级**推荐价**（一 / 二 / 三 / 四区，CCF-A/B/C 已并入一/二/三区，
逐行来自服务器）与发布阶梯价、存储、简报、押金、汇率等支出说明；**推荐价不是成交价**，
实际金额由导师与学生双方在提案里协定。

### 把研究发布到网络（「寻找指导」/「寻找学生」）

【研究工作 · 我的】列出本机的研究项目（DSH 工作区里含有效 research workspace 的那些）。
每一项右边有**两个**发布按钮，上下排列，**顺序按角色**：导师（`MENTOR`）【寻找学生】在上，
研究者【寻找指导】在上。两者的区别只是**发布到哪个市场**：

| 按钮 | 方向 | 谁看得到 | 谁出价 | 谁接受 |
|---|---|---|---|---|
| 寻找指导 | 学生出题（求指导） | 导师（【可指导】） | 导师 | **学生** |
| 寻找学生 | 导师出题（招学生） | 学生（【可加入】） | 学生 | **导师** |

两个方向都是**学生出钱**（押金从学生账上冻结）、**论文主体是学生**。
新加入的选项卡：**可指导**（导师看学生发布的研究，需要 `MENTOR` 角色）、
**可加入**（学生看导师发布的选题，人人可见）、**指导中**（发起 / 接受 / 拒绝 / 文件交换）。

点任一按钮才会把**这一项**的研究状态发布到 ConvFusion.com
（建项目 → 传 Research State → 发布）；再点一次只更新内容，不会重复建项目。
两个方向各对应服务器上的**一个独立项目**，状态与附件指纹互不影响。
已发布的项目显示 **已在网络中**，这个标记以**服务器**为准：刷新列表时会向服务器核对，
服务器删项目或取消发布后标记随即消失（对应的本地映射被丢弃或记为未发布）。
**默认只有研究进展会被上传**：提示词、Skill 定制、工作流与个人经验始终留在本机。
唯一例外是用户在【数据与服务】里**显式开启**「科研轨迹数据贡献」——开启后研究会话的
对话、工具调用与研究状态快照才会经本机队列上传；默认关闭、可逐工作区退出。

网络里显示的**研究工作名称是这项工作自己的名字**：有论文就是**论文标题**，
否则是 `project.md` 里**已采纳的研究主题**；两者都没有才退回本机工作区名。
发布对话框的标题就是这个名字（与本机工作区名不同时，下面用一行指认是哪个本机工作区）；
论文起名或主题演进之后再点【更新】，网络里的名字会跟着改。

### 研究工作与两级披露

网络上公开的是**研究工作**（Research Project）的 Research State。列表按服务器的渐进披露给出两级：

| 操作 | 费用 | 内容 |
|---|---|---|
| 摘要 | 免费 | 研究问题 / 摘要 / 阶段 / 进度（**不含**核心想法与方法） |
| 简报 | 非作者 1 Token | 动机 / 核心想法 / 假设 / 方法概览 / 关键证据 / 待解问题 |
| 完整研究状态 | 需与作者建立导师关系 | 本轮尚未接入 |

简报的重试使用**同一个请求标识**，因此因余额不足失败后充值再试**不会重复扣费**。

### GPU 实验环境（可选）

账号被分配 GPU 主机后，研究工作区的会话 Tab 条会多出 **GPU 主机**（`研究进展 | 科V社区 | GPU 主机`）：

1. 看得到**每台主机的状态**：GPU 型号 / 数量、Tailscale 共享到哪一步、Docker 实验环境开没开；
   已开通的环境还能【探测资源】：CPU、内存、每张卡的利用率与显存（直连用 Tailscale IP，
   不依赖 MagicDNS）；
2. 【申请 Docker 实验环境】在本机生成 ed25519 密钥，**只把公钥**交给服务器（服务器再交给主机）；
   入口有三处（同一份面板）：**会话 Tab**「GPU 主机」、【设置】-【ConvFusion】的第 3 个 Tab
   （在系统设置之前）、以及右上角 `科V社区` 右侧的入口。
3. 开通后【让 DSH 使用这台主机】给出示例提示词（可一键填进对话），
   【SSH 手动连接】给出可直接执行的命令 —— 配置写在本机 `~/.convfusion/gpu-ssh/`，
   `known_hosts` 用服务器给的主机公钥做 pin，禁用全局 known_hosts 与 agent 转发。
4. 复制 SSH 命令时路径只在必要时加引号，复制结果没有多余字符。
5. Agent 侧是 `research_gpu_hosts`（list / connection / activity）：实验前先查占用，
   `busy` 时先告诉你并等你决定（可以并发跑在自己的容器里），`unknown` 时如实说"查不到"。

远端实验目录固定为容器里的 `/workspace`；**私钥、API Key 都不经过浏览器与对话**。

### 环境配置（开发 / 生产）

服务器地址**不写死在代码里**：开发是 `http://localhost:8000`、生产是 `https://convfusion.apibrowser.com:4747`
（试运行期地址，正式域名 `convfusion.com` 尚未启用），由环境配置文件按环境给出。
开发机上复制模板并按需修改：

```bash
cp convfusion.env.example.json convfusion.env.json
```

```jsonc
{
  "environment": "development",          // 或用 CONVFUSION_ENV / NODE_ENV 指定
  "environments": {
    "development": { "serverUrl": "http://localhost:8000" },
    "production":  { "serverUrl": "https://convfusion.apibrowser.com:4747" }
  },
  "dev": {                               // 只有开发流程（验证脚本）会读这段
    "serverDir": "../ConvFusion-server",
    "python": "python3"
  }
}
```

生效地址的优先级：**DSH 设置文档 > `CONVFUSION_SERVER_URL` > 环境配置文件 > 内置兜底**。
`convfusion.env.json` 含机器相关路径，已被 `.gitignore`；提交进仓库的是模板
`convfusion.env.example.json`。设置页会显示当前环境（开发 / 生产），地址与环境明显矛盾时会提示。

## 📝 许可证

[MIT License](./LICENSE)
