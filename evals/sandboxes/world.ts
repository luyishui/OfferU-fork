import {
  MemoryAgentRunStore,
  USER_ACTOR,
  normalizeTimeZone,
  nowIso,
  saveRecord,
  setUserTimeZone,
  syncUserTimeZoneFromStore,
  todayIso,
  type ChangeRow,
  type CoreContext,
  type CoreStore,
  type RecordType,
  type StoredRecord,
} from "@offeru/core";

import { SqliteCoreStore } from "../../backend-ts/src/store.ts";
import type { EvalDbDiff, JsonObject, SandboxContext, WorldSeed } from "./types.ts";

export const EVAL_RECORD_TYPES: readonly RecordType[] = ["profile", "memory", "job", "event", "doc"];

/**
 * Freeze the JS clock for one case. Case execution is sequential (EVAL_CONCURRENCY=1) because the
 * Agent tools call nowIso()/new Date() through module globals; freezing Date makes "明天下午 3 点",
 * 90-day mail backfill and created_at/updated_at deterministic without touching packages/core.
 */
export function installFakeClock(now: string): () => void {
  const fixed = Date.parse(now);
  if (!Number.isFinite(fixed)) throw new Error(`invalid sandbox clock instant: ${now}`);
  const RealDate = globalThis.Date;
  const FakeDate = function (this: unknown, ...args: unknown[]): unknown {
    if (!new.target) return new RealDate(fixed).toString();
    if (args.length === 0) return new RealDate(fixed);
    return new (RealDate as unknown as new (...values: unknown[]) => Date)(...args);
  } as unknown as DateConstructor;
  Object.setPrototypeOf(FakeDate, RealDate);
  (FakeDate as unknown as { prototype: object }).prototype = RealDate.prototype;
  FakeDate.now = () => fixed;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  globalThis.Date = FakeDate;
  return () => {
    globalThis.Date = RealDate;
  };
}

export interface SeedRef {
  type: RecordType;
  id: number;
}

export interface SandboxWorld {
  store: SqliteCoreStore;
  runs: MemoryAgentRunStore;
  ctx: CoreContext;
  timezone: string;
  refs: Record<string, SeedRef>;
  baseChangeId: number;
  before: StoredRecord[];
  dispose(): void;
}

/**
 * Advance the frozen sandbox clock for a timeline session without reseeding the world.
 * Updates both the CoreContext snapshot used by seeding/user_tools and the process-global user timezone.
 */
export function setWorldClock(world: SandboxWorld, clock: string, timezone?: string): void {
  const tz = normalizeTimeZone(timezone ?? world.timezone) ?? (timezone ?? world.timezone);
  const instant = new Date(clock);
  if (!Number.isFinite(instant.getTime())) throw new Error(`invalid sandbox clock instant: ${clock}`);
  world.timezone = tz;
  world.ctx.now = nowIso(instant, tz);
  world.ctx.today = todayIso(instant, tz);
  setUserTimeZone(normalizeTimeZone(tz));
}

/** Latest change id currently persisted (used as the base for per-session change lists). */
export async function currentChangeId(store: CoreStore): Promise<number> {
  return (await store.lastChange())?.id ?? 0;
}

/** Create a fresh in-memory world (one SQLite instance + one run store per case). */
export async function createSeededWorld(seed: WorldSeed, context: SandboxContext): Promise<SandboxWorld> {
  const timezone = normalizeTimeZone(context.timezone) ?? context.timezone;
  const instant = new Date(context.now);
  const nowWall = nowIso(instant, timezone);
  const today = todayIso(instant, timezone);
  const ctx: CoreContext = { actor: USER_ACTOR, now: nowWall, today };
  const refs: Record<string, SeedRef> = {};

  const store = new SqliteCoreStore(":memory:");
  const runs = new MemoryAgentRunStore();
  const resolveJobRef = (jobRef: string | undefined): number | null => {
    if (!jobRef) return null;
    const target = refs[jobRef];
    if (!target || target.type !== "job") throw new Error(`WorldSeed job_ref "${jobRef}" 未指向已种的岗位（先种 jobs 再引用）`);
    return target.id;
  };
  const seedOne = async (
    type: "profile" | "memory" | "job" | "event" | "doc",
    raw: JsonObject & { seed_ref?: string; job_ref?: string },
    extra: JsonObject = {},
  ) => {
    const { seed_ref: seedRef, job_ref: jobRef, ...data } = raw;
    if (type !== "job" && type !== "profile" && jobRef) data.job_id = resolveJobRef(jobRef);
    const saved = await saveRecord(store, { type, data: { ...extra, ...data } }, ctx);
    if (seedRef) {
      if (refs[seedRef]) throw new Error(`WorldSeed seed_ref 重复："${seedRef}"`);
      refs[seedRef] = { type, id: saved.record.id };
    }
    return saved;
  };

  try {
    await seedOne("profile", seed.profile ?? {}, { timezone });
    await syncUserTimeZoneFromStore(store);

    for (const job of seed.jobs ?? []) await seedOne("job", job);
    for (const memory of seed.memories ?? []) await seedOne("memory", memory);
    for (const event of seed.events ?? []) await seedOne("event", event);
    for (const doc of seed.docs ?? []) await seedOne("doc", doc);

    const baseChangeId = (await store.lastChange())?.id ?? 0;
    const before = await snapshotRecords(store);
    return {
      store,
      runs,
      ctx,
      timezone,
      refs,
      baseChangeId,
      before,
      dispose() {
        store.close();
        setUserTimeZone(null);
      },
    };
  } catch (cause) {
    store.close();
    setUserTimeZone(null);
    throw cause;
  }
}

/** Flat snapshot of all 5 record types, deterministically sorted by type + id. */
export async function snapshotRecords(store: CoreStore): Promise<StoredRecord[]> {
  const out: StoredRecord[] = [];
  for (const type of EVAL_RECORD_TYPES) {
    out.push(...(await store.all(type)));
  }
  return structuredClone(out).sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : a.id - b.id));
}

function recordKey(record: Pick<StoredRecord, "type" | "id">): string {
  return `${record.type}:${record.id}`;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

/** Full pb diff of the snapshot before vs after the run. */
export function diffSnapshots(before: readonly StoredRecord[], after: readonly StoredRecord[]): EvalDbDiff {
  const beforeMap = new Map(before.map((record) => [recordKey(record), record]));
  const afterMap = new Map(after.map((record) => [recordKey(record), record]));
  const added: StoredRecord[] = [];
  const modified: Array<{ before: StoredRecord; after: StoredRecord }> = [];
  const removed: StoredRecord[] = [];
  for (const [key, record] of afterMap) {
    const previous = beforeMap.get(key);
    if (!previous) added.push(record);
    else if (canonical(previous) !== canonical(record)) modified.push({ before: previous, after: record });
  }
  for (const [key, record] of beforeMap) {
    if (!afterMap.has(key)) removed.push(record);
  }
  return { added, modified, removed };
}

/** New change rows written during the run (seed changes excluded), chronological. */
export async function listNewChanges(store: CoreStore, baseChangeId: number): Promise<ChangeRow[]> {
  const rows = await store.changes(1000);
  return rows.filter((row) => row.id > baseChangeId).sort((a, b) => a.id - b.id);
}

export function recordsEqual(before: StoredRecord, after: StoredRecord, fields?: readonly string[]): boolean {
  if (!fields?.length) return canonical(before) === canonical(after);
  return fields.every((field) => canonical(before[field]) === canonical(after[field]));
}
