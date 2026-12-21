// Dynamic local-only server for the OfferU Eval Review & Annotation Workbench.
// Automatically scans evals/runs/*.json on demand, merges multiple runs, computes
// baseline regressions/fixes, renders stage2c-ui dynamically, and auto-saves labels
// into review/annotations/stage2c-labels.json. Loopback binding only.
//
//   npx tsx harness/serve-live-review.ts [--port 4173] [--labels review/annotations/stage2c-labels.json]

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  buildReviewView,
  EVALS_DIR,
  loadAcceptedGroups,
  renderReviewHtml,
  resolvePhoenixProjectId,
  RUNS_DIR,
  scanRunSummaries,
  type AnyRecord,
} from "./review-loader.ts";

const DEFAULT_LABELS = join(EVALS_DIR, "review", "annotations", "stage2c-labels.json");
const MAX_BODY_BYTES = 20 * 1024 * 1024;

interface ServerOptions {
  port: number;
  host: string;
  htmlPath: string | null;
  labelsPath: string;
  runsDir: string;
}

function parseArgs(argv: string[]): ServerOptions {
  let port = Number(process.env.OFFERU_REVIEW_PORT || 4173);
  let host = "127.0.0.1";
  let htmlPath: string | null = null;
  let labelsPath = DEFAULT_LABELS;
  let runsDir = RUNS_DIR;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--port") {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error("--port 需要 1–65535 的整数");
      port = value;
      index += 1;
    } else if (arg === "--host") {
      const value = argv[index + 1];
      if (!value) throw new Error("--host 需要一个地址");
      host = value;
      index += 1;
    } else if (arg === "--labels") {
      const value = argv[index + 1];
      if (!value) throw new Error("--labels 需要一个 JSON 文件路径");
      labelsPath = resolve(process.cwd(), value);
      index += 1;
    } else if (arg === "--html") {
      const value = argv[index + 1];
      if (!value) throw new Error("--html 需要一个 HTML 文件路径");
      htmlPath = resolve(process.cwd(), value);
      index += 1;
    } else if (arg === "--runs-dir") {
      const value = argv[index + 1];
      if (!value) throw new Error("--runs-dir 需要一个目录路径");
      runsDir = resolve(process.cwd(), value);
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: tsx harness/serve-live-review.ts [--port 4173] [--host 127.0.0.1] [--labels review/annotations/stage2c-labels.json] [--runs-dir runs] [--html path]");
      process.exit(0);
    } else {
      throw new Error("未知参数：" + arg);
    }
  }
  return { port, host, htmlPath, labelsPath, runsDir };
}

function jsonResponse(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function textResponse(res: ServerResponse, status: number, contentType: string, body: string, filename?: string): void {
  const headers: Record<string, string | number> = {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  };
  if (filename) {
    headers["Content-Disposition"] = "attachment; filename=\"" + filename + "\"";
  }
  res.writeHead(status, headers);
  res.end(body, "utf8");
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("请求体过大（> 20MB）"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function displayPath(path: string): string {
  const rel = relative(EVALS_DIR, path).replace(/\\/g, "/");
  return rel.startsWith("..") ? path : rel;
}

function ensureLabelsDir(labelsPath: string): void {
  mkdirSync(dirname(labelsPath), { recursive: true });
}

function readLabelsFile(labelsPath: string): { version: number; savedAt: string | null; labels: Record<string, AnyRecord> } {
  if (!existsSync(labelsPath)) return { version: 1, savedAt: null, labels: {} };
  try {
    const parsed = JSON.parse(readFileSync(labelsPath, "utf8")) as Record<string, unknown>;
    const labels = parsed.labels && typeof parsed.labels === "object" && !Array.isArray(parsed.labels)
      ? (parsed.labels as Record<string, AnyRecord>)
      : {};
    return {
      version: typeof parsed.version === "number" ? parsed.version : 1,
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : null,
      labels,
    };
  } catch {
    return { version: 1, savedAt: null, labels: {} };
  }
}

function normalizeExportRows(labelsMap: Record<string, AnyRecord>): AnyRecord[] {
  const rows: AnyRecord[] = [];
  for (const raw of Object.values(labelsMap)) {
    if (!raw || typeof raw !== "object") continue;
    if (!raw.verdict && !raw.note && !(Array.isArray(raw.tags) && raw.tags.length)) continue;
    rows.push({
      trace_id: String(raw.trace_id ?? ""),
      case_id: String(raw.case_id ?? ""),
      session_id: String(raw.session_id ?? ""),
      model: String(raw.model ?? ""),
      experiment: String(raw.experiment ?? ""),
      auto_pass: Boolean(raw.auto_pass),
      verdict: String(raw.verdict ?? ""),
      tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
      note: String(raw.note ?? ""),
      updated_at: String(raw.updated_at ?? new Date().toISOString()),
    });
  }
  rows.sort((a, b) => (String(a.case_id) + String(a.session_id)).localeCompare(String(b.case_id) + String(b.session_id)));
  return rows;
}

function rowsToCsv(rows: AnyRecord[]): string {
  const header = ["trace_id", "case_id", "session_id", "model", "experiment", "auto_pass", "verdict", "tags", "note", "updated_at"];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(header.map((k) => {
      const val = k === "tags" ? (Array.isArray(r.tags) ? r.tags.join("; ") : "") : (r[k] ?? "");
      return "\"" + String(val).replace(/"/g, "\"\"") + "\"";
    }).join(","));
  }
  return "\uFEFF" + lines.join("\n") + "\n";
}

function startServer(options: ServerOptions): void {
  if (options.htmlPath && !existsSync(options.htmlPath)) {
    throw new Error("找不到指定的看诊页 HTML：" + options.htmlPath);
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://" + options.host + ":" + String(options.port));
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/stage2c-live-review.html" || url.pathname === "/index.html")) {
        const html = options.htmlPath
          ? readFileSync(options.htmlPath, "utf8")
          : renderReviewHtml({ mode: "dynamic", cases: [] });
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(html, "utf8"),
        });
        res.end(html, "utf8");
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/health") {
        const runs = scanRunSummaries(options.runsDir);
        jsonResponse(res, 200, {
          ok: true,
          service: "offeru-eval-review-dynamic",
          dynamicMode: !options.htmlPath,
          runsDir: displayPath(options.runsDir),
          runsCount: runs.length,
          labelsPath: displayPath(options.labelsPath),
          labelsFileExists: existsSync(options.labelsPath),
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/runs") {
        const runs = scanRunSummaries(options.runsDir);
        const { groups, fromConfig } = loadAcceptedGroups(options.runsDir);
        jsonResponse(res, 200, {
          ok: true,
          runsDir: displayPath(options.runsDir),
          acceptedFromConfig: fromConfig,
          acceptedGroups: groups,
          runs,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/view") {
        const preset = url.searchParams.get("preset") || undefined;
        const filesParam = url.searchParams.get("files") || "";
        const files = filesParam ? filesParam.split(",").map((s) => s.trim()).filter(Boolean) : [];
        const baseline = url.searchParams.get("baseline") || undefined;
        const projectId = await resolvePhoenixProjectId("http://localhost:6006");
        const data = buildReviewView({
          preset,
          files,
          baseline,
          runsDir: options.runsDir,
          projectId,
        });
        jsonResponse(res, 200, data);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/labels") {
        jsonResponse(res, 200, readLabelsFile(options.labelsPath));
        return;
      }
      if (req.method === "PUT" && url.pathname === "/api/labels") {
        const text = await readBody(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(text || "{}");
        } catch {
          jsonResponse(res, 400, { ok: false, error: "请求体不是合法 JSON" });
          return;
        }
        const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
        const labels = obj.labels && typeof obj.labels === "object" && !Array.isArray(obj.labels) ? obj.labels : null;
        if (!labels) {
          jsonResponse(res, 400, { ok: false, error: "缺少 labels 对象" });
          return;
        }
        const savedAt = new Date().toISOString();
        const payload = { version: 1, savedAt, labels };
        ensureLabelsDir(options.labelsPath);
        const temp = options.labelsPath + ".tmp";
        writeFileSync(temp, JSON.stringify(payload, null, 2) + "\n", "utf8");
        renameSync(temp, options.labelsPath);
        jsonResponse(res, 200, {
          ok: true,
          savedAt,
          path: displayPath(options.labelsPath),
          count: Object.keys(labels).length,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/export") {
        const format = (url.searchParams.get("format") || "json").toLowerCase();
        const stored = readLabelsFile(options.labelsPath);
        if (format === "jsonl") {
          const rows = normalizeExportRows(stored.labels);
          const content = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
          textResponse(res, 200, "application/x-ndjson; charset=utf-8", content, "stage2c-labels.jsonl");
          return;
        }
        if (format === "csv") {
          const rows = normalizeExportRows(stored.labels);
          textResponse(res, 200, "text/csv; charset=utf-8", rowsToCsv(rows), "stage2c-labels.csv");
          return;
        }
        jsonResponse(res, 200, stored);
        return;
      }
      jsonResponse(res, 404, { ok: false, error: "not found" });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      jsonResponse(res, 500, { ok: false, error: message });
    }
  });
  server.on("error", (cause) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error("Local review server error: " + message);
    process.exitCode = 1;
  });
  server.listen(options.port, options.host, () => {
    const runs = scanRunSummaries(options.runsDir);
    console.log("OfferU Eval 动态看诊台已启动：http://" + options.host + ":" + String(options.port) + "/");
    console.log("  模式    : " + (options.htmlPath ? "静态 HTML (" + options.htmlPath + ")" : "动态自动扫描 evals/runs/*.json（已发现 " + String(runs.length) + " 份报告）"));
    console.log("  自动保存: " + options.labelsPath + "（每次打标/笔记自动落盘）");
    console.log("  API     : GET /api/runs · GET /api/view · GET/PUT /api/labels · GET /api/export?format=jsonl|csv");
    console.log("  按 Ctrl+C 停止（仅监听本机回环地址，不暴露公网）。");
  });
}

const options = parseArgs(process.argv.slice(2));
startServer(options);