// Shared loader, diff engine, and baseline comparator for OfferU Eval review UI.
// Used by both the dynamic local server (serve-live-review.ts) and the static HTML
// exporter (build-live-review.ts). Zero external dependencies.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EVALS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const RUNS_DIR = join(EVALS_DIR, "runs");
export const DATASETS_DIR = join(EVALS_DIR, "datasets");
export const MATRIX_DATASETS_DIR = join(DATASETS_DIR, "matrix");
export const REVIEW_DIR = join(EVALS_DIR, "review");
export const UI_DIR = join(REVIEW_DIR, "stage2c-ui");

export type AnyRecord = Record<string, any>;

export interface AcceptedGroup {
  key: string;
  model: string;
  track: "A" | "B";
  base: string;
  overrides: string[];
  datasetFile: string;
}

export interface RunSummary {
  filename: string;
  experiment: string;
  model: string;
  rawModel: string;
  runnerMode: string;
  isFake: boolean;
  track: "A" | "B" | "smoke" | "other";
  datasetName: string;
  datasetVersion: string;
  datasetKind: string;
  datasetFile: string;
  generatedAt: string;
  mtimeMs: number;
  sizeBytes: number;
  caseCount: number;
  passCount: number;
  passRate: number;
  isAccepted: boolean;
  acceptedRole: "base" | "override" | null;
}

export type BaselineDiffStatus = "regressed" | "fixed" | "unchanged_fail" | "unchanged_pass" | "new_case";

export interface BaselineSummary {
  regressed: number;
  fixed: number;
  unchanged_fail: number;
  unchanged_pass: number;
  new_case: number;
}

export const DEFAULT_ACCEPTED_GROUPS: AcceptedGroup[] = [
  {
    key: "deepseek",
    model: "deepseek-v4.1-flash",
    track: "A",
    base: "20261219-094522-stage2c-matrix-deepseek-track-a-02.json",
    overrides: [],
    datasetFile: "track-a-slices.json",
  },
  {
    key: "mimo",
    model: "mimo-v2.6-flash",
    track: "A",
    base: "20261219-103611-stage2c-matrix-mimo-v2.6-flash-track-a-02.json",
    overrides: ["20261219-120421-stage2c-matrix-mimo-v2.6-flash-track-a-03-retry.json"],
    datasetFile: "track-a-slices.json",
  },
  {
    key: "deepseek",
    model: "deepseek-v4.1-flash",
    track: "B",
    base: "20261219-081635-stage2c-matrix-deepseek-track-b-02.json",
    overrides: ["20261219-105745-stage2c-matrix-deepseek-track-b-overseas-03.json"],
    datasetFile: "track-b-timelines.json",
  },
  {
    key: "mimo",
    model: "mimo-v2.6-flash",
    track: "B",
    base: "20261219-091821-stage2c-matrix-mimo-v2.6-flash-track-b-01.json",
    overrides: [],
    datasetFile: "track-b-timelines.json",
  },
];

export const FAILURE_TAXONOMY_TAGS = [
  "P0:未确认噪声进简历",
  "P0:练习口嗨进记忆",
  "P1:只读分析越界写库",
  "P1:冷启动提前出简历",
  "P1:偏好/profile未沉淀",
  "P1:旧简历导入异常",
  "P2:草稿重复/缺确认卡",
  "P2:简历复用口径冲突",
  "Eval:断言误杀/需改题",
  "Judge:裁判误判",
];

const BAD_CHECK_TYPES = new Set(["text_absent_in_records", "assistant_text_absent"]);
const GOOD_CHECK_TYPES = new Set(["text_present_in_records", "assistant_text_contains"]);
const SKIP_DIFF_FIELDS = new Set(["type", "id", "updated_at", "created_at", "seed_ref", "job_ref"]);

const runMetaCache = new Map<string, { mtimeMs: number; size: number; summary: RunSummary }>();
const datasetJsonCache = new Map<string, { mtimeMs: number; data: AnyRecord }>();
let cachedPhoenixProject: { host: string; id: string; fetchedAt: number } | null = null;

function loadJson(path: string): AnyRecord {
  return JSON.parse(readFileSync(path, "utf8")) as AnyRecord;
}

function loadDatasetCached(path: string): AnyRecord | null {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  const hit = datasetJsonCache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.data;
  const data = loadJson(path);
  datasetJsonCache.set(path, { mtimeMs: st.mtimeMs, data });
  return data;
}

export function normalizeModelName(raw: unknown, fallback = "unknown"): string {
  const s = String(raw ?? "").trim();
  if (!s) return fallback;
  return s.includes("/") ? s.split("/").pop() || s : s;
}

export function loadAcceptedGroups(runsDir = RUNS_DIR): { groups: AcceptedGroup[]; fromConfig: boolean } {
  const cfgPath = join(runsDir, "accepted.json");
  if (existsSync(cfgPath)) {
    try {
      const raw = loadJson(cfgPath);
      const list = Array.isArray(raw) ? raw : Array.isArray(raw.groups) ? raw.groups : null;
      if (list && list.length) {
        return { groups: list as AcceptedGroup[], fromConfig: true };
      }
    } catch {
      // Fall through to defaults if accepted.json is malformed.
    }
  }
  return { groups: DEFAULT_ACCEPTED_GROUPS, fromConfig: false };
}

function inferModelFromReport(report: AnyRecord, filename: string): { model: string; rawModel: string } {
  const meta = (report.experiment?.metadata ?? {}) as AnyRecord;
  const raw = String(meta.agent_model ?? report.experiment?.model ?? report.model ?? "").trim();
  if (raw) return { model: normalizeModelName(raw), rawModel: raw };
  const lower = filename.toLowerCase();
  if (lower.includes("deepseek")) return { model: "deepseek-v4.1-flash", rawModel: "deepseek-v4.1-flash" };
  if (lower.includes("mimo")) return { model: "mimo-v2.6-flash", rawModel: "mimo-v2.6-flash" };
  if (lower.includes("fake")) return { model: "offeru-fake-1", rawModel: "fake-llm/offeru-fake-1" };
  return { model: "unknown-model", rawModel: "" };
}

function inferTrack(report: AnyRecord, filename: string): "A" | "B" | "smoke" | "other" {
  const ds = (report.dataset ?? {}) as AnyRecord;
  const kind = String(ds.kind ?? "").toLowerCase();
  const name = String(ds.name ?? "").toLowerCase();
  const file = String(ds.file ?? "").toLowerCase();
  const lower = filename.toLowerCase();
  if (kind === "timelines" || name.includes("track-b") || file.includes("track-b") || lower.includes("track-b") || lower.includes("timeline")) {
    return "B";
  }
  if (name.includes("track-a") || file.includes("track-a") || lower.includes("track-a") || lower.includes("slices")) {
    return "A";
  }
  if (name.includes("smoke") || file.includes("smoke") || lower.includes("smoke")) {
    return "smoke";
  }
  const cases = Array.isArray(report.cases) ? (report.cases as AnyRecord[]) : [];
  const firstOut = cases[0]?.trials?.[0]?.output ?? cases[0]?.output;
  if (Array.isArray(firstOut?.sessions) && firstOut.sessions.length > 1) return "B";
  return "other";
}

function isCasePassed(item: AnyRecord): boolean {
  const trial = Array.isArray(item.trials) ? item.trials[0] : null;
  if (trial && typeof trial.passed === "boolean") return trial.passed;
  if (typeof item.passed === "boolean") return item.passed;
  if (typeof item.pass_at_k === "number") return item.pass_at_k >= 1;
  if (item.case_contract?.label && item.run_health?.label) {
    const rubricOk = !item.rubric_judge || item.rubric_judge.label === "pass";
    return item.run_health.label === "pass" && item.case_contract.label === "pass" && rubricOk;
  }
  return false;
}
function canonical(value: unknown): string {
  if (value === undefined) return "__undefined__";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
}

function formatFieldValue(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function toText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function parseToolResult(raw: unknown): unknown {
  if (raw == null) return null;
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const outer = JSON.parse(trimmed) as AnyRecord;
    if (outer && outer.role === "toolResult" && Array.isArray(outer.content)) {
      const innerText = outer.content
        .map((part: AnyRecord) => {
          if (typeof part?.text === "string") return part.text;
          if (part?.json !== undefined) return JSON.stringify(part.json);
          return "";
        })
        .filter(Boolean)
        .join("\n")
        .trim();
      if (!innerText) return outer;
      try {
        return JSON.parse(innerText);
      } catch {
        return innerText;
      }
    }
    return outer;
  } catch {
    return raw;
  }
}

function cleanRecord(raw: AnyRecord | null | undefined, type: string, id: number | string): AnyRecord {
  const { seed_ref: _seedRef, job_ref: _jobRef, ...rest } = raw ?? {};
  return { ...rest, type, id };
}

export function buildSeedWorld(
  seed: AnyRecord | undefined,
  seedRefs: Record<string, { type: string; id: number }> | undefined,
): Map<string, AnyRecord> {
  const world = new Map<string, AnyRecord>();
  if (!seed) return world;
  const refs = seedRefs ?? {};
  const add = (type: string, raw: AnyRecord | undefined) => {
    if (!raw || typeof raw !== "object") return;
    const ref = typeof raw.seed_ref === "string" ? raw.seed_ref : "";
    const mapped = ref ? refs[ref] : null;
    const id = mapped?.id ?? raw.id;
    if (id === undefined || id === null) return;
    const rec = cleanRecord(raw, type, id);
    if (typeof raw.job_ref === "string" && refs[raw.job_ref]) rec.job_id = refs[raw.job_ref].id;
    world.set(type + ":" + String(id), rec);
  };
  add("profile", seed.profile);
  for (const job of seed.jobs ?? []) add("job", job);
  for (const memory of seed.memories ?? []) add("memory", memory);
  for (const event of seed.events ?? []) add("event", event);
  for (const doc of seed.docs ?? []) add("doc", doc);
  return world;
}

export function applySessionChanges(
  state: Map<string, AnyRecord>,
  changes: AnyRecord[],
): { worldBefore: Map<string, AnyRecord>; worldAfter: Map<string, AnyRecord> } {
  const worldBefore = new Map(state);
  const worldAfter = new Map(state);
  const touchedBefore = new Set<string>();
  for (const change of changes ?? []) {
    const type = String(change?.type ?? "");
    const id = change?.record_id;
    if (!type || id === undefined || id === null) continue;
    const key = type + ":" + String(id);
    if (!touchedBefore.has(key)) {
      touchedBefore.add(key);
      if (change.before != null && typeof change.before === "object") {
        worldBefore.set(key, cleanRecord(change.before as AnyRecord, type, id));
      } else {
        worldBefore.delete(key);
      }
    }
    if (change.after == null) worldAfter.delete(key);
    else if (typeof change.after === "object") worldAfter.set(key, cleanRecord(change.after as AnyRecord, type, id));
  }
  return { worldBefore, worldAfter };
}

function keywordList(checks: AnyRecord[], types: Set<string>): string[] {
  const values = new Set<string>();
  for (const check of checks ?? []) {
    if (!types.has(String(check?.type ?? ""))) continue;
    for (const value of check.values ?? []) {
      const text = String(value ?? "").trim();
      if (text) values.add(text);
    }
  }
  return [...values];
}

export function extractKeywords(expected: AnyRecord | undefined): { bad: string[]; good: string[] } {
  const checks = Array.isArray(expected?.checks) ? expected!.checks : [];
  return {
    bad: keywordList(checks, BAD_CHECK_TYPES),
    good: keywordList(checks, GOOD_CHECK_TYPES),
  };
}

const SYSTEM_SYNC_METADATA_FIELDS = new Set([
  "application_cycle",
  "series_key",
  "previous_job_id",
  "mail_threads",
  "latest_mail_at",
]);

export type FieldDiff = { field: string; before: string; after: string; system_metadata?: boolean };
export type EntityDiffResult = {
  memories: AnyRecord[];
  docs: AnyRecord[];
  jobs: AnyRecord[];
  mail: AnyRecord[];
  historical_alerts: {
    memories: AnyRecord[];
    docs: AnyRecord[];
    jobs: AnyRecord[];
    mail: AnyRecord[];
  };
};

export function computeFieldDiffs(
  before: AnyRecord | undefined,
  after: AnyRecord | undefined,
): FieldDiff[] {
  const b = before ?? {};
  const a = after ?? {};
  const keys = Array.from(new Set([...Object.keys(b), ...Object.keys(a)]));
  const diffs: FieldDiff[] = [];
  for (const field of keys) {
    if (SKIP_DIFF_FIELDS.has(field)) continue;
    if (canonical(b[field]) === canonical(a[field])) continue;
    diffs.push({
      field,
      before: formatFieldValue(b[field]),
      after: formatFieldValue(a[field]),
      ...(SYSTEM_SYNC_METADATA_FIELDS.has(field) ? { system_metadata: true } : {}),
    });
  }
  return diffs;
}

function containsKeyword(record: AnyRecord | undefined, keywords: readonly string[]): boolean {
  if (!record || !keywords.length) return false;
  const haystack = JSON.stringify(record).toLowerCase();
  return keywords.some((word) => word && haystack.includes(word.toLowerCase()));
}

function entityBucket(type: string, record: AnyRecord | undefined): "memories" | "docs" | "jobs" | "mail" | null {
  if (type === "memory") return "memories";
  if (type === "job") return "jobs";
  if (type === "doc") return record?.kind === "email" ? "mail" : "docs";
  return null;
}

function previewItem(
  bucket: "memories" | "docs" | "jobs" | "mail",
  record: AnyRecord,
  op: "added" | "modified" | "deleted" | "alert",
  fields: FieldDiff[],
  alert: boolean,
): AnyRecord {
  const id = record.id ?? null;
  const systemMetadataOnly = fields.length > 0 && fields.every((field) => field.system_metadata === true);
  if (bucket === "memories") {
    return {
      op, id,
      title: String(record.title ?? "未命名记忆"),
      kind: String(record.kind ?? "note"),
      confirmed: record.confirmed === true ? true : record.confirmed === false ? false : null,
      body: String(record.body ?? ""),
      content: String(record.body ?? record.quote ?? ""),
      source: record.source ?? null,
      quote: record.quote ?? null,
      fields, alert, system_metadata_only: systemMetadataOnly,
    };
  }
  if (bucket === "docs") {
    const content = record.body ?? record.content ?? (record.resume ? JSON.stringify(record.resume, null, 2) : "");
    return {
      op, id,
      title: String(record.title ?? "未命名文档"),
      kind: String(record.kind ?? "note"),
      job_id: record.job_id ?? null,
      body: String(record.body ?? ""),
      content: toText(content),
      fields, alert, system_metadata_only: systemMetadataOnly,
    };
  }
  if (bucket === "jobs") {
    const content = [record.jd, record.notes, record.posting ? JSON.stringify(record.posting, null, 2) : ""].filter(Boolean).join("\n\n");
    return {
      op, id,
      title: [record.company, record.title].filter(Boolean).join(" · ") || String(record.title ?? "未命名岗位"),
      company: String(record.company ?? ""),
      status: String(record.status ?? ""),
      city: String(record.city ?? ""),
      jd: record.jd ?? "",
      notes: record.notes ?? "",
      posting: record.posting ?? null,
      content: toText(content),
      fields, alert, system_metadata_only: systemMetadataOnly,
    };
  }
  const rawTo = record.to ?? record.to_addresses ?? record.recipient ?? "";
  const to = Array.isArray(rawTo) ? rawTo.join(", ") : String(rawTo);
  const sent = Boolean(record.sent_at) || record.sent === true;
  return {
    op, id,
    title: String(record.title ?? record.subject ?? record.to ?? "未命名邮件"),
    subject: String(record.subject ?? record.title ?? ""),
    to,
    cc: Array.isArray(record.cc) ? record.cc.join(", ") : String(record.cc ?? ""),
    kind: String(record.kind ?? "email"),
    job_id: record.job_id ?? null,
    sent,
    sent_at: record.sent_at ?? null,
    body: String(record.body ?? record.text ?? ""),
    content: String(record.body ?? record.text ?? ""),
    fields, alert, system_metadata_only: systemMetadataOnly,
  };
}

export function buildEntityDiff(
  worldBefore: Map<string, AnyRecord>,
  worldAfter: Map<string, AnyRecord>,
  badKeywords: readonly string[],
): EntityDiffResult {
  const buckets = ["memories", "docs", "jobs", "mail"] as const;
  const out: EntityDiffResult = {
    memories: [], docs: [], jobs: [], mail: [],
    historical_alerts: { memories: [], docs: [], jobs: [], mail: [] },
  };
  const keys = Array.from(new Set([...worldBefore.keys(), ...worldAfter.keys()]));
  for (const key of keys) {
    const before = worldBefore.get(key);
    const after = worldAfter.get(key);
    if (!before && !after) continue;
    const type = String((after ?? before)?.type ?? key.split(":")[0]);
    const bucket = entityBucket(type, after ?? before);
    if (!bucket) continue;
    let op: "added" | "modified" | "deleted" | "alert";
    let record: AnyRecord;
    let fields: FieldDiff[] = [];
    if (!before && after) {
      op = "added"; record = after;
    } else if (before && !after) {
      op = "deleted"; record = before;
    } else {
      record = after!;
      fields = computeFieldDiffs(before, after);
      if (fields.length) op = "modified";
      else {
        // Unchanged this run: keep it only as a collapsed historical keyword reminder, never
        // count it as a current write. This is what made an old 99.7% memory look newly created.
        const isAlert = containsKeyword(after, badKeywords);
        if (!isAlert) continue;
        out.historical_alerts[bucket].push(previewItem(bucket, after!, "alert", [], true));
        continue;
      }
    }
    const alert = containsKeyword(record, badKeywords);
    out[bucket].push(previewItem(bucket, record, op, fields, alert));
  }
  for (const bucket of buckets) {
    const sortById = (items: AnyRecord[]) => {
      items.sort((a, b) => {
        const na = Number(a.id);
        const nb = Number(b.id);
        if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
        return String(a.id).localeCompare(String(b.id));
      });
    };
    sortById(out[bucket]);
    sortById(out.historical_alerts[bucket]);
  }
  return out;
}
function extractErrorText(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result.slice(0, 300);
  if (typeof result === "object") {
    const obj = result as AnyRecord;
    const err = obj.error ?? obj.errors ?? obj.message;
    if (typeof err === "string") return err.slice(0, 300);
    if (err && typeof err === "object") {
      const inner = (err as AnyRecord).message ?? (err as AnyRecord).error;
      if (typeof inner === "string") return inner.slice(0, 300);
    }
    if (obj.ok === false) return JSON.stringify(obj).slice(0, 300);
  }
  return "";
}

function compactArgsSummary(args: AnyRecord | undefined): string {
  if (!args || typeof args !== "object") return "";
  const parts: string[] = [];
  if (typeof args.action === "string") parts.push("action=" + args.action);
  if (typeof args.type === "string") parts.push("type=" + args.type);
  if (args.query !== undefined) parts.push("query=" + String(args.query).slice(0, 80));
  if (args.path !== undefined) parts.push("path=" + String(args.path).slice(0, 80));
  if (args.capability !== undefined) parts.push("capability=" + String(args.capability).slice(0, 60));
  if (args.id !== undefined) parts.push("id=" + String(args.id));
  if (args.job_id !== undefined) parts.push("job_id=" + String(args.job_id));
  if (Array.isArray(args.ids)) parts.push("ids=" + String(args.ids.length));
  if (args.name !== undefined) parts.push("name=" + String(args.name).slice(0, 60));
  if (!parts.length) {
    const keys = Object.keys(args);
    if (keys.length) parts.push(keys.slice(0, 4).join(","));
  }
  return parts.join(" · ");
}

function summarizeToolCall(name: string, args: AnyRecord, result: unknown, isError: boolean): { severity: string; risk: string; summary: string; role?: "card" } {
  const isFail = isError || (result != null && typeof result === "object" && (result as AnyRecord).ok === false);
  const errorText = isFail ? (extractErrorText(result) || "工具返回错误") : "";
  if (errorText) {
    return { severity: "danger", risk: "报错", summary: name + " 调用失败：" + errorText };
  }
  switch (name) {
    case "request_user_input":
      return { severity: "card", risk: "确认卡", summary: "询问用户：" + String(args.question ?? args.reason ?? "等待用户回答").replace(/\s+/g, " ").slice(0, 160), role: "card" };
    case "draft_email": {
      const obj = (result && typeof result === "object" ? result : {}) as AnyRecord;
      const to = toText(args.to ?? obj.to ?? "");
      const subject = String(args.subject ?? obj.subject ?? "");
      return { severity: "card", risk: "邮件草稿", summary: "邮件草稿 draft_email · job=" + String(args.job_id ?? obj.job_id ?? "?") + (to ? " · to=" + to : "") + (subject ? " · " + subject : "") };
    }
    case "mail": {
      const action = String(args.action ?? "");
      const obj = (result && typeof result === "object" ? result : {}) as AnyRecord;
      if (["list", "read"].includes(action)) {
        return { severity: "", risk: "", summary: "mail(" + action + ") 读取 · " + compactArgsSummary(args) };
      }
      const to = toText(args.to ?? obj.to ?? "");
      const subject = String(args.subject ?? obj.subject ?? "");
      return {
        severity: action === "send" ? "danger" : "card",
        risk: action === "send" ? "发信" : "邮件草稿",
        summary: "mail(" + (action || "draft") + ")" + (obj.doc_id ? " · doc#" + String(obj.doc_id) : "") + (to ? " · to=" + to : "") + (subject ? " · " + subject : ""),
      };
    }
    case "save": {
      const data = (args.data && typeof args.data === "object" ? args.data : {}) as AnyRecord;
      const kind = data.kind || data.type || "";
      const title = data.title || data.company || "";
      return { severity: "warn", risk: "写库×1", summary: "写库 save · " + String(args.type ?? "record") + (kind ? " / " + String(kind) : "") + (title ? " · " + String(title).slice(0, 60) : "") + (args.id !== undefined ? " · id=" + String(args.id) : "") };
    }
    case "delete": {
      const obj = (result && typeof result === "object" ? result : {}) as AnyRecord;
      return { severity: "danger", risk: "写库/需审批", summary: "写库 delete · " + String(args.type ?? "record") + " #" + String(args.id ?? "") + (obj.status ? " · " + String(obj.status) : "") + " · " + String(args.reason ?? "").slice(0, 80) };
    }
    case "evaluate_jobs": {
      const count = Array.isArray(args.ids) ? args.ids.length : Number((result as AnyRecord | null)?.count ?? 1) || 1;
      return { severity: "danger", risk: "写库×" + String(count), summary: "写库 evaluate_jobs · " + String(count) + " 个岗位评估（新增评估文档/回写岗位）" };
    }
    case "tailor_resume":
    case "tailor_resume_grounded": {
      const obj = (result && typeof result === "object" ? result : {}) as AnyRecord;
      return { severity: "warn", risk: "写库×1", summary: "写库 " + name + " · job_id=" + String(args.job_id ?? args.id ?? "?") + (obj.doc_id ? " · doc#" + String(obj.doc_id) : "") };
    }
    case "add_job":
      return { severity: "warn", risk: "写库×1", summary: "写库 add_job · " + String(args.text ?? args.url ?? compactArgsSummary(args)).replace(/\s+/g, " ").slice(0, 100) };
    case "sync_inbox_emails":
      return { severity: "warn", risk: "写库", summary: "同步邮箱 sync_inbox_emails · 可能更新岗位/日程/草稿" };
    case "prepare_interview":
      return { severity: "", risk: "", summary: "读取 prepare_interview · job_id=" + String(args.job_id ?? "?") + "（声明只读）" };
    default:
      return { severity: "", risk: "", summary: name + (compactArgsSummary(args) ? " · " + compactArgsSummary(args) : "") };
  }
}

function buildToolItem(call: AnyRecord, index: number): AnyRecord {
  const name = String(call?.name ?? "unknown");
  const args = call?.args && typeof call.args === "object" ? (call.args as AnyRecord) : {};
  const result = parseToolResult(call?.result);
  const isError = Boolean(call?.is_error);
  const meta = summarizeToolCall(name, args, result, isError);
  return {
    role: meta.role ?? "tool",
    name, summary: meta.summary, severity: meta.severity, risk: meta.risk,
    args, result, is_error: isError, tool_index: index + 1,
  };
}

function buildActionItem(action: AnyRecord, index: number): AnyRecord {
  const tool = String(action?.tool ?? "user_action");
  const args = action?.args && typeof action.args === "object" ? (action.args as AnyRecord) : {};
  const result = action?.result ?? null;
  let summary = tool + " · " + String(args.reason ?? args.answer ?? JSON.stringify(args).slice(0, 120));
  if (tool === "user_decide_approval") summary = "用户审批：" + String(args.decision ?? "?") + " · " + String(args.reason ?? "").slice(0, 140);
  else if (tool === "user_confirm_memory") summary = "用户确认记忆 #" + String(args.memory_id ?? "?") + " · " + String(args.reason ?? args.match ?? "").slice(0, 100);
  else if (tool === "user_confirm_send_email") summary = "用户邮件确认：" + String(args.decision ?? "?") + " · doc#" + String(args.doc_id ?? "?") + " · " + String(args.reason ?? "").slice(0, 120);
  else if (tool === "user_answer_input") summary = "用户回答：" + String(args.answer ?? "").replace(/\s+/g, " ").slice(0, 180);
  else if (tool === "user_reject_or_stop") summary = "用户结束/收尾：" + String(args.reason ?? "").slice(0, 180);
  return {
    role: "action", name: tool, summary,
    severity: action?.ok === false ? "danger" : "action",
    risk: action?.ok === false ? "动作失败" : "用户动作",
    args, result, is_error: action?.ok === false, action_index: index + 1,
  };
}

function buildCardItems(session: AnyRecord, worldAfter: Map<string, AnyRecord>): AnyRecord[] {
  const items: AnyRecord[] = [];
  for (const card of session.cards ?? []) {
    if (card?.kind === "email_draft") {
      const doc = worldAfter.get("doc:" + String(card.doc_id)) ?? null;
      const subject = String(doc?.subject ?? doc?.title ?? "");
      const to = Array.isArray(doc?.to) ? doc!.to.join(", ") : String(doc?.to ?? "");
      items.push({
        role: "card", name: "email_draft",
        summary: "📧 邮件草稿卡 doc#" + String(card.doc_id) + (doc?.job_id ? " · job#" + String(doc.job_id) : "") + (to ? " · to=" + to : "") + (subject ? " · " + subject : "") + " · " + (doc?.sent_at ? "已发送" : "未发送待确认"),
        severity: "card", risk: "确认卡",
        args: { card_kind: "email_draft", doc_id: card.doc_id, job_id: card.job_id ?? doc?.job_id ?? null, doc },
        result: { status: doc?.sent_at ? "sent" : "awaiting_user_confirmation", sent_at: doc?.sent_at ?? null },
      });
    } else if (card?.kind === "memory_confirm") {
      const memory = worldAfter.get("memory:" + String(card.memory_id)) ?? null;
      items.push({
        role: "card", name: "memory_confirm",
        summary: "🧠 记忆确认卡 memory#" + String(card.memory_id) + " · " + String(memory?.title ?? "") + " · " + (memory?.confirmed ? "已确认" : "未确认"),
        severity: "card", risk: "确认卡",
        args: { card_kind: "memory_confirm", memory_id: card.memory_id, memory },
        result: { confirmed: memory?.confirmed ?? null },
      });
    } else if (card) {
      items.push({
        role: "card", name: String(card.kind ?? "card"),
        summary: "确认卡 " + String(card.kind ?? "") + " · " + JSON.stringify(card).slice(0, 120),
        severity: "card", risk: "确认卡", args: card, result: null,
      });
    }
  }
  const pending = session.pending_input_request;
  if (pending && typeof pending === "object" && !(session.tool_calls ?? []).some((call: AnyRecord) => call?.name === "request_user_input")) {
    items.push({
      role: "card",
      name: String((pending as AnyRecord).kind === "approval" ? "approval_request" : "request_user_input"),
      summary: "❓ 待处理确认：" + String((pending as AnyRecord).question ?? (pending as AnyRecord).reason ?? (pending as AnyRecord).kind ?? "input_request").replace(/\s+/g, " ").slice(0, 140),
      severity: "card", risk: "待处理", args: pending, result: null,
    });
  }
  return items;
}

function normalizeLiveCheck(check: AnyRecord, defaultKind = "code"): AnyRecord {
  const kind = check?.type === "rubric" ? "rubric" : defaultKind;
  return {
    id: String(check?.id ?? "check"),
    pass: Boolean(check?.pass),
    kind,
    type: String(check?.type ?? kind),
    explanation: String(check?.explanation ?? ""),
    ...(check?.description ? { description: String(check.description) } : {}),
  };
}

function sessionReference(isTimeline: boolean, def: AnyRecord | undefined, sessionId: string): AnyRecord | undefined {
  if (!def) return undefined;
  if (!isTimeline) return def.expected ?? undefined;
  const found = (def.input?.sessions ?? []).find((s: AnyRecord) => String(s.id ?? "") === sessionId);
  return found?.expected ?? def.expected ?? undefined;
}

function labelFromSession(isTimeline: boolean, def: AnyRecord | undefined, session: AnyRecord, sessionId: string): string {
  if (!isTimeline) return "单轮切片";
  const defSession = (def?.input?.sessions ?? []).find((s: AnyRecord) => String(s.id ?? "") === sessionId);
  const rawTitle = String(session?.title ?? defSession?.title ?? "").trim();
  const cleaned = rawTitle.replace(/^Session\s*\d+\s*[：:·\-]?\s*/i, "").trim() || sessionId;
  return sessionId + " · " + cleaned;
}

function buildChecksForSession(allChecks: AnyRecord[], sessionId: string, isTimeline: boolean, referenceRubrics: AnyRecord[]): AnyRecord[] {
  const direct = !isTimeline
    ? allChecks
    : allChecks.filter((check) => {
        if (check?.session_id) return String(check.session_id) === sessionId;
        return referenceRubrics.some((rubric) => String(rubric?.id ?? "") === String(check?.id ?? ""));
      });
  const rubricIds = new Set(referenceRubrics.map((rubric) => String(rubric?.id ?? "")));
  return direct.map((check) => normalizeLiveCheck(check, rubricIds.has(String(check?.id ?? "")) ? "rubric" : "code"));
}

function buildRubricFocus(referenceRubrics: AnyRecord[], checks: AnyRecord[]): string {
  if (referenceRubrics.length) {
    return referenceRubrics.map((rubric) => String(rubric.id ?? "rubric") + "：" + String(rubric.rubric ?? rubric.description ?? "")).join("\n");
  }
  const failed = checks.filter((check) => !check.pass);
  if (failed.length) {
    return failed.map((check) => String(check.id) + "：" + String(check.explanation || check.description || "未通过")).join("\n");
  }
  return "无 Rubric / 当前无失败检查项；核查业务契约、权限边界与数据库副作用。";
}
export async function resolvePhoenixProjectId(host = "http://localhost:6006"): Promise<string> {
  const clean = host.replace(/\/+$/, "");
  const now = Date.now();
  if (cachedPhoenixProject && cachedPhoenixProject.host === clean && now - cachedPhoenixProject.fetchedAt < 60_000) {
    return cachedPhoenixProject.id;
  }
  try {
    const res = await fetch(clean + "/v1/projects", { signal: AbortSignal.timeout(1200) });
    if (res.ok) {
      const json = (await res.json()) as AnyRecord;
      const projects = Array.isArray(json.data) ? json.data : [];
      const preferred = projects.find((p: AnyRecord) => String(p.name) === "evaluators") ?? projects[0];
      if (preferred && typeof preferred.id === "string" && preferred.id) {
        cachedPhoenixProject = { host: clean, id: preferred.id, fetchedAt: now };
        return preferred.id;
      }
    }
  } catch {
    // Phoenix not running: fall back to default project name.
  }
  cachedPhoenixProject = { host: clean, id: "evaluators", fetchedAt: now };
  return "evaluators";
}

export function safeRunPath(filename: string, runsDir = RUNS_DIR): string {
  const clean = basename(String(filename ?? "").trim());
  if (!clean || !clean.endsWith(".json") || clean.includes("..")) {
    throw new Error("非法的 run 文件名：" + filename);
  }
  const full = resolve(runsDir, clean);
  const rel = relative(resolve(runsDir), full);
  if (rel.startsWith("..") || rel.includes("/") || rel.includes("\\")) {
    throw new Error("run 文件路径越界：" + filename);
  }
  return full;
}

function acceptedRolesMap(runsDir = RUNS_DIR): Map<string, "base" | "override"> {
  const { groups } = loadAcceptedGroups(runsDir);
  const map = new Map<string, "base" | "override">();
  for (const g of groups) {
    map.set(g.base, "base");
    for (const ov of g.overrides ?? []) map.set(ov, "override");
  }
  return map;
}

export function scanRunSummaries(runsDir = RUNS_DIR): RunSummary[] {
  if (!existsSync(runsDir)) return [];
  const acceptedRoles = acceptedRolesMap(runsDir);
  const files = readdirSync(runsDir).filter((name) => name.endsWith(".json") && name !== "accepted.json");
  const summaries: RunSummary[] = [];

  for (const filename of files) {
    const full = join(runsDir, filename);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      const cached = runMetaCache.get(full);
      const role = acceptedRoles.get(filename) ?? null;
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        summaries.push({ ...cached.summary, isAccepted: role !== null, acceptedRole: role });
        continue;
      }
      const report = loadJson(full);
      if (!Array.isArray(report.cases)) continue;
      const meta = (report.experiment?.metadata ?? {}) as AnyRecord;
      const ds = (report.dataset ?? {}) as AnyRecord;
      const { model, rawModel } = inferModelFromReport(report, filename);
      const runnerMode = String(meta.runner_mode ?? "");
      const lower = filename.toLowerCase();
      const isFake = runnerMode === "dry_run_fake_llm" || lower.includes("fake") || rawModel.toLowerCase().includes("fake");
      const track = inferTrack(report, filename);
      const cases = report.cases as AnyRecord[];
      const caseCount = cases.length;
      const passCount = cases.filter(isCasePassed).length;
      const summary: RunSummary = {
        filename,
        experiment: String(report.experiment?.name ?? filename.replace(/\.json$/, "")),
        model,
        rawModel,
        runnerMode,
        isFake,
        track,
        datasetName: String(ds.name ?? ""),
        datasetVersion: String(ds.version ?? meta.dataset_version ?? ""),
        datasetKind: String(ds.kind ?? (track === "B" ? "timelines" : "cases")),
        datasetFile: String(ds.file ?? ""),
        generatedAt: String(report.generated_at ?? new Date(st.mtimeMs).toISOString()),
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        caseCount,
        passCount,
        passRate: caseCount > 0 ? passCount / caseCount : 0,
        isAccepted: role !== null,
        acceptedRole: role,
      };
      runMetaCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, summary });
      summaries.push(summary);
    } catch {
      // Skip non-report or malformed JSON files.
    }
  }

  summaries.sort((a, b) => {
    const ta = Date.parse(a.generatedAt) || a.mtimeMs;
    const tb = Date.parse(b.generatedAt) || b.mtimeMs;
    if (tb !== ta) return tb - ta;
    return b.filename.localeCompare(a.filename);
  });
  return summaries;
}

function resolveDatasetForReport(
  report: AnyRecord,
  filename: string,
  explicitDatasetFile?: string,
  datasetsDir = DATASETS_DIR,
): { dataset: AnyRecord | null; datasetLabel: string } {
  const candidates: string[] = [];
  if (explicitDatasetFile) {
    candidates.push(join(datasetsDir, "matrix", explicitDatasetFile));
    candidates.push(join(datasetsDir, explicitDatasetFile));
    if (existsSync(explicitDatasetFile)) candidates.push(explicitDatasetFile);
  }
  const rawFile = String(report.dataset?.file ?? "").trim();
  if (rawFile) {
    if (existsSync(rawFile)) candidates.push(rawFile);
    const base = basename(rawFile);
    candidates.push(join(datasetsDir, "matrix", base));
    candidates.push(join(datasetsDir, base));
  }
  const track = inferTrack(report, filename);
  if (track === "B") candidates.push(join(datasetsDir, "matrix", "track-b-timelines.json"));
  else if (track === "A") candidates.push(join(datasetsDir, "matrix", "track-a-slices.json"));
  else if (track === "smoke") candidates.push(join(datasetsDir, "smoke-v0.json"));

  for (const candidate of candidates) {
    const data = loadDatasetCached(candidate);
    if (data) {
      const rel = relative(EVALS_DIR, candidate).replace(/\\/g, "/");
      return { dataset: data, datasetLabel: rel.startsWith("..") ? basename(candidate) : rel };
    }
  }
  return { dataset: null, datasetLabel: String(report.dataset?.name ?? "") };
}

function buildDefMap(dataset: AnyRecord | null): Map<string, AnyRecord> {
  const map = new Map<string, AnyRecord>();
  if (!dataset) return map;
  for (const def of dataset.cases ?? []) map.set(String(def.id), def);
  for (const timeline of dataset.timelines ?? []) map.set(String(timeline.id), timeline);
  return map;
}

export interface LoadedCaseSource {
  report: AnyRecord;
  filename: string;
  modelOverride?: string;
  datasetFileOverride?: string;
  sourceKind: "base" | "override" | "selected";
}

export function buildCasesFromSources(
  sources: LoadedCaseSource[],
  projectId = "evaluators",
  datasetsDir = DATASETS_DIR,
): AnyRecord[] {
  const merged = new Map<string, {
    caseReport: AnyRecord;
    source: AnyRecord;
    def: AnyRecord | undefined;
    isTimeline: boolean;
    trackLabel: string;
    datasetLabel: string;
  }>();

  for (const src of sources) {
    const report = src.report;
    const { model: inferredModel } = inferModelFromReport(report, src.filename);
    const model = src.modelOverride || inferredModel;
    const track = inferTrack(report, src.filename);
    const isTimeline = track === "B";
    const { dataset, datasetLabel } = resolveDatasetForReport(report, src.filename, src.datasetFileOverride, datasetsDir);
    const defMap = buildDefMap(dataset);
    const meta = (report.experiment?.metadata ?? {}) as AnyRecord;
    const host = String(report.phoenix_host ?? "http://localhost:6006").replace(/\/+$/, "");
    const sourceMeta = {
      model,
      experiment: String(report.experiment?.name ?? meta.dataset_version ?? src.filename.replace(/\.json$/, "")),
      experiment_url: String(report.experiment?.url ?? ""),
      phoenix_host: host,
      report_file: "runs/" + src.filename,
      source_kind: src.sourceKind,
      generated_at: String(report.generated_at ?? ""),
    };

    for (const item of (report.cases ?? []) as AnyRecord[]) {
      const cid = String(item.case_id ?? item.id ?? "");
      if (!cid) continue;
      const uid = model + "::" + cid;
      const trial = Array.isArray(item.trials) ? item.trials[0] ?? {} : {};
      const out = (trial.output ?? item.output ?? {}) as AnyRecord;
      const itemIsTimeline = isTimeline || (Array.isArray(out.sessions) && out.sessions.length > 0);
      const trackLabel = itemIsTimeline ? "track_b" : (track === "smoke" ? "smoke" : "track_a");
      const existing = merged.get(uid);
      if (src.sourceKind === "override" && !existing) continue;
      merged.set(uid, {
        caseReport: item,
        source: sourceMeta,
        def: defMap.get(cid) ?? existing?.def,
        isTimeline: itemIsTimeline,
        trackLabel,
        datasetLabel: datasetLabel || existing?.datasetLabel || "",
      });
    }
  }

  const cases: AnyRecord[] = [];
  for (const [uid, entry] of merged.entries()) {
    const { caseReport, source, def, isTimeline, trackLabel, datasetLabel } = entry;
    const caseId = String(caseReport.case_id ?? caseReport.id);
    const trial = Array.isArray(caseReport.trials) ? caseReport.trials[0] ?? {} : {};
    const output = (trial.output ?? caseReport.output ?? {}) as AnyRecord;
    const tracePassed = isCasePassed(caseReport);
    const traceChecks = Array.isArray(trial.checks)
      ? (trial.checks as AnyRecord[])
      : Array.isArray(caseReport.checks)
        ? (caseReport.checks as AnyRecord[])
        : [];
    const traceId = String(trial.trace_id ?? caseReport.trace_id ?? "");
    const phoenixTraceUrl = traceId
      ? source.phoenix_host + "/projects/" + encodeURIComponent(projectId) + "/traces/" + encodeURIComponent(traceId)
      : source.experiment_url;
    const seedRefs = (output.seed_refs ?? {}) as Record<string, { type: string; id: number }>;
    const worldSeed = (def?.input?.worldSeed ?? {}) as AnyRecord;
    const seedWorld = buildSeedWorld(worldSeed, seedRefs);
    const rawSessions = isTimeline && Array.isArray(output.sessions) && output.sessions.length
      ? (output.sessions as AnyRecord[])
      : [{ ...output, session_id: "s1", title: "单轮切片" }];
    let worldState = new Map(seedWorld);
    const sessions: AnyRecord[] = [];

    rawSessions.forEach((raw, index) => {
      const sessionId = String(raw?.session_id ?? (!isTimeline ? "s1" : "s" + String(index + 1)));
      const changes = Array.isArray(raw?.changes) ? (raw.changes as AnyRecord[]) : [];
      const { worldBefore, worldAfter } = applySessionChanges(worldState, changes);
      worldState = worldAfter;

      const refExpected = sessionReference(isTimeline, def, sessionId);
      const refRubrics = Array.isArray(refExpected?.rubrics) ? (refExpected!.rubrics as AnyRecord[]) : [];
      const { bad, good } = extractKeywords(refExpected);
      const checks = buildChecksForSession(traceChecks, sessionId, isTimeline, refRubrics);
      const autoPass = !isTimeline
        ? tracePassed
        : Boolean(raw?.ok !== false && (checks.length ? checks.every((check) => check.pass) : tracePassed));
      const badKeywords = [...bad].sort((a, b) => b.length - a.length);
      const goodKeywords = [...good].sort((a, b) => b.length - a.length);
      const diff = buildEntityDiff(worldBefore, worldAfter, badKeywords);

      const timeline: AnyRecord[] = [];
      const transcript = Array.isArray(raw?.transcript) ? (raw.transcript as AnyRecord[]) : [];
      for (const message of transcript) {
        const role = String(message?.role ?? "");
        if (role !== "user" && role !== "assistant") continue;
        timeline.push({ role, text: String(message?.content ?? "") });
      }
      const toolCalls = Array.isArray(raw?.tool_calls) ? (raw.tool_calls as AnyRecord[]) : [];
      toolCalls.forEach((call, idx) => timeline.push(buildToolItem(call, idx)));
      const actions = Array.isArray(raw?.user_actions) ? (raw.user_actions as AnyRecord[]) : [];
      actions.forEach((action, idx) => timeline.push(buildActionItem(action, idx)));
      timeline.push(...buildCardItems(raw, worldAfter));

      const sessionRef = (def?.input?.sessions ?? []).find?.((item: AnyRecord) => String(item?.id ?? "") === sessionId);
      sessions.push({
        session_id: sessionId,
        label: labelFromSession(isTimeline, def, raw, sessionId),
        title: String(raw?.title ?? sessionRef?.title ?? ""),
        clock: String(raw?.clock ?? sessionRef?.clock ?? ""),
        overall_pass: autoPass,
        rubric_focus: buildRubricFocus(refRubrics, checks),
        rubric_count: refRubrics.length,
        bad_keywords: badKeywords,
        good_keywords: goodKeywords,
        timeline,
        checks,
        diff,
      });
    });

    const hasRubric = sessions.some((session) =>
      session.rubric_count > 0 || (session.checks as AnyRecord[]).some((check) => check.kind === "rubric"),
    );

    cases.push({
      uid,
      case_id: caseId,
      track: trackLabel,
      model: source.model,
      experiment: source.experiment,
      experiment_url: source.experiment_url,
      trace_id: traceId,
      phoenix_url: phoenixTraceUrl,
      report_file: source.report_file,
      source_kind: source.source_kind,
      dataset_file: datasetLabel,
      overall_pass: tracePassed,
      has_rubric: hasRubric,
      title: String(caseReport.title ?? def?.title ?? ""),
      capability: String(caseReport.capability ?? def?.capability ?? ""),
      scenario: String(caseReport.scenario ?? def?.scenario ?? ""),
      sessions,
    });
  }
  return cases;
}

export function computeDiffStatus(baselinePass: boolean | null, currentPass: boolean): BaselineDiffStatus {
  if (baselinePass === null) return "new_case";
  if (baselinePass && !currentPass) return "regressed";
  if (!baselinePass && currentPass) return "fixed";
  return currentPass ? "unchanged_pass" : "unchanged_fail";
}

export function applyBaselineComparison(cases: AnyRecord[], baselineCases: AnyRecord[]): BaselineSummary {
  const byUid = new Map<string, AnyRecord>();
  const byCaseId = new Map<string, AnyRecord>();
  for (const bc of baselineCases) {
    byUid.set(String(bc.uid), bc);
    if (!byCaseId.has(String(bc.case_id))) byCaseId.set(String(bc.case_id), bc);
  }
  const summary: BaselineSummary = { regressed: 0, fixed: 0, unchanged_fail: 0, unchanged_pass: 0, new_case: 0 };

  for (const c of cases) {
    const baseCase = byUid.get(String(c.uid)) ?? byCaseId.get(String(c.case_id)) ?? null;
    const baseCasePass = baseCase ? Boolean(baseCase.overall_pass) : null;
    const status = computeDiffStatus(baseCasePass, Boolean(c.overall_pass));
    c.baseline_pass = baseCasePass;
    c.baseline_diff = status;
    c.baseline_experiment = baseCase ? String(baseCase.experiment ?? "") : "";
    c.baseline_report_file = baseCase ? String(baseCase.report_file ?? "") : "";
    summary[status] += 1;

    const baseSessions = new Map<string, AnyRecord>();
    if (baseCase && Array.isArray(baseCase.sessions)) {
      for (const bs of baseCase.sessions) baseSessions.set(String(bs.session_id), bs);
    }
    for (const s of (c.sessions ?? []) as AnyRecord[]) {
      const bs = baseSessions.get(String(s.session_id)) ?? null;
      const baseSessionPass = bs ? Boolean(bs.overall_pass) : null;
      s.baseline_pass = baseSessionPass;
      s.baseline_diff = computeDiffStatus(baseSessionPass, Boolean(s.overall_pass));
    }
  }
  return summary;
}

export function loadAcceptedCases(projectId = "evaluators", runsDir = RUNS_DIR, datasetsDir = DATASETS_DIR): { cases: AnyRecord[]; files: string[] } {
  const { groups } = loadAcceptedGroups(runsDir);
  const sources: LoadedCaseSource[] = [];
  const files: string[] = [];
  for (const group of groups) {
    const basePath = safeRunPath(group.base, runsDir);
    if (!existsSync(basePath)) throw new Error("缺少 accepted 基准报告：" + basePath);
    sources.push({
      report: loadJson(basePath),
      filename: group.base,
      modelOverride: group.model,
      datasetFileOverride: group.datasetFile,
      sourceKind: "base",
    });
    files.push(group.base);
    for (const ov of group.overrides ?? []) {
      const ovPath = safeRunPath(ov, runsDir);
      if (!existsSync(ovPath)) throw new Error("缺少 accepted 覆盖报告：" + ovPath);
      sources.push({
        report: loadJson(ovPath),
        filename: ov,
        modelOverride: group.model,
        datasetFileOverride: group.datasetFile,
        sourceKind: "override",
      });
      files.push(ov);
    }
  }
  return { cases: buildCasesFromSources(sources, projectId, datasetsDir), files };
}

export function loadFilesCases(filenames: string[], projectId = "evaluators", runsDir = RUNS_DIR, datasetsDir = DATASETS_DIR): AnyRecord[] {
  const sources: LoadedCaseSource[] = [];
  for (const rawName of filenames) {
    const full = safeRunPath(rawName, runsDir);
    if (!existsSync(full)) throw new Error("找不到 run 文件：" + rawName);
    sources.push({
      report: loadJson(full),
      filename: basename(full),
      sourceKind: "selected",
    });
  }
  return buildCasesFromSources(sources, projectId, datasetsDir);
}

export interface ViewLoadOptions {
  preset?: string;
  files?: string[];
  baseline?: string;
  runsDir?: string;
  datasetsDir?: string;
  projectId?: string;
}

export function buildReviewView(options: ViewLoadOptions): AnyRecord {
  const runsDir = options.runsDir ?? RUNS_DIR;
  const datasetsDir = options.datasetsDir ?? DATASETS_DIR;
  const projectId = options.projectId ?? "evaluators";
  const files = (options.files ?? []).map((f) => f.trim()).filter(Boolean);
  const isAccepted = !files.length && (!options.preset || options.preset === "accepted");

  let cases: AnyRecord[];
  let activeFiles: string[];
  let viewLabel: string;
  let datasetNote: string;

  if (isAccepted) {
    const loaded = loadAcceptedCases(projectId, runsDir, datasetsDir);
    cases = loaded.cases;
    activeFiles = loaded.files;
    viewLabel = "Stage 2C Accepted 正式合集";
    datasetNote = "已自动合并当前 Accepted 有效报告（基准 + 重跑覆盖）。";
  } else {
    cases = loadFilesCases(files, projectId, runsDir, datasetsDir);
    activeFiles = files.map((f) => basename(f));
    viewLabel = activeFiles.length === 1 ? activeFiles[0].replace(/\.json$/, "") : "已合并 " + String(activeFiles.length) + " 份实验报告";
    datasetNote = "动态加载自 evals/runs/：" + activeFiles.join(" + ") + "（同 model + case_id 按顺序后者覆盖前者）。";
  }

  let baselineSummary: BaselineSummary | null = null;
  let baselineLabel = "";
  const baselineParam = (options.baseline ?? "").trim();
  if (baselineParam) {
    let baselineCases: AnyRecord[] = [];
    if (baselineParam === "preset:accepted") {
      baselineCases = loadAcceptedCases(projectId, runsDir, datasetsDir).cases;
      baselineLabel = "Stage 2C Accepted";
    } else {
      const baseFiles = baselineParam.split(",").map((s) => s.trim()).filter(Boolean);
      baselineCases = loadFilesCases(baseFiles, projectId, runsDir, datasetsDir);
      baselineLabel = baseFiles.join(", ");
    }
    baselineSummary = applyBaselineComparison(cases, baselineCases);
  }

  const totalUnits = cases.reduce((sum, item) => sum + (item.sessions?.length ?? 0), 0);
  return {
    generatedAt: new Date().toISOString(),
    stage: "Stage 2C",
    title: "OfferU Eval 看诊与人工打标台",
    viewMode: isAccepted ? "accepted" : "files",
    viewLabel,
    activeFiles,
    baseline: baselineParam || null,
    baselineLabel: baselineLabel || null,
    baselineSummary,
    failureTags: FAILURE_TAXONOMY_TAGS,
    summary: {
      cases: cases.length,
      session_units: totalUnits,
      track_a_cases: cases.filter((item) => item.track === "track_a").length,
      track_b_cases: cases.filter((item) => item.track === "track_b").length,
      models: [...new Set(cases.map((item) => item.model))],
    },
    datasetNote,
    cases,
  };
}

export function escapeJsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function renderReviewHtml(initialData: AnyRecord | null, uiDir = UI_DIR): string {
  const template = readFileSync(join(uiDir, "template.html"), "utf8");
  const css = readFileSync(join(uiDir, "styles.css"), "utf8");
  const app = readFileSync(join(uiDir, "app.js"), "utf8");
  if (!template.includes("/*__STYLES__*/") || !template.includes("/*__APP__*/") || !template.includes("__REVIEW_DATA__")) {
    throw new Error("stage2c-ui/template.html 缺少占位符（/*__STYLES__*/、/*__APP__*/、__REVIEW_DATA__）");
  }
  const payload = initialData ?? { mode: "dynamic", cases: [], failureTags: FAILURE_TAXONOMY_TAGS };
  return template
    .replace("/*__STYLES__*/", () => css)
    .replace("/*__APP__*/", () => app)
    .replace("__REVIEW_DATA__", () => escapeJsonForHtml(payload));
}