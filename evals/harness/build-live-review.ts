// Builds the Stage 2C human review / binary annotation page as ONE self-contained HTML file.
// Delegates report loading, entity field-level diffs, and template injection to review-loader.ts.
//
//   npx tsx harness/build-live-review.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildReviewView,
  FAILURE_TAXONOMY_TAGS,
  renderReviewHtml,
  resolvePhoenixProjectId,
  REVIEW_DIR,
} from "./review-loader.ts";

export { FAILURE_TAXONOMY_TAGS };

const OUT_HTML = join(REVIEW_DIR, "stage2c-live-review.html");

async function main(): Promise<void> {
  const host = "http://localhost:6006";
  const projectId = await resolvePhoenixProjectId(host);
  const data = buildReviewView({ preset: "accepted", projectId });
  const html = renderReviewHtml(data);
  writeFileSync(OUT_HTML, html, "utf8");
  const bytes = Buffer.byteLength(html, "utf8");
  console.log("Live review page written: " + OUT_HTML + " (" + String(Math.round(bytes / 1024)) + " KB)");
  console.log(
    "  cases=" + String(data.summary.cases)
    + " (Track A " + String(data.summary.track_a_cases)
    + " + Track B " + String(data.summary.track_b_cases)
    + ") · session_units=" + String(data.summary.session_units),
  );
  for (const model of data.summary.models as string[]) {
    const modelCases = (data.cases as Array<{ model: string; overall_pass: boolean; sessions: unknown[] }>).filter((item) => item.model === model);
    const units = modelCases.reduce((sum, item) => sum + item.sessions.length, 0);
    const passed = modelCases.filter((item) => item.overall_pass).length;
    console.log("  " + model + ": " + String(modelCases.length) + " cases / " + String(units) + " units · " + String(passed) + "/" + String(modelCases.length) + " cases auto PASS");
  }
  console.log("  phoenix project id=" + projectId + " · source merge: accepted preset");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});