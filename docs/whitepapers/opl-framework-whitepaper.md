# OPL Framework 白皮书

> 为长期运行的 AI 专业工作提供可组合、可验证、可演进的底座

<!-- Owner: `OPL Framework`; Purpose: `public_framework_whitepaper_body_source`; State: `active_public_source`; Machine boundary: Human-readable design whitepaper. It explains product philosophy and architecture commitments; implementation currentness, runtime truth, release readiness, Package currentness, publication proof, and domain verdicts remain with their owning contracts, source, runtime readbacks, receipts, and evidence surfaces. -->

发布日期：2026-08-15

最近修订：2026-12-03

适用对象：希望理解 OPL Framework 为什么这样设计、它如何支撑可靠的 AI 专业工作，以及这套架构为什么能够长期演进的用户、合作者和技术决策者。

核心判断：优秀的智能体底座应让每项能力都能被独立理解、验证、替换和组合，同时让事实与责任始终清楚可见。

## 从一次运行到长期连续工作

让一个智能体完成一次任务并不困难。真正困难的是让一组不断变化的模型、工具、专业能力和用户界面，在数周甚至数月的工作中仍然保持可理解、可恢复和可追责。

复杂知识工作会不断遇到变化：更好的模型出现了，新的资料源需要接入，执行方式需要替换，评估方法需要升级，界面也会迭代。如果这些能力都依赖同一套隐式启动顺序、全局状态和手工连接，任何一次升级都可能牵动整条运行链。系统越有能力，开发、测试和运维反而越困难。

OPL Framework 关注的是专业智能体如何持续变好：每一部分都能独立演进，整个系统仍然保持可信。

因此，Framework 把运行底座理解为一个可组合的能力系统。规则、发现、工作空间、阶段、执行、证据、呈现、评估和连接，都以清晰的能力域和责任面参与同一条专业工作线。它们彼此协作，也各自守护事实与判断。

## 用统一守护进程与清楚的生命周期支撑演进

OPL Framework 不把能力之间的协作埋在隐式全局状态里，而是收敛为一条清晰的运行与治理边界：本机由单写入者守护进程 `opld` 与本地 JSON-RPC 承接 `Pack`、`Workspace`、`Connect`、`Runway` 与 `Ledger` 五项核心运行服务，并将持久化状态统一落入本地 SQLite（`opl.db`）；而在应用侧，进程内的界面与插件装配由 Studio 的 DSH/Cordis 应用宿主独立承担。CLI、Studio 与 Python SDK 共享同一组 `opld` 接口，让能力可以独立升级、验证与回退，同时不引入第二份状态真相。

这带来五个直接结果。

第一，**改变一个能力，不必牵动整个系统**。每项能力只围绕清楚的合同与明确依赖工作；更新打包工具、连接适配器、工作区协议或界面插件时，改动都能停留在各自边界内。

第二，**测试与校验聚焦到真实入口**。每项能力可以独立装配、面对缺失依赖并在受控沙箱中证明退出后无残留影响；关键打包和授权动作还能强制核对受信任宿主，防止未受信任调用方越权写入。

第三，**故障与版本来源可以被解释**。系统能够回答实际装载了哪组能力包、由哪个已校验制品提供、运行卡在哪一个 Stage 或 Attempt，以及问题归属运行层还是领域层。

第四，**升级和回退建立在不可变制品上**。工作流与能力包使用不可变 OCI 制品与摘要绑定；先验证再晋升目录投影，不通过隐式源码漂移或降级兼容层掩盖差异。

第五，**持续改进有了可比较的单位**。候选方案、独立评估与受控采用可以围绕清晰边界展开，不必每次重建整个运行底座。

运行底座提供组合与持久化秩序，专业智能体与领域负责人提供专业判断。运行层记录能力如何协作，领域层决定成果是否成立；这种分工让两种专业性各得其所。

## 四层生态中的运行底座与正交分工

用户面对的是 `OPL Base`、`OPL App`、`OPL Packages` 和 `OPL Cloud`。Framework 是 Base 的核心，负责本机运行底座与标准本地协议；[`gaofeng21cn/opl-catalog`](https://github.com/gaofeng21cn/opl-catalog) 作为只读发现目录承接官方投影；[`gaofeng21cn/opl-release`](https://github.com/gaofeng21cn/opl-release) 承接跨产品横向发布控制面与标准发布回执。App 提供桌面、WebUI 与容器工作台，Cloud 将同一条工作线延伸到在线空间、托管资源与协作服务。四层与三仓正交分工，用户始终使用同一种任务、成果、证据和责任语言。

从建立工作边界到持续运营，品牌能力帮助读者理解一项专业工作的完整旅程。它们是能力地图，不是固定安装清单。

| 工作旅程 | 品牌 | 为用户解决的问题 |
| --- | --- | --- |
| 准备 | **OPL Charter** | 明确目标、规则、权限和不可逾越的边界 |
| 准备 | **OPL Workspace** | 让材料、过程和成果始终处在正确位置 |
| 组建 | **OPL Atlas** | 找到当前工作真正可用的智能体与能力 |
| 组建 | **OPL Pack** | 让专业能力可以安装、升级和复用 |
| 组建 | **OPL Stagecraft** | 把复杂目标组织成可推进、可交接的专业阶段 |
| 推进 | **OPL Runway** | 让工作能够启动、持续、恢复并完成收口 |
| 推进 | **OPL Ledger** | 保存进展、证据和关键决定，支持复查与追溯 |
| 推进 | **OPL Connect** | 接入完成任务所需的数据、工具和外部服务 |
| 运营 | **OPL Console** | 看清当前状态、问题归属和下一步行动 |
| 运营 | **OPL Foundry** | 用真实效果持续评估和改进专业智能体 |
| 运营 | **OPL Fabric** | 为在线工作供给并治理计算、存储与托管资源 |

这些能力共同服务于一条连续工作链。用户从目标出发，OPL 负责在合适的位置
提供所需能力；无论工作发生在本机还是云端，任务、文件、进度、证据和下一步都保持连贯。

## OPL Connect：一次连接，按能力授权

外部服务接入最容易出现的误区，是让每个 Agent 或 Mini App 自己保存一份 API Key 或 OAuth Token。OPL Connect 采用更清楚的三层边界：Relay、Gateway 等 provider owner 持有凭据、刷新和账号生命周期（OPL Link 现支持 Studio 内置宿主与独立多 Harness 后台宿主 `opl-link-host` 协同运行，Connect 专注通过 OPL Cloud 服务票据完成 Gateway 伴侣授权、规范化路由迁移与 capability 颁发）；Connect 只保存连接的 opaque 引用与安全修订号；已安装的 `opl.package.v2` 能力包按 capability 请求逐项 grant。用户在 App 的 `设置 → 资料与连接` 中批准或撤销 grant，本机守护进程在每次调用前重新核对受信任宿主、Package 身份、连接修订和 capability，再交由 provider 在各自边界内执行。

因此，同一个 Relay 邮箱可以安全地被多个已安装能力复用，而每个能力拥有独立的授权范围。搜索、读取
和本地待审草稿可以作为低风险入口，邮件发送等外部写操作仍遵循 Relay 自己的业务确认。调用记录只保留
消费者、连接、能力、时间和派发结果，不保留参数、结果正文或密钥。OPL Connect 由此成为连接授权和
调用路由层，而不是一个向插件暴露长期秘密的全局凭证库。

这套边界也适用于 Mini App 的文件预览：绝对 artifact ref 先在当前对话工作区做精确词法包含检查，再
交给既有 canonical byte API 做 realpath 和 inode 校验；Studio 负责预览与读取，artifact 和 receipt 的
写入权仍归 Framework 或领域 owner。这样，连接身份、文件身份和业务内容都各自回到真实负责的 owner。

## 知识随用户积累，智能体按工作使用

长期工作需要积累知识，也需要保护用户已经形成的资料体系。个人投资原则、病种研究经验和团队协作政策会跨越多个任务；这些知识的生命不应随某个智能体安装、某次运行结束或工作目录更换而重新开始。

OPL 因此把产品方法、用户与团队知识、长期主题知识、具体项目知识分别归给真正负责的人和业务对象。机制、约束、时点事实与决策经历是另一组属性，目录位置和访问权限也分别管理。一个财务主题可以同时支持多个账户和智能体；某个糖尿病课题仍拥有自己的研究设计、数据和分析产物。

用户已有 Obsidian 等资料库时，正文继续在原库维护；没有资料库时，普通业务工作目录承担相同职责。一个任务可以结合两种来源，无需先复制一套完整的个人知识。Framework 在权限和版本范围内读取原文，为当次工作固定实际使用的内容，使生成、审阅和修复拥有共同依据。新的认识经负责方审阅后写回原处，知识继续随用户积累。

来源、摘要与运行证据各有用途。正文是日常维护入口，摘要帮助选择相关上下文，快照解释当时用了什么。源文变化、过期或撤回后，派生摘要需要相应更新；已有快照也不能延续被撤回的权限。Framework 提供一致的版本与运行机制，专业智能体和用户保留内容判断与接受权。具体规则由[知识来源与记忆政策](https://github.com/gaofeng21cn/one-person-lab/blob/main/docs/policies/knowledge-source-and-memory-policy.md)维护。

OPL Framework 的内部能力围绕统一的本机守护进程 `opld` 组织，使 CLI、Studio 工作台与 Python SDK 共用一致的数据模型与运行边界。基于 `opl.package.v2`（`opl-package.json`）与不可变 OCI 制品契约，能力包可以先完成制品构建、签名与回读校验再晋升目录投影，`opld` 同时向本机 Agent 消费者暴露经校验的 Codex Skill 目录并在执行前装配声明式 Stage 指令与默认预设；已彻底退役历史过渡层与降级回退，使发现、安装与运行真相始终对齐。

当执行、连接、观察或评估能力获得更好的实现时，OPL 可以按制品摘要更新相应部分；`opl_base` 在界面中提供只读版本投影，Full 离线安装包内的运行时 seed 仅作为匹配 commit 的公开字节加速器，不会屏蔽在线目录或私有授权更新。内部演进的自由，由此不会转化为用户的配置与维护负担。

## 受控边界，保持体验清楚

OPL Framework 保留能力包独立发布与安装的自由，同时保持运行时本身的精简与单一入口。

无论是独立无头执行、桌面工作台集成还是 Foundry 评估实验，系统都通过同一个本地 `opld` 守护进程和 Codex 原生执行载体工作，不再由不同领域派生多套平行 Runtime Host。专业研究、医学科普、基金申请、书籍写作与资本配置均作为标准 `opl.package.v2` 能力包进入生态，依靠清晰的能力声明、绑定身份与独立验收推进工作。

用户只需选择“我要完成什么工作”。稳定的核心服务与清楚的责任边界，让系统内部得以持续演进，同时产品体验始终直接、可预测。

## Framework 与 App：运行能力和产品体验各司其职

OPL Framework 负责组织和运行能力，确保任务可以可靠启动、持续、恢复和收口。One Person Lab App（以 OPL Studio 为统一 Desktop / WebUI / Docker 宿主实现）负责把这些能力变成连贯的窗口、导航、任务视图、文件工作面、进度和操作入口。

两者采用清晰的服务解耦，承担各自责任：Framework 保证本机能力、工作空间与持久运行真实可用，App 保证用户看到一套统一、安静的产品体验。运行底座和界面因此可以独立演进，同时共享同一份任务、状态和操作事实。

Framework `opld` 通过受信任的本地 JSON-RPC 承接 `app.state.get`、`app.action.execute` 与 `app.contribution.read`，提供只读软件目录聚合、安装/更新规划与声明式设置/动作投影；Studio 的 DSH/Cordis Application Host 则负责自身极薄应用壳、官方 UI 原语、插件生命周期、原生 Codex 会话与交付通道。两者严格按公开合同协作，不建立第二套插件 ABI，也不复制运行状态或凭证库。具体分工由 [Framework 架构](https://github.com/gaofeng21cn/one-person-lab/blob/main/docs/architecture.md#host-scope-boundary)、[App adapter contract](https://github.com/gaofeng21cn/one-person-lab-app/blob/main/contracts/app-shell-adapter.json) 与 [OPL App 插件界面与设置标准](https://github.com/gaofeng21cn/one-person-lab-app/blob/main/docs/product/gui/plugin-ui-and-settings-standard.md) 维护。

Mini App 延续这条边界：Framework 从已安装 Package 的能力声明中发现入口，提供当前任务上下文、进度与产物投影、共享视图及当前可用操作；Studio 提供宿主协议、主题与视口上下文；Package 的领域负责方提供业务数据、操作和质量结论。共享声明式视图、专用 MCP App 和专业应用复用同一工作身份与运行事实。视图按需调用已有操作，长任务继续使用现有阶段与执行链，业务状态和连接授权仍由原有负责方维护。

## 界面持续演进，产品体验保持连续

One Person Lab App 对外提供一套统一的任务、能力、文件、状态和操作体验。界面设计可以持续改进，App 负责定义升级时的身份、数据保留、能力和更新路径，让用户能够从已有工作继续。

首次安装、存量升级、运行基座更新与兼容插件的独立演进分别需要自己的验收证据。Framework 源码与聚合状态不能替代安装后的运行验收；支持路径和当前证据由 [App 发布合同](https://github.com/gaofeng21cn/one-person-lab-app/blob/main/contracts/app-release-channel.json) 和 [App 当前状态](https://github.com/gaofeng21cn/one-person-lab-app/blob/main/docs/status.md) 维护。

## 自进化：围绕能力持续改进

这套底座的长期价值，在于让系统能够观察自身、提出改进并在证据约束下采用更好的实现。

当执行、发现、观测、评估和连接都可以独立升级时，Foundry 就能围绕一项清楚的能力工作：保留当前版本，形成候选，执行针对性测试，在真实工作中比较效果，再由明确的负责人决定是否采用。成熟的改进只替换相应部分，其他能力保持稳定。

每次实验都保留完整的版本和组合记录，Ledger 保存证据，Foundry 提供独立比较，最终采用决定归属明确。自进化由此获得可以验证、可以回退、可以持续积累的工程基础。

自进化因此成为一条专业的改进链：提出候选、获得证据、接受评估、受控激活、保留回退。

## 可组合的能力，清楚的责任

可组合层负责运行能力之间的协作，各类事实则由真正的拥有者维护。

领域智能体决定专业成果是否合格；Workspace 和文件系统保存实际材料与产物；OPL Runway 基于本地 SQLite (`opl.db`) 保存长期执行、调度与恢复历史；Ledger 保存证据与事件；App 持有桌面/WebUI 产品和发布事实；能力包负责人维护来源、版本与能力声明；`opl-catalog` 与 `opl-release` 各自持有只读目录索引与横向发布回执。Framework 把这些事实连接起来，让每项判断都能回到正确的责任方。

这种分工让新的提供者、连接器、观察器或执行器能够进入组合，同时保持事实归属稳定。创新可以发生在局部，信任则贯穿整个系统。

## 一次升级如何发生

假设任务恢复能力出现了一个表现更好的候选版本。

在传统整体式运行器中，这次升级可能同时触碰启动逻辑、状态页、工具注册、任务恢复和发布脚本。团队需要重新验证整个系统，而且很难判断改进究竟来自哪里。

在 OPL Framework 中，候选版本先进入受控组合，沿用相同的工作阶段、文件位置和证据要求。Foundry 比较恢复成功率、证据完整性和用户可见结果。只有证据支持且对应负责人确认后，新组合才会用于后续工作。

升级前后的工作都能回答：使用了哪一版能力，组合中还有哪些能力，评估依据是什么，出现问题时回到哪里。一次局部改进因此不会变成一次全系统赌博。

## 这套设计带来的可验证预期

这套设计是否有效，应由用户可感知的运行结果和可以复查的证据判断，而不是由内部结构或技术名称判断。

- **品牌与责任一致。** 每项用户可见能力都有清楚的产品承诺和负责人，不用概念掩盖实际边界。
- **组合可以被看见。** 每次运行都能解释实际使用了哪些能力及其来源。
- **升级可以被比较。** 新能力先获得独立证据，再进入受控组合。
- **故障可以被隔离。** 能力生命周期和责任边界让问题停留在合理范围，并保留清楚的回退对象。
- **界面演进保持产品连续。** 正式产品始终使用同一套任务、文件、状态和操作来源，并接受一致的产品与发布验证。
- **责任始终归属明确。** Framework 负责组合与运行，领域质量、文件、发布和最终决定归对应责任方。

这套设计让 OPL 可以同时获得两种通常难以兼得的能力：内部持续变化，外部长期稳定。

## 结语

OPL Framework 的目标，是成为一套结构清楚、持续进化的专业能力系统。

四层生态让用户理解 Base、App、Packages 和 Cloud 的分工；能力地图让一项工作从准备、组建、推进到运营都有清楚去向；动态装配让运行能力可以组合、检查和替换；经过验证的产品组合让内部自由不会成为用户负担；Framework 与 App 让运行和界面共享同一种设计语言；Foundry 则让每项能力可以在证据约束下持续改进。

这些设计最终应体现为更稳定的工作、更清楚的进展、更容易恢复的任务，以及一个能够不断升级却不丢失责任与事实的 AI 专业平台。

了解更多：

- [One Person Lab 家族白皮书](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-whitepaper.html)
- [OPL App 白皮书](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-app-whitepaper.html)
- [OPL Agent Apps 与 MiniApp 白皮书](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-miniapp-whitepaper.html)
- [OPL Cloud 白皮书](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-cloud-whitepaper.html)
- [OPL Flow 白皮书](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-flow-whitepaper.html)
- [One Person Lab](https://github.com/gaofeng21cn/one-person-lab)
- [One Person Lab App](https://github.com/gaofeng21cn/one-person-lab-app)
- [OPL Catalog](https://github.com/gaofeng21cn/opl-catalog)
- [OPL Release](https://github.com/gaofeng21cn/opl-release)
- [OPL Cloud](https://github.com/gaofeng21cn/one-person-lab-cloud)
