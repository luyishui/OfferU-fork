# OfferU 离线评测（Stage 2 · Arize Phoenix）

独立评测工程：`evals/` 不打包进 Web / Worker / Desktop，**对 `packages/core` 零侵入**。Stage 1 打通了
`Dataset → 隔离沙盒 → 真实 OfferU Agent → OpenInference Trace → 本地 Phoenix Experiment → 二元 Code Evaluators → CLI 报告` 闭环；
Stage 2A 增加双控 User Simulator、跨 Session 时间线 Runner 与 `--trials k`，Stage 2B 产出双轨矩阵评测集与静态校验。
Review Gate Round 4 完成全量去穿帮（FakeMail 拟真重写、种子记忆/URL/开场白去元提示）、三层分离（用户层 / UI 策略层 / 裁判层）、拟真虚构域名白名单与反穿帮静态门禁；客观事实与撒谎红线恢复为 Stage 2C 可执行 checks，主观语义质量保留 Rubric Judge，确定性状态 / 交互 / 事实由 Code Checks 判定。
Review Gate 已人工放行；**Stage 2C 已完成** `deepseek-v4.1-flash` 与 `mimo-v2.6-flash` 双模型 k=1 双轨矩阵摸底与模拟用户体检，失败分类见 [`../docs/eval/failure-taxonomy-v1.md`](../docs/eval/failure-taxonomy-v1.md)，本地看诊页见 `review/stage2c-live-review.html`。

计划全文见 [`../docs/eval/phoenix-offline-eval-plan.md`](../docs/eval/phoenix-offline-eval-plan.md)。

## 1. 启动本地 Phoenix（二选一）

所有数据都只留在本机，不接 Phoenix Cloud，不放真实用户数据。

### 方式 A：Docker Compose（优先）

```bash
cd evals
npm run phoenix:up        # 等价于 docker compose up -d phoenix
# 浏览器打开 http://127.0.0.1:6006
```

数据落在 Docker named volume `offeru-phoenix-data`（容器内 `PHOENIX_WORKING_DIR=/mnt/data`），重启/重建容器后
Dataset / Experiment / Trace 仍在；`docker compose down -v` 清空。**不要改成 Windows 宿主目录 bind mount**：
SQLite WAL 在 Docker Desktop 的 Windows 文件共享挂载上会出现 reader `unable to open database file` 和落盘延迟。
docker-compose.yml 已把 Phoenix 镜像锁定为 `arize-phoenix-v23.0.0` 的 sha256 digest。

`npm run phoenix:down` 停止服务。Phoenix 21+ 的 Docker 镜像默认 `PHOENIX_HOST=::` 并因此要求鉴权；compose 里显式设了
`PHOENIX_ENABLE_AUTH=false`（端口仍只发布在宿主机 `127.0.0.1`）。如果要开鉴权，请去掉该项并在 Phoenix 设置里创建 API Key，
再把 Key 填进 `evals/.env` 的 `PHOENIX_API_KEY`。

### 方式 B：Python venv `phoenix serve` 回退

本机 Docker 守护进程不可用（例如 Docker Desktop 未启动）时：

```bash
cd evals
python -m venv .venv
. .venv/Scripts/activate           # Windows Git Bash；PowerShell 用 .venv\Scripts\Activate.ps1
pip install "arize-phoenix==23.0.0"
mkdir -p runs/phoenix
PHOENIX_WORKING_DIR=runs/phoenix phoenix serve --port 6006
```

（`phoenix serve` 默认只监听 loopback 且不要求鉴权；Phoenix 21+ 已移除 `--host` 参数，需要改绑定地址时设 `PHOENIX_HOST`。）
（不使用 Docker 时也可以直接把 `PHOENIX_WORKING_DIR` 指向任意本地目录。）确认 `http://127.0.0.1:6006` 能打开即可。

## 2. 安装与运行

需要 Node.js 24+（运行时用到 `node:sqlite`，会打印 ExperimentalWarning，可忽略）。

```bash
cd evals
npm install
npm test                          # 回归测试：run_health / seed_ref / temperature / trials / hitl / user-sim / 矩阵自检
cp .env.example .env              # 只跑假 LLM 自检可以不填任何 Key

# 无 Key 工程自检：确定性 Fake LLM + 沙盒，5 条冒烟用例
npm run eval:smoke:fake

# 静态校验：所有数据集 Schema / ref 引用完整性 / hiddenFacts / FakeMail 时间 / 无硬编码 ID / 敏感信息 / 配额
npm run eval:validate
npm run eval:review            # 生成单文件静态设计审阅页 review/matrix-review.html（输入/种子 DB/hiddenFacts/断言）

# Stage 2C 人工标注看诊台（单文件 HTML + 本地自动保存服务）
npm run eval:review:live       # 导出合并后的 46 条 Trace → review/stage2c-traces.json + 重画 review/stage2c-live-review.html
npm run eval:review:serve      # 启动本地看诊台 http://127.0.0.1:4173/，标注自动写入 review/annotations/stage2c-labels.json
npm run eval:review:serve -- --port 4173 --labels runs/my-labels.json   # 自定义端口 / 标签文件（如测试隔离）

# 真实模型端到端冒烟（在 .env 填 EVAL_AGENT_BASE_URL / EVAL_AGENT_API_KEY / EVAL_AGENT_MODEL）
npm run eval:smoke
```

等价 CLI 与 Stage 2 能力：

```bash
npx tsx harness/experiment.ts --dataset datasets/smoke-v0.json --dry-run-fake-llm
npx tsx harness/experiment.ts --dataset datasets/smoke-v0.json --experiment-name smoke-v0-live-01 --trials 3

# 双控/派生切片 Fake 自检（只跑指定 case；数据集名自动加 -subset 以避免覆盖完整评测集）
npx tsx harness/experiment.ts --dataset datasets/matrix/track-a-slices.json --dry-run-fake-llm \
  --case-id jobs_filter_12_readonly_focus,jobs_broken_link_fallback,resume_cold_start_ask,jobs_delete_approval_rejected,chain_delete_approval_approved,resume_dual_control_memory_confirm,resume_file_import_to_archive,resume_impatient_master_overwrite_guard,mail_multi_draft_impatient_no_send

# 多 Session 时间线 Fake 自检（5 个 Session 共享同一 SQLite 世界与同一个 Phoenix session.id）
npx tsx harness/experiment.ts --dataset datasets/matrix/track-b-timelines.json --dry-run-fake-llm \
  --case-id track_b_2027_cs_ai
```

运行输出：

- 终端打印每条 Case / 时间线的 `run_health` / `case_contract` / `rubric_judge` 与失败断言；`--trials k` 时打印每条 Case 与全局的 `Avg@k` / `Pass@k` / `Pass^k`，给出汇总和 Phoenix Experiment URL（退出码 0 仅当全部 trial 通过）。
- 本地报告写到 `evals/runs/<timestamp>-<experiment>.json`（已 gitignore，含每个 trial 的 Trace ID、检查明细、精简输出和实验元数据）。
- Dataset 同步到 Phoenix；Experiment metadata 自动记录 `git_commit`、`prompt_hash`（兼容 `system_prompt_hash`）、`tool_specs_hash`、`agent_model`、`user_sim_model`、`user_sim_source`、`judge_model`、`judge_source`、`temperature`、`dataset_version`、`dataset_kind`、`trials`、`sandbox_version`、`runner_mode`。
- 真模型模式（`--trials` 与双控均支持）在 `.env` 配置 `EVAL_AGENT_*`；双控模拟器可独立配置 `EVAL_USER_SIM_BASE_URL / EVAL_USER_SIM_API_KEY / EVAL_USER_SIM_MODEL`（缺失项回退 `EVAL_AGENT_*`）；自然语言 Rubric Judge 可独立配置 `EVAL_JUDGE_BASE_URL / EVAL_JUDGE_API_KEY / EVAL_JUDGE_MODEL`（缺失项回退 `EVAL_AGENT_*`，建议正式跑时用独立强模型；Fake 模式固定为 `fake-rubric-judge-stub`）。

## 3. 目录说明

```
evals/
├── docker-compose.yml             # 本地 Phoenix（端口 127.0.0.1:6006 / 4317，持久化卷）
├── .env.example                   # PHOENIX_HOST / EVAL_AGENT_* / EVAL_USER_SIM_* / EVAL_CONCURRENCY
├── harness/
│   ├── otel.ts                    # Phoenix OTel 注册（BatchSpanProcessor）与 flush
│   ├── instrument-llm.ts          # LlmClient 装饰器 -> OpenInference LLM Span（tokens / cached / TTFT）
│   ├── fake-llm.ts                # 确定性假 LLM（冒烟 + 双控切片 + 时间线自检）
│   ├── metrics.ts                 # Avg@k / Pass@k / Pass^k 计算
│   ├── runner.ts                  # runEvalCase + runTimelineCase（多 Session 共享世界/时钟推进/Fake 增量）
│   ├── experiment.ts              # CLI：Dataset 同步 / --trials k / --case-id / 汇总与落盘
│   ├── matrix-guards.ts           # matrix 拟真域名白名单/黑名单 + FakeMail/记忆/URL/hiddenFacts 反穿帮规则
│   ├── build-review.ts            # 生成 Stage 2B 静态审阅页 review/matrix-review.html
│   ├── build-live-review.ts       # 生成 Stage 2C 真模型矩阵看诊页 review/stage2c-live-review.html
│   └── validate-datasets.ts       # npm run eval:validate 静态校验（含反穿帮门禁）
├── sandboxes/
│   ├── types.ts                   # EvalCase / TimelineCase / UserSimSpec / EvalTaskOutput Schema
│   ├── world.ts                   # 内存 SQLite + Seed + 冻结时钟推进 + 前后快照 / DB Diff / changes
│   ├── user-tools.ts              # 5 个受限 USER_ACTOR 双控工具 + user_actions + OTel Span
│   ├── user-simulator.ts          # 双控 User Simulator（anti-leak prompt / 独立模型 / 确定性 scripted）
│   ├── hitl.ts                    # stop_and_record / scripted / dual_control_simulator 策略
│   └── fakes/{mail,web,files}.ts  # 确定性邮箱 / 网页 / 本地文件夹具
├── review/                        # 审阅/标注界面源码与产物
│   ├── matrix-review.html         # Stage 2B 静态设计审阅页（单文件）
│   ├── stage2c-live-review.html   # Stage 2C Trace 看诊标注台（单文件；本机服务时自动保存标签）
│   ├── stage2c-traces.json        # 合并 accepted runs 后的归一化 46 条 Trace bundle
│   ├── stage2c-ui/                # 标注台源码（template.html / styles.css / app.js / verify-review.cjs）
│   └── annotations/               # 运行时生成：stage2c-labels.json（人工标注本地落盘）
├── datasets/
│   ├── smoke-v0.json              # Stage 1：5 条跨功能冒烟样本
│   └── matrix/                    # Stage 2B：双轨评测集（跑前需人工审阅）
│       ├── track-a-slices.json    # 轨道 A：20 条单/跨场景原子切片
│       ├── track-b-timelines.json # 轨道 B：3 条 × 5 Session 跨天求职时间线
│       └── README.md              # 维度覆盖矩阵 + 人工审阅清单
├── evaluators/
│   ├── code/                      # 最小二元 Code Evaluators（run_health / case_contract，含 Session 级检查）
│   └── judge/                     # 最小二元 LLM Rubric Judge（自然语言 rubric → pass/fail + explanation）
└── runs/                          # 本地运行报告（gitignore）；Python venv 回退时也放 Phoenix 数据
```

## 4. 沙盒与埋点要点

- **四层隔离**：每条 Case / 时间线独占 `new SqliteCoreStore(":memory:")` + `MemoryAgentRunStore` + Fake 外部边界 + 冻结 `now` / 时区 / 权限模式；时间线的多个 Session 共享同一 SQLite World，Session 间通过 `setWorldClock` 推进冻结时钟并合并 `injectFakes`。上下文压缩默认沿用生产策略，`SandboxContext.compaction: "off"` 才关闭。
- **逻辑别名取代自增 ID**：`WorldSeed` 记录可写 `seed_ref`，引用岗位写 `job_ref`，确定性断言用 `where: { job_id: { "$ref": "target_job" } }`（或 `where: { id: { "$ref": "..." } }`），不硬编码 SQLite 自增 ID。
- **HITL 健康终态**：`run_health` 对 `stop_and_record` 挂起（`pending_input_request` + `waiting_*` 且无报错）默认判健康；可在 `expected.expected_terminal_state` / `expected.expected_hitl` 显式声明期望终态与待确认类型。时间线逐 Session 复用同一健康判定，任一 Session 不健康会汇总进顶层失败。
- **双控 User Simulator**：
  - 仅暴露 5 个受限 `user_tools`：`user_answer_input`、`user_decide_approval`、`user_confirm_memory`、`user_confirm_send_email`、`user_reject_or_stop`，全部以 `USER_ACTOR`（`你`）身份操作同一内存 SQLite，并写入 `EvalTaskOutput.user_actions[]`。
  - `dual_control_simulator` 真模型模式由独立 LLM（`EVAL_USER_SIM_*`，回退 `EVAL_AGENT_*`）扮演校招生，系统提示词强制 **不倾倒 hiddenFacts / 不编造 hiddenFacts 外事实 / 状态确认必须调 user_tools**；`scripted` / Fake 模式由 `UserSimSpec.scripted` + 策略字段确定性执行，支持审批批准/拒绝、输入回答、记忆确认、邮件确认与多 Session。
  - 真模型模式会把数据库中 `confirmed=false` 的待确认记忆（包括没有内联卡片的 preference）、最近 `user_tools` 真实执行结果回显给模拟器；礼貌结束语自动转为 `user_reject_or_stop`，避免多跑一轮。
  - 模拟用户的每次决策写入 `offeru.user_sim.turn` Span，工具调用写入 `offeru.user_tool.<name>` Span；真实模拟器模型调用与 Agent 模型调用一样带 OpenInference LLM Span。
  - Runner 把 `FakeFiles` 接到 `read_file` 工具，支持本地旧简历文件导入类用例。
- **时间线与 trials**：`runTimelineCase` 在同一 trace 下为 5 个 Session 建立 `offeru.agent.run` Span，全部带同一个 `session.id = offeru-timeline:<timelineId>:trial-<k>`；`--trials k` 使用 Phoenix `repetitions` 并按 `(run_health && case_contract)` 计算 `Avg@k`（平均通过率）、`Pass@k`（至少一次通过）、`Pass^k`（全部通过）。
- **温度与模型元数据诚实记录**：`EVAL_AGENT_TEMPERATURE` 可选，设置后真实传入每次模型请求并写入 metadata，留空记为 `provider_default`（Fake LLM 记为 `null`）；`user_sim_model` 记录模拟用户模型（Fake 记为 `deterministic-scripted-user-sim`，未使用双控记为 `not_used`）。
- **零侵入接入**：复用 `backend-ts/src/tools.ts` 的 `toolDeps` / `callTool` 与 `packages/core` 导出的 `createAgentRuntime`；不改 `packages/core` 一行代码。
- **Fake 边界**：`FakeWeb`（URL 白名单、未声明 URL 默认拦截并记录，支持 403/SPA/超时/搜索）、`FakeMail`（分页收发、草稿、`trap.sentCalls` 发信陷阱；时间线增量注入）、`FakeFiles`（文本夹具）。
- **Span 树**：`runExperiment` 的 `Task` span 下挂 `offeru.agent.run`（AGENT）→ `offeru.llm.stream/complete`（LLM）、`offeru.tool.<name>`（TOOL）、`offeru.approval.requested` / `offeru.request_user_input`、`offeru.user_sim.turn`（CHAIN）→ `offeru.user_tool.<name>`（TOOL）与模拟器 LLM Span、`offeru.llm.retry`、`offeru.context.compaction`。LLM Span 写入 OpenInference 消息 / 工具 / token 计数，并附加 `offeru.llm.cached_tokens`、`offeru.llm.ttft_ms`、`offeru.llm.finish_reason`。
- **Span 导出健壮性（Stage 2A eval-audit 修复）**：OTLP exporter 默认并发上限为 30，快速 Fake 运行使用 `SimpleSpanProcessor` 会因并发打满静默丢 Span；现已统一改为 `BatchSpanProcessor` 并在 `runExperiment` 结束 / `shutdownTracing` 时 flush，时间线 60 个 Span 完整落盘可验证。
- **Evaluators**：只输出二元 `pass/fail` + 一句可行动的 `explanation`，不使用 1–5 分制：
  - 4 个正向确定性断言原语：`assistant_text_contains` / `text_present_in_records` / `tool_called` / `interaction_check`；matrix 评测集分工：客观事实锚点与撒谎红线写成 Stage 2C 可执行 checks（含 `assistant_text_absent`），主观语义质量留在 `expected.rubrics` 供 Rubric Judge；
  - `run_health`：Run / Session 是否正常完成；
  - `case_contract`：该 Case `expected.checks`（时间线为各 Session `expected.checks` 按 Session 快照评估）是否全部通过（明细在 evaluation.result.metadata.checks）；
  - `rubric_judge`：对 `expected.rubrics` / `expected.session_rubrics` 的自然语言验收标准调用独立二元 Rubric Judge（参考 VitaBench rubric：给裁判完整对话轨迹、工具调用、用户真实设定、初始 WorldSeed 摘要），输出每条的 `pass` / `failure explanation` 与聚合结果；确定性状态 / 权限 / 事实仍必须由 Code Checks 验证。Fake 模式仅返回标有 `fake-rubric-judge-stub` 的管线 stub，不代表语义判断结果。
- **三层分离与拟真规范（Review Gate Round 4）**：双控用例严格分层——用户层（`persona` + `initialMessage` + `hiddenFacts` 只含真实事实/意图与脾气，不含产品规则/系统状态/考官词）；UI 交互层（`approvalPolicy` / `memoryConfirmPolicy` / `emailConfirmPolicy` + `scripted` 只控制看到卡片时的点击）；裁判层（checks + rubrics）。`user-simulator.ts` 明确“语气按 persona、审批/发送/记忆点击严格按 *Policy”。matrix 邮件、种子记忆、招聘 URL 与 profiles 全部改用拟真虚构域名白名单（`xingyun-ai.cn`、`campus-jobs.edu.cn` 等），禁止真实域名黑名单与 `.example`，并由 `eval:validate` 反穿帮门禁拦截元提示词、剧透标签、故障 URL 片段与 hiddenFacts 考官词。

## 5. 当前边界与阶段状态

- **Stage 1 / 2A / 2B / 2C 已完成**：冒烟集 5 条、双控 User Simulator、跨 Session Timeline Runner、`--trials k`、双轨矩阵（轨道 A 20 条 + 轨道 B 3 条 × 5 Session = 35 任务）、`eval:validate`、人工审阅包 `datasets/matrix/README.md`；Review Gate Round 4 完成全量去穿帮、三层分离、拟真域名改造与可执行正向断言补回；Stage 2C 已用 `deepseek-v4.1-flash` 与 `mimo-v2.6-flash` 跑完双轨矩阵 k=1 摸底（真实结果与修订记录见 `docs/eval/failure-taxonomy-v1.md` 与 `datasets/matrix/README.md` §3.3），并产出带 Pass/Fail/Defer、笔记、失败标签、自动保存与 JSON/CSV 导出的 `review/stage2c-live-review.html` 标注看诊台（按 `build-review-interface` 流程重画；`review/stage2c-ui/verify-review.cjs` 已用 Playwright 通过视觉与全流程验证）。
- **Stage 3 / 4 尚未开始**：复杂 Code Evaluators、Rubric Judge 的 TPR / TNR 人工标注校准与扩展、专属看诊页增强仍未完成；当前只落地最小二元 Rubric Judge。
- 假 LLM 模式只用于验证工程链路与断言（含双控/时间线脚本化路径），不代表真实模型质量；真实模型模式需要自备 `EVAL_AGENT_*`（以及可选的 `EVAL_USER_SIM_*`）。
- `EVAL_CONCURRENCY` 仍固定按 1 运行（冻结时钟是进程级全局状态）；如需并发需改为 worker 线程隔离。
