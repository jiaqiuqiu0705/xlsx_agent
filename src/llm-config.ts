import * as fs from "node:fs";
import * as path from "node:path";
import { getModel } from "../pi-mono/packages/ai/dist/index.js";
import type { Model } from "../pi-mono/packages/ai/dist/index.js";

export type ApiKeySource = "env" | "file" | "none";

export interface ReportAgentRuntimeOptions {
  provider?: string;
  model?: string;
  apiKey?: string;
}

export interface ReportAgentRuntimeConfig {
  provider: string;
  modelId: string;
  model: Model<any>;
  apiKey?: string;
  apiKeySource: ApiKeySource;
}

const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
const DEFAULT_DEEPSEEK_MODEL = "deepseek-chat";

function readFirstMatchingToken(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const content = fs.readFileSync(filePath, "utf-8");
  const match = content.match(/sk-[A-Za-z0-9]+/);
  return match?.[0];
}

export function resolveDeepSeekApiKey(explicitApiKey?: string): {
  apiKey?: string;
  source: ApiKeySource;
} {
  if (explicitApiKey?.trim()) {
    return { apiKey: explicitApiKey.trim(), source: "env" };
  }

  if (process.env.DEEPSEEK_API_KEY?.trim()) {
    return { apiKey: process.env.DEEPSEEK_API_KEY.trim(), source: "env" };
  }

  const configuredFile = process.env.DEEPSEEK_API_KEY_FILE?.trim();
  const defaultFile = path.resolve(process.cwd(), "scripts/ralph/CLAUDE.md");
  const apiKey = readFirstMatchingToken(configuredFile || defaultFile);
  if (apiKey) {
    return { apiKey, source: "file" };
  }

  return { source: "none" };
}

export function createDeepSeekModel(modelId = DEFAULT_DEEPSEEK_MODEL): Model<"openai-completions"> {
  const reasoning = /reasoner|r1/i.test(modelId);

  return {
    id: modelId,
    name: `DeepSeek ${modelId}`,
    api: "openai-completions",
    provider: "deepseek",
    baseUrl: process.env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL,
    reasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64000,
    maxTokens: 8192,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
    },
  };
}

export function resolveReportAgentRuntime(
  options: ReportAgentRuntimeOptions = {},
): ReportAgentRuntimeConfig {
  const provider = options.provider ?? process.env.REPORT_AGENT_PROVIDER ?? "deepseek";
  const modelId = options.model ?? process.env.REPORT_AGENT_MODEL ?? DEFAULT_DEEPSEEK_MODEL;

  if (provider === "deepseek") {
    const { apiKey, source } = resolveDeepSeekApiKey(options.apiKey);
    return {
      provider,
      modelId,
      model: createDeepSeekModel(modelId),
      apiKey,
      apiKeySource: source,
    };
  }

  const model = getModel(provider as never, modelId as never);
  if (!model) {
    throw new Error(`Unknown model: provider=${provider}, model=${modelId}`);
  }

  return {
    provider,
    modelId,
    model,
    apiKey: options.apiKey?.trim() || undefined,
    apiKeySource: options.apiKey?.trim() ? "env" : "none",
  };
}

