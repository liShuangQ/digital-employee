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
import { parseHumanRequest } from "../../needs-human.js";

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
    const args: string[] = [
      "--dangerously-skip-permissions",
      "--max-turns",
      String(opts.maxSteps ?? this.getDefaultMaxSteps()),
    ];

    if (opts.maxBudget && opts.maxBudget > 0) {
      args.push("--max-budget-usd", String(opts.maxBudget));
    }

    args.push("--verbose", "--output-format", "stream-json");

    const fullPrompt = opts.prompt;
    const shortInstruction = getConfig().promptShortInstruction;
    args.unshift("-p", shortInstruction);

    return {
      command: "claude",
      args,
      inputMode: "arg",
      // promptFile 由 worker 按 Agent 实际 cwd 统一决定（此处不设），
      // 保证 Agent 在子项目子目录执行时也能读到 prompt.md。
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

    // 正常退出后，一次性检测 NEEDS_HUMAN 哨兵块（复用 needs-human.ts 的 parseHumanRequest，DRY）。
    // 注意：只在 exitCode == 0 时检测，避免进程异常退出时基于残缺输出误判。
    const humanRequest = parseHumanRequest(raw);
    if (humanRequest) {
      return {
        status: "needs_human",
        output: raw,
        humanRequest,
        turnsUsed,
        duration: 0,
      };
    }

    return { status: "done", output: raw, turnsUsed, duration: 0 };
  }

  /** 从 Agent 输出中检测 NEEDS_HUMAN 信号（委托 parseHumanRequest，避免重复正则） */
  detectNeedsHuman(raw: string): HumanRequest | null {
    return parseHumanRequest(raw);
  }

  getDefaultMaxSteps(): number {
    return 20;
  }

  getPersonaFileName(): string {
    return "CLAUDE.md";
  }
}
