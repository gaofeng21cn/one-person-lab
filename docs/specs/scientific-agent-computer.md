# OPL Scientific Computer 规范（`opl.scientific_computer.v1`）

Owner: `One Person Lab Framework`
Purpose: `cross_agent_scientific_execution_and_display_contract`
State: `contract_and_stage2_landed`（`one-person-lab` Stage 1 PR `#667` `db57adbeb`、Stage 2 PR `#668` `d2af777a8` 及跨仓 Stage 2：`opl-flow` `#177`、`med-scholar-skills` `#35`、`med-autoscience` `#78` 已合入各自 `main`；下一阶段聚焦双架构 OCI 镜像发布、`:18945` 网关上线与真实队列端到端联调）
Machine boundary: 本文是跨标准智能体的人读契约规范；机器真相归 [scientific-agent-computer.v1.schema.json](../../contracts/opl-framework/scientific-agent-computer.v1.schema.json)（验证测试见 [scientific-agent-computer-contract.test.ts](../../packages/core/tests/scientific-agent-computer-contract.test.ts)）、各仓源码、`opl-fleet` CLI 实现与真实执行 receipt。执行基座不签医学结论、商业判断、质量 verdict 或出版/提交授权。

本文定义面向多标准智能体共享复用的 **OPL Scientific Computer**（`opl.scientific_computer.v1`）统一执行与渲染基座契约，适用于 `MAS`（医学研究）、`MAG`（基金申请）、`SlideForge`（演示文稿）、`BookForge`（书籍排版）与 `CapitalCompass`（金融研究）等需要确定性数据分析、批量探索与出版级图表生成的领域智能体。

跨仓实现分工：
- 执行隔离与网关能力令牌由 `opl-flow`（`docs/fleet-sandbox-and-gateway-ssot.md`）承载；
- 领域执行器、`panel_data.v1` 脱敏校验与 `execution.receipt.json` 扩展由消费仓（如 `med-autoscience` 的 `docs/runtime/scientific_computer_execution_ssot.md`）承载；
- 分层只读科学镜像规范与 0-Token 几何布局审计由能力包（如 `med-scholar-skills` 的 `docs/scientific-display-container-and-geometry-audit-ssot.md`）承载。

## 已落地 vs 待落地

| 能力面 | 当前状态 | 说明 |
| --- | --- | --- |
| `opl.scientific_computer.v1` 机器契约与验证 | 已落地（`one-person-lab` PR `#668`） | `contracts/opl-framework/scientific-agent-computer.v1.schema.json` 与 `packages/core/tests/scientific-agent-computer-contract.test.ts` 已落地，覆盖分层工作区、Early Cutoff、`panel_data.v1`、`CodemodeSummary`、`geometry_audit.v1`、`ExecutionReceiptExtension` 与 `AuthorityBoundary` |
| 分级执行隔离与 `:18945` 能力令牌网关 | 已落地（`opl-flow` PR `#177`） | `opl-fleet run`（`--isolation native|sandbox|microvm`、`--network none|gateway-only|full`、`--mount-ro`、`--mount-rw`、`--profile`、`--cap-allow`、`--cap-max-requests`）、进程组与容器标签强回收、`:18945` `oplcap_<64-hex>` 令牌签发/撤销/剥离代注与 `POST /v1/batch/route` 已落地 |
| 领域执行器、Early Cutoff、Codemode 与收据扩展 | 已落地（`med-autoscience` PR `#78` 及收尾修复） | `scientific_computer.py`、`research_codemode.py`、`env_runner.py`（含 `--backend sandbox` 挂载/能力令牌参数透传与 `isolation_mode` 回执对齐）及合成队列测试已落地 |
| `geometry_audit.v1` 0-Token 审计器与 3 层科学 Dockerfile | 已落地（`med-scholar-skills` PR `#35` 及收尾修复） | 纯标准库 `geometry_audit.py`（`geometry_audit.v1`）、`renderer_dependency_profile.json`、`build_layout_sidecar()` 与 `docker/opl-sci-{core,biomed,slides}.Dockerfile`（含 Debian 12 Bookworm `libtiff6` 依赖修正）已落地 |
| `opl-sci-{core,biomed,slides}` 双架构镜像构建与推送 | 待落地（下一阶段） | 需通过 `docker buildx` 构建推送 `linux/amd64` + `linux/arm64` 镜像并锁定不可变 digest，供 `opl-fleet run --profile` 直接拉取运行 |
| 镜像内精确几何渲染与光栅化增强 | 待落地（下一阶段） | 需在已发布镜像内验证 PyMuPDF 72 dpi 光栅化、`fontconfig` 精确文本包围盒度量与完整容器无网渲染回归 |
| 本机 `:18945` `opl-fleet-core` 网关上线与远端巡检 | 待落地（下一阶段） | 需完成本机 `:18945` 网关上线部署（含可选 `--gateway-bridge-listen`）、远端节点 `sandbox`/`microvm` 分发及 `reconcile` 按 `org.opl.expires_at` 巡检清理孤儿容器 |
| `MAS` 真实队列端到端实测与跨智能体推广 | 待落地（下一阶段） | 需基于真实研究队列（非仅合成数据）端到端实测 `opl-sci-biomed` 无网渲染与 `fleet_burst` + `oplcap_<hex>` 网关链路，并按序推广至 `MAG`、`SlideForge`、`BookForge` 与 `CapitalCompass` |

## 1. State-First 分层工作区目录契约

每个任务执行单元必须显式绑定以下四层逻辑挂载点，严禁把原始数据、派生表、图形成品与临时文件混写到同一目录：

| 容器/沙箱逻辑路径 | 挂载权限 | 归属内容 | 生命周期与约束 |
| --- | --- | --- | --- |
| `/data/raw` | 严格 `:ro` | 原始研究数据、外部行情/文献快照、只读参考库 | 仅 **Analysis** 与受控 **Research Codemode** 可挂载；**Display** 阶段禁止挂载 |
| `/work/derived/<analysis_hash>/` | Analysis `:rw` / Display `:ro` | 分析中间产物、`analysis_manifest.json`、脱敏图表输入 `panel_data.json`（`panel_data.v1`） | 按内容哈希不可变寻址；命中缓存直接复用 |
| `/work/figures/` | Display `:rw` | 渲染产物（`PDF` / `SVG` / `PNG`）、`layout_sidecar.json`、`geometry_audit.json` 与可复现渲染脚本 | 改动视觉样式仅重写入此目录，不触碰 `/work/derived/` |
| `/work/scratch/` | `:rw` | 单次尝试的临时解压、中间缓存与调试日志 | 非权威表面，任务结束或超时后可安全清理 |

Workspace-First 最小挂载红线：
- 调用方仅允许把当前任务对应的 `<raw_host_dir>`、`<derived_host_dir>`、`<figures_host_dir>` 与 `<scratch_host_dir>` 显式传入挂载参数；
- 严禁挂载用户主目录、`~/.ssh`、`~/.config`、系统钥匙串或无关业务工作区；
- 跨任务不得共享可写的 `/work/scratch/`，所有产物定位仍遵循 [Shared Runtime Contract](./shared-runtime-contract.md#workspace-physical-identity) 的物理谱系校验边界。

## 2. Analysis / Display 两阶段硬解耦与 Early Cutoff

Scientific Computer 将计算与展示强制拆分为两个独立执行边界：

```text
[/data/raw :ro]
      |
      v
[Stage A: Analysis]  --计算统计/聚合 + PHI 脱敏校验-->  [/work/derived/<analysis_hash>/panel_data.json]
                                                                    |
                                                        (Early Cutoff 缓存边界)
                                                        仅挂载 derived :ro，不挂 /data/raw
                                                                    v
                                                            [Stage B: Display]  --渲染-->  [/work/figures/{PDF,SVG,PNG,layout_sidecar.json}]
                                                                    ^                               |
                                                                    |---- (0-Token 修复建议) -------+
                                                                    |                     [geometry_audit.v1]
```

### 2.1 硬解耦安全与隐私不变量

1. **PHI 与明细数据零流入 Display**：包含患者明细、个人身份字段或受限行级记录的 `/data/raw` 只在 Analysis 阶段只读挂载。Display 渲染脚本、排版模板与画图 LLM 上下文仅能读取通过脱敏校验的 `panel_data.json`（`panel_data.v1`）。
2. **数据与样式独立变更**：调整配色、字号、图例位置、坐标轴标签、标题换行或输出版式时，只允许触发 Display 重跑；统计模型、队列筛选与摘要数值保持字节不变。
3. **无静默降级**：若 `panel_data.json` 缺失、摘要不匹配或脱敏状态不为 `verified_deidentified` / `synthetic`，Display 必须拒绝启动（fail closed），不得回退读取 `/data/raw`。

### 2.2 Early Cutoff 缓存键

Analysis 阶段输出路径与缓存命中判定采用确定性三元组 SHA-256：

```text
analysis_hash = sha256(canonical_json({
  "raw_inputs_sha256": "sha256:<hex>",
  "script_sha256": "sha256:<hex>",
  "profile_sha256": "sha256:<hex>"
}))
```

- `raw_inputs_sha256`：有序输入文件清单（相对路径 + 字节 SHA-256）的规范 JSON 摘要；
- `script_sha256`：Analysis 入口脚本及其锁定本地模块树摘要；
- `profile_sha256`：执行镜像/环境依赖 Profile（含 `renderer_dependency_profile.json` 或锁定 `uv`/`renv` 快照）摘要。

命中已校验的 `/work/derived/<analysis_hash>/panel_data.json` 时，跳过 Analysis 并标记 `analysis_cache_hit: true`；三元组任一变化均产生新 `<analysis_hash>` 并标记 `analysis_cache_hit: false`，历史版本目录不被就地覆盖。

## 3. 三级可插拔执行后端

领域任务通过统一后端抽象选择运行时；所有后端均产出自描述执行 receipt，并保留同一工作区路径契约：

| 后端标识 | 适用场景 | 核心机制与生命周期 | 网络与隔离默认值 |
| --- | --- | --- | --- |
| `kernel` | 交互式快速迭代、小中规模探索、`Research Codemode` 聚合探测 | 预热常驻 Python / R 内核池；`600s`（10 分钟）空闲自动回收；每次执行使用独立隔离命名空间（重置 `env`、`options`、工作目录、随机种子、图形设备、搜索路径与全局绑定），严禁跨任务变量残留 | 本机隔离执行，禁止隐式联网拉包；敏感任务按需升级 `sandbox` |
| `sandbox` | 确定性统计复现、正式 Display 渲染、只读交付构建 | 调用 `opl-fleet run` 启动无网只读容器镜像（见 §3.1），严格最小挂载 `/data/raw:ro` 与 `/work/*:rw`（Display 阶段仅挂 `derived:ro` 与 `figures:rw`） | `--isolation sandbox --network none`，镜像内禁止运行时安装包 |
| `fleet_burst` | 大内存、多核并行、GPU 训练/推理、大批次图表渲染 | 透明溢出至 OPL Fleet `:18945` 算力网关（Tier 1 局域网 GPU/CPU 池）、Tier 2 HPC 调度器或 Tier 3 Colab/云端突发节点 | 按需 `--network gateway-only` + 短时 `oplcap_<hex>` 能力令牌；未脱敏 PHI 严禁溢出至外部云端 Tier 3 |

### 3.1 `sandbox` 标准调用契约（对齐 `opl-flow`）

`sandbox` 后端统一通过 `opl-fleet run` 启动，禁止各领域 Agent 自建私有 Docker 包装器：

```bash
# Stage A: Analysis（只读原始数据 + 可写派生与 scratch）
opl-fleet run \
  --isolation sandbox \
  --network none \
  --profile <profile_id|image> \
  --mount-ro <host_raw_dir>:/data/raw \
  --mount-rw <host_derived_dir>:/work/derived/<analysis_hash> \
  --mount-rw <host_scratch_dir>:/work/scratch \
  -- <analysis_cmd>

# Stage B: Display（严禁挂载 /data/raw，derived 改为只读）
opl-fleet run \
  --isolation sandbox \
  --network none \
  --profile <profile_id|image> \
  --mount-ro <host_derived_dir>:/work/derived/<analysis_hash> \
  --mount-rw <host_figures_dir>:/work/figures \
  --mount-rw <host_scratch_dir>:/work/scratch \
  -- <display_cmd>
```

CLI 标志与默认后端探测优先级与 `opl-flow` 保持严格一致：
- 支持 `--isolation native|sandbox|microvm`（默认 `native` 向后兼容）、`--network none|gateway-only|full`、`--mount-ro <host>:<dst>`、`--mount-rw <host>:<dst>`、`--profile <id|image>`、`--cap-allow <cap1,cap2>`、`--cap-max-requests <N>`；
- 自动探测顺序：macOS 优先 Apple `container` CLI，其次 OrbStack/Docker（`--rm --read-only --cap-drop=ALL --pids-limit 256 --security-opt no-new-privileges`）；Linux 优先 OpenSandbox / rootless container；
- 如需经 `:18945` 网关访问受控模型/外部能力（例如 `fleet_burst` 场景），使用 `--network gateway-only` 并由回环管理端经 `POST /v1/tokens/issue` 签发短时作用域令牌 `oplcap_<hex>`（通过 `X-Opl-Cap-Token` 或 `Authorization: Bearer oplcap_...` 携带，严禁向沙箱注入真实主密钥）；多能力路由预检统一经 `POST /v1/batch/route`；任务结束后可由 `POST /v1/tokens/revoke` 回收。

### 3.2 分层只读镜像 Profile 映射

跨智能体复用三层双架构（`linux/arm64` + `linux/amd64`）只读科学镜像，详规由 `med-scholar-skills` 维护：

| 镜像 Profile | 继承关系 | 主要消费方 | 典型依赖与策略 |
| --- | --- | --- | --- |
| `opl-sci-core` | 基础层 | 全部标准智能体 | 锁定 Python 科学栈、基础 R（`jsonlite` / `ggplot2` / `ggsci` / `grid`）、出版级中英文字体、几何审计器 |
| `opl-sci-biomed` | 继承 `opl-sci-core` | `MAS` / `MAG` | 生物医学全量依赖（对齐 `renderer_dependency_profile.json` 全部 R/Bioc/GitHub 专包） |
| `opl-sci-slides` | 继承 `opl-sci-core` | `SlideForge` / `BookForge` / `CapitalCompass` | 幻灯片、书籍与研报排版工具链、矢量/PDF 合成器与完整中英字体 |

所有镜像均强制 `network_access_during_render: false` 与 `package_install_during_render_allowed: false`。

## 4. Research Codemode 批量探索契约

为避免 LLM 在数据探索阶段进行高延迟、高 Token 消耗的逐行工具调用或将原始行级数据泄露进上下文，Scientific Computer 定义 **Research Codemode**：

1. **受控单脚本提交**：Agent 提交单个只读探索脚本（Python 或 R），在 `kernel`（默认）或 `sandbox --network none` 后端一次性对 `/data/raw` 或 `/work/derived/<analysis_hash>/` 执行聚合、缺失率统计、分布摘要、相关性筛查与异常值探测。
2. **有界 JSON 摘要输出**：脚本必须向约定摘要通道输出有界 JSON（建议默认上限：`max_bytes <= 65536`、`max_rows_preview <= 20`、`max_categories_per_col <= 30`），超出上限时确定性截断并置位 `truncated: true` 与 `dropped_fields[]`。
3. **默认脱敏与零原始明细泄漏**：返回摘要须应用最小单元格计数抑制（如 `min_cell_count`），禁止输出直接标识符、自由文本病历/笔记或未经聚合的个体记录；违反脱敏规则时阻断返回并返回结构化 `blocked_reasons[]`。
4. **超时与只读保证**：单次探索必须绑定硬超时与内存上限；`/data/raw` 保持严格 `:ro`，进程组超时强回收。

## 5. 0-Token 几何布局审计闭环契约

所有正式图形产出必须经由确定性、零 LLM Token 的几何布局审计（`geometry_audit.v1`）生成结构化检查报告：

1. **输入表面**：渲染产物 `SVG` / `PDF` / `PNG` 与布局元数据 `layout_sidecar.json`（含 `device`、`layout_boxes`、`panel_boxes`、`guide_boxes` 与可选文字包围盒）。
2. **核心检测项**：文本 bbox 重叠面积与比例、画布/裁切区域越界、考虑变换矩阵后的最小物理字号（`>= 6pt`）、空白/单色崩溃检测以及非有限/倒置几何框检查。
3. **有界自修复闭环**：当 `geometry_audit.v1` 状态为 `fail` 时，审计器输出结构化 `suggested_fix[]`（动作、目标元素、建议参数与原因）。编排器仅将修复建议回灌 **Display 阶段** 执行局部重绘（建议上限 `max_auto_repair_rounds = 2`），绝不重跑 Analysis 阶段；超限或仍含 `fail` 时交由独立视觉审阅与人类门控处理。
4. **无越权声明**：`geometry_audit.v1` 报告固定携带 `authority: false`、`publication_ready: false`、`can_create_typed_blocker: false`；通过 0-Token 几何检查不代表图表已通过科学事实核验或出版验收。

## 6. 跨标准智能体复用与 Authority 边界

| 消费方 | 复用内容 | 领域保留的 Authority（基座不得代签） |
| --- | --- | --- |
| `MAS`（医学研究） | `/data/raw`–`/work/*` 分层、`panel_data.v1`、`sandbox`、`Research Codemode`、`opl-sci-biomed`、`geometry_audit.v1` | 临床研究结论、PHI 政策阈值、论文质量判定、医学 owner receipt、投稿/出版授权 |
| `MAG`（基金申请） | `kernel` / `sandbox` 统计与预实验图表、Early Cutoff、`opl-sci-biomed` | 科学假说价值、可资助性评估、申报书验收与提交授权 |
| `SlideForge`（演示文稿） | Display 阶段解耦、`opl-sci-slides`、`geometry_audit.v1` | 叙事逻辑、品牌视觉验收、最终对外发布授权 |
| `BookForge`（书籍排版） | 批量 `sandbox` 渲染、Early Cutoff 缓存、中英出版字体与几何审计 | 章节编辑、校对定稿、出版许可 |
| `CapitalCompass`（金融研究） | `Research Codemode` 聚合探测、`fleet_burst` 回测计算、`opl-sci-core` / `opl-sci-slides` | 投研结论、风险评级、合规审批与投资建议授权 |

**硬性禁止声明**：OPL Framework 与 Scientific Computer 执行基座不得因 `analysis_cache_hit: true`、`exit_code: 0`、`geometry_audit.status: "pass"` 或镜像校验通过而签发领域真理、医学结论、投资建议、质量 verdict、human gate 解除或出版/提交授权。具体运行时与账本边界继续遵循 [Shared Runtime Contract](./shared-runtime-contract.md) 与 [硬约束](../invariants.md)。

## 7. 下一阶段联调与上线基线

在 `opl.scientific_computer.v1` 契约及四仓 Stage 2 代码合入 `main` 后，下一阶段以端到端真实队列上线验证为唯一主线，按以下三项依次收敛：

1. **双架构科学镜像构建与渲染校验（`med-scholar-skills`）**：完成 `opl-sci-{core,biomed,slides}` 的 `linux/amd64` + `linux/arm64` 多架构 `docker buildx` 构建推送与 digest 锁定，并在容器内验证 PyMuPDF 72 dpi 光栅化与 `fontconfig` 精确文本框度量。
2. **算力与能力令牌网关部署（`opl-flow`）**：完成本机 `:18945` `opl-fleet-core` 网关上线部署（按需启用 `--gateway-bridge-listen`）、远端隔离节点 `sandbox`/`microvm` 分发，以及 `reconcile` 按 `org.opl.expires_at` 自动清扫孤儿容器。
3. **真实研究队列端到端联调（`med-autoscience` 及后续领域智能体）**：以真实研究队列验证「Analysis（`panel_data.v1` + Early Cutoff）→ 无网 `opl-sci-biomed` Display 容器渲染 → `geometry_audit.v1` 有界自修复」及「`fleet_burst` + `oplcap_<hex>`」全链路运行，随后逐步复用至 `MAG`、`SlideForge`、`BookForge` 与 `CapitalCompass`。
