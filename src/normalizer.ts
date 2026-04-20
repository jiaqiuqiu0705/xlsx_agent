/**
 * Query normalizer: extracts structured query parameters from natural language.
 *
 * Parses a user's natural language question to extract entity, period, metric,
 * comparison, and intent information. This is the first step in the QA pipeline.
 *
 * The normalizer uses pattern matching and keyword extraction rather than LLM
 * calls, making it deterministic and fast.
 */

import type {
  NormalizedQuery,
  TurnIntent,
  ComparisonMode,
} from "./runtime/types.js";

// ---------------------------------------------------------------------------
// Period extraction
// ---------------------------------------------------------------------------

/**
 * Extract period information from a question string.
 *
 * Recognized patterns:
 * - "2024年7月" → periodSlot "202407"
 * - "2024年全年" / "2024年年报" → periodSlot "202413"
 * - "2024年" → periodSlot "2024" (year-only, triggers ambiguity)
 * - "202407" → periodSlot "202407"
 */
function extractPeriod(question: string): Pick<NormalizedQuery, "periodText" | "periodSlot"> {
  // "YYYY年M月" or "YYYY年MM月"
  const monthMatch = question.match(/(\d{4})年(\d{1,2})月/);
  if (monthMatch) {
    const year = monthMatch[1];
    const month = monthMatch[2].padStart(2, "0");
    return {
      periodSlot: `${year}${month}`,
      periodText: `${year}年${parseInt(monthMatch[2])}月`,
    };
  }

  // "YYYY年全年" or "YYYY年年报"
  const annualMatch = question.match(/(\d{4})年(全年|年报)/);
  if (annualMatch) {
    return {
      periodSlot: `${annualMatch[1]}13`,
      periodText: `${annualMatch[1]}年年报`,
    };
  }

  // "YYYY年" alone → year-only (triggers ambiguity guard)
  const yearOnlyMatch = question.match(/(\d{4})年/);
  if (yearOnlyMatch) {
    return {
      periodSlot: yearOnlyMatch[1],
      periodText: `${yearOnlyMatch[1]}年`,
    };
  }

  // Pure period code: "202407"
  const codeMatch = question.match(/\b(\d{4}(0[1-9]|1[0-2]|13))\b/);
  if (codeMatch) {
    return {
      periodSlot: codeMatch[1],
      periodText: codeMatch[1],
    };
  }

  return {};
}

// ---------------------------------------------------------------------------
// Entity extraction
// ---------------------------------------------------------------------------

const ENTITY_QUERY_PREFIXES = [
  "请问",
  "请帮我",
  "帮我",
  "帮忙",
  "我想知道",
  "想知道",
  "告诉我",
  "查询",
  "查下",
  "查一下",
  "查看",
  "统计",
  "分析",
  "计算",
  "问下",
  "问一下",
  "关于",
  "有关",
  "请",
];

const ENTITY_METRIC_HINTS = [
  "收入",
  "利润",
  "成本",
  "费用",
  "经费",
  "投入",
  "拨款",
  "现金流",
  "资产",
  "负债",
  "余额",
  "占比",
  "比例",
  "同比",
  "环比",
  "金额",
  "指标",
];

function normalizeEntityCandidate(raw: string): string {
  let text = raw
    .trim()
    .replace(/^[「『“"'`（\(\[]+/, "")
    .replace(/[」』”"'`\)\]）]+$/, "")
    .replace(/[，。！？；：、,.!?;:]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let changed = true;
  while (changed && text.length >= 2) {
    changed = false;
    for (const prefix of ENTITY_QUERY_PREFIXES) {
      if (text.startsWith(prefix) && text.length > prefix.length + 1) {
        text = text.slice(prefix.length).trim();
        changed = true;
        break;
      }
    }
  }

  if (text.endsWith("的") && text.length > 2) {
    text = text.slice(0, -1).trim();
  }

  return text;
}

function isLikelyMetricPhrase(text: string): boolean {
  if (!text) return true;
  if (text.endsWith("表")) return true;
  if (ENTITY_METRIC_HINTS.some((hint) => text.includes(hint))) return true;
  return false;
}

/**
 * Extract entity from question.
 * Uses structural cues from the question instead of fixed entity dictionaries.
 */
function extractEntity(question: string): string | undefined {
  // Common alphanumeric IDs like DEMO_1240 / RPT-2024-01.
  const idMatch = question.match(/\b([A-Za-z][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)\b/);
  if (idMatch) {
    return idMatch[1];
  }

  // Explicit scope suffixes often denote entity variants, e.g. "示例合并口径".
  const scopedChineseMatch = question.match(/([\u4e00-\u9fff]{2,20}(?:合并|单体))/);
  if (scopedChineseMatch) {
    return scopedChineseMatch[1];
  }

  // Possessive pattern: "X的Y是多少" where X is often entity scope.
  const possessiveMatch = question.match(/([\u4e00-\u9fffA-Za-z0-9_-]{2,30})的[\u4e00-\u9fffA-Za-z0-9_-]{2,30}/);
  if (possessiveMatch) {
    const candidate = normalizeEntityCandidate(possessiveMatch[1]);
    if (candidate.length >= 2 && !isLikelyMetricPhrase(candidate)) {
      return candidate;
    }
  }

  // Candidate before a period expression, e.g. "夏荷店2024年7月...".
  const beforePeriodMatch = question.match(
    /([\u4e00-\u9fffA-Za-z0-9_-]{2,30})\s*(?:在)?\s*\d{4}年(?:\d{1,2}月|年报|全年)?/,
  );
  if (beforePeriodMatch) {
    const candidate = normalizeEntityCandidate(beforePeriodMatch[1]);
    if (candidate.length >= 2 && !isLikelyMetricPhrase(candidate)) {
      return candidate;
    }
  }

  // Pure numeric entity codes (e.g., "5160"), while avoiding year-like patterns.
  const numCodeMatch = question.match(/(?:^|\s|的)(\d{4,8})(?:\s|的|在|$)/);
  if (numCodeMatch) {
    const code = numCodeMatch[1];
    // Avoid confusing with year/period codes (e.g., 2024年 or 202407).
    const yearPattern = new RegExp(`${code}年`);
    const monthCodeLike = /^20\d{2}(0[1-9]|1[0-2]|13)$/.test(code);
    if (!yearPattern.test(question) && !monthCodeLike) {
      return code;
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Metric extraction
// ---------------------------------------------------------------------------

const METRIC_PATTERNS: Array<{ keywords: string[]; metricText: string }> = [
  { keywords: ["现金流量净额占", "经营活动产生的现金流量净额"], metricText: "经营活动产生的现金流量净额" },
  { keywords: ["现金流入"], metricText: "经营活动现金流入" },
  { keywords: ["营业收入"], metricText: "营业收入" },
  { keywords: ["营业利润"], metricText: "营业利润" },
  { keywords: ["净利润"], metricText: "净利润" },
  { keywords: ["利润总额"], metricText: "利润总额" },
  { keywords: ["营业成本"], metricText: "营业成本" },
  { keywords: ["资产总计"], metricText: "资产总计" },
  { keywords: ["负债合计"], metricText: "负债合计" },
  { keywords: ["现金流量净额"], metricText: "经营活动产生的现金流量净额" },
];

const METRIC_QUERY_WORDS = [
  "请问",
  "帮我",
  "帮忙",
  "我想知道",
  "想知道",
  "告诉我",
  "查询",
  "查下",
  "查一下",
  "查看",
  "统计",
  "分析",
  "计算",
  "问下",
  "问一下",
  "给我",
  "关于",
  "多少",
  "是多少",
  "是什么",
  "情况",
  "数据",
  "值",
  "结果",
  "有多少",
  "的吗",
  "吗",
  "呢",
  "的",
  "了",
  "请",
  "一下",
];

const METRIC_NON_METRIC_WORDS = new Set([
  "你好",
  "您好",
  "谢谢",
  "再见",
  "报表",
  "财务报表",
  "财务",
  "报表数据",
]);

const METRIC_HINT_KEYWORDS = [
  "收入",
  "利润",
  "成本",
  "费用",
  "经费",
  "投入",
  "拨款",
  "现金流",
  "资产",
  "负债",
  "余额",
  "合计",
  "总额",
  "产量",
  "销量",
  "金额",
  "指标",
  "数量",
  "率",
];

const METRIC_TRAILING_WORDS = [
  "是多少",
  "有多少",
  "是什么",
  "是什么呢",
  "是多少呢",
  "是多少啊",
  "有多少呢",
  "有多少啊",
  "情况",
  "数据",
  "结果",
  "多少",
  "值",
  "是",
  "吗",
  "呢",
];

function normalizeMetricCandidate(candidate: string): string {
  let normalized = candidate.trim();
  if (!normalized) return "";

  normalized = normalized.replace(/^(关于|有关|的)/, "").trim();

  let changed = true;
  while (changed && normalized.length >= 2) {
    changed = false;
    for (const suffix of METRIC_TRAILING_WORDS) {
      if (normalized.endsWith(suffix) && normalized.length > suffix.length + 1) {
        normalized = normalized.slice(0, -suffix.length).trim();
        changed = true;
        break;
      }
    }
  }

  return normalized;
}

function metricCandidateScore(candidate: string): number {
  let score = 0;
  let hintHits = 0;
  for (const keyword of METRIC_HINT_KEYWORDS) {
    if (candidate.includes(keyword)) hintHits += 1;
  }
  score += hintHits * 3;

  // "xx利润表/报表" is often a scope label, not a metric itself.
  if (candidate.includes("报表")) score -= 8;
  if (candidate.endsWith("表")) score -= 6;
  if (candidate.length > 10) score -= (candidate.length - 10);
  if (candidate.length <= 6) score += 1;

  return score;
}

function pickBestMetricCandidate(candidates: string[]): string | undefined {
  if (candidates.length === 0) return undefined;
  const ranked = [...candidates].sort((a, b) => {
    const scoreDiff = metricCandidateScore(b) - metricCandidateScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    return a.length - b.length;
  });
  return ranked[0];
}

function pickBestPatternMetric(question: string): string | undefined {
  const matched: Array<{ metricText: string; keywordLength: number }> = [];

  for (const pattern of METRIC_PATTERNS) {
    let maxKeywordLength = 0;
    for (const keyword of pattern.keywords) {
      if (question.includes(keyword)) {
        maxKeywordLength = Math.max(maxKeywordLength, keyword.length);
      }
    }
    if (maxKeywordLength > 0) {
      matched.push({
        metricText: pattern.metricText,
        keywordLength: maxKeywordLength,
      });
    }
  }

  if (matched.length === 0) return undefined;

  matched.sort((a, b) => {
    if (b.keywordLength !== a.keywordLength) return b.keywordLength - a.keywordLength;
    return b.metricText.length - a.metricText.length;
  });

  return matched[0].metricText;
}

function mergePatternAndFallbackMetric(
  patternMetric: string | undefined,
  fallbackMetric: string | undefined,
): string | undefined {
  if (!patternMetric) return fallbackMetric;
  if (!fallbackMetric) return patternMetric;
  if (patternMetric === fallbackMetric) return patternMetric;

  // Keep broader scoped phrase when it still semantically contains canonical metric,
  // e.g. fallback "外卖业务净利润" vs pattern "净利润".
  if (
    fallbackMetric.length > patternMetric.length &&
    fallbackMetric.includes(patternMetric) &&
    !fallbackMetric.includes("报表") &&
    !fallbackMetric.endsWith("表")
  ) {
    return fallbackMetric;
  }

  return patternMetric;
}

function extractMetricFallback(question: string, entityText?: string): string | undefined {
  let text = question;

  // Remove period-like tokens first so they do not pollute metric candidates.
  text = text
    .replace(/\d{4}年\d{1,2}月/g, " ")
    .replace(/\d{4}年(全年|年报)/g, " ")
    .replace(/\d{4}年/g, " ")
    .replace(/\b\d{4}(0[1-9]|1[0-2]|13)\b/g, " ");

  // Remove detected entity text first.
  if (entityText) {
    text = text.split(entityText).join(" ");
  }
  // Remove common alphanumeric entity IDs such as LB1240.
  text = text.replace(/\b[A-Za-z]{1,}\d{2,}\b/g, " ");

  // Remove frequent query scaffolding and comparison words.
  for (const word of METRIC_QUERY_WORDS) {
    text = text.split(word).join(" ");
  }
  text = text
    .replace(/[，。！？；：、,.!?;:]/g, " ")
    .replace(/同比|环比/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const rawCandidates = text.match(/[\u4e00-\u9fffA-Za-z]{2,30}/g) ?? [];
  const candidates = Array.from(new Set(rawCandidates))
    .map((candidate) => normalizeMetricCandidate(candidate))
    .filter((candidate) => candidate.length >= 2)
    .filter((candidate) => !METRIC_NON_METRIC_WORDS.has(candidate));

  if (candidates.length === 0) return undefined;

  const hinted = candidates.filter((candidate) =>
    METRIC_HINT_KEYWORDS.some((keyword) => candidate.includes(keyword)),
  );
  if (hinted.length > 0) {
    const nonSheetHints = hinted.filter((candidate) => !candidate.includes("表"));
    return pickBestMetricCandidate(nonSheetHints.length > 0 ? nonSheetHints : hinted);
  }

  if (candidates.length === 1) {
    return candidates[0];
  }

  return pickBestMetricCandidate(candidates);
}

function extractMetric(question: string, entityText?: string): string | undefined {
  const patternMetric = pickBestPatternMetric(question);
  const fallbackMetric = extractMetricFallback(question, entityText);
  return mergePatternAndFallbackMetric(patternMetric, fallbackMetric);
}

// ---------------------------------------------------------------------------
// Intent detection
// ---------------------------------------------------------------------------

function detectIntent(question: string): {
  intent: TurnIntent;
  comparisonMode: ComparisonMode;
} {
  if (question.includes("同比")) {
    return { intent: "aggregate_yoy", comparisonMode: "yoy" };
  }
  if (question.includes("差")) {
    return { intent: "aggregate", comparisonMode: "none" };
  }
  if (question.includes("比例") || question.includes("占比")) {
    return { intent: "aggregate", comparisonMode: "none" };
  }
  return { intent: "single_point", comparisonMode: "none" };
}

// ---------------------------------------------------------------------------
// Comparison slot
// ---------------------------------------------------------------------------

function extractComparisonSlot(
  question: string,
  periodSlot?: string,
  comparisonMode?: ComparisonMode,
): string | undefined {
  if (comparisonMode !== "yoy" || !periodSlot) return undefined;

  // For yoy with a monthly period slot, compute the prior year same-month slot
  if (/^\d{4}(0[1-9]|1[0-2]|13)$/.test(periodSlot)) {
    const year = parseInt(periodSlot.slice(0, 4), 10) - 1;
    const month = periodSlot.slice(4);
    return `${year}${month}`;
  }

  // For "X月和Y月" diff pattern, extract two month slots
  const monthMatches = question.match(/(\d{1,2})月/g);
  if (monthMatches && monthMatches.length >= 2) {
    const yearMatch = question.match(/(\d{4})年/);
    if (yearMatch) {
      return `${yearMatch[1]}${monthMatches[1].replace("月", "").padStart(2, "0")}`;
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Main normalizer
// ---------------------------------------------------------------------------

/**
 * Normalize a natural language question into a structured query.
 *
 * Extracts entity, period, metric, intent, and comparison information
 * from a user's question string. This is a deterministic pattern-based
 * normalizer, not an LLM-based one.
 *
 * @param question - The raw user question
 * @returns Normalized query with extracted slots
 */
export function normalizeQuery(question: string): NormalizedQuery {
  const { periodText, periodSlot } = extractPeriod(question);
  const entityText = extractEntity(question);
  const metricText = extractMetric(question, entityText);
  const { intent, comparisonMode } = detectIntent(question);
  const comparisonSlot = extractComparisonSlot(question, periodSlot, comparisonMode);

  const result: NormalizedQuery = {
    entityText,
    periodText,
    periodSlot,
    comparisonSlot,
    metricText,
    intent,
    comparisonMode,
  };

  return result;
}
