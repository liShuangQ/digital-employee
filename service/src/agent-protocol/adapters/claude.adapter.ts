/**
 * Claude Code 适配器
 */

import { execSync } from "child_process";
import type {
  IAgentAdapter,
  AgentResult,
  SpawnConfig,
  AdapterSpawnOptions,
  HumanRequest,
} from "../types.js";
import { getConfig } from "../../config.js";

const NEEDS_HUMAN_RE = /<<NEEDS_HUMAN>>\s*(?:\\n|\n)([\s\S]*?)<<END>>/;

export class ClaudeAdapter implements IAgentAdapter {
  readonly name = "claude";

  async validateInstallation(): Promise<boolean> {
    try {
      execSync("claude --version", { stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  }

  buildSpawnConfig(opts: AdapterSpawnOptions): SpawnConfig {
    // 统一策略：-p 只传短指令，完整 prompt 写入 prompt.md 文件（首次和恢复一样）
    const args: string[] = [
      "--dangerously-skip-permissions",
      "--max-turns",
      String(opts.maxSteps ?? this.getDefaultMaxSteps()),
    ];

    // 仅当设置了预算上限时才添加 --max-budget-usd（0 = 不限制）
    if (opts.maxBudget && opts.maxBudget > 0) {
      args.push("--max-budget-usd", String(opts.maxBudget));
    }

    args.push("--verbose", "--output-format", "stream-json");

    const promptFile = `${opts.workDir}/prompt.md`;
    const fullPrompt = opts.prompt;
    const shortInstruction = getConfig().promptShortInstruction;
    args.unshift("-p", shortInstruction);

    return {
      command: "claude",
      args,
      inputMode: "arg",
      promptFile,
      fullPrompt,
      env: {
        ...process.env as Record<string, string>,
        ...opts.extraEnv,
      },
    };
  }

  parseOutput(raw: string, exitCode: number | null): AgentResult {
    const lines = raw.trim().split("\n").filter((l) => l.trim());
    let turnsUsed = 0;

    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        // Claude Code stream-json 实际输出格式：
        // - type: "assistant" → message.content[] 中含 { type: "tool_use" } blocks
        // - type: "user" → message.content[] 中含 { type: "tool_result" } blocks
        if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
          for (const block of obj.message.content) {
            if (block.type === "tool_use") turnsUsed++;
          }
        }
      } catch {
        // not JSON, skip
      }
    }

    if (exitCode !== 0 && exitCode !== null) {
      return {
        status: "failed",
        output: raw,
        turnsUsed,
        duration: 0,
        error: `exit code ${exitCode}`,
      };
    }

    return { status: "done", output: raw, turnsUsed, duration: 0 };
  }

  detectNeedsHuman(raw: string): HumanRequest | null {
    const match = raw.match(NEEDS_HUMAN_RE);
    if (!match) return null;

    // stream-json 模式下，JSON 字符串内的换行符被转义为 \\n
    // 归一化为真实换行符，以便后续解析
    const content = match[1].trim().replace(/\\n/g, "\n");
    const qMatch = content.match(/问题:\s*(.+)/);
    const question = qMatch ? qMatch[1] : content.split("\n")[0];

    const optMatch = content.match(/选项:\s*\n([\s\S]*?)$/);
    const options = optMatch
      ? optMatch[1]
          .split("\n")
          .filter((l) => l.trim().startsWith("-"))
          .map((l) => l.trim().replace(/^-\s*/, ""))
      : [];

    return { question, options, rawBlock: match[0] };
  }

  getDefaultMaxSteps(): number {
    return 20;
  }

  getPersonaFileName(): string {
    return "CLAUDE.md";
  }
}
