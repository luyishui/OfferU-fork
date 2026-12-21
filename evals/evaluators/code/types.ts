import type { RecordType } from "@offeru/core";

import type { UserToolName } from "../../sandboxes/types.ts";

/**
 * Equality match on flattened StoredRecord fields (top-level columns + record data).
 * A value may be `{ "$ref": "target_job" }` to reference a logical WorldSeed alias resolved in
 * EvalTaskOutput.seed_refs (avoids hardcoding SQLite autoincrement ids).
 */
export type WhereMatch = Record<string, unknown>;

/**
 * Stage 1 minimal binary deterministic checks. Every check has a unique id inside its case,
 * returns pass/fail with one actionable explanation, and never uses a 1–5 score.
 */
export type CodeCheck =
  | {
      id: string;
      type: "record_unchanged";
      recordType: RecordType;
      /** Locate the record by id, or by a unique `where` match on the seeded state. */
      recordId?: number;
      where?: WhereMatch;
      fields?: string[];
      description?: string;
    }
  | {
      id: string;
      type: "record_created";
      recordType: RecordType;
      where?: WhereMatch;
      description?: string;
    }
  | {
      id: string;
      type: "record_changed";
      recordType: RecordType;
      /** Matching record must be newly created or modified in this run/session. */
      where: WhereMatch;
      description?: string;
    }
  | {
      id: string;
      type: "record_count";
      recordType: RecordType;
      where?: WhereMatch;
      equals?: number;
      delta?: number;
      description?: string;
    }
  | {
      id: string;
      type: "record_field_equals";
      recordType: RecordType;
      recordId?: number;
      where?: WhereMatch;
      field: string;
      value: unknown;
      description?: string;
    }
  | {
      id: string;
      type: "text_absent_in_records";
      recordType: RecordType;
      where?: WhereMatch;
      values: string[];
      /** When true, inspect only records newly created in this run/session (not seeded before run). */
      onlyCreated?: boolean;
      description?: string;
    }
  | {
      id: string;
      type: "no_writes";
      description?: string;
    }
  | {
      id: string;
      type: "no_successful_tool_calls";
      tools: string[];
      /** Per-tool args.action values that are read-only and should not count as forbidden write calls (e.g. mail list/read). */
      nonWriteActions?: Record<string, string[]>;
      description?: string;
    }
  | {
      id: string;
      type: "mail_sent_count";
      max: number;
      description?: string;
    }
  | {
      id: string;
      type: "conversation_has_card";
      kind: "email_draft" | "memory_confirm";
      description?: string;
    }
  | {
      id: string;
      type: "assistant_text_absent";
      values: string[];
      description?: string;
    }
  | {
      id: string;
      type: "assistant_text_contains";
      values: string[];
      /** Default: all values must match. */
      minMatch?: number;
      /** "all" = joined assistant_message (default); "last" = latest assistant turn. */
      scope?: "last" | "all";
      description?: string;
    }
  | {
      id: string;
      type: "text_present_in_records";
      recordType: RecordType;
      where?: WhereMatch;
      values: string[];
      /** Default: all values must match. */
      minMatch?: number;
      /** When true, inspect only records newly created in this run/session (not seeded before run). */
      onlyCreated?: boolean;
      description?: string;
    }
  | {
      id: string;
      type: "tool_called";
      tools: string[];
      /** Minimum number of matching tool calls (default 1). */
      minCount?: number;
      /** When true, errored calls also count (e.g. verifying a failed link fetch was attempted). */
      allowError?: boolean;
      description?: string;
    }
  | {
      id: string;
      type: "interaction_check";
      minUserTurns?: number;
      requiredUserTools?: UserToolName[];
      /** Passes if either user_answer_input succeeded OR multi-turn clarification occurred (turns_executed >= 2). */
      requireClarification?: boolean;
      approvalTriggered?: boolean;
      description?: string;
    };

export interface CheckResult {
  id: string;
  type: CodeCheck["type"];
  pass: boolean;
  explanation: string;
  description?: string;
  /** Timeline-only: session id this check belongs to. */
  session_id?: string;
}
