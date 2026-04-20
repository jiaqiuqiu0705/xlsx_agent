import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { createReportAgent } from "./agent-host.js";

type Mode = "ask" | "chat";

interface ParsedArgs {
  mode: Mode;
  question?: string;
  kbDir: string;
  provider?: string;
  model?: string;
}

function usage(): never {
  console.error("Usage:");
  console.error("  node dist/agent-cli.js ask <question> [--kb ./kb] [--provider deepseek] [--model deepseek-chat]");
  console.error("  node dist/agent-cli.js chat [--kb ./kb] [--provider deepseek] [--model deepseek-chat]");
  process.exit(1);
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  const mode = args[0] as Mode | undefined;
  if (!mode || !["ask", "chat"].includes(mode)) usage();

  let question: string | undefined;
  let kbDir = "./kb";
  let provider: string | undefined;
  let model: string | undefined;

  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--kb" && args[index + 1]) {
      kbDir = args[++index];
    } else if (arg === "--provider" && args[index + 1]) {
      provider = args[++index];
    } else if (arg === "--model" && args[index + 1]) {
      model = args[++index];
    } else if (!arg.startsWith("--") && !question) {
      question = arg;
    }
  }

  return { mode, question, kbDir, provider, model };
}

async function runAsk(question: string, kbDir: string, provider?: string, model?: string): Promise<void> {
  const { agent } = createReportAgent({ kbDir, provider, model });
  let sawText = false;

  agent.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      process.stdout.write(event.assistantMessageEvent.delta);
      sawText = true;
    }
  });

  await agent.prompt(question);
  if (sawText) process.stdout.write("\n");
}

async function runChat(kbDir: string, provider?: string, model?: string): Promise<void> {
  const { agent, modelId } = createReportAgent({ kbDir, provider, model });
  const rl = readline.createInterface({ input, output });

  console.log(`Report Agent chat started with model ${modelId}. Type /exit to quit.`);

  let streaming = false;
  agent.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      if (!streaming) {
        output.write("\nassistant> ");
        streaming = true;
      }
      output.write(event.assistantMessageEvent.delta);
    }
    if (event.type === "turn_end" && streaming) {
      output.write("\n");
      streaming = false;
    }
  });

  try {
    while (true) {
      const question = (await rl.question("user> ")).trim();
      if (!question) continue;
      if (question === "/exit" || question === "/quit") break;
      await agent.prompt(question);
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const { mode, question, kbDir, provider, model } = parseArgs(process.argv);

  if (mode === "ask") {
    if (!question) usage();
    await runAsk(question, kbDir, provider, model);
    return;
  }

  await runChat(kbDir, provider, model);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
