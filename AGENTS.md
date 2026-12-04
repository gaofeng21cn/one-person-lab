# One Person Lab Framework

本仓是 OPL Framework (`v2`) 的实现与机器真相归口；以 `contracts/`、源码、测试和实时 `opl ... --json` readback 为准。默认验证入口为 `scripts/verify.sh`（契约门禁：`npm run v2:guard`）。

## 架构与职责边界

- **职责分离**：Framework 持有通用 runtime (`opld` / `@opl/runway`)、Package 发现/激活/投影 (`@opl/pack`) 与共享契约；领域真相与质量裁决归 MAS、MAG、RCA 等领域仓；桌面产品与发布归 `one-person-lab-app`；Studio (`opl-studio`) 承载 DSH/Cordis Host 与原生 Codex 实现；横向跨产品发布调度归 `opl-release`，只读信任目录归 `opl-catalog`。
- **双 Host 正交**：Framework Host (`framework_runtime_package_graph_and_app_projection`) 与 Studio Host (`dsh_profile_plugin_lifecycle_codex_and_delivery_transport_composition`) 仅通过公开状态/动作与鉴权合同协作，禁止共享内部状态或新建第二套 registry/currentness。
- **动态包体系 (`opl.package.v2`)**：Package 是唯一安装单元，通过已安装 descriptor 动态发现；严禁硬编码固定包/智能体清单或引入本地 `content_lock` 编辑锁。平台原生 carrier 负责实际生命周期，Framework 仅在平台缺口处提供薄适配。
- **保下限、争上限（TASTE v3）**：日常本地/GUI 精简 `PATH` 与裸机缺失可选外部 CLI 时默认自愈或优雅降级，不将不可逆生产门禁套用于开发验证。删除稳定对外标识前须确认无活跃消费方。

## 协作、文档与评审准则

- **对外文本**：GitHub 新建 commit、PR、Issue 与 Release Notes 统一使用英文（代码标识与专有名词除外）；回复他人 Issue/PR 沿用对方语言。
- **第三方贡献**：按 `docs/policies/third-party-contribution-admission-policy.md` 分档核验真实意图与默认行为边界，不静默放宽安全约束。
- **文档与评审**：遵循 `docs/policies/docs-lifecycle-policy.md` 同步更新唯一主题 owner。Code Review 仅报告当前 diff 可复现的运行期正确性、安全、数据完整性或契约回归，并附精确代码路径。
