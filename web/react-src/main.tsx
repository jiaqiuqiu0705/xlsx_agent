import * as React from "react";
import { createRoot } from "react-dom/client";
import { Viewer, Worker } from "@react-pdf-viewer/core";
import { searchPlugin } from "@react-pdf-viewer/search";
import * as XLSX from "xlsx";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.js?url";
import "../styles.css";
import "@react-pdf-viewer/core/lib/styles/index.css";
import "@react-pdf-viewer/search/lib/styles/index.css";

interface WikiPageInfo {
  id: string;
  title: string;
  fileName: string;
  bytes: number;
  updatedAt: string;
}

interface StatusPayload {
  ok: boolean;
  name: string;
  kb: {
    kbDir: string;
    initialized: boolean;
    fileCount: number;
    datasetCount: number;
    aliasCount: number;
  };
  agent: {
    provider: string;
    model: string;
    configured: boolean;
    apiKeySource: string;
  };
  wiki: {
    wikiDir: string;
    exists: boolean;
    pageCount: number;
    pages: WikiPageInfo[];
  };
  sampleQuestions: string[];
}

interface WikiPagePayload {
  ok: boolean;
  page: {
    id: string;
    fileName: string;
    title: string;
    content: string;
    updatedAt: string;
    bytes: number;
  };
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
  | { type: "final"; sessionId: string; answer: string; provenanceRefs?: ProvenanceRef[] }
  | { type: "error"; error: string };

interface ToolStep {
  toolCallId: string;
  toolName: string;
  status: "running" | "ok" | "error";
  preview?: string;
  output?: string;
}

type PreviewSource = {
  fileUrl: string;
  fileName?: string;
  sheetName?: string;
  cellRefs?: string[];
  keywords?: string[];
};

interface XlsxSheetView {
  name: string;
  rows: string[][];
  maxCols: number;
  originalRowCount: number;
  originalColCount: number;
}

interface XlsxMatch {
  sheetIndex: number;
  row: number;
  col: number;
}

type TimelineItem = ThinkingItem | TextItem | ToolItem;

interface ThinkingItem {
  id: string;
  kind: "thinking";
}

interface TextItem {
  id: string;
  kind: "text";
  text: string;
}

interface ToolItem {
  id: string;
  kind: "tool";
  toolCallId: string;
  toolName: string;
  status: "running" | "ok" | "error";
  preview?: string;
  output?: string;
}

interface UserMessage {
  id: string;
  role: "user";
  time: string;
  text: string;
}

interface AssistantMessage {
  id: string;
  role: "assistant";
  time: string;
  timeline: TimelineItem[];
  finalPreviewSources?: PreviewSource[];
}

type ChatMessage = UserMessage | AssistantMessage;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatDate(value: string): string {
  if (!value) return "未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未知";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function markdownToHtml(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const html: string[] = [];
  let inList = false;
  let inCode = false;

  function closeList() {
    if (inList) {
      html.push("</ul>");
      inList = false;
    }
  }

  for (const line of lines) {
    if (line.startsWith("```")) {
      closeList();
      if (inCode) {
        html.push("</code></pre>");
      } else {
        html.push("<pre><code>");
      }
      inCode = !inCode;
      continue;
    }

    if (inCode) {
      html.push(`${escapeHtml(line)}\n`);
      continue;
    }

    if (line.startsWith("# ")) {
      closeList();
      html.push(`<h1>${escapeHtml(line.slice(2))}</h1>`);
    } else if (line.startsWith("## ")) {
      closeList();
      html.push(`<h2>${escapeHtml(line.slice(3))}</h2>`);
    } else if (line.startsWith("### ")) {
      closeList();
      html.push(`<h3>${escapeHtml(line.slice(4))}</h3>`);
    } else if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) {
        html.push("<ul>");
        inList = true;
      }
      html.push(`<li>${escapeHtml(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
    } else if (line.trim().startsWith("|")) {
      closeList();
      html.push(`<pre class="markdown-table">${escapeHtml(line)}</pre>`);
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      html.push(`<p>${escapeHtml(line)}</p>`);
    }
  }

  closeList();
  if (inCode) html.push("</code></pre>");
  return html.join("");
}

function parseEventBlock(block: string): StreamEvent | null {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  try {
    return JSON.parse(dataLines.join("\n")) as StreamEvent;
  } catch {
    return null;
  }
}

function extractKeywordsFromContext(text: string): string[] {
  const keywords: string[] = [];
  const metricPatterns = ["营业收入", "净利润", "营业成本", "总资产", "利润总额"];
  for (const metric of metricPatterns) {
    if (text.includes(metric)) keywords.push(metric);
  }

  const periodMatch = text.match(/(\d{4}年\d{1,2}月|\d{6})/);
  if (periodMatch) keywords.push(periodMatch[1]);

  const entityPatterns = ["普光", "LB1240", "合并"];
  for (const entity of entityPatterns) {
    if (text.includes(entity)) keywords.push(entity);
  }

  return Array.from(new Set(keywords));
}

function extractArtifactPathFromUrl(text: string): string | null {
  const candidates = new Set<string>();
  const markdownUrl = text.match(/\[[^\]]+\]\(([^)]*\/api\/artifact\?[^)]+)\)/i);
  if (markdownUrl?.[1]) candidates.add(markdownUrl[1]);

  const directUrl = text.match(/(?:https?:\/\/[^\s)]+)?\/api\/artifact\?[^)\s]+/i);
  if (directUrl?.[0]) candidates.add(directUrl[0]);

  if (text.includes("/api/artifact?")) {
    candidates.add(text.slice(text.indexOf("/api/artifact?")));
  }

  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate, window.location.origin);
      if (!parsed.pathname.includes("/api/artifact")) continue;
      const pathParam = parsed.searchParams.get("path") || parsed.searchParams.get("id");
      if (pathParam) return pathParam;
    } catch {
      continue;
    }
  }
  return null;
}

interface ExtractedFileRef {
  filePath: string;
  sheetName?: string;
  cellRefs?: string[];
}

function collectFileRefs(obj: unknown, collected: ExtractedFileRef[]): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) collectFileRefs(item, collected);
    return;
  }
  const record = obj as Record<string, unknown>;
  let filePath: string | undefined;
  let sheetName: string | undefined;
  const cellRefs: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") {
      if ((key === "filePath" || key === "file") && /\.(xlsx|xls|pdf)$/i.test(value)) {
        filePath = value;
      }
      if (key === "sheetName" || key === "sheet") {
        sheetName = value;
      }
      if ((key === "requestedRef" || key === "cellRef" || key === "cell") && /^[A-Z]+\d+$/i.test(value)) {
        cellRefs.push(value);
      }
    } else if (value && typeof value === "object") {
      collectFileRefs(value, collected);
    }
  }
  if (filePath) {
    collected.push({ filePath, sheetName, cellRefs: cellRefs.length > 0 ? cellRefs : undefined });
  }
}

function extractFileRefsFromToolOutput(output: string): ExtractedFileRef[] {
  const refs: ExtractedFileRef[] = [];
  try {
    const parsed = JSON.parse(output);
    collectFileRefs(parsed, refs);
  } catch {
    const regex = /(?:filePath|file)["']?\s*[:=]\s*["']([^"']+\.(?:xlsx|xls|pdf))["']/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(output)) !== null) {
      refs.push({ filePath: match[1] });
    }
  }
  return refs;
}

function normalizeSourcePath(value: string): string {
  const cleaned = value.trim().replace(/^`|`$/g, "").replace(/^["']|["']$/g, "");
  const fromArtifactUrl = extractArtifactPathFromUrl(cleaned);
  if (fromArtifactUrl) return normalizeSourcePath(fromArtifactUrl);

  const strippedPrefix = cleaned.replace(/^(来源|file)\s*[：:]\s*/i, "").trim();
  const spacedParts = strippedPrefix.split(/\s+\/\s+/).map((part) => part.trim()).filter(Boolean);
  if (spacedParts.length >= 3) {
    // Typical provenance pattern: "<file path> / <sheet> / <cell|range>"
    return spacedParts.slice(0, spacedParts.length - 2).join("/");
  }

  const fileWithSuffix = strippedPrefix.match(
    /^(.*\.(?:xlsx|xls|pdf|png|jpe?g))(?:\s*(?:\/|\\)\s*[^/\\\n]+){1,2}\s*$/i,
  );
  if (fileWithSuffix?.[1]) {
    return fileWithSuffix[1].trim();
  }

  const directFilePath = strippedPrefix.match(/^(.*\.(?:xlsx|xls|pdf|png|jpe?g))(?:[?#].*)?$/i);
  if (directFilePath?.[1]) {
    return directFilePath[1].trim();
  }

  return strippedPrefix;
}

function extractPreviewRequest(text: string): PreviewSource | null {
  return extractPreviewRequests(text)[0] ?? null;
}

function normalizeCellRef(value: string): string | null {
  const token = value.trim().toUpperCase();
  if (/^[A-Z]{1,4}\d{1,7}$/.test(token)) return token;
  if (/^[A-Z]{1,4}\d{1,7}:[A-Z]{1,4}\d{1,7}$/.test(token)) return token;
  return null;
}

function uniqStrings(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function uniqCellRefs(values?: string[]): string[] | undefined {
  if (!values || values.length === 0) return undefined;
  const normalized = uniqStrings(values)
    .map((value) => normalizeCellRef(value))
    .filter((value): value is string => Boolean(value));
  return normalized.length > 0 ? normalized : undefined;
}

function buildPreviewSource(filePath: string, options?: {
  sheetName?: string;
  cellRefs?: string[];
  keywords?: string[];
}): PreviewSource {
  const normalizedPath = normalizeSourcePath(filePath);
  const fileName = normalizedPath.split(/[\\/]/).pop() || normalizedPath;
  return {
    fileUrl: `/api/artifact?path=${encodeURIComponent(normalizedPath)}`,
    fileName,
    sheetName: options?.sheetName,
    cellRefs: uniqCellRefs(options?.cellRefs),
    keywords: uniqStrings(options?.keywords ?? []),
  };
}

function mergePreviewSources(sources: PreviewSource[]): PreviewSource[] {
  const byFileSheet = new Map<string, PreviewSource>();
  for (const source of sources) {
    if (!source.fileUrl) continue;
    const key = `${source.fileUrl}|${(source.sheetName ?? "").toLowerCase()}`;
    const existing = byFileSheet.get(key);
    if (!existing) {
      byFileSheet.set(key, {
        ...source,
        cellRefs: uniqCellRefs(source.cellRefs),
        keywords: uniqStrings(source.keywords ?? []),
      });
      continue;
    }
    existing.cellRefs = uniqCellRefs([...(existing.cellRefs ?? []), ...(source.cellRefs ?? [])]);
    existing.keywords = uniqStrings([...(existing.keywords ?? []), ...(source.keywords ?? [])]);
    if (!existing.sheetName && source.sheetName) {
      existing.sheetName = source.sheetName;
    }
    if (!existing.fileName && source.fileName) {
      existing.fileName = source.fileName;
    }
  }
  return [...byFileSheet.values()];
}

function filterBareSources(sources: PreviewSource[]): PreviewSource[] {
  const richFiles = new Set<string>();
  for (const source of sources) {
    if (source.sheetName || (source.cellRefs?.length ?? 0) > 0) {
      richFiles.add(source.fileName ?? source.fileUrl);
    }
  }
  return sources.filter((source) => {
    const fileKey = source.fileName ?? source.fileUrl;
    const isBare = !source.sheetName && (source.cellRefs?.length ?? 0) === 0;
    if (!isBare) return true;
    return !richFiles.has(fileKey);
  });
}

function getSheetShortName(sheetName?: string): string {
  if (!sheetName) return "";
  return sheetName.split("-").pop() ?? sheetName;
}

function applyAnswerCellRefs(sources: PreviewSource[], answerText: string): PreviewSource[] {
  const answerRefs = extractCellRefsFromAnswer(answerText);
  if (answerRefs.length === 0) return sources;

  const bySheetShort = new Map<string, string[]>();
  for (const item of answerRefs) {
    const key = item.sheetShortName.toLowerCase();
    const current = bySheetShort.get(key) ?? [];
    bySheetShort.set(key, uniqStrings([...current, ...item.refs]));
  }

  return sources.map((source) => {
    const shortName = getSheetShortName(source.sheetName).toLowerCase();
    if (!shortName) return source;
    const refs = bySheetShort.get(shortName);
    if (!refs?.length) return source;
    return {
      ...source,
      cellRefs: uniqCellRefs(refs),
    };
  });
}

function prioritizeCellRefs(cellRefs: string[] | undefined, answerText: string): string[] | undefined {
  const normalized = uniqCellRefs(cellRefs);
  if (!normalized || normalized.length === 0) return undefined;
  const answerLower = answerText.toLowerCase();
  const mentioned = normalized.filter((ref) => answerLower.includes(ref.toLowerCase()));
  const rest = normalized.filter((ref) => !answerLower.includes(ref.toLowerCase()));
  return [...mentioned, ...rest].slice(0, 8);
}

function scorePreviewSource(source: PreviewSource, answerText: string): number {
  const answerLower = answerText.toLowerCase();
  let score = 0;
  if (source.sheetName) score += 3;
  if ((source.cellRefs?.length ?? 0) > 0) score += 2;
  const shortSheet = getSheetShortName(source.sheetName).toLowerCase();
  if (shortSheet && answerLower.includes(shortSheet)) score += 4;
  if (source.fileName && answerLower.includes(source.fileName.toLowerCase())) score += 2;
  for (const ref of source.cellRefs ?? []) {
    if (answerLower.includes(ref.toLowerCase())) score += 1;
  }
  return score;
}

function extractPreviewRequests(text: string): PreviewSource[] {
  if (!text.trim()) return [];
  const keywords = extractKeywordsFromContext(text);
  const found: PreviewSource[] = [];

  const lineRegex = /^(?:来源|file)\s*[：:]\s*(.+)$/gim;
  let lineMatch: RegExpExecArray | null;
  while ((lineMatch = lineRegex.exec(text)) !== null) {
    const rawPath = normalizeSourcePath(lineMatch[1] ?? "");
    if (!rawPath) continue;
    found.push(buildPreviewSource(rawPath, { keywords }));
  }

  const artifactPath = extractArtifactPathFromUrl(text);
  if (artifactPath) {
    found.push(buildPreviewSource(artifactPath, { keywords }));
  }

  const fileRefs = extractFileRefsFromToolOutput(text);
  for (const ref of fileRefs) {
    found.push(buildPreviewSource(ref.filePath, {
      sheetName: ref.sheetName,
      cellRefs: ref.cellRefs,
      keywords,
    }));
  }

  return mergePreviewSources(found);
}

function buildFinalPreviewSources(params: {
  answerText: string;
  provenanceRefs?: ProvenanceRef[];
  toolOutputs?: string[];
  toolPreviews?: string[];
}): PreviewSource[] {
  const allSources: PreviewSource[] = [];
  const answerText = params.answerText || "";

  for (const ref of params.provenanceRefs ?? []) {
    allSources.push(
      buildPreviewSource(ref.filePath, {
        sheetName: ref.sheetName,
        cellRefs: ref.cellRef ? [ref.cellRef] : undefined,
        keywords: extractKeywordsFromContext(answerText),
      }),
    );
  }

  allSources.push(...extractPreviewRequests(answerText));
  for (const output of params.toolOutputs ?? []) {
    allSources.push(...extractPreviewRequests(output));
  }
  for (const preview of params.toolPreviews ?? []) {
    allSources.push(...extractPreviewRequests(preview));
  }

  const merged = mergePreviewSources(allSources);
  const withAnswerRefs = applyAnswerCellRefs(merged, answerText);
  const withPrioritizedRefs = withAnswerRefs.map((source) => ({
    ...source,
    cellRefs: prioritizeCellRefs(source.cellRefs, answerText),
  }));
  const filtered = filterBareSources(withPrioritizedRefs);

  filtered.sort((a, b) => {
    const scoreA = scorePreviewSource(a, answerText);
    const scoreB = scorePreviewSource(b, answerText);
    if (scoreA !== scoreB) return scoreB - scoreA;
    return (a.fileName ?? "").localeCompare(b.fileName ?? "", "zh-CN");
  });

  return filtered.slice(0, 8);
}

function currentTimeLabel(): string {
  return new Date().toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Extract cell references from the agent's answer text.
 * Patterns matched:
 *   "BB01-资产负债表 / G38"        → { sheetShortName: "资产负债表", refs: ["G38"] }
 *   "（单元格C59）"                → { sheetShortName: "", refs: ["C59"] }
 *   "来源：...BB01-资产负债表 / G38,C59"  → { sheetShortName: "资产负债表", refs: ["G38","C59"] }
 */
function extractCellRefsFromAnswer(text: string): { sheetShortName: string; refs: string[] }[] {
  const results: { sheetShortName: string; refs: string[] }[] = [];
  const seen = new Set<string>();
  const A1 = /\b([A-Z]{1,3})(\d{2,4})\b/g;

  // Find "XX##-SheetName / trailing..." — capture sheet and trailing to end of segment
  const sheetSlashRe = /([A-Z]{2}\d{2}-[^\s\/]+?)\s*\/\s*([^|\n]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = sheetSlashRe.exec(text)) !== null) {
    const fullSheet = m[1];
    if (/\.(xls|pdf)/i.test(fullSheet)) continue;
    const shortName = fullSheet.split("-").pop() ?? fullSheet;
    const trailing = m[2];
    const refs: string[] = [];
    let am: RegExpExecArray | null;
    while ((am = A1.exec(trailing)) !== null) {
      const col = am[1].toUpperCase();
      const row = am[2];
      if (/^[A-Z]{2}\d{2}$/.test(col + row)) continue; // skip sheet IDs like BB01
      const ref = col + row;
      if (!seen.has(ref)) {
        seen.add(ref);
        refs.push(ref);
      }
    }
    if (refs.length > 0) {
      results.push({ sheetShortName: shortName, refs });
    }
  }

  return results;
}

function parseA1Ref(ref: string): { row: number; col: number } | null {
  // Handle range references like "A40:C40" — take start cell
  const single = ref.includes(":") ? ref.split(":")[0] : ref;
  const match = single.match(/^([A-Z]+)(\d+)$/i);
  if (!match) return null;
  const colStr = match[1].toUpperCase();
  const row = parseInt(match[2], 10) - 1;
  if (row < 0) return null;
  let col = 0;
  for (let i = 0; i < colStr.length; i++) {
    col = col * 26 + (colStr.charCodeAt(i) - 64);
  }
  return { row, col: col - 1 };
}

function formatWorksheetCell(cell: XLSX.CellObject | undefined): string {
  if (!cell) return "";
  if (cell.w !== undefined && cell.w !== null) return String(cell.w);
  if (cell.v === undefined || cell.v === null) return "";
  if (cell.t === "d" && cell.v instanceof Date) return cell.v.toISOString();
  return String(cell.v);
}

function readWorksheetForPreview(
  worksheet: XLSX.WorkSheet | undefined,
  maxRows: number,
  maxCols: number,
): {
  rows: string[][];
  maxCols: number;
  originalRowCount: number;
  originalColCount: number;
} {
  if (!worksheet || !worksheet["!ref"]) {
    return {
      rows: [],
      maxCols: 0,
      originalRowCount: 0,
      originalColCount: 0,
    };
  }

  const range = XLSX.utils.decode_range(worksheet["!ref"]);
  const originalRowCount = range.e.r + 1;
  const originalColCount = range.e.c + 1;
  const rowLimit = Math.min(maxRows, originalRowCount);
  const colLimit = Math.min(maxCols, originalColCount);

  // Keep absolute row/column coordinates (including blank rows) so A1 refs
  // map deterministically to rendered positions.
  const rows: string[][] = [];
  for (let rowIndex = 0; rowIndex < rowLimit; rowIndex++) {
    const row: string[] = [];
    for (let colIndex = 0; colIndex < colLimit; colIndex++) {
      const address = XLSX.utils.encode_cell({ r: rowIndex, c: colIndex });
      row.push(formatWorksheetCell(worksheet[address] as XLSX.CellObject | undefined));
    }
    rows.push(row);
  }

  return {
    rows,
    maxCols: colLimit,
    originalRowCount,
    originalColCount,
  };
}

function getPreviewKind(req: PreviewSource | null): "none" | "pdf" | "xlsx" | "unsupported" {
  if (!req?.fileUrl) return "none";
  const name = (req.fileName || "").toLowerCase();
  if (name.endsWith(".pdf")) return "pdf";
  if (name.endsWith(".xlsx") || name.endsWith(".xls")) return "xlsx";
  const decoded = decodeURIComponent(req.fileUrl).toLowerCase();
  if (decoded.includes(".pdf")) return "pdf";
  if (decoded.includes(".xlsx") || decoded.includes(".xls")) return "xlsx";
  return "unsupported";
}

function colLabel(index: number): string {
  let value = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return label;
}

function PdfPreviewPanel(props: {
  sources: PreviewSource[];
  activeIdx: number;
  onSwitch: (idx: number) => void;
  onClose: () => void;
}) {
  const { sources, activeIdx, onSwitch, onClose } = props;
  const request = sources[activeIdx] ?? null;
  const [isLoaded, setIsLoaded] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [current, setCurrent] = React.useState(0);
  const [total, setTotal] = React.useState(0);
  const [xlsxSheets, setXlsxSheets] = React.useState<XlsxSheetView[]>([]);
  const [activeSheet, setActiveSheet] = React.useState(0);
  const [xlsxMatches, setXlsxMatches] = React.useState<XlsxMatch[]>([]);
  const [xlsxPins, setXlsxPins] = React.useState<XlsxMatch[]>([]);
  const [activePinIdx, setActivePinIdx] = React.useState(0);
  const [activePinGroup, setActivePinGroup] = React.useState(0);
  const [pinGroupCounts, setPinGroupCounts] = React.useState<number[]>([]);
  const [xlsxScrollTop, setXlsxScrollTop] = React.useState(0);
  const [xlsxViewportHeight, setXlsxViewportHeight] = React.useState(0);
  const cellRefs = React.useRef<Record<string, HTMLTableCellElement | null>>({});
  const xlsxWrapRef = React.useRef<HTMLDivElement | null>(null);
  const previewKind = React.useMemo(
    () => getPreviewKind(request),
    [request?.fileUrl, request?.fileName],
  );
  const rowHeight = 28;
  const overscanRows = 12;
  // `searchPlugin()` itself uses hooks internally, so it must be called
  // directly in render, not wrapped in another hook callback.
  const searchPluginInstance = searchPlugin();
  const { highlight, clearHighlights, jumpToMatch, jumpToNextMatch, jumpToPreviousMatch } = searchPluginInstance;

  React.useEffect(() => {
    setIsLoaded(false);
    setError(null);
    setCurrent(0);
    setTotal(0);
    setXlsxSheets([]);
    setActiveSheet(0);
    setXlsxMatches([]);
    setXlsxPins([]);
    setActivePinIdx(0);
    setActivePinGroup(0);
    setPinGroupCounts([]);
    setXlsxScrollTop(0);
    cellRefs.current = {};
  }, [request?.fileUrl, request?.fileName, JSON.stringify(request?.keywords || []), JSON.stringify(request?.cellRefs || [])]);

  React.useEffect(() => {
    if (!request || !isLoaded || previewKind !== "pdf") return;
    let cancelled = false;

    async function runHighlight() {
      clearHighlights();
      setCurrent(0);
      setTotal(0);
      const keywords = request.keywords ?? [];
      if (keywords.length === 0) return;

      const flagged = keywords.map((keyword) => ({
        keyword,
        matchCase: false,
        wholeWords: false,
      }));

      try {
        const matches = await highlight(flagged);
        if (cancelled) return;
        const count = Array.isArray(matches) ? matches.length : 0;
        setTotal(count);
        if (count > 0) {
          jumpToMatch(0);
          setCurrent(1);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    }

    runHighlight();
    return () => {
      cancelled = true;
    };
  }, [request, isLoaded, previewKind, highlight, clearHighlights, jumpToMatch]);

  React.useEffect(() => {
    if (!request || previewKind !== "xlsx") return;
    let cancelled = false;
    const controller = new AbortController();

    async function loadWorkbook() {
      setError(null);
      setIsLoaded(false);

      const response = await fetch(request.fileUrl, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`文件下载失败（HTTP ${response.status}）`);
      }

      const buffer = await response.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: "array", cellDates: true });

      // Expand preview bounds when explicit cell refs point beyond defaults.
      const refs = request.cellRefs ?? [];
      let requiredRow = 0;
      let requiredCol = 0;
      for (const ref of refs) {
        const parts = ref.includes(":") ? ref.split(":") : [ref];
        for (const part of parts) {
          const parsed = parseA1Ref(part.trim());
          if (!parsed) continue;
          requiredRow = Math.max(requiredRow, parsed.row + 1);
          requiredCol = Math.max(requiredCol, parsed.col + 1);
        }
      }
      const maxRows = Math.max(5000, Math.min(20000, requiredRow + 50));
      const maxCols = Math.max(80, Math.min(256, requiredCol + 4));

      const sheets = workbook.SheetNames.map((sheetName) => {
        const ws = workbook.Sheets[sheetName];
        const preview = readWorksheetForPreview(ws, maxRows, maxCols);
        return {
          name: sheetName,
          rows: preview.rows,
          maxCols: preview.maxCols,
          originalRowCount: preview.originalRowCount,
          originalColCount: preview.originalColCount,
        };
      });

      if (cancelled) return;
      setXlsxSheets(sheets);
      if (request.sheetName) {
        const targetIndex = sheets.findIndex((s) => s.name === request.sheetName);
        setActiveSheet(targetIndex >= 0 ? targetIndex : 0);
      } else {
        setActiveSheet(0);
      }
      setXlsxScrollTop(0);
      setIsLoaded(true);
    }

    loadWorkbook().catch((err) => {
      if (cancelled) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : String(err));
      setIsLoaded(false);
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [request, previewKind]);

  // Keyword-based matching (skip when we have precise cell refs or sheet targeting)
  React.useEffect(() => {
    if (!request || !isLoaded || previewKind !== "xlsx") return;
    if (request.sheetName || (request.cellRefs ?? []).length > 0) {
      setXlsxMatches([]);
      setCurrent(0);
      setTotal(0);
      return;
    }
    const keywords = (request.keywords ?? [])
      .map((keyword) => keyword.trim())
      .filter((keyword) => keyword.length > 0);
    if (keywords.length === 0) {
      setXlsxMatches([]);
      setCurrent(0);
      setTotal(0);
      return;
    }

    const lowered = keywords.map((keyword) => keyword.toLowerCase());
    const matches: XlsxMatch[] = [];

    for (let sheetIndex = 0; sheetIndex < xlsxSheets.length; sheetIndex++) {
      const sheet = xlsxSheets[sheetIndex];
      for (let rowIndex = 0; rowIndex < sheet.rows.length; rowIndex++) {
        const row = sheet.rows[rowIndex];
        for (let colIndex = 0; colIndex < row.length; colIndex++) {
          const value = (row[colIndex] ?? "").toString().toLowerCase();
          if (!value) continue;
          if (lowered.some((keyword) => value.includes(keyword))) {
            matches.push({ sheetIndex, row: rowIndex, col: colIndex });
          }
        }
      }
    }

    setXlsxMatches(matches);
    setTotal(matches.length);
    setCurrent(matches.length > 0 ? 1 : 0);
    if (matches.length > 0) {
      setActiveSheet(matches[0].sheetIndex);
    }
  }, [request, isLoaded, previewKind, xlsxSheets]);

  // Cell-ref-based pin matching
  React.useEffect(() => {
    if (!request || !isLoaded || previewKind !== "xlsx") return;
    const refs = request.cellRefs ?? [];
    if (refs.length === 0) {
      setXlsxPins([]);
      return;
    }

    const pins: XlsxMatch[] = [];
    const groupCounts: number[] = [];
    const targetSheetIdx = request.sheetName
      ? xlsxSheets.findIndex((s) => s.name === request.sheetName)
      : -1;
    const sheetIdx = targetSheetIdx >= 0 ? targetSheetIdx : 0;

    for (const ref of refs) {
      let count = 0;
      // Handle range refs like "A40:C42" → expand to all cells in range
      if (ref.includes(":")) {
        const parts = ref.split(":");
        const start = parseA1Ref(parts[0]);
        const end = parseA1Ref(parts[1]);
        if (start && end) {
          for (let r = start.row; r <= end.row; r++) {
            for (let c = start.col; c <= end.col; c++) {
              pins.push({ sheetIndex: sheetIdx, row: r, col: c });
              count++;
            }
          }
        }
      } else {
        const parsed = parseA1Ref(ref);
        if (parsed && parsed.row >= 0 && parsed.col >= 0) {
          pins.push({ sheetIndex: sheetIdx, row: parsed.row, col: parsed.col });
          count++;
        }
      }
      groupCounts.push(count);
    }

    setXlsxPins(pins);
    setPinGroupCounts(groupCounts);
    setActivePinGroup(0);
    setActivePinIdx(0);

    // Auto-select the target sheet
    if (targetSheetIdx >= 0) {
      setActiveSheet(targetSheetIdx);
    }
  }, [request, isLoaded, previewKind, xlsxSheets]);

  // Scroll to active pin group when pins or activePinGroup change
  React.useEffect(() => {
    if (xlsxPins.length === 0 || previewKind !== "xlsx" || !isLoaded) return;
    let offset = 0;
    for (let g = 0; g < activePinGroup; g++) offset += pinGroupCounts[g] ?? 0;
    const pin = xlsxPins[offset] ?? xlsxPins[0];
    if (!pin) return;

    if (activeSheet !== pin.sheetIndex) {
      setActiveSheet(pin.sheetIndex);
      return;
    }

    const wrap = xlsxWrapRef.current;
    if (!wrap) return;
    // Vertical scroll: position the pin row near the top 30% of viewport
    const targetTop = Math.max(0, pin.row * rowHeight - Math.floor(wrap.clientHeight * 0.3));
    wrap.scrollTop = targetTop;
    setXlsxScrollTop(targetTop);

    let cancelled = false;
    const key = `${pin.sheetIndex}:${pin.row}:${pin.col}`;
    const focusWhenReady = (attempt = 0) => {
      if (cancelled) return;
      const target = cellRefs.current[key];
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
        return;
      }
      if (attempt < 12) {
        requestAnimationFrame(() => focusWhenReady(attempt + 1));
      }
    };
    requestAnimationFrame(() => focusWhenReady());

    return () => {
      cancelled = true;
    };
  }, [xlsxPins, activePinGroup, pinGroupCounts, previewKind, isLoaded, activeSheet]);

  React.useEffect(() => {
    if (previewKind !== "xlsx") return;
    const wrap = xlsxWrapRef.current;
    if (!wrap) return;

    const updateHeight = () => {
      setXlsxViewportHeight(wrap.clientHeight || 400);
    };
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [previewKind, activeSheet, xlsxSheets.length]);

  const xlsxMatchSet = React.useMemo(() => {
    const set = new Set<string>();
    for (const match of xlsxMatches) {
      set.add(`${match.sheetIndex}:${match.row}:${match.col}`);
    }
    return set;
  }, [xlsxMatches]);

  const xlsxPinSet = React.useMemo(() => {
    const set = new Set<string>();
    for (const pin of xlsxPins) {
      set.add(`${pin.sheetIndex}:${pin.row}:${pin.col}`);
    }
    return set;
  }, [xlsxPins]);

  const currentXlsxPinGroupSet = React.useMemo(() => {
    const set = new Set<string>();
    if (xlsxPins.length === 0 || pinGroupCounts.length === 0) return set;
    let start = 0;
    for (let g = 0; g < activePinGroup; g++) start += pinGroupCounts[g] ?? 0;
    const count = pinGroupCounts[activePinGroup] ?? 0;
    for (let i = start; i < start + count && i < xlsxPins.length; i++) {
      const pin = xlsxPins[i];
      set.add(`${pin.sheetIndex}:${pin.row}:${pin.col}`);
    }
    return set;
  }, [xlsxPins, activePinGroup, pinGroupCounts]);

  const currentXlsxMatchKey = React.useMemo(() => {
    if (current <= 0 || current > xlsxMatches.length) return null;
    const match = xlsxMatches[current - 1];
    return `${match.sheetIndex}:${match.row}:${match.col}`;
  }, [current, xlsxMatches]);

  React.useEffect(() => {
    if (previewKind !== "xlsx" || !isLoaded || current <= 0 || current > xlsxMatches.length) return;
    const match = xlsxMatches[current - 1];
    if (activeSheet !== match.sheetIndex) {
      setActiveSheet(match.sheetIndex);
      return;
    }
    const wrap = xlsxWrapRef.current;
    if (wrap) {
      const targetTop = Math.max(0, match.row * rowHeight - Math.floor(wrap.clientHeight * 0.5));
      wrap.scrollTop = targetTop;
      setXlsxScrollTop(wrap.scrollTop);
    }
    const key = `${match.sheetIndex}:${match.row}:${match.col}`;
    let cancelled = false;
    const focusWhenReady = (attempt = 0) => {
      if (cancelled) return;
      const target = cellRefs.current[key];
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
        return;
      }
      if (attempt < 12) {
        requestAnimationFrame(() => focusWhenReady(attempt + 1));
      }
    };
    requestAnimationFrame(() => focusWhenReady());
    return () => {
      cancelled = true;
    };
  }, [previewKind, current, xlsxMatches, activeSheet, isLoaded]);

  if (sources.length === 0) {
    return (
      <div className="preview-empty">
        <p>点击聊天中的来源链接预览报表文件</p>
      </div>
    );
  }

  if (previewKind === "unsupported") {
    return (
      <div className="preview-empty">
        <p>当前文件格式暂不支持预览。</p>
        <p className="muted">{request.fileName || request.fileUrl}</p>
      </div>
    );
  }

  if (previewKind === "xlsx") {
    const sheet = xlsxSheets[activeSheet];
    const totalRows = sheet?.rows.length ?? 0;
    const viewportH = xlsxViewportHeight || 400;
    const visibleRowCount = Math.max(1, Math.ceil(viewportH / rowHeight) + overscanRows * 2);
    const startRow = Math.max(0, Math.floor(xlsxScrollTop / rowHeight) - overscanRows);
    const endRow = Math.min(totalRows, startRow + visibleRowCount);
    const virtualRows = sheet ? sheet.rows.slice(startRow, endRow) : [];
    const topSpacerHeight = startRow * rowHeight;
    const bottomSpacerHeight = Math.max(0, (totalRows - endRow) * rowHeight);
    const cellRefLabels = request.cellRefs ?? [];
    return (
      <div className="xlsx-preview-panel">
        <div className="pdf-preview-toolbar">
          <span className="preview-file-name">{request.fileName || "Excel 预览"}</span>
          {request.sheetName && <span className="preview-sheet-name">{request.sheetName}</span>}
          {/* Cell-ref navigation buttons */}
          {cellRefLabels.length > 0 && (
            <div className="preview-pin-nav">
              <button
                type="button"
                className="preview-nav-btn"
                disabled={cellRefLabels.length <= 1}
                onClick={() => {
                  const nextGroup = (activePinGroup - 1 + cellRefLabels.length) % cellRefLabels.length;
                  setActivePinGroup(nextGroup);
                  // Set activePinIdx to first pin of this group
                  let offset = 0;
                  for (let g = 0; g < nextGroup; g++) offset += pinGroupCounts[g] ?? 1;
                  setActivePinIdx(offset);
                }}
              >
                ‹
              </button>
              <span className="preview-pin-info">
                {cellRefLabels.length > 1
                  ? `${activePinGroup + 1}/${cellRefLabels.length} (${cellRefLabels[activePinGroup] ?? cellRefLabels[0]})`
                  : cellRefLabels[0]}
              </span>
              <button
                type="button"
                className="preview-nav-btn"
                disabled={cellRefLabels.length <= 1}
                onClick={() => {
                  const nextGroup = (activePinGroup + 1) % cellRefLabels.length;
                  setActivePinGroup(nextGroup);
                  let offset = 0;
                  for (let g = 0; g < nextGroup; g++) offset += pinGroupCounts[g] ?? 1;
                  setActivePinIdx(offset);
                }}
              >
                ›
              </button>
            </div>
          )}
          <button type="button" className="preview-close-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        {sources.length > 1 && (
          <div className="preview-source-list">
            {sources.map((src, idx) => {
              const shortName = src.fileName || src.fileUrl.split("/").pop() || "文件";
              const label = [shortName, src.sheetName, ...(src.cellRefs ?? [])].filter(Boolean).join(" / ");
              return (
                <button
                  key={`src-${idx}`}
                  type="button"
                  className={`preview-source-item ${idx === activeIdx ? "active" : ""}`}
                  onClick={() => onSwitch(idx)}
                  title={label}
                >
                  <span className="preview-source-dot">{idx === activeIdx ? "●" : "○"}</span>
                  <span className="preview-source-label">{label}</span>
                </button>
              );
            })}
          </div>
        )}

        {!isLoaded && !error && (
          <div className="preview-empty">
            <p>正在加载 Excel…</p>
          </div>
        )}

        {sheet && (
          <div className="xlsx-preview-body">
            <div className="xlsx-sheet-tabs">
              {xlsxSheets.map((item, index) => (
                <button
                  type="button"
                  key={item.name}
                  className={`xlsx-sheet-tab ${index === activeSheet ? "active" : ""}`}
                  onClick={() => setActiveSheet(index)}
                >
                  {item.name}
                </button>
              ))}
            </div>
            <div className="xlsx-table-meta">
              预览行列：{sheet.rows.length} 行 × {sheet.maxCols} 列
              {(sheet.originalRowCount > sheet.rows.length || sheet.originalColCount > sheet.maxCols)
                ? `（原始约 ${sheet.originalRowCount} 行 × ${sheet.originalColCount} 列）`
                : ""}
            </div>
            <div
              className="xlsx-table-wrap"
              ref={xlsxWrapRef}
              onScroll={(event) => {
                const target = event.currentTarget;
                setXlsxScrollTop(target.scrollTop);
              }}
            >
              <table className="xlsx-table">
                <thead>
                  <tr>
                    <th className="xlsx-sticky-col xlsx-sticky-corner">#</th>
                    {Array.from({ length: sheet.maxCols }).map((_, colIndex) => (
                      <th key={`h-${colIndex}`}>{colLabel(colIndex)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {topSpacerHeight > 0 && (
                    <tr className="xlsx-spacer-row">
                      <td colSpan={sheet.maxCols + 1} style={{ height: `${topSpacerHeight}px` }}></td>
                    </tr>
                  )}

                  {virtualRows.map((row, virtualIndex) => {
                    const rowIndex = startRow + virtualIndex;
                    return (
                      <tr key={`r-${rowIndex}`} style={{ height: `${rowHeight}px` }}>
                        <th className="xlsx-sticky-col xlsx-sticky-row-num">{rowIndex + 1}</th>
                        {Array.from({ length: sheet.maxCols }).map((_, colIndex) => {
                          const value = row[colIndex] ?? "";
                          const cellKey = `${activeSheet}:${rowIndex}:${colIndex}`;
                          const isMatch = xlsxMatchSet.has(cellKey);
                          const isCurrent = currentXlsxMatchKey === cellKey;
                          const isPin = xlsxPinSet.has(cellKey);
                          const isPinCurrent = currentXlsxPinGroupSet.has(cellKey);
                          return (
                            <td
                              key={cellKey}
                              ref={(node) => {
                                cellRefs.current[cellKey] = node;
                              }}
                              className={[
                                isPin ? "xlsx-cell-pin" : "",
                                isPinCurrent ? "xlsx-cell-pin-current" : "",
                                isMatch && !isPin ? "xlsx-cell-match" : "",
                                isCurrent && !isPin ? "xlsx-cell-match-current" : "",
                              ].filter(Boolean).join(" ")}
                            >
                              {value}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}

                  {bottomSpacerHeight > 0 && (
                    <tr className="xlsx-spacer-row">
                      <td colSpan={sheet.maxCols + 1} style={{ height: `${bottomSpacerHeight}px` }}></td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {error && (
          <div className="preview-error">
            <p>无法加载 Excel</p>
            <p className="muted">{error}</p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pdf-preview-panel">
      <div className="pdf-preview-toolbar">
        <span className="preview-file-name">{request.fileName || "文件预览"}</span>
        <span className="preview-match-info">{total === 0 ? "0/0" : `${current}/${total}`}</span>
        <button
          type="button"
          className="preview-nav-btn"
          disabled={total === 0}
          onClick={() => {
            jumpToPreviousMatch();
            setCurrent((value) => Math.max(1, value - 1));
          }}
        >
          ‹
        </button>
        <button
          type="button"
          className="preview-nav-btn"
          disabled={total === 0}
          onClick={() => {
            jumpToNextMatch();
            setCurrent((value) => Math.min(total, value + 1));
          }}
        >
          ›
        </button>
        <button type="button" className="preview-close-btn" onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="pdf-preview-viewer">
        <Worker workerUrl={workerUrl}>
          <Viewer
            fileUrl={request.fileUrl}
            plugins={[searchPluginInstance]}
            onDocumentLoad={() => {
              setIsLoaded(true);
              setError(null);
            }}
            onError={(viewerError: Error) => {
              setError(viewerError.message || "文件加载失败");
              setIsLoaded(false);
            }}
          />
        </Worker>
      </div>

      {error && (
        <div className="preview-error">
          <p>无法加载 PDF</p>
          <p className="muted">{error}</p>
        </div>
      )}
    </div>
  );
}

function App() {
  const [status, setStatus] = React.useState<StatusPayload | null>(null);
  const [selectedWikiId, setSelectedWikiId] = React.useState<string | null>(null);
  const [wikiHtml, setWikiHtml] = React.useState<string>('<p class="muted">选择一篇 wiki 页面，在这里预览知识库说明。</p>');
  const [sessionId, setSessionId] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [question, setQuestion] = React.useState("");
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [hubWidth, setHubWidth] = React.useState(340);
  const [previewSources, setPreviewSources] = React.useState<PreviewSource[]>([]);
  const [activeSourceIdx, setActiveSourceIdx] = React.useState(0);
  const dividerRef = React.useRef<HTMLDivElement | null>(null);
  const messagesRef = React.useRef<HTMLDivElement | null>(null);
  const idCounter = React.useRef(0);
  const liveStreamRef = React.useRef<{
    assistantId: string | null;
    toolMap: Record<string, string>;
    lastToolOutput: string;
    assistantText: string;
    toolOutputs: string[];
    toolPreviews: string[];
  }>({
    assistantId: null,
    toolMap: {},
    lastToolOutput: "",
    assistantText: "",
    toolOutputs: [],
    toolPreviews: [],
  });

  const nextId = React.useCallback(() => {
    const id = `${Date.now().toString(36)}-${idCounter.current.toString(36)}`;
    idCounter.current += 1;
    return id;
  }, []);

  const updateAssistantTimeline = React.useCallback((assistantId: string, updater: (timeline: TimelineItem[]) => TimelineItem[]) => {
    setMessages((prev) =>
      prev.map((message) => {
        if (message.role !== "assistant" || message.id !== assistantId) return message;
        return {
          ...message,
          timeline: updater(message.timeline),
        };
      }),
    );
  }, []);

  const updateAssistantFinalSources = React.useCallback((assistantId: string, sources: PreviewSource[]) => {
    setMessages((prev) =>
      prev.map((message) => {
        if (message.role !== "assistant" || message.id !== assistantId) return message;
        return {
          ...message,
          finalPreviewSources: sources,
        };
      }),
    );
  }, []);

  const loadWikiPage = React.useCallback(async (pageId: string) => {
    if (!pageId) return;
    setSelectedWikiId(pageId);
    setWikiHtml('<p class="muted">正在读取 wiki 页面…</p>');
    const response = await fetch(`/api/wiki/${encodeURIComponent(pageId)}`);
    const payload = (await response.json()) as WikiPagePayload & { error?: string };
    if (!response.ok) {
      throw new Error(payload.error || "读取 wiki 页面失败");
    }

    setWikiHtml(
      `
      <div class="wiki-viewer-meta">
        <span>${escapeHtml(payload.page.fileName)}</span>
        <span>${formatBytes(payload.page.bytes)} · ${formatDate(payload.page.updatedAt)}</span>
      </div>
      <div class="markdown-preview">${markdownToHtml(payload.page.content)}</div>
      `,
    );
  }, []);

  const fetchStatus = React.useCallback(async () => {
    const response = await fetch("/api/status");
    const payload = (await response.json()) as StatusPayload & { error?: string };
    if (!response.ok) {
      throw new Error(payload.error || "获取状态失败");
    }
    setStatus(payload);
  }, []);

  React.useEffect(() => {
    setMessages([]);
    fetchStatus().catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  }, [fetchStatus]);

  React.useEffect(() => {
    if (!status?.wiki?.pages?.length) {
      setWikiHtml('<p class="muted">尚未发现 <code>kb/wiki</code> 页面。</p><p class="muted">运行 <code>npm run kb:curate</code> 后，这里会展示 Agent 生成的 wiki。</p>');
      return;
    }

    const pageExists = selectedWikiId && status.wiki.pages.some((page) => page.id === selectedWikiId);
    const pageId = pageExists ? selectedWikiId! : status.wiki.pages[0].id;
    loadWikiPage(pageId).catch((err) => {
      setWikiHtml(`<p class="error-text">${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`);
    });
  }, [status, selectedWikiId, loadWikiPage]);

  React.useEffect(() => {
    const container = messagesRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [messages]);

  React.useEffect(() => {
    const divider = dividerRef.current;
    if (!divider) return;

    let isResizing = false;
    let startX = 0;
    let startWidth = 0;
    const minWidth = 220;
    const maxWidth = 600;

    const onMouseMove = (event: MouseEvent) => {
      if (!isResizing) return;
      const delta = event.clientX - startX;
      const width = Math.max(minWidth, Math.min(maxWidth, startWidth + delta));
      setHubWidth(width);
    };

    const onMouseUp = () => {
      if (!isResizing) return;
      isResizing = false;
      divider.classList.remove("active");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    const onMouseDown = (event: MouseEvent) => {
      isResizing = true;
      startX = event.clientX;
      startWidth = hubWidth;
      divider.classList.add("active");
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      event.preventDefault();
    };

    divider.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);

    return () => {
      divider.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, [hubWidth]);

  const submitAgentStream = React.useCallback(async (input: string) => {
    const userMessage: UserMessage = {
      id: nextId(),
      role: "user",
      time: currentTimeLabel(),
      text: input,
    };
    const assistantId = nextId();
    const assistantMessage: AssistantMessage = {
      id: assistantId,
      role: "assistant",
      time: currentTimeLabel(),
      timeline: [{ id: nextId(), kind: "thinking" }],
    };
    liveStreamRef.current = {
      assistantId,
      toolMap: {},
      lastToolOutput: "",
      assistantText: "",
      toolOutputs: [],
      toolPreviews: [],
    };

    setMessages((prev) => [...prev, userMessage, assistantMessage]);

    const response = await fetch("/api/agent/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: input,
        sessionId,
        provider: status?.agent?.provider,
        model: status?.agent?.model,
      }),
    });

    if (!response.ok || !response.body) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(payload.error || "流式请求失败");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split(/\n\n/);
      buffer = blocks.pop() || "";

      for (const block of blocks) {
        const event = parseEventBlock(block);
        if (!event) continue;

        if (event.type === "meta") {
          setSessionId(event.sessionId || null);
          continue;
        }

        if (event.type === "text_delta") {
          const stream = liveStreamRef.current;
          if (!stream.assistantId) continue;
          stream.assistantText += event.delta || "";
          updateAssistantTimeline(stream.assistantId, (timeline) => {
            const clean = timeline.filter((item) => item.kind !== "thinking");
            const last = clean.at(-1);
            if (last?.kind === "text") {
              return [...clean.slice(0, -1), { ...last, text: `${last.text}${event.delta || ""}` }];
            }
            return [...clean, { id: nextId(), kind: "text", text: event.delta || "" }];
          });
          continue;
        }

        if (event.type === "tool_start") {
          const stream = liveStreamRef.current;
          if (!stream.assistantId) continue;
          if (event.step.preview?.trim()) {
            stream.toolPreviews.push(event.step.preview);
          }
          const toolItemId = nextId();
          stream.toolMap[event.step.toolCallId] = toolItemId;
          updateAssistantTimeline(stream.assistantId, (timeline) => {
            const clean = timeline.filter((item) => item.kind !== "thinking");
            return [
              ...clean,
              {
                id: toolItemId,
                kind: "tool",
                toolCallId: event.step.toolCallId,
                toolName: event.step.toolName || "tool",
                status: "running",
                preview: event.step.preview,
                output: event.step.output,
              },
            ];
          });
          continue;
        }

        if (event.type === "tool_update" || event.type === "tool_end") {
          const stream = liveStreamRef.current;
          if (!stream.assistantId) continue;
          if (event.step.preview?.trim()) {
            stream.toolPreviews.push(event.step.preview);
          }
          if (event.type === "tool_end" && event.step.output) {
            stream.lastToolOutput = event.step.output;
            stream.toolOutputs.push(event.step.output);
          }
          const mappedId = stream.toolMap[event.step.toolCallId];
          updateAssistantTimeline(stream.assistantId, (timeline) =>
            timeline.map((item) => {
              if (item.kind !== "tool") return item;
              if (mappedId && item.id !== mappedId) return item;
              if (!mappedId && item.toolCallId !== event.step.toolCallId) return item;
              return {
                ...item,
                status: event.step.status || item.status,
                preview: event.step.preview || item.preview,
                output: event.step.output || item.output,
                toolName: event.step.toolName || item.toolName,
              };
            }),
          );
          continue;
        }

        if (event.type === "final") {
          setSessionId(event.sessionId || null);
          const stream = liveStreamRef.current;
          if (!stream.assistantId) continue;
          const finalAnswerText = event.answer?.trim() ? event.answer : stream.assistantText;
          updateAssistantTimeline(stream.assistantId, (timeline) => {
            const clean = timeline.filter((item) => item.kind !== "thinking");
            const hasText = clean.some((item) => item.kind === "text" && item.text.trim());
            if (!hasText && finalAnswerText.trim()) {
              return [...clean, { id: nextId(), kind: "text", text: finalAnswerText }];
            }
            return clean;
          });

          const finalSources = buildFinalPreviewSources({
            answerText: finalAnswerText,
            provenanceRefs: event.provenanceRefs ?? [],
            toolOutputs: stream.toolOutputs.length > 0 ? stream.toolOutputs : [stream.lastToolOutput],
            toolPreviews: stream.toolPreviews,
          });

          if (finalSources.length > 0) {
            updateAssistantFinalSources(stream.assistantId, finalSources);
            setPreviewSources(finalSources);
            setActiveSourceIdx(0);
          } else {
            updateAssistantFinalSources(stream.assistantId, []);
          }
          continue;
        }

        if (event.type === "error") {
          const stream = liveStreamRef.current;
          if (stream.assistantId) {
            updateAssistantTimeline(stream.assistantId, (timeline) => timeline.filter((item) => item.kind !== "thinking"));
          }
          throw new Error(event.error || "Agent 执行失败");
        }
      }

      if (done) break;
    }
  }, [nextId, sessionId, status?.agent?.provider, status?.agent?.model, updateAssistantTimeline, updateAssistantFinalSources]);

  const handleSubmit = React.useCallback(async () => {
    const input = question.trim();
    if (!input || busy) return;
    setBusy(true);
    setError("");
    setQuestion("");

    try {
      await submitAgentStream(input);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [question, busy, submitAgentStream]);

  const handleReset = React.useCallback(async () => {
    setSessionId(null);
    setMessages([]);
    setError("");
    setPreviewSources([]);
    setActiveSourceIdx(0);
    await fetch("/api/session/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).catch(() => undefined);
  }, []);

  const sessionHint = React.useMemo(() => {
    const configuredText = status?.agent?.configured
      ? `DeepSeek 已配置（${status.agent.apiKeySource === "file" ? "从本地文件自动读取" : "环境变量"}）`
      : "DeepSeek 未配置";
    const currentSession = sessionId ? `会话 ${sessionId.slice(0, 8)}` : "新会话";
    return `Agent 模式 · ${configuredText} · ${currentSession}`;
  }, [status, sessionId]);

  const agentBadgeText = status?.agent
    ? (status.agent.configured
      ? `Agent: ${status.agent.provider} / ${status.agent.model}`
      : "Agent: 未配置")
    : "Agent 加载中";
  const kbBadgeText = status?.kb
    ? (status.kb.initialized
      ? `KB: ${status.kb.fileCount} 份报表 / ${status.kb.datasetCount} 个数据集`
      : "KB: 尚未构建")
    : "KB 检查中";

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-pill">
          <span className="brand-dot"></span>
          <span>Report KB Agent</span>
        </div>
        <div className="topbar-actions">
          <span className={`top-badge ${status && !status.kb.initialized ? "is-warning" : ""}`.trim()}>
            {kbBadgeText}
          </span>
          <span className={`top-badge ${status && !status.agent.configured ? "is-warning" : ""}`.trim()}>
            {agentBadgeText}
          </span>
          <button
            type="button"
            className="ghost-button"
            onClick={() => {
              setError("");
              fetchStatus().catch((err) => {
                setError(err instanceof Error ? err.message : String(err));
              });
            }}
          >
            Refresh
          </button>
        </div>
      </header>

      <main className="workspace">
        <aside className="hub-panel" style={{ width: `${hubWidth}px` }}>
          <div className="hub-head">
            <div>
              <p className="eyebrow">PROJECT HUB</p>
              <h2>知识库 + Wiki + 问数 Agent</h2>
            </div>
          </div>

          <div className="hub-scroll">
            <section className="hub-section">
              <div className="section-title-row">
                <h3>Agent Wiki</h3>
                <span className="mini-badge">{status?.wiki?.pageCount ? `${status.wiki.pageCount} 页` : "未生成"}</span>
              </div>
              <div className="wiki-pages">
                {(status?.wiki?.pages || []).map((page) => (
                  <button
                    key={page.id}
                    className={`wiki-page ${selectedWikiId === page.id ? "active" : ""}`.trim()}
                    type="button"
                    onClick={() => {
                      loadWikiPage(page.id).catch((err) => {
                        setWikiHtml(`<p class="error-text">${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`);
                      });
                    }}
                  >
                    <span>{page.title}</span>
                    <small>{formatBytes(page.bytes)} · {formatDate(page.updatedAt)}</small>
                  </button>
                ))}
              </div>
              <article className="wiki-viewer" dangerouslySetInnerHTML={{ __html: wikiHtml }} />
            </section>

            <div className="cards">
              <div className={`card capability-card ${status?.kb?.initialized ? "ready" : "pending"}`}>
                <div className="card-title-row">
                  <h3>① 报表知识库</h3>
                  <span className="mini-badge">{status?.kb?.initialized ? "已构建" : "待构建"}</span>
                </div>
                <p>{status?.kb?.fileCount ?? 0} 份报表，{status?.kb?.datasetCount ?? 0} 个数据集，{status?.kb?.aliasCount ?? 0} 个别名。</p>
                <p className="muted">
                  {status?.kb?.initialized ? status.kb.kbDir : "请先运行 npm run kb:build，或直接运行 npm run kb:curate 自动构建。"}
                </p>
              </div>
              <div className={`card capability-card ${status?.wiki?.pageCount ? "ready" : "pending"}`}>
                <div className="card-title-row">
                  <h3>② Agent Wiki</h3>
                  <span className="mini-badge">{status?.wiki?.pageCount ? `${status.wiki.pageCount} 页` : "待生成"}</span>
                </div>
                <p>{status?.wiki?.pageCount ? "已接入 kb/wiki，可预览总览、主体、模板、指标和演示脚本。" : "还没有 wiki 页面。"}</p>
                <p className="muted">{status?.wiki?.pageCount ? status.wiki.wikiDir : "运行 npm run kb:curate 生成 Agent Wiki。"}</p>
              </div>
              <div className={`card capability-card ${status?.agent?.configured ? "ready" : "pending"}`}>
                <div className="card-title-row">
                  <h3>③ 问数 Agent</h3>
                  <span className="mini-badge">{status?.agent?.configured ? "可演示" : "未配置"}</span>
                </div>
                <p>{status?.agent ? `${status.agent.provider} / ${status.agent.model}` : "加载中"}</p>
                <p className="muted">
                  {status?.agent?.configured ? "支持流式回答和 cell/range provenance。" : "缺少 DeepSeek API 配置，Agent 模式会报错。"}
                </p>
              </div>
            </div>

            <section className="hub-section">
              <h3>示例问法</h3>
              <div className="chips">
                {(status?.sampleQuestions || []).map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    className="chip"
                    onClick={() => setQuestion(sample)}
                  >
                    {sample}
                  </button>
                ))}
              </div>
            </section>
          </div>
        </aside>

        <div ref={dividerRef} className="panel-divider" title="拖拽调整面板宽度">
          <div className="divider-line"></div>
        </div>

        <section className="chat-stage">
          <div className="window-shell">
            <div className="window-topbar">
              <div className="window-dots">
                <span></span><span></span><span></span>
              </div>
              <div className="window-title">SESSION: REPORT Q&amp;A WORKBENCH</div>
              <div className="window-actions">
                <button type="button" className="ghost-button" onClick={handleReset}>Reset</button>
              </div>
            </div>

            <div className="window-toolbar">
              <span className="hint">{sessionHint}</span>
            </div>

            <div className="chat-preview-row">
              <div ref={messagesRef} className="messages">
                {messages.length === 0 && (
                  <div className="empty-state">
                    <h3>准备好了</h3>
                    <p>从左侧看知识库与 Wiki，再在这里直接发起问数或 Agent 演示。</p>
                  </div>
                )}

                {messages.map((message) => (
                  <article key={message.id} className={`message ${message.role}`}>
                    <div className="message-meta">
                      {message.role === "user" ? `你 · ${message.time}` : `Report Agent · ${message.time}`}
                    </div>
                    <div className="message-body">
                      {message.role === "user" && (
                        <div className="message-copy">{message.text}</div>
                      )}
                      {message.role === "assistant" && (
                        <div className="stream-timeline">
                          {message.timeline.map((item) => {
                            if (item.kind === "thinking") {
                              return (
                                <div key={item.id} className="stream-thinking">
                                  <span className="thinking-dot"></span>
                                  <span>Agent 正在思考…</span>
                                </div>
                              );
                            }

                            if (item.kind === "text") {
                              const preview = extractPreviewRequest(item.text);
                              return (
                                <div key={item.id}>
                                  <div
                                    className="stream-text message-copy markdown-preview"
                                    dangerouslySetInnerHTML={{ __html: markdownToHtml(item.text) }}
                                  />
                                  {preview && (
                                    <a
                                      href="#"
                                      className="provenance-link"
                                      onClick={(event) => {
                                        event.preventDefault();
                                        setPreviewSources([preview]);
                                        setActiveSourceIdx(0);
                                      }}
                                    >
                                      预览: {preview.fileName || "来源文件"}
                                    </a>
                                  )}
                                </div>
                              );
                            }

                            const toolPreview = extractPreviewRequest(item.output || "");
                            return (
                              <div
                                key={item.id}
                                className={`stream-step ${item.status === "ok" ? "done" : item.status === "error" ? "error" : ""}`}
                              >
                                <details open={item.status !== "ok"}>
                                  <summary className="stream-step-header">
                                    <span className={`step-status ${item.status}`}>{item.status}</span>
                                    <span className="stream-step-label">
                                      {item.status === "error" ? "调用失败 " : "调用工具 "}
                                      <strong>{item.toolName || "tool"}</strong>
                                      {item.preview ? ` — ${item.preview}` : ""}
                                    </span>
                                  </summary>
                                  {!!item.output && (
                                    <div className="stream-step-body">
                                      <pre>{item.output}</pre>
                                      {toolPreview && (
                                        <a
                                          href="#"
                                          className="provenance-link"
                                          onClick={(event) => {
                                            event.preventDefault();
                                            setPreviewSources([toolPreview]);
                                            setActiveSourceIdx(0);
                                          }}
                                        >
                                          预览: {toolPreview.fileName || "来源文件"}
                                        </a>
                                      )}
                                    </div>
                                  )}
                                </details>
                              </div>
                            );
                          })}
                          {(message.finalPreviewSources?.length ?? 0) > 0 && (
                            <div className="message-copy">
                              {message.finalPreviewSources!.map((source, index) => {
                                const shortName = source.fileName || source.fileUrl.split("/").pop() || "来源文件";
                                const label = [shortName, source.sheetName, ...(source.cellRefs ?? [])]
                                  .filter(Boolean)
                                  .join(" / ");
                                const prefix = message.finalPreviewSources!.length > 1 ? `来源${index + 1}` : "来源";
                                return (
                                  <div key={`final-source-${message.id}-${index}`}>
                                    <a
                                      href="#"
                                      className="provenance-link"
                                      onClick={(event) => {
                                        event.preventDefault();
                                        setPreviewSources(message.finalPreviewSources ?? []);
                                        setActiveSourceIdx(index);
                                      }}
                                    >
                                      预览{prefix}: {label}
                                    </a>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                ))}
              </div>

              <div className={`preview-panel ${previewSources.length > 0 ? "open" : ""}`.trim()}>
                <PdfPreviewPanel
                  sources={previewSources}
                  activeIdx={activeSourceIdx}
                  onSwitch={setActiveSourceIdx}
                  onClose={() => { setPreviewSources([]); setActiveSourceIdx(0); }}
                />
              </div>
            </div>

            <form
              className="composer"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSubmit();
              }}
            >
              <div className="composer-box">
                <textarea
                  rows={2}
                  placeholder="输入问题，按 Enter 发送，Shift+Enter 换行..."
                  value={question}
                  disabled={busy}
                  onChange={(event) => setQuestion(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void handleSubmit();
                    }
                  }}
                ></textarea>
                <button type="submit" id="submitBtn" className="submit-button" aria-label="发送" disabled={busy}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="22" y1="2" x2="11" y2="13"></line>
                    <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
                  </svg>
                </button>
              </div>
              <div className="composer-footer">
                <span className="error-text">{error}</span>
              </div>
            </form>
          </div>
        </section>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(<App />);
