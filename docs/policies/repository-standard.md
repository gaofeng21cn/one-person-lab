# OPL 统一仓库工程与品牌规范（`opl_repo_standard.v1`）

本文定义 `gaofeng21cn` 自研活跃仓库在视觉品牌、受众导向双语文档、许可证合规、AI 编码边界、安全披露与持续集成上的统一基线。具体仓库盘点清单（含私有主权与内部运维仓库映射）由受信维护环境中的 `contracts/repository-standard-registry.json` 持有，不在公开仓库枚举私有资产。已归档历史仓库（`archived`）与保持上游历史的第三方 Fork 镜像不适用本规范的视觉改写要求。

## 一、按实际面向群体区分首选语言（双轨双语制）

除 GitHub 个人主页仓库（`gaofeng21cn`，采用单页英文全景索引）外，所有活跃项目仓库必须同时提供**完整对等的中英双语顶层自述文档**，并在首屏图标下方通过 `<p align="center">` 居中互链。**主文档 `README.md` 的语言严格依据项目实际面向的核心用户群体确定**，杜绝一刀切：

| 语言轨道 | 文件命名约定 | 首屏切换栏格式 | 适用仓库类别与目标受众 |
| --- | --- | --- | --- |
| **`en-primary`（英文首选）** | `README.md`（英文）+ `README.zh-CN.md`（简体中文） | `<strong>English</strong> \| <a href="./README.zh-CN.md">简体中文</a>`（中文页反之） | 面向全球开源开发者、跨平台桌面/云端基础设施、AI Agent 运行时协议（MCP / OIDC / HPKE）、通用研发工具及国际学术（SCI 科研、英文基金与出版物）的框架与产品。 |
| **`zh-primary`（中文首选）** | `README.md`（简体中文）+ `README.en.md`（英文） | `<a href="./README.en.md">English</a> \| <strong>中文</strong>`（英文页反之） | 面向国内医院临床查房与内网系统、中文医学科普短视频与国内创作者平台（如小红书）、国内双骨干网络/运营商随身硬件、微信读书/国服应用生态及实验室日常中文运维的产品与工具。 |
| **`en-single`（个人主页）** | `README.md`（英文） | 免语言切换栏 | 仅限 GitHub 个人主页展示仓（`gaofeng21cn`）。 |

## 二、Liquid Glass 专属图标与零溢出架构图规范

所有活跃项目仓库（不含个人主页仓）共享统一的 Apple HIG *Liquid Glass* 浅色（瓷白冰透态）与深色（黑曜蓝宝石态）自适应视觉资产，禁止使用手绘线框、带黑边不透明白底图或未压缩巨型位图：

1. **专属四层 Z 轴光学产品图标（`OPL-LIQUID-GLASS-ICON-SPEC` v1.1）**
   - 由 `GlassEngine.swift` 统一渲染 `1024×1024` 32-bit RGBA `.png` 母版（`824×824` 连续曲率底板 + 三段式轨道环 + 3 点钟暖琥珀圆环节点 + `R_safe <= 214px` 专属折射前景组），保存在 `assets/branding/<slug>-logo.png` 与 `<slug>-logo-dark.png`。
   - 同步派生 `264×264` Retina `.webp`（`assets/branding/<slug>-logo.webp` 与 `<slug>-logo-dark.webp`，单张约 `9–12 KB`）。
   - README 首屏统一采用 `<picture>` 自适应嵌入，锁定 `width="132" decoding="async"`。
2. **Zero-Overflow v1.2 双态架构总览示意图（`OPL-LIQUID-GLASS-DIAGRAM-SPEC` v1.0）**
   - 由 `LiquidGlassDiagramEngine` 从声明式拓扑编译 `1280×756` 逻辑画布（左上角内嵌该项目专属玻璃图标），必须通过 Playwright Chromium `getBBox()` 零溢出门禁（`0 ERRORS, 0 TIGHT margins`）。
   - 同步落盘 `1680px` 宽 Retina `.webp`（`assets/branding/<slug>-overview.webp` 与 `-dark.webp`）及调色板优化 `.png` 母版。
   - README 首屏简介下方统一采用 `<picture>` 嵌入，锁定 `width="100%" decoding="async" loading="lazy"`，且全仓 Markdown 本地图片引用必须 **100% 零断链**。

## 三、SPDX 许可证徽章识别与归属规范

1. **标准未改写 `LICENSE` + 独立 `NOTICE`**：
   - 自研公开仓库默认采用 `Apache-2.0`（特定受上游路由器/内核生态约束的项目保留 `GPL`，轻量独立脚本保留既有 `MIT`）。
   - 为确保 GitHub `licensee` 引擎 100% 自动识别并在仓库侧边栏点亮官方 **`Apache-2.0` SPDX 徽章**，`LICENSE` 文件须保持 Apache 官方标准原文（保留末尾 `APPENDIX` 中的 `Copyright [yyyy] [name of copyright owner]` 模板缩进原样），将具体版权年份与署名独立写入同级 `NOTICE` 文件。
2. **全仓覆盖**：所有公开仓与私有自研仓均须包含顶层 `LICENSE` 文件，消除无许可证裸奔状态。

## 四、AI 智能体边界、安全策略与零隐私泄露门禁

1. **`AGENTS.md`（全项目仓必配）**：声明仓库核心职责、目录与配置文件边界、禁止硬编码或触碰的红线，以及最小本地验证命令，并遵循[第三方贡献准入政策](./third-party-contribution-admission-policy.md)。
2. **`SECURITY.md`（全公开项目仓必配）**：声明安全边界、凭据仓外存储原则，以及通过 GitHub Security Advisories 私密上报漏洞的路径，确保 GitHub Security 标签页处于激活态。
3. **零隐私泄露与 CI 验证（全公开项目仓必配）**：
   - 每个公开项目仓均须具备 `.github/workflows/` 自动化验证工作流。
   - 严禁在公开代码、测试夹具或文档中混入本机绝对个人路径（`/Users/<user>/`）、真实内网与源站 IP、云平台账号/账单 ID 或密钥材料（统一使用 RFC 2606 `*.example.com` / `*.example.test` 与 RFC 5737 文档示例网段，并可通过 `opl-release` 共享扫描脚本校验）。

## 五、可发现性与生态索引同步

1. **GitHub 元数据**：所有公开仓库须配置简洁准确的仓库 `Description` 与 `5–12` 个标准化 `Topics`。
2. **生态登记同步**：新拆分或晋升的旗舰公开仓库须同步更新 `gaofeng21cn` 个人主页矩阵与私有实例 `operations/registry.json` 中的 `upstream_repository` / `source_owner` 指针。
3. **自动化巡检**：由 `repo-steward` 的 `audit-standard` 命令进行零 LLM Token 确定性核验，所有活跃自研仓库保持 `violations = 0`。
