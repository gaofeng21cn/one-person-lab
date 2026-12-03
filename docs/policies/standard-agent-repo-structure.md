# OPL 智能体仓库结构

按实际执行入口选结构。Tier 2 领域和个人智能体默认使用 **Minimal Profile**。只有同一套阶段流程确需跨宿主编译、托管和接力时，才采用 **Declarative Stage Pack**。

## Minimal Profile

仓库提供一个可发现的 `SKILL.md`、Skill 实际调用的运行脚本，以及一条能验证主要任务的命令或测试。脚本和所需知识可随 Skill 共置。直接通过宿主的 Skill 发现机制、CLI 或 MCP 运行，先验证真实业务入口。

默认零 `contracts/*.json`、零 owner receipt、零 authority handler。需要通过 OPL 分发时，在包根目录添加 `opl-package.json`，声明 v2 包身份和实际提供的 Skill、CLI 或 MCP。轻量 Agent 可以仅声明 Skill。`provides.agent.stages_ref` 和 `authority_entrypoint` 由阶段托管功能按需使用。

## Declarative Stage Pack

适用于有多个实际调用宿主、需要共享 Stage 定义和托管执行的复杂平台级智能体。领域仓维护阶段语义、提示、知识、专业能力及领域质量判断。Framework 从同一份声明编译和托管接口与执行投影。

- `agent/primary_skill/SKILL.md` 持有默认 Skill 入口，`agent/stages/manifest.json` 持有供宿主消费的阶段图。阶段引用实际提示、Skill、工具、知识和必要的质量规则。
- `contracts/` 只声明真实消费者需要的编译输入、动作、产物或权限边界。按使用的编译或托管接口提供对应文件，例如 `pack_compiler_input.json` 或 `action_catalog.json`。只有真实的宿主交接依赖领域授权证据时才声明 `owner_receipt_contract.json`。
- Runtime 实现领域特有操作，由 Framework 负责通用调度和执行状态。用真实 hosted caller 验证声明、引用和执行路径。

OMA 根据目标和执行方式选择结构。已有 Declarative Stage Pack 继续通过当前编译和托管入口运行。知识来源、权限和写回遵循[知识来源与记忆政策](./knowledge-source-and-memory-policy.md)。源路径、执行授权、包身份与发布完整性按各自实际入口校验。
