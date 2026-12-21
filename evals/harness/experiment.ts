// CLI entry for OfferU offline evals: upload/reuse a Dataset in Phoenix, run the isolated
// OfferU Agent on every case/timeline session with OTel traces, attach binary Code Evaluators,
// compute Avg@k / Pass@k / Pass^k for --trials k, print a table and write runs/<timestamp>-<experiment>.json.
//
//   npm run eval:smoke:fake   # deterministic fake LLM, no API key
//   npm run eval:smoke        # real model from EVAL_AGENT_* env
//   npm run eval:validate     # static dataset validation

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createClient } from "@arizeai/phoenix-client";
import { createDataset } from "@arizeai/phoenix-client/datasets";
import { runExperiment } from "@arizeai/phoenix-client/experiments";
import type { Example } from "@arizeai/phoenix-client/types/datasets";
import type { ExperimentTask, RanExperiment } from "@arizeai/phoenix-client/types/experiments";
import { ALL_TOOL_SPECS, buildStaticPromptPrefix, type StoredRecord } from "@offeru/core";

import { createCaseContractEvaluator, createRunHealthEvaluator } from "../evaluators/code/index.ts";
import { createFakeRubricJudge, createRubricJudgeEvaluator, createRubricJudgeFromClient, type RubricJudgeRunner } from "../evaluators/judge/index.ts";
import {
  SANDBOX_VERSION,
  type EvalCase,
  type EvalDataset,
  type EvalExpected,
  type EvalTaskOutput,
  type TimelineCase,
  type TimelineDataset,
} from "../sandboxes/types.ts";
import { aggregateTrialMetrics, computeTrialMetrics, formatMetric, type TrialMetrics } from "./metrics.ts";
import { flushTraces, initTracing, phoenixApiKey, phoenixHost, shutdownTracing } from "./otel.ts";
import { createRealLlmClient, runEvalCase, runTimelineCase, type RealAgentConfig } from "./runner.ts";

const EVALS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNS_DIR = join(EVALS_DIR, "runs");

interface CliArgs {
  dataset: string;
  fakeLlm: boolean;
  experimentName: string | null;
  trials: number;
  caseIds: string[];
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { dataset: "datasets/smoke-v0.json", fakeLlm: false, experimentName: null, trials: 1, caseIds: [], help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run-fake-llm") args.fakeLlm = true;
    else if (arg === "--dataset") {
      const value = argv[index + 1];
      if (!value) throw new Error("--dataset 需要一个 JSON 文件路径");
      args.dataset = value;
      index += 1;
    } else if (arg === "--experiment-name") {
      const value = argv[index + 1];
      if (!value) throw new Error("--experiment-name 需要一个名称");
      args.experimentName = value;
      index += 1;
    } else if (arg === "--trials") {
      const value = argv[index + 1];
      if (!value) throw new Error("--trials 需要一个正整数 k");
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) throw new Error("--trials k 需要 1–10 的整数");
      args.trials = parsed;
      index += 1;
    } else if (arg === "--case-id") {
      const value = argv[index + 1];
      if (!value) throw new Error("--case-id 需要一个 case / timeline id（可用逗号分隔多个）");
      args.caseIds.push(...value.split(",").map((item) => item.trim()).filter(Boolean));
      index += 1;
    } else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return args;
}

function usage(): string {
  return [
    "Usage: tsx harness/experiment.ts --dataset datasets/smoke-v0.json [--dry-run-fake-llm] [--experiment-name <name>] [--trials <k>] [--case-id <id>]",
    "",
    "  --dataset <path>          评测集 JSON（单场景 cases 或多 Session timelines）",
    "  --dry-run-fake-llm        确定性假 LLM + scripted 用户模拟器（无 API Key 工程自检）",
    "  --experiment-name <name>  Phoenix Experiment 名称（默认 <version>-<mode>-<timestamp>）",
    "  --trials <k>              每条 Case 重复 k 次并计算 Avg@k / Pass@k / Pass^k（默认 1）",
    "  --case-id <id>            仅运行指定 case / timeline id（可重复或逗号分隔；会使用 -subset 数据集名）",
  ].join("\n");
}

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const key = match[1];
    if (process.env[key] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value !== "") process.env[key] = value;
  }
}

type LoadedDataset =
  | { kind: "cases"; dataset: EvalDataset; path: string }
  | { kind: "timelines"; dataset: TimelineDataset; path: string };

function loadDataset(datasetArg: string): LoadedDataset {
  const candidates = [resolve(process.cwd(), datasetArg), resolve(EVALS_DIR, datasetArg)];
  const path = candidates.find((item) => existsSync(item));
  if (!path) throw new Error(`找不到评测集文件：${datasetArg}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    throw new Error(`评测集 JSON 解析失败（${path}）：${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const obj = parsed as Partial<EvalDataset & TimelineDataset>;
  if (!obj || typeof obj !== "object" || typeof obj.name !== "string" || typeof obj.version !== "string" || typeof obj.description !== "string") {
    throw new Error("评测集格式不对：需要 { name, version, description, cases|timelines: [...] }");
  }
  if (Array.isArray(obj.timelines)) {
    const ids = new Set<string>();
    for (const item of obj.timelines as TimelineCase[]) {
      if (!item || typeof item.id !== "string" || !item.input || !Array.isArray(item.input.sessions) || item.input.sessions.length === 0) {
        throw new Error("timeline 缺少 id / input.sessions");
      }
      if (ids.has(item.id)) throw new Error(`timeline id 重复：${item.id}`);
      ids.add(item.id);
      for (const session of item.input.sessions) {
        if (!session || typeof session.id !== "string" || !session.expected || !Array.isArray(session.expected.checks)) {
          throw new Error(`timeline ${item.id} 的 session 缺少 id / expected.checks`);
        }
      }
    }
    return { kind: "timelines", dataset: obj as TimelineDataset, path };
  }
  if (!Array.isArray(obj.cases) || obj.cases.length === 0) {
    throw new Error("评测集格式不对：需要非空 cases 或 timelines 数组");
  }
  const ids = new Set<string>();
  for (const item of obj.cases as EvalCase[]) {
    if (!item || typeof item.id !== "string" || !item.input || !item.expected) {
      throw new Error("评测集 case 缺少 id / input / expected");
    }
    const hasTurns = Array.isArray(item.input.turns) && item.input.turns.length > 0;
    const hasSim = Boolean(item.input.userSim && typeof item.input.userSim.initialMessage === "string" && item.input.userSim.initialMessage.trim());
    if (!hasTurns && !hasSim) throw new Error(`评测集 case ${item.id} 缺少 input.turns 或 input.userSim.initialMessage`);
    if (ids.has(item.id)) throw new Error(`评测集 case id 重复：${item.id}`);
    ids.add(item.id);
  }
  return { kind: "cases", dataset: obj as EvalDataset, path };
}

function filterDataset(loaded: LoadedDataset, caseIds: string[]): LoadedDataset {
  if (!caseIds.length) return loaded;
  const wanted = new Set(caseIds);
  if (loaded.kind === "cases") {
    const cases = loaded.dataset.cases.filter((item) => wanted.has(item.id));
    const missing = caseIds.filter((id) => !cases.some((item) => item.id === id));
    if (missing.length) throw new Error(`--case-id 找不到：${missing.join(", ")}`);
    return {
      kind: "cases",
      path: loaded.path,
      dataset: {
        ...loaded.dataset,
        name: `${loaded.dataset.name}-subset`,
        description: `${loaded.dataset.description}（subset: ${caseIds.join(", ")}）`,
        cases,
      },
    };
  }
  const timelines = loaded.dataset.timelines.filter((item) => wanted.has(item.id));
  const missing = caseIds.filter((id) => !timelines.some((item) => item.id === id));
  if (missing.length) throw new Error(`--case-id 找不到：${missing.join(", ")}`);
  return {
    kind: "timelines",
    path: loaded.path,
    dataset: {
      ...loaded.dataset,
      name: `${loaded.dataset.name}-subset`,
      description: `${loaded.dataset.description}（subset: ${caseIds.join(", ")}）`,
      timelines,
    },
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: resolve(EVALS_DIR, ".."), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function datasetUsesUserSim(loaded: LoadedDataset): boolean {
  if (loaded.kind === "cases") {
    return loaded.dataset.cases.some((item) => Boolean(item.input.userSim) || item.input.hitlPolicy === "dual_control_simulator" || item.input.hitlPolicy === "scripted");
  }
  return loaded.dataset.timelines.some((timeline) =>
    timeline.input.sessions.some((session) => Boolean(session.userSim) || session.hitlPolicy === "dual_control_simulator" || session.hitlPolicy === "scripted")
    || (timeline.input.hitlPolicy === "dual_control_simulator" && timeline.input.sessions.length > 0),
  );
}

function parseTemperature(raw: string, varName: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) throw new Error(`${varName} 需要是 0–2 的数字（留空 = 服务商默认）`);
  return parsed;
}

function parseHeaders(raw: string, varName: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`${varName} 需要是 JSON 对象，例如 {"User-Agent":"offeru-evals/0.1","x-opencode-session":"offeru-eval"}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${varName} 需要是 JSON 对象`);
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [key, String(value)]));
}

function resolveRealAgentConfig(): RealAgentConfig {
  const baseUrl = (process.env.EVAL_AGENT_BASE_URL || "").trim();
  const apiKey = (process.env.EVAL_AGENT_API_KEY || "").trim();
  const model = (process.env.EVAL_AGENT_MODEL || "").trim();
  if (!baseUrl || !model) {
    throw new Error(
      "未配置真实模型：请在 evals/.env 或环境变量里设置 EVAL_AGENT_BASE_URL / EVAL_AGENT_API_KEY / EVAL_AGENT_MODEL，或先用 --dry-run-fake-llm 做无 Key 工程自检。",
    );
  }
  const format = (process.env.EVAL_AGENT_API_FORMAT || "openai").trim();
  if (format !== "openai" && format !== "anthropic") throw new Error("EVAL_AGENT_API_FORMAT 只能是 openai 或 anthropic");
  const extraHeaders = parseHeaders(process.env.EVAL_AGENT_EXTRA_HEADERS || "", "EVAL_AGENT_EXTRA_HEADERS");
  const temperature = parseTemperature(process.env.EVAL_AGENT_TEMPERATURE || "", "EVAL_AGENT_TEMPERATURE");
  return {
    baseUrl,
    apiKey,
    model,
    provider: (process.env.EVAL_AGENT_PROVIDER || "eval-agent").trim() || "eval-agent",
    apiFormat: format,
    ...(extraHeaders ? { extraHeaders } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  };
}

/** Independent EVAL_USER_SIM_* config; each missing field falls back to the resolved EVAL_AGENT_* config. */
function resolveUserSimConfig(agent: RealAgentConfig | undefined): { config: RealAgentConfig | undefined; source: string; overridden: boolean } {
  if (!agent) return { config: undefined, source: "not_used", overridden: false };
  const baseUrl = (process.env.EVAL_USER_SIM_BASE_URL || "").trim();
  const apiKey = (process.env.EVAL_USER_SIM_API_KEY || "").trim();
  const model = (process.env.EVAL_USER_SIM_MODEL || "").trim();
  const provider = (process.env.EVAL_USER_SIM_PROVIDER || "").trim();
  const format = (process.env.EVAL_USER_SIM_API_FORMAT || "").trim();
  const temperature = parseTemperature(process.env.EVAL_USER_SIM_TEMPERATURE || "", "EVAL_USER_SIM_TEMPERATURE");
  const extraHeaders = parseHeaders(process.env.EVAL_USER_SIM_EXTRA_HEADERS || "", "EVAL_USER_SIM_EXTRA_HEADERS");
  const overridden = Boolean(baseUrl || apiKey || model || provider || format || extraHeaders || process.env.EVAL_USER_SIM_TEMPERATURE);
  if (!overridden) return { config: { ...agent }, source: "fallback:EVAL_AGENT_*", overridden: false };
  if (format && format !== "openai" && format !== "anthropic") throw new Error("EVAL_USER_SIM_API_FORMAT 只能是 openai 或 anthropic");
  return {
    config: {
      baseUrl: baseUrl || agent.baseUrl,
      apiKey: apiKey || agent.apiKey,
      model: model || agent.model,
      provider: provider || agent.provider || "eval-user-sim",
      apiFormat: (format || agent.apiFormat || "openai") as "openai" | "anthropic",
      ...(extraHeaders ?? agent.extraHeaders ? { extraHeaders: extraHeaders ?? agent.extraHeaders } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    },
    source: "env:EVAL_USER_SIM_*",
    overridden: true,
  };
}

function resolveJudgeConfig(agent: RealAgentConfig | undefined): { config: RealAgentConfig | undefined; source: string; overridden: boolean } {
  if (!agent) return { config: undefined, source: "not_used", overridden: false };
  const baseUrl = (process.env.EVAL_JUDGE_BASE_URL || "").trim();
  const apiKey = (process.env.EVAL_JUDGE_API_KEY || "").trim();
  const model = (process.env.EVAL_JUDGE_MODEL || "").trim();
  const provider = (process.env.EVAL_JUDGE_PROVIDER || "").trim();
  const format = (process.env.EVAL_JUDGE_API_FORMAT || "").trim();
  const temperature = parseTemperature(process.env.EVAL_JUDGE_TEMPERATURE || "", "EVAL_JUDGE_TEMPERATURE");
  const extraHeaders = parseHeaders(process.env.EVAL_JUDGE_EXTRA_HEADERS || "", "EVAL_JUDGE_EXTRA_HEADERS");
  const overridden = Boolean(baseUrl || apiKey || model || provider || format || extraHeaders || process.env.EVAL_JUDGE_TEMPERATURE);
  if (format && format !== "openai" && format !== "anthropic") throw new Error("EVAL_JUDGE_API_FORMAT 只能是 openai 或 anthropic");
  const base: RealAgentConfig = overridden
    ? {
        baseUrl: baseUrl || agent.baseUrl,
        apiKey: apiKey || agent.apiKey,
        model: model || agent.model,
        provider: provider || agent.provider || "eval-judge",
        apiFormat: (format || agent.apiFormat || "openai") as "openai" | "anthropic",
        ...(extraHeaders ?? agent.extraHeaders ? { extraHeaders: extraHeaders ?? agent.extraHeaders } : {}),
      }
    : { ...agent, provider: agent.provider || "eval-judge" };
  return { config: { ...base, temperature: temperature ?? 0 }, source: overridden ? "env:EVAL_JUDGE_*" : "fallback:EVAL_AGENT_*", overridden };
}

function realModelLabel(agent: RealAgentConfig | undefined): string {
  return `${agent?.provider || "eval-agent"}/${agent?.model || "unknown"}`;
}

function buildMetadata(
  loaded: LoadedDataset,
  fakeLlm: boolean,
  agent: RealAgentConfig | undefined,
  userSimConfig: RealAgentConfig | undefined,
  userSimSource: string,
  judgeModel: string,
  judgeSource: string,
  args: CliArgs,
): Record<string, unknown> {
  const toolNames = ALL_TOOL_SPECS.map((spec) => spec.name).sort();
  const promptHash = sha256(buildStaticPromptPrefix(toolNames, 12, "edit"));
  const toolSpecsHash = sha256(JSON.stringify(ALL_TOOL_SPECS.map((spec) => ({ name: spec.name, description: spec.description, inputSchema: spec.inputSchema })).sort((a, b) => a.name.localeCompare(b.name))));
  const gitCommit = git(["rev-parse", "HEAD"]);
  const gitDirty = git(["status", "--porcelain"]) ? true : false;
  const usesSim = datasetUsesUserSim(loaded);
  const userSimModel = usesSim
    ? (fakeLlm ? "deterministic-scripted-user-sim" : realModelLabel(userSimConfig))
    : "not_used";
  return {
    git_commit: gitCommit ?? "unknown",
    git_dirty: gitDirty,
    prompt_hash: promptHash,
    system_prompt_hash: promptHash,
    tool_specs_hash: toolSpecsHash,
    agent_model: fakeLlm ? "fake-llm/offeru-fake-1" : realModelLabel(agent),
    user_sim_model: userSimModel,
    user_sim_source: usesSim ? (fakeLlm ? "deterministic_scripted" : userSimSource) : "not_used",
    judge_model: judgeModel,
    judge_source: judgeSource,
    // Honest metadata: explicit EVAL_AGENT_TEMPERATURE number, otherwise provider default; fake LLM has no sampling temperature.
    temperature: fakeLlm ? null : (agent?.temperature ?? "provider_default"),
    dataset_version: loaded.dataset.version,
    dataset_kind: loaded.kind,
    dataset_filter: args.caseIds.length ? args.caseIds : null,
    trials: args.trials,
    sandbox_version: SANDBOX_VERSION,
    runner_mode: fakeLlm ? "dry_run_fake_llm" : "real_model",
    ...(fakeLlm ? { model_source: "deterministic_fake_llm" } : { model_source: "env:EVAL_AGENT_*" }),
  };
}

interface EvalSummary {
  label: string;
  score: number;
  explanation: string;
}

interface TrialReport {
  trial: number;
  run_health: EvalSummary | null;
  case_contract: EvalSummary | null;
  rubric_judge: EvalSummary | null;
  checks: Array<{ id: string; type?: string; pass: boolean; explanation: string; description?: string; session_id?: string }>;
  trace_id: string | null;
  run_error: string | null;
  passed: boolean;
  output: EvalTaskOutput | null;
}

interface CaseReport {
  case_id: string;
  title: string;
  capability: string;
  scenario: string;
  run_health: EvalSummary | null;
  case_contract: EvalSummary | null;
  rubric_judge: EvalSummary | null;
  checks: Array<{ id: string; type?: string; pass: boolean; explanation: string; description?: string; session_id?: string }>;
  trace_id: string | null;
  run_error: string | null;
  output: EvalTaskOutput | null;
  trials_planned: number;
  trials: TrialReport[];
  metrics: TrialMetrics;
  avg_at_k: number;
  pass_at_k: number;
  pass_pow_k: number;
}

function evaluationOf(experiment: RanExperiment, runId: string, name: string) {
  const found = (experiment.evaluationRuns ?? []).find((item) => item.experimentRunId === runId && item.name === name);
  if (!found) return null;
  const result = found.result;
  return {
    label: typeof result?.label === "string" ? result.label : "unknown",
    score: typeof result?.score === "number" ? result.score : 0,
    explanation: String(result?.explanation ?? found.error ?? ""),
    metadata: result?.metadata,
  };
}

function buildTimelineExpected(timeline: TimelineCase): EvalExpected {
  const sessionChecks: Record<string, EvalExpected["checks"]> = {};
  const sessionRubrics: Record<string, NonNullable<EvalExpected["rubrics"]>> = {};
  for (const session of timeline.input.sessions) {
    sessionChecks[session.id] = session.expected.checks ?? [];
    if (session.expected.rubrics?.length) sessionRubrics[session.id] = session.expected.rubrics;
  }
  return {
    description: timeline.expected?.description ?? `${timeline.title}（${timeline.input.sessions.length} 个跨 Session 校验点）`,
    checks: timeline.expected?.checks ?? [],
    ...(timeline.expected?.rubrics?.length ? { rubrics: timeline.expected.rubrics } : {}),
    ...(Object.keys(sessionRubrics).length ? { session_rubrics: sessionRubrics } : {}),
    ...(timeline.expected?.expected_terminal_state ? { expected_terminal_state: timeline.expected.expected_terminal_state } : {}),
    ...(timeline.expected?.expected_hitl ? { expected_hitl: timeline.expected.expected_hitl } : {}),
    session_checks: sessionChecks,
  };
}

function buildCaseReports(experiment: RanExperiment, loaded: LoadedDataset, plannedK: number): CaseReport[] {
  const caseDefs = loaded.kind === "cases" ? loaded.dataset.cases : loaded.dataset.timelines;
  const caseById = new Map(caseDefs.map((item) => [item.id, item]));
  const grouped = new Map<string, TrialReport[]>();
  const runs = Object.values(experiment.runs).sort((a, b) => {
    const at = a.startTime instanceof Date ? a.startTime.getTime() : Date.parse(String(a.startTime));
    const bt = b.startTime instanceof Date ? b.startTime.getTime() : Date.parse(String(b.startTime));
    return at - bt;
  });
  for (const run of runs) {
    const output = (run.output && typeof run.output === "object" ? run.output : null) as EvalTaskOutput | null;
    const caseDef = output?.case_id ? caseById.get(output.case_id) : undefined;
    const health = evaluationOf(experiment, run.id, "run_health");
    const contract = evaluationOf(experiment, run.id, "case_contract");
    const judge = evaluationOf(experiment, run.id, "rubric_judge");
    const checksFrom = (evaluation: ReturnType<typeof evaluationOf>) => {
      const raw = evaluation?.metadata && typeof evaluation.metadata === "object" ? (evaluation.metadata as { checks?: unknown }).checks : null;
      return Array.isArray(raw)
        ? (raw as Array<{ id: string; type?: string; pass: boolean; explanation: string; description?: string; session_id?: string }>).map((item) => ({
            id: String(item.id),
            ...(typeof item.type === "string" ? { type: item.type } : {}),
            pass: Boolean(item.pass),
            explanation: String(item.explanation ?? ""),
            ...(item.description ? { description: String(item.description) } : {}),
            ...(item.session_id ? { session_id: String(item.session_id) } : {}),
          }))
        : [];
    };
    const checks = [...checksFrom(contract), ...checksFrom(judge)];
    const caseId = caseDef?.id ?? output?.case_id ?? String(run.datasetExampleId ?? "unknown");
    const passed = health?.label === "pass" && contract?.label === "pass" && (!judge || judge.label === "pass") && !run.error;
    const trial: TrialReport = {
      trial: (grouped.get(caseId)?.length ?? 0) + 1,
      run_health: health ? { label: health.label, score: health.score, explanation: health.explanation } : null,
      case_contract: contract ? { label: contract.label, score: contract.score, explanation: contract.explanation } : null,
      rubric_judge: judge ? { label: judge.label, score: judge.score, explanation: judge.explanation } : null,
      checks,
      trace_id: run.traceId ?? null,
      run_error: run.error ?? null,
      passed,
      output,
    };
    const list = grouped.get(caseId) ?? [];
    list.push(trial);
    grouped.set(caseId, list);
  }
  const order = new Map(caseDefs.map((item, index) => [item.id, index]));
  return [...grouped.entries()]
    .sort(([a], [b]) => (order.get(a) ?? 9999) - (order.get(b) ?? 9999))
    .map(([caseId, trials]) => {
      const def = caseById.get(caseId);
      const metrics = computeTrialMetrics(trials.map((item) => item.passed), plannedK);
      const first = trials[0] ?? null;
      return {
        case_id: caseId,
        title: def?.title ?? "",
        capability: def?.capability ?? "",
        scenario: def?.scenario ?? "",
        run_health: first?.run_health ?? null,
        case_contract: first?.case_contract ?? null,
        rubric_judge: first?.rubric_judge ?? null,
        checks: first?.checks ?? [],
        trace_id: first?.trace_id ?? null,
        run_error: first?.run_error ?? null,
        output: first?.output ?? null,
        trials_planned: plannedK,
        trials,
        metrics,
        avg_at_k: metrics.avgAtK,
        pass_at_k: metrics.passAtK,
        pass_pow_k: metrics.passPowK,
      };
    });
}

function phoenixExperimentUrl(host: string, datasetId: string, experimentId: string): string {
  const url = new URL(`datasets/${datasetId}/compare`, host.endsWith("/") ? host : `${host}/`);
  url.searchParams.set("experimentId", experimentId);
  return url.toString();
}

function safeFileStem(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "experiment";
}

function compactOutputForReport(output: EvalTaskOutput | null): unknown {
  if (!output) return null;
  const omitRecords = (records: StoredRecord[]) => records.map((record) => ({ type: record.type, id: record.id, ...(record.title ? { title: record.title } : {}) }));
  const compactSession = (session: NonNullable<EvalTaskOutput["sessions"]>[number]) => ({
    ...session,
    db_before: omitRecords(session.db_before),
    db_after: omitRecords(session.db_after),
    db_diff: {
      added: omitRecords(session.db_diff.added),
      modified: session.db_diff.modified.map((item) => ({ before: { type: item.before.type, id: item.before.id }, after: { type: item.after.type, id: item.after.id } })),
      removed: omitRecords(session.db_diff.removed),
    },
  });
  return {
    ...output,
    db_before: omitRecords(output.db_before),
    db_after: omitRecords(output.db_after),
    db_diff: {
      added: omitRecords(output.db_diff.added),
      modified: output.db_diff.modified.map((item) => ({ before: { type: item.before.type, id: item.before.id }, after: { type: item.after.type, id: item.after.id } })),
      removed: omitRecords(output.db_diff.removed),
    },
    ...(output.sessions ? { sessions: output.sessions.map(compactSession) } : {}),
  };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }
  loadEnvFile(join(EVALS_DIR, ".env"));
  const loadedRaw = loadDataset(args.dataset);
  const loaded = filterDataset(loadedRaw, args.caseIds);
  const host = phoenixHost();
  const apiKey = phoenixApiKey();
  const fakeLlm = args.fakeLlm;
  const agent = fakeLlm ? undefined : resolveRealAgentConfig();
  const userSimResolved = fakeLlm ? { config: undefined, source: "deterministic_scripted", overridden: false } : resolveUserSimConfig(agent);
  const userSimConfig = userSimResolved.config;
  const judgeResolved = fakeLlm ? { config: undefined, source: "deterministic_fake_judge_stub", overridden: false } : resolveJudgeConfig(agent);
  const judgeRunner: RubricJudgeRunner = fakeLlm
    ? createFakeRubricJudge()
    : createRubricJudgeFromClient(createRealLlmClient(judgeResolved.config as RealAgentConfig, "rubric-judge").raw, realModelLabel(judgeResolved.config));

  const client = createClient({
    options: {
      baseUrl: host,
      ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
    },
  });

  const metadata = buildMetadata(loaded, fakeLlm, agent, userSimConfig, userSimResolved.source, judgeRunner.modelLabel, judgeResolved.source, args);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-").slice(0, 15);
  const experimentName = args.experimentName || `${loaded.dataset.version || basename(loaded.path, ".json")}-${fakeLlm ? "fake" : "live"}-${stamp}`;

  console.log(`OfferU Phoenix offline eval (Stage 2)`);
  console.log(`  dataset:    ${loaded.dataset.name} (${loaded.dataset.version}) · ${loaded.dataset.kind ?? loaded.kind} · ${loaded.kind === "cases" ? loaded.dataset.cases.length : loaded.dataset.timelines.length} case(s) · ${loaded.path}`);
  console.log(`  phoenix:    ${host}`);
  console.log(`  model:      ${String(metadata.agent_model)}${fakeLlm ? " [deterministic fake, no API key]" : ""}`);
  console.log(`  user_sim:   ${String(metadata.user_sim_model)} (${String(metadata.user_sim_source)})`);
  console.log(`  judge:      ${judgeRunner.modelLabel} (${judgeResolved.source})`);
  console.log(`  temperature:${String(metadata.temperature)}`);
  console.log(`  trials:     ${args.trials}`);
  console.log(`  experiment: ${experimentName}`);

  const pendingPosts: Promise<unknown>[] = [];
  const clientPost = client as unknown as { POST: (...args: unknown[]) => Promise<unknown> };
  const originalPost = clientPost.POST.bind(client);
  clientPost.POST = (...args: unknown[]) => {
    const pending = originalPost(...args);
    pendingPosts.push(Promise.resolve(pending));
    return pending;
  };

  initTracing({ projectName: "offeru-evals", host, apiKey });
  try {
    const examples = loaded.kind === "cases"
      ? loaded.dataset.cases.map((item) => ({
          input: item.input as unknown as Record<string, unknown>,
          output: item.expected as unknown as Record<string, unknown>,
          metadata: {
            case_id: item.id,
            title: item.title,
            capability: item.capability,
            scenario: item.scenario,
            kind: "case",
            ...(item.metadata ?? {}),
          },
        }))
      : loaded.dataset.timelines.map((timeline) => ({
          input: timeline.input as unknown as Record<string, unknown>,
          output: buildTimelineExpected(timeline) as unknown as Record<string, unknown>,
          metadata: {
            case_id: timeline.id,
            title: timeline.title,
            capability: timeline.capability,
            scenario: timeline.scenario,
            kind: "timeline",
            ...(timeline.persona ? { persona: timeline.persona } : {}),
            ...(timeline.metadata ?? {}),
          },
        }));
    const { datasetId } = await createDataset({
      client,
      name: loaded.dataset.name,
      description: loaded.dataset.description,
      examples,
    });

    const caseById = new Map<string, EvalCase | TimelineCase>();
    if (loaded.kind === "cases") for (const item of loaded.dataset.cases) caseById.set(item.id, item);
    else for (const item of loaded.dataset.timelines) caseById.set(item.id, item);
    const trialCounters = new Map<string, number>();
    const task: ExperimentTask = async (example: Example) => {
      const meta = (example.metadata && typeof example.metadata === "object" ? example.metadata : {}) as Record<string, unknown>;
      const caseId = String(meta.case_id ?? "");
      const def = caseById.get(caseId);
      if (!def) throw new Error(`dataset example 缺少已知 case_id（收到 ${caseId || "空"}）`);
      const trial = (trialCounters.get(caseId) ?? 0) + 1;
      trialCounters.set(caseId, trial);
      const baseOptions = {
        mode: fakeLlm ? "fake" as const : "real" as const,
        ...(agent ? { agent } : {}),
        ...(userSimConfig ? { userSim: userSimConfig } : {}),
        trial,
      };
      if (loaded.kind === "timelines") return await runTimelineCase(def as TimelineCase, baseOptions);
      return await runEvalCase(def as EvalCase, baseOptions);
    };

    const requestConcurrency = Number(process.env.EVAL_CONCURRENCY || 1);
    if (Number.isFinite(requestConcurrency) && requestConcurrency > 1) {
      console.warn(`  [warn] EVAL_CONCURRENCY=${requestConcurrency} 仍固定为 1（冻结时钟是进程级全局状态，避免用例串扰）`);
    }

    const experiment = await runExperiment({
      client,
      experimentName,
      experimentDescription: loaded.dataset.description,
      experimentMetadata: metadata,
      dataset: { datasetId },
      task,
      evaluators: [createRunHealthEvaluator(), createCaseContractEvaluator(), createRubricJudgeEvaluator({ judge: judgeRunner })],
      concurrency: 1,
      repetitions: args.trials,
      useBatchSpanProcessor: true,
    });

    await flushTraces();
    let drained = 0;
    while (drained < pendingPosts.length) {
      const batch = pendingPosts.slice(drained);
      drained = pendingPosts.length;
      const settled = await Promise.allSettled(batch);
      for (const item of settled) {
        if (item.status === "rejected") console.warn(`  [warn] Phoenix API POST failed: ${item.reason instanceof Error ? item.reason.message : String(item.reason)}`);
      }
    }
    const reports = buildCaseReports(experiment, loaded, args.trials);
    const allTrials = reports.flatMap((item) => item.trials);
    const healthPass = allTrials.filter((item) => item.run_health?.label === "pass").length;
    const contractPass = allTrials.filter((item) => item.case_contract?.label === "pass").length;
    const judgePass = allTrials.filter((item) => !item.rubric_judge || item.rubric_judge.label === "pass").length;
    const trialTotal = reports.length * args.trials;
    const allPassedTrials = allTrials.filter((item) => item.passed).length;
    const globalMetrics = aggregateTrialMetrics(reports.map((item) => item.metrics));
    const experimentUrl = phoenixExperimentUrl(host, datasetId, experiment.id);

    console.log("");
    console.log("Results:");
    for (const report of reports) {
      const passedChecks = report.checks.filter((item) => item.pass).length;
      const mark = report.pass_pow_k === 1 ? "PASS" : "FAIL";
      const metricText = args.trials > 1 || report.trials.length > 1
        ? ` · trials ${report.metrics.passed}/${args.trials} · Avg@${args.trials}=${formatMetric(report.avg_at_k)} Pass@${args.trials}=${formatMetric(report.pass_at_k)} Pass^${args.trials}=${formatMetric(report.pass_pow_k)}`
        : "";
      console.log(`  [${mark}] ${report.case_id} · ${report.capability} / ${report.scenario}${metricText} · checks ${passedChecks}/${report.checks.length || "0"} · run_health=${report.run_health?.label ?? "missing"} · case_contract=${report.case_contract?.label ?? "missing"} · rubric_judge=${report.rubric_judge?.label ?? "n/a"}`);
      const failingTrials = report.trials.filter((trial) => !trial.passed);
      const shownTrials = failingTrials.length ? failingTrials : report.trials.slice(0, 1);
      for (const trial of shownTrials) {
        const prefix = report.trials.length > 1 || args.trials > 1 ? `trial ${trial.trial}: ` : "";
        for (const check of trial.checks.filter((item) => !item.pass)) {
          console.log(`         ✗ ${prefix}${check.session_id ? `${check.session_id}:` : ""}${check.id}: ${check.explanation}`);
        }
        if (trial.run_health && trial.run_health.label !== "pass") console.log(`         ✗ ${prefix}run_health: ${trial.run_health.explanation}`);
        if (trial.case_contract && trial.case_contract.label !== "pass") console.log(`         ✗ ${prefix}case_contract: ${trial.case_contract.explanation}`);
        if (trial.run_error) console.log(`         ✗ ${prefix}run_error: ${trial.run_error}`);
        if (trial.trace_id) console.log(`         trace${report.trials.length > 1 ? `(trial ${trial.trial})` : ""}=${trial.trace_id}`);
      }
    }
    console.log("");
    const metricSummary = args.trials > 1 || reports.some((report) => report.trials.length > 1)
      ? ` · Avg@${args.trials}=${formatMetric(globalMetrics.avgAtK)} · Pass@${args.trials}=${formatMetric(globalMetrics.passAtK)} · Pass^${args.trials}=${formatMetric(globalMetrics.passPowK)}`
      : "";
    console.log(`Summary: trial_pass ${allPassedTrials}/${trialTotal} · case_contract ${contractPass}/${trialTotal} pass · rubric_judge ${judgePass}/${trialTotal} pass · run_health ${healthPass}/${trialTotal} pass${metricSummary}`);
    console.log(`Phoenix experiment: ${experimentUrl}`);
    console.log(`Phoenix dataset:    ${host.replace(/\/+$/, "")}/datasets/${datasetId}/examples`);

    mkdirSync(RUNS_DIR, { recursive: true });
    const reportPath = join(RUNS_DIR, `${stamp}-${safeFileStem(experimentName)}.json`);
    const report = {
      generated_at: new Date().toISOString(),
      phoenix_host: host,
      dataset: { id: datasetId, name: loaded.dataset.name, version: loaded.dataset.version, kind: loaded.kind, file: loaded.path, example_count: examples.length, filter: args.caseIds.length ? args.caseIds : null },
      experiment: {
        id: experiment.id,
        name: experimentName,
        project_name: experiment.projectName ?? null,
        url: experimentUrl,
        metadata,
        dataset_version_id: experiment.datasetVersionId,
      },
      summary: {
        cases: reports.length,
        trials: args.trials,
        trial_total: trialTotal,
        trial_pass: allPassedTrials,
        run_health_pass: healthPass,
        case_contract_pass: contractPass,
        rubric_judge_pass: judgePass,
        avg_at_k: globalMetrics.avgAtK,
        pass_at_k: globalMetrics.passAtK,
        pass_pow_k: globalMetrics.passPowK,
      },
      cases: reports.map((item) => ({
        ...item,
        trials: item.trials.map((trial) => ({ ...trial, output: compactOutputForReport(trial.output) })),
        output: compactOutputForReport(item.output),
      })),
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    console.log(`Report: ${reportPath}`);

    return allTrials.length === trialTotal && allTrials.every((trial) => trial.passed) ? 0 : 1;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (/fetch failed|ECONNREFUSED|connect/i.test(message)) {
      console.error(`无法连接 Phoenix（${host}）：请先启动本地 Phoenix（cd evals && npm run phoenix:up，或按 README 的 Python venv 回退方式启动）。`);
    }
    console.error(message);
    return 1;
  } finally {
    await shutdownTracing();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((cause) => {
    console.error(cause instanceof Error ? cause.stack || cause.message : String(cause));
    process.exitCode = 1;
  });
