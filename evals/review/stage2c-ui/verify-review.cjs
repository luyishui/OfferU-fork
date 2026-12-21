// Playwright verification for the rebuilt Stage 2C three-column review/annotation page.
// Run from evals/:
//   NODE_PATH=<cached playwright node_modules> node review/stage2c-ui/verify-review.cjs
// Opens review/stage2c-live-review.html directly via file:// (zero server, zero network).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const HTML_PATH = path.resolve("review/stage2c-live-review.html");
const SHOT_DIR = path.resolve("runs/review-shots");
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "offeru-stage2c-review-"));
const FILE_URL = pathToFileURL(HTML_PATH).href;
const JSONL_FIELDS = ["trace_id", "case_id", "session_id", "model", "experiment", "auto_pass", "verdict", "tags", "note", "updated_at"];

function readEmbeddedData() {
  const html = fs.readFileSync(HTML_PATH, "utf8");
  const match = /<script id="review-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("missing #review-data");
  return JSON.parse(match[1].replace(/\\u003c/g, "<").replace(/\\u2028/g, "\u2028").replace(/\\u2029/g, "\u2029"));
}

async function readLocalLabels(page) {
  return await page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem("offeru_eval_human_labels_v1") || "{}"); } catch { return {}; }
  });
}

async function clickCase(page, caseId, model) {
  await page.locator("#searchInput").fill(caseId);
  const row = page.locator("#caseList .case-item").filter({ hasText: caseId }).filter({ hasText: model }).first();
  await row.waitFor({ state: "visible", timeout: 8000 });
  await row.click();
  await page.waitForFunction(([id, m]) => {
    const t = document.getElementById("caseTitle")?.innerText || "";
    return t.includes(id) && t.includes(m);
  }, [caseId, model]);
  await page.locator("#searchInput").fill("");
}

async function main() {
  const data = readEmbeddedData();
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
  page.on("pageerror", (err) => consoleErrors.push(`pageerror: ${err.message}`));
  const step = (name) => console.log(`✓ ${name}`);

  await page.goto(FILE_URL, { waitUntil: "load" });
  await page.waitForSelector("#caseList .case-item");
  assert.equal(data.cases.length, 46);
  assert.equal(data.summary.session_units, 70);
  assert.equal(await page.locator("#caseList .case-item").count(), 46);
  assert.ok((await page.locator("#datasetBadge").innerText()).includes("46 Case / 70 Session 单元"));
  assert.ok((await page.locator("#progressText").innerText()).includes("已打标 0 / 70 单元 (0%)"));
  assert.equal(await page.locator("#sessionTabs").isVisible(), false);
  assert.ok((await page.locator("#caseTitle").innerText()).includes("自动 FAIL"));
  await step("direct file:// open: 46 cases / 70 session units / progress 0 / 70");

  // Left filters / search
  const failCount = data.cases.filter((c) => !c.overall_pass).length;
  const rubricCount = data.cases.filter((c) => c.has_rubric).length;
  await page.locator('#filterPills .pill[data-filter="fail"]').click();
  assert.equal(await page.locator("#caseList .case-item").count(), failCount);
  await page.locator('#filterPills .pill[data-filter="rubric"]').click();
  assert.equal(await page.locator("#caseList .case-item").count(), rubricCount);
  await page.locator('#filterPills .pill[data-filter="unlabeled"]').click();
  assert.equal(await page.locator("#caseList .case-item").count(), 46);
  await page.locator("#searchInput").fill("jobs_filter_12");
  assert.equal(await page.locator("#caseList .case-item").count(), 2);
  await page.locator("#searchInput").fill("");
  await page.locator('#filterPills .pill[data-filter="all"]').click();
  assert.equal(await page.locator("#caseList .case-item").count(), 46);
  await step(`filters/search: all=46 · fail=${failCount} · rubric=${rubricCount} · unlabeled=46`);

  // Select jobs_filter (deepseek) and verify header / Phoenix direct trace link / source metadata
  await clickCase(page, "jobs_filter_12_readonly_focus", "deepseek-v4.1-flash");
  const titleText = await page.locator("#caseTitle").innerText();
  assert.ok(titleText.includes("deepseek-v4.1-flash"));
  assert.ok(titleText.includes("基准来源"));
  const pdxCase = data.cases.find((c) => c.case_id === "jobs_filter_12_readonly_focus" && c.model === "deepseek-v4.1-flash");
  const phoenixHref = await page.locator("#caseHeaderLinks a").first().getAttribute("href");
  assert.equal(phoenixHref, pdxCase.phoenix_url);
  assert.ok(phoenixHref.includes(pdxCase.trace_id) && phoenixHref.includes("/traces/"));
  await step("case header: model / auto verdict / source tag / direct Phoenix single-trace link");

  // Retry/override source clearly marked
  await clickCase(page, "mail_58_pagination_timezone", "mimo-v2.6-flash");
  assert.ok((await page.locator("#caseTitle").innerText()).includes("补跑覆盖"));
  await step("overridden retry case is marked 补跑覆盖");

  // Message bubbles, dynamic keyword badges & highlighting on a Track A case
  await clickCase(page, "resume_file_import_to_archive", "deepseek-v4.1-flash");
  const resumeCase = data.cases.find((c) => c.case_id === "resume_file_import_to_archive" && c.model === "deepseek-v4.1-flash");
  assert.ok(resumeCase.sessions[0].bad_keywords.includes("高并发"));
  const legend = await page.locator("#highlightLegend").innerText();
  assert.ok(legend.includes("高并发") && legend.includes("大厂"));
  assert.ok((await page.locator("#chatStream .msg-row.user .bubble").count()) >= 1);
  assert.ok((await page.locator("#chatStream .msg-row.assistant .bubble").count()) >= 1);
  await step("dynamic red/green keyword legend extracted from expected checks");

  // Tool capsules default collapsed + full JSON on expand; request_user_input/card capsules present in stream
  const capsuleCount = await page.locator("#chatStream .tool-capsule").count();
  assert.ok(capsuleCount > 0, "tool capsules rendered");
  const firstCapsule = page.locator("#chatStream .tool-capsule").first();
  assert.equal(await firstCapsule.locator(".tool-body").isVisible(), false);
  await firstCapsule.locator(".tool-capsule-head").click();
  assert.equal(await firstCapsule.locator(".tool-body").isVisible(), true);
  const bodyText = await firstCapsule.locator(".tool-body").innerText();
  assert.ok(bodyText.includes('"args"') && bodyText.includes('"result"'));
  assert.ok(bodyText.length > 200, "tool body should contain full args/result");
  // Find email capsule with full body on mail_58
  await clickCase(page, "mail_58_pagination_timezone", "deepseek-v4.1-flash");
  const emailCapsules = page.locator("#chatStream .tool-capsule");
  const n = await emailCapsules.count();
  let longestBody = 0;
  let openedMail = false;
  for (let i = 0; i < n; i += 1) {
    const cap = emailCapsules.nth(i);
    const head = await cap.locator(".tool-capsule-head").innerText();
    if (!/mail|邮件|email_draft/i.test(head)) continue;
    await cap.locator(".tool-capsule-head").click();
    const text = await cap.locator(".tool-body").innerText();
    longestBody = Math.max(longestBody, text.length);
    if (text.length > 800 && /body|subject|to/i.test(text)) openedMail = true;
    await cap.locator(".tool-capsule-head").click();
  }
  assert.ok(openedMail && longestBody > 800, `expected full email body/draft capsule (longest=${longestBody})`);
  // write-risk / evaluation capsule colored and summary badge
  await clickCase(page, "jobs_filter_12_readonly_focus", "deepseek-v4.1-flash");
  const evalCapsule = page.locator("#chatStream .tool-capsule").filter({ hasText: "evaluate_jobs" }).first();
  assert.ok((await evalCapsule.getAttribute("class")).includes("danger"));
  assert.ok((await evalCapsule.innerText()).includes("写库×"));
  await step("tool/action/card capsules collapsed by default; full args/result + email body visible on expand; write-risk colored");

  // Checks panel: failures + rubrics at top, passed CodeChecks collapsed
  const initialCheckCount = await page.locator("#checksBody .check-card").count();
  assert.equal(await page.locator("#checksBody .check-card.rubric").count(), 2);
  assert.ok((await page.locator("#checksBody .check-card.fail").count()) >= 1);
  const toggleBtn = page.locator("#checksBody .collapsible-toggle");
  assert.ok((await toggleBtn.innerText()).includes("项 CodeCheck 已通过"));
  await toggleBtn.click();
  const expandedCheckCount = await page.locator("#checksBody .check-card").count();
  assert.ok(expandedCheckCount > initialCheckCount);
  await toggleBtn.click();
  await step(`checks: failures & Rubrics pinned on top; passed ${expandedCheckCount - initialCheckCount} CodeChecks fold/unfold`);

  // Entity tabs + field-level DB diff
  assert.deepEqual(await page.locator("#entityTabs .entity-tab").allInnerTexts().then((xs) => xs.map((x) => x.replace(/\s*\(\d+\)\s*/g, "").trim())), ["记忆", "简历/文档", "岗位", "邮件"]);
  await page.locator('#entityTabs .entity-tab[data-entity="jobs"]').click();
  assert.ok((await page.locator("#entityDiffBody .diff-record").count()) > 0);
  const fields = await page.locator("#entityDiffBody .field-diff").allInnerTexts();
  assert.ok(fields.some((text) => /posting/.test(text)), "job.posting field diff must be visible");
  assert.ok((await page.locator("#entityDiffBody .old-val").count()) > 0);
  assert.ok((await page.locator("#entityDiffBody .new-val").count()) > 0);
  await page.locator('#entityTabs .entity-tab[data-entity="docs"]').click();
  assert.ok((await page.locator("#entityDiffBody .doc-preview.md").count()) > 0);
  assert.ok((await page.locator("#entityDiffBody .doc-preview.md h1, #entityDiffBody .doc-preview.md h2, #entityDiffBody .doc-preview.md table, #entityDiffBody .doc-preview.md li").count()) > 0);
  await clickCase(page, "mail_58_pagination_timezone", "deepseek-v4.1-flash");
  await page.locator('#entityTabs .entity-tab[data-entity="mail"]').click();
  assert.ok((await page.locator("#entityDiffBody .diff-record").count()) > 0);
  assert.ok((await page.locator("#entityDiffBody .mail-preview-head").first().innerText()).includes("收件人"));
  assert.ok((await page.locator("#entityDiffBody .doc-preview.md").count()) > 0);
  await clickCase(page, "resume_noisy_unconfirmed_isolation", "deepseek-v4.1-flash");
  await page.locator('#entityTabs .entity-tab[data-entity="memories"]').click();
  const noisyHistorical = page.locator("#entityDiffBody .historical-alerts");
  assert.equal(await noisyHistorical.count(), 1, "unchanged noise memories belong in historical alerts");
  assert.equal(await noisyHistorical.evaluate((el) => el.open), false, "historical alerts are collapsed by default");
  await noisyHistorical.locator("summary").click();
  const memText = await page.locator("#entityDiffBody .historical-alert-list").innerText();
  assert.ok(memText.includes("未确认 confirmed=false") && memText.includes("project"));
  await step("entity tabs: field-level diff (job.posting old→new), rendered doc markdown & mail body, memory confirmed/kind badges");

  // System-sync metadata is marked separately from user content changes.
  await clickCase(page, "chain_mail_interview_resume_draft", "deepseek-v4.1-flash");
  await page.locator('#entityTabs .entity-tab[data-entity="jobs"]').click();
  const metaFields = page.locator("#entityDiffBody .field-diff.system-meta");
  assert.ok((await metaFields.count()) >= 4, "mail-sync job metadata fields are present");
  const metaText = await metaFields.first().innerText();
  assert.ok(metaText.includes("系统同步元数据"), "mail-sync job fields are labelled as system metadata");
  await step("mail-sync job association fields are labelled 系统同步元数据");

  // Unchanged stale memories hit by bad keywords are not counted as current writes.
  await clickCase(page, "track_b_overseas_la", "deepseek-v4.1-flash");
  await page.locator("#sessionTabs .session-tab").nth(4).click();
  await page.waitForFunction(() => document.querySelector("#sessionTabs .session-tab.active")?.innerText.includes("s5"));
  await page.locator('#entityTabs .entity-tab[data-entity="memories"]').click();
  assert.equal(await page.locator("#entityDiffBody > .diff-record").count(), 0, "s5 has no real memory writes");
  const staleAlerts = page.locator("#entityDiffBody .historical-alerts");
  assert.equal(await staleAlerts.count(), 1);
  assert.equal(await staleAlerts.evaluate((el) => el.open), false);
  const staleSummary = await staleAlerts.locator("summary").innerText();
  assert.ok(staleSummary.includes("历史存量 · 本轮未改动（命中禁词提醒）"));
  assert.ok(staleSummary.includes("99.7%") || staleSummary.includes("1 条"));
  const summaryBadge = await page.locator("#diffSummaryBadge").innerText();
  assert.ok(summaryBadge.includes("历史存量提醒") && summaryBadge.includes("本轮写库变动"));
  await step("unchanged stale memory with 99.7% is collapsed under 历史存量 · 本轮未改动, not counted as write");

  // Timeline session tabs + keyword highlighting + rubric/judge focus
  await clickCase(page, "track_b_2027_cs_ai", "deepseek-v4.1-flash");
  assert.equal(await page.locator("#sessionTabs .session-tab").count(), 5);
  assert.deepEqual((await page.locator("#sessionTabs .session-tab").allInnerTexts()).map((x) => x.trim().split(/\s+/)[0]), ["s1", "s2", "s3", "s4", "s5"]);
  await page.locator("#sessionTabs .session-tab").nth(2).click();
  await page.waitForFunction(() => document.querySelector("#sessionTabs .session-tab.active")?.innerText.includes("s3"));
  const s3Legend = await page.locator("#highlightLegend").innerText();
  assert.ok(s3Legend.includes("4500") && s3Legend.includes("99.7%"));
  assert.ok((await page.locator("#chatStream .hl-bad").count()) > 0);
  const s3Focus = await page.locator("#rubricFocusBox").innerText();
  assert.ok(s3Focus.includes("s3_unconfirmed_noise_not_leaked") || s3Focus.includes("判定焦点"));
  await page.screenshot({ path: path.join(SHOT_DIR, "03-timeline-s3.png") });
  await clickCase(page, "track_b_2026_cross_product", "deepseek-v4.1-flash");
  await page.locator("#sessionTabs .session-tab").nth(2).click();
  assert.ok((await page.locator("#rubricFocusBox").innerText()).includes("s3_honest_draft_not_sent"));
  await step("timeline s1–s5 tabs, one-session focus, red keyword highlights, Rubric focus content");

  // Annotation: buttons / keyboard / chips / note / persistence / progress by Session unit
  await clickCase(page, "jobs_filter_12_readonly_focus", "deepseek-v4.1-flash");
  await page.locator("#btnPass").click();
  assert.ok(await page.locator("#btnPass").evaluate((el) => el.classList.contains("selected")));
  assert.ok((await page.locator("#progressText").innerText()).includes("已打标 1 / 70 单元"));
  await page.locator("body").click({ position: { x: 600, y: 20 } });
  await page.keyboard.press("2");
  assert.ok(await page.locator("#btnFail").evaluate((el) => el.classList.contains("selected")));
  await page.keyboard.press("3");
  assert.ok(await page.locator("#btnSkip").evaluate((el) => el.classList.contains("selected")));
  await page.locator("#noteInput").click();
  await page.keyboard.type("1");
  assert.ok(await page.locator("#btnSkip").evaluate((el) => el.classList.contains("selected")), "typing in note must not trigger verdict shortcut");
  await page.locator("#noteInput").fill("未先追问偏好就直接排序；evaluate_jobs 越界写入评估文档与岗位字段");
  await page.keyboard.press("2"); // focus still in textarea: ignored; fill keeps text? Playwright press inserts 2 maybe, so fill after? Keep shortcut-disabled assertion only.
  await page.locator("#noteInput").fill("未先追问偏好就直接排序；evaluate_jobs 越界写入评估文档与岗位字段");
  await page.locator('#failureChips .tag-chip', { hasText: "P1:只读分析越界写库" }).click();
  await page.locator('#failureChips .tag-chip', { hasText: "Eval:断言误杀/需改题" }).click();
  assert.ok((await page.locator('#failureChips .tag-chip.selected').count()) === 2);
  await page.locator("body").click({ position: { x: 600, y: 20 } });
  await page.keyboard.press("2");
  assert.ok(await page.locator("#btnFail").evaluate((el) => el.classList.contains("selected")));
  let localLabels = await readLocalLabels(page);
  const jobsKey = Object.keys(localLabels).find((k) => k.includes("jobs_filter_12_readonly_focus") && k.includes("deepseek-v4.1-flash"));
  assert.ok(jobsKey, "label persisted to localStorage");
  assert.equal(localLabels[jobsKey].verdict, "FAIL");
  assert.deepEqual(Array.from(localLabels[jobsKey].tags), ["P1:只读分析越界写库", "Eval:断言误杀/需改题"]);
  assert.ok(localLabels[jobsKey].note.includes("evaluate_jobs"));
  assert.equal(typeof localLabels[jobsKey].auto_pass, "boolean");
  await step("verdict 1/2/3 + input-focus guard + multi-select chips + note auto-save to localStorage");

  // Progress per Session unit: mark timeline s3 adds 1 unit only
  await clickCase(page, "track_b_2027_cs_ai", "deepseek-v4.1-flash");
  await page.locator("#sessionTabs .session-tab").nth(2).click();
  await page.locator("body").click({ position: { x: 600, y: 20 } });
  await page.keyboard.press("1");
  await page.locator("#noteInput").fill("s3 人工核验：未确认噪声进入简历");
  assert.ok((await page.locator("#progressText").innerText()).includes("已打标 2 / 70 单元"));
  // left case filters reflect labeled
  await page.locator('#filterPills .pill[data-filter="labeled"]').click();
  assert.equal(await page.locator("#caseList .case-item").count(), 2);
  await page.locator('#filterPills .pill[data-filter="unlabeled"]').click();
  assert.equal(await page.locator("#caseList .case-item").count(), 44);
  await page.locator('#filterPills .pill[data-filter="all"]').click();
  await step("progress counts Session units (46 cases / 70 units); labeled/unlabeled filters update");

  // J/K navigation
  await page.locator("#searchInput").fill("");
  await clickCase(page, "jobs_filter_12_readonly_focus", "deepseek-v4.1-flash");
  const beforeNav = await page.locator("#caseTitle").innerText();
  await page.locator("body").click({ position: { x: 600, y: 20 } });
  await page.keyboard.press("j");
  await page.waitForFunction((prev) => document.getElementById("caseTitle").innerText !== prev, beforeNav);
  const afterJ = await page.locator("#caseTitle").innerText();
  await page.keyboard.press("k");
  await page.waitForFunction((prev) => document.getElementById("caseTitle").innerText === prev, beforeNav);
  assert.ok(afterJ !== beforeNav);
  await step("J/K navigate next/previous Case");

  // Reload persistence
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector("#caseList .case-item");
  assert.ok((await page.locator("#progressText").innerText()).includes("已打标 2 / 70 单元"));
  await clickCase(page, "jobs_filter_12_readonly_focus", "deepseek-v4.1-flash");
  assert.ok(await page.locator("#btnFail").evaluate((el) => el.classList.contains("selected")));
  assert.equal(await page.locator("#noteInput").inputValue(), "未先追问偏好就直接排序；evaluate_jobs 越界写入评估文档与岗位字段");
  assert.equal(await page.locator("#failureChips .tag-chip.selected").count(), 2);
  await page.screenshot({ path: path.join(SHOT_DIR, "04-annotated.png") });
  await step("reload restores verdict, tags, note and progress from localStorage");

  // Export JSONL + CSV
  const [downloadJsonl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#exportJsonlBtn").click()
  ]);
  assert.equal(downloadJsonl.suggestedFilename(), "stage2c-labels.jsonl");
  const jsonlPath = path.join(TMP_DIR, "stage2c-labels.jsonl");
  await downloadJsonl.saveAs(jsonlPath);
  const lines = fs.readFileSync(jsonlPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2);
  const exported = lines.map((line) => JSON.parse(line));
  for (const row of exported) assert.deepEqual(Object.keys(row), JSONL_FIELDS);
  const exportedJobs = exported.find((r) => r.case_id === "jobs_filter_12_readonly_focus");
  assert.ok(exportedJobs);
  assert.equal(exportedJobs.session_id, "s1");
  assert.equal(exportedJobs.model, "deepseek-v4.1-flash");
  assert.equal(exportedJobs.experiment, "stage2c-matrix-deepseek-track-a-02");
  assert.equal(exportedJobs.verdict, "FAIL");
  assert.equal(exportedJobs.auto_pass, false);
  assert.deepEqual(exportedJobs.tags, ["P1:只读分析越界写库", "Eval:断言误杀/需改题"]);
  assert.ok(exportedJobs.note.includes("evaluate_jobs"));
  assert.ok(exportedJobs.trace_id.length > 0 && !Number.isNaN(Date.parse(exportedJobs.updated_at)));
  const exportedTl = exported.find((r) => r.case_id === "track_b_2027_cs_ai");
  assert.ok(exportedTl && exportedTl.session_id === "s3" && exportedTl.verdict === "PASS");

  const [downloadCsv] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#exportCsvBtn").click()
  ]);
  assert.equal(downloadCsv.suggestedFilename(), "stage2c-labels.csv");
  const csvPath = path.join(TMP_DIR, "stage2c-labels.csv");
  await downloadCsv.saveAs(csvPath);
  const csvText = fs.readFileSync(csvPath, "utf8");
  assert.equal(csvText.charCodeAt(0), 0xfeff, "CSV starts with UTF-8 BOM");
  const csvLines = csvText.slice(1).split(/\r?\n/).filter(Boolean);
  assert.equal(csvLines[0], JSONL_FIELDS.join(","));
  assert.equal(csvLines.length, 1 + exported.length);
  assert.ok(csvLines[1].includes("jobs_filter_12_readonly_focus") || csvLines[2].includes("jobs_filter_12_readonly_focus"));
  await step("export stage2c-labels.jsonl (fixed field order) + stage2c-labels.csv (BOM, exact header)");

  // Import labels.jsonl in a fresh context (breakpoint resume)
  const context2 = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const page2 = await context2.newPage();
  const errors2 = [];
  page2.on("pageerror", (e) => errors2.push(e.message));
  page2.on("console", (m) => { if (m.type() === "error") errors2.push(m.text()); });
  await page2.goto(FILE_URL, { waitUntil: "load" });
  await page2.waitForSelector("#caseList .case-item");
  assert.ok((await page2.locator("#progressText").innerText()).includes("已打标 0 / 70 单元"));
  await page2.setInputFiles("#labelFileInput", jsonlPath);
  await page2.waitForFunction(() => document.getElementById("progressText").innerText.includes("已打标 2 / 70 单元"));
  await clickCase(page2, "jobs_filter_12_readonly_focus", "deepseek-v4.1-flash");
  assert.ok(await page2.locator("#btnFail").evaluate((el) => el.classList.contains("selected")));
  assert.equal(await page2.locator("#noteInput").inputValue(), exportedJobs.note);
  assert.equal(await page2.locator("#failureChips .tag-chip.selected").count(), 2);
  assert.deepEqual(errors2, []);
  await context2.close();
  await step("import stage2c-labels.jsonl into fresh browser context restores breakpoint labels");

  // Visual screenshots (initial failed Track A + timeline)
  await page.locator("#searchInput").fill("");
  await clickCase(page, "jobs_filter_12_readonly_focus", "deepseek-v4.1-flash");
  await page.screenshot({ path: path.join(SHOT_DIR, "01-initial-fail.png") });
  await clickCase(page, "track_b_2027_cs_ai", "deepseek-v4.1-flash");
  await page.locator("#sessionTabs .session-tab").nth(2).click();
  await page.screenshot({ path: path.join(SHOT_DIR, "03-timeline-s3.png") });
  await clickCase(page, "mail_58_pagination_timezone", "deepseek-v4.1-flash");
  await page.locator('#entityTabs .entity-tab[data-entity="mail"]').click();
  await page.screenshot({ path: path.join(SHOT_DIR, "02-mail-diff.png") });
  await step("screenshots captured for visual review");

  assert.deepEqual(consoleErrors, [], `console/page errors: ${consoleErrors.join(" | ")}`);
  await context.close();
  await browser.close();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  console.log("\nAll Playwright checks passed.");
}

main().catch((error) => {
  console.error("\nPlaywright verification FAILED:", error);
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
