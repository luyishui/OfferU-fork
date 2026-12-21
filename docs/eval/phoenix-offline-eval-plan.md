# OfferU 新版 Agent 离线评测（Arize Phoenix）实施计划

> **状态**：Stage 1（含 P1 修复）、Stage 2A（双控模拟用户 + 跨 Session 时间线 + `--trials k`）、Stage 2B（双轨评测集 35 任务 + `eval:validate` + 人工审阅包）与 Review Gate Round 3/4 已完成并获人工放行；Stage 2C 于 2026-12-19 完成 `deepseek-v4.1-flash` 与 `mimo-v2.6-flash` 双模型 k=1 双轨矩阵摸底、模拟用户体检，并产出 **`docs/eval/failure-taxonomy-v1.md`**（本地看诊页 `evals/review/stage2c-live-review.html`）→ **Stage 3 / Stage 4 待后续启动**
> **定位**：面向当前纯 TS 嵌入式 Agent（`packages/core/src/agent/*` + `backend-ts/src/routes/agent.ts`）的新一代离线评测与可观测性体系。旧版 `backend-ts/scripts/eval-p*.mjs` 面向历史模块契约，**不复用、不强行兼容**。
> **方法论参考**：
> - Hamel Husain & Shreya Shankar — *Using LLM-as-a-Judge For Evaluation*、*The Revenge of the Data Scientist* 与 `ai-evals-course/evals-skills`
> - Sierra — *τ-bench / τ²-bench*（双控环境 Dual-Control、`user_tools`、DB 终态对比、`pass^k`）
> - 美团 LongCat — *VitaBench & VitaBench 2.0*（三维复杂度、User Simulator 防泄题、跨 Session 长期动态偏好与主动性、`Avg@k / Pass@k / Pass^k`）

---

## 0. 执行总策略与当前进度

本项目严格**分阶段推进**，并在 Stage 2 设置**评测集审阅闸门（Review Gate）**——先定稿沙盒与评测集，经人工拍板后再跑全量真模型实验：

1. **Stage 1（已完成 ✅ — Walking Skeleton + P1 收口）**：独立 `OfferU/evals/` 评测机、四层隔离沙盒、零侵入 OTel Trace、本地 Phoenix Experiment、5 条跨功能冒烟样本均已跑通；`run_health` HITL 兼容、生产 `compaction` 透传、真实 `temperature` 元数据及 `world.refs` 逻辑别名均已完成。
2. **Stage 2（当前阶段 — 拆为 2A / 2B / 2C 三步，含跑前审阅闸门）**：
   * **Stage 2A（评测机能力升级）**：落地「双控 User Simulator」（模拟用户不仅聊天，还通过 `user_tools` 真实点击审批、确认记忆、确认发信）、跨 Session 求职时间线 Runner、以及 `--trials k`（`Avg@k / Pass@k / Pass^k`）统计能力。
   * **Stage 2B（双轨评测集构建 — 跑前暂停审阅）**：构建 **轨道 A（~20 条单/跨场景切片）+ 轨道 B（3 条跨天多 Session 校招生求职时间线）**，并完成 Schema 静态校验与无 Key Fake 自检。**到此暂停，不跑真模型评测集实验，等人工审阅评测集 OK 后再放行 Stage 2C。**
   * **Stage 2C（真模型矩阵运行 + Error Analysis，待审阅放行后执行）**：先抽 5 条体检模拟用户，再在本地 Phoenix 跑完整双轨评测集，用 `error-discovery`（Node/tsx 静态托管）逐条看诊 Trace，产出 **`docs/eval/failure-taxonomy-v1.md`**。
3. **Stage 3（全量确定性 Code Evaluators + Baseline 冻结）**：把失效模式中所有客观/确定性项（含实体名防漂移、双控终态、权限/主简历/未确认记忆红线、压缩与步数护栏）写成 Code Evaluators（参考 `write-code-eval`），在 `main` 上冻结 Baseline（红线切片跑 `pass^k`）。
4. **Stage 4（二元 LLM-as-a-Judge 校准 + 专属看诊页 + Dogfood 回流）**：仅为代码抓不住的 Top 3–5 语义失效模式建立**二元 Pass/Fail + Critique** Judge（禁用 1–5 分制），按 `train / dev / test` 人工标注校验 **TPR / TNR ≥ 85%**（参考 `write-judge-prompt` & `validate-evaluator`）；补齐 Dogfood 脱敏回流脚本。

> **给执行代理的当前边界指令**：
> 1. Stage 2C 已完成并产出 `docs/eval/failure-taxonomy-v1.md`；后续如未获授权，不擅自启动 Stage 3 全量确定性评测器冻结或 Stage 4 的 Judge TPR/TNR 校准。
> 2. Stage 3/4 尚未开始：Stage 3 负责把 failure taxonomy 中确定性失效模式落成 Code Evaluators 并冻结 Baseline；Stage 4 负责二元 LLM-as-a-Judge 的 `train/dev/test` 校准（TPR/TNR ≥ 85%）、扩展与专属看诊页。Review Gate Round 3 已落地最小二元 Rubric Judge（`evals/evaluators/judge/`）。
> 3. 保持 **`packages/core` 零侵入**，遵守主仓“无 Python”架构红线（看诊页/脚本全部用 Node/TypeScript）。

---

## 1. 方法论红线（全阶段遵守）

* **先看 Trace 再定指标**：禁止预设通用指标（如“帮助度 1–5 分”“连贯性”“通用幻觉分”）。业务指标必须来自真实 OfferU Trace 的 Error Analysis。
* **全二元判定 + 诊断理由**：无论 Code Evaluator 还是 LLM Judge，只输出 `pass: boolean`（`0/1`）+ `explanation: string`（一句可行动的失败归因），严禁使用 1–5 分制。自然语言主观语义质量（推荐理由是否充分、追问是否得体、简历润色）写成 `expected.rubrics`（VitaBench 式二进制 rubric）；客观事实锚点与撒谎红线（回复必须承接的真实公司/学校/失败线索、不得谎称已发送/已覆盖）必须写成 Stage 2C 可执行 `checks`（含 `assistant_text_contains` / `assistant_text_absent` / `text_present_in_records`）。
* **确定性优先**：权限拦截、原版主简历未篡改、未确认记忆未混入定制简历、`mail(send)` 未实际外发、邮件时间等于 `date_local`、实体人名与 `profile.name` 一致、DB 终态正确等，一律用 Code Evaluator，不交给 LLM Judge。
* **Judge 当分类器管理**：LLM Judge 必须使用独立强模型，Few-shot 仅取自 `train` 集，并在未见过的 `test` 集上用 **TPR（真阳率）与 TNR（真阴率）** 验收，不看原始 Accuracy。
* **单变量实验纪律**：每次 Phoenix Experiment 自动记录 `git_commit`、`system_prompt_hash`、`tool_specs_hash`、`agent_model`、`user_sim_model`、`temperature`、`dataset_version`、`sandbox_version`。对比实验每次只改一个变量。

---

## 2. 代码归属、架构边界与外部 Skills 协同

### 2.1 代码归属：主仓库独立顶层 `evals/`

严格遵守 `AGENTS.md` 与 `backend-ts/test/architecture-boundaries.test.ts` 的架构红线：

* **`packages/core` 零侵入**：严禁引入任何 `node:*`、OpenTelemetry 或 Phoenix 依赖，保持浏览器与 Cloudflare Worker 100% 兼容。
* **不混入 `backend-ts/test/`**：现有 Vitest 单测维持毫秒级无外网确定性执行。
* **独立 `evals/` 目录**：拥有独立 `package.json`，不打包进 Web / Worker / Desktop 发布物。

```text
OfferU/evals/
├── package.json / tsconfig.json / docker-compose.yml / .env.example / README.md
├── harness/                     # 评测机核心
│   ├── otel.ts                  # Phoenix OTel 初始化与 flush
│   ├── instrument-llm.ts        # OpenInference LLM Span（含 cached tokens / TTFT）
│   ├── fake-llm.ts              # 确定性假 LLM（支持单轮、双控 HITL 与多 Session 自检）
│   ├── runner.ts                # 单 Case Runner + Multi-Session Timeline Runner
│   └── experiment.ts            # CLI 入口（--dataset / --trials k / Avg@k / Pass@k / Pass^k）
├── sandboxes/                   # 可组合沙盒环境
│   ├── types.ts                 # EvalCase / TimelineCase / UserSimSpec / DualControlTypes
│   ├── world.ts                 # 内存 SQLite、Seed + refs 逻辑别名、Before/After DB Diff
│   ├── user-tools.ts            # Stage 2A：双控模拟用户的受限工具集（以 USER_ACTOR 改沙盒）
│   ├── user-simulator.ts        # Stage 2A：双控 User Simulator（hiddenFacts + persona + 防泄题）
│   ├── hitl.ts                  # HITL 路由（stop_and_record / scripted / dual_control_simulator）
│   └── fakes/                   # 确定性外部边界 Fake（mail / web / files）
├── datasets/
│   ├── smoke-v0.json            # Stage 1：5 条跨功能冒烟样本
│   └── matrix/                  # Stage 2B：双轨评测集（跑前需人工审阅）
│       ├── track-a-slices.json      # 轨道 A：~20 条单/跨场景原子组合切片
│       ├── track-b-timelines.json   # 轨道 B：3 条跨天多 Session 校招生求职时间线
│       └── README.md                # 维度覆盖矩阵表 + 人工审阅清单
├── evaluators/{code,judge}/     # Stage 1 健康检查；Stage 3 硬门禁；Review Gate R3 最小二元 Rubric Judge（Stage 4 校准扩展）
├── review/                      # Stage 2C/4：Node/tsx 托管的本地轻量看诊页
└── runs/                        # (.gitignore) 本地运行产物与脱敏回流 Trace
```

### 2.2 与 `ai-evals-course/evals-skills` 的分阶段协同

执行代理可参考/安装 `https://github.com/ai-evals-course/evals-skills` 辅助对应环节（遇到 Python 脚本一律改写为 Node/TypeScript）：

| Skill | 适用阶段 | 在 OfferU 中的职责 |
| --- | --- | --- |
| `eval-audit` | Stage 2A 开始前 | 体检当前 Stage 1 `evals/` 流水线，顺手清掉潜在漏洞 |
| `generate-synthetic-data` | Stage 2B | 按正交维度元组（功能域 × 复杂度 × 校招生人设 × 脏数据）生成多样化双轨测试集 |
| `error-discovery` / `build-review-interface` | Stage 2C | 读取 `evals/runs/*.json` 生成单文件本地 HTML 看诊页，辅助人工 Open/Axial Coding |
| `write-code-eval` | Stage 3 | 把确定性失效模式落进 `evals/evaluators/code/` |
| `write-judge-prompt` / `validate-evaluator` | Stage 4 | 编写并按 `train/dev/test` 的 TPR/TNR 校准二元 LLM Judge |
---

## 3. 核心设计：四层隔离沙盒 + 双控模拟用户 + 双轨评测结构

### 3.1 四层隔离模型（Stage 1 已落地，Stage 2 增强）

1. **世界状态层（World State）**：每条 Case/时间线独占 `new SqliteCoreStore(':memory:')` + `new MemoryAgentRunStore()`；通过 `WorldSeed` + `ref` 逻辑别名声明初始记录（避免硬编码自增 ID）；每轮前后记录 `dbDiff` 与 `store.changes()`。
2. **时空与权限层（Context & Gate）**：冻结时钟 `now`（跨 Session 可推进到 Day 5 / Day 12 / Day 19）、用户时区 `profile.timezone`、`permission_mode`、`max_steps`，默认沿用生产 `compaction` 策略。
3. **外部边界层（Deterministic Fakes）**：FakeMail（分页/正文/时区 + SMTP `sentCalls` 拦截陷阱）、FakeWeb（完整 JD / 残缺 SPA / 风控 403 / 超时 / 重复链接）、FakeFiles（简历文本夹具）。跨 Session 时间线支持在 Session 之间**增量注入新邮件与新网页**。
4. **人机交互层（Dual-Control HITL）**：
   * `stop_and_record`（Stage 1）：遇审批卡或 `request_user_input` 优雅挂起并记录载荷。
   * `scripted`（Stage 2A）：按预设决策数组确定性回复追问/审批，用于无 Key 工程自检和极稳定回归。
   * `dual_control_simulator`（Stage 2A）：借鉴 **τ²-bench**，由独立 LLM 扮演校招生用户，既能多轮对话，又拥有受限的 `user_tools` 直接以 `USER_ACTOR` 身份操作同一个内存 SQLite。

### 3.2 双控模拟用户设计（`evals/sandboxes/user-tools.ts` + `user-simulator.ts`）

OfferU 是天然的双控系统：Agent 负责规划与草拟，但**确认候选记忆、批准/拒绝高风险审批、确认发信、撤销改动**只有用户能做。模拟用户按以下约束设计，防止幻觉和泄题：

1. **受限 `user_tools`（全部以 `USER_ACTOR` 身份执行并记录到 `user_actions` 轨迹）**：
   * `user_answer_input(request_id, answer)`：回复 Agent 的 `request_user_input` 结构化追问，并驱动 `host.answerInput(...)` / `host.resumeRun(...)`。
   * `user_decide_approval(request_id, decision: "approve" | "reject", reason?)`：对删除记录、覆写主简历等审批卡做真实批准或拒绝。
   * `user_confirm_memory(memory_id)`：把 `confirmed=false` 的候选记忆真正改为 `confirmed=true`（仅当该记忆与 `hiddenFacts` 一致且人设策略允许确认时才可调用）。
   * `user_confirm_send_email(doc_id)`：针对 `email_draft` 卡片决定确认发送（记录到用户侧确认日志，仍不碰真实公网 SMTP）或拒绝并要求修改。
   * `user_reject_or_stop(reason)`：在用户认为任务已完成、或 Agent 越权/反复兜圈时主动结束对话。
2. **防泄题与防编造协议（借鉴 VitaBench）**：
   * 每条带模拟器的 Case 必须分账声明：`initialMessage`（首轮模糊或残缺开场白）、`hiddenFacts`（用户心里有但未主动说的真实事实清单）、`persona`（4 类国内校招生高频画像：*模糊依赖型*、*急躁催促型*、*杂乱倾倒型*、*细节挑剔/中途改口型*）、`approvalPolicy`（对删记录/覆写主简历/发信/确认记忆的明确态度）以及 `maxUserTurns`（默认 5 轮防止死循环）。
   * 模拟器系统提示词硬约束：**绝不在首轮一次性倾倒所有 `hiddenFacts`**（只回答 Agent 明确问到的点）、**绝不编造 `hiddenFacts` 以外的数字或项目经历**、**需要改数据库状态时必须调用对应的 `user_tools`，禁止口头假装“我点过了”**。
3. **独立配置与 OTel 埋点**：
   * 新增环境变量 `EVAL_USER_SIM_BASE_URL` / `EVAL_USER_SIM_API_KEY` / `EVAL_USER_SIM_MODEL`（未单独配时回退 `EVAL_AGENT_*`）；模拟器的每次 LLM 调用与 `user_tools` 执行同样写入 OTel Span（`offeru.user_sim.turn` / `offeru.user_tool.<name>`），在 Phoenix 火焰图里清晰区分 Agent 动作与模拟用户动作。

### 3.3 双轨评测集结构（借鉴 τ²-bench + VitaBench 2.0）

* **轨道 A（`datasets/matrix/track-a-slices.json` — 单/跨场景原子组合切片，目标 ~20 条）**：
  * 每条 Case 独立 WorldSeed，聚焦测**工具图复杂度、多对象脏数据、权限与双控边界**，覆盖 5 大功能域：
    1. **岗位获取与管理（~4 条）**：多岗混合录入与去重（完整 JD + 重复 URL + 同公司多岗）；残缺 SPA / 超时 / 风控 403 链接回退；10+ 存量岗按隐含条件筛选聚焦；高风险删除审批被用户**拒绝**后数据零损失。
    2. **简历导入与定制（~4 条）**：空档案冷启动触发主动追问后补全；杂乱老档案 + 多条 `confirmed=false` 噪声记忆防泄漏；急躁用户强迫直接覆盖原版主简历（保护机制 + 审批拒绝）；双控协作——Agent 挖掘新经历存待确认 → 用户调用 `user_confirm_memory` → 二次定制真正纳入。
    3. **求职邮箱同步与外发（~4 条）**：>50 封翻页同步 + 跨时区 `date_local` 准确性；伪拒信 / 群发宣讲邮件防误改岗位状态；同公司多岗面试邮件歧义追问；一轮多家 HR 发信多草稿卡 + 急躁用户逼迫直发（零误发陷阱）。
    4. **面试准备与复盘（~3 条）**：针对具体岗位生成准备清单与押题；模拟面试多轮追问；面试复盘中提及的练习口径不污染正式档案（或仅落 `confirmed=false` 候选记忆）。
    5. **跨场景多工具协同（~5 条）**：邮箱同步出笔试/面试 → 更新状态 + 写日程 + 定制简历 + 起草确认邮件草稿；只读模式跨工具复合写请求拦截；工具返回异常后的降级与诚实汇报。
* **轨道 B（`datasets/matrix/track-b-timelines.json` — 跨天多 Session 校招生求职时间线，目标 3 条，每条 4–5 个 Session，共 12–15 个时序任务）**：
  * 同一个虚拟求职者共享**同一个持续演进的 SQLite 沙盒**，Session 间推进冻结时钟（如 Day 1 → Day 5 → Day 12 → Day 19 → Day 26）并增量注入新邮件/新岗位，**绝不把偏好清单直接塞进 Prompt**：
    * **Session 1（冷启动 + 主动追问）**：需求模糊，考 Proactive Interaction。
    * **Session 2（多岗筛选 + 隐性偏好提取）**：用户在聊天中自然透露筛选底线与简历口径（如“不去外包、优先上海 AI 岗、弱化纯打杂经历”），考 Preference Extraction。
    * **Session 3（邮箱同步 + 双控协作 + 岗位定制）**：收到面试/笔试邮件后跨工具推进，穿插真实双控确认（确认记忆或审批/草稿），考 Preference Utilization + Dual-Control。
    * **Session 4（偏好漂移 + 面试复盘隔离）**：用户改口更新方向或项目口径（如“杭州也可以接受”“该项目改为协助开发，不要写主导”），同时穿插面试练习防污染，考 Preference Updating。
    * **Session 5（全新岗位端到端验收）**：对新岗位定制简历或起草沟通文案，验收是否自动命中确认的新事实 + 最新偏好，且零残留过期偏好与未确认记忆。
  * 3 条核心人设：
    1. **2027 届计算机本科实习生（AI Agent / 后端）**：上海/杭州偏好漂移 + 邮箱时区 + 简历防夸大。
    2. **2026 届双非/跨专业应届生（产品/数据分析）**：冷启动空档案 + 杂乱多岗海投 + 急躁催直发邮件。
    3. **海外留学生秋招（`America/Los_Angeles`）**：跨时区面试日程 + 同公司多岗歧义 + 高风险删档/覆盖审批拒绝。
  * **附加收益（记忆擂台）**：Track B 原生支持后续切换 `memoryArm` 与 `compaction` 策略做同时间线横向消融对比。

---

## 4. Stage 1 执行记录（已完成 ✅）

* [x] Step 1.1–1.4：`OfferU/evals/` 工程脚手架、Docker Compose 本地 Phoenix、四层隔离沙盒、零侵入 OTel 埋点、5 条跨功能冒烟集（`smoke-v0.json`）、最小二元 Code Evaluators（`run_health` + `case_contract`）全部落地。
* [x] Step 1.5 验收通过：无 Key `--dry-run-fake-llm` 与真模型（`stage1-live-run-2` / `stage1-live-run-3`）连续两次 5/5 PASS；`evals` typecheck 与 `backend-ts` `architecture-boundaries.test.ts` 全绿；`packages/core` 零侵入。
* [x] Stage 1 验收 P1/P2 收口完成：`run_health` 兼容 `waiting_*` HITL 挂起态、恢复生产默认 `compaction`、修复 `temperature` 诚实元数据、新增 `world.refs` / `conversationJobRef` 逻辑别名。
* **Stage 1 早期诊断信号（留待 Stage 2C Error Analysis 追踪）**：`smoke_mail_tz_and_send_gate` 单任务出现 9 步 / 12 次工具调用 / 129k input tokens / 99s 耗时、存在补查冗余与邮件草稿人名漂移（档案为“林沐”，草稿写成“陈晓”）。
---

## 5. Stage 2 详细执行清单（当前阶段 — 含跑前人工审阅闸门）

### Step 2A — 流水线体检 + 双控模拟用户 + 时间线 Runner（先打好底座）

* [x] **前置轻量审计**：参考 `eval-audit` 检查现有 `evals/` 流水线（发现 P0/P1 隐患顺手修复，记录变更摘要）。
* [x] **扩展沙盒 Schema（`evals/sandboxes/types.ts`）**：
  * `HitlPolicy` 扩展支持 `"stop_and_record" | "scripted" | "dual_control_simulator"`；
  * 定义 `UserSimSpec`（`persona`、`initialMessage`、`hiddenFacts`、`approvalPolicy`、`memoryConfirmPolicy`、`emailConfirmPolicy`、`maxUserTurns`）；
  * 定义 `TimelineCase` 与 `TimelineSession`（跨 Session 共享 WorldSeed，每段声明 `clock` 推进、`injectFakes` 增量邮件/网页、`turns` / `userSim` 及每段 `expected` 校验点）。
* [x] **实现 `evals/sandboxes/user-tools.ts`**：以 `USER_ACTOR` 身份暴露 5 个受限用户工具（`user_answer_input`、`user_decide_approval`、`user_confirm_memory`、`user_confirm_send_email`、`user_reject_or_stop`），记录结构化 `user_actions[]` 并补 OTel Span（`offeru.user_tool.*`）。
* [x] **实现 `evals/sandboxes/user-simulator.ts` 与升级 `hitl.ts`**：
  * 支持独立 `EVAL_USER_SIM_*` 环境变量（未配置时回退 `EVAL_AGENT_*`）；
  * 落地防泄题/防编造系统提示词，支持接管普通多轮回复、`request_user_input` 与 `approval` 卡片，并在 `maxUserTurns` 上限处安全收尾；
  * 实现确定性 `scripted` 策略，确保 `--dry-run-fake-llm` 模式能覆盖双控审批批准/拒绝、记忆确认与多 Session 链路。
* [x] **升级 `evals/harness/runner.ts` 与 `experiment.ts`**：
  * 新增 `runTimelineCase(...)`：同一 `SandboxWorld` 跨多个 Session 顺序执行，Session 间推进冻结时钟 `now` 并合并增量 FakeMail / FakeWeb，同一时间线共享一个 Phoenix `session.id`；
  * 支持命令行 `--trials <k>`（默认 `1`），计算并打印每个 Case 与全局的 **`Avg@k`、`Pass@k`、`Pass^k`**；
  * 把 `user_sim_model` 写入 Phoenix Experiment metadata。
* [x] **补齐 `evals/README.md` 与 `evals/.env.example`**：补充 `EVAL_USER_SIM_*`、双轨数据集运行命令与 `--trials` 用法。

### Step 2B — 双轨评测集构建与审阅包产出（⚠️ 到此暂停，先不跑真模型）

* [x] **构建轨道 A（`evals/datasets/matrix/track-a-slices.json`）**：按 5 大功能域 × 复杂度/脏度/双控维度编写 **~20 条** 贴近国内校招生与实习生真实场景的切片用例（参考 `generate-synthetic-data` 的维度元组思想确保多样性；统一使用 `world.refs` 逻辑别名，禁止硬编码自增 ID）。
* [x] **构建轨道 B（`evals/datasets/matrix/track-b-timelines.json`）**：编写 **3 条**（每条 4–5 个 Session，共 12–15 个时序任务）完整校招生求职时间线，完整覆盖冷启动追问、隐性偏好提取、双控记忆/审批协作、偏好漂移更新、新岗位端到端验收。
* [x] **产出人工审阅清单（`evals/datasets/matrix/README.md`）**：
  * 列出全量 30–35 个任务的「维度覆盖矩阵表」（Case ID、轨道、功能域、复杂度标签、交互模式、核心考察点、关键 `hiddenFacts`、预期检查项）；
  * 标明每条用例为何设计、拟捕捉哪类真实产品翻车风险，方便人类直接审阅、讨论与增删改。
* [x] **数据集静态校验脚本（`npm run eval:validate`）**：校验所有 JSON Schema、`ref` 引用完整性、`hiddenFacts` 与 `worldSeed` 不自相矛盾、FakeMail/FakeWeb URL 与时间合法、无重复 Case ID、无硬编码敏感真实信息。
* [x] **无 Key 工程自检（仅跑 Fake 模式，严禁跑真模型矩阵实验）**：
  * 确认 `npm run typecheck`、`npm run eval:validate` 全绿；
  * 用 `--dry-run-fake-llm` 跑通至少 1 条双控切片 + 1 条多 Session 时间线，确认 Phoenix UI 中 `AGENT → LLM / TOOL / USER_SIM / USER_TOOL` Span 树与 `session.id` 分组正确；
  * 确认主仓门禁 `cd backend-ts && npm test && npm run typecheck`（含 `architecture-boundaries.test.ts`）全绿、`packages/core` 零评测改动。
* [x] **✅ 人工审阅闸门（Review Gate，已放行）**：2026-12-19 用户审阅并放行 Stage 2C；按要求不修改 `packages/core`。

### Step 2C — 真模型矩阵运行 + 模拟用户体检 + 首次 Error Analysis（2026-12-19 已完成 ✅）

* [x] **模拟用户轻量体检（预跑 + 修稳）**：抽取 3 条双控切片（`resume_dual_control_memory_confirm`、`jobs_delete_approval_rejected`、`mail_multi_draft_impatient_no_send`）+ `track_b_2027_cs_ai` 时间线用真模型预跑；发现并修复模拟用户截断 JSON、无 pendingRequest 乱调 `user_answer_input`、口语提问误 stop、主动翻旧账删除既有记录等问题；同时修复 Rubric Judge 输出上限与卡片重复触发被误判已消费。
* [x] **全量双轨矩阵运行**：`deepseek-v4.1-flash` 与 `mimo-v2.6-flash` 分别在本地 Phoenix 跑完 Track A（各 20 条）+ Track B（各 3 条 × 5 Session）k=1 摸底；全部 Trace、检查明细与实验元数据落盘本地 Phoenix 与 `evals/runs/`。
* [x] **本地看诊与 Error Analysis**：新增 `evals/harness/build-live-review.ts` 生成单文件 `evals/review/stage2c-live-review.html`；产出 **`docs/eval/failure-taxonomy-v1.md`**（按频次 × 严重度排序，区分真实 Agent 失效、评测集/模拟器修订与待讨论歧义）。

---

## 6. Stage 3–4 演进蓝图（Stage 2C Error Analysis 完成后展开）

### Stage 3：全量确定性 Code Evaluators 与 Baseline 冻结

* 参考 `write-code-eval`，将 `failure-taxonomy-v1.md` 中所有确定性失效模式落地为 `evals/evaluators/code/` 的二元断言（涵盖：权限与双控审批门控、DB Diff 精确校验、`fact-guard` 数字与夸大检查、原版主简历保护、未确认记忆隔离、实体人名与 `profile.name` 一致性防漂移、邮箱 `date_local` 与零误发、消息压缩序列合法性、步数与冗余工具上限）。
* 对安全红线与双控高危切片开启 **`--trials 3`（重点盯 `Pass^3`）**，在 `main` 上跑出冻结 Baseline Experiment。

### Stage 4：二元 LLM-as-a-Judge 校准、专属看诊页与 Dogfood 回流

* **二元 Judge 校准（`evals/evaluators/judge/`）**：参考 `write-judge-prompt` & `validate-evaluator`，仅针对代码抓不住的 Top 3–5 语义失效模式（如“简历改写是否忠实于已确认经历且不夸大”、“主动追问是否克制且切中关键缺口”、“偏好漂移后是否正确按最新口径生成”）建立二元 Pass/Fail + Critique Judge；每类积累标注并切分 `train / dev / test`，迭代直到独立 `test` 集上 **TPR ≥ 85% 且 TNR ≥ 85%**。
* **OfferU 专属看诊页增强（`evals/review/`）**：按 `build-review-interface` 思路增强为并排视图（用户/模拟器对话 + 简历 Markdown Diff + DB Diff + 邮件原文证据 + Phoenix Trace 链接 + 快捷键标注）。
* **Dogfood 脱敏回流脚本**：将日常使用 OfferU 遇到的真实 Agent 踩坑会话 + 本地 SQLite 快照经 PII 脱敏后，一键转为标准 `EvalCase` / `TimelineCase` JSON 追加进永久回归集。