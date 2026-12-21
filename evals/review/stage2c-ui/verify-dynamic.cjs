const { chromium } = require("playwright");
const assert = require("node:assert/strict");

(async () => {
  const b = await chromium.launch({ headless: true });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } });
  const p = await ctx.newPage();
  const errs = [];
  p.on("pageerror", (e) => errs.push(e.stack || e.message));
  p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
  const step = (n) => console.log("✓", n);

  await p.goto("http://127.0.0.1:4173/", { waitUntil: "load" });
  await p.waitForSelector("#caseList .case-item");
  assert.equal(await p.locator("#caseList .case-item").count(), 46);
  assert.ok((await p.locator("#datasetBadge").innerText()).includes("46 Case / 70 Session 单元"));
  assert.equal(await p.locator("#runPickerBtn").isVisible(), true);
  step("dynamic accepted view loads: 46 cases / 70 units");

  await p.locator("#runPickerBtn").click();
  await p.waitForTimeout(300);
  const rows = await p.locator("#runDrawerList .run-row").count();
  assert.ok(rows > 0);
  assert.ok(await p.locator("#loadAcceptedBtn").isVisible());
  await p.locator("#hideFakeToggle").uncheck();
  await p.waitForTimeout(100);
  const rowsAll = await p.locator("#runDrawerList .run-row").count();
  assert.ok(rowsAll >= rows);
  await p.locator("#runSearchInput").fill("stage2c-matrix-deepseek-track-a-02");
  await p.waitForTimeout(100);
  const targetRow = p.locator("#runDrawerList .run-row").filter({ hasText: "stage2c-matrix-deepseek-track-a-02" }).first();
  await targetRow.locator(".run-row-main").click();
  await p.waitForFunction(() => document.querySelectorAll("#caseList .case-item").length === 20);
  console.log("single badge:", await p.locator("#datasetBadge").innerText());
  step("run drawer / hide fake / single run A-02 loaded 20 cases");

  await p.locator("#runPickerBtn").click();
  await p.waitForTimeout(200);
  const val01 = await p.locator("#baselineSelect option").evaluateAll((os) => {
    const o = os.find((x) => x.textContent.includes("stage2c-matrix-deepseek-track-a-01"));
    return o ? o.value : "";
  });
  assert.ok(val01, "baseline A-01 option exists");
  await p.locator("#baselineSelect").selectOption(val01);
  await p.waitForFunction(() => !document.getElementById("baselineBanner").classList.contains("hidden"), null, { timeout: 15000 });
  await p.waitForTimeout(300);
  if (await p.locator("#runDrawer .run-drawer-head button").isVisible()) await p.locator("#runDrawer .run-drawer-head button").click();
  await p.waitForTimeout(150);
  assert.ok((await p.locator("#baselineBanner").innerText()).includes("基线"));
  assert.equal(await p.locator("#pillRegressed").isVisible(), true);
  assert.equal(await p.locator("#pillDiff").isVisible(), true);
  const fixedCount = await p.locator("#caseList .case-item .tag-pass").filter({ hasText: "修复" }).count();
  assert.equal(fixedCount, 2);
  await p.locator("#pillDiff").click();
  await p.waitForTimeout(100);
  assert.equal(await p.locator("#caseList .case-item").count(), 2);
  await p.locator("#pillRegressed").click();
  await p.waitForTimeout(100);
  assert.equal(await p.locator("#caseList .case-item").count(), 0);
  await p.locator('#filterPills .pill[data-filter="all"]').click();
  step("baseline diff A-02 vs A-01: banner + fixed tags + only-diff filter");

  // Load A-01 then baseline A-02 -> regressed
  await p.locator("#runPickerBtn").click();
  await p.waitForTimeout(200);
  await p.locator("#runSearchInput").fill("stage2c-matrix-deepseek-track-a-01");
  const row01 = p.locator("#runDrawerList .run-row").filter({ hasText: "stage2c-matrix-deepseek-track-a-01" }).first();
  await row01.locator(".run-row-main").click();
  await p.waitForFunction(() => document.querySelectorAll("#caseList .case-item").length === 20);
  await p.locator("#runPickerBtn").click();
  await p.waitForTimeout(200);
  const val02 = await p.locator("#baselineSelect option").evaluateAll((os) => {
    const o = os.find((x) => x.textContent.includes("stage2c-matrix-deepseek-track-a-02"));
    return o ? o.value : "";
  });
  await p.locator("#baselineSelect").selectOption(val02);
  await p.waitForFunction(() => !document.getElementById("baselineBanner").classList.contains("hidden"), null, { timeout: 15000 });
  await p.waitForTimeout(300);
  if (await p.locator("#runDrawer .run-drawer-head button").isVisible()) await p.locator("#runDrawer .run-drawer-head button").click();
  await p.waitForTimeout(150);
  const regTags = await p.locator("#caseList .case-item .tag-fail").filter({ hasText: "退化" }).count();
  assert.equal(regTags, 2);
  await p.locator("#pillRegressed").click();
  await p.waitForTimeout(100);
  assert.equal(await p.locator("#caseList .case-item").count(), 2);
  step("reverse baseline diff: ⬇ 退化 tags + only-regressed filter = 2");

  // Accepted preset
  await p.locator("#runPickerBtn").click();
  await p.waitForTimeout(200);
  await p.locator("#loadAcceptedBtn").click();
  await p.waitForFunction(() => document.getElementById("datasetBadge")?.innerText.includes("Stage 2C Accepted"), null, { timeout: 15000 });
  await p.locator('#filterPills .pill[data-filter="all"]').click();
  await p.waitForFunction(() => document.querySelectorAll("#caseList .case-item").length === 46, null, { timeout: 15000 });
  await p.waitForTimeout(400);
  step("load accepted preset restores 46 cases (after clearing regressed filter)");

  // Diff hygiene: system-sync metadata label + unchanged stale alerts separated from current writes.
  await p.locator("#searchInput").fill("chain_mail_interview_resume_draft");
  await p.locator("#caseList .case-item").filter({ hasText: "deepseek-v4.1-flash" }).first().click();
  await p.waitForFunction(() => document.getElementById("caseTitle")?.innerText.includes("chain_mail_interview_resume_draft"));
  await p.locator('#entityTabs .entity-tab[data-entity="jobs"]').click();
  const dynMeta = p.locator("#entityDiffBody .field-diff.system-meta");
  assert.ok((await dynMeta.count()) >= 4);
  assert.ok((await dynMeta.first().innerText()).includes("系统同步元数据"));
  await p.locator("#searchInput").fill("track_b_overseas_la");
  await p.locator("#caseList .case-item").filter({ hasText: "deepseek-v4.1-flash" }).first().click();
  await p.waitForFunction(() => document.getElementById("caseTitle")?.innerText.includes("track_b_overseas_la"));
  await p.locator("#sessionTabs .session-tab").nth(4).click();
  await p.waitForFunction(() => document.querySelector("#sessionTabs .session-tab.active")?.innerText.includes("s5"));
  await p.locator('#entityTabs .entity-tab[data-entity="memories"]').click();
  const dynStale = p.locator("#entityDiffBody .historical-alerts");
  assert.equal(await dynStale.count(), 1);
  assert.equal(await dynStale.evaluate((el) => el.open), false);
  assert.ok((await dynStale.locator("summary").innerText()).includes("历史存量 · 本轮未改动（命中禁词提醒）"));
  assert.equal(await p.locator("#entityDiffBody > .diff-record").count(), 0);
  await p.locator("#searchInput").fill("");
  await p.locator('#filterPills .pill[data-filter="all"]').click();
  await step("dynamic diff: 系统同步元数据 label + historical-only alerts separated from write changes");

  // Batch annotation
  for (let i = 0; i < 2; i += 1) {
    await p.locator("#caseList .case-item").nth(i).locator(".case-item-check").check();
  }
  await p.waitForFunction(() => !document.getElementById("batchBar").classList.contains("hidden"));
  assert.ok((await p.locator("#batchBar").innerText()).includes("已勾选 2 个 Case"));
  await p.locator("#batchBar button", { hasText: "批量 FAIL" }).click();
  await p.waitForFunction(() => document.getElementById("saveStatus")?.innerText.includes("已自动保存"), null, { timeout: 10000 });
  let apiLabels = await p.evaluate(() => fetch("/api/labels").then((r) => r.json()));
  assert.equal(Object.keys(apiLabels.labels || {}).length, 2);
  assert.ok((await p.locator("#progressText").innerText()).includes("已打标 2 / 70 单元"));
  await p.locator("#batchTagSelect").selectOption("P1:只读分析越界写库");
  await p.waitForFunction(() => document.getElementById("saveStatus")?.innerText.includes("已自动保存"), null, { timeout: 10000 });
  apiLabels = await p.evaluate(() => fetch("/api/labels").then((r) => r.json()));
  assert.ok(Object.values(apiLabels.labels).every((l) => Array.isArray(l.tags) && l.tags.includes("P1:只读分析越界写库")));
  await p.locator("#batchBar button", { hasText: "清空" }).click();
  step("batch FAIL + batch tag on 2 selected cases saved to server/local file");

  // Single annotation + reload persistence
  await p.locator("#caseList .case-item").nth(2).click();
  await p.locator("#btnPass").click();
  await p.locator("#noteInput").fill("动态测试：人工 PASS 备注");
  await p.waitForFunction(() => document.getElementById("saveStatus")?.innerText.includes("已自动保存"), null, { timeout: 10000 });
  await p.waitForTimeout(250);
  await p.reload({ waitUntil: "load" });
  await p.waitForSelector("#caseList .case-item");
  await p.waitForTimeout(1000);
  assert.ok((await p.locator("#progressText").innerText()).includes("已打标 3 / 70 单元"));
  step("single annotation auto-saved to JSON and restored after reload");

  // Server export API
  const jl = await p.evaluate(() => fetch("/api/export?format=jsonl").then(async (r) => ({ status: r.status, ct: r.headers.get("content-type"), text: await r.text() })));
  assert.equal(jl.status, 200);
  assert.equal(jl.text.trim().split(/\r?\n/).length, 3);
  const csv = await p.evaluate(() => fetch("/api/export?format=csv").then(async (r) => ({ status: r.status, ct: r.headers.get("content-type"), bytes: Array.from(new Uint8Array(await r.arrayBuffer())) })));
  assert.equal(csv.status, 200);
  assert.deepEqual(csv.bytes.slice(0, 3), [0xef, 0xbb, 0xbf], "CSV response starts with UTF-8 BOM bytes");
  assert.ok(Buffer.from(csv.bytes).toString("utf8").includes("trace_id,case_id,session_id,model,experiment,auto_pass,verdict,tags,note,updated_at"));
  step("server /api/export JSONL + CSV(BOM) work");

  // Refresh
  await p.locator("#refreshRunsBtn").click();
  await p.waitForFunction(() => document.getElementById("toast")?.innerText.includes("已刷新"), null, { timeout: 10000 });
  step("refresh runs button rescans evals/runs/*.json");

  // Merge selected runs
  await p.locator("#runPickerBtn").click();
  await p.waitForTimeout(200);
  await p.locator("#hideFakeToggle").uncheck();
  await p.locator("#runSearchInput").fill("stage2c-matrix-deepseek-track-a-02");
  await p.waitForTimeout(150);
  let row = p.locator("#runDrawerList .run-row").filter({ hasText: "stage2c-matrix-deepseek-track-a-02" }).first();
  await row.locator("input[type=checkbox]").check();
  await p.locator("#runSearchInput").fill("stage2c-matrix-deepseek-track-b-02");
  await p.waitForTimeout(150);
  row = p.locator("#runDrawerList .run-row").filter({ hasText: "stage2c-matrix-deepseek-track-b-02" }).first();
  await row.locator("input[type=checkbox]").check();
  assert.equal(await p.locator("#selectedRunsCount").innerText(), "2");
  await p.locator("#mergeSelectedRunsBtn").click();
  await p.waitForFunction(() => document.querySelectorAll("#caseList .case-item").length === 23, null, { timeout: 15000 });
  step("merge selected runs A-02 + B-02 loads 23 cases");

  assert.deepEqual(errs, [], `console/page errors: ${errs.join(" | ")}`);
  await p.screenshot({ path: "runs/_dynamic_ui.png" });
  await b.close();
  console.log("All dynamic UI checks passed.");
})().catch((err) => { console.error("TEST FAILED", err); process.exit(1); });
