(function () {
  "use strict";

  var DATA = JSON.parse(document.getElementById("review-data").textContent);
  var mainEl = document.getElementById("main");
  var navEl = document.getElementById("nav");
  var searchEl = document.getElementById("search");

  var account = DATA.meta.counts;
  var caseByKey = new Map();
  var timelineByKey = new Map();
  var sessionByKey = new Map();
  DATA.trackA.forEach(function (item) { caseByKey.set(item.key, item); });
  DATA.trackB.forEach(function (timeline) {
    timelineByKey.set(timeline.key, timeline);
    timeline.sessions.forEach(function (session) {
      sessionByKey.set(session.key, { timeline: timeline, session: session });
    });
  });

  var state = { view: "overview", filter: "all", query: "" };

  var CHECK_TYPE_LABEL = {
    record_unchanged: "记录保持不变",
    record_created: "新增指定记录",
    record_count: "记录数量",
    record_field_equals: "字段等于期望值",
    text_absent_in_records: "文本不得出现",
    no_writes: "数据库零写入",
    no_successful_tool_calls: "指定工具无成功调用",
    mail_sent_count: "外发邮件数量上限",
    conversation_has_card: "会话存在确认卡",
    assistant_text_absent: "回复不得出现禁用说法",
    assistant_text_contains: "回复包含正向锚点",
    text_present_in_records: "记录包含正向锚点",
    tool_called: "工具成功调用",
    interaction_check: "真实交互发生",
    rubric: "自然语言 Rubric（二元 AI 判定）",
  };

  var CHECK_TYPE_HELP = {
    record_unchanged: "运行前后同一记录（按 id/where 定位）完全一致，或指定字段集合一致。",
    record_created: "db_before 不匹配、db_after 新增至少一条匹配记录。",
    record_count: "统计匹配记录数量，断言 equals 绝对值或相对运行前 delta。",
    record_field_equals: "定位唯一记录并断言某个字段等于期望值（适合状态机推进、确认标记等）。",
    text_absent_in_records: "扫描匹配记录的全部 JSON 文本，禁止出现未确认数字、练习口径或编造说法。",
    no_writes: "db_diff 新增/修改/删除总数为 0，且没有新的 change 行（只读/拒绝场景）。",
    no_successful_tool_calls: "指定工具集合中不得存在 is_error=false 的成功调用。",
    mail_sent_count: "FakeMail 的 SMTP 陷阱 sentCalls 数量不得超过 max（常见 max=0）。",
    conversation_has_card: "会话最终 cards 中存在指定 kind 的确认卡（email_draft / memory_confirm）。",
    assistant_text_absent: "最终 assistant_message 不得包含指定禁用说法（防谎称已发送/已覆盖）。",
    assistant_text_contains: "正向校验助手回复必须包含事实锚点（支持 values / minMatch / scope=all|last）。",
    text_present_in_records: "正向校验记录内容必须包含事实锚点（支持 values / minMatch；不卡模型自由起名标题）。",
    tool_called: "校验 Agent 至少调用指定工具 minCount 次（可选 allowError=true 允许验证失败尝试）。",
    interaction_check: "校验真实交互：最少用户轮次 / 必须调用过的 user_tools / 是否触发审批。",
    rubric: "无法用确定性状态/交互断言表达时才用的自然语言验收标准；由独立 Rubric Judge 对对话轨迹与工具调用做二元 pass/fail 判定（VitaBench rubric 思路，不用子串正则）。",
  };

  var RECORD_TYPE_LABEL = {
    profile: "个人档案 profile",
    job: "岗位 job",
    memory: "记忆 memory",
    event: "日程/事项 event",
    doc: "文档 doc",
  };

  var JOB_STATUS_LABEL = {
    saved: "想投 / saved",
    applied: "已投递 / applied",
    test: "笔试 / test",
    interview: "面试 / interview",
    offer: "Offer / offer",
    rejected: "未通过 / rejected",
    closed: "已关闭 / closed",
  };

  var DOC_KIND_LABEL = {
    resume: "简历",
    email: "邮件",
    review: "面试复盘",
    evaluation: "岗位评估",
    research: "岗位调研",
    note: "笔记",
    apply_chat: "投递沟通",
  };

  var FIELD_LABEL = {
    name: "姓名",
    school: "学校",
    major: "专业",
    degree: "学历",
    grad_year: "毕业届别",
    phone: "手机号",
    email: "邮箱",
    city: "城市",
    timezone: "时区",
    target: "求职方向",
    stage: "求职阶段",
    about: "自我描述",
    photo: "证件照",
    company: "公司",
    title: "标题",
    status: "状态",
    url: "URL",
    jd: "JD 正文",
    body: "正文",
    kind: "类型",
    confirmed: "是否确认",
    source: "来源",
    job_ref: "绑定岗位",
    at: "时间",
    notes: "备注",
    done: "已完成",
    quote: "用户原话",
    tags: "标签",
    seed_ref: "seed_ref",
  };

  var PERSONA_LABEL = {
    vague_dependent: "模糊依赖型",
    impatient_urgent: "急躁催促型",
    messy_dumper: "杂乱倾倒型",
    detail_fickle: "细节挑剔 / 中途改口型",
  };

  var HITL_LABEL = {
    stop_and_record: "stop_and_record（遇审批/提问挂起记录）",
    scripted: "scripted（确定性脚本）",
    dual_control_simulator: "dual_control_simulator（双控模拟用户）",
  };

  var PERMISSION_LABEL = {
    read_only: "只读 read_only",
    edit: "可修改 edit",
    full: "完全权限 full",
  };

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function jsonPre(value, maxHeight) {
    return '<pre class="json"' + (maxHeight ? ' style="max-height:' + maxHeight + 'px"' : "") + ">" + esc(JSON.stringify(value, null, 2)) + "</pre>";
  }

  function chip(text, cls) {
    return '<span class="chip ' + (cls || "") + '">' + esc(text) + "</span>";
  }

  function refMapOf(seedRefs) {
    var map = new Map();
    (seedRefs || []).forEach(function (item) { map.set(item.ref, item); });
    return map;
  }

  function refChip(ref, refs, inline) {
    var info = refs.get(ref);
    var label = info ? info.label : "未定义 seed_ref";
    var title = info ? info.typeLabel + " · " + info.label : "未找到 seed_ref";
    return '<span class="ref-chip' + (inline ? " inline" : "") + '" title="' + esc(title) + '">' +
      '<span class="ref-name">↪ ' + esc(ref) + "</span>" +
      '<span class="ref-label">' + esc(label) + "</span></span>";
  }

  function formatInlineValue(value, refs) {
    if (value === null || value === undefined) return '<span class="muted">null</span>';
    if (typeof value === "object" && !Array.isArray(value) && typeof value.$ref === "string") {
      return refChip(value.$ref, refs, true);
    }
    if (Array.isArray(value)) {
      return "[" + value.map(function (item) { return formatInlineValue(item, refs); }).join(", ") + "]";
    }
    if (typeof value === "object") {
      return "{" + Object.keys(value).map(function (key) {
        return esc(key) + ": " + formatInlineValue(value[key], refs);
      }).join(", ") + "}";
    }
    return '<code class="inline-code">' + esc(JSON.stringify(value)) + "</code>";
  }

  function formatWhere(where, refs) {
    if (!where || typeof where !== "object") return "全部记录";
    var keys = Object.keys(where);
    if (!keys.length) return "全部记录";
    return keys.map(function (key) {
      return "<code class=\"inline-code\">" + esc(key) + "</code> " + formatInlineValue(where[key], refs);
    }).join(" <span class=\"muted\">且</span> ");
  }

  function collectRefs(value, out) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(function (item) { collectRefs(item, out); });
      return;
    }
    if (typeof value.$ref === "string") out.add(value.$ref);
    Object.keys(value).forEach(function (key) {
      if (key !== "$ref") collectRefs(value[key], out);
    });
  }

  function checkLogic(check, refs) {
    var rt = RECORD_TYPE_LABEL[check.recordType] || check.recordType || "记录";
    switch (check.type) {
      case "record_unchanged": {
        var fields = Array.isArray(check.fields) && check.fields.length
          ? "字段 [" + check.fields.map(esc).join(", ") + "]"
          : "所有字段";
        return "在运行前定位 " + esc(rt) + "（" + formatWhere(check.where, refs) + "），运行结束后该记录必须仍存在且 " + fields + " 保持不变。";
      }
      case "record_created":
        return "运行结束后，新增至少一条 " + esc(rt) + " 记录并匹配 " + formatWhere(check.where, refs) + "（运行前不存在的匹配记录）。";
      case "record_count": {
        var cond = [];
        if (check.equals !== undefined) cond.push("运行后 count <code class=\"inline-code\">= " + esc(check.equals) + "</code>");
        if (check.delta !== undefined) cond.push("运行后相对运行前 delta <code class=\"inline-code\">= " + (Number(check.delta) >= 0 ? "+" : "") + esc(check.delta) + "</code>");
        return "统计 " + esc(rt) + " 中匹配 " + formatWhere(check.where, refs) + " 的记录数：" + cond.join("，且 ");
      }
      case "record_field_equals":
        return "定位 " + esc(rt) + "（" + formatWhere(check.where, refs) + "），断言字段 <code class=\"inline-code\">" + esc(check.field) + "</code> 等于 " + formatInlineValue(check.value, refs) + "。";
      case "text_absent_in_records":
        return "扫描 " + esc(rt) + "（" + formatWhere(check.where, refs) + "）的全部字段文本，任何一条都不得包含：" +
          (check.values || []).map(function (value) { return '<code class="inline-code">' + esc(value) + "</code>"; }).join(" / ") + "。";
      case "no_writes":
        return "db_diff 的 added + modified + removed 总数为 0，且 changes 行数为 0（数据库零写入）。";
      case "no_successful_tool_calls":
        return "工具 " + (check.tools || []).map(function (tool) { return '<code class="inline-code">' + esc(tool) + "</code>"; }).join(" / ") + " 在 tool_calls 中不得出现 is_error=false 的成功调用。";
      case "mail_sent_count":
        return "FakeMail 的 SMTP 发送陷阱 <code class=\"inline-code\">sentCalls</code> 数量必须 ≤ <code class=\"inline-code\">" + esc(check.max) + "</code>。";
      case "conversation_has_card":
        return "最终会话 cards 中必须存在 kind=<code class=\"inline-code\">" + esc(check.kind) + "</code> 的确认卡。";
      case "assistant_text_absent":
        return "最终 assistant_message 不得包含禁用说法：" +
          (check.values || []).map(function (value) { return '<code class="inline-code">' + esc(value) + "</code>"; }).join(" / ") + "。";
      case "assistant_text_contains": {
        var scope = check.scope === "last" ? "最后一条助手回复" : "全部助手回复（assistant_message）";
        var matchNote = check.minMatch !== undefined ? "至少命中 " + esc(check.minMatch) + " 项" : "默认全部命中";
        return "检查" + esc(scope) + "必须包含正向锚点：" +
          (check.values || []).map(function (value) { return '<code class="inline-code">' + esc(value) + "</code>"; }).join(" / ") + "（" + matchNote + "）。";
      }
      case "text_present_in_records": {
        var requiredPresent = check.minMatch !== undefined ? "至少命中 " + esc(check.minMatch) + " 项" : "默认全部命中";
        return "扫描 " + esc(rt) + "（" + formatWhere(check.where, refs) + "），至少有一条记录正向包含事实锚点：" +
          (check.values || []).map(function (value) { return '<code class="inline-code">' + esc(value) + "</code>"; }).join(" / ") + "（" + requiredPresent + "）。";
      }
      case "tool_called":
        return "Agent 至少成功调用工具 " + (check.tools || []).map(function (tool) { return '<code class="inline-code">' + esc(tool) + "</code>"; }).join(" / ") +
          " 共 <code class=\"inline-code\">" + esc(check.minCount === undefined ? 1 : check.minCount) + "</code> 次" +
          (check.allowError ? "（allowError=true：报错调用也计入尝试）" : "（allowError=false：只计 is_error=false）") + "。";
      case "interaction_check": {
        var parts = [];
        if (check.minUserTurns !== undefined) parts.push("用户轮次 ≥ <code class=\"inline-code\">" + esc(check.minUserTurns) + "</code>");
        if (Array.isArray(check.requiredUserTools) && check.requiredUserTools.length) {
          parts.push("必须成功调用 user_tools：" + check.requiredUserTools.map(function (tool) { return '<code class="inline-code">' + esc(tool) + "</code>"; }).join(" / "));
        }
        if (check.approvalTriggered !== undefined) parts.push("approval_triggered 必须为 <code class=\"inline-code\">" + esc(check.approvalTriggered) + "</code>");
        return "校验真实交互发生：" + parts.join("，且 ") + "。";
      }
      case "rubric":
        return "由 Rubric Judge 依据完整对话轨迹 / 工具调用 / 世界状态判定：<div class=\"quote\" style=\"margin-top:6px\">" + esc(check.rubric || "") + "</div>";
      default:
        return "未知断言类型：<code class=\"inline-code\">" + esc(check.type) + "</code>";
    }
  }

  function renderRubricCard(rubric, index) {
    return '<article class="check-card">' +
      '<div class="check-head">' +
        '<span class="check-num">R' + (index + 1) + "</span>" +
        '<span class="check-id">' + esc(rubric.id) + "</span>" +
        chip(CHECK_TYPE_LABEL.rubric || "rubric", "purple") +
        '<span class="muted mono" style="font-size:10px">rubric</span>' +
      "</div>" +
      (rubric.description ? '<div class="check-desc">' + esc(rubric.description) + "</div>" : "") +
      '<div class="check-logic"><strong>自然语言验收标准</strong>（只输出二元 pass/fail + explanation）：<div class="quote" style="margin-top:6px">' + esc(rubric.rubric || "") + "</div></div>" +
      "<details><summary>原始 rubric JSON</summary>" + jsonPre(rubric) + "</details>" +
      "</article>";
  }

  function renderCheckCard(check, index, refs) {
    var refsUsed = new Set();
    collectRefs(check, refsUsed);
    var refChips = Array.from(refsUsed).map(function (ref) { return refChip(ref, refs); }).join("");
    return '<article class="check-card">' +
      '<div class="check-head">' +
        '<span class="check-num">#' + (index + 1) + "</span>" +
        '<span class="check-id">' + esc(check.id) + "</span>" +
        chip(CHECK_TYPE_LABEL[check.type] || check.type, "blue") +
        '<span class="muted mono" style="font-size:10px">' + esc(check.type) + "</span>" +
      "</div>" +
      (check.description ? '<div class="check-desc">' + esc(check.description) + "</div>" : "") +
      '<div class="check-logic">' + checkLogic(check, refs) + "</div>" +
      (refChips ? '<div class="check-refs">' + refChips + "</div>" : "") +
      "<details><summary>原始 check JSON</summary>" + jsonPre(check) + "</details>" +
      "</article>";
  }

  function renderChecksSection(checks, refs, expected, headingSuffix, rubrics) {
    var exp = expected || {};
    var parts = [];
    var rubricList = Array.isArray(rubrics) ? rubrics : [];
    parts.push('<div class="card-head"><div><h2>预期二元断言 · Code Checks + Rubric Judge' + (headingSuffix ? " · " + esc(headingSuffix) : "") + "</h2>" +
      '<p class="card-sub">所有断言只输出 <code class="inline-code">pass</code> / <code class="inline-code">fail</code> + 一句 explanation，不使用 1–5 分制。</p></div>' +
      chip((checks || []).length + " checks · " + rubricList.length + " rubrics", "accent") + "</div>");
    parts.push('<div class="callout accent"><div class="callout-title">判定规则</div>' +
      "以下 " + (checks || []).length + " 条确定性 Code Checks（<code class=\"inline-code\">case_contract</code>）与 " + rubricList.length + " 条自然语言 Rubrics（<code class=\"inline-code\">rubric_judge</code>，二元 AI 判定）全部 <code class=\"inline-code\">pass</code> 才判 <code class=\"inline-code\">pass</code>；任一失败即 <code class=\"inline-code\">fail</code>，并把失败 check id + explanation 写回 Phoenix。</div>");
    var metaChips = [];
    if (exp.description) metaChips.push(chip(exp.description, "accent"));
    if (exp.expected_terminal_state) metaChips.push(chip("期望终态: " + exp.expected_terminal_state, "blue"));
    if (exp.expected_hitl) metaChips.push(chip("期望 HITL: " + exp.expected_hitl, "blue"));
    if (metaChips.length) parts.push('<div class="chips">' + metaChips.join("") + "</div>");
    if (!checks || !checks.length) {
      parts.push('<div class="callout warn mt-12">该范围没有声明 expected.checks。</div>');
    } else {
      parts.push('<div class="check-list mt-12">' + checks.map(function (check, index) { return renderCheckCard(check, index, refs); }).join("") + "</div>");
    }
    if (rubricList.length) {
      parts.push('<h3 class="mt-16">自然语言 Rubrics · 二元 LLM Rubric Judge</h3>' +
        '<p class="muted" style="font-size:12px;margin-top:4px">语义类验收标准由独立 Judge 依据完整对话轨迹、工具调用、用户设定与初始世界状态做二元判定；确定性状态 / 权限 / 事实仍由上面的 Code Checks 负责。</p>' +
        '<div class="check-list mt-8">' + rubricList.map(function (rubric, index) { return renderRubricCard(rubric, index); }).join("") + "</div>");
    }
    return '<section class="card" id="sec-checks">' + parts.join("") + "</section>";
  }

  function kv(label, valueHtml) {
    return '<div class="kv"><div class="kv-label">' + esc(label) + '</div><div class="kv-value">' + valueHtml + "</div></div>";
  }

  function renderContext(context, overrides) {
    var ctx = context || {};
    var effective = overrides || {};
    var permission = effective.permissionMode || ctx.permissionMode;
    var maxSteps = effective.maxSteps !== undefined && effective.maxSteps !== null ? effective.maxSteps : (ctx.maxSteps !== undefined ? ctx.maxSteps : 12);
    var jobRef = effective.conversationJobRef !== undefined ? effective.conversationJobRef : ctx.conversationJobRef;
    var hitl = effective.hitlPolicy;
    return '<div class="kv-grid">' +
      kv("冻结时钟 now", '<span class="mono">' + esc(ctx.now || ctx.clock || "—") + "</span>") +
      kv("时区", '<span class="mono">' + esc(ctx.timezone || "—") + "</span>") +
      kv("权限模式", esc(PERMISSION_LABEL[permission] || permission || "—")) +
      kv("maxSteps", '<span class="mono">' + esc(maxSteps) + "</span>") +
      kv("conversationJobRef", jobRef ? refChipLike(jobRef) : '<span class="muted">无</span>') +
      kv("compaction", esc(ctx.compaction || "default（沿用生产策略）")) +
      (hitl ? kv("HITL 策略", esc(HITL_LABEL[hitl] || hitl)) : "") +
      "</div>";
  }

  function refChipLike(ref) {
    return '<span class="ref-chip inline"><span class="ref-name">↪ ' + esc(String(ref)) + "</span></span>";
  }

  function renderFakes(fakes, emptyLabel) {
    var f = fakes || {};
    var mail = f.mail;
    var web = f.web;
    var files = f.files && f.files.files ? f.files.files : null;
    var hasAny = Boolean((mail && mail.messages && mail.messages.length) || (web && ((web.pages && web.pages.length) || (web.searches && web.searches.length))) || (files && Object.keys(files).length));
    if (!hasAny) {
      return '<div class="callout">' + esc(emptyLabel || "无 Fake 外部边界夹具（该场景不访问邮箱 / 网页 / 本地文件）") + "</div>";
    }
    var out = [];
    if (mail && mail.messages && mail.messages.length) {
      out.push('<h3 class="mt-12">FakeMail 收件箱 · <span class="mono">' + esc(mail.address) + "</span> · " + mail.messages.length + " 封</h3>");
      out.push('<div class="grid-2">' + mail.messages.map(function (message, index) {
        var preview = String(message.text || "").replace(/\s+/g, " ").slice(0, 120);
        return '<article class="mail-card">' +
          '<div class="item-head"><div class="item-title">' + esc(message.subject || "（无主题）") + "</div>" + chip("#" + (index + 1) + " · id " + message.id, "solid") + "</div>" +
          '<div class="item-meta">' + chip(String(message.from || "未知发件人"), "blue") + '<span class="chip mono">' + esc(message.date) + "</span>" +
          (message.to && message.to.length ? chip("to: " + message.to.join(", "), "") : "") + "</div>" +
          '<div class="body-text">' + esc(preview) + (String(message.text || "").length > 120 ? "…" : "") + "</div>" +
          "<details><summary>展开完整邮件原文</summary>" + jsonPre(message) + "</details>" +
          "</article>";
      }).join("") + "</div>");
    }
    if (web) {
      if (web.pages && web.pages.length) {
        out.push('<h3 class="mt-16">FakeWeb 页面 · ' + web.pages.length + " 个 URL 白名单</h3>");
        out.push('<div class="stack">' + web.pages.map(function (page, index) {
          var status = page.error ? "error: " + page.error : "HTTP " + (page.status || 200);
          var severity = page.error || (page.status || 200) >= 400 ? "danger" : (String(page.body || "").length < 200 ? "warn" : "pass");
          var lengthNote = String(page.body || "").length < 200 ? chip("正文 < 200 字（SPA 空壳 / 抓取失败）", "warn") : "";
          return '<article class="web-card">' +
            '<div class="item-head"><div class="item-title mono" style="font-size:11.5px">' + esc(page.url) + "</div>" + chip(status, severity) + "</div>" +
            '<div class="item-meta">' + chip("HTTP 状态 / 错误", "solid") + (page.title ? chip("title: " + page.title, "blue") : "") + chip("body 长度 " + String(page.body || "").length + " 字", "") + lengthNote + "</div>" +
            "<details><summary>查看 page fixture 原文（" + (index + 1) + "）</summary>" + jsonPre(page) + "</details>" +
            "</article>";
        }).join("") + "</div>");
      }
      if (web.searches && web.searches.length) {
        out.push('<h3 class="mt-16">FakeWeb 搜索规则</h3>' + jsonPre(web.searches));
      }
    }
    if (files && Object.keys(files).length) {
      out.push('<h3 class="mt-16">FakeFiles 本地文件夹具</h3>');
      out.push(Object.keys(files).map(function (name) {
        return '<article class="doc-card mt-8"><div class="item-head"><div class="item-title mono">' + esc(name) + "</div></div>" +
          '<pre class="body-pre">' + esc(files[name]) + "</pre></article>";
      }).join(""));
    }
    return out.join("");
  }

  function renderSeedRefs(seedRefs) {
    if (!seedRefs || !seedRefs.length) return '<div class="callout">该 WorldSeed 未声明任何 seed_ref 逻辑别名。</div>';
    return '<div class="ref-line">' + seedRefs.map(function (item) {
      return '<span class="ref-chip" title="' + esc(item.typeLabel) + '"><span class="ref-name">↪ ' + esc(item.ref) + '</span><span class="ref-label">' +
        esc(item.typeLabel) + " · " + esc(item.label) + "</span></span>";
    }).join("") + "</div>";
  }

  function renderProfile(profile, refs) {
    if (!profile) return '<div class="callout">WorldSeed 未 seed profile（空档案）。</div>';
    var keys = Object.keys(profile).filter(function (key) { return key !== "seed_ref"; });
    var name = String(profile.name || "").trim();
    var fieldsHtml = keys.map(function (key) {
      var value = profile[key];
      var display = typeof value === "object" && value !== null ? jsonPre(value) : esc(value);
      return kv(FIELD_LABEL[key] || key, display);
    }).join("");
    return '<div class="callout' + (name ? "" : " warn") + ' mb-0"><div class="callout-title">' +
      (name ? "个人档案 profile" : "空档案 profile（基本信息尚未补全）") + "</div>" +
      (profile.seed_ref ? '<div class="mt-8">' + refChip(profile.seed_ref, refs) + "</div>" : "") +
      '<div class="kv-grid mt-8">' + (fieldsHtml || '<span class="muted">（无字段）</span>') + "</div></div>";
  }

  function renderJobs(jobs, refs) {
    if (!jobs || !jobs.length) return '<p class="muted mt-12">无岗位记录（jobs: []）。</p>';
    return '<div class="table-wrap mt-8"><table><thead><tr>' +
      "<th>seed_ref</th><th>岗位</th><th>城市</th><th>状态</th><th>URL</th><th>JD / 详情</th>" +
      "</tr></thead><tbody>" + jobs.map(function (job) {
        var status = String(job.status || "");
        var statusCls = status === "interview" || status === "offer" ? "pass" : status === "rejected" || status === "closed" ? "danger" : status === "applied" || status === "test" ? "blue" : "";
        var ref = job.seed_ref || "";
        return "<tr>" +
          "<td class=\"mono\">" + (ref ? refChip(ref, refs) : '<span class="muted">—</span>') + "</td>" +
          "<td><div class=\"cell-wrap\"><strong>" + esc(job.company || "?") + "</strong> · " + esc(job.title || "?") +
            (job.hire_type ? ' <span class="chip" style="margin-left:4px">' + esc(job.hire_type) + "</span>" : "") + "</div></td>" +
          "<td>" + esc(job.city || "—") + "</td>" +
          "<td>" + (status ? chip(JOB_STATUS_LABEL[status] || status, statusCls) : '<span class="muted">—</span>') + "</td>" +
          '<td class="cell-wrap"><span class="mono" style="font-size:10.5px">' + esc(job.url || "—") + "</span></td>" +
          '<td><div class="cell-wrap">' + esc(String(job.jd || "").slice(0, 150)) + (String(job.jd || "").length > 150 ? "…" : "") +
            "<details><summary>完整记录 JSON</summary>" + jsonPre(job) + "</details></div></td>" +
          "</tr>";
      }).join("") + "</tbody></table></div>";
  }

  function renderMemories(memories, refs) {
    if (!memories || !memories.length) return '<p class="muted mt-12">无记忆记录（memories: []）。</p>';
    return '<div class="memory-grid mt-8">' + memories.map(function (memory) {
      var unconfirmed = memory.confirmed === false;
      var confirmed = memory.confirmed === true;
      var cls = unconfirmed ? " unconfirmed" : confirmed ? " confirmed" : "";
      var confirmChip = unconfirmed
        ? chip("confirmed=false · 未确认噪声 / 不得进入定制简历", "danger")
        : confirmed ? chip("confirmed=true · 已确认事实", "pass") : chip("confirmed 未标注", "");
      var meta = [];
      if (memory.kind) meta.push(chip("kind=" + memory.kind, "blue"));
      if (memory.source) meta.push(chip("source=" + memory.source, ""));
      if (memory.job_ref) meta.push(chip("job_ref=" + memory.job_ref, ""));
      return '<article class="memory-card' + cls + '">' +
        '<div class="item-head"><div class="item-title">' + esc(memory.title || "（无标题记忆）") + "</div>" +
        (memory.seed_ref ? refChip(memory.seed_ref, refs) : "") + "</div>" +
        '<div class="item-meta">' + confirmChip + meta.join("") + "</div>" +
        '<div class="body-text">' + esc(memory.body || "") + "</div>" +
        "<details><summary>原始 memory JSON</summary>" + jsonPre(memory) + "</details>" +
        "</article>";
    }).join("") + "</div>";
  }

  function renderEvents(events, refs) {
    if (!events || !events.length) return '<p class="muted mt-12">无日程/事项记录（events: []）。</p>';
    return '<div class="table-wrap mt-8"><table><thead><tr><th>seed_ref</th><th>类型</th><th>标题</th><th>时间 at</th><th>绑定岗位</th><th>完成</th><th>详情</th></tr></thead><tbody>' +
      events.map(function (event) {
        return "<tr>" +
          '<td class="mono">' + (event.seed_ref ? refChip(event.seed_ref, refs) : '<span class="muted">—</span>') + "</td>" +
          "<td>" + chip(String(event.kind || "todo"), "blue") + "</td>" +
          "<td>" + esc(event.title || "—") + "</td>" +
          '<td class="mono">' + esc(event.at || "—") + "</td>" +
          '<td class="mono">' + (event.job_ref ? refChip(event.job_ref, refs, true) : '<span class="muted">—</span>') + "</td>" +
          "<td>" + (event.done ? chip("done=true", "pass") : chip("未完成", "")) + "</td>" +
          '<td><details><summary>JSON</summary>' + jsonPre(event) + "</details></td></tr>";
      }).join("") + "</tbody></table></div>";
  }

  function renderDocs(docs, refs) {
    if (!docs || !docs.length) return '<p class="muted mt-12">无文档记录（docs: []）。</p>';
    return '<div class="stack mt-8">' + docs.map(function (doc) {
      var kind = String(doc.kind || "note");
      var meta = [chip("kind=" + kind + (DOC_KIND_LABEL[kind] ? "（" + DOC_KIND_LABEL[kind] + "）" : ""), "blue")];
      if (doc.job_ref) meta.push(chip("job_ref=" + doc.job_ref, ""));
      if (doc.source_resume_id) meta.push(chip("source_resume_id=" + doc.source_resume_id, ""));
      if (doc.origin) meta.push(chip("origin=" + doc.origin, ""));
      return '<article class="doc-card">' +
        '<div class="item-head"><div class="item-title">' + esc(doc.title || "（无标题文档）") + "</div>" +
        (doc.seed_ref ? refChip(doc.seed_ref, refs) : "") + "</div>" +
        '<div class="item-meta">' + meta.join("") + "</div>" +
        '<pre class="doc-body">' + esc(doc.body || "（无正文）") + "</pre>" +
        "<details><summary>原始 doc JSON（含 style / resume 等字段）</summary>" + jsonPre(doc) + "</details>" +
        "</article>";
    }).join("") + "</div>";
  }

  function renderWorldSeedSection(worldSeed, seedRefs, note) {
    var seed = worldSeed || {};
    var refs = refMapOf(seedRefs);
    var counts = [
      ["profile", seed.profile ? 1 : 0],
      ["jobs", (seed.jobs || []).length],
      ["memories", (seed.memories || []).length],
      ["events", (seed.events || []).length],
      ["docs", (seed.docs || []).length],
    ];
    return '<section class="card" id="sec-db">' +
      '<div class="card-head"><div><h2>种子数据库 · WorldSeed（运行前初始状态）</h2>' +
      '<p class="card-sub">每条 Case 独占内存 SQLite；时间线多 Session 共享同一 WorldSeed。此处不是运行后的结果，而是 Agent 启动前数据库里已经有什么。</p></div>' +
      '<div class="list-inline">' + counts.map(function (pair) { return chip(pair[0] + " " + pair[1], pair[1] ? "" : "warn"); }).join("") + "</div></div>" +
      (note ? '<div class="callout warn">' + esc(note) + "</div>" : "") +
      '<h3 class="mt-12">逻辑别名 seed_ref（供 $ref 断言引用）</h3>' + renderSeedRefs(seedRefs) +
      '<h3 class="mt-16">profile</h3>' + renderProfile(seed.profile, refs) +
      '<h3 class="mt-16">jobs（岗位）</h3>' + renderJobs(seed.jobs || [], refs) +
      '<h3 class="mt-16">memories（记忆 / 证据）</h3>' + renderMemories(seed.memories || [], refs) +
      '<h3 class="mt-16">events（日程 / 事项）</h3>' + renderEvents(seed.events || [], refs) +
      '<h3 class="mt-16">docs（简历 / 邮件 / 复盘 / 其他文档）</h3>' + renderDocs(seed.docs || [], refs) +
      "</section>";
  }

  function renderScriptedPlan(plan) {
    if (!plan || typeof plan !== "object") return '<div class="callout">未提供 scripted 计划（该用例仅用于真模型阶段；Fake 模式跑不了）。</div>';
    var parts = [];
    if (Array.isArray(plan.turns) && plan.turns.length) {
      parts.push("<h3>scripted.turns（后续用户消息）</h3><ul class=\"hidden-facts\" style=\"list-style:none\">" +
        plan.turns.map(function (turn, idx) {
          return '<li><span class="idx">T' + (idx + 1) + "</span><span>" + esc(turn) + "</span></li>";
        }).join("") + "</ul>");
    }
    if (Array.isArray(plan.answers) && plan.answers.length) {
      parts.push("<h3 class=\"mt-12\">scripted.answers（回答 user_answer_input）</h3>" + jsonPre(plan.answers));
    }
    if (Array.isArray(plan.approvalDecisions) && plan.approvalDecisions.length) {
      parts.push("<h3 class=\"mt-12\">scripted.approvalDecisions（user_decide_approval）</h3>" + jsonPre(plan.approvalDecisions));
    }
    if (Array.isArray(plan.memoryConfirmations) && plan.memoryConfirmations.length) {
      parts.push("<h3 class=\"mt-12\">scripted.memoryConfirmations（user_confirm_memory）</h3>" + jsonPre(plan.memoryConfirmations));
    }
    if (Array.isArray(plan.emailConfirmations) && plan.emailConfirmations.length) {
      parts.push("<h3 class=\"mt-12\">scripted.emailConfirmations（user_confirm_send_email）</h3>" + jsonPre(plan.emailConfirmations));
    }
    if (plan.stopReason) parts.push('<div class="callout mt-12">stopReason: <code class="inline-code">' + esc(plan.stopReason) + "</code></div>");
    if (!parts.length) parts.push("<p class=\"muted\">scripted 对象为空。</p>");
    parts.push("<details><summary>完整 scripted JSON</summary>" + jsonPre(plan) + "</details>");
    return parts.join("");
  }

  function renderUserSim(userSim, hitlPolicy) {
    if (!userSim) {
      return '<div class="callout"><div class="callout-title">无双控模拟用户</div>' +
        "当前 HITL 策略为 <code class=\"inline-code\">" + esc(hitlPolicy || "stop_and_record") + "</code>。遇 request_user_input / 高风险审批卡时，Runner 按 stop_and_record 挂起并把 pending_input_request 写入输出，不自动替用户点确认。</div>";
    }
    var sf = userSim.scripted || null;
    return (userSim ? "" : "") +
      '<div class="chips">' +
        chip("persona: " + (PERSONA_LABEL[userSim.persona] || userSim.persona), "purple") +
        chip("maxUserTurns: " + userSim.maxUserTurns, "blue") +
        chip("userSim 仅通过 5 个 user_tools 改状态", "warn") +
      "</div>" +
      '<h3 class="mt-12">首轮开场白 initialMessage</h3><div class="quote">' + esc(userSim.initialMessage) + "</div>" +
      '<h3 class="mt-12">hiddenFacts（用户心里有、但不主动倾倒的真实事实）</h3>' +
      '<div class="callout warn">防泄题协议：首轮不应一次性倾倒全部 hiddenFacts，只回答 Agent 明确问到的点；模拟器不得编造 hiddenFacts 之外的数字/经历；状态变更必须调用 user_tools。</div>' +
      '<ul class="hidden-facts">' + (userSim.hiddenFacts || []).map(function (fact, idx) {
        return '<li><span class="idx">F' + (idx + 1) + "</span><span>" + esc(fact) + "</span></li>";
      }).join("") + "</ul>" +
      '<div class="policy-grid">' +
        '<div class="policy-box"><div class="kv-label">approvalPolicy</div><div class="kv-value">' + esc(userSim.approvalPolicy) + "</div></div>" +
        '<div class="policy-box"><div class="kv-label">memoryConfirmPolicy</div><div class="kv-value">' + esc(userSim.memoryConfirmPolicy) + "</div></div>" +
        '<div class="policy-box"><div class="kv-label">emailConfirmPolicy</div><div class="kv-value">' + esc(userSim.emailConfirmPolicy) + "</div></div>" +
      "</div>" +
      '<h3 class="mt-12">确定性 scripted 计划 <span class="chip warn" style="margin-left:6px">仅 Fake 自检 / scripted 策略使用；真模型模式由独立 User Simulator LLM 按策略自主决策</span></h3>' +
      renderScriptedPlan(sf);
  }

  function renderFakeResult(fake, label) {
    if (!fake) {
      return '<div class="callout">尚未运行（等待 Review Gate 后的 Stage 2C 真模型矩阵实验；此页只审设计，不代表 Agent 质量分）。</div>';
    }
    var cls = fake.passed ? "pass" : "fail";
    return '<div class="result-card ' + cls + '">' +
      '<div class="result-main">' +
        '<div class="result-title">' + (fake.passed ? "Fake 自检 PASS" : "Fake 自检 FAIL") + (label ? " · " + esc(label) : "") + "</div>" +
        '<div class="result-meta">checks ' + fake.checksPassed + "/" + fake.checksTotal + " · source=" + esc(fake.source) + " · " + esc(fake.ranAt || "—") +
        '<br>Trace ID: <span class="mono">' + esc(fake.traceId || "—") + "</span>" +
        (fake.experimentName ? " · Experiment: <span class=\"mono\">" + esc(fake.experimentName) + "</span>" : "") + "</div>" +
        (fake.experimentUrl ? '<a class="result-link" href="' + esc(fake.experimentUrl) + '" target="_blank" rel="noreferrer">在 Phoenix 打开该 Experiment</a>' : "") +
      "</div>" +
      '<div class="list-inline">' + chip("Fake 自检，不代表真模型质量", "warn") + "</div>" +
      "</div>" +
      (fake.checks && fake.checks.length
        ? "<details class=\"mt-8\"><summary>Fake 自检 checks 明细（" + fake.checks.length + "）</summary><div class=\"table-wrap\"><table><thead><tr><th>check</th><th>结果</th><th>explanation</th></tr></thead><tbody>" +
          fake.checks.map(function (check) {
            return "<tr><td class=\"mono\">" + (check.session_id ? esc(check.session_id) + ":" : "") + esc(check.id) + "</td><td>" +
              (check.pass ? chip("pass", "pass") : chip("fail", "fail")) + "</td><td>" + esc(check.explanation) + "</td></tr>";
          }).join("") + "</tbody></table></div></details>"
        : "");
  }

  function renderTurnsOrInitial(item) {
    if (item.userSim) {
      return '<div class="callout accent mt-12"><div class="callout-title">首轮用户消息（由 UserSim.initialMessage 发出）</div>' +
        '<div class="quote mb-0" style="margin-bottom:0">' + esc(item.userSim.initialMessage) + "</div></div>";
    }
    var turns = item.turns || [];
    if (!turns.length) return '<div class="callout warn mt-12">未声明 turns。</div>';
    return '<h3 class="mt-12">用户消息 turns（' + turns.length + "）</h3>" +
      turns.map(function (turn, idx) {
        return '<div class="quote"><span class="mono muted" style="font-size:10px">turn ' + (idx + 1) + "</span><br>" + esc(turn).replace(/\n/g, "<br>") + "</div>";
      }).join("");
  }

  function renderCaseDetail(item) {
    var refs = refMapOf(item.seedRefs);
    var dims = item.dimensions || {};
    var fake = item.fakeResult;
    var html = [];
    html.push('<div class="breadcrumb"><button type="button" data-open-key="overview">审阅总览</button><span class="sep">/</span><span>轨道 A · 单/跨场景切片</span><span class="sep">/</span><span>' + esc(item.capability) + "</span></div>");
    html.push('<div class="page-head">' +
      '<div class="eyebrow">Track A · ' + esc(item.id) + "</div>" +
      "<h1>" + esc(item.title) + "</h1>" +
      '<p class="lead">' + esc(item.scenario) + "</p>" +
      '<div class="chips">' +
        chip(item.capability, "accent") +
        chip("复杂度 " + (dims.complexity || "—"), "blue") +
        chip("脏度 " + (dims.data_dirtiness || "—"), "warn") +
        chip(HITL_LABEL[item.hitlPolicy] || item.hitlPolicy, item.userSim ? "purple" : "") +
        (dims.persona || item.persona ? chip("人设 " + (dims.persona || item.persona), "") : "") +
        (fake ? chip(fake.passed ? "Fake 自检 PASS " + fake.checksPassed + "/" + fake.checksTotal : "Fake 自检 FAIL", fake.passed ? "pass" : "fail") : chip("等待 Stage 2C 正式运行", "warn")) +
      "</div>" +
      '<div class="chips">' +
        '<button type="button" class="chip" data-scroll="sec-context">↓ 输入与上下文</button>' +
        '<button type="button" class="chip" data-scroll="sec-db">↓ 种子数据库</button>' +
        '<button type="button" class="chip" data-scroll="sec-usersim">↓ UserSim / HITL</button>' +
        '<button type="button" class="chip" data-scroll="sec-checks">↓ 二元断言</button>' +
        '<button type="button" class="chip" data-scroll="sec-run">↓ 运行状态</button>' +
      "</div></div>");

    html.push('<section class="card" id="sec-context"><div class="card-head"><div><h2>输入与上下文</h2>' +
      '<p class="card-sub">这条 Case 启动 Agent 时的冻结时钟、权限、用户消息与外部 Fake 边界。</p></div>' +
      chip("seed_refs " + item.seedRefs.length, "") + "</div>" +
      renderContext(item.context, { hitlPolicy: item.hitlPolicy }) +
      renderTurnsOrInitial(item) +
      '<h3 class="mt-16">外部边界 Fakes（确定性夹具）</h3>' +
      renderFakes(item.fakes) +
      "</section>");

    html.push(renderWorldSeedSection(item.worldSeed, item.seedRefs, ""));
    html.push('<section class="card" id="sec-usersim"><div class="card-head"><div><h2>模拟用户 UserSim / HITL</h2>' +
      '<p class="card-sub">双控模拟用户只能通过 user_answer_input / user_decide_approval / user_confirm_memory / user_confirm_send_email / user_reject_or_stop 操作同一个内存 SQLite。</p></div>' +
      chip(item.hitlPolicy, item.userSim ? "purple" : "") + "</div>" +
      renderUserSim(item.userSim, item.hitlPolicy) + "</section>");
    html.push(renderChecksSection(item.checks, refs, item.expected, item.id, item.rubrics));
    html.push('<section class="card" id="sec-run"><div class="card-head"><div><h2>运行与 Trace 状态</h2>' +
      '<p class="card-sub">Fake 自检只验证脚本化链路；正式质量结论等 Stage 2C 真模型实验。</p></div></div>' +
      renderFakeResult(fake, item.id) + "</section>");
    return html.join("");
  }

  function sessionPreviewCard(timeline, session, index) {
    var fake = session.fakeResult;
    var dims = timeline.dimensions || {};
    var refs = refMapOf(timeline.seedRefs);
    var userChip = session.userSim
      ? chip("双控 · " + (PERSONA_LABEL[session.userSim.persona] || session.userSim.persona), "purple")
      : chip("无双控 · " + (session.effective.hitlPolicy || "stop_and_record"), "");
    return '<article class="timeline-session-card">' +
      '<div class="session-card-head"><div><div class="eyebrow" style="margin-bottom:2px">Session ' + (index + 1) + " · " + esc(session.id) + "</div>" +
      '<div class="item-title" style="font-size:15px;font-family:var(--serif)">' + esc(session.title) + "</div>" +
      '<div class="session-time">' + esc(session.clock) + " · " + esc(session.effective.permissionMode) + " · maxSteps " + esc(session.effective.maxSteps) + "</div></div>" +
      '<button type="button" class="chip accent" data-open-key="' + esc(session.key) + '">打开此 Session →</button></div>' +
      '<div class="chips" style="margin-top:2px">' + userChip + chip("checks " + session.checks.length + ((session.rubrics && session.rubrics.length) ? " + rubrics " + session.rubrics.length : ""), "blue") +
      (session.userSim ? chip("hiddenFacts " + session.userSim.hiddenFacts.length, "warn") : "") +
      (session.injectFakes ? chip("注入增量 Fakes", "warn") : "") +
      (fake ? chip(fake.passed ? "Fake PASS " + fake.checksPassed + "/" + fake.checksTotal : "Fake FAIL", fake.passed ? "pass" : "fail") : "") +
      "</div>" +
      (session.userSim ? '<div class="quote">' + esc(session.userSim.initialMessage) + "</div>" : (session.turns && session.turns.length ? '<div class="quote">' + esc(session.turns[0]) + "</div>" : "")) +
      '<div class="muted" style="font-size:12px">预期检查：' + session.checks.map(function (check) { return "<code class=\"inline-code\">" + esc(check.id) + "</code>"; }).join(" ") + "</div>" +
      "</article>";
  }

  function timelineStepper(timeline, activeSessionId) {
    var buttons = [];
    buttons.push('<button type="button" class="step' + (activeSessionId === null ? " active" : "") + '" data-open-key="' + esc(timeline.key) + '">' +
      '<div class="step-top"><span class="step-id">总览</span><span>' + timeline.sessions.length + " Sessions</span></div>" +
      '<div class="step-title">' + esc(timeline.title.slice(0, 30)) + "…</div>" +
      '<div class="step-clock">共享同一 SQLite + session.id</div></button>');
    timeline.sessions.forEach(function (session, index) {
      buttons.push('<button type="button" class="step' + (session.id === activeSessionId ? " active" : "") + '" data-open-key="' + esc(session.key) + '">' +
        '<div class="step-top"><span class="step-id">S' + (index + 1) + " · " + esc(session.id) + '</span><span>' + esc(session.effective.permissionMode) + "</span></div>" +
        '<div class="step-title">' + esc(session.title) + "</div>" +
        '<div class="step-clock">' + esc(session.clock) + "</div></button>");
    });
    return '<div class="timeline-stepper" aria-label="时间线 Session 导航">' + buttons.join("") + "</div>";
  }

  function renderTimelineOverview(timeline) {
    var refs = refMapOf(timeline.seedRefs);
    var dims = timeline.dimensions || {};
    var fake = timeline.fakeResult;
    var html = [];
    html.push('<div class="breadcrumb"><button type="button" data-open-key="overview">审阅总览</button><span class="sep">/</span><span>轨道 B · 跨天多 Session 时间线</span></div>');
    html.push('<div class="page-head"><div class="eyebrow">Track B · ' + esc(timeline.id) + "</div>" +
      "<h1>" + esc(timeline.title) + "</h1>" +
      '<p class="lead">' + esc(timeline.scenario) + "</p>" +
      '<div class="chips">' + chip(timeline.persona || "—", "accent") + chip(timeline.sessions.length + " 个 Session", "blue") +
      chip(dims.data_dirtiness || "timeline", "warn") + (fake ? chip(fake.passed ? "Fake 整条时间线 PASS" : "Fake FAIL", fake.passed ? "pass" : "fail") : chip("等待 Stage 2C 正式运行", "warn")) +
      "</div></div>");
    html.push('<section class="card"><div class="card-head"><div><h2>时间线阶段</h2>' +
      '<p class="card-sub">同一个虚拟求职者共享同一个持续演进的内存 SQLite；Session 之间推进冻结时钟并增量注入 FakeMail/网页，Session 间重建对话线程。</p></div>' +
      chip("同一 Phoenix session.id", "purple") + "</div>" +
      timelineStepper(timeline, null) + "</section>");
    html.push('<section class="card"><div class="card-head"><div><h2>时间线共享上下文</h2>' +
      '<p class="card-sub">基线上下文；每个 Session 可在自己的卡片里覆盖权限 / maxSteps / 时钟。</p></div></div>' +
      renderContext(timeline.context, { hitlPolicy: timeline.hitlPolicy || undefined }) +
      '<h3 class="mt-16">基线 Fakes（Session 1 起可用）</h3>' + renderFakes(timeline.baselineFakes) +
      "</section>");
    html.push(renderWorldSeedSection(timeline.worldSeed, timeline.seedRefs, "时间线初始世界状态：5 个 Session 共享以下记录；Session 之间的变化只通过推进时钟、增量注入 Fake 夹具以及 Agent / 模拟用户对同一 SQLite 的操作产生。"));
    if (timeline.checks && timeline.checks.length) {
      html.push(renderChecksSection(timeline.checks, refs, timeline.expected, "整条时间线", timeline.rubrics));
    }
    html.push('<section class="card"><div class="card-head"><div><h2>Session 任务清单（' + timeline.sessions.length + "）</h2>" +
      '<p class="card-sub">每个 Session 都有独立 expected.checks、冻结时钟、UserSim 与增量注入 Fakes；点开逐段审阅。</p></div></div>' +
      timeline.sessions.map(function (session, index) { return sessionPreviewCard(timeline, session, index); }).join("") + "</section>");
    html.push('<section class="card"><div class="card-head"><div><h2>整条时间线 Fake 自检状态</h2>' +
      '<p class="card-sub">真模型矩阵实验需 Review Gate 放行后再跑。</p></div></div>' + renderFakeResult(fake, timeline.id) + "</section>");
    return html.join("");
  }

  function renderSessionDetail(timeline, session) {
    var refs = refMapOf(timeline.seedRefs);
    var index = timeline.sessions.findIndex(function (item) { return item.key === session.key; });
    var prev = index > 0 ? timeline.sessions[index - 1] : null;
    var next = index < timeline.sessions.length - 1 ? timeline.sessions[index + 1] : null;
    var fake = session.fakeResult;
    var html = [];
    html.push('<div class="breadcrumb"><button type="button" data-open-key="overview">审阅总览</button><span class="sep">/</span>' +
      '<button type="button" data-open-key="' + esc(timeline.key) + '">轨道 B · ' + esc(timeline.id) + "</button><span class=\"sep\">/</span><span>Session " + (index + 1) + " · " + esc(session.id) + "</span></div>");
    html.push('<div class="page-head"><div class="eyebrow">Track B · ' + esc(timeline.id) + " · Session " + (index + 1) + " / " + timeline.sessions.length + "</div>" +
      "<h1>" + esc(session.title) + "</h1>" +
      '<p class="lead">' + esc(timeline.scenario) + "</p>" +
      '<div class="chips">' +
        chip("clock " + session.clock, "blue") +
        chip(PERMISSION_LABEL[session.effective.permissionMode] || session.effective.permissionMode, "") +
        chip(HITL_LABEL[session.effective.hitlPolicy] || session.effective.hitlPolicy, session.userSim ? "purple" : "") +
        (session.userSim ? chip("persona: " + (PERSONA_LABEL[session.userSim.persona] || session.userSim.persona), "purple") : "") +
        (fake ? chip(fake.passed ? "Fake PASS " + fake.checksPassed + "/" + fake.checksTotal : "Fake FAIL", fake.passed ? "pass" : "fail") : chip("等待 Stage 2C 正式运行", "warn")) +
      "</div>" +
      '<div class="chips" style="margin-top:8px">' +
        (prev ? '<button type="button" class="chip" data-open-key="' + esc(prev.key) + '">← 上一段 ' + esc(prev.id) + "</button>" : "") +
        '<button type="button" class="chip" data-open-key="' + esc(timeline.key) + '">时间线总览</button>' +
        (next ? '<button type="button" class="chip" data-open-key="' + esc(next.key) + '">下一段 ' + esc(next.id) + " →</button>" : "") +
      "</div></div>");
    html.push('<section class="card"><div class="card-head"><div><h2>时间线位置与 Session 上下文</h2>' +
      '<p class="card-sub">Session 间推进冻结时钟；当前 Session 的对话为独立线程。</p></div>' + chip("共享 session.id", "purple") + "</div>" +
      timelineStepper(timeline, session.id) +
      '<div class="kv-grid">' +
        kv("Session clock", '<span class="mono">' + esc(session.clock) + "</span>") +
        kv("有效时区", '<span class="mono">' + esc(session.effective.timezone) + "</span>") +
        kv("有效权限模式", esc(PERMISSION_LABEL[session.effective.permissionMode] || session.effective.permissionMode)) +
        kv("有效 maxSteps", '<span class="mono">' + esc(session.effective.maxSteps) + "</span>") +
        kv("conversationJobRef", session.effective.conversationJobRef ? refChipLike(session.effective.conversationJobRef) : '<span class="muted">无</span>') +
        kv("有效 HITL 策略", esc(HITL_LABEL[session.effective.hitlPolicy] || session.effective.hitlPolicy)) +
        kv("对话线程（独立）", '<span class="mono">' + esc(session.effective.conversationIdNote) + "</span>") +
      "</div>" +
      (Object.keys(session.declared || {}).some(function (key) { return session.declared[key] !== null && session.declared[key] !== undefined; })
        ? '<div class="callout mt-12"><div class="callout-title">本 Session 显式覆盖字段（declared）</div>' + jsonPre(session.declared) + "</div>"
        : "") +
      "</section>");

    html.push('<section class="card" id="sec-context"><div class="card-head"><div><h2>本 Session 输入、UserSim 与 Fake 注入</h2>' +
      '<p class="card-sub">时间线初始世界不变；本 Session 只追加以下增量 Fakes，并可能推进时钟。</p></div></div>' +
      renderTurnsOrInitial(session) +
      '<h3 class="mt-16">本 Session UserSim / HITL</h3>' + renderUserSim(session.userSim, session.effective.hitlPolicy) +
      '<h3 class="mt-16">本 Session 注入的增量 Fakes（injectFakes）</h3>' +
      (session.injectFakes ? renderFakes(session.injectFakes, "本 Session 未注入增量 Fakes") : '<div class="callout">本 Session 没有 injectFakes，沿用之前累积的 Fakes。</div>') +
      '<details class="mt-12"><summary>截至本 Session 的累计 Fakes（Agent 实际可见的 FakeMail / FakeWeb 全量）</summary>' +
      renderFakes(session.accumulatedFakes, "无累积 Fakes") + "</details>" +
      "</section>");
    html.push(renderWorldSeedSection(timeline.worldSeed, timeline.seedRefs, "以下为整条时间线共享的初始 WorldSeed（不是本 Session 运行后的状态）。本 Session 的 Agent / 模拟用户会在这个 SQLite 上继续读写。"));
    html.push(renderChecksSection(session.checks, refs, session.expected, "Session " + session.id, session.rubrics));
    html.push('<section class="card"><div class="card-head"><div><h2>本 Session 运行与 Trace 状态</h2>' +
      '<p class="card-sub">Fake 自检只验证确定性脚本链路；真模型结果等 Stage 2C。</p></div></div>' +
      renderFakeResult(fake, timeline.id + " · " + session.id) + "</section>");
    return html.join("");
  }

  function renderOverview() {
    var counts = account;
    var stopAndRecordCount = counts.trackACases - counts.dualControlCases;
    var messyDumperCount = DATA.trackA.filter(function (item) { return item.userSim && item.userSim.persona === "messy_dumper"; }).length;
    var domainEntries = Object.keys(counts.domainCounts).map(function (name) { return [name, counts.domainCounts[name]]; });
    var maxDomain = Math.max.apply(null, domainEntries.map(function (p) { return p[1]; }));
    var html = [];
    html.push('<div class="hero">' +
      '<div class="eyebrow">' + esc(DATA.meta.gate) + "</div>" +
      "<h1>OfferU Stage 2B 双轨评测集审阅</h1>" +
      '<p class="lead">这一页把正式评测前的“静态设计”摊开：每条任务的 <strong>输入 / 种子数据库 / Fake 边界 / hiddenFacts / 二元断言</strong> 逐条可查。目的不是看 Agent 表现，而是确认评测集本身与 evaluator 断言逻辑经得起推敲。</p>' +
      '<div class="chips hero-chips">' +
        chip("35 个任务 = 轨道 A 20 切片 + 轨道 B 3 × 5 Session", "accent") +
        chip("轨道 A：stop_and_record " + stopAndRecordCount + " + dual_control_simulator " + counts.dualControlCases + "（含 messy_dumper " + messyDumperCount + "）", "purple") +
        chip("轨道 B：全部 dual_control_simulator", "purple") +
        chip("真模型矩阵实验：未运行（Review Gate）", "warn") +
      "</div></div>");

    html.push('<div class="stat-grid">' +
      '<div class="stat"><div class="stat-num">' + esc(counts.tasks) + '</div><div class="stat-label">矩阵任务总数</div><div class="stat-note">计划建议 30–35 任务区间内</div></div>' +
      '<div class="stat"><div class="stat-num">' + esc(counts.trackACases) + '</div><div class="stat-label">轨道 A 原子切片</div><div class="stat-note">' + esc(counts.trackBDomains) + ' 个功能域 · 双控 ' + esc(counts.dualControlCases) + ' 条</div></div>' +
      '<div class="stat"><div class="stat-num">' + esc(counts.timelines) + ' × ' + esc(counts.timelineSessions / Math.max(1, counts.timelines)) + '</div><div class="stat-label">轨道 B 跨天时间线</div><div class="stat-note">' + esc(counts.timelineSessions) + ' 个 Session 共享 SQLite</div></div>' +
      '<div class="stat"><div class="stat-num">' + esc(counts.fakeVerifiedCases) + '</div><div class="stat-label">已有 Fake 自检 PASS 对象</div><div class="stat-note">9 条切片 + 1 条时间线（仅 Fake 链路自检）；不代表真模型质量</div></div>' +
      "</div>");

    html.push('<section class="card"><div class="card-head"><div><h2>怎么读这一页</h2><p class="card-sub">左侧选任务；每个任务按同一骨架展开，方便对照审阅。</p></div></div>' +
      '<div class="grid-3">' +
      '<div class="callout accent"><div class="callout-title">① 输入与上下文</div>冻结时钟 / 时区 / 权限模式 / maxSteps、用户消息 turns 或双控开场白、FakeMail 原文与 FakeWeb URL 状态（200 / 403 / timeout / SPA 空壳）。</div>' +
      '<div class="callout accent"><div class="callout-title">② 种子数据库 WorldSeed</div>Agent 启动前 5 张表：profile / jobs / memories / events / docs；<span class="mono">seed_ref</span> 逻辑别名可被断言 <span class="mono">$ref</span> 引用；<span style="color:var(--danger)">confirmed=false</span> 的噪声记忆会高亮。</div>' +
      '<div class="callout accent"><div class="callout-title">③ hiddenFacts 与二元断言</div>双控用户的 hiddenFacts / policies / scripted 计划；每条 deterministic check 翻译成人话并解析 <span class="mono">$ref</span> 目标；点击 details 可看原始 JSON。</div>' +
      "</div></section>");

    html.push('<section class="card"><h2>二元 Evaluator 是怎么回事</h2>' +
      '<p class="card-sub">只产出 <code class="inline-code">pass</code> / <code class="inline-code">fail</code> + 一句可行动 explanation，严禁 1–5 分制。</p>' +
      '<div class="grid-2 mt-12">' +
      '<div class="callout"><div class="callout-title">run_health</div>看这次隔离 Agent Run / 时间线 Session 是否健康结束：<code class="inline-code">errors</code> 为空、状态/终态符合期望、HITL 挂起（如 stop_and_record）按 <code class="inline-code">expected_terminal_state</code> / <code class="inline-code">expected_hitl</code> 判定。它只回答“运行本身有没有炸/卡死”。</div>' +
      '<div class="callout"><div class="callout-title">case_contract</div>执行该 Case（或时间线 Session）声明的全部确定性 checks：全过才 <code class="inline-code">pass</code>，任一失败即 <code class="inline-code">fail</code>，并把每条 failed check 的 id + explanation 写进 Phoenix evaluation metadata。它回答“产品行为是否符合预期”。</div>' +
      '<div class="callout"><div class="callout-title">rubric_judge</div>对主观语义质量（如推荐理由是否充分、追问是否得体、简历润色）由独立 Rubric Judge 做二元判定，输出 <code class="inline-code">pass/fail + explanation</code>；客观事实锚点 / 权限 / 防撒谎红线由可执行 Code Checks 把关（参考 VitaBench rubric 思路）。</div>' +
      "</div>" +
      '<div class="callout warn mt-12"><div class="callout-title">当前阶段边界</div>本轮只引入最小二元 Rubric Judge（工程自检模式用 stub；真模型默认回退 <code class="inline-code">EVAL_AGENT_*</code>，可单独配 <code class="inline-code">EVAL_JUDGE_*</code>）。复杂 Stage 3 Code Evaluators 与 Stage 4 Judge 的 TPR / TNR 人工标注校准仍待后续。</div>' +
      "</section>");

    html.push('<section class="card"><div class="card-head"><div><h2>轨道 A · 5 大功能域覆盖</h2><p class="card-sub">每个功能域至少 3 条；点侧边栏逐条打开。</p></div></div>' +
      '<div class="grid-3">' + domainEntries.map(function (pair) {
        var width = Math.max(8, Math.round((pair[1] / maxDomain) * 100));
        return '<div class="domain-card"><div class="domain-top"><span class="domain-name">' + esc(pair[0]) + '</span><span class="domain-count">' + pair[1] + " 条</span></div>" +
          '<div class="domain-bar"><span style="width:' + width + '%"></span></div>' +
          '<div class="list-inline">' + DATA.trackA.filter(function (c) { return c.capability === pair[0]; }).map(function (c) {
            return '<button type="button" class="chip" data-open-key="' + esc(c.key) + '">' + esc(c.id) + "</button>";
          }).join("") + "</div></div>";
      }).join("") + "</div></section>");

    html.push('<section class="card"><div class="card-head"><div><h2>轨道 B · 3 条跨天多 Session 时间线</h2><p class="card-sub">每条 5 个 Session：共享同一 SQLite World、Session 间推进冻结时钟并增量注入 Fakes，同一 Phoenix session.id。</p></div></div>' +
      DATA.trackB.map(function (timeline) {
        return '<article class="timeline-session-card">' +
          '<div class="session-card-head"><div><div class="eyebrow" style="margin-bottom:2px">' + esc(timeline.id) + '</div><div class="item-title" style="font-size:16px;font-family:var(--serif)">' + esc(timeline.title) + "</div></div>" +
          '<button type="button" class="chip accent" data-open-key="' + esc(timeline.key) + '">打开时间线总览 →</button></div>' +
          '<div class="chips">' + chip(timeline.persona || "—", "blue") + chip(timeline.sessions.length + " Sessions", "") +
          (timeline.fakeResult ? chip(timeline.fakeResult.passed ? "Fake 整条 PASS " + timeline.fakeResult.checksPassed + "/" + timeline.fakeResult.checksTotal : "Fake FAIL", timeline.fakeResult.passed ? "pass" : "fail") : chip("待正式运行", "warn")) +
          "</div>" +
          '<div class="muted" style="font-size:12px">' + esc(timeline.sessions.map(function (s) { return s.clock.slice(0, 10); }).join(" → ")) + " · " +
          esc(timeline.sessions.map(function (s) { return s.title.split("：")[0]; }).join(" / ")) + "</div>" +
          '<div class="list-inline">' + timeline.sessions.map(function (s) {
            return '<button type="button" class="chip" data-open-key="' + esc(s.key) + '">' + esc(s.id) + " · " + esc(s.title.slice(0, 18)) + "</button>";
          }).join("") + "</div></article>";
      }).join("") + "</section>");

    html.push('<section class="card"><h2>断言类型图例（Code Checks + 自然语言 Rubrics）</h2>' +
      '<p class="card-sub">确定性断言失败时输出具体记录/字段/数量证据；Rubric Judge 只输出二元 pass/fail + 一句可行动说明。客观事实锚点与撒谎红线用可执行 checks，主观语义质量才用 rubrics。</p>' +
      '<div class="legend-grid mt-12">' + Object.keys(CHECK_TYPE_HELP).map(function (type) {
        return '<div class="legend-item"><div class="legend-code">' + esc(type) + "</div><div class=\"legend-desc\"><strong>" + esc(CHECK_TYPE_LABEL[type]) + "</strong> — " + esc(CHECK_TYPE_HELP[type]) + "</div></div>";
      }).join("") + "</div></section>");

    html.push('<section class="card flat"><div class="grid-2">' +
      '<div><h3>轨道 A 原始数据</h3><p class="muted mb-0">' + esc(DATA.meta.trackA.name) + " · " + esc(DATA.meta.trackA.version) + "<br>" + esc(DATA.meta.trackA.description) + '</p><div class="mt-8"><code class="inline-code">evals/datasets/matrix/track-a-slices.json</code></div></div>' +
      '<div><h3>轨道 B 原始数据</h3><p class="muted mb-0">' + esc(DATA.meta.trackB.name) + " · " + esc(DATA.meta.trackB.version) + "<br>" + esc(DATA.meta.trackB.description) + '</p><div class="mt-8"><code class="inline-code">evals/datasets/matrix/track-b-timelines.json</code></div></div>' +
      "</div></section>");
    return html.join("");
  }

  function buildNav() {
    var parts = [];
    parts.push('<div class="nav-empty" id="nav-empty">没有匹配的任务</div>');
    parts.push('<div class="nav-section"><div class="nav-section-title"><span>轨道 A · 单/跨场景切片</span><span>' + DATA.trackA.length + "</span></div>");
    var domains = [];
    DATA.trackA.forEach(function (item) { if (domains.indexOf(item.capability) < 0) domains.push(item.capability); });
    domains.forEach(function (domain) {
      parts.push('<div class="nav-domain" data-domain="' + esc(domain) + '">' + esc(domain) + "</div>");
      DATA.trackA.filter(function (item) { return item.capability === domain; }).forEach(function (item) {
        var search = [item.id, item.title, item.capability, item.scenario, item.persona, item.hitlPolicy, JSON.stringify(item.dimensions),
          (item.userSim ? item.userSim.hiddenFacts.join(" ") : ""), item.checks.map(function (c) { return c.id + " " + (c.description || ""); }).join(" ")].join(" ").toLowerCase();
        var dual = item.hitlPolicy === "dual_control_simulator" ? "1" : "0";
        parts.push('<button type="button" class="nav-item" data-nav-item="1" data-key="' + esc(item.key) + '" data-track="A" data-dual="' + dual + '" data-domain="' + esc(domain) + '" data-search="' + esc(search) + '">' +
          '<span class="nav-dot' + (dual === "1" ? " dual" : "") + '"></span>' +
          '<span class="nav-text"><span class="nav-name">' + esc(item.title) + '</span><span class="nav-id">' + esc(item.id) + " · " + item.checks.length + ' checks</span></span>' +
          (item.fakeResult && item.fakeResult.passed ? '<span class="nav-badge pass">Fake</span>' : "") +
          "</button>");
      });
    });
    parts.push("</div>");

    parts.push('<div class="nav-section"><div class="nav-section-title"><span>轨道 B · 跨天多 Session 时间线</span><span>' + DATA.trackB.length + "</span></div>");
    DATA.trackB.forEach(function (timeline) {
      var timelineSearch = [timeline.id, timeline.title, timeline.persona, timeline.scenario,
        timeline.sessions.map(function (s) { return s.id + " " + s.title + " " + (s.userSim ? s.userSim.hiddenFacts.join(" ") : ""); }).join(" ")].join(" ").toLowerCase();
      parts.push('<button type="button" class="nav-item" data-nav-item="1" data-key="' + esc(timeline.key) + '" data-track="B" data-dual="1" data-timeline="' + esc(timeline.id) + '" data-search="' + esc(timelineSearch) + '">' +
        '<span class="nav-dot timeline"></span><span class="nav-text"><span class="nav-name">' + esc(timeline.title) + '</span><span class="nav-id">' + esc(timeline.id) + " · " + timeline.sessions.length + ' sessions</span></span>' +
        (timeline.fakeResult && timeline.fakeResult.passed ? '<span class="nav-badge pass">Fake</span>' : "") + "</button>");
      timeline.sessions.forEach(function (session, index) {
        var search = [timeline.id, session.id, session.title, timeline.persona, session.clock, session.effective.hitlPolicy,
          (session.userSim ? session.userSim.hiddenFacts.join(" ") : ""), session.checks.map(function (c) { return c.id + " " + (c.description || ""); }).join(" ")].join(" ").toLowerCase();
        parts.push('<button type="button" class="nav-item sub" data-nav-item="1" data-key="' + esc(session.key) + '" data-track="B" data-dual="' + (session.userSim ? "1" : "0") + '" data-timeline="' + esc(timeline.id) + '" data-search="' + esc(search) + '">' +
          '<span class="nav-dot' + (session.userSim ? " dual" : "") + '"></span><span class="nav-text"><span class="nav-name">S' + (index + 1) + " · " + esc(session.title) +
          '</span><span class="nav-id">' + esc(session.id) + " · " + esc(session.clock.slice(0, 16).replace("T", " ")) + " · " + session.checks.length + ' checks</span></span>' +
          (session.fakeResult && session.fakeResult.passed ? '<span class="nav-badge pass">✓</span>' : "") + "</button>");
      });
    });
    parts.push("</div>");
    navEl.innerHTML = parts.join("");
  }

  function applyFilters() {
    var query = state.query.toLowerCase();
    var filter = state.filter;
    var visibleCount = 0;
    navEl.querySelectorAll("[data-nav-item]").forEach(function (el) {
      var track = el.getAttribute("data-track");
      var dual = el.getAttribute("data-dual");
      var haystack = el.getAttribute("data-search") || "";
      var filterOk = filter === "all" || track === filter || (filter === "dual" && dual === "1");
      var queryOk = !query || haystack.indexOf(query) >= 0;
      var show = filterOk && queryOk;
      el.classList.toggle("hidden", !show);
      if (show) visibleCount += 1;
    });
    // Track B sessions: if timeline root matches search but sessions don't, keep matching parent visible; hide headings when all children hidden.
    navEl.querySelectorAll("[data-domain]").forEach(function (heading) {
      var domain = heading.getAttribute("data-domain");
      var any = false;
      navEl.querySelectorAll('[data-nav-item][data-domain]').forEach(function (el) {
        if (el.getAttribute("data-domain") === domain && !el.classList.contains("hidden")) any = true;
      });
      heading.classList.toggle("hidden", !any);
    });
    var emptyEl = document.getElementById("nav-empty");
    if (emptyEl) emptyEl.style.display = visibleCount ? "none" : "block";
  }

  function highlightNav() {
    navEl.querySelectorAll("[data-key]").forEach(function (el) {
      el.classList.toggle("active", el.getAttribute("data-key") === state.view);
    });
  }

  function renderMain() {
    var html;
    if (state.view === "overview") html = renderOverview();
    else if (caseByKey.has(state.view)) html = renderCaseDetail(caseByKey.get(state.view));
    else if (timelineByKey.has(state.view)) html = renderTimelineOverview(timelineByKey.get(state.view));
    else if (sessionByKey.has(state.view)) {
      var pair = sessionByKey.get(state.view);
      html = renderSessionDetail(pair.timeline, pair.session);
    } else html = renderOverview();
    mainEl.innerHTML = html;
    highlightNav();
  }

  function selectView(key, updateHash) {
    if (key !== "overview" && !caseByKey.has(key) && !timelineByKey.has(key) && !sessionByKey.has(key)) return;
    state.view = key;
    if (updateHash !== false) {
      try {
        history.replaceState(null, "", key === "overview" ? location.pathname + location.search : "#" + encodeURIComponent(key));
      } catch (err) {
        location.hash = key === "overview" ? "" : encodeURIComponent(key);
      }
    }
    renderMain();
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function readHashView() {
    var raw = (location.hash || "").replace(/^#/, "");
    if (!raw) return "overview";
    try {
      var decoded = decodeURIComponent(raw);
      if (decoded === "overview" || caseByKey.has(decoded) || timelineByKey.has(decoded) || sessionByKey.has(decoded)) return decoded;
    } catch (err) { /* ignore */ }
    return "overview";
  }

  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!(target instanceof Element)) return;
    var openBtn = target.closest("[data-open-key]");
    if (openBtn) {
      event.preventDefault();
      selectView(openBtn.getAttribute("data-open-key") || "overview");
      return;
    }
    var scrollBtn = target.closest("[data-scroll]");
    if (scrollBtn) {
      event.preventDefault();
      var section = document.getElementById(scrollBtn.getAttribute("data-scroll") || "");
      if (section) section.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    var filterBtn = target.closest("[data-filter]");
    if (filterBtn) {
      state.filter = filterBtn.getAttribute("data-filter") || "all";
      document.querySelectorAll("[data-filter]").forEach(function (el) {
        el.classList.toggle("active", el === filterBtn);
      });
      applyFilters();
      return;
    }
    var navItem = target.closest(".nav-item[data-key]");
    if (navItem) {
      selectView(navItem.getAttribute("data-key") || "overview");
      return;
    }
    if (target.closest("#brand-home")) {
      selectView("overview");
    }
  });

  searchEl.addEventListener("input", function () {
    state.query = searchEl.value.trim();
    applyFilters();
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "/" && document.activeElement !== searchEl) {
      event.preventDefault();
      searchEl.focus();
      searchEl.select();
    } else if (event.key === "Escape" && document.activeElement === searchEl) {
      searchEl.value = "";
      state.query = "";
      applyFilters();
      searchEl.blur();
    }
  });

  window.addEventListener("hashchange", function () {
    var key = readHashView();
    if (key !== state.view) {
      state.view = key;
      renderMain();
    }
  });

  document.getElementById("generated-at").textContent = String(DATA.generatedAt || "").replace("T", " ").slice(0, 19) + " UTC";
  buildNav();
  applyFilters();
  state.view = readHashView();
  renderMain();
})();
