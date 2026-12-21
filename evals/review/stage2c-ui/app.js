const STORAGE_KEY = "offeru_eval_human_labels_v1";
const FAILURE_TAXONOMY_TAGS = [
  "P0:未确认噪声进简历",
  "P0:练习口嗨进记忆",
  "P1:只读分析越界写库",
  "P1:冷启动提前出简历",
  "P1:偏好/profile未沉淀",
  "P1:旧简历导入异常",
  "P2:草稿重复/缺确认卡",
  "P2:简历复用口径冲突",
  "Eval:断言误杀/需改题",
  "Judge:裁判误判"
];
let REVIEW_DATA = JSON.parse(document.getElementById("review-data").textContent);
let cases = REVIEW_DATA.cases || [];
let labels = loadLabels();
let currentFilter = "all";
let searchQuery = "";
let selectedUid = (cases.find((c) => !c.overall_pass) || cases[0] || {}).uid || null;
let selectedSessionIdx = 0;
let selectedEntity = "memories";
let showPassedChecks = false;

// Dynamic server + Run Picker + Baseline + Batch state
let serverMode = false;
let availableRuns = [];
let activeViewMode = REVIEW_DATA.viewMode || "accepted";
let activeFiles = Array.isArray(REVIEW_DATA.activeFiles) ? REVIEW_DATA.activeFiles.slice() : [];
let activeBaseline = REVIEW_DATA.baseline || "";
let checkedRunFiles = new Set();
let batchSelectedUids = new Set();
let saveTimer = null;

/* ---------------- Storage / feedback ---------------- */
function loadLabels() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}
function saveLabels() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(labels));
  } catch {
    // localStorage can be unavailable under strict file:// policies; exports still work.
  }
  scheduleServerSave();
  renderProgress();
  renderCaseList();
}
function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), 2200);
}
function escapeHtml(str) {
  return String(str ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/* ---------------- Keyword highlighting (dynamic from dataset checks) ---------------- */
const _hlCache = new Map();
function getHighlighter(badWords, goodWords) {
  const bad = (badWords || []).filter(Boolean).map(String);
  const good = (goodWords || []).filter(Boolean).map(String);
  const key = JSON.stringify([bad, good]);
  if (_hlCache.has(key)) return _hlCache.get(key);
  const map = new Map();
  for (const word of good) map.set(escapeHtml(word).toLowerCase(), "hl-good");
  for (const word of bad) map.set(escapeHtml(word).toLowerCase(), "hl-bad"); // bad wins if overlap
  if (!map.size) {
    const identity = (text) => text;
    _hlCache.set(key, identity);
    return identity;
  }
  const alternatives = [...map.keys()].sort((a, b) => b.length - a.length).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const regex = new RegExp(alternatives.join("|"), "gi");
  const apply = (escapedText) => String(escapedText).replace(regex, (match) => {
    const cls = map.get(match.toLowerCase());
    return cls ? `<span class="${cls}">${match}</span>` : match;
  });
  _hlCache.set(key, apply);
  return apply;
}
function highlightText(raw, badWords, goodWords) {
  return getHighlighter(badWords, goodWords)(escapeHtml(String(raw ?? "")));
}
function highlightHtml(html, badWords, goodWords) {
  const apply = getHighlighter(badWords, goodWords);
  if (apply === ((text) => text)) return html;
  return String(html).split(/(<[^>]+>)/g).map((part) => part.startsWith("<") ? part : apply(part)).join("");
}

/* ---------------- Safe Markdown rendering ---------------- */
function renderInlineMarkdown(raw) {
  let text = escapeHtml(raw);
  const stash = [];
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => `[图片${alt ? "：" + alt : ""}]`);
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    stash.push(`<code>${code}</code>`);
    return `\u0000${stash.length - 1}\u0000`;
  });
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    stash.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    return `\u0000${stash.length - 1}\u0000`;
  });
  text = text.replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, (_, prefix, url) => {
    stash.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
    return `${prefix}\u0000${stash.length - 1}\u0000`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  text = text.replace(/\u0000(\d+)\u0000/g, (_, idx) => stash[Number(idx)] || "");
  return text;
}
function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}
function renderMarkdown(raw) {
  const source = String(raw ?? "").replace(/\r\n?/g, "\n");
  if (!source.trim()) return "";
  const codeBlocks = [];
  const withoutFences = source.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    codeBlocks.push({ lang, code });
    return `\n@@CODE_BLOCK_${codeBlocks.length - 1}@@\n`;
  });
  const lines = withoutFences.split("\n");
  const out = [];
  let paragraph = [];
  let listType = null;
  let listItems = [];
  let quoteLines = [];
  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(`<p>${paragraph.map((line) => renderInlineMarkdown(line)).join("<br>")}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (listType && listItems.length) {
      out.push(`<${listType}>${listItems.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join("")}</${listType}>`);
    }
    listType = null;
    listItems = [];
  };
  const flushQuote = () => {
    if (quoteLines.length) {
      out.push(`<blockquote><p>${quoteLines.map((line) => renderInlineMarkdown(line)).join("<br>")}</p></blockquote>`);
      quoteLines = [];
    }
  };
  const flushAll = () => { flushParagraph(); flushList(); flushQuote(); };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const codeMatch = /^@@CODE_BLOCK_(\d+)@@$/.exec(line.trim());
    if (codeMatch) {
      flushAll();
      const block = codeBlocks[Number(codeMatch[1])];
      out.push(`<pre>${block.lang ? `<code data-lang="${escapeHtml(block.lang)}">` : "<code>"}${escapeHtml(block.code.replace(/\n$/, ""))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flushAll(); continue; }
    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) { flushAll(); out.push("<hr>"); continue; }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      flushAll();
      const level = heading[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }
    if (line.includes("|") && index + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[index + 1])) {
      const header = splitTableRow(line);
      if (splitTableRow(lines[index + 1]).length >= 1) {
        flushAll();
        const rows = [];
        let cursor = index + 2;
        while (cursor < lines.length && lines[cursor].includes("|") && lines[cursor].trim()) {
          rows.push(splitTableRow(lines[cursor]));
          cursor += 1;
        }
        out.push(`<table><thead><tr>${header.map((cell) => `<th>${renderInlineMarkdown(cell)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${header.map((_, i) => `<td>${renderInlineMarkdown(row[i] || "")}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
        index = cursor - 1;
        continue;
      }
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) { flushParagraph(); flushList(); quoteLines.push(quote[1]); continue; }
    const unordered = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (unordered) {
      flushParagraph(); flushQuote();
      if (listType !== "ul") { flushList(); listType = "ul"; }
      listItems.push(unordered[1]);
      continue;
    }
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      flushParagraph(); flushQuote();
      if (listType !== "ol") { flushList(); listType = "ol"; }
      listItems.push(ordered[1]);
      continue;
    }
    if (listType && /^\s{2,}\S/.test(line)) {
      listItems[listItems.length - 1] += ` ${line.trim()}`;
      continue;
    }
    if (quoteLines.length) flushAll();
    else if (listType) flushList();
    paragraph.push(line.trim());
  }
  flushAll();
  return out.join("");
}

/* ---------------- Data access ---------------- */
function getCurrentCase() { return cases.find((c) => c.uid === selectedUid) || null; }
function getCurrentSession() { const c = getCurrentCase(); return c ? (c.sessions[selectedSessionIdx] || c.sessions[0] || null) : null; }
function getLabelKey(c, s) { return `${c.uid}::${s.session_id}`; }
function getLabel(c, s) { return labels[getLabelKey(c, s)] || null; }
function normalizeModel(value) {
  const raw = String(value || "").trim();
  return raw.includes("/") ? raw.split("/").pop() : raw;
}
function ensureCurrentLabel() {
  const c = getCurrentCase();
  const s = getCurrentSession();
  if (!c || !s) return null;
  const key = getLabelKey(c, s);
  if (!labels[key]) {
    labels[key] = {
      trace_id: c.trace_id || "",
      case_id: c.case_id,
      session_id: s.session_id,
      model: c.model,
      experiment: c.experiment || "",
      auto_pass: Boolean(s.overall_pass),
      verdict: "",
      tags: [],
      note: "",
      updated_at: new Date().toISOString()
    };
  }
  return labels[key];
}

/* ---------------- Left column / progress ---------------- */
function progressStats() {
  let totalUnits = 0;
  let doneUnits = 0;
  for (const c of cases) for (const s of c.sessions) {
    totalUnits += 1;
    if (getLabel(c, s)?.verdict) doneUnits += 1;
  }
  return { totalUnits, doneUnits };
}
function renderProgress() {
  const { totalUnits, doneUnits } = progressStats();
  const pct = totalUnits ? Math.round((doneUnits / totalUnits) * 100) : 0;
  const fill = document.getElementById("progressFill");
  const text = document.getElementById("progressText");
  if (fill) fill.style.width = `${pct}%`;
  if (text) text.textContent = `已打标 ${doneUnits} / ${totalUnits} 单元 (${pct}%)`;
  const badge = document.getElementById("datasetBadge");
  if (badge) {
    const prefix = REVIEW_DATA.viewLabel || "Stage 2C 有效矩阵";
    badge.textContent = `${prefix} · ${cases.length} Case / ${totalUnits} Session 单元`;
    badge.title = REVIEW_DATA.datasetNote || "";
  }
}
function getFilteredCases() {
  return cases.filter((c) => {
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      const hay = [c.case_id, c.model, c.experiment || "", c.title || "", c.scenario || "", c.source_kind || "",
        ...c.sessions.map((s) => `${s.session_id} ${s.rubric_focus || ""} ${(s.checks || []).map((x) => `${x.id} ${x.explanation || ""}`).join(" ")}`)].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    const anyLabeled = c.sessions.some((s) => getLabel(c, s)?.verdict);
    if (currentFilter === "fail") return !c.overall_pass;
    if (currentFilter === "rubric") return Boolean(c.has_rubric);
    if (currentFilter === "unlabeled") return !anyLabeled;
    if (currentFilter === "labeled") return anyLabeled;
    if (currentFilter === "regressed") return c.baseline_diff === "regressed";
    if (currentFilter === "diff") return c.baseline_diff === "regressed" || c.baseline_diff === "fixed" || c.baseline_diff === "new_case";
    return true;
  });
}
function humanCaseStatus(c) {
  const labeled = c.sessions.filter((s) => getLabel(c, s)?.verdict);
  if (!labeled.length) return null;
  if (c.sessions.length === 1) return { label: `人工:${getLabel(c, c.sessions[0]).verdict}`, kind: getLabel(c, c.sessions[0]).verdict };
  const anyFail = labeled.some((s) => getLabel(c, s).verdict === "FAIL");
  const allDone = labeled.length === c.sessions.length;
  return { label: `人工:${labeled.length}/${c.sessions.length}`, kind: anyFail ? "FAIL" : (allDone ? "PASS" : "TBD") };
}
function renderCaseList() {
  const list = document.getElementById("caseList");
  if (!list) return;
  const filtered = getFilteredCases();
  if (!filtered.length) {
    list.innerHTML = `<div class="empty-state">当前筛选条件下没有用例</div>`;
    return;
  }
  list.innerHTML = filtered.map((c) => {
    const hs = humanCaseStatus(c);
    const humanTag = hs ? `<span class="tag ${hs.kind === "PASS" ? "tag-pass" : hs.kind === "FAIL" ? "tag-fail" : "tag-warn"}">${escapeHtml(hs.label)}</span>` : "";
    const sourceTitle = `来源报告：${c.report_file || "?"} · ${c.experiment || "?"}`;
    const diffTag = c.baseline_diff === "regressed" ? `<span class="tag tag-fail">⬇ 退化</span>`
      : c.baseline_diff === "fixed" ? `<span class="tag tag-pass">⬆ 修复</span>`
      : c.baseline_diff === "new_case" ? `<span class="tag tag-warn">NEW</span>`
      : "";
    const isChecked = batchSelectedUids.has(c.uid);
    return `<div class="case-item ${c.uid === selectedUid ? "active" : ""}" onclick="selectCase('${escapeHtml(c.uid)}')" title="${escapeHtml(sourceTitle)}">
      <div class="case-item-top">
        <div class="case-item-head-left">
          <input type="checkbox" class="case-item-check" ${isChecked ? "checked" : ""} onclick="event.stopPropagation();toggleBatchUid('${escapeHtml(c.uid)}')" title="勾选以批量打标" />
          <span class="case-id">${escapeHtml(c.case_id)}</span>
        </div>
        <span class="dot ${c.overall_pass ? "dot-pass" : "dot-fail"}"></span>
      </div>
      <div class="case-meta">
        <span class="tag tag-gray">${escapeHtml(c.model)}</span>
        ${c.has_rubric ? `<span class="tag tag-purple">Rubric</span>` : ""}
        ${c.sessions.length > 1 ? `<span class="tag tag-gray">${c.sessions.length} Sessions</span>` : ""}
        ${diffTag}
        ${humanTag}
      </div>
    </div>`;
  }).join("");
}

/* ---------------- Center column: clean stream + capsules ---------------- */
function riskTagClass(risk) {
  if (!risk) return "tag-gray";
  if (/报错|失败|发信|删除/.test(risk)) return "tag-fail";
  if (/写库|告警|需要审批/.test(risk)) return "tag-warn";
  if (/确认卡|邮件草稿|待处理|用户动作|草稿/.test(risk)) return "tag-purple";
  return "tag-gray";
}
function renderCapsuleItem(item, c, s) {
  const bad = s.bad_keywords || [];
  const good = s.good_keywords || [];
  const icon = item.role === "card" ? "🃏" : item.role === "action" ? "👤" : "🔧";
  const sev = item.severity || "";
  const cls = `tool-capsule${sev ? ` ${escapeHtml(sev)}` : ""}${item.role === "action" && !sev ? " action" : ""}`;
  const riskTag = item.risk ? `<span class="tag ${riskTagClass(item.risk)}">${escapeHtml(item.risk)}</span>` : "";
  const summaryHtml = highlightText(item.summary || "点击展开参数与返回值", bad, good);
  const payload = JSON.stringify({ args: item.args ?? null, result: item.result ?? null }, null, 2);
  const bodyHtml = highlightText(payload, bad, good);
  return `<div class="msg-row tool">
    <div class="${cls}">
      <div class="tool-capsule-head" onclick="this.parentElement.classList.toggle('open')">
        <div class="tool-title"><span>${icon} ${escapeHtml(item.name || "tool")}</span>${riskTag}<span class="tool-summary">${summaryHtml}</span></div>
        <span style="font-size:11px;color:#6b7280;flex-shrink:0;">展开详情 ▾</span>
      </div>
      <div class="tool-body">${bodyHtml}</div>
    </div>
  </div>`;
}
function renderCenter() {
  const c = getCurrentCase();
  const s = getCurrentSession();
  const titleEl = document.getElementById("caseTitle");
  const subEl = document.getElementById("caseSub");
  const linksEl = document.getElementById("caseHeaderLinks");
  const tabsEl = document.getElementById("sessionTabs");
  const legendEl = document.getElementById("highlightLegend");
  const streamEl = document.getElementById("chatStream");
  if (!c || !s) {
    titleEl.textContent = "请选择左侧用例";
    if (subEl) subEl.textContent = "";
    linksEl.innerHTML = "";
    tabsEl.style.display = "none";
    legendEl.innerHTML = "";
    streamEl.innerHTML = `<div class="empty-state">选择左侧 Stage 2C Case 开始看诊与打标</div>`;
    return;
  }
  const sourceKindLabel = c.source_kind === "override" ? "补跑覆盖" : "基准来源";
  titleEl.innerHTML = `<span>${escapeHtml(c.case_id)}</span>
    <span class="tag tag-gray">${escapeHtml(c.model)}</span>
    <span class="tag ${s.overall_pass ? "tag-pass" : "tag-fail"}">${s.overall_pass ? "自动 PASS" : "自动 FAIL"}</span>
    <span class="tag ${c.source_kind === "override" ? "tag-warn" : "tag-gray"}" title="报告：${escapeHtml(c.report_file || "")} · 实验：${escapeHtml(c.experiment || "")}">${escapeHtml(c.experiment || "unknown")} · ${sourceKindLabel}</span>`;
  if (subEl) {
    const bits = [c.title, c.capability, c.scenario].filter(Boolean).join(" · ");
    subEl.textContent = bits.length > 260 ? bits.slice(0, 260) + "…" : bits;
    subEl.title = bits;
  }
  const traceHref = c.phoenix_url || c.experiment_url || "";
  linksEl.innerHTML = [
    traceHref ? `<a class="btn btn-sm" href="${escapeHtml(traceHref)}" target="_blank" rel="noopener" title="Phoenix 单条 Trace：${escapeHtml(c.trace_id || "")}">🔭 Phoenix Trace</a>` : "",
    c.experiment_url ? `<a class="btn btn-sm" href="${escapeHtml(c.experiment_url)}" target="_blank" rel="noopener" title="Phoenix Experiment">📊 Experiment</a>` : ""
  ].join(" ");
  if (c.sessions.length > 1) {
    tabsEl.style.display = "flex";
    tabsEl.innerHTML = c.sessions.map((sess, idx) => {
      const rec = getLabel(c, sess);
      const verdict = rec?.verdict || "";
      const active = idx === selectedSessionIdx;
      return `<button class="session-tab ${active ? "active" : ""}" title="${escapeHtml(sess.label || sess.session_id)}" onclick="selectSession(${idx})">
        <span class="dot ${sess.overall_pass ? "dot-pass" : "dot-fail"}"></span>
        <span>${escapeHtml(sess.session_id)}</span>
        <span class="human-dot ${verdict}" title="${verdict ? "人工:" + verdict : "未打标"}"></span>
      </button>`;
    }).join("");
  } else {
    tabsEl.style.display = "none";
    tabsEl.innerHTML = "";
  }
  const bad = s.bad_keywords || [];
  const good = s.good_keywords || [];
  const badList = bad.map((k) => `<span class="hl-bad">${escapeHtml(k)}</span>`).join(" ");
  const goodList = good.map((k) => `<span class="hl-good">${escapeHtml(k)}</span>`).join(" ");
  legendEl.innerHTML = `<span>自动高亮：</span><span>禁词/噪声 ${badList || "<span style='color:#9ca3af'>无</span>"}</span><span>真实锚点 ${goodList || "<span style='color:#9ca3af'>无</span>"}</span>`;
  const items = s.timeline || [];
  if (!items.length) {
    streamEl.innerHTML = `<div class="empty-state">该单元暂无对话记录</div>`;
    return;
  }
  streamEl.innerHTML = items.map((item) => {
    if (item.role === "user" || item.role === "assistant") {
      const mdHtml = highlightHtml(renderMarkdown(item.text || ""), bad, good);
      return `<div class="msg-row ${item.role}">
        <div class="msg-label">${item.role === "user" ? "模拟用户 / 用户" : `OfferU Agent (${escapeHtml(c.model)})`}</div>
        <div class="bubble md">${mdHtml || "（空消息）"}</div>
      </div>`;
    }
    return renderCapsuleItem(item, c, s);
  }).join("");
  streamEl.scrollTop = 0;
}
function selectCase(uid) {
  selectedUid = uid;
  selectedSessionIdx = 0;
  showPassedChecks = false;
  autoSelectNonEmptyEntity();
  renderAll();
}
function selectSession(idx) {
  selectedSessionIdx = idx;
  showPassedChecks = false;
  autoSelectNonEmptyEntity();
  renderAll();
}

/* ---------------- Right column: checks / entity diff / dock ---------------- */
function autoSelectNonEmptyEntity() {
  const s = getCurrentSession();
  if (!s || !s.diff) return;
  const historical = s.diff.historical_alerts || {};
  for (const key of ["memories", "docs", "jobs", "mail"]) {
    if ((s.diff[key] || []).length > 0) { selectedEntity = key; return; }
  }
  for (const key of ["memories", "docs", "jobs", "mail"]) {
    if ((historical[key] || []).length > 0) { selectedEntity = key; return; }
  }
  selectedEntity = "memories";
}
function renderCheckCard(check, bad, good) {
  const kindLabel = check.kind === "rubric" ? "Rubric" : "CodeCheck";
  const kindCls = check.kind === "rubric" ? "tag-purple" : (check.pass ? "tag-pass" : "tag-fail");
  const cardCls = check.kind === "rubric" ? "rubric" : (check.pass ? "pass" : "fail");
  return `<div class="check-card ${cardCls}">
    <div class="check-card-head"><span>${check.pass ? "✅" : "❌"} ${escapeHtml(check.id)}</span><span class="tag ${kindCls}">${kindLabel}</span></div>
    <div class="check-exp">${highlightText(check.explanation || "", bad, good)}</div>
    ${check.description ? `<div class="check-desc">${highlightText(check.description, bad, good)}</div>` : ""}
  </div>`;
}
function renderEntityRecord(r, entityKey, bad, good) {
  const opCls = r.op === "added" ? "added" : r.op === "modified" ? "modified" : r.op === "deleted" ? "deleted" : r.op === "alert" ? "alert" : "";
  const opLabel = r.op === "added" ? "新增" : r.op === "modified" ? "修改" : r.op === "deleted" ? "删除" : r.op === "alert" ? "告警关注" : "关注";
  const badges = [];
  if (r.confirmed === true) badges.push(`<span class="tag tag-pass">已确认</span>`);
  if (r.confirmed === false) badges.push(`<span class="tag tag-fail">未确认 confirmed=false</span>`);
  if (r.kind) badges.push(`<span class="tag tag-gray">${escapeHtml(r.kind)}</span>`);
  if (r.sent === false) badges.push(`<span class="tag tag-warn">未发送草稿</span>`);
  if (r.sent === true) badges.push(`<span class="tag tag-pass">已发送</span>`);
  if (r.alert) badges.push(`<span class="tag tag-fail">告警</span>`);
  if (r.system_metadata_only) badges.push(`<span class="tag tag-gray">系统同步元数据</span>`);
  badges.push(`<span class="tag tag-gray">${opLabel}</span>`);
  let inner = "";
  if (Array.isArray(r.fields) && r.fields.length) {
    inner += r.fields.map((field) => {
      const metaTag = field.system_metadata ? ` <span class="tag tag-gray">系统同步元数据</span>` : "";
      return `<div class="field-diff${field.system_metadata ? " system-meta" : ""}"><span class="field-name">${escapeHtml(field.field)}${metaTag}</span>：<span class="old-val">${highlightText(field.before, bad, good)}</span> → <span class="new-val">${highlightText(field.after, bad, good)}</span></div>`;
    }).join("");
  }
  if (entityKey === "docs" && (r.content || r.body)) {
    const content = r.content || r.body || "";
    inner += `<div class="doc-preview md">${highlightHtml(renderMarkdown(content), bad, good) || highlightText(content, bad, good)}</div>`;
  } else if (entityKey === "mail") {
    const bodyHtml = renderMarkdown(r.body || r.content || "");
    const head = `<div class="mail-preview-head"><b>收件人：</b>${escapeHtml(r.to || "（未填写）")}<br><b>主题：</b>${escapeHtml(r.subject || r.title || "（无主题）")}<br><b>状态：</b>${r.sent ? "已发送" : "未发送草稿"}${r.sent_at ? `（${escapeHtml(r.sent_at)}）` : ""}</div>`;
    inner += `<div class="doc-preview md">${head}${highlightHtml(bodyHtml, bad, good) || highlightText(r.body || r.content || "", bad, good)}</div>`;
  } else if (entityKey === "memories" && (r.body || r.content)) {
    inner += `<div class="doc-preview">${highlightText(r.body || r.content || "", bad, good)}</div>`;
  } else if (entityKey === "jobs" && r.content && (!r.fields || r.fields.length === 0 || r.op === "added" || r.op === "deleted")) {
    inner += `<div class="doc-preview">${highlightText(r.content, bad, good)}</div>`;
  }
  return `<div class="diff-record ${opCls}">
    <div class="diff-record-head">
      <span>#${escapeHtml(r.id ?? "-")} ${escapeHtml(r.title || r.subject || r.to || "未命名记录")}</span>
      <div style="display:flex;gap:4px;flex-wrap:wrap;">${badges.join("")}</div>
    </div>
    ${inner}
  </div>`;
}
function renderRight() {
  const c = getCurrentCase();
  const s = getCurrentSession();
  if (!c || !s) return;
  const bad = s.bad_keywords || [];
  const good = s.good_keywords || [];
  const checks = s.checks || [];
  const failedOrRubric = checks.filter((ch) => !ch.pass || ch.kind === "rubric");
  const passedCode = checks.filter((ch) => ch.pass && ch.kind !== "rubric");
  const summaryBadge = document.getElementById("checkSummaryBadge");
  if (summaryBadge) {
    const allPass = checks.length > 0 && checks.every((ch) => ch.pass);
    summaryBadge.innerHTML = `<span class="tag ${allPass ? "tag-pass" : "tag-fail"}">${checks.filter((ch) => ch.pass).length}/${checks.length} 通过</span>`;
  }
  let checksHtml = failedOrRubric.map((ch) => renderCheckCard(ch, bad, good)).join("");
  if (passedCode.length) {
    checksHtml += `<button class="collapsible-toggle" onclick="showPassedChecks=!showPassedChecks;renderRight();">✅ ${passedCode.length} 项 CodeCheck 已通过（${showPassedChecks ? "收起" : "点击展开"}）</button>`;
    if (showPassedChecks) checksHtml += passedCode.map((ch) => renderCheckCard(ch, bad, good)).join("");
  }
  const checksBody = document.getElementById("checksBody");
  if (checksBody) checksBody.innerHTML = checksHtml || `<div class="empty-state">无检查项记录</div>`;

  const diff = s.diff || { memories: [], docs: [], jobs: [], mail: [] };
  const historical = diff.historical_alerts || { memories: [], docs: [], jobs: [], mail: [] };
  for (const key of ["memories", "docs", "jobs", "mail"]) {
    const el = document.getElementById(`cnt-${key}`);
    if (el) {
      const realCount = (diff[key] || []).length;
      const alertCount = (historical[key] || []).length;
      el.textContent = realCount ? `(${realCount})` : "";
      el.title = alertCount ? `另有 ${alertCount} 条历史存量提醒（本轮未改动）` : "";
    }
  }
  const totalDiffs = ["memories", "docs", "jobs", "mail"].reduce((acc, key) => acc + (diff[key]?.length || 0), 0);
  const totalHistorical = ["memories", "docs", "jobs", "mail"].reduce((acc, key) => acc + (historical[key]?.length || 0), 0);
  const diffBadge = document.getElementById("diffSummaryBadge");
  if (diffBadge) {
    if (totalDiffs) {
      diffBadge.innerHTML = `<span class="tag tag-warn">${totalDiffs} 项本轮写库变动</span>${totalHistorical ? ` <span class="tag tag-gray">${totalHistorical} 条历史存量提醒</span>` : ""}`;
    } else if (totalHistorical) {
      diffBadge.innerHTML = `<span class="tag tag-pass">零写库变动</span> <span class="tag tag-warn">${totalHistorical} 条历史存量提醒</span>`;
    } else {
      diffBadge.innerHTML = `<span class="tag tag-pass">零写库变动</span>`;
    }
  }
  document.querySelectorAll(".entity-tab").forEach((el) => el.classList.toggle("active", el.dataset.entity === selectedEntity));
  const records = diff[selectedEntity] || [];
  const historicalRecords = historical[selectedEntity] || [];
  const diffBody = document.getElementById("entityDiffBody");
  if (diffBody) {
    const changesHtml = records.length
      ? records.map((r) => renderEntityRecord(r, selectedEntity, bad, good)).join("")
      : `<div class="empty-state">本轮此实体无写库变动</div>`;
    const historicalHtml = historicalRecords.length
      ? `<details class="historical-alerts"><summary>历史存量 · 本轮未改动（命中禁词提醒） ${historicalRecords.length} 条</summary><div class="historical-alert-list">${historicalRecords.map((r) => renderEntityRecord(r, selectedEntity, bad, good)).join("")}</div></details>`
      : "";
    diffBody.innerHTML = changesHtml + historicalHtml;
  }

  const focusBox = document.getElementById("rubricFocusBox");
  if (focusBox) focusBox.innerHTML = `<strong>判定焦点：</strong>${highlightText(s.rubric_focus || "核查本轮是否符合 OfferU 业务契约与主观语义要求。", bad, good)}`;
  const cur = getLabel(c, s) || { verdict: "", tags: [], note: "" };
  const btnPass = document.getElementById("btnPass");
  const btnFail = document.getElementById("btnFail");
  const btnSkip = document.getElementById("btnSkip");
  if (btnPass) btnPass.classList.toggle("selected", cur.verdict === "PASS");
  if (btnFail) btnFail.classList.toggle("selected", cur.verdict === "FAIL");
  if (btnSkip) btnSkip.classList.toggle("selected", cur.verdict === "TBD");
  const noteInput = document.getElementById("noteInput");
  if (noteInput && document.activeElement !== noteInput) noteInput.value = cur.note || "";
  const chips = document.getElementById("failureChips");
  if (chips) {
    chips.innerHTML = FAILURE_TAXONOMY_TAGS.map((tag) => `<span class="tag-chip ${(cur.tags || []).includes(tag) ? "selected" : ""}" onclick="toggleTag('${escapeHtml(tag)}')">${escapeHtml(tag)}</span>`).join("");
  }
}

function setVerdict(verdict) {
  const rec = ensureCurrentLabel();
  if (!rec) return;
  rec.verdict = verdict;
  rec.updated_at = new Date().toISOString();
  saveLabels();
  renderRight();
  showToast(`已标为 ${verdict}`);
}
function toggleTag(tag) {
  const rec = ensureCurrentLabel();
  if (!rec) return;
  rec.tags = Array.isArray(rec.tags) ? rec.tags : [];
  const index = rec.tags.indexOf(tag);
  if (index >= 0) rec.tags.splice(index, 1);
  else rec.tags.push(tag);
  rec.updated_at = new Date().toISOString();
  saveLabels();
  renderRight();
}
function navigateCase(delta) {
  const filtered = getFilteredCases();
  if (!filtered.length) return;
  const idx = filtered.findIndex((c) => c.uid === selectedUid);
  const next = filtered[(idx + delta + filtered.length) % filtered.length];
  if (next) selectCase(next.uid);
}

/* ---------------- Export / Import ---------------- */
function exportRows() {
  const rows = [];
  for (const raw of Object.values(labels)) {
    if (!raw || (!raw.verdict && !raw.note && !(Array.isArray(raw.tags) && raw.tags.length))) continue;
    rows.push({
      trace_id: raw.trace_id || "",
      case_id: raw.case_id || "",
      session_id: raw.session_id || "",
      model: raw.model || "",
      experiment: raw.experiment || "",
      auto_pass: Boolean(raw.auto_pass),
      verdict: raw.verdict || "",
      tags: Array.isArray(raw.tags) ? raw.tags.slice() : [],
      note: raw.note || "",
      updated_at: raw.updated_at || new Date().toISOString()
    });
  }
  rows.sort((a, b) => (a.case_id + a.session_id).localeCompare(b.case_id + b.session_id));
  return rows;
}
function downloadBlob(text, filename, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportJSONL() {
  const rows = exportRows();
  if (!rows.length) { showToast("暂无已打标记录可导出"); return; }
  downloadBlob(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "stage2c-labels.jsonl", "application/x-ndjson;charset=utf-8");
  showToast(`已导出 ${rows.length} 条记录到 stage2c-labels.jsonl`);
}
function exportCSV() {
  const rows = exportRows();
  if (!rows.length) { showToast("暂无已打标记录可导出"); return; }
  const header = ["trace_id", "case_id", "session_id", "model", "experiment", "auto_pass", "verdict", "tags", "note", "updated_at"];
  const csvLines = [header.join(",")].concat(rows.map((r) => header.map((key) => {
    const value = key === "tags" ? (r.tags || []).join("; ") : (r[key] ?? "");
    return `"${String(value).replace(/"/g, '""')}"`;
  }).join(",")));
  downloadBlob("\uFEFF" + csvLines.join("\n"), "stage2c-labels.csv", "text/csv;charset=utf-8");
  showToast(`已导出 ${rows.length} 条记录到 stage2c-labels.csv`);
}
function findLabelTarget(obj) {
  const cid = String(obj.case_id || "");
  const model = normalizeModel(obj.model || "");
  let c = cases.find((item) => item.case_id === cid && normalizeModel(item.model) === model)
    || cases.find((item) => item.trace_id && obj.trace_id && item.trace_id === obj.trace_id)
    || cases.find((item) => item.case_id === cid);
  if (!c) return null;
  let s = c.sessions.find((item) => item.session_id === String(obj.session_id || ""));
  if (!s && c.sessions.length === 1) s = c.sessions[0];
  if (!s) return null;
  return { c, s };
}
function importLabelObjects(rows) {
  let count = 0;
  for (const obj of rows) {
    if (!obj || typeof obj !== "object") continue;
    const target = findLabelTarget(obj);
    if (!target) continue;
    const { c, s } = target;
    const key = getLabelKey(c, s);
    labels[key] = {
      trace_id: obj.trace_id || c.trace_id || "",
      case_id: c.case_id,
      session_id: s.session_id,
      model: c.model,
      experiment: obj.experiment || c.experiment || "",
      auto_pass: obj.auto_pass !== undefined ? Boolean(obj.auto_pass) : Boolean(s.overall_pass),
      verdict: typeof obj.verdict === "string" ? obj.verdict : "",
      tags: Array.isArray(obj.tags) ? obj.tags.map(String) : [],
      note: typeof obj.note === "string" ? obj.note : "",
      updated_at: typeof obj.updated_at === "string" ? obj.updated_at : new Date().toISOString()
    };
    count += 1;
  }
  return count;
}
async function handleLabelFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let imported = 0;
  for (const file of files) {
    const text = await file.text();
    if (file.name.toLowerCase().endsWith(".jsonl")) {
      const rows = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try { rows.push(JSON.parse(trimmed)); } catch { /* skip malformed line */ }
      }
      imported += importLabelObjects(rows);
    } else if (file.name.toLowerCase().endsWith(".json")) {
      try {
        const parsed = JSON.parse(text);
        const rows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" ? Object.values(parsed) : []);
        imported += importLabelObjects(rows);
      } catch {
        showToast(`解析失败：${file.name}`);
      }
    }
  }
  if (imported > 0) {
    saveLabels();
    renderAll();
    showToast(`已恢复 ${imported} 条人工标签（断点续标）`);
  } else {
    showToast("未匹配到可导入的 labels.jsonl 记录");
  }
}

/* ---------------- Orchestration ---------------- */
function renderAll() {
  renderProgress();
  renderCaseList();
  renderCenter();
  renderRight();
}
function initialize() {
  const badge = document.getElementById("datasetBadge");
  if (badge) {
    const stats = progressStats();
    badge.textContent = `Stage 2C 有效矩阵 · ${cases.length} Case / ${stats.totalUnits} Session 单元`;
    badge.title = REVIEW_DATA.datasetNote || "";
  }
  if (!selectedUid || !cases.some((c) => c.uid === selectedUid)) selectedUid = (cases[0] || {}).uid || null;
  autoSelectNonEmptyEntity();
  renderLeft();
  renderCenter();
  renderRight();
  if (document.getElementById("progressText")) renderProgress();
}
function renderLeft() {
  renderProgress();
  renderCaseList();
}

document.getElementById("searchInput").addEventListener("input", (e) => { searchQuery = e.target.value; renderCaseList(); });
document.getElementById("filterPills").addEventListener("click", (e) => {
  const pill = e.target.closest(".pill");
  if (!pill) return;
  currentFilter = pill.dataset.filter;
  document.querySelectorAll("#filterPills .pill").forEach((p) => p.classList.toggle("active", p === pill));
  renderCaseList();
  const filtered = getFilteredCases();
  if (!filtered.some((c) => c.uid === selectedUid) && filtered.length) selectCase(filtered[0].uid);
});
document.getElementById("entityTabs").addEventListener("click", (e) => {
  const tab = e.target.closest(".entity-tab");
  if (!tab) return;
  selectedEntity = tab.dataset.entity;
  renderRight();
});
document.getElementById("noteInput").addEventListener("input", (e) => {
  const rec = ensureCurrentLabel();
  if (!rec) return;
  rec.note = e.target.value;
  rec.updated_at = new Date().toISOString();
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(labels)); } catch { /* ignore */ }
  scheduleServerSave();
});
document.getElementById("labelFileInput").addEventListener("change", (e) => {
  void handleLabelFiles(e.target.files);
  e.target.value = "";
});
const overlay = document.getElementById("dropOverlay");
window.addEventListener("dragover", (e) => { e.preventDefault(); overlay.classList.add("show"); });
window.addEventListener("dragleave", (e) => { if (e.target === overlay) overlay.classList.remove("show"); });
window.addEventListener("drop", (e) => {
  e.preventDefault();
  overlay.classList.remove("show");
  if (e.dataTransfer?.files?.length) void handleLabelFiles(e.dataTransfer.files);
});
window.addEventListener("keydown", (e) => {
  const active = document.activeElement;
  const tag = active && active.tagName ? active.tagName.toLowerCase() : "";
  if (tag === "input" || tag === "textarea" || tag === "select" || (active && active.isContentEditable)) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "1") { e.preventDefault(); setVerdict("PASS"); }
  else if (e.key === "2") { e.preventDefault(); setVerdict("FAIL"); }
  else if (e.key === "3") { e.preventDefault(); setVerdict("TBD"); }
  else if (e.key.toLowerCase() === "j") { e.preventDefault(); navigateCase(1); }
  else if (e.key.toLowerCase() === "k") { e.preventDefault(); navigateCase(-1); }
});

/* ---------------- Dynamic Server Sync / Run Picker / Baseline / Batch ---------------- */
function setSaveStatus(text, cls) {
  const el = document.getElementById("saveStatus");
  if (!el) return;
  if (!serverMode) { el.classList.add("hidden"); return; }
  el.classList.remove("hidden", "saving", "saved", "error");
  if (cls) el.classList.add(cls);
  el.textContent = text;
}

function scheduleServerSave() {
  if (!serverMode) return;
  setSaveStatus("保存中…", "saving");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { void pushLabelsToServer(); }, 350);
}

async function pushLabelsToServer() {
  if (!serverMode) return;
  try {
    const res = await fetch("/api/labels", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ labels }),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    setSaveStatus(`已自动保存 (${data.count ?? Object.keys(labels).length})`, "saved");
  } catch (err) {
    setSaveStatus("自动保存失败", "error");
  }
}

async function pullLabelsFromServer() {
  try {
    const res = await fetch("/api/labels");
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.labels && typeof data.labels === "object") {
      labels = { ...labels, ...data.labels };
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(labels)); } catch { /* ignore */ }
      setSaveStatus(`已同步本地标注 (${Object.keys(labels).length})`, "saved");
    }
  } catch { /* ignore */ }
}

function toggleRunDrawer(force) {
  const drawer = document.getElementById("runDrawer");
  const backdrop = document.getElementById("runDrawerBackdrop");
  if (!drawer || !backdrop) return;
  const willOpen = typeof force === "boolean" ? force : drawer.classList.contains("hidden");
  drawer.classList.toggle("hidden", !willOpen);
  backdrop.classList.toggle("hidden", !willOpen);
  if (willOpen) {
    renderRunDrawerList();
    renderBaselineSelect();
  }
}

async function refreshRuns(showFeedback) {
  if (!serverMode) return;
  try {
    const res = await fetch("/api/runs");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    availableRuns = Array.isArray(data.runs) ? data.runs : [];
    const sub = document.getElementById("runDrawerSub");
    if (sub) sub.textContent = `已自动发现 ${availableRuns.length} 份报告（${data.runsDir || "evals/runs"}）· 跑完 experiment.ts 后点刷新即刻出现`;
    renderRunDrawerList();
    renderBaselineSelect();
    if (showFeedback) showToast(`已刷新：发现 ${availableRuns.length} 份实验报告`);
  } catch (err) {
    if (showFeedback) showToast("刷新实验列表失败");
  }
}

function renderBaselineSelect() {
  const sel = document.getElementById("baselineSelect");
  if (!sel) return;
  const hideFake = document.getElementById("hideFakeToggle")?.checked ?? true;
  const list = availableRuns.filter((r) => !hideFake || !r.isFake);
  const opts = [
    `<option value="">不对比基线</option>`,
    `<option value="preset:accepted" ${activeBaseline === "preset:accepted" ? "selected" : ""}>⭐ Stage 2C Accepted 正式合集</option>`,
    ...list.map((r) => `<option value="${escapeHtml(r.filename)}" ${activeBaseline === r.filename ? "selected" : ""}>${escapeHtml(r.experiment)} (${escapeHtml(r.model)} · ${r.passCount}/${r.caseCount})</option>`),
  ];
  sel.innerHTML = opts.join("");
}

function renderRunDrawerList() {
  const listEl = document.getElementById("runDrawerList");
  const cntEl = document.getElementById("selectedRunsCount");
  if (cntEl) cntEl.textContent = String(checkedRunFiles.size);
  if (!listEl) return;
  const hideFake = document.getElementById("hideFakeToggle")?.checked ?? true;
  const q = (document.getElementById("runSearchInput")?.value || "").trim().toLowerCase();
  const filtered = availableRuns.filter((r) => {
    if (hideFake && r.isFake) return false;
    if (q) {
      const hay = `${r.filename} ${r.experiment} ${r.model} ${r.track} ${r.datasetName}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  if (!filtered.length) {
    listEl.innerHTML = `<div class="empty-state">没有匹配的实验报告</div>`;
    return;
  }
  listEl.innerHTML = filtered.map((r) => {
    const isActive = activeViewMode === "files" && activeFiles.includes(r.filename);
    const isChecked = checkedRunFiles.has(r.filename);
    const pct = Math.round((r.passRate || 0) * 100);
    const rateCls = pct >= 80 ? "tag-pass" : pct >= 50 ? "tag-warn" : "tag-fail";
    const trackTag = r.track === "A" ? "Track A" : r.track === "B" ? "Track B" : r.track;
    const ts = r.generatedAt ? r.generatedAt.replace("T", " ").slice(0, 16) : "";
    return `<div class="run-row ${isActive ? "active-run" : ""}">
      <input type="checkbox" ${isChecked ? "checked" : ""} onchange="toggleCheckedRun('${escapeHtml(r.filename)}')" title="勾选以多文件合并加载" />
      <div class="run-row-main" onclick="loadSingleRun('${escapeHtml(r.filename)}')">
        <div class="run-row-name">
          <span>${escapeHtml(r.experiment)}</span>
          ${r.isAccepted ? `<span class="tag tag-purple">Accepted${r.acceptedRole === "override" ? "·补跑" : ""}</span>` : ""}
          ${r.isFake ? `<span class="tag tag-gray">fake</span>` : ""}
        </div>
        <div class="run-row-meta">
          <span class="tag tag-gray">${escapeHtml(r.model)}</span>
          <span class="tag tag-gray">${escapeHtml(trackTag)}</span>
          <span class="tag ${rateCls}">${r.passCount}/${r.caseCount} (${pct}%)</span>
          <span>${escapeHtml(ts)}</span>
        </div>
      </div>
      <button class="btn btn-sm" onclick="loadSingleRun('${escapeHtml(r.filename)}')">打开</button>
    </div>`;
  }).join("");
}

function toggleCheckedRun(filename) {
  if (checkedRunFiles.has(filename)) checkedRunFiles.delete(filename);
  else checkedRunFiles.add(filename);
  const cntEl = document.getElementById("selectedRunsCount");
  if (cntEl) cntEl.textContent = String(checkedRunFiles.size);
}

async function loadViewFromApi(params) {
  const qs = new URLSearchParams();
  if (params.files && params.files.length) qs.set("files", params.files.join(","));
  else qs.set("preset", params.preset || "accepted");
  if (activeBaseline) qs.set("baseline", activeBaseline);
  try {
    const res = await fetch("/api/view?" + qs.toString());
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    REVIEW_DATA = data;
    cases = data.cases || [];
    activeViewMode = data.viewMode || "accepted";
    activeFiles = Array.isArray(data.activeFiles) ? data.activeFiles.slice() : [];
    batchSelectedUids.clear();
    selectedUid = (cases.find((c) => c.baseline_diff === "regressed") || cases.find((c) => !c.overall_pass) || cases[0] || {}).uid || null;
    selectedSessionIdx = 0;
    showPassedChecks = false;
    autoSelectNonEmptyEntity();
    renderBaselineUI();
    renderBatchBar();
    renderAll();
    showToast(`已载入：${data.viewLabel || "实验视图"} (${cases.length} Case)`);
  } catch (err) {
    showToast("加载实验视图失败：" + (err?.message || err));
  }
}

function loadAcceptedPreset() {
  toggleRunDrawer(false);
  void loadViewFromApi({ preset: "accepted" });
}

function loadSingleRun(filename) {
  toggleRunDrawer(false);
  void loadViewFromApi({ files: [filename] });
}

function loadSelectedRuns() {
  const list = [...checkedRunFiles];
  if (!list.length) { showToast("请先勾选至少 1 份实验报告"); return; }
  toggleRunDrawer(false);
  void loadViewFromApi({ files: list });
}

function onBaselineChange() {
  const sel = document.getElementById("baselineSelect");
  activeBaseline = sel ? sel.value : "";
  if (activeViewMode === "files" && activeFiles.length) void loadViewFromApi({ files: activeFiles });
  else void loadViewFromApi({ preset: "accepted" });
}

function clearBaseline() {
  activeBaseline = "";
  const sel = document.getElementById("baselineSelect");
  if (sel) sel.value = "";
  if (currentFilter === "regressed" || currentFilter === "diff") {
    currentFilter = "all";
    document.querySelectorAll("#filterPills .pill").forEach((p) => p.classList.toggle("active", p.dataset.filter === "all"));
  }
  if (activeViewMode === "files" && activeFiles.length) void loadViewFromApi({ files: activeFiles });
  else void loadViewFromApi({ preset: "accepted" });
}

function renderBaselineUI() {
  const hasBase = Boolean(REVIEW_DATA.baseline && REVIEW_DATA.baselineSummary);
  const pillReg = document.getElementById("pillRegressed");
  const pillDiff = document.getElementById("pillDiff");
  const banner = document.getElementById("baselineBanner");
  if (pillReg) pillReg.classList.toggle("hidden", !hasBase);
  if (pillDiff) pillDiff.classList.toggle("hidden", !hasBase);
  if (banner) {
    banner.classList.toggle("hidden", !hasBase);
    if (hasBase) {
      const s = REVIEW_DATA.baselineSummary;
      banner.innerHTML = `<span>基线：<b>${escapeHtml(REVIEW_DATA.baselineLabel || REVIEW_DATA.baseline)}</b> · 退化 <b>${s.regressed}</b> · 修复 <b>${s.fixed}</b> · 新用例 ${s.new_case}</span><button class="btn btn-sm" onclick="clearBaseline()">退出对比</button>`;
    }
  }
}

/* ---------------- Batch Labeling ---------------- */
function initBatchTagSelect() {
  const sel = document.getElementById("batchTagSelect");
  if (!sel) return;
  sel.innerHTML = `<option value="">+ 批量贴标签…</option>` + FAILURE_TAXONOMY_TAGS.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
}

function toggleBatchUid(uid) {
  if (batchSelectedUids.has(uid)) batchSelectedUids.delete(uid);
  else batchSelectedUids.add(uid);
  renderBatchBar();
}

function selectAllFilteredForBatch() {
  for (const c of getFilteredCases()) batchSelectedUids.add(c.uid);
  renderBatchBar();
  renderCaseList();
}

function clearBatchSelection() {
  batchSelectedUids.clear();
  renderBatchBar();
  renderCaseList();
}

function renderBatchBar() {
  const bar = document.getElementById("batchBar");
  const txt = document.getElementById("batchCountText");
  if (!bar) return;
  bar.classList.toggle("hidden", batchSelectedUids.size === 0);
  if (txt) txt.textContent = `已勾选 ${batchSelectedUids.size} 个 Case`;
}

function batchSetVerdict(verdict) {
  if (!batchSelectedUids.size) return;
  let units = 0;
  const now = new Date().toISOString();
  for (const c of cases) {
    if (!batchSelectedUids.has(c.uid)) continue;
    for (const s of c.sessions) {
      const key = getLabelKey(c, s);
      if (!labels[key]) {
        labels[key] = {
          trace_id: c.trace_id || "",
          case_id: c.case_id,
          session_id: s.session_id,
          model: c.model,
          experiment: c.experiment || "",
          auto_pass: Boolean(s.overall_pass),
          verdict: "",
          tags: [],
          note: "",
          updated_at: now,
        };
      }
      labels[key].verdict = verdict;
      labels[key].updated_at = now;
      units += 1;
    }
  }
  saveLabels();
  renderRight();
  showToast(`已批量将 ${units} 个单元标为 ${verdict}`);
}

function batchAddTag(tag) {
  if (!tag || !batchSelectedUids.size) return;
  let units = 0;
  const now = new Date().toISOString();
  for (const c of cases) {
    if (!batchSelectedUids.has(c.uid)) continue;
    for (const s of c.sessions) {
      const key = getLabelKey(c, s);
      if (!labels[key]) {
        labels[key] = {
          trace_id: c.trace_id || "",
          case_id: c.case_id,
          session_id: s.session_id,
          model: c.model,
          experiment: c.experiment || "",
          auto_pass: Boolean(s.overall_pass),
          verdict: "",
          tags: [],
          note: "",
          updated_at: now,
        };
      }
      labels[key].tags = Array.isArray(labels[key].tags) ? labels[key].tags : [];
      if (!labels[key].tags.includes(tag)) labels[key].tags.push(tag);
      labels[key].updated_at = now;
      units += 1;
    }
  }
  saveLabels();
  renderRight();
  showToast(`已为 ${units} 个单元批量贴标签：${tag}`);
}

async function bootstrapDynamicMode() {
  initBatchTagSelect();
  const isHttp = location.protocol === "http:" || location.protocol === "https:";
  if (!isHttp) {
    initialize();
    return;
  }
  try {
    const res = await fetch("/api/health");
    if (!res.ok) { initialize(); return; }
    const health = await res.json();
    if (!health || !health.ok) { initialize(); return; }
    serverMode = true;
    document.getElementById("runPickerBtn")?.classList.remove("hidden");
    document.getElementById("refreshRunsBtn")?.classList.remove("hidden");
    await pullLabelsFromServer();
    await refreshRuns(false);
    if (REVIEW_DATA.mode === "dynamic" || !cases.length) {
      await loadViewFromApi({ preset: "accepted" });
    } else {
      initialize();
    }
  } catch {
    initialize();
  }
}

void bootstrapDynamicMode();
