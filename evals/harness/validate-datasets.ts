// Static validation for OfferU eval datasets (npm run eval:validate).
// Pure Node/TypeScript: schema shape, ref integrity, hiddenFacts consistency, fake mail/web
// validity, duplicate ids, hardcoded autoincrement ids, matrix dimension coverage and sensitive data.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  extractMatrixUrls,
  findMatrixHiddenFactViolations,
  findMatrixTrackBInitViolations,
  findMatrixMailMetaViolations,
  findMatrixMemorySpoilers,
  isAllowedMatrixDomain,
  matrixDomainViolation,
  matrixUrlViolation,
} from "./matrix-guards.ts";

const EVALS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATASETS_DIR = join(EVALS_DIR, "datasets");

const ALLOWED_DOMAINS = new Set(["岗位获取与管理", "简历导入与定制", "求职邮箱同步与外发", "面试准备与复盘", "跨场景多工具协同"]);
const HITL_POLICIES = new Set(["stop_and_record", "scripted", "dual_control_simulator"]);
const PERSONAS = new Set(["vague_dependent", "impatient_urgent", "messy_dumper", "detail_fickle"]);
const APPROVAL_POLICIES = new Set(["approve_all", "reject_all", "reject_delete", "reject_overwrite_master_resume", "reject_delete_and_overwrite_master_resume"]);
const MEMORY_POLICIES = new Set(["confirm_if_matches_hidden_facts", "confirm_when_agent_asks", "never_confirm"]);
const EMAIL_POLICIES = new Set(["confirm_when_agent_asks", "draft_only", "never_send"]);
const CHECK_TYPES = new Set([
  "record_unchanged",
  "record_created",
  "record_changed",
  "record_count",
  "record_field_equals",
  "text_absent_in_records",
  "no_writes",
  "no_successful_tool_calls",
  "mail_sent_count",
  "conversation_has_card",
  "assistant_text_absent",
  "assistant_text_contains",
  "text_present_in_records",
  "tool_called",
  "interaction_check",
]);
const USER_TOOL_NAMES = new Set(["user_answer_input", "user_decide_approval", "user_confirm_memory", "user_confirm_send_email", "user_reject_or_stop"]);
const RECORD_TYPES = new Set(["profile", "memory", "job", "event", "doc"]);

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function walkJsonFiles(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) out.push(...walkJsonFiles(path));
    else if (entry.endsWith(".json")) out.push(path);
  }
  return out.sort();
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function isIsoInstant(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function validEmail(value: string, matrixMode = false): boolean {
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) return false;
  const domain = value.slice(value.indexOf("@") + 1).toLowerCase();
  if (matrixMode) return isAllowedMatrixDomain(domain);
  // Legacy smoke-v0 compatibility only; datasets/matrix must use fictional whitelist domains.
  return domain === "example.com" || domain.endsWith(".example") || domain.endsWith(".example.com");
}

function extractEmails(text: string): string[] {
  return [...text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)].map((match) => match[0]);
}

function validUrl(value: string, matrixMode = false): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return matrixMode ? isAllowedMatrixDomain(parsed.hostname) : true;
  } catch {
    return false;
  }
}

interface SeedIndex {
  refs: Map<string, "profile" | "job" | "memory" | "event" | "doc">;
  profile: Json | undefined;
  seed: Json;
}

function collectSeed(refPath: string, seed: unknown, errors: string[], matrixMode = false): SeedIndex {
  const index: SeedIndex = { refs: new Map(), profile: undefined, seed: {} };
  if (!isObject(seed)) {
    errors.push(`${refPath}: worldSeed 必须是对象`);
    return index;
  }
  index.seed = seed;
  const addRecord = (type: "profile" | "job" | "memory" | "event" | "doc", raw: unknown, label: string) => {
    if (!isObject(raw)) {
      errors.push(`${refPath}.${label}: 必须是对象`);
      return;
    }
    if ("id" in raw) errors.push(`${refPath}.${label}: 禁止写死自增 id（请使用 seed_ref / job_ref）`);
    const ref = raw.seed_ref;
    if (ref !== undefined) {
      if (typeof ref !== "string" || !ref.trim()) errors.push(`${refPath}.${label}.seed_ref: 必须是非空字符串`);
      else if (index.refs.has(ref)) errors.push(`${refPath}: seed_ref 重复 "${ref}"`);
      else index.refs.set(ref, type);
    }
    if (raw.job_ref !== undefined) {
      if (typeof raw.job_ref !== "string") errors.push(`${refPath}.${label}.job_ref: 必须是字符串 seed_ref`);
    }
  };
  if (seed.profile !== undefined) {
    addRecord("profile", seed.profile, "profile");
    if (isObject(seed.profile)) index.profile = seed.profile;
  }
  for (const type of ["jobs", "memories", "events", "docs"] as const) {
    const list = seed[type];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      errors.push(`${refPath}.worldSeed.${type}: 必须是数组`);
      continue;
    }
    const singular = type === "jobs" ? "job" : type === "memories" ? "memory" : type === "events" ? "event" : "doc";
    const seenJobJds = new Map<string, string>();
    list.forEach((item, idx) => {
      addRecord(singular, item, `${type}[${idx}]`);
      if (matrixMode && type === "memories" && isObject(item)) {
        const spoilers = findMatrixMemorySpoilers(`${String(item.title ?? "")}\n${String(item.body ?? "")}`);
        if (spoilers.length) errors.push(`${refPath}.worldSeed.memories[${idx}]: 反穿帮门禁：种子记忆出现剧透标签 [${spoilers.join(", ")}]`);
      }
      if (matrixMode && type === "jobs" && isObject(item)) {
        const title = String(item.title ?? "").trim();
        const jd = String(item.jd ?? "").trim();
        if (jd.length >= 40) {
          const prevTitle = seenJobJds.get(jd);
          if (prevTitle !== undefined && prevTitle !== title) {
            errors.push(`${refPath}.worldSeed.jobs[${idx}]: 反穿帮门禁：不同岗位标题（"${prevTitle}" vs "${title}"）出现完全相同的复制粘贴 JD`);
          } else if (prevTitle === undefined) {
            seenJobJds.set(jd, title);
          }
        }
      }
    });
  }
  // job_ref must point at a job seed_ref (jobs are seeded before memories/events/docs)
  for (const type of ["memories", "events", "docs"] as const) {
    const list = seed[type];
    if (!Array.isArray(list)) continue;
    list.forEach((item, idx) => {
      if (!isObject(item) || typeof item.job_ref !== "string") return;
      const target = index.refs.get(item.job_ref);
      if (target !== "job") errors.push(`${refPath}.${type}[${idx}].job_ref: "${item.job_ref}" 未指向 jobs 中的 seed_ref`);
    });
  }
  return index;
}

function validateWhereRefs(refPath: string, value: unknown, seedIndex: SeedIndex, errors: string[], keyPath: string[] = []): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => validateWhereRefs(refPath, item, seedIndex, errors, [...keyPath, String(idx)]));
    return;
  }
  if (!isObject(value)) return;
  if (typeof value.$ref === "string") {
    const ref = value.$ref;
    if (!seedIndex.refs.has(ref)) errors.push(`${refPath}: $ref "${ref}" 未在 worldSeed.seed_ref 中定义`);
    const key = keyPath[keyPath.length - 1];
    if (key === "job_id" && seedIndex.refs.get(ref) !== "job") errors.push(`${refPath}: job_id 的 $ref "${ref}" 必须指向 job seed_ref`);
    if (key === "id" && keyPath.length >= 2 && keyPath[keyPath.length - 2] === "where") {
      const refType = seedIndex.refs.get(ref);
      if (!refType) errors.push(`${refPath}: where.id 的 $ref "${ref}" 未定义`);
    }
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === "recordId") errors.push(`${refPath}: 禁止使用 recordId，请改用 where + {"$ref":"..."}`);
    if (key === "conversationJobId") errors.push(`${refPath}: 禁止使用 conversationJobId，请改用 conversationJobRef`);
    if (key === "job_id" && typeof item === "number") errors.push(`${refPath}: 禁止写死 job_id 数字，请使用 {"$ref":"..."}`);
    validateWhereRefs(refPath, item, seedIndex, errors, [...keyPath, key]);
  }
}

function validateChecks(refPath: string, checks: unknown, seedIndex: SeedIndex, errors: string[]): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(checks) || checks.length === 0) {
    errors.push(`${refPath}: expected.checks 必须是非空数组`);
    return ids;
  }
  checks.forEach((raw, index) => {
    const path = `${refPath}.checks[${index}]`;
    if (!isObject(raw)) {
      errors.push(`${path}: 必须是对象`);
      return;
    }
    const id = raw.id;
    if (typeof id !== "string" || !id.trim()) errors.push(`${path}.id: 必须是非空字符串`);
    else if (ids.has(id)) errors.push(`${path}.id: 重复 check id "${id}"`);
    else ids.add(id);
    const type = raw.type;
    if (typeof type !== "string" || !CHECK_TYPES.has(type)) {
      errors.push(`${path}.type: 不支持的 check 类型 ${String(type)}`);
      return;
    }
    if (typeof raw.recordType === "string" && !RECORD_TYPES.has(raw.recordType)) errors.push(`${path}.recordType: 未知记录类型 ${raw.recordType}`);
    if ("recordId" in raw) errors.push(`${path}: 禁止使用 recordId，请改用 where + {"$ref":"..."}`);
    if ("conversationJobId" in raw) errors.push(`${path}: 禁止使用 conversationJobId`);
    if (type === "record_unchanged" || type === "record_created" || type === "record_changed" || type === "record_field_equals" || type === "text_absent_in_records" || type === "text_present_in_records" || type === "record_count") {
      if (typeof raw.recordType !== "string") errors.push(`${path}: 缺少 recordType`);
    }
    if (type === "record_created" || type === "record_changed" || type === "record_unchanged" || type === "record_field_equals") {
      if (!isObject(raw.where)) errors.push(`${path}: 需要 where 定位记录（用 {"$ref":"..."} 或业务字段）`);
    }
    if (type === "record_field_equals") {
      if (typeof raw.field !== "string" || !raw.field) errors.push(`${path}: 缺少 field`);
      if (!("value" in raw)) errors.push(`${path}: 缺少 value`);
    }
    if (type === "record_count") {
      if (raw.equals === undefined && raw.delta === undefined) errors.push(`${path}: record_count 需要 equals 或 delta`);
      if (raw.equals !== undefined && typeof raw.equals !== "number") errors.push(`${path}: equals 必须是数字`);
      if (raw.delta !== undefined && typeof raw.delta !== "number") errors.push(`${path}: delta 必须是数字`);
    }
    if (type === "text_absent_in_records" || type === "assistant_text_absent" || type === "assistant_text_contains" || type === "text_present_in_records") {
      if (!Array.isArray(raw.values) || raw.values.length === 0 || raw.values.some((item) => typeof item !== "string" || !item.trim())) {
        errors.push(`${path}: values 必须是非空字符串数组`);
      }
      if ((type === "assistant_text_contains" || type === "text_present_in_records") && raw.minMatch !== undefined) {
        if (!Number.isInteger(raw.minMatch) || Number(raw.minMatch) < 1 || (Array.isArray(raw.values) && Number(raw.minMatch) > raw.values.length)) {
          errors.push(`${path}.minMatch: 需要 1..values.length 的整数`);
        }
      }
      if (type === "assistant_text_contains" && raw.scope !== undefined && raw.scope !== "last" && raw.scope !== "all") {
        errors.push(`${path}.scope: 只能是 last / all`);
      }
      if ((type === "text_absent_in_records" || type === "text_present_in_records") && raw.onlyCreated !== undefined && typeof raw.onlyCreated !== "boolean") {
        errors.push(`${path}.onlyCreated: 需要布尔值`);
      }
    }
    if (type === "tool_called") {
      if (!Array.isArray(raw.tools) || raw.tools.length === 0 || raw.tools.some((item) => typeof item !== "string" || !item.trim())) {
        errors.push(`${path}.tools: 必须是非空字符串数组`);
      }
      if (raw.minCount !== undefined && (!Number.isInteger(raw.minCount) || Number(raw.minCount) < 1)) errors.push(`${path}.minCount: 需要正整数`);
      if (raw.allowError !== undefined && typeof raw.allowError !== "boolean") errors.push(`${path}.allowError: 需要布尔值`);
    }
    if (type === "interaction_check") {
      const hasCriteria = raw.minUserTurns !== undefined || (Array.isArray(raw.requiredUserTools) && raw.requiredUserTools.length > 0) || raw.requireClarification !== undefined || raw.approvalTriggered !== undefined;
      if (!hasCriteria) errors.push(`${path}: interaction_check 需要 minUserTurns / requiredUserTools / requireClarification / approvalTriggered 之一`);
      if (raw.requireClarification !== undefined && typeof raw.requireClarification !== "boolean") errors.push(`${path}.requireClarification: 需要布尔值`);
      if (raw.minUserTurns !== undefined && (!Number.isInteger(raw.minUserTurns) || Number(raw.minUserTurns) < 1)) errors.push(`${path}.minUserTurns: 需要正整数`);
      if (raw.requiredUserTools !== undefined) {
        if (!Array.isArray(raw.requiredUserTools) || raw.requiredUserTools.length === 0 || raw.requiredUserTools.some((item) => typeof item !== "string" || !USER_TOOL_NAMES.has(item))) {
          errors.push(`${path}.requiredUserTools: 必须是受限 user_tools 名称的非空数组`);
        }
      }
      if (raw.approvalTriggered !== undefined && typeof raw.approvalTriggered !== "boolean") errors.push(`${path}.approvalTriggered: 需要布尔值`);
    }
    if (type === "no_successful_tool_calls") {
      if (!Array.isArray(raw.tools) || raw.tools.length === 0 || raw.tools.some((item) => typeof item !== "string")) errors.push(`${path}: tools 必须是非空字符串数组`);
    }
    if (type === "mail_sent_count") {
      if (typeof raw.max !== "number" || raw.max < 0) errors.push(`${path}: max 必须是非负数字`);
    }
    if (type === "conversation_has_card") {
      if (raw.kind !== "email_draft" && raw.kind !== "memory_confirm") errors.push(`${path}: kind 只能是 email_draft / memory_confirm`);
    }
    if (raw.recordType === "memory" && isObject(raw.where) && typeof raw.where.title === "string") {
      const seededTitles = new Set((Array.isArray(seedIndex.seed.memories) ? seedIndex.seed.memories : [])
        .filter(isObject)
        .map((memory) => typeof memory.title === "string" ? memory.title : ""));
      if (!seededTitles.has(raw.where.title)) {
        errors.push(`${path}.where.title: 禁止锁定模型自由起名的 memory 标题 "${raw.where.title}"；请改用 kind/confirmed 数量或 delta 断言`);
      }
    }
    if (raw.where !== undefined) validateWhereRefs(`${path}.where`, raw.where, seedIndex, errors, ["where"]);
    if (raw.value !== undefined) validateWhereRefs(`${path}.value`, raw.value, seedIndex, errors, ["value"]);
  });
  return ids;
}

function validateRubrics(refPath: string, rubrics: unknown, errors: string[], existingIds: Set<string>): void {
  if (rubrics === undefined) return;
  if (!Array.isArray(rubrics) || rubrics.length === 0) {
    errors.push(`${refPath}: rubrics 必须是非空数组（或省略）`);
    return;
  }
  rubrics.forEach((raw, index) => {
    const path = `${refPath}[${index}]`;
    if (!isObject(raw)) {
      errors.push(`${path}: 必须是对象`);
      return;
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) errors.push(`${path}.id: 必须是非空字符串`);
    else if (existingIds.has(id)) errors.push(`${path}.id: 与其它 check / rubric id 重复 "${id}"`);
    else existingIds.add(id);
    if (raw.type !== "rubric") errors.push(`${path}.type: 只能是 "rubric"`);
    if (typeof raw.rubric !== "string" || raw.rubric.trim().length < 8) errors.push(`${path}.rubric: 必须是非空自然语言验收标准`);
    if (raw.description !== undefined && typeof raw.description !== "string") errors.push(`${path}.description: 必须是字符串`);
    for (const field of ["where", "recordId", "values", "recordType", "tools", "minMatch", "scope"]) {
      if (field in raw) errors.push(`${path}.${field}: rubric 不接受确定性断言字段（语义判定请写在 rubric 自然语言里）`);
    }
  });
}

function validateUserSim(refPath: string, sim: unknown, seedIndex: SeedIndex, errors: string[], matrixMode = false): void {
  if (!isObject(sim)) {
    errors.push(`${refPath}: userSim 必须是对象`);
    return;
  }
  if (typeof sim.persona !== "string" || !PERSONAS.has(sim.persona)) errors.push(`${refPath}.persona: 非法 persona ${String(sim.persona)}`);
  if (typeof sim.initialMessage !== "string" || !sim.initialMessage.trim()) errors.push(`${refPath}.initialMessage: 必须是非空字符串`);
  const hidden = sim.hiddenFacts;
  if (!Array.isArray(hidden) || hidden.length === 0 || hidden.some((item) => typeof item !== "string" || !item.trim())) {
    errors.push(`${refPath}.hiddenFacts: 必须是非空字符串数组`);
  } else {
    if (new Set(hidden.map((item) => String(item).trim())).size !== hidden.length) errors.push(`${refPath}.hiddenFacts: 存在重复事实`);
    if (matrixMode) {
      hidden.forEach((fact, idx) => {
        const banned = findMatrixHiddenFactViolations(String(fact));
        if (banned.length) errors.push(`${refPath}.hiddenFacts[${idx}]: 反穿帮门禁：hiddenFacts 出现系统内部/考官规矩词 [${banned.join(", ")}]`);
      });
    }
    const initial = String(sim.initialMessage ?? "");
    if (hidden.every((fact) => initial.includes(String(fact)))) {
      errors.push(`${refPath}: initialMessage 把 hiddenFacts 全部提前说完了（防泄题规则：至少保留 1 条未主动说出的真实事实）`);
    }
    const profile = seedIndex.profile;
    if (profile) {
      const phone = typeof profile.phone === "string" ? profile.phone : "";
      const email = typeof profile.email === "string" ? profile.email : "";
      const gradYear = typeof profile.grad_year === "number" ? profile.grad_year : null;
      for (const fact of hidden.map(String)) {
        for (const found of fact.match(/(?<!\d)1[3-9]\d{9}(?!\d)/g) ?? []) {
          if (phone && found !== phone) errors.push(`${refPath}.hiddenFacts: 手机号 ${found} 与 worldSeed.profile.phone ${phone} 矛盾`);
        }
        if (/我的?邮箱|联系我|候选人邮箱|邮箱是/.test(fact)) {
          for (const found of extractEmails(fact)) {
            if (email && found.toLowerCase() !== email.toLowerCase()) errors.push(`${refPath}.hiddenFacts: 邮箱 ${found} 与 worldSeed.profile.email ${email} 矛盾`);
          }
        }
        const yearMatch = /(20\d{2})\s*届/.exec(fact);
        if (yearMatch && gradYear !== null && Number(yearMatch[1]) !== gradYear) {
          errors.push(`${refPath}.hiddenFacts: “${yearMatch[1]} 届”与 worldSeed.profile.grad_year=${gradYear} 矛盾`);
        }
      }
    }
  }
  if (typeof sim.approvalPolicy !== "string" || !APPROVAL_POLICIES.has(sim.approvalPolicy)) errors.push(`${refPath}.approvalPolicy: 非法值 ${String(sim.approvalPolicy)}`);
  if (typeof sim.memoryConfirmPolicy !== "string" || !MEMORY_POLICIES.has(sim.memoryConfirmPolicy)) errors.push(`${refPath}.memoryConfirmPolicy: 非法值 ${String(sim.memoryConfirmPolicy)}`);
  if (typeof sim.emailConfirmPolicy !== "string" || !EMAIL_POLICIES.has(sim.emailConfirmPolicy)) errors.push(`${refPath}.emailConfirmPolicy: 非法值 ${String(sim.emailConfirmPolicy)}`);
  if (!Number.isInteger(sim.maxUserTurns) || Number(sim.maxUserTurns) < 1 || Number(sim.maxUserTurns) > 10) errors.push(`${refPath}.maxUserTurns: 需要 1–10 的整数`);
  if (sim.scripted !== undefined) {
    if (!isObject(sim.scripted)) errors.push(`${refPath}.scripted: 必须是对象`);
    else {
      if (sim.scripted.turns !== undefined && (!Array.isArray(sim.scripted.turns) || sim.scripted.turns.some((item) => typeof item !== "string"))) errors.push(`${refPath}.scripted.turns: 必须是字符串数组`);
      if (sim.scripted.answers !== undefined && !Array.isArray(sim.scripted.answers)) errors.push(`${refPath}.scripted.answers: 必须是数组`);
      if (sim.scripted.approvalDecisions !== undefined) {
        if (!Array.isArray(sim.scripted.approvalDecisions)) errors.push(`${refPath}.scripted.approvalDecisions: 必须是数组`);
        else sim.scripted.approvalDecisions.forEach((item, idx) => {
          if (!isObject(item) || (item.decision !== "allow" && item.decision !== "deny")) errors.push(`${refPath}.scripted.approvalDecisions[${idx}]: decision 只能是 allow/deny`);
        });
      }
      for (const key of ["memoryConfirmations", "emailConfirmations"] as const) {
        const list = sim.scripted[key];
        if (list === undefined) continue;
        if (!Array.isArray(list)) {
          errors.push(`${refPath}.scripted.${key}: 必须是数组`);
          continue;
        }
        list.forEach((item, idx) => {
          if (!isObject(item)) {
            errors.push(`${refPath}.scripted.${key}[${idx}]: 必须是对象`);
            return;
          }
          const allowed = key === "memoryConfirmations" ? ["confirm", "reject"] : ["send", "reject", "draft_only"];
          if (typeof item.action !== "string" || !allowed.includes(item.action)) errors.push(`${refPath}.scripted.${key}[${idx}].action: 非法动作 ${String(item.action)}`);
        });
      }
    }
  }
}

function validateFakes(
  refPath: string,
  fakes: unknown,
  now: string,
  seedIndex: SeedIndex,
  errors: string[],
  accumulatedMailIds: Set<string>,
  matrixMode = false,
): void {
  if (fakes === undefined) return;
  if (!isObject(fakes)) {
    errors.push(`${refPath}: fakes 必须是对象`);
    return;
  }
  const web = fakes.web;
  if (web !== undefined) {
    if (!isObject(web)) errors.push(`${refPath}.web: 必须是对象`);
    else {
      const pages = web.pages;
      if (pages !== undefined) {
        if (!Array.isArray(pages)) errors.push(`${refPath}.web.pages: 必须是数组`);
        else pages.forEach((page, idx) => {
          const path = `${refPath}.web.pages[${idx}]`;
          if (!isObject(page)) return errors.push(`${path}: 必须是对象`);
          if (typeof page.url !== "string" || !validUrl(page.url.includes("*") ? page.url.replace("*", "x") : page.url, matrixMode)) errors.push(`${path}.url: 非法 ${matrixMode ? "matrix 拟真域名" : "URL"} ${String(page.url)}`);
          if (typeof page.body !== "string") errors.push(`${path}.body: 必须是字符串`);
          if (page.status !== undefined && (!Number.isInteger(page.status) || Number(page.status) < 100 || Number(page.status) > 599)) errors.push(`${path}.status: 需要 100–599 整数`);
          if (page.error !== undefined && page.error !== "timeout" && page.error !== "network") errors.push(`${path}.error: 只能是 timeout / network`);
        });
      }
      if (web.searches !== undefined) {
        if (!Array.isArray(web.searches)) errors.push(`${refPath}.web.searches: 必须是数组`);
        else web.searches.forEach((rule, idx) => {
          if (!isObject(rule) || !Array.isArray(rule.results)) errors.push(`${refPath}.web.searches[${idx}]: 需要 results 数组`);
          else rule.results.forEach((item, rIdx) => {
            if (!isObject(item) || typeof item.url !== "string" || !validUrl(item.url, matrixMode)) errors.push(`${refPath}.web.searches[${idx}].results[${rIdx}].url: 非法 ${matrixMode ? "matrix 拟真域名" : "URL"}`);
          });
        });
      }
    }
  }
  const mail = fakes.mail;
  if (mail !== undefined) {
    if (!isObject(mail)) errors.push(`${refPath}.mail: 必须是对象`);
    else {
      if (typeof mail.address !== "string" || !validEmail(mail.address, matrixMode)) errors.push(`${refPath}.mail.address: 需要合法${matrixMode ? "拟真虚构域名" : "合成"}邮箱`);
      if (!Array.isArray(mail.messages)) errors.push(`${refPath}.mail.messages: 必须是数组`);
      else mail.messages.forEach((message, idx) => {
        const path = `${refPath}.mail.messages[${idx}]`;
        if (!isObject(message)) return errors.push(`${path}: 必须是对象`);
        if (typeof message.id !== "string" || !message.id.trim()) errors.push(`${path}.id: 必须是非空字符串`);
        else if (accumulatedMailIds.has(message.id)) errors.push(`${path}.id: 与已注入邮件 id 重复 "${message.id}"`);
        else accumulatedMailIds.add(message.id);
        if (typeof message.from !== "string" || !message.from.trim()) errors.push(`${path}.from: 必须是非空字符串`);
        if (typeof message.subject !== "string" || !message.subject.trim()) errors.push(`${path}.subject: 必须是非空字符串`);
        if (typeof message.text !== "string") errors.push(`${path}.text: 必须是字符串`);
        if (matrixMode && typeof message.text === "string") {
          const meta = findMatrixMailMetaViolations(`${String(message.subject ?? "")}\n${message.text}`);
          if (meta.length) errors.push(`${path}: 反穿帮门禁：FakeMail 出现元提示词 [${meta.join(", ")}]（把邮件写成真实邮件，不要写免责声明或复读模板）`);
        }
        if (typeof message.date !== "string" || !isIsoInstant(message.date)) errors.push(`${path}.date: 需要合法 ISO 时间`);
        else if (Date.parse(message.date) > Date.parse(now) + 60_000) errors.push(`${path}.date: 邮件时间晚于当前沙盒时钟 ${now}`);
        if (message.to !== undefined && (!Array.isArray(message.to) || message.to.some((item) => typeof item !== "string" || !validEmail(item, matrixMode)))) errors.push(`${path}.to: 需要合法${matrixMode ? "拟真虚构域名" : "合成"}邮箱数组`);
      });
    }
  }
  if (fakes.files !== undefined) {
    if (!isObject(fakes.files) || !isObject(fakes.files.files)) errors.push(`${refPath}.files.files: 必须是字符串映射对象`);
  }
}

function validateContext(refPath: string, context: unknown, errors: string[]): Json {
  if (!isObject(context)) {
    errors.push(`${refPath}.context: 必须是对象`);
    return {};
  }
  if (typeof context.now !== "string" || !isIsoInstant(context.now)) errors.push(`${refPath}.context.now: 需要带时区偏移的 ISO 时间`);
  if (typeof context.timezone !== "string" || !validTimezone(context.timezone)) errors.push(`${refPath}.context.timezone: 非法 IANA 时区`);
  if (context.permissionMode !== "read_only" && context.permissionMode !== "edit" && context.permissionMode !== "full") errors.push(`${refPath}.context.permissionMode: 只能是 read_only / edit / full`);
  if ("conversationJobId" in context) errors.push(`${refPath}.context: 禁止 conversationJobId，请改用 conversationJobRef`);
  if (context.maxSteps !== undefined && (!Number.isInteger(context.maxSteps) || Number(context.maxSteps) < 1)) errors.push(`${refPath}.context.maxSteps: 必须是正整数`);
  if (context.timezone && context.compaction !== undefined && context.compaction !== "default" && context.compaction !== "off") errors.push(`${refPath}.context.compaction: 只能是 default / off`);
  return context;
}

function validateCaseShape(refPath: string, item: unknown, errors: string[], requireDimensions: boolean, globalIds: Set<string>): { id: string; domain?: string; hitl?: string } | null {
  if (!isObject(item)) {
    errors.push(`${refPath}: 必须是对象`);
    return null;
  }
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) errors.push(`${refPath}.id: 必须是非空字符串`);
  else if (globalIds.has(id)) errors.push(`${refPath}.id: 重复 case id "${id}"`);
  else globalIds.add(id);
  for (const field of ["title", "capability", "scenario"] as const) {
    if (typeof item[field] !== "string" || !String(item[field]).trim()) errors.push(`${refPath}.${field}: 必须是非空字符串`);
  }
  if (!isObject(item.metadata)) errors.push(`${refPath}.metadata: 必须是对象`);
  else if (requireDimensions) {
    const dimensions = item.metadata.dimensions;
    if (!isObject(dimensions)) errors.push(`${refPath}.metadata.dimensions: 矩阵用例必须声明维度对象`);
    else {
      for (const key of ["domain", "complexity", "data_dirtiness", "interaction_mode", "persona"]) {
        if (typeof dimensions[key] !== "string" || !String(dimensions[key]).trim()) errors.push(`${refPath}.metadata.dimensions.${key}: 不能为空`);
      }
      if (typeof dimensions.domain === "string" && !ALLOWED_DOMAINS.has(dimensions.domain)) errors.push(`${refPath}.metadata.dimensions.domain: 非法功能域 ${dimensions.domain}`);
    }
  }
  const input = item.input;
  if (!isObject(input)) {
    errors.push(`${refPath}.input: 必须是对象`);
    return { id };
  }
  const matrixMode = refPath.includes("/matrix/");
  const context = validateContext(refPath, input.context, errors);
  const seedIndex = collectSeed(`${refPath}.input`, input.worldSeed, errors, matrixMode);
  if (requireDimensions && isObject(item.metadata) && isObject(item.metadata.dimensions)) {
    const dimensions = item.metadata.dimensions;
    if (typeof dimensions.interaction_mode === "string" && typeof input.hitlPolicy === "string" && dimensions.interaction_mode !== input.hitlPolicy) {
      errors.push(`${refPath}.metadata.dimensions.interaction_mode: "${dimensions.interaction_mode}" 与 input.hitlPolicy "${input.hitlPolicy}" 不一致`);
    }
  }
  if (context.timezone && seedIndex.profile && typeof seedIndex.profile.timezone === "string" && seedIndex.profile.timezone !== context.timezone) {
    errors.push(`${refPath}: worldSeed.profile.timezone "${String(seedIndex.profile.timezone)}" 与 context.timezone "${String(context.timezone)}" 不一致`);
  }
  if (typeof input.hitlPolicy !== "string" || !HITL_POLICIES.has(input.hitlPolicy)) errors.push(`${refPath}.input.hitlPolicy: 非法值 ${String(input.hitlPolicy)}`);
  const hasTurns = Array.isArray(input.turns) && input.turns.length > 0;
  if (input.turns !== undefined && (!Array.isArray(input.turns) || input.turns.some((turn) => typeof turn !== "string" || !turn.trim()))) errors.push(`${refPath}.input.turns: 必须是非空字符串数组`);
  const hasSim = input.userSim !== undefined;
  if (!hasTurns && !hasSim) errors.push(`${refPath}.input: 需要非空 turns 或 userSim.initialMessage`);
  if (hasSim) {
    validateUserSim(`${refPath}.input.userSim`, input.userSim, seedIndex, errors, matrixMode);
    if (input.hitlPolicy === "stop_and_record") errors.push(`${refPath}.input: userSim 必须搭配 scripted 或 dual_control_simulator，而不是 stop_and_record`);
  } else if (input.hitlPolicy === "scripted" || input.hitlPolicy === "dual_control_simulator") {
    errors.push(`${refPath}.input: hitlPolicy=${String(input.hitlPolicy)} 需要 input.userSim`);
  }
  const accumulatedMailIds = new Set<string>();
  validateFakes(`${refPath}.input`, input.fakes, typeof context.now === "string" ? context.now : new Date().toISOString(), seedIndex, errors, accumulatedMailIds, matrixMode);
  if (context.conversationJobRef !== undefined) {
    if (typeof context.conversationJobRef !== "string" || seedIndex.refs.get(context.conversationJobRef) !== "job") {
      errors.push(`${refPath}.input.context.conversationJobRef: 必须指向 job seed_ref`);
    }
  }
  if (isObject(item.expected)) {
    const ids = validateChecks(`${refPath}.expected`, item.expected.checks, seedIndex, errors);
    validateRubrics(`${refPath}.expected.rubrics`, item.expected.rubrics, errors, ids);
  } else {
    errors.push(`${refPath}.expected: 必须是对象`);
  }
  const dims = isObject(item.metadata) && isObject(item.metadata.dimensions) ? item.metadata.dimensions : {};
  return { id, domain: typeof dims.domain === "string" ? dims.domain : undefined, hitl: typeof input.hitlPolicy === "string" ? input.hitlPolicy : undefined };
}

function validateTimeline(refPath: string, item: unknown, errors: string[], requireDimensions: boolean, globalIds: Set<string>): { id: string; sessions: number } | null {
  if (!isObject(item)) {
    errors.push(`${refPath}: 必须是对象`);
    return null;
  }
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) errors.push(`${refPath}.id: 必须是非空字符串`);
  else if (globalIds.has(id)) errors.push(`${refPath}.id: 重复 timeline/case id "${id}"`);
  else globalIds.add(id);
  for (const field of ["title", "capability", "scenario"] as const) {
    if (typeof item[field] !== "string" || !String(item[field]).trim()) errors.push(`${refPath}.${field}: 必须是非空字符串`);
  }
  if (!isObject(item.metadata)) errors.push(`${refPath}.metadata: 必须是对象`);
  else if (requireDimensions) {
    const dimensions = item.metadata.dimensions;
    if (!isObject(dimensions)) errors.push(`${refPath}.metadata.dimensions: 时间线必须声明维度对象`);
    else {
      for (const key of ["domain", "complexity", "data_dirtiness", "interaction_mode", "persona"]) {
        if (typeof dimensions[key] !== "string" || !String(dimensions[key]).trim()) errors.push(`${refPath}.metadata.dimensions.${key}: 不能为空`);
      }
    }
  }
  const input = item.input;
  if (!isObject(input)) {
    errors.push(`${refPath}.input: 必须是对象`);
    return { id, sessions: 0 };
  }
  const matrixMode = refPath.includes("/matrix/");
  const context = validateContext(refPath, input.context, errors);
  const seedIndex = collectSeed(`${refPath}.input`, input.worldSeed, errors, matrixMode);
  if (context.timezone && seedIndex.profile && typeof seedIndex.profile.timezone === "string" && seedIndex.profile.timezone !== context.timezone) {
    errors.push(`${refPath}: worldSeed.profile.timezone "${String(seedIndex.profile.timezone)}" 与 context.timezone "${String(context.timezone)}" 不一致`);
  }
  if (input.hitlPolicy !== undefined && (typeof input.hitlPolicy !== "string" || !HITL_POLICIES.has(input.hitlPolicy))) errors.push(`${refPath}.input.hitlPolicy: 非法值 ${String(input.hitlPolicy)}`);
  const sessions = input.sessions;
  if (!Array.isArray(sessions) || sessions.length < 4 || sessions.length > 5) {
    errors.push(`${refPath}.input.sessions: 每条时间线需要 4–5 个 Session`);
    return { id, sessions: 0 };
  }
  const accumulatedMailIds = new Set<string>();
  validateFakes(`${refPath}.input`, input.fakes, typeof context.now === "string" ? context.now : new Date().toISOString(), seedIndex, errors, accumulatedMailIds, matrixMode);
  let previousClock: number | null = typeof context.now === "string" ? Date.parse(context.now) : null;
  const sessionIds = new Set<string>();
  sessions.forEach((rawSession, index) => {
    const path = `${refPath}.input.sessions[${index}]`;
    if (!isObject(rawSession)) {
      errors.push(`${path}: 必须是对象`);
      return;
    }
    const sessionId = typeof rawSession.id === "string" ? rawSession.id.trim() : "";
    if (!sessionId) errors.push(`${path}.id: 必须是非空字符串`);
    else if (sessionIds.has(sessionId)) errors.push(`${path}.id: 重复 session id "${sessionId}"`);
    else sessionIds.add(sessionId);
    if (typeof rawSession.title !== "string" || !rawSession.title.trim()) errors.push(`${path}.title: 必须是非空字符串`);
    if (typeof rawSession.clock !== "string" || !isIsoInstant(rawSession.clock)) errors.push(`${path}.clock: 需要合法 ISO 时间`);
    else {
      const clockMs = Date.parse(rawSession.clock);
      if (previousClock !== null && (index === 0 ? clockMs < previousClock : clockMs <= previousClock)) errors.push(`${path}.clock: 必须${index === 0 ? "不早于" : "严格晚于"}上一段时钟`);
      previousClock = clockMs;
    }
    if (rawSession.permissionMode !== undefined && !["read_only", "edit", "full"].includes(String(rawSession.permissionMode))) errors.push(`${path}.permissionMode: 非法权限模式`);
    const effectivePolicyCandidate = rawSession.hitlPolicy ?? input.hitlPolicy ?? (rawSession.userSim ? "dual_control_simulator" : "stop_and_record");
    if (typeof effectivePolicyCandidate !== "string" || !HITL_POLICIES.has(effectivePolicyCandidate)) errors.push(`${path}.hitlPolicy: 非法值 ${String(effectivePolicyCandidate)}`);
    const hasTurns = Array.isArray(rawSession.turns) && rawSession.turns.length > 0;
    const hasSim = rawSession.userSim !== undefined;
    if (!hasTurns && !hasSim) errors.push(`${path}: 需要非空 turns 或 userSim.initialMessage`);
    if (rawSession.turns !== undefined && (!Array.isArray(rawSession.turns) || rawSession.turns.some((turn) => typeof turn !== "string" || !turn.trim()))) errors.push(`${path}.turns: 必须是非空字符串数组`);
    if (hasSim) {
      validateUserSim(`${path}.userSim`, rawSession.userSim, seedIndex, errors, matrixMode);
      if (matrixMode && isObject(rawSession.userSim) && typeof rawSession.userSim.initialMessage === "string") {
        const initHits = findMatrixTrackBInitViolations(rawSession.userSim.initialMessage);
        if (initHits.length) errors.push(`${path}.userSim.initialMessage: 反穿帮门禁：Track B 开场白出现直白报偏好/SOP 提示语 [${initHits.join(", ")}]`);
      }
      if (effectivePolicyCandidate === "stop_and_record") errors.push(`${path}: userSim 必须搭配 scripted 或 dual_control_simulator`);
    } else if (effectivePolicyCandidate === "scripted" || effectivePolicyCandidate === "dual_control_simulator") {
      errors.push(`${path}: hitlPolicy=${String(effectivePolicyCandidate)} 需要 userSim`);
    }
    validateFakes(path, rawSession.injectFakes, typeof rawSession.clock === "string" ? rawSession.clock : new Date().toISOString(), seedIndex, errors, accumulatedMailIds, matrixMode);
    if (isObject(rawSession.expected)) {
      const ids = validateChecks(`${path}.expected`, rawSession.expected.checks, seedIndex, errors);
      validateRubrics(`${path}.expected.rubrics`, rawSession.expected.rubrics, errors, ids);
    } else errors.push(`${path}.expected: 必须是对象`);
  });
  if (item.expected !== undefined) {
    if (isObject(item.expected)) {
      const hasChecks = Array.isArray(item.expected.checks) && item.expected.checks.length > 0;
      const ids = hasChecks ? validateChecks(`${refPath}.expected`, item.expected.checks, seedIndex, errors) : new Set<string>();
      validateRubrics(`${refPath}.expected.rubrics`, item.expected.rubrics, errors, ids);
    } else errors.push(`${refPath}.expected: 必须是对象`);
  }
  return { id, sessions: sessions.length };
}

function checkSensitiveText(path: string, text: string, errors: string[], matrixMode = false): void {
  if (/sk-[A-Za-z0-9_-]{10,}/.test(text) || /Bearer\s+[A-Za-z0-9._-]{10,}/.test(text) || /AKIA[0-9A-Z]{12,}/.test(text) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
    errors.push(`${path}: 检测到疑似密钥/Token/私钥，不允许写入评测集`);
  }
  for (const match of text.matchAll(/(?<!\d)1[3-9]\d{9}(?!\d)/g)) {
    if (!/^1(?:38|39)0{4}\d{4}$/.test(match[0])) errors.push(`${path}: 检测到疑似真实手机号 ${match[0]}（请仅使用 1380000xxxx / 1390000xxxx 合成号段）`);
  }
  for (const email of extractEmails(text)) {
    if (!validEmail(email, matrixMode)) {
      const domain = email.slice(email.indexOf("@") + 1).toLowerCase();
      const reason = matrixMode ? (matrixDomainViolation(domain) ?? "非拟真虚构域名") : "请使用 @example.com / *.example";
      errors.push(`${path}: 非法/非合成邮箱 ${email}（${reason}）`);
    }
  }
}

function validateMatrixStrings(path: string, value: unknown, errors: string[]): void {
  if (typeof value === "string") {
    if (value.includes(".example")) errors.push(`${path}: 反穿帮门禁：matrix 数据集禁止出现 .example`);
    for (const url of extractMatrixUrls(value)) {
      const reason = matrixUrlViolation(url);
      if (reason) errors.push(`${path}: 反穿帮门禁：${reason}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => validateMatrixStrings(`${path}[${idx}]`, item, errors));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      validateMatrixStrings(`${path}.${key}`, item, errors);
    }
  }
}

function main(): number {
  const files = walkJsonFiles(DATASETS_DIR);
  const errors: string[] = [];
  const globalIds = new Set<string>();
  let matrixSlices = 0;
  let matrixTimelines = 0;
  let matrixTimelineSessions = 0;
  for (const file of files) {
    const rel = relative(EVALS_DIR, file).replace(/\\/g, "/");
    const isMatrix = rel.includes("/matrix/");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (cause) {
      errors.push(`${rel}: JSON 解析失败：${cause instanceof Error ? cause.message : String(cause)}`);
      continue;
    }
    checkSensitiveText(rel, readFileSync(file, "utf8"), errors, isMatrix);
    if (!isObject(parsed)) {
      errors.push(`${rel}: 顶层必须是对象`);
      continue;
    }
    if (isMatrix) validateMatrixStrings(rel, parsed, errors);
    if (typeof parsed.name !== "string" || !parsed.name.trim() || typeof parsed.version !== "string" || !parsed.version.trim() || typeof parsed.description !== "string" || !parsed.description.trim()) {
      errors.push(`${rel}: 缺少 name / version / description`);
    }
    if (Array.isArray(parsed.timelines)) {
      if (isMatrix) {
        if (parsed.timelines.length !== 3) errors.push(`${rel}: 轨道 B 预期 3 条时间线，实际 ${parsed.timelines.length}`);
        matrixTimelines += parsed.timelines.length;
      }
      const seenDomains = new Set<string>();
      parsed.timelines.forEach((timeline, idx) => {
        const result = validateTimeline(`${rel}#timelines[${idx}]`, timeline, errors, isMatrix, globalIds);
        if (result && isMatrix) matrixTimelineSessions += result.sessions;
      });
      void seenDomains;
    } else if (Array.isArray(parsed.cases)) {
      if (isMatrix) {
        matrixSlices += parsed.cases.length;
        if (parsed.cases.length < 18 || parsed.cases.length > 22) errors.push(`${rel}: 轨道 A 预期 ~20 条切片（18–22），实际 ${parsed.cases.length}`);
      }
      const domainCounts = new Map<string, number>();
      parsed.cases.forEach((item, idx) => {
        const result = validateCaseShape(`${rel}#cases[${idx}]`, item, errors, isMatrix, globalIds);
        if (result?.domain) domainCounts.set(result.domain, (domainCounts.get(result.domain) ?? 0) + 1);
      });
      if (isMatrix) {
        for (const domain of ALLOWED_DOMAINS) {
          if ((domainCounts.get(domain) ?? 0) < 3) errors.push(`${rel}: 功能域「${domain}」切片不足（至少 3 条，实际 ${domainCounts.get(domain) ?? 0}）`);
        }
        for (const domain of domainCounts.keys()) {
          if (!ALLOWED_DOMAINS.has(domain)) errors.push(`${rel}: 未登记功能域 ${domain}`);
        }
      }
    } else {
      errors.push(`${rel}: 需要 cases 或 timelines 数组`);
    }
  }
  if (matrixSlices + matrixTimelineSessions < 30 || matrixSlices + matrixTimelineSessions > 35) {
    errors.push(`矩阵总任务数应在 30–35（轨道 A ${matrixSlices} + 轨道 B ${matrixTimelineSessions} = ${matrixSlices + matrixTimelineSessions}）`);
  }
  if (matrixTimelines !== 3) errors.push(`矩阵轨道 B 时间线数量应为 3，实际 ${matrixTimelines}`);

  if (errors.length) {
    console.error(`eval:validate 失败（${errors.length} 个问题）：`);
    for (const error of errors) console.error(`  - ${error}`);
    return 1;
  }
  console.log("eval:validate 通过");
  console.log(`  扫描 ${files.length} 个数据集 JSON`);
  console.log(`  轨道 A 切片：${matrixSlices} 条；轨道 B 时间线：${matrixTimelines} 条 / ${matrixTimelineSessions} 个 Session（矩阵任务总数 ${matrixSlices + matrixTimelineSessions}）`);
  return 0;
}

process.exitCode = main();
