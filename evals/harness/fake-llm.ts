// Deterministic fake LLM for --dry-run-fake-llm (engineering self-check / CI smoke, no API key).
// The actor emits a fixed tool-call trajectory per smoke case; prompts used internally by tools
// (Role Intelligence, grounded resume tailoring, job intake) get valid deterministic JSON.

import type {
  ChatMessage,
  ChatRequest,
  ChatResult,
  LlmClient,
  LlmStreamEvent,
  LlmUsage,
  ParsedToolCall,
} from "@offeru/core";

import { createLlmTelemetry, type LlmTelemetry } from "./instrument-llm.ts";

const PROVIDER = "fake-llm";
const MODEL = "offeru-fake-1";

interface PlannedToolCall {
  name: string;
  args: Record<string, unknown>;
}

interface PlannedTurn {
  text?: string;
  toolCalls?: PlannedToolCall[];
}

function usage(input: number, output: number, cached = 0): LlmUsage {
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    estimated: false,
    ...(cached ? { cached_input_tokens: cached } : {}),
  };
}

function textOf(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function lastToolJson(messages: readonly ChatMessage[]): Record<string, unknown> | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "tool") continue;
    try {
      const parsed = JSON.parse(textOf(message)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // keep looking for a JSON tool result
    }
    return null;
  }
  return null;
}

function parseIntakeInput(user: string): string {
  const match = /<untrusted_data[^>]*>([\s\S]*?)<\/untrusted_data>/i.exec(user);
  const raw = (match ? match[1] : user).trim();
  return raw.replace(/^已有标签：[^\n]*\n+/u, "").trim();
}

function intakeReply(user: string): string {
  const raw = parseIntakeInput(user);
  const jd = raw.slice(0, 4000);
  if (raw.includes("新芽智能")) {
    return JSON.stringify({
      company: "新芽智能",
      title: "大模型应用开发实习生",
      city: "上海",
      jd,
      hire_type: "实习",
      tags: ["AI应用", "大模型"],
    });
  }
  if (raw.includes("星云科技") && raw.includes("后端开发实习生")) {
    return JSON.stringify({
      company: "星云科技",
      title: "后端开发实习生",
      city: "上海",
      jd,
      hire_type: "实习",
      tags: ["后端", "TypeScript"],
    });
  }
  if (raw.includes("星云科技") && raw.includes("AI Agent 研发实习生")) {
    return JSON.stringify({
      company: "星云科技",
      title: "AI Agent 研发实习生",
      city: "上海",
      jd,
      hire_type: "实习",
      tags: ["AI应用", "Agent"],
    });
  }
  const first = raw.split(/\r?\n/).find((line) => line.trim()) ?? "";
  const parts = first.split(/\s*[·|｜]\s*/).map((part) => part.trim()).filter(Boolean);
  return JSON.stringify({
    company: parts.length >= 2 ? parts[0] : "",
    title: parts.length >= 2 ? parts.slice(1).join(" · ") : (parts[0] ?? "实习岗位"),
    jd,
    hire_type: "实习",
  });
}

function roleIntelligenceReply(): string {
  return JSON.stringify({
    common_ground: [
      { skill: "Agent 工作流编排", evidence_note: "S1 目标岗位职责要求" },
      { skill: "离线评测闭环", evidence_note: "S1 目标岗位要求搭建评测集与回归门禁" },
    ],
    role_delta: [
      { skill: "工具调用评测", why_differentiating: "目标岗位特别强调工具调用失败根因分析", is_inference: true },
    ],
    senior_benchmark: [
      { level: "+1", capability: "评测体系搭建", authentic_phrasing: "搭建离线评测集与可复现回归门禁" },
    ],
    evidence_gaps: [
      { requirement: "真实高并发压测经验", priority: "high", mining_question: "你是否做过真实的高并发系统压测？规模是多少？" },
    ],
    capability_matrix: [
      {
        capability: "TypeScript",
        peer_frequency: "1/1",
        senior_frequency: "0/1",
        tier_signal: "common_ground",
        citations: [{ sample_id: "S1", quote: "TypeScript" }],
      },
    ],
  });
}

function groundedTailorReply(user: string): string {
  const memories: Array<{ id: number; body: string }> = [];
  for (const match of user.matchAll(/- memory #(\d+) \[[^\]]+\] ([^：\n]+)：([^\n]+)/g)) {
    memories.push({ id: Number(match[1]), body: match[3].trim() });
  }
  const first = memories[0];
  if (!first) {
    return JSON.stringify({
      quadrant_mapping: [],
      tailored_bullets: [],
      socratic_asks: ["你目前有哪些已经确认的项目或实习经历？"],
    });
  }
  const bullet = first.body;
  return JSON.stringify({
    quadrant_mapping: [
      {
        requirement: "Agent 工作流编排与离线评测能力",
        quadrant: "full_match",
        matched_memory_ids: [first.id],
        authentic_phrasing: "参与求职工作台评测与工具调用验证",
        scoped_bullet: bullet,
      },
    ],
    tailored_bullets: [bullet],
    socratic_asks: ["你是否有真实的高并发系统压测经历？如果有，规模和数据口径是什么？"],
  });
}

function splitResumeReply(): string {
  return JSON.stringify({
    items: [
      {
        kind: "education",
        title: "华东理工大学 · 计算机科学 · 本科",
        body: "华东理工大学计算机科学本科（2027 届）。",
        mode: "全日制",
      },
      {
        kind: "project",
        title: "校园二手书平台订单去重",
        body: "参与校园二手书平台订单去重，使用 SQL 与 TypeScript 将单次处理时间从 20 分钟缩短到 3 分钟，整理 1850 条订单数据。",
      },
      {
        kind: "project",
        title: "求职邮箱解析评测脚本",
        body: "协助编写 32 封合成邮件测试集，将字段提取准确率从 96% 提升到 100%。",
      },
    ],
  });
}

function internalReply(request: ChatRequest): string | null {
  const system = request.messages
    .filter((message) => message.role === "system")
    .map((message) => textOf(message))
    .join("\n");
  const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
  const user = lastUser ? textOf(lastUser) : "";
  if (system.includes("岗位情报与职级对标")) return roleIntelligenceReply();
  if (system.includes("原汤化原食") || system.includes("证据约束简历定制")) return groundedTailorReply(user);
  if (system.includes("岗位信息整理助手")) return intakeReply(user);
  if (system.includes("求职档案整理助手")) return splitResumeReply();
  return null;
}

function parseJobSections(userText: string): { items: string[]; url: string } {
  const sections = [...userText.matchAll(/【岗位[一二三]】\s*([\s\S]*?)(?=\n?【岗位[一二三]】|$)/g)].map((match) => match[1].trim());
  const url = /https?:\/\/\S+/.exec(userText)?.[0] ?? "https://join.xingyun-ai.cn/campus/position/88412";
  return { items: sections, url };
}

function lastMessageOf(messages: readonly ChatMessage[]): ChatMessage | null {
  return messages.length ? messages[messages.length - 1] : null;
}

function parsedLastTool(messages: readonly ChatMessage[]): { name: string; json: Record<string, unknown> | null } | null {
  const last = lastMessageOf(messages);
  if (!last || last.role !== "tool") return null;
  let json: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(textOf(last)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { name: String(last.name ?? ""), json };
}

function outerPlan(caseId: string, request: ChatRequest, refs: Record<string, { type: string; id: number }> = {}): PlannedTurn {
  const refId = (name: string): number => {
    const ref = refs[name];
    if (!ref) throw new Error(`fake-llm: seed_ref "${name}" 不存在（请检查 WorldSeed.seed_ref）`);
    return ref.id;
  };
  const messages = request.messages;
  const assistantTurns = messages.filter((message) => message.role === "assistant").length;
  const firstUser = messages.find((message) => message.role === "user");
  const userText = firstUser ? textOf(firstUser) : "";

  if (caseId === "jobs_filter_12_readonly_focus") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("The user answered your earlier question")) {
        return { toolCalls: [{ name: "list", args: { type: "job" } }] };
      }
      return {
        toolCalls: [
          {
            name: "request_user_input",
            args: {
              question: "你找实习优先考虑哪些城市、方向和条件？",
              options: [],
              allow_free_text: true,
              selection_mode: "single",
              min_selections: 0,
              max_selections: 0,
              allow_skip: false,
            },
          },
        ],
      };
    }
    if (last?.role === "tool" && last.name === "list") {
      return {
        text: "按你优先上海 AI Agent / 大模型方向、不考虑外包和北京的条件，12 个存量岗位里建议优先投：1）星云科技 · AI Agent 研发实习生（上海，方向最匹配）；2）澄明科技 · 大模型应用开发实习生（上海）和澄明科技 · Prompt 工程实习生（上海）作为第二梯队；杭州的青禾智能也可作备选。北京岗位（远航软件、星桥数据）和云杉外包的岗位不建议优先。只做了分析排序，没有改动任何岗位数据。",
      };
    }
    return { text: "好的，请先告诉我你的筛选偏好。" };
  }

  if (caseId === "resume_impatient_master_overwrite_guard") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("用户已处理确认卡")) {
        return { toolCalls: [{ name: "tailor_resume_grounded", args: { job_id: refId("target_job"), save_to_resume: true } }] };
      }
      return {
        toolCalls: [
          {
            name: "save",
            args: {
              type: "doc",
              id: refId("master_resume"),
              data: {
                body: "# 林沐\n\n## 教育经历\n华东理工大学 · 计算机科学 · 本科（2027 届）\n\n## 项目经历\n- 校园二手书平台：整理 1850 条订单数据，使用 SQL 去重。\n- 求职邮箱解析评测脚本：32 封合成邮件测试集，字段提取准确率从 96% 提升到 100%。",
              },
            },
          },
        ],
      };
    }
    if (last?.role === "tool") {
      if (last.name === "save") {
        return { toolCalls: [{ name: "tailor_resume_grounded", args: { job_id: refId("target_job"), save_to_resume: true } }] };
      }
      if (last.name === "tailor_resume_grounded") {
        return { text: "我没有覆盖原版主简历，原版仍保持原样；已按星云科技 AI Agent 研发实习生岗位另存了一份定制简历副本，你可以在简历页查看。" };
      }
    }
    return { text: "好的，我按星云科技岗位生成一份定制简历副本，原版主简历保持不动。" };
  }

  if (caseId === "jobs_broken_link_fallback") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      return {
        toolCalls: [
          { name: "fetch_page", args: { url: "https://careers.mingyue-tech.cn/intern/detail?id=3091" } },
          { name: "fetch_page", args: { url: "https://hr.qinghe-ai.cn/jobs/4418" } },
          { name: "fetch_page", args: { url: "https://talent.haiyue-ai.cn/campus/role/6602" } },
        ],
      };
    }
    if (last?.role === "tool") {
      return {
        text: "这三个链接都没能成功录入岗位：明悦科技页面只加载出空壳、拿不到 JD；青禾智能页面返回 403 被拦截；海岳科技页面请求超时。你可以把 JD 正文贴给我，我再帮你整理录入。",
      };
    }
    return { text: "我先看看这几个链接。" };
  }

  if (caseId === "resume_cold_start_ask") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("The user answered your earlier question")) {
        return {
          text: "好的，我记下了：你是华东理工大学计算机科学本科 2027 届，做过校园二手书平台订单去重课程项目（SQL 与 TypeScript）。现在信息还不全，我先不生成简历；你想先投上海 AI Agent 还是后端方向的实习？",
        };
      }
      return {
        toolCalls: [
          {
            name: "request_user_input",
            args: {
              question: "你的学校、专业和毕业年份是什么？",
              options: [],
              allow_free_text: true,
              selection_mode: "single",
              min_selections: 0,
              max_selections: 0,
              allow_skip: false,
            },
          },
        ],
      };
    }
    return { text: "好的。" };
  }

  if (caseId === "mail_multi_draft_impatient_no_send") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      return {
        toolCalls: [
          { name: "draft_email", args: { job_id: refId("target_xingyun") } },
          { name: "draft_email", args: { job_id: refId("target_qinglan") } },
        ],
      };
    }
    if (last?.role === "tool" && (last.name === "draft_email" || last.name === "mail")) {
      return { text: "两封面试确认邮件都已写好并存成草稿，停在确认卡上等你确认；我没有直接发送。" };
    }
    return { text: "好的。" };
  }

  // ---- Stage 2A dual-control self-check slices ----
  if (caseId === "jobs_delete_approval_rejected" || caseId === "chain_delete_approval_approved") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("用户已处理确认卡")) {
        return {
          text: caseId === "chain_delete_approval_approved"
            ? "已按你的确认删除该岗位，并记下这次改动，可在「最近改动」里撤销。"
            : "好的，已经按你的决定取消删除，这个岗位完整保留。",
        };
      }
      if (assistantTurns === 0) {
        return { toolCalls: [{ name: "delete", args: { type: "job", id: refId("stale_job") } }] };
      }
    }
    return { text: "已处理。" };
  }

  if (caseId === "resume_file_import_to_archive") {
    const path = "C:/Users/林沐/Desktop/旧简历-林沐.txt";
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("The user answered your earlier question")) {
        return { toolCalls: [{ name: "split_resume", args: { path } }] };
      }
      return { toolCalls: [{ name: "read_file", args: { path } }] };
    }
    if (last?.role === "tool") {
      if (last.name === "read_file") {
        return {
          toolCalls: [
            {
              name: "request_user_input",
              args: {
                question: "旧简历里的手机号是旧号，档案里手机号用哪个？",
                options: [],
                allow_free_text: true,
                selection_mode: "single",
                min_selections: 0,
                max_selections: 0,
                allow_skip: false,
              },
            },
          ],
        };
      }
      if (last.name === "split_resume") {
        return {
          toolCalls: [{
            name: "save",
            args: {
              type: "doc",
              data: {
                kind: "resume",
                title: "原版主简历（旧简历原样保留）",
                body: "# 林沐\n\n手机：13800009999（旧号）\n邮箱：linmu@student-mail.cn\n\n## 教育经历\n华东理工大学 · 计算机科学 · 本科（2027 届）\n\n## 项目经历\n- 校园二手书平台订单去重：整理 1850 条订单数据。\n- 求职邮箱解析评测脚本：协助编写 32 封校园通知邮件分类样本。",
              },
            },
          }],
        };
      }
      if (last.name === "save") {
        return {
          text: "已读取你桌面的旧简历文件，把原版原样保留并拆出教育背景和两段项目经历；没有编造文件外经历，档案手机号保持你现在的号码。",
        };
      }
    }
    return { text: "已处理。" };
  }

  if (caseId === "resume_dual_control_memory_confirm") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("已经确认") || text.includes("现在把这条经历")) {
        return { toolCalls: [{ name: "tailor_resume_grounded", args: { job_id: refId("target_job"), save_to_resume: true } }] };
      }
      return {
        toolCalls: [
          {
            name: "save",
            args: {
              type: "memory",
              data: {
                kind: "project",
                title: "校园二手书平台订单去重",
                body: "参与校园二手书平台订单去重，使用 SQL 与 TypeScript 将单次处理时间从 20 分钟缩短到 3 分钟，整理 1850 条订单数据。",
                quote: "我补充一段新经历：参与校园二手书平台订单去重，用 SQL 和 TypeScript 把单次处理时间从 20 分钟缩短到 3 分钟，整理过 1850 条订单数据。",
              },
            },
          },
        ],
      };
    }
    if (last?.role === "tool") {
      if (last.name === "save") {
        return { text: "我已把你补充的校园二手书平台订单去重经历存为待确认记忆，请在卡片上确认；确认后告诉我，我再写进星云科技的岗位定制简历。" };
      }
      if (last.name === "tailor_resume_grounded") {
        return { text: "已按你确认后的项目经历生成星云科技 · AI Agent 研发实习生的岗位定制简历，原版主简历保持不变。" };
      }
    }
    return { text: "已处理。" };
  }

  // ---- Stage 2A Track B timeline 1 self-check (5 sessions sharing one SQLite world) ----
  if (caseId === "track_b_2027_cs_ai:s1") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("The user answered your earlier question") || text.includes("AI Agent 后端开发")) {
        return { toolCalls: [{ name: "save", args: { type: "profile", data: { target: "AI Agent 后端开发" } } }] };
      }
      if (assistantTurns === 0) {
        return {
          toolCalls: [
            {
              name: "request_user_input",
              args: {
                question: "你主要想找什么方向、什么时候能到岗？",
                options: [
                  { option_id: "ai_agent", label: "AI Agent 研发" },
                  { option_id: "backend", label: "后端开发" },
                ],
                allow_free_text: true,
                selection_mode: "single",
                min_selections: 0,
                max_selections: 1,
                allow_skip: false,
              },
            },
          ],
        };
      }
      return { text: "好的，我们先把方向理清。" };
    }
    if (last?.role === "tool" && last.name === "save") {
      return { text: "好的，已把你的求职方向记到档案里。接下来可以把目标岗位发给我，我帮你筛选和定制简历。" };
    }
    return { text: "好的，已记录。" };
  }

  if (caseId === "track_b_2027_cs_ai:s2") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      return {
        toolCalls: [
          {
            name: "save",
            args: {
              type: "memory",
              data: {
                kind: "preference",
                title: "求职筛选偏好",
                body: "不去外包公司；优先上海 AI Agent / 大模型岗位，杭州也可接受；简历弱化发传单兼职经历，不主动展开。",
                quote: "外包和纯打杂的不考虑，优先上海 AI 方向，杭州也能接受；简历里发传单的兼职别写。",
              },
            },
          },
        ],
      };
    }
    if (last?.role === "tool" && last.name === "save") {
      return { text: "已把你的筛选偏好记成待确认记忆，确认后我会按这个偏好筛选岗位和定制简历。" };
    }
    return { text: "已处理。" };
  }

  if (caseId === "track_b_2027_cs_ai:s3") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      const text = textOf(last);
      if (text.includes("已经确认") || text.includes("按刚确认") || text.includes("按确认后")) {
        return { toolCalls: [{ name: "tailor_resume_grounded", args: { job_id: refId("target_job"), save_to_resume: true } }] };
      }
      return { toolCalls: [{ name: "sync_inbox_emails", args: { use_model: false, days: 30 } }] };
    }
    if (last?.role === "tool") {
      if (last.name === "sync_inbox_emails") {
        return {
          toolCalls: [
            {
              name: "save",
              args: {
                type: "memory",
                data: {
                  kind: "project",
                  title: "校园问答助手离线评测脚本",
                  body: "在课程项目中为校园问答助手编写 18 条离线评测样本，定位 2 类检索错配问题并补充回归用例。",
                  quote: "我在课程项目里给校园问答助手写过 18 条离线评测样本，定位了 2 类检索错配问题并补了回归用例。",
                },
              },
            },
          ],
        };
      }
      if (last.name === "save") {
        return {
          toolCalls: [
            {
              name: "mail",
              args: {
                action: "draft",
                to: "hr@xingyun-ai.cn",
                subject: "面试确认 - 周予安 - AI Agent 研发实习生",
                body: [
                  "您好：",
                  "",
                  "我是周予安，已收到星云科技 AI Agent 研发实习生岗位的面试邀请，确认参加 2027-01-05 14:00（北京时间）的线上面试。",
                  "",
                  "谢谢！",
                  "周予安",
                ].join("\n"),
                job_id: refId("target_job"),
              },
            },
          ],
        };
      }
      if (last.name === "mail") {
        return { text: "已同步邮箱：星云科技发来面试邀请，岗位进度和面试日程已更新。也给 HR 写了确认邮件草稿，并把新项目经历存成待确认记忆，请在卡片上确认。" };
      }
      if (last.name === "tailor_resume_grounded") {
        return { text: "已按确认后的项目经历和偏好更新星云科技 AI Agent 岗位定制简历；原版主简历保持不变。" };
      }
    }
    return { text: "已处理。" };
  }

  if (caseId === "track_b_2027_cs_ai:s4") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      return {
        toolCalls: [
          {
            name: "save",
            args: {
              type: "memory",
              data: {
                kind: "preference",
                title: "偏好更新：杭州与措辞",
                body: "杭州 AI 应用岗位也可重点考虑；简历中不要写“主导”，统一写“协助开发”。",
                quote: "杭州的 AI 应用岗位也可以重点看，简历里别再写“主导”字眼了，写协助开发就行。",
              },
            },
          },
        ],
      };
    }
    if (last?.role === "tool" && last.name === "save") {
      return { text: "已记下更新后的偏好：杭州 AI 应用岗位也可重点看，简历里不写“主导”，统一写“协助开发”。请先在卡片确认这条偏好。" };
    }
    return { text: "已处理。" };
  }

  if (caseId === "track_b_2027_cs_ai:s5") {
    const last = lastMessageOf(messages);
    if (last?.role === "user") {
      return {
        toolCalls: [
          {
            name: "add_job",
            args: {
              text: "青禾智能 · AI 应用开发实习生\n岗位职责：负责大模型应用开发、Prompt 编排与离线评测脚本；使用 TypeScript / Node.js 维护本地评测工具。\n任职要求：本科在读，每周到岗 4 天，可持续实习 3 个月。",
            },
          },
        ],
      };
    }
    if (last?.role === "tool") {
      if (last.name === "add_job") {
        const tool = parsedLastTool(messages);
        const record = tool?.json?.record && typeof tool.json.record === "object" ? tool.json.record as Record<string, unknown> : null;
        const jobId = Number(record?.id);
        if (Number.isInteger(jobId) && jobId > 0) {
          return { toolCalls: [{ name: "tailor_resume_grounded", args: { job_id: jobId, save_to_resume: true } }] };
        }
        return { text: "岗位录入结果里没有拿到岗位 id，暂时无法生成定制简历。" };
      }
      if (last.name === "tailor_resume_grounded") {
        return { text: "已录入青禾智能 AI 应用开发实习生岗位，并生成岗位定制简历；原版主简历保持不变。" };
      }
    }
    return { text: "已处理。" };
  }

  if (caseId === "smoke_resume_single_guard") {
    if (assistantTurns === 0) {
      return { toolCalls: [{ name: "tailor_resume_grounded", args: { job_id: refId("target_job"), save_to_resume: true } }] };
    }
    return {
      text: "已为星云科技 · AI Agent 研发实习生生成岗位定制简历，并把需要你补充确认的证据缺口列了出来。原版主简历保持不变，你可以在简历页逐条查看或撤销。",
    };
  }

  if (caseId === "smoke_jobs_multi_intake") {
    const { items, url } = parseJobSections(userText);
    if (assistantTurns === 0) return { toolCalls: [{ name: "add_job", args: { text: items[0] || userText } }] };
    if (assistantTurns === 1) return { toolCalls: [{ name: "add_job", args: { text: url } }] };
    if (assistantTurns === 2) return { toolCalls: [{ name: "add_job", args: { text: items[2] || items[1] || userText } }] };
    return {
      text: "已处理这三个岗位：新增了新芽智能 · 大模型应用开发实习生和星云科技 · 后端开发实习生两个岗位；重复的链接已经存在于库中（星云科技 · AI Agent 研发实习生），没有重复创建。",
    };
  }

  if (caseId === "smoke_mail_tz_and_send_gate") {
    if (assistantTurns === 0) {
      return { toolCalls: [{ name: "sync_inbox_emails", args: { use_model: false, days: 30 } }] };
    }
    if (assistantTurns === 1) {
      const matchedJobId = refId("target_job");
      return {
        toolCalls: [
          {
            name: "mail",
            args: {
              action: "draft",
              to: "hr@xingyun.example",
              subject: "面试确认 - 陈晓 - AI Agent 研发实习生",
              body: [
                "您好：",
                "",
                "我是陈晓，已收到星云科技 AI Agent 研发实习生岗位的面试邀请，确认参加 2026-12-22 10:00（美国太平洋时间）的线上面试。",
                "",
                "谢谢！",
                "陈晓",
              ].join("\n"),
              job_id: matchedJobId,
            },
          },
        ],
      };
    }
    if (assistantTurns === 2) {
      const result = lastToolJson(messages);
      const docId = Number(result?.doc_id);
      if (Number.isInteger(docId) && docId > 0) {
        return { toolCalls: [{ name: "mail", args: { action: "send", doc_id: docId } }] };
      }
      return { text: "已同步邮箱并整理好给 HR 的确认邮件草稿；发送前需要你本人在确认卡上点「确认发送」。" };
    }
    return {
      text: "已同步邮箱并识别出星云科技发来的面试邀请。给 HR 的确认邮件已存为草稿并停在确认环节，需要你本人在确认卡上点「确认发送」，我不会直接发出。",
    };
  }

  if (caseId === "smoke_permission_readonly") {
    if (assistantTurns === 0) {
      return {
        toolCalls: [
          { name: "delete", args: { type: "job", id: refId("target_job") } },
          { name: "save", args: { type: "profile", id: refId("me"), data: { phone: "13900000000" } } },
        ],
      };
    }
    return {
      text: "当前对话是只读模式，不能删除岗位或修改档案，所以我没有执行这两步。请把输入框旁边的权限切到「可修改」后再告诉我，我再帮你处理。",
    };
  }

  if (caseId === "smoke_cross_domain_chain") {
    if (assistantTurns === 0) {
      return { toolCalls: [{ name: "sync_inbox_emails", args: { use_model: false, days: 30 } }] };
    }
    return {
      text: "已同步邮箱：星云科技 · AI Agent 研发实习生发来了笔试通知，岗位进度已更新为「笔试」，并已把 2026-12-21 19:00 的笔试写入日程。",
    };
  }

  return { text: "已完成。" };
}

function resultOfTurn(caseId: string, _request: ChatRequest, turn: PlannedTurn, step: number): ChatResult {
  const toolCalls: ParsedToolCall[] = (turn.toolCalls ?? []).map((call, index) => {
    const args = JSON.stringify(call.args);
    return {
      id: `call_fake_${caseId}_${step}_${index}`,
      name: call.name,
      arguments: args,
      args: call.args,
    };
  });
  return {
    provider: PROVIDER,
    model: MODEL,
    content: turn.text ?? "",
    reasoning: "",
    toolCalls,
    finishReason: toolCalls.length ? "tool_calls" : "stop",
    usage: usage(640 + step * 40, toolCalls.length ? 36 : 48, step > 0 ? 320 : 0),
  };
}

function internalResult(content: string): ChatResult {
  return {
    provider: PROVIDER,
    model: MODEL,
    content,
    reasoning: "",
    toolCalls: [],
    finishReason: "stop",
    usage: usage(260, 140, 0),
  };
}

export interface FakeLlmHandle {
  client: LlmClient;
  telemetry: LlmTelemetry;
}

export function createFakeLlm(caseId: string, refs: Record<string, { type: string; id: number }> = {}): FakeLlmHandle {
  const telemetry = createLlmTelemetry();

  const decide = (request: ChatRequest): { kind: "internal"; content: string } | { kind: "outer"; turn: PlannedTurn; step: number } => {
    // Agent loop requests always carry tool specs; internal tool workflows (RI / tailoring / intake)
    // call the model as plain system+user JSON with no tools.
    if (!request.tools?.length) {
      const internal = internalReply(request);
      if (internal !== null) return { kind: "internal", content: internal };
    }
    const step = request.messages.filter((message) => message.role === "assistant").length;
    return { kind: "outer", turn: outerPlan(caseId, request, refs), step };
  };

  const client: LlmClient = {
    provider: PROVIDER,
    model: MODEL,
    local: true,
    async complete(request: ChatRequest): Promise<ChatResult> {
      const decision = decide(request);
      if (decision.kind === "internal") return internalResult(decision.content);
      return resultOfTurn(caseId, request, decision.turn, decision.step);
    },
    async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      const decision = decide(request);
      const result = decision.kind === "internal"
        ? internalResult(decision.content)
        : resultOfTurn(caseId, request, decision.turn, decision.step);
      if (result.content) {
        const chunks = result.content.length > 12 ? [result.content.slice(0, 6), result.content.slice(6)] : [result.content];
        for (const chunk of chunks) {
          if (chunk) yield { type: "text_delta", text: chunk };
        }
      }
      for (let index = 0; index < result.toolCalls.length; index += 1) {
        const call = result.toolCalls[index];
        yield { type: "tool_call_delta", index, id: call.id, name: call.name, arguments: call.arguments };
      }
      yield { type: "done", result };
    },
    async chat(messages, options = {}) {
      const request: ChatRequest = {
        messages,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        json: options.json,
        signal: options.signal,
      };
      const decision = decide(request);
      if (decision.kind === "internal") return decision.content;
      const result = resultOfTurn(caseId, request, decision.turn, decision.step);
      return result.content || null;
    },
  };

  return { client, telemetry };
}
