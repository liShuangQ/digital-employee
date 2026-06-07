/**
 * Agent 注册表 — 全局单例
 */

import type { IAgentAdapter } from "./types.js";

class AgentRegistry {
  private adapters = new Map<string, IAgentAdapter>();

  register(adapter: IAgentAdapter): void {
    if (this.adapters.has(adapter.name)) {
      throw new Error(`Agent "${adapter.name}" already registered`);
    }
    this.adapters.set(adapter.name, adapter);
  }

  get(name: string): IAgentAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) {
      throw new Error(
        `Unknown agent: "${name}". Available: ${[...this.adapters.keys()].join(", ")}`,
      );
    }
    return adapter;
  }

  list(): string[] {
    return [...this.adapters.keys()];
  }

  /** 启动时验证所有已注册 Agent 是否可用 */
  async validateAll(): Promise<
    { name: string; available: boolean; error?: string }[]
  > {
    const results = await Promise.all(
      [...this.adapters.entries()].map(async ([name, adapter]) => {
        try {
          const available = await adapter.validateInstallation();
          return { name, available };
        } catch (err: unknown) {
          const message =
            err instanceof Error ? err.message : String(err);
          return { name, available: false, error: message };
        }
      }),
    );
    return results;
  }
}

export const agentRegistry = new AgentRegistry();
