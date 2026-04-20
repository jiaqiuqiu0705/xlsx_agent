import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createReportAgent, loadKnowledgeBase } from "./agent-host.js";
import { runQuestion } from "./entrypoint.js";
import type { PipelineResult } from "./entrypoint.js";
import type { LoadedKnowledgeBase } from "./agent-host.js";
import { resolveReportAgentRuntime } from "./llm-config.js";
import { resolveKbArtifacts } from "./kb/map-resolver.js";

type DemoMode = "deterministic" | "agent";

interface WebServerOptions {
  host: string;
  port: number;
  kbDir: string;
}

interface WikiPageInfo {
  id: string;
  title: string;
  fileName: string;
  bytes: number;
  updatedAt: string;
}

interface RequestPayload {
  question?: string;
  sessionId?: string;
  provider?: string;
  model?: string;
}

interface TranscriptItem {
  role: "user" | "assistant";
  content: string;
}

interface ToolStep {
  toolCallId: string;
  toolName: string;
  status: "running" | "ok" | "error";
  args?: unknown;
  preview?: string;
  output?: string;
}

interface ProvenanceRef {
  filePath: string;
  sheetName?: string;
  cellRef?: string;
}

type StreamEvent =
  | { type: "meta"; sessionId: string; provider: string; model: string; apiKeySource: string }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_start"; step: ToolStep }
  | { type: "tool_update"; step: ToolStep }
  | { type: "tool_end"; step: ToolStep }
  | { type: "final"; sessionId: string; answer: string; transcript: TranscriptItem[]; steps: ToolStep[]; provenanceRefs: ProvenanceRef[] }
  | { type: "error"; error: string };

interface SessionRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  busy: boolean;
  provider: string;
  modelId: string;
  apiKeySource: string;
  agent: ReturnType<typeof createReportAgent>["agent"];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const reactWebRoot = path.resolve(__dirname, "../web/react-dist");
const legacyWebRoot = path.resolve(__dirname, "../web");
const webRoot = fs.existsSync(path.join(reactWebRoot, "index.html")) ? reactWebRoot : legacyWebRoot;
const kbCache = new Map<string, LoadedKnowledgeBase>();
const sessions = new Map<string, SessionRecord>();
const sampleQuestions = [
  "示例复杂报表里有哪些表？各表主要包含哪些字段？",
  "在“9-分支机构利润表.xlsx”里，‘营业收入’对应哪一行/列？请给出单元格/区域来源。",
  "在“8-费用统计表.xlsx”里，‘费用合计’是多少？请给出单元格/区域来源。",
];
const wikiPageOrder = [
  "README.md",
  "entities.md",
  "templates.md",
  "metrics.md",
  "demo-playbook.md",
];

function parseArgs(argv: string[]): WebServerOptions {
  let host = process.env.HOST?.trim() || "127.0.0.1";
  let port = Number(process.env.PORT ?? 3000);
  let kbDir = process.env.KB_DIR?.trim() || "./kb";

  const args = argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--host" && args[index + 1]) {
      host = args[++index];
    } else if (arg === "--port" && args[index + 1]) {
      port = Number(args[++index]);
    } else if (arg === "--kb" && args[index + 1]) {
      kbDir = args[++index];
    }
  }

  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`Invalid port: ${port}`);
  }

  return { host, port, kbDir };
}

function getKnowledgeBase(kbDir: string): LoadedKnowledgeBase {
  const resolved = path.resolve(kbDir);
  const cached = kbCache.get(resolved);
  if (cached) return cached;

  const loaded = loadKnowledgeBase(resolved);
  kbCache.set(resolved, loaded);
  return loaded;
}

function buildKbSummary(kbDir: string) {
  const resolvedKbDir = path.resolve(kbDir);
  const artifacts = resolveKbArtifacts(resolvedKbDir);
  if (!artifacts) {
    return {
      kbDir: resolvedKbDir,
      initialized: false,
      fileCount: 0,
      datasetCount: 0,
      aliasCount: 0,
      mapSource: "none",
      workbookMapPath: null,
      samplePeriods: [],
      sampleEntities: [],
    };
  }

  const { workbookMap } = getKnowledgeBase(kbDir);
  const periods = Array.from(new Set(workbookMap.files.map((file) => file.period))).sort();
  const entities = Array.from(
    new Set(workbookMap.files.map((file) => file.entitySemantic.entityDisplayName)),
  ).sort((a, b) => a.localeCompare(b, "zh-CN"));

  return {
    kbDir: resolvedKbDir,
    initialized: true,
    mapSource: artifacts.source,
    workbookMapPath: artifacts.workbookMapPath,
    fileCount: workbookMap.files.length,
    datasetCount: workbookMap.datasets.length,
    aliasCount: Object.keys(workbookMap.aliases).length,
    samplePeriods: periods,
    sampleEntities: entities,
  };
}

function getWikiDir(kbDir: string): string {
  return path.join(path.resolve(kbDir), "wiki");
}

function getMarkdownTitle(content: string, fallback: string): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || fallback.replace(/\.md$/i, "");
}

function readWikiPages(kbDir: string): WikiPageInfo[] {
  const wikiDir = getWikiDir(kbDir);
  if (!fs.existsSync(wikiDir)) return [];

  const existing = new Set(
    fs.readdirSync(wikiDir)
      .filter((fileName) => fileName.endsWith(".md"))
      .filter((fileName) => fs.statSync(path.join(wikiDir, fileName)).isFile()),
  );

  const ordered = [
    ...wikiPageOrder.filter((fileName) => existing.has(fileName)),
    ...Array.from(existing).filter((fileName) => !wikiPageOrder.includes(fileName)).sort((a, b) => a.localeCompare(b)),
  ];

  return ordered.map((fileName) => {
    const filePath = path.join(wikiDir, fileName);
    const stat = fs.statSync(filePath);
    const content = fs.readFileSync(filePath, "utf-8");
    return {
      id: fileName.replace(/\.md$/i, ""),
      title: getMarkdownTitle(content, fileName),
      fileName,
      bytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
    };
  });
}

function buildWikiSummary(kbDir: string) {
  const wikiDir = getWikiDir(kbDir);
  const pages = readWikiPages(kbDir);
  const factPackPath = path.join(wikiDir, "fact-pack.json");
  return {
    wikiDir,
    exists: fs.existsSync(wikiDir),
    pageCount: pages.length,
    hasFactPack: fs.existsSync(factPackPath),
    pages,
  };
}

function readWikiPage(kbDir: string, pageId: string) {
  const wikiDir = getWikiDir(kbDir);
  const normalized = pageId.endsWith(".md") ? pageId : `${pageId}.md`;
  const allowed = new Set(readWikiPages(kbDir).map((page) => page.fileName));
  if (!allowed.has(normalized)) {
    throw new Error(`Wiki page not found: ${pageId}`);
  }

  const filePath = path.join(wikiDir, normalized);
  const content = fs.readFileSync(filePath, "utf-8");
  const stat = fs.statSync(filePath);
  return {
    id: normalized.replace(/\.md$/i, ""),
    fileName: normalized,
    title: getMarkdownTitle(content, normalized),
    content,
    updatedAt: stat.mtime.toISOString(),
    bytes: stat.size,
  };
}

function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "application/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    default:
      return "text/plain; charset=utf-8";
  }
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendText(res: http.ServerResponse, statusCode: number, message: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(message),
    "Cache-Control": "no-store",
  });
  res.end(message);
}

function startEventStream(res: http.ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
}

function writeStreamEvent(res: http.ServerResponse, event: StreamEvent): void {
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

async function readJsonBody(req: http.IncomingMessage): Promise<RequestPayload> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) return {};

  const raw = Buffer.concat(chunks).toString("utf-8");
  return JSON.parse(raw) as RequestPayload;
}

function renderPipelineSummary(result: PipelineResult): string {
  if (result.clarification) {
    return `需要澄清：${result.clarification.question}`;
  }

  if (result.answer) {
    const answer = result.answer.displayValue ?? String(result.answer.value ?? "未知");
    const provenance = result.answer.provenance[0];
    if (!provenance) return `答案：${answer}`;
    return `答案：${answer}\n来源：${provenance.file} / ${provenance.sheet} / ${provenance.cell ?? provenance.range ?? "-"}`;
  }

  return `执行失败：${result.error ?? "未知错误"}`;
}

function extractTextContent(message: unknown): string {
  if (!message || typeof message !== "object" || !("content" in message)) return "";
  const content = (message as { content?: Array<{ type?: string; text?: string; thinking?: string }> }).content ?? [];
  return content
    .map((entry) => {
      if (entry.type === "text") return entry.text ?? "";
      if (entry.type === "thinking") return entry.thinking ?? "";
      return "";
    })
    .filter(Boolean)
    .join("");
}

function buildTranscript(messages: unknown[]): TranscriptItem[] {
  const transcript: TranscriptItem[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object" || !("role" in message)) continue;
    const role = (message as { role?: string }).role;
    if (role !== "user" && role !== "assistant") continue;
    const content = extractTextContent(message).trim();
    if (!content) continue;
    transcript.push({ role, content } as TranscriptItem);
  }
  return transcript;
}

function trimPreview(value: unknown, limit = 280): string | undefined {
  if (value === undefined) return undefined;
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return raw.length > limit ? `${raw.slice(0, limit)}…` : raw;
}

function collectProvenanceRefs(steps: ToolStep[]): ProvenanceRef[] {
  const refs: ProvenanceRef[] = [];
  const seen = new Set<string>();

  for (const step of steps) {
    if (!step.output) continue;
    try {
      const parsed = JSON.parse(step.output);
      // First pass: extract workbookId → filePath map from route results
      const workbookPathMap = new Map<string, string>();
      extractWorkbookPathMap(parsed, workbookPathMap);
      // Second pass: collect refs with context-aware matching
      collectRefsFromObj(parsed, refs, seen, workbookPathMap);
    } catch {
      // not JSON, skip
    }
  }

  return refs;
}

function extractWorkbookPathMap(obj: unknown, map: Map<string, string>): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) extractWorkbookPathMap(item, map);
    return;
  }
  const record = obj as Record<string, unknown>;
  const wbId = typeof record.workbookId === "string" ? record.workbookId : undefined;
  const fp = typeof record.filePath === "string" ? record.filePath : undefined;
  if (wbId && fp && /\.(xlsx|xls|pdf)$/i.test(fp)) {
    if (!map.has(wbId)) map.set(wbId, fp);
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") extractWorkbookPathMap(value, map);
  }
}

function collectRefsFromObj(
  obj: unknown,
  refs: ProvenanceRef[],
  seen: Set<string>,
  workbookPathMap: Map<string, string>,
): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) collectRefsFromObj(item, refs, seen, workbookPathMap);
    return;
  }
  const record = obj as Record<string, unknown>;
  let filePath: string | undefined;
  let sheetName: string | undefined;
  let cellRef: string | undefined;

  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") {
      if ((key === "filePath" || key === "file") && /\.(xlsx|xls|pdf)$/i.test(value)) {
        filePath = value;
      }
      if (key === "sheetName" || key === "sheet") sheetName = value;
      if (key === "requestedRef" || key === "cellRef" || key === "cell") cellRef = value;
    } else if (value && typeof value === "object") {
      collectRefsFromObj(value, refs, seen, workbookPathMap);
    }
  }

  // If we have sheetName but no filePath, try to resolve via workbookId
  if (!filePath && sheetName && typeof record.workbookId === "string") {
    filePath = workbookPathMap.get(record.workbookId);
  }

  if (filePath) {
    const key = `${filePath}|${sheetName ?? ""}|${cellRef ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push({ filePath, sheetName, cellRef });
    }
  }
}

function stringifyToolOutput(value: unknown, limit = 12_000): string | undefined {
  if (value === undefined) return undefined;
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return raw.length > limit ? `${raw.slice(0, limit)}\n…[truncated]` : raw;
}

function getSession(
  sessionId: string | undefined,
  options: { kbDir: string; provider?: string; model?: string },
): SessionRecord {
  if (sessionId) {
    const existing = sessions.get(sessionId);
    if (!existing) {
      throw new Error(`Unknown sessionId: ${sessionId}`);
    }
    return existing;
  }

  const createdAt = new Date().toISOString();
  const { agent, provider, modelId, apiKeySource } = createReportAgent({
    kbDir: options.kbDir,
    provider: options.provider,
    model: options.model,
  });
  const id = crypto.randomUUID();
  const session: SessionRecord = {
    id,
    createdAt,
    updatedAt: createdAt,
    busy: false,
    provider,
    modelId,
    apiKeySource,
    agent,
  };
  sessions.set(id, session);
  return session;
}

async function runAgentTurn(session: SessionRecord, question: string) {
  if (session.busy) {
    throw new Error("The selected session is busy. Please retry in a moment.");
  }

  session.busy = true;
  session.updatedAt = new Date().toISOString();

  const steps: ToolStep[] = [];
  let assistantText = "";

  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      assistantText += event.assistantMessageEvent.delta;
      return;
    }

    if (event.type === "tool_execution_start") {
      steps.push({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: "running",
        args: event.args,
      });
      return;
    }

    if (event.type === "tool_execution_end") {
      const current = steps.find((item) => item.toolCallId === event.toolCallId);
      const output = stringifyToolOutput(event.result?.details ?? event.result?.content);
      if (current) {
        current.status = event.isError ? "error" : "ok";
        current.output = output;
        current.preview = trimPreview(output);
      } else {
        steps.push({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          status: event.isError ? "error" : "ok",
          output,
          preview: trimPreview(output),
        });
      }
    }
  });

  try {
    await session.agent.prompt(question);
  } finally {
    unsubscribe();
    session.busy = false;
    session.updatedAt = new Date().toISOString();
  }

  const transcript = buildTranscript(session.agent.state.messages as unknown[]);
  const answer = assistantText.trim() || transcript.filter((item) => item.role === "assistant").at(-1)?.content || "";

  return {
    sessionId: session.id,
    answer,
    provider: session.provider,
    model: session.modelId,
    apiKeySource: session.apiKeySource,
    transcript,
    steps,
  };
}

async function runAgentTurnStream(
  session: SessionRecord,
  question: string,
  emit: (event: StreamEvent) => void,
): Promise<void> {
  if (session.busy) {
    throw new Error("The selected session is busy. Please retry in a moment.");
  }

  session.busy = true;
  session.updatedAt = new Date().toISOString();

  const steps: ToolStep[] = [];
  let assistantText = "";

  emit({
    type: "meta",
    sessionId: session.id,
    provider: session.provider,
    model: session.modelId,
    apiKeySource: session.apiKeySource,
  });

  const unsubscribe = session.agent.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      assistantText += event.assistantMessageEvent.delta;
      emit({ type: "text_delta", delta: event.assistantMessageEvent.delta });
      return;
    }

    if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_delta") {
      emit({ type: "thinking_delta", delta: event.assistantMessageEvent.delta });
      return;
    }

    if (event.type === "tool_execution_start") {
      const step: ToolStep = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: "running",
        args: event.args,
      };
      steps.push(step);
      emit({ type: "tool_start", step });
      return;
    }

    if (event.type === "tool_execution_update") {
      const current = steps.find((item) => item.toolCallId === event.toolCallId);
      const output = stringifyToolOutput(event.partialResult?.details ?? event.partialResult?.content);
      const step: ToolStep = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: "running",
        output,
        preview: trimPreview(output),
      };

      if (current) {
        current.output = output;
        current.preview = step.preview;
      } else {
        steps.push(step);
      }
      emit({ type: "tool_update", step: current ?? step });
      return;
    }

    if (event.type === "tool_execution_end") {
      const current = steps.find((item) => item.toolCallId === event.toolCallId);
      const output = stringifyToolOutput(event.result?.details ?? event.result?.content);
      const step: ToolStep = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: event.isError ? "error" : "ok",
        output,
        preview: trimPreview(output),
      };

      if (current) {
        current.status = step.status;
        current.output = step.output;
        current.preview = step.preview;
      } else {
        steps.push(step);
      }
      emit({ type: "tool_end", step: current ?? step });
    }
  });

  try {
    await session.agent.prompt(question);
  } finally {
    unsubscribe();
    session.busy = false;
    session.updatedAt = new Date().toISOString();
  }

  const transcript = buildTranscript(session.agent.state.messages as unknown[]);
  const answer = assistantText.trim() || transcript.filter((item) => item.role === "assistant").at(-1)?.content || "";
  const provenanceRefs = collectProvenanceRefs(steps);
  emit({
    type: "final",
    sessionId: session.id,
    answer,
    transcript,
    steps,
    provenanceRefs,
  });
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const requested = url.pathname === "/" ? "/index.html" : url.pathname;
  const safePath = path.normalize(requested).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(webRoot, safePath);

  if (!filePath.startsWith(webRoot) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    sendText(res, 404, "Not found");
    return;
  }

  const content = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": getContentType(filePath),
    "Content-Length": content.length,
    "Cache-Control": "no-store",
  });
  res.end(content);
}

function normalizeArtifactInput(rawPath: string): string {
  const decoded = decodeURIComponent(rawPath).trim();
  let normalized = decoded.replace(/^`|`$/g, "").replace(/^["']|["']$/g, "");

  const artifactUrlMatch = normalized.match(/(?:https?:\/\/[^\s)]+)?\/api\/artifact\?[^)\s]+/i);
  if (artifactUrlMatch?.[0]) {
    try {
      const parsed = new URL(artifactUrlMatch[0], "http://localhost");
      const pathParam = parsed.searchParams.get("path") || parsed.searchParams.get("id");
      if (pathParam) normalized = pathParam;
    } catch {
      // Ignore malformed URLs and continue with raw content.
    }
  }

  normalized = normalized.replace(/^file:\/\//i, "");
  normalized = normalized.replace(/^(来源|file)\s*[：:]\s*/i, "").trim();
  const provenanceSuffix = normalized.match(
    /^(.*\.(?:xlsx|xls|pdf|png|jpe?g))(?:\s*(?:\/|\\)\s*[^/\\\n]+){1,2}\s*$/i,
  );
  if (provenanceSuffix?.[1]) {
    normalized = provenanceSuffix[1].trim();
  }
  return normalized;
}

function toHeaderSafeFilename(name: string): { ascii: string; encoded: string } {
  const sanitized = name.replace(/[\r\n"]/g, "_");
  const ascii = sanitized.replace(/[^\x20-\x7E]/g, "_") || "file";
  return {
    ascii,
    encoded: encodeURIComponent(sanitized),
  };
}

function resolveArtifactPath(rawPath: string, resolvedKbDir: string): string {
  const normalized = normalizeArtifactInput(rawPath);
  if (path.isAbsolute(normalized)) {
    return path.resolve(normalized);
  }

  let relative = normalized.replace(/\\/g, "/").replace(/^\/+/, "");
  if (relative === "kb") relative = "";
  if (relative.startsWith("kb/")) relative = relative.slice(3);

  return path.resolve(resolvedKbDir, relative);
}

function isPathInside(baseDir: string, targetPath: string): boolean {
  const relative = path.relative(baseDir, targetPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/api/status") {
    const kb = buildKbSummary(options.kbDir);
    const wiki = buildWikiSummary(options.kbDir);
    const agentRuntime = resolveReportAgentRuntime();
    sendJson(res, 200, {
      ok: true,
      name: "Report KB Agent Web Demo",
      modes: ["deterministic", "agent"] satisfies DemoMode[],
      kb,
      agent: {
        provider: agentRuntime.provider,
        model: agentRuntime.modelId,
        configured: !!agentRuntime.apiKey || agentRuntime.provider !== "deepseek",
        apiKeySource: agentRuntime.apiKeySource,
      },
      wiki,
      sampleQuestions,
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/wiki") {
    sendJson(res, 200, {
      ok: true,
      wiki: buildWikiSummary(options.kbDir),
    });
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/api/wiki/")) {
    const pageId = decodeURIComponent(url.pathname.slice("/api/wiki/".length));
    const page = readWikiPage(options.kbDir, pageId);
    sendJson(res, 200, {
      ok: true,
      page,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/ask") {
    const payload = await readJsonBody(req);
    const question = payload.question?.trim();
    if (!question) {
      sendJson(res, 400, { ok: false, error: "question is required" });
      return;
    }

    const { workbookMap, filePaths } = getKnowledgeBase(options.kbDir);
    const result = runQuestion(question, workbookMap, filePaths);
    sendJson(res, 200, {
      ok: true,
      mode: "deterministic" satisfies DemoMode,
      question,
      summary: renderPipelineSummary(result),
      result,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/agent") {
    const payload = await readJsonBody(req);
    const question = payload.question?.trim();
    if (!question) {
      sendJson(res, 400, { ok: false, error: "question is required" });
      return;
    }

    const session = getSession(payload.sessionId, {
      kbDir: options.kbDir,
      provider: payload.provider,
      model: payload.model,
    });

    const response = await runAgentTurn(session, question);
    sendJson(res, 200, {
      ok: true,
      mode: "agent" satisfies DemoMode,
      question,
      ...response,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/agent/stream") {
    const payload = await readJsonBody(req);
    const question = payload.question?.trim();
    if (!question) {
      sendJson(res, 400, { ok: false, error: "question is required" });
      return;
    }

    const session = getSession(payload.sessionId, {
      kbDir: options.kbDir,
      provider: payload.provider,
      model: payload.model,
    });

    startEventStream(res);
    try {
      await runAgentTurnStream(session, question, (event) => writeStreamEvent(res, event));
    } catch (error) {
      writeStreamEvent(res, {
        type: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      res.end();
    }
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/api/artifact")) {
    const idParam = url.searchParams.get("id");
    const pathParam = url.searchParams.get("path");

    if (!idParam && !pathParam) {
      sendJson(res, 400, { ok: false, error: "id or path query parameter is required" });
      return;
    }

    const resolvedKbDir = path.resolve(options.kbDir);
    const { filePaths } = getKnowledgeBase(options.kbDir);
    const indexedFilePaths = new Set(
      Object.values(filePaths).map((filePath) => path.resolve(filePath)),
    );

    const artifactPath = idParam && filePaths[idParam]
      ? path.resolve(filePaths[idParam])
      : resolveArtifactPath(idParam ?? pathParam!, resolvedKbDir);
    const inKbDir = isPathInside(resolvedKbDir, artifactPath);
    const inIndexedFiles = indexedFilePaths.has(artifactPath);
    if (!inKbDir && !inIndexedFiles) {
      sendJson(res, 403, { ok: false, error: "Path traversal not allowed" });
      return;
    }

    if (!fs.existsSync(artifactPath) || fs.statSync(artifactPath).isDirectory()) {
      sendJson(res, 404, { ok: false, error: "File not found" });
      return;
    }

    const ext = path.extname(artifactPath).toLowerCase();
    const contentTypes: Record<string, string> = {
      ".pdf": "application/pdf",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".xls": "application/vnd.ms-excel",
      ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
    const contentType = contentTypes[ext] || "application/octet-stream";
    const content = fs.readFileSync(artifactPath);
    const fileName = path.basename(artifactPath);
    const safeName = toHeaderSafeFilename(fileName);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": content.length,
      "Cache-Control": "no-store",
      "Content-Disposition": `inline; filename="${safeName.ascii}"; filename*=UTF-8''${safeName.encoded}`,
    });
    res.end(content);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/session/reset") {
    const payload = await readJsonBody(req);
    if (payload.sessionId) {
      sessions.delete(payload.sessionId);
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        await handleApiRequest(req, res, options);
        return;
      }

      serveStatic(req, res);
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  server.listen(options.port, options.host, () => {
    const kb = buildKbSummary(options.kbDir);
    console.log(`[web-demo] listening on http://${options.host}:${options.port}`);
    console.log(`[web-demo] KB files: ${kb.fileCount}, datasets: ${kb.datasetCount}`);
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
