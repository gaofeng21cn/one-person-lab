# Stage graph 与 AI 路由边界

Owner: `OPL Runway`
Purpose: `stage_graph_route_transition_runtime_support`
State: `active_support`
Machine boundary: 本文是 StageRun、Attempt 与跨 Stage 物化边界的人读说明。机器真相归 [`packages/runway/src/types.ts`](../../packages/runway/src/types.ts)、[`runway-runtime.ts`](../../packages/runway/src/runtime/runway-runtime.ts)、[`opl runway`](../../packages/daemon/src/cli/main.ts) CLI 与 [`packages/ledger/src/`](../../packages/ledger/src/index.ts)。

## 当前结论

Stage graph 只声明可用 stage 与 artifact handoff 范围，不是可执行状态机。语义 route owner 是当前 StageRun 的决定性执行 Attempt（producer 或独立 reviewer）。Codex 与 Antigravity 是当前支持的一等 executor；executor 根据当前 artifact、阴性结果、review finding、质量债与用户目标，产出阶段建议或路由意见。

OPL Framework 只持有 Runway 任务/阶段编排、SQLite 持久化状态（`opl.db`）、执行租约（`lease-manager.ts`）、artifact refs 与 operator projection。它不替代领域负责人执行专业判断或质量裁决。

在一个 StageRun 内，决定性 Attempt 提交结构化进度与阶段输出；当审查明确指出需要修复或回溯到其他 declared Stage 时，由 Runway 记录 findings 与质量债并触发后续 StageRun，避免在错误阶段继续空跑。hard stop 只提交 typed blocker 或 human gate（`awaiting_human`），由授权决策（`opl runway decide` / `runway.humanGate.resolve`）解阻后再推进。已有 Attempt 的 StageRun 重试时默认自动启动。需要先准备工作区时，使用 `opl runway decide … --decision retry_stage --no-auto-start`，或在 RPC 请求中传入 `auto_start: false`，StageRun 进入 `queued` 等待显式启动。

## Durable invocation 与持久化执行

Runway 将 Task、StageRun、Attempt、Schedule 与租约保存在状态目录的 SQLite `opl.db` 中，不依赖外置队列数据库。守护进程重启或恢复时，通过租约检查和状态对账恢复可继续的任务；等待人工决定（`awaiting_human`）的阶段保留挂起状态，直到人工决策落盘。

Daemon Runway 将已产出的 Attempt 文件副本保存到状态目录下的 `runway/attempt-artifacts`。`opl ledger verify` 根据 `attempt_artifact_ref` 校验对应副本，让多个 Attempt 可以复用同一个 workspace 路径。副本校验失败时以 `attempt_artifact` 为 `basis`。副本根目录或文件缺失时报告 `missing`，摘要不一致时报告 `hash_mismatch`。只有 workspace 路径的历史条目及外部条目继续校验该路径。保存失败时，正常结束和重启对账都将 Attempt 记为 `failed`，并以 `ARTIFACT_SNAPSHOT_FAILED` 进入人工处理。

工作区自动发现按排序后的广度优先顺序扫描。基线默认最多计算 20,000 个文件的摘要，可以用正整数 `OPL_RUNWAY_SNAPSHOT_MAX_FILES` 调整。收尾和恢复继续检查预算之外的文件，根据修改时间捕获 Attempt 期间产生或更新的产物，并在超出预算时发出 `workspace_snapshot_truncated` 警告。多个并发写任务共享同一 `workspace_root` 时，可通过 `artifact_domain`（`runway.task.create`、`runway.stage.start` 或 `opl runway start --artifact-domain`）声明工作区内相对写域路径前缀，将基线扫描、变更归因与重启恢复严格限制在各自目录或文件范围内；对于未显式声明而由目录扫描发现的文件，若收尾拷贝期间被并发任务改写或删除，发出 `workspace_artifact_concurrent_write_skipped` 警告并跳过该外部并发文件，显式汇报的 `artifact_refs` 与副本存储不可写仍严格以 `ARTIFACT_SNAPSHOT_FAILED` 失败停机。

下游评审阶段声明 `role: "reviewer"` 时，Runway 绑定最近一次成功的上游生产或修复尝试。同阶段独立评审也可通过 `complete_stage_status: "awaiting_review"` 和 `reviewed_attempt_id` 指定对象。声明 `review_write_domain` 后，评审在临时副本中执行，只将写域内的结果带回工作区。越界写入触发 `REVIEWER_MUTATED_UPSTREAM_ARTIFACT`，丢弃副本并保留原稿和作者的并行编辑。

领域智能体根据任务目标选择清单中的 `execution_tracks`，通过 `runway.task.create` 的 `execution_track` 或 `opl runway start --track <trackId>` 传入。只需部分阶段时可直接传 `stages`。声明需要交付物的生产和修复阶段没有产物或可用的现有成果证明时，Runway 生成诊断并以 `zero_deliverable_output` 请求处理。审稿明确通过且没有未决质量问题时才记录 `domain_accepted`。

执行器可在阶段结果或 `<opl_stage_outcome>` 中返回 `route_back`。调度器按清单补齐缺失的前置阶段，在同一事务里重排目标及其后续阶段，并保留此前执行记录。默认返修预算为三轮，可通过 `max_route_back_rounds` 调整。中断恢复采用相同的退修与验收逻辑。

Python 能力处理器由 `ContributionDispatcher` 与执行器环境注入内置 `sdks/python-client/src` 到 `PYTHONPATH`，保留已有环境配置与显式路径；缺失所需依赖时返回可诊断错误，不隐式改写用户全局环境。

## Progress-first 与合法硬停

- 任意可读 artifact、部分草稿、失败尝试、阴性结果或已物化的 diagnostic 都是下一 stage 的合法输入。
- 质量债只能关闭 `accepted`、`ready`、`publication`、`export` 或 `promotion` 声明，不能在无安全风险时阻断下游审阅与修复流转。
- 只有以下边界可阻断推进：selected executor 不可用；权限、凭据、安全或 authority 边界；wrong-target identity/currentness 不匹配；不可逆外部动作；明确 human/owner decision；或多次诊断尝试仍零可消费产物。

这些硬停保护执行安全与身份一致性，不评价内容质量，也不替代领域验收。

## 当前机器入口

- [`packages/runway/src/types.ts`](../../packages/runway/src/types.ts)
- [`packages/runway/src/runtime/runway-runtime.ts`](../../packages/runway/src/runtime/runway-runtime.ts)
- [`packages/runway/src/runtime/lease-manager.ts`](../../packages/runway/src/runtime/lease-manager.ts)
- [`packages/runway/src/store/sqlite-store.ts`](../../packages/runway/src/store/sqlite-store.ts)
- [`packages/runway/src/store/capability-call-receipts.ts`](../../packages/runway/src/store/capability-call-receipts.ts)
- [`packages/ledger/src/store.ts`](../../packages/ledger/src/store.ts)
