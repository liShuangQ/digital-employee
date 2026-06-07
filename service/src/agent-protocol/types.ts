/**
 * Agent 协议层 — 核心类型定义
 */

/** 标准化的 Agent 执行结果 */
export interface AgentResult {
  status: "done" | "needs_human" | "failed" | "timeout";
  output: string;
  humanRequest?: HumanRequest;
  sessionId?: string;       // 本次执行使用的 Claude Code 会话 ID
  error?: string;
  turnsUsed?: number;
  duration: number;
  modifiedFiles?: string[];
}

/** NEEDS_HUMAN 请求内容 */
export interface HumanRequest {
  question: string;
  options: string[];
  rawBlock: string;
}

/** 适配器返回的 spawn 配置 */
export interface SpawnConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
  inputMode: "pipe" | "arg" | "file";
  promptFile?: string;
  fullPrompt?: string;
}

/** Worker 调用适配器时传入的选项 */
export interface AdapterSpawnOptions {
  workDir: string;
  prompt: string;
  personaFile?: string;
  maxSteps?: number;
  maxBudget?: number;
  humanReply?: string;       // 恢复时的人类回复内容
  extraEnv?: Record<string, string>;
}

/** Poller → Worker 恢复时的上下文 */
export interface TaskContext {
  originalPrompt: string;  // 首次执行的完整 prompt
  question: string;        // Agent 最近一次提的问题
  humanReply: string;      // 人类在任务平台的评论回复
  history?: Array<{ question: string; reply: string }>; // 累积的多轮 Q&A
}

/**
 * Agent 适配器接口 — 每个 Agent CLI 工具实现此接口
 */
export interface IAgentAdapter {
  readonly name: string;

  /** 验证 Agent CLI 是否已安装且可调用 */
  validateInstallation(): Promise<boolean>;

  /** 将标准化的 AdapterSpawnOptions 转换为 Agent 特定的 CLI 参数 */
  buildSpawnConfig(opts: AdapterSpawnOptions): SpawnConfig;

  /** 将 Agent 原始 stdout 解析为统一的 AgentResult */
  parseOutput(raw: string, exitCode: number | null): AgentResult;

  /** 从 Agent 输出中检测 NEEDS_HUMAN 信号 */
  detectNeedsHuman(raw: string): HumanRequest | null;

  /** Agent 默认的最大 agent loop 轮数 */
  getDefaultMaxSteps(): number;

  /** Agent 使用的人设文件名 */
  getPersonaFileName(): string;
}
