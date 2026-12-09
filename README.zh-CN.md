<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/opl-app-icon-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/branding/opl-app-icon.webp" />
    <img src="assets/branding/opl-app-icon.webp" alt="One Person Lab 标志" width="128" decoding="async" loading="lazy" />
  </picture>
</p>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README.zh-CN.md"><strong>中文</strong></a>
</p>

<h1 align="center">One Person Lab</h1>

<p align="center"><strong>面向高价值知识工作的 AI Agent 工作台与运行框架</strong></p>
<p align="center">让论文、基金、汇报、专利等复杂成果不再停留在一次问答，而是能被持续推进、审阅、修订和交付</p>

<p align="center">
  <a href="https://github.com/gaofeng21cn/one-person-lab/actions/workflows/ci.yml"><img src="https://github.com/gaofeng21cn/one-person-lab/actions/workflows/ci.yml/badge.svg" alt="持续集成" /></a>
  <a href="https://github.com/gaofeng21cn/one-person-lab-app/releases/latest"><img src="https://img.shields.io/github/v/release/gaofeng21cn/one-person-lab-app?label=OPL%20App" alt="OPL App 最新版本" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0 许可证" /></a>
</p>

<p align="center">
  <a href="#为什么是-one-person-lab">为什么是 OPL</a> ·
  <a href="#核心亮点">核心亮点</a> ·
  <a href="#opl-生态">OPL 生态</a> ·
  <a href="#产品线示例">产品线示例</a> ·
  <a href="#如何开始">如何开始</a> ·
  <a href="#技术入口">开发者入口</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/opl-stage-delivery-model-v2-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/branding/opl-stage-delivery-model-v2.webp" />
    <img src="assets/branding/opl-stage-delivery-model-v2.webp" alt="One Person Lab 从复杂目标到成果交付的用户旅程" width="100%" decoding="async" loading="lazy" />
  </picture>
</p>

## 为什么是 One Person Lab

AI 已经很擅长回答一个问题、生成一段代码或润色一份材料。但当任务变成一篇论文、一个基金本子、一套答辩材料或一个长期研究项目时，真正困难的是把工作持续推进到能交付。

这些长周期任务通常会遇到几个问题：

- 做了很多轮之后，当前到底推进到了哪一步？
- 中间用了哪些材料、改了哪些文件、留下了哪些证据？
- 准备、执行、审核、修订和交付能不能各有清楚边界？
- 人离开电脑后，任务能不能继续跑，回来时直接看到进展、阻塞和下一步？
- 多个专业 Agent 能不能共用一套运行、文件、进度和交付体系？

**One Person Lab 正是围绕这些问题设计的。**

它把复杂知识工作拆成一个个能推进的阶段：准备材料、执行创作、质量审核、修订完善、交付收口。每个阶段都围绕一个真实成果增量工作。AI 可以在同一阶段里整理资料、提出候选方案、比较取舍、调用工具、接受审阅并继续修订；用户看到的是进度、文件、证据、阻塞和下一步都被清楚保留下来。

## 核心亮点

<table width="100%">
<tr>
<td width="50%" valign="top">

**把长任务拆成能推进的阶段**

论文、基金、汇报、专利通常需要多轮推进。OPL 让每一轮工作都有明确目标、产出、检查和下一步；AI 可以在阶段内读资料、比较方案、接受审阅并继续修订。

</td>
<td width="50%" valign="top">

**专业 Agent 各司其职**

医学研究、基金写作、视觉汇报、书籍写作和 Agent 构建分别由不同 Foundry Agent 承担。用户看到的是统一工作台，背后每个专业 Agent 保留自己的材料理解、判断标准、审阅方式和交付边界。

</td>
</tr>
<tr>
<td width="50%" valign="top">

**进度、证据、文件全程可追踪**

每次运行用了哪些资料、生成了哪些结果、修改了哪些文件、留下了什么报告，都能回看。任务失败时，也能知道是缺材料、缺人工确认、质量未过，还是运行环境问题。

</td>
<td width="50%" valign="top">

**长任务可托管运行**

OPL 适合需要多轮推进、后台执行、定期检查、失败恢复和人工介入的长周期任务。

</td>
</tr>
</table>

## 一句话理解

**One Person Lab 让 AI Agent 像一个可托管的专业团队一样工作：按阶段推进复杂任务，持续产出文件，留下证据，遇到阻塞能汇报，完成后能交付。**

如果说普通 AI 工具解决的是“这一问怎么答”，One Person Lab 解决的是“这项复杂工作怎么一步步做到能交付”。

## 认知计算，驱动复杂成果推进

普通自动化流程擅长处理固定步骤：先做 A，再做 B，最后输出 C。复杂知识工作需要更强的阶段内判断：写一篇论文、改一个基金本子、做一套正式汇报，过程中经常需要反复判断、比较、推翻、重写和审阅。

这里的核心概念是**认知计算**：让 AI 在一个可观察、可接力的阶段里完成理解、比较、创作、审阅和修订。OPL 把进度、证据、文件和交接边界管理起来，让专业 AI 围绕阶段目标自主组织资料、工具、候选方案和修订节奏。

One Person Lab 的优势在于，它既让用户看得见“现在做到哪一步、下一步是什么、卡在哪里”，又给专业 AI 足够空间在每个阶段里做真正的专家工作：读资料、生成多个方案、比较优劣、根据审阅意见修订，直到形成可检查的下一版成果。

通过这样的设计，OPL 把关注点放在成果推进上：下一版文件是否形成、证据是否清楚、审阅是否完成、交接是否能继续。

## 面向专业团队式推进

普通工作流工具适合确定性任务，例如调用几个工具、填几个字段、生成一个固定输出。高价值知识工作更像一个专业团队在持续推进项目：有人准备材料，有人创作，有人审阅，有人修订，有人收口交付。OPL 把这些角色和阶段组织起来，让 AI 持续形成可检查、可修改、可交付的成果。

## 知识归用户，智能体按需使用

个人政策、长期研究主题和项目决策保留一个由用户或负责团队维护的正文主源。已有 Obsidian 资料库可以继续承载正文；没有个人库时，普通业务工作目录承担同样职责。智能体使用获授权的任务相关内容，每次运行记录实际消费的知识版本。

知识归属、内容性质、物理位置和访问范围分别管理。一个财务主题可以服务多个账户和智能体，一个课题则保留自己的研究设计与数据。接受后的更新写回原处，摘要与运行快照保留来源依赖。共同规则见[知识来源与记忆政策](./docs/policies/knowledge-source-and-memory-policy.md)。

## OPL 生态

用户只需理解四个稳定的产品概念：

| 产品 | 用户理解 | 职责与来源 |
| --- | --- | --- |
| **OPL Base** | 让长期工作可以运行、恢复和审计的基础。 | `one-person-lab` 运行本地 Framework 守护进程，管理 Package、任务执行和面向 App 的状态投影。 |
| **OPL App** | 选择工作、查看进度、打开文件和处理阻塞的本地工作台。 | `one-person-lab-app` 持有产品、GUI ABI、Shell 选择和发布。 |
| **OPL Packages** | 可安装的 Agent、Skill、Tool、Plugin 和 Workflow，为系统增加专业能力。 | 每个 Package owner 持有身份和发布；Framework 发现并投影已安装能力。 |
| **OPL Cloud** | 在线 Workspace、账号治理、托管资源、协作与 Agent 服务。 | `one-person-lab-cloud` 持有 Cloud 产品与服务。 |

MAS、MAG、RCA、OMA、Book Forge 等 Foundry Agents 是通过 OPL Packages 交付的专业
authority domain。它们继续持有自己的质量、产物与交付判断；它们不是第五个产品层，
也不因为被 Framework 托管就天然等于 Cordis plugin。

App 选择的 [`opl-studio`](https://github.com/gaofeng21cn/opl-studio) 实现提供当前 Desktop、
WebUI 和 Docker 的构建来源。Studio 的 DSH/Cordis Application Host 管理插件、原生 Codex 会话和交付载体，并通过本机 Framework 守护进程读取 Package 和任务、执行已投影动作。[宿主职责](./docs/architecture.md#host-scope-boundary)

如果只是使用产品，不需要理解仓库分工。对开发者来说：`one-person-lab` 维护
Base/Framework，`one-person-lab-app` 维护 App 产品与发布体验，各 Package 仓维护可安装
能力，`one-person-lab-cloud` 负责正在落地的云端产品；用户可以按项目需要使用相应的在线能力。

完整仓库分工见 [OPL 系列仓库地图](./docs/public/repo-map.md)。

桌面产品沿用 Codex App 的交互形态。Agent 和能力入口来自已安装 Package 的 descriptor 与 Framework 投影，可选工作随实际安装的能力变化。用户围绕自己的工作选择能力；运行时和 carrier 细节可在开发者诊断中查看。

## 产品线示例

以下示例说明不同专业工作的责任分工，不是完整 Package 名单或安装 profile。能力说明由各 owner 维护，安装后的可用入口由 Framework 动态发现。

| 产品线 | 智能体示例 | 适合的工作 | 典型交付物 |
| --- | --- | --- | --- |
| 智能体工坊 | [`OPL Meta Agent`](https://github.com/gaofeng21cn/opl-meta-agent) | 通过 `engineer-agent` 把新建、接管和改进意图转成智能体设计与证据驱动演进语义 | `AgentBlueprint`、`EvalSpec`、`EvolutionProposal` |
| 研究工坊 | [`Med Auto Science`](https://github.com/gaofeng21cn/med-autoscience) | 医学研究、证据整理、数据分析、稿件准备 | 分析包、证据包、稿件 |
| 基金工坊 | [`Med Auto Grant`](https://github.com/gaofeng21cn/med-autogrant) | 基金方向判断、申请书写作、修订准备 | 申请书、提纲、修订包 |
| 汇报工坊 | [`OPL SlideForge`](https://github.com/gaofeng21cn/opl-slideforge) | 讲课、组会、汇报、答辩和项目材料 | 幻灯片、讲稿、汇报材料 |
| 图书工坊 | [`OPL Book Forge`](https://github.com/gaofeng21cn/opl-bookforge) | 图书、长篇书稿、章节架构和风格控制 | 故事线、章节草稿、图表计划、DOCX/PDF 交接包 |

## 如何开始

日常用户可以直接下载桌面工作台：

[下载 One Person Lab App](https://github.com/gaofeng21cn/one-person-lab-app/releases/latest)

桌面产品的一键安装、完整首次安装包、Docker/WebUI 入口、GitHub Release 和用户教程由 App 仓维护。本仓维护这些入口背后的命令行、初始化流程、运行时、合同、Package 发现和 App 可消费机器接口。

开发新的领域智能体、调试命令行或接入运行时，请展开下方技术入口。

## 给 Codex / Agent

在新机器上，让 Codex 按 [新机器 Codex 全家桶安装入口](docs/references/current-support/opl-new-machine-codex-bootstrap.md) 安装配置 OPL Base、工作所需的 Packages、包含 `$software-development` 文档治理工作流的 OPL Flow 和推荐 companion tools。实际 Package 集合由 App profile、用户选择和 native carrier 回读决定：

```text
请按 One Person Lab 官方新机器指南，帮我完成这台机器的 OPL 智能体运行环境和 Codex 工作流全家桶安装配置。
真相来源：https://github.com/gaofeng21cn/one-person-lab/blob/main/docs/references/current-support/opl-new-machine-codex-bootstrap.md
```

长期方向见 [公开路线图](./docs/public/roadmap.md)，具体实现断点见 [当前差距](./docs/active/current-state-vs-ideal-gap.md)。

## 技术入口

<details>
  <summary><strong>展开开发者与智能体说明</strong></summary>

### 常用命令

使用 Node.js 26 运行源码开发环境。

提交贡献前请先阅读 [贡献指南](./CONTRIBUTING.md)，确认 Issue 与 PR 的准入要求。

```bash
git clone https://github.com/gaofeng21cn/one-person-lab.git
cd one-person-lab
npm ci
```

核对当前源码对应的 CLI、本机守护进程，以及已安装的软件包、工作区、任务与连接。

```bash
./bin/opl --version --json
./bin/opl --help
./bin/opl daemon doctor --include-first-run --json
./bin/opl pack list --json
./bin/opl workspace list --json
./bin/opl runway list --json
./bin/opl connect list --json
```

自动化集成按需读取对应子命令的 JSON 输出。App 通过本地 JSON-RPC 的 `app.state.get` 获取状态，领域集成也可使用 [Python SDK](./sdks/python-client/) 访问同一守护进程。

Framework 持有通用运行、Package 发现和 App 投影；领域仓持有专业事实与裁决，App 持有 GUI 和发布事实。具体分工见 [架构](./docs/architecture.md)，执行语义见 [Runtime](./docs/runtime/README.md)。

### 文档

- [文档索引](./docs/README.md)
- [公开文档入口](./docs/public/README.md)
- [OPL 系列仓库地图](./docs/public/repo-map.md)
- [OPL 白皮书系列](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/)
- [项目概览](./docs/project.md)
- [当前状态](./docs/status.md)
- [架构](./docs/architecture.md)
- [硬约束](./docs/invariants.md)
- [关键决策](./docs/decisions.md)
- [合同目录说明](./contracts/README.md)
- [公开路线图](./docs/public/roadmap.md)

</details>
