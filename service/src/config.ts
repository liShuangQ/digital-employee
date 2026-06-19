/**
 * 环境变量驱动配置 — MVP1 硬编码单业务线
 */

import { readFileSync } from "fs";

export interface AppConfig {
  // 任务平台
  taskPlatformBaseUrl: string;
  taskPlatformToken: string;
  taskPlatformAssignedTo: string;
  taskPlatformReviewer: string;
  /** 失败/needs-human 时兜底指派的账号（对应 ai-robot 的 zentaoAssignee） */
  taskPlatformAssignee: string;

  // BullMQ 队列名（多实例可自定义，默认 "dev-tasks"）
  queueName: string;

  // Redis
  redisHost: string;
  redisPort: number;
  redisDb: number;
  redisPassword: string;

  // 业务配置
  businessId: string;

  // 调度参数
  pollIntervalMs: number;
  maxConcurrency: number;
  maxTurns: number;
  maxBudgetUsd: number;
  taskTimeoutMin: number;
 heartbeatTimeoutSec: number;

  retryAttempts: number;

  // Worktree Pool
  poolSize: number;

  // SQLite
  dbPath: string;

  // 面板
  panelPort: number;
  panelRefreshMs: number;
  logDir: string;
  logLevel: string;

  // Prompt 配置 — Agent 适配器指令
  promptShortInstruction: string;

  // Prompt 配置 — 任务执行指令
  promptInitialInstruction: string;
  promptResumeInstruction: string;

  // Prompt 配置 — NEEDS_HUMAN 人机交互协议
  promptNeedsHumanProtocol: string;

  // Prompt 配置 — 任务平台人类评论模板
  humanCommentPrefix: string;
  humanCommentFooter: string;

  // 角色映射
  roleMappingConfig: Record<string, string>;
  defaultRole: string;

  // Prompt 配置 — Worker 文案
  commentFailedPrefix: string;
  commentTimeoutPrefix: string;
  errorHeartbeatLost: string;
  errorTaskTimeout: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optionalEnv(name: string, defaultValue: string): string {
  return process.env[name] ?? defaultValue;
}

/** 解析 JSON 环境变量：尝试 JSON.parse，失败则当作文件路径读取后再 parse。
 */
function parseJsonOrFile(envValue: string, fallbackJson: string): Record<string, string> {
  const raw = envValue.trim();
  try {
    return JSON.parse(raw);
  } catch {
    // 可能是文件路径
    try {
      const fileContent = readFileSync(raw, "utf-8");
      return JSON.parse(fileContent);
    } catch {
      // 回退到默认值
      return JSON.parse(fallbackJson);
    }
  }
}

/** 将环境变量值中的 \n 转义序列还原为真实换行符 */
function unescapeNewlines(val: string): string {
  return val.replace(/\\n/g, "\n");
}


let cachedConfig: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (cachedConfig) return cachedConfig;


  cachedConfig = {
    taskPlatformBaseUrl: requireEnv("TASK_PLATFORM_BASE_URL"),
    taskPlatformToken: requireEnv("TASK_PLATFORM_TOKEN"),
    taskPlatformAssignedTo: optionalEnv("TASK_PLATFORM_ASSIGNED_TO", "数字员工"),
    taskPlatformReviewer: optionalEnv("TASK_PLATFORM_REVIEWER", ""),
    taskPlatformAssignee: optionalEnv("TASK_PLATFORM_ASSIGNEE", ""),

    // BullMQ 队列名：多实例共享同一 Redis DB 时需各配不同的队列名避免任务串扰
    queueName: optionalEnv("QUEUE_NAME", "dev-tasks"),

    redisHost: optionalEnv("REDIS_HOST", "127.0.0.1"),
    redisPort: parseInt(optionalEnv("REDIS_PORT", "6379"), 10),
    redisDb: parseInt(optionalEnv("REDIS_DB", "0"), 10),
    redisPassword: optionalEnv("REDIS_PASSWORD", ""),

    // SQLite
    dbPath: optionalEnv("DB_PATH", "./data/digital-employee.db"),


    businessId: optionalEnv("BUSINESS_ID", "数字人"),

    pollIntervalMs: parseInt(optionalEnv("POLL_INTERVAL_MS", "600000"), 10),
    maxConcurrency: parseInt(optionalEnv("MAX_CONCURRENCY", "5"), 10),
    maxTurns: parseInt(optionalEnv("MAX_TURNS", "20"), 10),
    maxBudgetUsd: parseFloat(optionalEnv("MAX_BUDGET_USD", "0")), // 0 = 不限制
    taskTimeoutMin: parseInt(optionalEnv("TASK_TIMEOUT_MIN", "30"), 10),
   heartbeatTimeoutSec: parseInt(optionalEnv("HEARTBEAT_TIMEOUT_SEC", "90"), 10),

    retryAttempts: parseInt(optionalEnv("RETRY_ATTEMPTS", "3"), 10),

    poolSize: parseInt(optionalEnv("POOL_SIZE", optionalEnv("MAX_CONCURRENCY", "5")), 10),

    panelPort: parseInt(optionalEnv("PANEL_PORT", "3000"), 10),
    panelRefreshMs: parseInt(optionalEnv("PANEL_REFRESH_MS", "30000"), 10),
    logDir: optionalEnv("LOG_DIR", "."),
    logLevel: optionalEnv("LOG_LEVEL", "debug"),

    // Prompt 配置 — Agent 适配器指令（-p 短指令，含 NEEDS_HUMAN 协议说明）
    promptShortInstruction: optionalEnv(
      "PROMPT_SHORT_INSTRUCTION",
      "请阅读 prompt.md 文件中的任务指令，然后严格按照指令完成任务。完成后总结你做了什么。\n\n当你遇到信息不足、需要产品确认、涉及生产操作、或需要决策时，用你自己的话提出真实的、针对当前任务的具体问题，格式为：先输出 <<NEEDS_HUMAN>> 然后每行一个问题（数字序号开头，选项用 - 开头），最后 <<END>>。只有真正需要提问时才用此格式，明确的任务应直接完成。",
    ),

    // Prompt 配置 — 任务执行指令
    promptInitialInstruction: optionalEnv(
      "PROMPT_INITIAL_INSTRUCTION",
      "请完成上述任务。完成后总结你做了什么。",
    ),
    promptResumeInstruction: optionalEnv(
      "PROMPT_RESUME_INSTRUCTION",
      "请基于人类的回复以及上述历史对话，完成原始任务。完成后总结你做了什么。",
    ),

    // Prompt 配置 — NEEDS_HUMAN 协议（多行值，需 unescape \n）
    promptNeedsHumanProtocol: unescapeNewlines(
      optionalEnv(
        "PROMPT_NEEDS_HUMAN_PROTOCOL",
        [
          "",
          "---",
          "## 人机交互协议（NEEDS_HUMAN）",
          "",
          "遇到以下情况时，用你自己的话提出真实的、针对当前任务的具体问题，请求人类确认：",
          "1. 业务逻辑不明确，需要产品确认",
          "2. 涉及生产环境操作，需要人工审批",
          "3. 发现多个可行方案，需要决策",
          "",
          "当你需要提问时，在输出中输出如下格式的块（用你自己的真实问题填入，",
          "不要输出占位符或模板文字）：",
          "",
          "<<NEEDS_HUMAN>>",
          "<每个问题占一行，以数字序号开头。如有选项，在问题下一行以 - 开头列出>",
          "<<END>>",
          "",
          "输出上述块后立即停止，等待回复后继续。",
        ].join("\n"),
      ),
    ),

    // Prompt 配置 — 任务平台人类评论模板
    humanCommentPrefix: optionalEnv("HUMAN_COMMENT_PREFIX", "[需要确认]"),
    humanCommentFooter: optionalEnv(
      "HUMAN_COMMENT_FOOTER",
      "请直接回复你的选择，我会自动继续执行。",
    ),

    // Prompt 配置 — Worker 文案
    commentFailedPrefix: optionalEnv("COMMENT_FAILED_PREFIX", "[执行失败]"),
    commentTimeoutPrefix: optionalEnv("COMMENT_TIMEOUT_PREFIX", "[执行超时]"),
    errorHeartbeatLost: optionalEnv(
      "ERROR_HEARTBEAT_LOST",
      "heartbeat lost: no output for {{sec}}s",
    ),
    errorTaskTimeout: optionalEnv(
      "ERROR_TASK_TIMEOUT",
      "exceeded {{min}} minutes",
    ),

    // 角色映射
    roleMappingConfig: parseJsonOrFile(
      optionalEnv("ROLE_MAPPING_CONFIG", '{"开发":"dev","测试":"qa","需求分析":"pm"}'),
      '{"开发":"dev","测试":"qa","需求分析":"pm"}',
    ),
    defaultRole: optionalEnv("DEFAULT_ROLE", "dev"),
  };

  return cachedConfig;
}

/** 校验配置，缺失时抛出明确错误 */
export function validateConfig(): void {
  const config = getConfig();

  if (!config.taskPlatformBaseUrl.startsWith("http")) {
    throw new Error("TASK_PLATFORM_BASE_URL must start with http(s)://");
  }
  if (config.pollIntervalMs < 60_000) {
    throw new Error("POLL_INTERVAL_MS must be >= 60000 (1 minute)");
  }
  if (config.maxConcurrency < 1 || config.maxConcurrency > 40) {
    throw new Error("MAX_CONCURRENCY must be between 1 and 40");
  }
  if (config.maxTurns < 1) {
    throw new Error("MAX_TURNS must be >= 1");
  }
}
