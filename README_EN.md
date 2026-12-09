<p align="center">
  <img src="./assets/favicon.svg" width="200" alt="ConvFusion Logo">
</p>

<h1 align="center">ConvFusion for DeepSeek Harness</h1>

<p align="center"><strong>A research operating system plugin built for DeepSeek Harness</strong></p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.8.2-4a43ea" alt="Version 0.8.2">
  <img src="https://img.shields.io/badge/DeepSeek_Harness-plugin-4a43ea" alt="DeepSeek Harness Plugin">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-22c55e" alt="MIT License"></a>
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-v0.8.2-6b7280" alt="Changelog"></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

---

ConvFusion is a research operating system plugin built for DeepSeek Harness. It provides AI research assistants with systematic research methodologies, workflow management, and research asset tracking.

> ConvFusion is built entirely on the native DeepSeek Harness extension mechanism. It does not implement an additional agent runtime or wrap the tool system, and focuses solely on professional capabilities for research.

## ✨ Core Features

- **Research context injection**: Automatically maintains research project state and dynamically injects system prompts so the AI assistant always understands the current research progress
- **Professional skill library**: Includes 57 validated research methodology skills in 10 categories (Global Capabilities · Research Understanding · Literature · Innovation · Research Planning · Resource Estimation · Research Decision · Experiment · Academic Writing · Review), covering the full research workflow, including literature reviews, experiment design (with simulation-first results when hardware is insufficient), result analysis, and academic writing
- **Paper diagrams (deterministic drawing)**: The agent writes a structured **Diagram IR**; a validator decides whether it is structurally and visually sound, a renderer draws the same IR to SVG **deterministically**, and the result is converted to a **vector PDF** for LaTeX (fonts embedded, byte-reproducible) — broken figures never leave the tool, good ones are reproducible, diffable and editable in place, and export reports the figure's real on-page text size, so a compilable-but-unreadable figure is caught before submission (`research_diagram`)
- **Decision assistance (DCRM)**: At research decision points (next action, evidence sufficiency, claim consistency, research direction) the plugin sends a bounded projection of the research state to the ConvFusion decision service and returns candidate-normalized probabilities plus a recommendation; consultations are read-only, never write research assets, keep a trace under `research/decision-assists/` (advice + adoption), and can be switched off in settings
- **Research asset tracking**: Native structured recording and traceability for Evidence, Claims, and Decisions
- **Plan management system**: Natural-language-driven research plan lifecycle management with draft, review, and execution state transitions
- **Paper evolution support**: Treats papers as continuously evolving entities, with revision proposals, gap analysis, and version management
- **Multiple output types**: Unified management of academic papers, patents, technical reports, presentations, and other research outputs
- **GPU resource connection**: GPU hosts assigned to your ConvFusion.com account appear in the **GPU hosts** conversation tab — host and Tailscale share status, Docker workspace requests, and one SSH connection command with the host key pinned; the agent uses `research_gpu_hosts` to find hosts, check usage before launching (asks you when `busy`), and connect only through the host-generated SSH config. Private keys and API keys never reach the browser or the conversation
- **Data & services**: the account card's fourth tab manages decision assistance (DCRM) and **research trajectory contribution**. Trajectory contribution is off by default, separately consented, limited to recognised non-excluded research workspaces, and uploaded through a private local queue; each workspace can opt out
- **Native UI integration**: Provides a visual settings page with personalized skill customization

## 🚀 Installation

Use [DSH-Launcher](https://github.com/ConvFusion/DSH-Launcher) to install and start DeepSeek Harness, then enter the following command on the DSH-Launcher plugin management page:

```text
github:ConvFusion/ConvFusion-dsh
```

## 📖 Quick Start

Once installation is complete, start with a single command:

```text
/research your research topic or request
```

For example:

- `/research I want to study cross-modal UAV vision-LiDAR localization`
- `/research Help me design an experiment to validate my hypothesis`
- `/research Where is the research now, and what should I do next?`

ConvFusion will automatically:

1. Create a standardized research workspace structure
2. Recommend suitable methods based on the current research stage
3. Track all research assets and decisions
4. Guide you through the complete research workflow, from topic selection to final outputs

## 📂 Workspace Structure

ConvFusion uses a standardized research workspace layout:

```text
<your-research-project>/
├── project.md          # Research definition and scope
├── plans/              # Research plans for each stage
├── experiments/        # Experiment code, data, and results
├── research/           # Structured assets: evidence, claims, and decisions
├── papers/             # Paper drafts and evolution records
└── outputs/            # Patents, reports, presentations, and other outputs
```

## 🔌 Connecting to ConvFusion.com (optional)

> **ConvFusion-dsh executes research. ConvFusion.com connects research.**
> By default your research methods and prompts **stay on this machine**; only research
> progress (Research State) goes to the network. If you explicitly enable research
> trajectory contribution under Data & services, dialogue and tool calls from research
> sessions are uploaded too (off by default).

The ConvFusion settings section has four tabs: **Local Methodology** (this machine only),
**ConvFusion.com** (the research network), **GPU hosts**, and **System settings**. The latter is the community / commercial
entry point: sign in, configure the server, browse research work from the network.

### Signing in

ConvFusion.com is **invitation-only** and has no passwords — the credential is an API key
(`cf_live_…`), and there are two entry points:

1. **You already have an API key** → paste it; the local host verifies the identity and stores it.
2. **You have an invitation** (`cf_inv_…`) → enter the invitation code, email and display name;
   the key issued on registration is stored on this machine automatically.

The credential is stored **locally** (DSH settings user layer). It is never returned to the
browser and never written into the conversation. Not signing in does not affect any local
feature; while signed out the research-work list shows clearly labelled **sample data** and
cannot be acted on. Once signed in, the account row shows the current **Token balance**
(click to refresh; paid reads such as a brief refresh it automatically). The expanded account
card has four inner tabs — Account / Server / **Pricing** / **Data & services**. Pricing lists
the paper-level **recommended** prices (zones 1–4, with CCF-A/B/C folded into zones 1/2/3,
fetched per zone from the server) plus the publish tier, storage, brief, deposit and token-value
notes. **Recommended is not the deal price**: the
mentor and student agree the actual amount in the proposal.

### Publishing research to the network ("Find a mentor" / "Find students")

**Research work → Mine** lists the research projects on this machine (those DSH workspaces that
contain a valid research workspace). Each row has **two** publish buttons, stacked, ordered by
role: a mentor (`MENTOR`) sees **Find students** on top, a researcher sees **Find a mentor** on
top. The only difference is **which market** the work is published to:

| Button | Direction | Who sees it | Who bids | Who accepts |
|---|---|---|---|---|
| Find a mentor | Student posts (seeks guidance) | Mentors (Can mentor) | Mentor | **Student** |
| Find students | Mentor posts a topic | Students (Joinable) | Student | **Mentor** |

In both directions the **student pays** (the deposit is frozen from the student's account) and
the **student is the paper's subject**. The tabs are **Can mentor** (mentor view of student work;
requires the `MENTOR` role), **Joinable** (students browsing mentor-published topics; visible to
everyone) and **Mentorship** (offer / accept / decline / file exchange).

Clicking either button is what publishes *that* project's research state to ConvFusion.com
(create project → upload research state → publish); clicking again only updates the content and
never creates a duplicate project. The two directions are **two separate projects** on the
server, with independent state and attachment fingerprints.
Published projects show **In the network**, and that badge follows the **server**: refreshing a
list re-checks the server, so deleting a project or unpublishing it on the server clears the
badge immediately (the matching local mapping is dropped or marked unpublished).
**By default only research progress is uploaded**: prompts, skill customizations, workflows and
personal expertise always stay on this machine. The one exception is research trajectory
contribution, which the user must explicitly enable under Data & services; only then are
dialogue, tool calls and research-state snapshots uploaded through the local queue. It is off
by default and each workspace can opt out.

The **research work's name shown on the network is the work's own name**: if there is a paper,
the **paper title**; otherwise the **adopted research topic** from `project.md`; only when neither
exists does it fall back to the local workspace name. The publish dialog's title is that name
(when it differs from the local workspace name, one line below says which workspace this is);
after naming the paper or evolving the topic, pressing Update again renames it on the network.

### Research work and two-level disclosure

What is published on the network is the Research State of **research projects**. The list
follows the server's progressive disclosure and offers two levels:

| Action | Cost | Contents |
|---|---|---|
| Summary | free | research question / summary / stage / progress (**no** core idea or method) |
| Brief | 1 Token for non-authors | motivation / core idea / hypothesis / method overview / key evidence / open problems |
| Full research state | requires a mentor relationship with the author | not implemented yet |

A brief retry reuses the **same request identifier**, so a retry after topping up tokens is
never charged twice.

### GPU workspaces (optional)

Once your account is assigned GPU hosts, research workspaces gain a **GPU hosts** tab
(`Progress | Community | GPU hosts`):

1. See each host's **status**: GPU model/count, how far the Tailscale share got, and whether the Docker workspace is provisioned.
   A provisioned environment can also **check usage**: CPU, RAM and each GPU's utilization and VRAM
   (direct SSH uses the Tailscale IP, not MagicDNS).
2. **Request Docker workspace** generates an ed25519 key on this machine and sends **only the public key** to the server.
   The panel is reachable in three places (same implementation): the **GPU hosts** conversation tab,
   the third tab under **Settings → ConvFusion** (before system settings), and the entry to the right
   of the **Community** header button.
3. When provisioned, **Use this host with DSH** offers an example prompt (fill it into the chat with one click), and
   **Manual SSH connection** gives a ready-to-run command — the config lives in `~/.convfusion/gpu-ssh/`,
   `known_hosts` pins the host key reported by the server, and global known_hosts and agent forwarding are disabled.
4. The copied SSH command quotes the config path only when needed, so nothing extra is pasted.
5. On the agent side, `research_gpu_hosts` (list / connection / activity) checks usage before an experiment,
   tells you when the host is `busy` and waits for your decision (running concurrently in your own container is allowed),
   and says so honestly when usage is `unknown`.

The remote experiment directory is the container's `/workspace`; **private keys and API keys never pass through
the browser or the conversation**.

### Environment configuration (development / production)

The server address is **not hard-coded**: development uses `http://localhost:8000` and
production uses `https://convfusion.apibrowser.com:4747` (a trial address; the official domain `convfusion.com` is not
live yet), supplied per environment by a config file. On a development machine, copy the
template and edit it:

```bash
cp convfusion.env.example.json convfusion.env.json
```

```jsonc
{
  "environment": "development",          // or set CONVFUSION_ENV / NODE_ENV
  "environments": {
    "development": { "serverUrl": "http://localhost:8000" },
    "production":  { "serverUrl": "https://convfusion.apibrowser.com:4747" }
  },
  "dev": {                               // read only by development tooling (verification scripts)
    "serverDir": "../ConvFusion-server",
    "python": "python3"
  }
}
```

Effective address precedence: **DSH settings document > `CONVFUSION_SERVER_URL` > environment
config file > built-in fallback**. `convfusion.env.json` contains machine-specific paths and is
git-ignored; the committed template is `convfusion.env.example.json`. The settings page shows the
current environment (development / production) and warns when the address clearly contradicts it.

## 📝 License

[MIT License](./LICENSE)
