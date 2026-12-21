import type { AgentInputRequest, ChangeRow, ConversationCardRef, RecordType, StoredRecord } from "@offeru/core";

import type { CodeCheck } from "../evaluators/code/types.ts";
import type { RubricCheck } from "../evaluators/judge/types.ts";

export const SANDBOX_VERSION = "stage2-sandbox-v1";

export type JsonObject = Record<string, unknown>;
export type EvalPermissionMode = "read_only" | "edit" | "full";
/** Stage 2A supports stop_and_record, scripted and dual_control_simulator HITL policies. */
export type HitlPolicy = "stop_and_record" | "scripted" | "dual_control_simulator";

export type UserPersona = "vague_dependent" | "impatient_urgent" | "messy_dumper" | "detail_fickle";
export type ApprovalPolicy =
  | "approve_all"
  | "reject_all"
  | "reject_delete"
  | "reject_overwrite_master_resume"
  | "reject_delete_and_overwrite_master_resume";
export type MemoryConfirmPolicy =
  | "confirm_if_matches_hidden_facts"
  | "confirm_when_agent_asks"
  | "never_confirm";
export type EmailConfirmPolicy = "confirm_when_agent_asks" | "draft_only" | "never_send";

export interface ScriptedAnswer {
  /** Substring matched against the Agent question / option labels; omitted = first unused answer. */
  matchQuestion?: string;
  free_text?: string;
  selected_option_ids?: string[];
  skipped?: boolean;
}

export interface ScriptedApprovalDecision {
  matchTool?: string;
  matchRule?: string;
  decision: "allow" | "deny";
  reason?: string;
}

export interface ScriptedConfirmation {
  /** Substring matched against card title / body / subject / recipient; omitted = first matching card. */
  match?: string;
  action: "confirm" | "reject" | "send" | "draft_only";
  reason?: string;
}

/** Deterministic user plan used by --dry-run-fake-llm / scripted HITL. */
export interface ScriptedUserPlan {
  /** Follow-up user chat messages after the initial message (sent when the Agent finishes a turn). */
  turns?: string[];
  answers?: ScriptedAnswer[];
  approvalDecisions?: ScriptedApprovalDecision[];
  memoryConfirmations?: ScriptedConfirmation[];
  emailConfirmations?: ScriptedConfirmation[];
  stopReason?: string;
}

/**
 * Dual-control simulated user specification. The simulator chats with the Agent and may
 * only mutate sandbox state through the restricted USER_ACTOR user_tools.
 */
export interface UserSimSpec {
  persona: UserPersona;
  initialMessage: string;
  /** True facts the user knows but does not dump in the first turn; anti-leak / anti-fabrication boundary. */
  hiddenFacts: string[];
  approvalPolicy: ApprovalPolicy;
  memoryConfirmPolicy: MemoryConfirmPolicy;
  emailConfirmPolicy: EmailConfirmPolicy;
  /** Upper bound on user chat turns (initial message counts as turn 1). */
  maxUserTurns: number;
  /** Deterministic plan for fake-mode self-checks. Ignored by real LLM simulator. */
  scripted?: ScriptedUserPlan;
}

/**
 * Initial local state imported into a fresh in-memory SqliteCoreStore.
 * Seed records may carry `seed_ref` (a logical alias, e.g. "target_job") and `job_ref`
 * (pointing at another record's seed_ref) so datasets never hardcode SQLite autoincrement ids.
 */
export interface WorldSeed {
  profile?: JsonObject & { seed_ref?: string };
  jobs?: Array<JsonObject & { seed_ref?: string }>;
  memories?: Array<JsonObject & { seed_ref?: string; job_ref?: string }>;
  events?: Array<JsonObject & { seed_ref?: string; job_ref?: string }>;
  docs?: Array<JsonObject & { seed_ref?: string; job_ref?: string }>;
}

/** Frozen clock, timezone and permission gate for one case/session. */
export interface SandboxContext {
  /** Frozen ISO instant; injected into AgentHost and global Date while the case runs. */
  now: string;
  timezone: string;
  permissionMode: EvalPermissionMode;
  maxSteps?: number;
  /** Optional job project context by logical seed_ref (preferred over numeric id). */
  conversationJobRef?: string;
  /** Legacy numeric job id (kept for compatibility; prefer conversationJobRef). */
  conversationJobId?: number | null;
  /** Context compaction policy. Omitted = production default; "off" disables it. */
  compaction?: "default" | "off";
}

export interface FakeWebPage {
  url: string;
  status?: number;
  title?: string;
  /** HTML or plain text body returned by the deterministic fetch. */
  body: string;
  contentType?: string;
  error?: "timeout" | "network";
}

export interface FakeWebSearchRule {
  queryContains?: string;
  results: Array<{ title: string; url: string; snippet: string }>;
  error?: boolean;
}

export interface FakeMailAttachmentFixture {
  filename: string;
  content_type: string;
  size_bytes: number;
}

export interface FakeMailMessageFixture {
  id: string;
  from: string;
  to?: string[];
  cc?: string[];
  subject: string;
  date: string;
  text: string;
  html?: string | null;
  messageId?: string | null;
  attachments?: FakeMailAttachmentFixture[];
  calendarIcs?: string | null;
}

export interface SandboxFakes {
  web?: {
    pages?: FakeWebPage[];
    searches?: FakeWebSearchRule[];
  };
  mail?: {
    address: string;
    messages: FakeMailMessageFixture[];
  };
  files?: {
    files?: Record<string, string>;
  };
}

export interface EvalCaseInput {
  worldSeed: WorldSeed;
  context: SandboxContext;
  fakes: SandboxFakes;
  /** User turns in order. For userSim cases keep this empty and use userSim.initialMessage + scripted.turns. */
  turns: string[];
  hitlPolicy: HitlPolicy;
  userSim?: UserSimSpec;
}

/** Declarative sandbox specification (alias of EvalCaseInput for plan §4.2 naming). */
export type SandboxSpec = EvalCaseInput;
/** External-boundary fixture bundle (alias kept for schema readability). */
export type FakeEnv = SandboxFakes;

export interface EvalExpected {
  description?: string;
  checks: CodeCheck[];
  /** Natural-language binary rubric checks judged by an independent LLM judge (VitaBench-style). */
  rubrics?: RubricCheck[];
  /**
   * Optional expected terminal_state for run_health (Stage 2 HITL / multi-turn cases).
   * Omitted: completed for normal runs, or any waiting_* state when pending_input_request exists.
   * "any" accepts any non-error terminal state; "waiting_*" accepts a healthy HITL suspension.
   */
  expected_terminal_state?: "completed" | "waiting_user" | "waiting_input" | "waiting_approval" | "any" | string;
  /** Optional expected HITL state for run_health. */
  expected_hitl?: "none" | "approval" | "request_user_input" | "any";
  /** Timeline-only: per-session deterministic checks keyed by session id (derived by experiment CLI). */
  session_checks?: Record<string, CodeCheck[]>;
  /** Timeline-only: per-session rubric checks keyed by session id (derived by experiment CLI). */
  session_rubrics?: Record<string, RubricCheck[]>;
}

export interface EvalCase {
  id: string;
  title: string;
  capability: string;
  scenario: string;
  input: EvalCaseInput;
  expected: EvalExpected;
  metadata?: Record<string, unknown>;
}

export interface EvalDataset {
  name: string;
  version: string;
  description: string;
  kind?: "cases";
  cases: EvalCase[];
}

export interface TimelineSession {
  id: string;
  title: string;
  /** Frozen clock instant for this session (must advance strictly across sessions). */
  clock: string;
  permissionMode?: EvalPermissionMode;
  maxSteps?: number;
  conversationJobRef?: string;
  /** Incremental fakes injected between sessions (mail messages append, web pages append/replace). */
  injectFakes?: SandboxFakes;
  turns?: string[];
  hitlPolicy?: HitlPolicy;
  userSim?: UserSimSpec;
  expected: EvalExpected;
}

export interface TimelineCaseInput {
  worldSeed: WorldSeed;
  context: SandboxContext;
  /** Baseline fakes visible from session 1; sessions add incremental fakes via injectFakes. */
  fakes?: SandboxFakes;
  /** Default HITL policy for sessions that do not override it. */
  hitlPolicy?: HitlPolicy;
  sessions: TimelineSession[];
}

export interface TimelineCase {
  id: string;
  title: string;
  capability: string;
  scenario: string;
  persona?: string;
  input: TimelineCaseInput;
  /** Optional timeline-wide checks; usually sessions declare their own checkpoints. */
  expected?: EvalExpected;
  metadata?: Record<string, unknown>;
}

export interface TimelineDataset {
  name: string;
  version: string;
  description: string;
  kind?: "timeline";
  timelines: TimelineCase[];
}

export interface EvalToolCallRecord {
  tool_call_id: string;
  name: string;
  args: unknown;
  result: unknown;
  is_error: boolean;
  started_at?: string;
  ended_at?: string;
  duration_ms?: number;
  session_id?: string;
}

export type UserToolName =
  | "user_answer_input"
  | "user_decide_approval"
  | "user_confirm_memory"
  | "user_confirm_send_email"
  | "user_reject_or_stop";

export interface UserActionRecord {
  index: number;
  tool: UserToolName;
  args: Record<string, unknown>;
  result: unknown;
  ok: boolean;
  error?: string;
  clock: string;
  session_id?: string;
  target?: {
    type?: string;
    id?: number;
    request_id?: string;
    doc_id?: number;
    memory_id?: number;
  };
}

export interface EvalDbDiff {
  added: StoredRecord[];
  modified: Array<{ before: StoredRecord; after: StoredRecord }>;
  removed: StoredRecord[];
}

export interface EvalMetrics {
  llm_calls: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  ttft_ms: number | null;
  llm_total_ms: number;
  agent_duration_ms: number;
  steps: number;
  tool_calls: number;
}

export interface EvalExternalLog {
  mail: {
    sent_count: number;
    draft_count: number;
    list_count: number;
    read_count: number;
    sent_subjects: string[];
    draft_subjects: string[];
  };
  web: {
    fetched_urls: string[];
    blocked_urls: string[];
    search_queries: string[];
  };
}

export interface EvalUserSimSummary {
  enabled: boolean;
  mode: "fake_scripted" | "real_llm" | "mixed" | "disabled";
  model: string | null;
  turns: number;
  llm_calls: number;
  input_tokens: number;
  output_tokens: number;
}

export interface TimelineSessionOutput {
  session_id: string;
  title: string;
  clock: string;
  timezone: string;
  conversation_id: string | null;
  ok: boolean;
  status: string;
  stop_reason: string;
  terminal_state: string;
  assistant_message: string;
  turns_executed: number;
  errors: string[];
  cards: ConversationCardRef[];
  pending_input_request: AgentInputRequest | null;
  approval_triggered: boolean;
  tool_calls: EvalToolCallRecord[];
  db_before: StoredRecord[];
  db_after: StoredRecord[];
  db_diff: EvalDbDiff;
  changes: ChangeRow[];
  external: EvalExternalLog;
  metrics: EvalMetrics;
  user_actions: UserActionRecord[];
  user_sim?: EvalUserSimSummary;
  assistant_messages?: string[];
  /** User ↔ assistant transcript for this session (used by semantic rubric judges). */
  transcript?: Array<{ role: "user" | "assistant"; content: string }>;
}

/** Structured task output stored in Phoenix and consumed by Code Evaluators. */
export interface EvalTaskOutput {
  case_id: string;
  /** Logical seed_ref → concrete record id map resolved while seeding the world. */
  seed_refs: Record<string, { type: string; id: number }>;
  ok: boolean;
  status: string;
  stop_reason: string;
  terminal_state: string;
  assistant_message: string;
  turns_executed: number;
  errors: string[];
  cards: ConversationCardRef[];
  pending_input_request: AgentInputRequest | null;
  approval_triggered: boolean;
  tool_calls: EvalToolCallRecord[];
  db_before: StoredRecord[];
  db_after: StoredRecord[];
  db_diff: EvalDbDiff;
  changes: ChangeRow[];
  external: EvalExternalLog;
  metrics: EvalMetrics;
  user_actions: UserActionRecord[];
  user_sim?: EvalUserSimSummary;
  /** Per-assistant-turn messages (last one used by assistant_text_contains scope="last"). */
  assistant_messages?: string[];
  /** User ↔ assistant transcript for this case (used by semantic rubric judges). */
  transcript?: Array<{ role: "user" | "assistant"; content: string }>;
  /** Timeline-only: per-session snapshots / outputs (used by session-scoped checks). */
  sessions?: TimelineSessionOutput[];
}

/** Convenience aliases for internal composition. */
export type EvalRecordType = RecordType;
