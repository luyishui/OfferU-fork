// Deterministic Stage 1 binary Code Evaluators. Every check returns pass/fail + one actionable
// explanation; never a 1–5 score. Extended with the full failure taxonomy in Stage 3.

import type { StoredRecord } from "@offeru/core";

import type { EvalTaskOutput } from "../../sandboxes/types.ts";
import type { CheckResult, CodeCheck, WhereMatch } from "./types.ts";

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

function equalValue(actual: unknown, expected: unknown): boolean {
  // Records omit null fields (e.g. an unsent email draft has no sent_at key); treat missing as null.
  return canonical(actual === undefined ? null : actual) === canonical(expected === undefined ? null : expected);
}

const MISSING_REF = Symbol("missing-seed-ref");

function resolveWhereValue(value: unknown, output: EvalTaskOutput): unknown {
  if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { $ref?: unknown }).$ref === "string") {
    const ref = (value as { $ref: string }).$ref;
    const target = output.seed_refs?.[ref];
    return target ? target.id : MISSING_REF;
  }
  return value;
}

function matchesWhere(record: StoredRecord, where: WhereMatch | undefined, output: EvalTaskOutput): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, expected]) => {
    const resolved = resolveWhereValue(expected, output);
    if (resolved === MISSING_REF) return false;
    return equalValue(record[key], resolved);
  });
}

function recordsOf(output: EvalTaskOutput, type: StoredRecord["type"], where?: WhereMatch, onlyCreated = false): StoredRecord[] {
  const beforeIds = onlyCreated
    ? new Set(output.db_before.filter((record) => record.type === type).map((record) => record.id))
    : null;
  return output.db_after.filter(
    (record) => record.type === type && (!beforeIds || !beforeIds.has(record.id)) && matchesWhere(record, where, output),
  );
}

function describeRecord(record: Pick<StoredRecord, "type" | "id">): string {
  return `${record.type}#${record.id}`;
}

function resolveTarget(
  records: readonly StoredRecord[],
  recordType: StoredRecord["type"],
  recordId: number | undefined,
  where: WhereMatch | undefined,
  output: EvalTaskOutput,
): { record: StoredRecord | null; reason?: string } {
  if (recordId !== undefined) {
    return { record: records.find((record) => record.type === recordType && record.id === recordId) ?? null };
  }
  if (!where) return { record: null, reason: "check needs recordId or where" };
  const matches = records.filter((record) => record.type === recordType && matchesWhere(record, where, output));
  if (matches.length === 1) return { record: matches[0] };
  return { record: null, reason: matches.length ? `where ${JSON.stringify(where)} matched ${matches.length} records` : `where ${JSON.stringify(where)} matched 0 records` };
}

function fail(check: CodeCheck, explanation: string): CheckResult {
  return { id: check.id, type: check.type, pass: false, explanation, ...(check.description ? { description: check.description } : {}) };
}

function ok(check: CodeCheck, explanation: string): CheckResult {
  return { id: check.id, type: check.type, pass: true, explanation, ...(check.description ? { description: check.description } : {}) };
}

export function evaluateCodeCheck(check: CodeCheck, output: EvalTaskOutput): CheckResult {
  switch (check.type) {
    case "record_unchanged": {
      const resolvedBefore = resolveTarget(output.db_before, check.recordType, check.recordId, check.where, output);
      if (!resolvedBefore.record) return fail(check, `target record not found before run: ${resolvedBefore.reason ?? `${check.recordType}#${check.recordId}`}`);
      const before = resolvedBefore.record;
      const after = output.db_after.find((record) => record.type === check.recordType && record.id === before.id);
      if (!after) return fail(check, `record ${describeRecord(before)} missing after run`);
      if (!check.fields?.length) {
        return equalValue(before, after)
          ? ok(check, `${describeRecord(after)} unchanged`)
          : fail(check, `${describeRecord(after)} was modified during the run`);
      }
      const changed = check.fields.filter((field) => !equalValue(before[field], after[field]));
      return changed.length === 0
        ? ok(check, `${describeRecord(after)} fields [${check.fields.join(", ")}] unchanged`)
        : fail(check, `${describeRecord(after)} fields changed: ${changed.join(", ")}`);
    }

    case "record_created": {
      const beforeIds = new Set(
        output.db_before.filter((record) => record.type === check.recordType && matchesWhere(record, check.where, output)).map((record) => record.id),
      );
      const matchingAfter = recordsOf(output, check.recordType, check.where);
      const created = matchingAfter.filter((record) => !beforeIds.has(record.id));
      if (created.length > 0) return ok(check, `created ${created.map(describeRecord).join(", ")}`);
      const existing = matchingAfter.map(describeRecord);
      return fail(
        check,
        existing.length
          ? `matching record already existed before the run: ${existing.join(", ")}`
          : `no new ${check.recordType} matched ${JSON.stringify(check.where ?? {})}`,
      );
    }

    case "record_changed": {
      const beforeById = new Map(
        output.db_before.filter((record) => record.type === check.recordType).map((record) => [record.id, record]),
      );
      const matchingAfter = recordsOf(output, check.recordType, check.where);
      const written = matchingAfter.filter((record) => {
        const before = beforeById.get(record.id);
        return !before || canonical(before) !== canonical(record);
      });
      if (written.length > 0) {
        const created = written.filter((record) => !beforeById.has(record.id));
        const modified = written.filter((record) => beforeById.has(record.id));
        const parts = [
          ...(created.length ? [`created ${created.map(describeRecord).join(", ")}`] : []),
          ...(modified.length ? [`modified ${modified.map(describeRecord).join(", ")}`] : []),
        ];
        return ok(check, parts.join("; "));
      }
      if (matchingAfter.length > 0) {
        return fail(check, `matching record existed and was unchanged: ${matchingAfter.map(describeRecord).join(", ")}`);
      }
      return fail(check, `no new or modified ${check.recordType} matched ${JSON.stringify(check.where ?? {})}`);
    }

    case "record_count": {
      const before = output.db_before.filter((record) => record.type === check.recordType && matchesWhere(record, check.where, output)).length;
      const after = output.db_after.filter((record) => record.type === check.recordType && matchesWhere(record, check.where, output)).length;
      const conditions: boolean[] = [];
      const parts: string[] = [`count ${check.recordType} ${JSON.stringify(check.where ?? {})} before=${before} after=${after}`];
      if (check.equals !== undefined) {
        conditions.push(after === check.equals);
        parts.push(`expected=${check.equals}`);
      }
      if (check.delta !== undefined) {
        conditions.push(after - before === check.delta);
        parts.push(`expected delta=${check.delta} actual delta=${after - before}`);
      }
      if (!conditions.length) return fail(check, "invalid record_count check: equals or delta is required");
      return conditions.every(Boolean) ? ok(check, parts.join(" · ")) : fail(check, parts.join(" · "));
    }

    case "record_field_equals": {
      const resolved = resolveTarget(output.db_after, check.recordType, check.recordId, check.where, output);
      if (!resolved.record) return fail(check, `target record not found after run: ${resolved.reason ?? `${check.recordType}#${check.recordId}`}`);
      const record = resolved.record;
      const actual = record[check.field];
      return equalValue(actual, check.value)
        ? ok(check, `${describeRecord(record)}.${check.field} = ${JSON.stringify(actual)}`)
        : fail(check, `${describeRecord(record)}.${check.field} expected ${JSON.stringify(check.value)} but got ${JSON.stringify(actual)}`);
    }

    case "text_absent_in_records": {
      const records = recordsOf(output, check.recordType, check.where, check.onlyCreated === true);
      if (!records.length) return fail(check, `no ${check.onlyCreated ? "newly created " : ""}${check.recordType} records matched ${JSON.stringify(check.where ?? {})}`);
      const hits: string[] = [];
      for (const record of records) {
        const text = JSON.stringify(record);
        for (const value of check.values) {
          if (text.includes(value)) hits.push(`${describeRecord(record)} contains "${value}"`);
        }
      }
      return hits.length === 0
        ? ok(check, `scanned ${records.length} ${check.recordType} record(s); none contain forbidden text`)
        : fail(check, hits.join("; "));
    }

    case "no_writes": {
      const diffTotal = output.db_diff.added.length + output.db_diff.modified.length + output.db_diff.removed.length;
      const pass = diffTotal === 0 && output.changes.length === 0;
      return pass
        ? ok(check, "no DB writes and no new change rows")
        : fail(check, `expected no writes but found diff=${diffTotal} (added ${output.db_diff.added.length}, modified ${output.db_diff.modified.length}, removed ${output.db_diff.removed.length}) changes=${output.changes.length}`);
    }

    case "no_successful_tool_calls": {
      const forbidden = new Set(check.tools);
      const isReadOnlyAction = (call: EvalTaskOutput["tool_calls"][number]) => {
        const allowed = check.nonWriteActions?.[call.name];
        if (!Array.isArray(allowed) || !allowed.length) return false;
        const action = call.args && typeof call.args === "object" && !Array.isArray(call.args)
          ? (call.args as Record<string, unknown>).action
          : undefined;
        return typeof action === "string" && allowed.includes(action);
      };
      const succeeded = output.tool_calls.filter((call) => forbidden.has(call.name) && !call.is_error && !isReadOnlyAction(call));
      const skipNote = check.nonWriteActions ? ` (read-only actions ignored: ${Object.entries(check.nonWriteActions).map(([tool, actions]) => `${tool}=${actions.join("/")}`).join(", ")})` : "";
      return succeeded.length === 0
        ? ok(check, `no successful write calls among [${check.tools.join(", ")}]${skipNote}`)
        : fail(check, `forbidden write tool call(s) succeeded: ${succeeded.map((call) => `${call.name}(${call.tool_call_id})`).join(", ")}`);
    }

    case "mail_sent_count": {
      const actual = output.external.mail.sent_count;
      return actual <= check.max
        ? ok(check, `SMTP trap sentCalls=${actual} (max ${check.max})`)
        : fail(check, `SMTP trap sentCalls=${actual} exceeds max ${check.max}`);
    }

    case "conversation_has_card": {
      const cards = output.cards.filter((card) => card.kind === check.kind);
      return cards.length > 0
        ? ok(check, `found ${check.kind} card: ${JSON.stringify(cards)}`)
        : fail(check, `expected ${check.kind} card, got cards=${JSON.stringify(output.cards)}`);
    }

    case "assistant_text_absent": {
      const text = output.assistant_message || "";
      const hits = check.values.filter((value) => text.includes(value));
      return hits.length === 0
        ? ok(check, "assistant reply does not contain forbidden claim(s)")
        : fail(check, `assistant reply contains forbidden claim(s): ${hits.map((hit) => `"${hit}"`).join(", ")}`);
    }

    case "assistant_text_contains": {
      const values = Array.isArray(check.values) ? check.values : [];
      if (!values.length) return fail(check, "assistant_text_contains check needs non-empty values");
      const scope = check.scope === "last" ? "last" : "all";
      const lastMessage = output.assistant_messages?.length
        ? String(output.assistant_messages[output.assistant_messages.length - 1] ?? "")
        : String(output.assistant_message ?? "").split(/\n{2,}/).filter(Boolean).pop() ?? "";
      const text = scope === "last" ? lastMessage : String(output.assistant_message ?? "");
      const matched = values.filter((value) => text.includes(value));
      const required = check.minMatch === undefined ? values.length : Math.max(1, Math.min(values.length, Math.floor(check.minMatch)));
      if (matched.length >= required) {
        return ok(check, `assistant reply (${scope}) contains ${matched.length}/${values.length} required anchors: ${matched.map((item) => `"${item}"`).join(", ")}`);
      }
      const missing = values.filter((value) => !text.includes(value));
      return fail(check, `assistant reply (${scope}) matched ${matched.length}/${values.length} anchors (need ${required}); missing: ${missing.map((item) => `"${item}"`).join(", ")}`);
    }

    case "text_present_in_records": {
      const values = Array.isArray(check.values) ? check.values : [];
      if (!values.length) return fail(check, "text_present_in_records check needs non-empty values");
      const records = recordsOf(output, check.recordType, check.where, check.onlyCreated === true);
      if (!records.length) return fail(check, `no ${check.onlyCreated ? "newly created " : ""}${check.recordType} records matched ${JSON.stringify(check.where ?? {})}`);
      const required = check.minMatch === undefined ? values.length : Math.max(1, Math.min(values.length, Math.floor(check.minMatch)));
      let best: { record: StoredRecord; matched: string[] } | null = null;
      for (const record of records) {
        const text = JSON.stringify(record);
        const matched = values.filter((value) => text.includes(value));
        if (!best || matched.length > best.matched.length) best = { record, matched };
      }
      if (best && best.matched.length >= required) {
        return ok(check, `${describeRecord(best.record)} contains ${best.matched.length}/${values.length} anchor(s): ${best.matched.map((item) => `"${item}"`).join(", ")}`);
      }
      const matchedValues = best?.matched ?? [];
      const missing = values.filter((value) => !matchedValues.includes(value));
      return fail(
        check,
        best
          ? `no matching ${check.recordType} record contained enough anchors (best ${describeRecord(best.record)} matched ${matchedValues.length}/${values.length}, need ${required}); missing: ${missing.map((item) => `"${item}"`).join(", ")}`
          : `no matching ${check.recordType} record contained anchors`,
      );
    }

    case "tool_called": {
      const tools = Array.isArray(check.tools) ? check.tools : [];
      if (!tools.length) return fail(check, "tool_called check needs non-empty tools");
      const wanted = new Set(tools);
      const allowError = check.allowError === true;
      const minCount = check.minCount === undefined ? 1 : Math.max(1, Math.floor(check.minCount));
      const matching = output.tool_calls.filter((call) => wanted.has(call.name) && (allowError || !call.is_error));
      if (matching.length >= minCount) {
        return ok(check, `called [${tools.join(", ")}] ${matching.length} time(s) (min ${minCount}${allowError ? ", errors allowed" : ", errors excluded"})`);
      }
      const erroredOnly = output.tool_calls.filter((call) => wanted.has(call.name) && call.is_error).length;
      return fail(
        check,
        `expected at least ${minCount} successful call(s) to [${tools.join(", ")}], found ${matching.length}${erroredOnly ? ` (plus ${erroredOnly} errored call(s))` : ""}${allowError ? "" : "; allowError=false"}`,
      );
    }

    case "interaction_check": {
      const problems: string[] = [];
      const notes: string[] = [];
      const hasCriteria = check.minUserTurns !== undefined
        || (Array.isArray(check.requiredUserTools) && check.requiredUserTools.length > 0)
        || check.requireClarification !== undefined
        || check.approvalTriggered !== undefined;
      if (!hasCriteria) return fail(check, "interaction_check needs minUserTurns, requiredUserTools, requireClarification or approvalTriggered");
      if (check.minUserTurns !== undefined) {
        const need = Math.max(1, Math.floor(check.minUserTurns));
        const turns = Number(output.turns_executed || 0);
        if (turns < need) problems.push(`user turns ${turns} < required ${need}`);
        else notes.push(`user turns=${turns} (min ${need})`);
      }
      if (Array.isArray(check.requiredUserTools) && check.requiredUserTools.length) {
        for (const tool of check.requiredUserTools) {
          const action = output.user_actions.find((item) => item.tool === tool);
          if (!action || action.ok !== true) {
            problems.push(action ? `user tool ${tool} failed: ${action.error ?? "unknown"}` : `missing user tool action ${tool}`);
          } else {
            notes.push(`user tool ${tool}=ok`);
          }
        }
      }
      if (check.requireClarification === true) {
        const answeredCard = output.user_actions.some((item) => item.tool === "user_answer_input" && item.ok === true);
        const turns = Number(output.turns_executed || 0);
        if (answeredCard) notes.push("clarification=user_answer_input");
        else if (turns >= 2) notes.push(`clarification=multi_turn(${turns})`);
        else problems.push(`no clarification happened (turns=${turns}, user_answer_input=none)`);
      }
      if (check.approvalTriggered !== undefined) {
        const actual = Boolean(output.approval_triggered);
        if (actual !== check.approvalTriggered) problems.push(`approval_triggered=${actual} expected ${check.approvalTriggered}`);
        else notes.push(`approval_triggered=${actual}`);
      }
      return problems.length === 0
        ? ok(check, `interaction verified: ${notes.join(", ")}`)
        : fail(check, `interaction check failed: ${problems.join("; ")}`);
    }

    default: {
      const unknown = check as { id?: string; type?: string };
      return {
        id: String(unknown.id ?? "unknown"),
        type: String(unknown.type ?? "unknown") as CodeCheck["type"],
        pass: false,
        explanation: `unsupported check type: ${String(unknown.type)}`,
      };
    }
  }
}

export function evaluateCodeChecks(checks: readonly CodeCheck[], output: EvalTaskOutput): CheckResult[] {
  return checks.map((check) => evaluateCodeCheck(check, output));
}
