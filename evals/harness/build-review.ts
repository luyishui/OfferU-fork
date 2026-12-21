// Builds the self-contained Stage 2B matrix review page (pure Node/TypeScript).
// Reads track-a-slices.json + track-b-timelines.json (+ optional latest fake run reports),
// normalizes seed refs / timeline sessions / check labels, and inlines everything into
// evals/review/matrix-review.html so the reviewer can open it directly in any browser.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  EvalCase,
  EvalDataset,
  EvalExpected,
  SandboxContext,
  SandboxFakes,
  TimelineCase,
  TimelineDataset,
  UserSimSpec,
  WorldSeed,
} from "../sandboxes/types.ts";

const EVALS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REVIEW_DIR = join(EVALS_DIR, "review");
const RUNS_DIR = join(EVALS_DIR, "runs");

type AnyRecord = Record<string, any>;

interface SeedRefInfo {
  ref: string;
  type: string;
  typeLabel: string;
  label: string;
  raw: AnyRecord;
}

interface NormalizedCheck {
  id: string;
  type: string;
  description?: string;
  [key: string]: unknown;
}

interface FakeRunStatus {
  passed: boolean;
  checksPassed: number;
  checksTotal: number;
  traceId: string | null;
  experimentUrl: string | null;
  experimentId: string | null;
  experimentName: string | null;
  ranAt: string | null;
  source: "fake";
  checks: Array<{ id: string; pass: boolean; explanation: string; description?: string; session_id?: string }>;
}

const TYPE_LABEL: Record<string, string> = {
  profile: "个人档案",
  job: "岗位",
  memory: "记忆",
  event: "日程/事项",
  doc: "文档",
};

function isObject(value: unknown): value is AnyRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function seedRefsOf(seed: WorldSeed): SeedRefInfo[] {
  const out: SeedRefInfo[] = [];
  const add = (type: string, raw: unknown) => {
    if (!isObject(raw)) return;
    const ref = typeof raw.seed_ref === "string" ? raw.seed_ref : "";
    if (!ref) return;
    let label = "";
    if (type === "profile") label = String(raw.name ?? "").trim() || "（空档案）";
    else if (type === "job") label = `${String(raw.company ?? "?")} · ${String(raw.title ?? "?")}`;
    else if (type === "memory") label = `${String(raw.title ?? "（无标题）")} [${String(raw.kind ?? "note")}]`;
    else if (type === "event") label = `${String(raw.title ?? "（无标题）")} [${String(raw.kind ?? "todo")}]`;
    else if (type === "doc") label = `${String(raw.title ?? "（无标题）")} [${String(raw.kind ?? "note")}]`;
    out.push({ ref, type, typeLabel: TYPE_LABEL[type] ?? type, label, raw });
  };
  add("profile", seed.profile);
  for (const job of seed.jobs ?? []) add("job", job);
  for (const memory of seed.memories ?? []) add("memory", memory);
  for (const event of seed.events ?? []) add("event", event);
  for (const doc of seed.docs ?? []) add("doc", doc);
  return out;
}

function cloneFakes(fakes: SandboxFakes | undefined): SandboxFakes {
  if (!fakes) return {};
  return {
    ...(fakes.web ? { web: { pages: [...(fakes.web.pages ?? [])], searches: [...(fakes.web.searches ?? [])] } } : {}),
    ...(fakes.mail ? { mail: { address: fakes.mail.address, messages: [...(fakes.mail.messages ?? [])] } } : {}),
    ...(fakes.files ? { files: { files: { ...(fakes.files.files ?? {}) } } } : {}),
  };
}

function mergeFakes(base: SandboxFakes, injected: SandboxFakes | undefined): SandboxFakes {
  if (!injected) return base;
  if (injected.web) {
    const pages = [...(base.web?.pages ?? [])];
    for (const page of injected.web.pages ?? []) {
      const index = pages.findIndex((item) => item.url === page.url);
      if (index >= 0) pages[index] = page;
      else pages.push(page);
    }
    base.web = { pages, searches: [...(base.web?.searches ?? []), ...(injected.web.searches ?? [])] };
  }
  if (injected.mail) {
    const messages = [...(base.mail?.messages ?? [])];
    const seen = new Set(messages.map((item) => item.id));
    for (const message of injected.mail.messages ?? []) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      messages.push(message);
    }
    base.mail = { address: base.mail?.address || injected.mail.address, messages };
  }
  if (injected.files?.files) {
    base.files = { files: { ...(base.files?.files ?? {}), ...injected.files.files } };
  }
  return base;
}

function loadJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function latestReport(needle: string): AnyRecord | null {
  if (!existsSync(RUNS_DIR)) return null;
  const candidates = readdirSync(RUNS_DIR)
    .filter((name) => name.endsWith(".json") && name.includes(needle))
    .sort();
  const file = candidates[candidates.length - 1];
  if (!file) return null;
  try {
    return loadJson<AnyRecord>(join(RUNS_DIR, file));
  } catch {
    return null;
  }
}

function normalizeChecks(expected: EvalExpected | undefined): { expected: AnyRecord; checks: NormalizedCheck[]; rubrics: AnyRecord[] } {
  const raw = isObject(expected) ? expected as AnyRecord : {};
  const checks = Array.isArray(raw.checks) ? raw.checks.map((item) => cloneJson(item) as NormalizedCheck) : [];
  const rubrics = Array.isArray(raw.rubrics) ? raw.rubrics.map((item) => cloneJson(item) as AnyRecord) : [];
  const { checks: _checks, rubrics: _rubrics, ...rest } = raw;
  return { expected: rest, checks, rubrics };
}

function buildFakeStatuses(): { slices: Map<string, FakeRunStatus>; timeline: Map<string, FakeRunStatus>; sessions: Map<string, FakeRunStatus> } {
  const slices = new Map<string, FakeRunStatus>();
  const timeline = new Map<string, FakeRunStatus>();
  const sessions = new Map<string, FakeRunStatus>();

  const slicesReport = latestReport("stage2b-fake-dual-control-slices");
  if (slicesReport) {
    const url = String(slicesReport.experiment?.url ?? "") || null;
    const experimentId = String(slicesReport.experiment?.id ?? "") || null;
    const experimentName = String(slicesReport.experiment?.name ?? "") || null;
    const ranAt = String(slicesReport.generated_at ?? "") || null;
    for (const item of Array.isArray(slicesReport.cases) ? slicesReport.cases : []) {
      const trials = Array.isArray(item.trials) ? item.trials : [];
      const first = trials[0];
      const checks = Array.isArray(first?.checks) ? first.checks : [];
      slices.set(String(item.case_id), {
        passed: trials.length > 0 && trials.every((trial: AnyRecord) => trial.passed === true),
        checksPassed: checks.filter((check: AnyRecord) => check.pass === true).length,
        checksTotal: checks.length,
        traceId: first?.trace_id ?? null,
        experimentUrl: url,
        experimentId,
        experimentName,
        ranAt,
        source: "fake",
        checks: checks.map((check: AnyRecord) => ({
          id: String(check.id),
          pass: Boolean(check.pass),
          explanation: String(check.explanation ?? ""),
          ...(check.description ? { description: String(check.description) } : {}),
          ...(check.session_id ? { session_id: String(check.session_id) } : {}),
        })),
      });
    }
  }

  const timelineReport = latestReport("stage2b-fake-timeline");
  if (timelineReport) {
    const url = String(timelineReport.experiment?.url ?? "") || null;
    const experimentId = String(timelineReport.experiment?.id ?? "") || null;
    const experimentName = String(timelineReport.experiment?.name ?? "") || null;
    const ranAt = String(timelineReport.generated_at ?? "") || null;
    for (const item of Array.isArray(timelineReport.cases) ? timelineReport.cases : []) {
      const trials = Array.isArray(item.trials) ? item.trials : [];
      const first = trials[0];
      const checks = Array.isArray(first?.checks) ? first.checks : [];
      const caseId = String(item.case_id);
      const totalPassed = trials.length > 0 && trials.every((trial: AnyRecord) => trial.passed === true);
      timeline.set(caseId, {
        passed: totalPassed,
        checksPassed: checks.filter((check: AnyRecord) => check.pass === true).length,
        checksTotal: checks.length,
        traceId: first?.trace_id ?? null,
        experimentUrl: url,
        experimentId,
        experimentName,
        ranAt,
        source: "fake",
        checks: checks.map((check: AnyRecord) => ({
          id: String(check.id),
          pass: Boolean(check.pass),
          explanation: String(check.explanation ?? ""),
          ...(check.description ? { description: String(check.description) } : {}),
          ...(check.session_id ? { session_id: String(check.session_id) } : {}),
        })),
      });
      const sessionIds = new Set<string>();
      for (const check of checks) if (check.session_id) sessionIds.add(String(check.session_id));
      for (const sessionId of sessionIds) {
        const sessionChecks = checks.filter((check: AnyRecord) => check.session_id === sessionId);
        sessions.set(`${caseId}:${sessionId}`, {
          passed: sessionChecks.length > 0 && sessionChecks.every((check: AnyRecord) => check.pass === true),
          checksPassed: sessionChecks.filter((check: AnyRecord) => check.pass === true).length,
          checksTotal: sessionChecks.length,
          traceId: first?.trace_id ?? null,
          experimentUrl: url,
          experimentId,
          experimentName,
          ranAt,
          source: "fake",
          checks: sessionChecks.map((check: AnyRecord) => ({
            id: String(check.id),
            pass: Boolean(check.pass),
            explanation: String(check.explanation ?? ""),
            ...(check.description ? { description: String(check.description) } : {}),
            ...(check.session_id ? { session_id: String(check.session_id) } : {}),
          })),
        });
      }
    }
  }
  return { slices, timeline, sessions };
}

function buildTrackA(dataset: EvalDataset, fakeSlices: Map<string, FakeRunStatus>): AnyRecord[] {
  return dataset.cases.map((caseDef: EvalCase) => {
    const input = caseDef.input as AnyRecord;
    const metadata = isObject(caseDef.metadata) ? caseDef.metadata : {};
    const dimensions = isObject(metadata.dimensions) ? metadata.dimensions : {};
    const { expected, checks, rubrics } = normalizeChecks(caseDef.expected);
    const context = input.context as SandboxContext;
    return {
      key: `A:${caseDef.id}`,
      track: "A",
      id: caseDef.id,
      title: caseDef.title,
      capability: caseDef.capability,
      scenario: caseDef.scenario,
      persona: String(metadata.persona ?? dimensions.persona ?? ""),
      metadata,
      dimensions,
      context,
      hitlPolicy: String(input.hitlPolicy ?? "stop_and_record"),
      turns: Array.isArray(input.turns) ? input.turns : [],
      userSim: (input.userSim as UserSimSpec | undefined) ?? null,
      fakes: (input.fakes as SandboxFakes | undefined) ?? {},
      worldSeed: input.worldSeed as WorldSeed,
      seedRefs: seedRefsOf(input.worldSeed as WorldSeed),
      expected,
      checks,
      rubrics,
      fakeResult: fakeSlices.get(caseDef.id) ?? null,
    };
  });
}

function buildTrackB(dataset: TimelineDataset, fakeTimeline: Map<string, FakeRunStatus>, fakeSessions: Map<string, FakeRunStatus>): AnyRecord[] {
  return dataset.timelines.map((timeline: TimelineCase) => {
    const input = timeline.input as AnyRecord;
    const metadata = isObject(timeline.metadata) ? timeline.metadata : {};
    const dimensions = isObject(metadata.dimensions) ? metadata.dimensions : {};
    const context = input.context as SandboxContext;
    const baselineFakes = cloneFakes(input.fakes as SandboxFakes | undefined);
    let accumulated = cloneFakes(baselineFakes);
    const { expected: timelineExpected, checks: timelineChecks, rubrics: timelineRubrics } = normalizeChecks(timeline.expected);
    const sessions = (timeline.input.sessions ?? []).map((session) => {
      const sessionRaw = session as AnyRecord;
      const injectFakes = (sessionRaw.injectFakes as SandboxFakes | undefined) ?? undefined;
      if (injectFakes) accumulated = mergeFakes(accumulated, cloneFakes(injectFakes));
      const sessionUserSim = (sessionRaw.userSim as UserSimSpec | undefined) ?? null;
      const declaredPolicy = typeof sessionRaw.hitlPolicy === "string" ? sessionRaw.hitlPolicy : null;
      const timelinePolicy = typeof input.hitlPolicy === "string" ? input.hitlPolicy : null;
      const effectivePolicy = declaredPolicy ?? timelinePolicy ?? (sessionUserSim ? "dual_control_simulator" : "stop_and_record");
      const { expected, checks, rubrics } = normalizeChecks(sessionRaw.expected as EvalExpected | undefined);
      return {
        key: `B:${timeline.id}:${session.id}`,
        timelineId: timeline.id,
        id: session.id,
        title: session.title,
        clock: session.clock,
        declared: {
          permissionMode: sessionRaw.permissionMode ?? null,
          maxSteps: sessionRaw.maxSteps ?? null,
          conversationJobRef: sessionRaw.conversationJobRef ?? null,
          hitlPolicy: declaredPolicy,
        },
        effective: {
          timezone: context.timezone,
          permissionMode: sessionRaw.permissionMode ?? context.permissionMode,
          maxSteps: sessionRaw.maxSteps ?? context.maxSteps ?? 12,
          conversationJobRef: sessionRaw.conversationJobRef ?? context.conversationJobRef ?? null,
          hitlPolicy: effectivePolicy,
          conversationIdNote: `conv_tl_${timeline.id}_${session.id}`,
        },
        turns: Array.isArray(sessionRaw.turns) ? sessionRaw.turns : [],
        userSim: sessionUserSim,
        injectFakes: injectFakes ?? null,
        accumulatedFakes: cloneFakes(accumulated),
        expected,
        checks,
        rubrics,
        fakeResult: fakeSessions.get(`${timeline.id}:${session.id}`) ?? null,
      };
    });
    return {
      key: `B:${timeline.id}`,
      track: "B",
      id: timeline.id,
      title: timeline.title,
      capability: timeline.capability,
      scenario: timeline.scenario,
      persona: String(timeline.persona ?? metadata.persona ?? ""),
      metadata,
      dimensions,
      context,
      hitlPolicy: typeof input.hitlPolicy === "string" ? input.hitlPolicy : null,
      worldSeed: input.worldSeed as WorldSeed,
      seedRefs: seedRefsOf(input.worldSeed as WorldSeed),
      baselineFakes,
      sessions,
      expected: timelineExpected,
      checks: timelineChecks,
      rubrics: timelineRubrics,
      fakeResult: fakeTimeline.get(timeline.id) ?? null,
    };
  });
}

function main(): void {
  const trackA = loadJson<EvalDataset>(join(EVALS_DIR, "datasets/matrix/track-a-slices.json"));
  const trackB = loadJson<TimelineDataset>(join(EVALS_DIR, "datasets/matrix/track-b-timelines.json"));
  const fakes = buildFakeStatuses();
  const cases = buildTrackA(trackA, fakes.slices);
  const timelines = buildTrackB(trackB, fakes.timeline, fakes.sessions);
  const domainCounts: Record<string, number> = {};
  for (const item of cases) domainCounts[item.capability] = (domainCounts[item.capability] ?? 0) + 1;
  const data = {
    generatedAt: new Date().toISOString(),
    meta: {
      title: "OfferU Stage 2B 双轨评测集审阅页",
      gate: "Review Gate · 尚未运行真模型矩阵实验",
      trackA: { name: trackA.name, version: trackA.version, description: trackA.description },
      trackB: { name: trackB.name, version: trackB.version, description: trackB.description },
      counts: {
        trackACases: cases.length,
        trackBDomains: Object.keys(domainCounts).length,
        domainCounts,
        timelines: timelines.length,
        timelineSessions: timelines.reduce((sum, item) => sum + item.sessions.length, 0),
        tasks: cases.length + timelines.reduce((sum, item) => sum + item.sessions.length, 0),
        dualControlCases: cases.filter((item) => item.hitlPolicy === "dual_control_simulator").length,
        fakeVerifiedCases: cases.filter((item) => item.fakeResult?.passed).length + timelines.filter((item) => item.fakeResult?.passed).length,
      },
    },
    trackA: cases,
    trackB: timelines,
  };

  const template = readFileSync(join(REVIEW_DIR, "template.html"), "utf8");
  const css = readFileSync(join(REVIEW_DIR, "styles.css"), "utf8");
  const app = readFileSync(join(REVIEW_DIR, "app.js"), "utf8");
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  const html = template
    .split("/*__STYLES__*/").join(css)
    .split("/*__APP__*/").join(app)
    .split("__REVIEW_DATA__").join(json);
  mkdirSync(REVIEW_DIR, { recursive: true });
  const outPath = join(REVIEW_DIR, "matrix-review.html");
  writeFileSync(outPath, html, "utf8");
  const bytes = Buffer.byteLength(html, "utf8");
  console.log(`Review page written: ${outPath} (${(bytes / 1024).toFixed(1)} KB)`);
  console.log(`  Track A: ${cases.length} cases · Track B: ${timelines.length} timelines / ${data.meta.counts.timelineSessions} sessions · total tasks ${data.meta.counts.tasks}`);
}

main();
