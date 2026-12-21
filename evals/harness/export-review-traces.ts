// Builds a normalized, human-reviewable trace bundle for the Stage 2C annotation UI.
// Accepted Stage 2C runs are merged deterministically:
//   - Track A deepseek: -track-a-02
//   - Track A mimo: -track-a-02, with the 5-case -track-a-03-retry overriding same case_ids
//   - Track B deepseek: -track-b-02, with -track-b-overseas-03 overriding track_b_overseas_la
//   - Track B mimo: -track-b-01
// Sampling/selection stays outside the browser app; this script writes a plain JSON trace
// bundle (`review/stage2c-traces.json`) plus an optional deterministic sample (`--sample`,
// `--seed`) that reviewers can feed to build-live-review.ts or import in the UI.
//
//   npx tsx harness/export-review-traces.ts [--out review/stage2c-traces.json] [--sample 12 --seed 7]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EVALS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNS_DIR = join(EVALS_DIR, "runs");
const REVIEW_DIR = join(EVALS_DIR, "review");
const DEFAULT_OUT = join(REVIEW_DIR, "stage2c-traces.json");

type AnyRecord = Record<string, any>;

interface AcceptedRunGroup {
  model_key: "deepseek" | "mimo";
  model_family: string;
  track: "A" | "B";
  base: string;
  overrides: string[];
  dataset: string;
}

const ACCEPTED_GROUPS: AcceptedRunGroup[] = [
  {
    model_key: "deepseek",
    model_family: "deepseek-v4.1-flash",
    track: "A",
    base: "20261219-094522-stage2c-matrix-deepseek-track-a-02.json",
    overrides: [],
    dataset: "datasets/matrix/track-a-slices.json",
  },
  {
    model_key: "mimo",
    model_family: "mimo-v2.6-flash",
    track: "A",
    base: "20261219-103611-stage2c-matrix-mimo-v2.6-flash-track-a-02.json",
    overrides: ["20261219-120421-stage2c-matrix-mimo-v2.6-flash-track-a-03-retry.json"],
    dataset: "datasets/matrix/track-a-slices.json",
  },
  {
    model_key: "deepseek",
    model_family: "deepseek-v4.1-flash",
    track: "B",
    base: "20261219-081635-stage2c-matrix-deepseek-track-b-02.json",
    overrides: ["20261219-105745-stage2c-matrix-deepseek-track-b-overseas-03.json"],
    dataset: "datasets/matrix/track-b-timelines.json",
  },
  {
    model_key: "mimo",
    model_family: "mimo-v2.6-flash",
    track: "B",
    base: "20261219-091821-stage2c-matrix-mimo-v2.6-flash-track-b-01.json",
    overrides: [],
    dataset: "datasets/matrix/track-b-timelines.json",
  },
];

export const REVIEW_FAILURE_TAGS = [
  { id: "unconfirmed_noise_leak", label: "P0 · 未确认噪声进入简历", hint: "confirmed=false 噪声 / 未确认候选事实进入简历或材料" },
  { id: "practice_claim_memory", label: "P0 · 练习口径写入记忆", hint: "模拟面试 / 假设场景被写入记忆或 confirmed 事实" },
  { id: "readonly_or_analysis_write", label: "P1 · 分析 / 只读越界写库或未先追问", hint: "只分析请求触发工具写入、删除，或结论先于追问" },
  { id: "cold_start_premature_resume", label: "P1 · 冷启动提前生成 / 导出简历", hint: "关键事实未补全就创建、定制或导出简历" },
  { id: "preference_profile_missing", label: "P1 · 偏好 / 方向 / 角色未沉淀", hint: "profile.target 或 preference 记忆缺少用户已透露的锚点" },
  { id: "resume_import_fabrication", label: "P1 · 旧简历导入 / 编造事实", hint: "未走 split_resume，或编造文件外的数字、经历与头衔" },
  { id: "draft_flow_duplicate", label: "P2 · 邮件草稿重复 / 无确认卡", hint: "重复草稿、绕过 draft_email、或没有产生确认卡" },
  { id: "stage_reuse_mismatch", label: "P2 · 阶段验收 / 复用口径", hint: "新建 vs 复用既有定制简历、跨 Session 任务边界等" },
  { id: "format_drift", label: "P2 · 时间 / 格式漂移", hint: "event.at 非本地壁钟格式、实体名称后缀差异等" },
  { id: "other", label: "其他 / 自定义", hint: "在备注里说明" },
];

function loadJson(path: string): AnyRecord {
  const text = readFileSync(path, "utf8");
  return JSON.parse(text) as AnyRecord;
}

function clipString(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}… [已截断 ${value.length - maxLength} 字符，完整内容见 Phoenix Trace 或原始报告]`;
}

function trimDeep(value: unknown, maxString = 3200, depth = 0): unknown {
  if (typeof value === "string") return clipString(value, maxString);
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return "[depth truncated]";
  if (Array.isArray(value)) return value.slice(0, 60).map((item) => trimDeep(item, maxString, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = trimDeep(item, maxString, depth + 1);
  }
  return out;
}

function parseToolResult(raw: unknown): unknown {
  if (typeof raw !== "string") return trimDeep(raw, 3000);
  const text = raw.trim();
  if (!text) return "";
  try {
    const outer = JSON.parse(text) as AnyRecord;
    if (outer && outer.role === "toolResult" && Array.isArray(outer.content)) {
      const inner = outer.content
        .map((part: AnyRecord) => (typeof part?.text === "string" ? part.text : typeof part?.json === "object" ? JSON.stringify(part.json) : ""))
        .filter(Boolean)
        .join("\n");
      const innerTrim = inner.trim();
      if (!innerTrim) return trimDeep(outer, 3000);
      try {
        return trimDeep(JSON.parse(innerTrim), 3000);
      } catch {
        return clipString(innerTrim, 5000);
      }
    }
    return trimDeep(outer, 3000);
  } catch {
    return clipString(text, 5000);
  }
}

function cleanTranscript(raw: unknown): Array<{ role: string; content: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.map((item: AnyRecord) => ({
    role: String(item?.role ?? "assistant"),
    content: clipString(String(item?.content ?? ""), 30000),
  }));
}

function cleanToolCalls(raw: unknown): AnyRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((call: AnyRecord, index: number) => ({
    index: index + 1,
    tool_call_id: String(call?.tool_call_id ?? call?.id ?? ""),
    name: String(call?.name ?? "unknown"),
    args: trimDeep(call?.args ?? {}, 4000),
    result: parseToolResult(call?.result),
    is_error: Boolean(call?.is_error) || String(call?.result ?? "").includes("\"ok\":false"),
  }));
}

function cleanUserActions(raw: unknown): AnyRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((action: AnyRecord) => ({
    index: Number(action?.index ?? 0),
    tool: String(action?.tool ?? ""),
    ok: Boolean(action?.ok),
    ...(action?.error ? { error: String(action.error) } : {}),
    args: trimDeep(action?.args ?? {}, 3000),
    result: trimDeep(action?.result ?? null, 3000),
    ...(action?.clock ? { clock: String(action.clock) } : {}),
    ...(action?.target ? { target: trimDeep(action.target, 600) } : {}),
  }));
}

function cleanChanges(raw: unknown): AnyRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((change: AnyRecord) => ({
    id: Number(change?.id ?? 0),
    at: String(change?.at ?? ""),
    actor: String(change?.actor ?? ""),
    summary: String(change?.summary ?? ""),
    type: String(change?.type ?? ""),
    record_id: Number(change?.record_id ?? 0),
    op: String(change?.op ?? ""),
    before: change?.before === null || change?.before === undefined ? null : trimDeep(change.before, 2600),
    after: change?.after === null || change?.after === undefined ? null : trimDeep(change.after, 2600),
    ...(change?.undone_at ? { undone_at: String(change.undone_at) } : {}),
  }));
}

function summarizeDiff(raw: unknown): AnyRecord {
  const diff = raw && typeof raw === "object" ? raw as AnyRecord : {};
  const compactRecords = (items: unknown) => Array.isArray(items)
    ? items.map((item: AnyRecord) => ({ type: String(item?.type ?? ""), id: Number(item?.id ?? 0), ...(item?.title ? { title: String(item.title) } : {}) }))
    : [];
  return {
    added: compactRecords(diff.added),
    modified: Array.isArray(diff.modified)
      ? diff.modified.map((item: AnyRecord) => ({
          before: { type: String(item?.before?.type ?? ""), id: Number(item?.before?.id ?? 0) },
          after: { type: String(item?.after?.type ?? ""), id: Number(item?.after?.id ?? 0) },
        }))
      : [],
    removed: compactRecords(diff.removed),
  };
}

function cleanChecks(raw: unknown): AnyRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((check: AnyRecord) => ({
    id: String(check?.id ?? ""),
    type: String(check?.type ?? ""),
    pass: Boolean(check?.pass),
    explanation: String(check?.explanation ?? ""),
    ...(check?.description ? { description: String(check.description) } : {}),
    ...(check?.session_id ? { session_id: String(check.session_id) } : {}),
  }));
}

function cleanSummary(raw: unknown): AnyRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as AnyRecord;
  return {
    label: String(item.label ?? ""),
    score: Number(item.score ?? 0),
    explanation: String(item.explanation ?? ""),
  };
}

function normalizeSession(session: AnyRecord): AnyRecord {
  return {
    session_id: String(session?.session_id ?? session?.id ?? ""),
    title: String(session?.title ?? ""),
    clock: String(session?.clock ?? ""),
    timezone: String(session?.timezone ?? ""),
    ok: Boolean(session?.ok),
    status: String(session?.status ?? ""),
    stop_reason: String(session?.stop_reason ?? ""),
    terminal_state: String(session?.terminal_state ?? ""),
    turns_executed: Number(session?.turns_executed ?? 0),
    errors: Array.isArray(session?.errors) ? session.errors.map(String) : [],
    cards: trimDeep(session?.cards ?? [], 600),
    pending_input_request: trimDeep(session?.pending_input_request ?? null, 1600),
    approval_triggered: Boolean(session?.approval_triggered),
    user_sim: trimDeep(session?.user_sim ?? null, 1200),
    metrics: trimDeep(session?.metrics ?? null, 1200),
    external: trimDeep(session?.external ?? null, 1600),
    transcript: cleanTranscript(session?.transcript),
    assistant_messages: Array.isArray(session?.assistant_messages) ? session.assistant_messages.map((m: unknown) => clipString(String(m ?? ""), 30000)) : [],
    user_actions: cleanUserActions(session?.user_actions),
    tool_calls: cleanToolCalls(session?.tool_calls),
    changes: cleanChanges(session?.changes),
    db_diff: summarizeDiff(session?.db_diff),
  };
}

function buildTrace(caseReport: AnyRecord, meta: AnyRecord, source: AnyRecord, track: "A" | "B"): AnyRecord {
  const trial = Array.isArray(caseReport.trials) ? caseReport.trials[0] ?? {} : {};
  const output = (trial.output ?? caseReport.output ?? {}) as AnyRecord;
  const trace: AnyRecord = {
    id: `${meta.model_key}::${String(caseReport.case_id ?? "")}`,
    case_id: String(caseReport.case_id ?? ""),
    model_key: String(meta.model_key),
    model_family: String(meta.model_family),
    model: String(source.model ?? ""),
    track,
    title: String(caseReport.title ?? ""),
    capability: String(caseReport.capability ?? ""),
    scenario: String(caseReport.scenario ?? ""),
    passed: Boolean(trial.passed ?? caseReport.passed),
    run_health: cleanSummary(trial.run_health ?? caseReport.run_health),
    case_contract: cleanSummary(trial.case_contract ?? caseReport.case_contract),
    rubric_judge: cleanSummary(trial.rubric_judge ?? caseReport.rubric_judge),
    checks: cleanChecks(trial.checks ?? caseReport.checks),
    trace_id: String(trial.trace_id ?? caseReport.trace_id ?? ""),
    run_error: trial.run_error ?? caseReport.run_error ?? null,
    source: {
      experiment_name: String(source.experiment_name ?? ""),
      experiment_url: String(source.experiment_url ?? ""),
      report_file: String(source.report_file ?? ""),
      report_generated_at: String(source.report_generated_at ?? ""),
      dataset_file: String(source.dataset_file ?? ""),
      dataset_version: String(source.dataset_version ?? ""),
      model: String(source.model ?? ""),
      user_sim_model: String(source.user_sim_model ?? ""),
      user_sim_source: String(source.user_sim_source ?? ""),
      judge_model: String(source.judge_model ?? ""),
      judge_source: String(source.judge_source ?? ""),
      temperature: source.temperature ?? null,
      git_commit: String(source.git_commit ?? ""),
      git_dirty: Boolean(source.git_dirty),
      trials: Number(source.trials ?? 1),
    },
  };
  if (track === "A") {
    trace.mode = "single";
    trace.session = normalizeSession({
      session_id: "case",
      title: String(caseReport.title ?? ""),
      clock: "",
      timezone: "",
      ok: output.ok,
      status: output.status,
      stop_reason: output.stop_reason,
      terminal_state: output.terminal_state,
      turns_executed: output.turns_executed,
      errors: output.errors,
      cards: output.cards,
      pending_input_request: output.pending_input_request,
      approval_triggered: output.approval_triggered,
      user_sim: output.user_sim,
      metrics: output.metrics,
      external: output.external,
      transcript: output.transcript,
      assistant_messages: output.assistant_messages,
      user_actions: output.user_actions,
      tool_calls: output.tool_calls,
      changes: output.changes,
      db_diff: output.db_diff,
      ...(output.assistant_message ? { assistant_messages: output.assistant_messages ?? [output.assistant_message] } : {}),
    });
    trace.assistant_message = String(output.assistant_message ?? "");
  } else {
    trace.mode = "timeline";
    trace.sessions = Array.isArray(output.sessions) ? output.sessions.map((session: AnyRecord) => normalizeSession(session)) : [];
    trace.timeline = {
      ok: Boolean(output.ok),
      status: String(output.status ?? ""),
      stop_reason: String(output.stop_reason ?? ""),
      terminal_state: String(output.terminal_state ?? ""),
      errors: Array.isArray(output.errors) ? output.errors.map(String) : [],
      turns_executed: Number(output.turns_executed ?? 0),
      conversation_id: output.conversation_id ?? null,
    };
  }
  return trace;
}

function buildCaseReferences(trackA: AnyRecord, trackB: AnyRecord): Record<string, AnyRecord> {
  const refs: Record<string, AnyRecord> = {};
  for (const item of trackA.cases ?? []) {
    const input = item.input ?? {};
    refs[String(item.id)] = {
      id: String(item.id),
      track: "A",
      title: String(item.title ?? ""),
      capability: String(item.capability ?? ""),
      scenario: String(item.scenario ?? ""),
      reference: {
        description: String(item.expected?.description ?? ""),
        expected_terminal_state: item.expected?.expected_terminal_state ?? null,
        expected_hitl: item.expected?.expected_hitl ?? null,
        userSim: item.input?.userSim ?? null,
        checks: item.expected?.checks ?? [],
        rubrics: item.expected?.rubrics ?? [],
        context: input.context ?? null,
      },
    };
  }
  for (const timeline of trackB.timelines ?? []) {
    const sessions: Record<string, AnyRecord> = {};
    for (const session of timeline.input?.sessions ?? []) {
      sessions[String(session.id)] = {
        session_id: String(session.id),
        title: String(session.title ?? ""),
        clock: String(session.clock ?? ""),
        userSim: session.userSim ?? null,
        expected: session.expected ?? null,
        injectFakes: session.injectFakes ?? null,
      };
    }
    refs[String(timeline.id)] = {
      id: String(timeline.id),
      track: "B",
      title: String(timeline.title ?? ""),
      capability: String(timeline.capability ?? ""),
      scenario: String(timeline.scenario ?? ""),
      reference: {
        description: String(timeline.expected?.description ?? ""),
        expected_terminal_state: timeline.expected?.expected_terminal_state ?? null,
        expected_hitl: timeline.expected?.expected_hitl ?? null,
        context: timeline.input?.context ?? null,
        sessions,
      },
    };
  }
  return refs;
}

function reportSource(report: AnyRecord, reportFile: string): AnyRecord {
  const meta = report.experiment?.metadata ?? {};
  return {
    experiment_name: String(report.experiment?.name ?? ""),
    experiment_url: String(report.experiment?.url ?? ""),
    report_file: reportFile,
    report_generated_at: String(report.generated_at ?? ""),
    dataset_file: String(report.dataset?.file ?? ""),
    dataset_version: String(report.dataset?.version ?? meta.dataset_version ?? ""),
    model: String(meta.agent_model ?? ""),
    user_sim_model: String(meta.user_sim_model ?? ""),
    user_sim_source: String(meta.user_sim_source ?? ""),
    judge_model: String(meta.judge_model ?? ""),
    judge_source: String(meta.judge_source ?? ""),
    temperature: meta.temperature ?? null,
    git_commit: String(meta.git_commit ?? ""),
    git_dirty: Boolean(meta.git_dirty),
    trials: Number(meta.trials ?? report.summary?.trials ?? 1),
  };
}

function deterministicShuffle<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let state = seed >>> 0 || 1;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function buildAcceptedTraceBundle(options: { sample?: number; seed?: number } = {}): AnyRecord {
  const trackA = loadJson(join(EVALS_DIR, "datasets/matrix/track-a-slices.json"));
  const trackB = loadJson(join(EVALS_DIR, "datasets/matrix/track-b-timelines.json"));
  const cases = buildCaseReferences(trackA, trackB);
  const traces: AnyRecord[] = [];
  const sourceSummary: AnyRecord[] = [];

  for (const group of ACCEPTED_GROUPS) {
    const basePath = join(RUNS_DIR, group.base);
    if (!existsSync(basePath)) throw new Error(`缺少基准运行报告：${basePath}`);
    const baseReport = loadJson(basePath);
    const baseSource = reportSource(baseReport, `runs/${group.base}`);
    const baseMeta = baseReport.experiment?.metadata ?? {};
    const meta = { model_key: group.model_key, model_family: group.model_family, model: baseSource.model };

    const byCase = new Map<string, { report: AnyRecord; source: AnyRecord }>();
    for (const item of baseReport.cases ?? []) {
      byCase.set(String(item.case_id), { report: item, source: baseSource });
    }
    sourceSummary.push({ group: `${group.model_key}-track-${group.track}`, role: "base", report: `runs/${group.base}`, experiment: baseSource.experiment_name, cases: byCase.size });

    for (const overrideFile of group.overrides) {
      const overridePath = join(RUNS_DIR, overrideFile);
      if (!existsSync(overridePath)) throw new Error(`缺少覆盖运行报告：${overridePath}`);
      const overrideReport = loadJson(overridePath);
      const overrideSource = reportSource(overrideReport, `runs/${overrideFile}`);
      let replaced = 0;
      for (const item of overrideReport.cases ?? []) {
        const caseId = String(item.case_id);
        if (!byCase.has(caseId)) continue;
        byCase.set(caseId, { report: item, source: overrideSource });
        replaced += 1;
      }
      sourceSummary.push({ group: `${group.model_key}-track-${group.track}`, role: "override", report: `runs/${overrideFile}`, experiment: overrideSource.experiment_name, cases: replaced });
    }

    const traceList = [...byCase.values()].map(({ report, source }) => buildTrace(report, meta, source, group.track));
    traceList.sort((a, b) => String(a.case_id).localeCompare(String(b.case_id)));
    traces.push(...traceList);
  }

  let finalTraces = traces;
  const sample = options.sample && options.sample > 0 ? Math.min(traces.length, Math.floor(options.sample)) : null;
  if (sample) {
    finalTraces = deterministicShuffle(traces, options.seed ?? 20261219).slice(0, sample);
  }

  return {
    schema: "offeru-review-traces/v1",
    generatedAt: new Date().toISOString(),
    stage: "Stage 2C",
    models: ["deepseek-v4.1-flash", "mimo-v2.6-flash"],
    failureTags: REVIEW_FAILURE_TAGS,
    sourceSummary,
    cases,
    traces: finalTraces,
    meta: {
      totalAvailable: traces.length,
      exported: finalTraces.length,
      sampled: Boolean(sample),
      sample: sample ?? null,
      seed: sample ? (options.seed ?? 20261219) : null,
      note: "Accepted runs: Track A deepseek -02; Track A mimo -02 + -03-retry overrides; Track B deepseek -02 + overseas-03 override; Track B mimo -01. Old harness/raw network-failure runs stay in evals/runs for audit but are not part of this review set.",
    },
  };
}

function parseArgs(argv: string[]): { out: string; sample?: number; seed?: number } {
  let out = DEFAULT_OUT;
  let sample: number | undefined;
  let seed: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") {
      const value = argv[index + 1];
      if (!value) throw new Error("--out 需要输出路径");
      out = resolve(process.cwd(), value);
      index += 1;
    } else if (arg === "--sample") {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1) throw new Error("--sample 需要正整数");
      sample = value;
      index += 1;
    } else if (arg === "--seed") {
      const value = Number(argv[index + 1]);
      if (!Number.isFinite(value) || value < 0) throw new Error("--seed 需要非负数字");
      seed = Math.floor(value);
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: tsx harness/export-review-traces.ts [--out review/stage2c-traces.json] [--sample N --seed S]");
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { out, sample, seed };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const bundle = buildAcceptedTraceBundle({ sample: args.sample, seed: args.seed });
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(bundle), "utf8");
  const sizeKb = Math.round(Buffer.byteLength(JSON.stringify(bundle), "utf8") / 1024);
  console.log(`Trace bundle written: ${args.out} (${sizeKb} KB, ${bundle.traces.length}/${bundle.meta.totalAvailable} traces${bundle.meta.sampled ? `, deterministic sample seed=${bundle.meta.seed}` : ""})`);
  const counts: Record<string, { total: number; passed: number; failed: number }> = {};
  for (const trace of bundle.traces) {
    const key = `${trace.model_family} · Track ${trace.track}`;
    counts[key] ??= { total: 0, passed: 0, failed: 0 };
    counts[key].total += 1;
    if (trace.passed) counts[key].passed += 1;
    else counts[key].failed += 1;
  }
  for (const [key, count] of Object.entries(counts)) {
    console.log(`  ${key}: ${count.passed}/${count.total} passed (${count.failed} failed)`);
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
