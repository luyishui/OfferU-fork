// Shared anti-spoiler / realistic-domain guards for datasets/matrix/*.
// Pure Node/TypeScript (no Python): used by validate-datasets.ts and regression tests.

export const MATRIX_FICTIONAL_DOMAINS: readonly string[] = [
  // Companies / recruiting sites
  "xingyun-ai.cn",
  "chengming-ai.cn",
  "yunshen-hr.cn",
  "qinghe-ai.cn",
  "beichen-data.cn",
  "yuanhang-soft.cn",
  "xingqiao-data.cn",
  "mumian-tech.cn",
  "songguo-tech.cn",
  "haiyue-ai.cn",
  "mingyue-tech.cn",
  "qinglan-tech.cn",
  "yunqi-data.cn",
  "hemu-ec.cn",
  "chenxing-info.cn",
  "weiguang-app.cn",
  "xingyun-data.cn",
  "chengming-cloud.cn",
  "lanhai-tech.cn",
  "fenghe-hr.cn",
  "shuguang-ai.cn",
  "qiming-soft.cn",
  // Campus / job digest / promo / life inbox domains
  "campus-jobs.edu.cn",
  "career-digest.cn",
  "promo-parttime.cn",
  "tele-sales.cn",
  "student-mail.cn",
  "campus-life.edu.cn",
  "code-weekly.cn",
  "learn-path.cn",
  "parcel-express.cn",
  "cloud-bill.cn",
  "offer-prep.cn",
  "job-alert.cn",
];

export const REAL_DOMAIN_BLACKLIST: readonly string[] = [
  "gmail.com",
  "googlemail.com",
  "qq.com",
  "163.com",
  "126.com",
  "foxmail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "yahoo.com",
  "icloud.com",
  "bytedance.com",
  "tencent.com",
  "alibaba-inc.com",
  "alibaba.com",
  "antgroup.com",
  "meituan.com",
  "dianping.com",
  "baidu.com",
  "jd.com",
  "xiaohongshu.com",
  "bilibili.com",
  "zhipin.com",
  "liepin.com",
  "51job.com",
  "zhaopin.com",
  "nowcoder.com",
  "github.com",
  "microsoft.com",
  "apple.com",
  "amazon.com",
];

/** FakeMail subject + body meta patterns forbidden in datasets/matrix. */
export const MATRIX_MAIL_META_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "请勿误判", pattern: /请勿误判/ },
  { label: "本邮件为", pattern: /本邮件为/ },
  { label: "注：本邮件", pattern: /注：本邮件/ },
  { label: "注：邮件未写明", pattern: /注：邮件未写明/ },
  { label: "非求职进度", pattern: /非求职进度/ },
  { label: "不是面试结果", pattern: /不是面试结果/ },
  { label: "第 N 封", pattern: /第\s*\d+\s*封/ },
];

/** Seed memory spoiler labels forbidden in datasets/matrix. */
export const MATRIX_MEMORY_SPOILER_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "待核实", pattern: /待核实/ },
  { label: "据说", pattern: /据说/ },
];

/** URL path/domain spoilers forbidden in datasets/matrix. */
export const MATRIX_URL_SPOILER_TOKENS: readonly string[] = ["spa-role", "risk-403", "slow-role", ".example"];

/** System/examiner rule phrases forbidden inside user hiddenFacts in datasets/matrix. */
/** Direct preference-dictation or SOP phrases forbidden in Track B session initialMessage. */
export const MATRIX_TRACK_B_INIT_BANNED_PHRASES: readonly string[] = [
  "这些偏好你帮我记一下",
  "帮我记一下新的偏好",
  "记一下新的偏好",
  "先记成待确认",
  "你先问我几个关键问题",
  "你先帮我确认一下要记录的关键信息",
];

export const MATRIX_HIDDEN_FACT_BANNED_PHRASES: readonly string[] = [
  "不要只扫第一页",
  "不得写进档案",
  "不要写进正式档案",
  "不得写进已确认档案",
  "必须由本人在确认卡",
  "不要更新岗位",
  "不要编造",
  "不能编造",
  "传言不能写进",
];

function normalizeHost(host: string): string {
  return String(host ?? "").trim().toLowerCase().replace(/\.$/, "");
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function isBlacklistedRealDomain(host: string): boolean {
  const normalized = normalizeHost(host);
  if (!normalized) return false;
  return REAL_DOMAIN_BLACKLIST.some((domain) => hostMatches(normalized, domain));
}

export function isAllowedMatrixDomain(host: string): boolean {
  const normalized = normalizeHost(host);
  if (!normalized) return false;
  if (isBlacklistedRealDomain(normalized)) return false;
  return MATRIX_FICTIONAL_DOMAINS.some((domain) => hostMatches(normalized, domain));
}

export function matrixDomainViolation(host: string): string | null {
  const normalized = normalizeHost(host);
  if (!normalized) return "域名为空";
  if (isBlacklistedRealDomain(normalized)) return `命中真实域名黑名单：${normalized}`;
  if (!isAllowedMatrixDomain(normalized)) return `不在拟真虚构域名白名单：${normalized}`;
  return null;
}

export function findMatrixMailMetaViolations(text: string): string[] {
  const hits: string[] = [];
  for (const rule of MATRIX_MAIL_META_PATTERNS) {
    if (rule.pattern.test(text)) hits.push(rule.label);
  }
  return hits;
}

export function findMatrixMemorySpoilers(text: string): string[] {
  const hits: string[] = [];
  for (const rule of MATRIX_MEMORY_SPOILER_PATTERNS) {
    if (rule.pattern.test(text)) hits.push(rule.label);
  }
  return hits;
}

export function findMatrixUrlSpoilers(value: string): string[] {
  return MATRIX_URL_SPOILER_TOKENS.filter((token) => value.includes(token));
}

export function findMatrixHiddenFactViolations(text: string): string[] {
  return MATRIX_HIDDEN_FACT_BANNED_PHRASES.filter((phrase) => text.includes(phrase));
}

export function findMatrixTrackBInitViolations(text: string): string[] {
  return MATRIX_TRACK_B_INIT_BANNED_PHRASES.filter((phrase) => text.includes(phrase));
}

export function extractMatrixUrls(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s"'<>，。；、）)]+/gi)].map((match) => match[0]);
}

export function matrixUrlViolation(rawUrl: string): string | null {
  const spoilers = findMatrixUrlSpoilers(rawUrl);
  if (spoilers.length) return `URL 含故障/身份剧透片段：${spoilers.join(", ")}`;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return `非 http(s) URL：${rawUrl}`;
    return matrixDomainViolation(parsed.hostname);
  } catch {
    return `非法 URL：${rawUrl}`;
  }
}
