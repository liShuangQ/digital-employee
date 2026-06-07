/**
 * Prompt 构造 — 首次执行 / 恢复执行 / 协议注入
 */

import { injectNeedsHumanProtocol } from "./needs-human.js";
import type { PlatformTask } from "./task-platform/client.js";
import type { TaskContext } from "./agent-protocol/types.js";
import { getConfig } from "./config.js";

/**
 * 清理平台 HTML 描述为纯文本
 *
 * 任务平台 API 返回的 task.desc 是 HTML 格式（含 <p>/<ul>/<li>/<br> 等标签），
 * 直接拼入 prompt 会浪费 token 且干扰语义理解。此函数将 HTML 转为 Markdown 风格纯文本。
 */
export function stripHtml(html: string): string {
  return html
    // 块级标签换行
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    // 列表项
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<\/li>/gi, "\n")
    // 标题
    .replace(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/gi, (_, text) => `## ${text}\n`)
    // 加粗/斜体
    .replace(/<strong[^>]*>(.*?)<\/strong>/gi, "**$1**")
    .replace(/<b[^>]*>(.*?)<\/b>/gi, "**$1**")
    .replace(/<em[^>]*>(.*?)<\/em>/gi, "*$1*")
    .replace(/<i[^>]*>(.*?)<\/i>/gi, "*$1*")
    // 链接
    .replace(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, "[$2]($1)")
    // 代码
    .replace(/<code[^>]*>(.*?)<\/code>/gi, "`$1`")
    .replace(/<pre[^>]*>(.*?)<\/pre>/gis, "```\n$1\n```")
    // 清除剩余 HTML 标签
    .replace(/<[^>]+>/g, "")
    // HTML 实体
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    // 清理多余空白
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 构造首次执行的 prompt */
export function buildInitialPrompt(task: PlatformTask, rolePrompt?: string): string {
  const config = getConfig();
  const cleanDesc = stripHtml(task.desc);

  const rolePrefix = rolePrompt ? `${rolePrompt}\n\n` : "";

  const base = `${rolePrefix}## 任务

标题: ${task.title}
描述: ${cleanDesc}
优先级: ${task.priority}

${config.promptInitialInstruction}`;

  return injectNeedsHumanProtocol(base);
}

/**
 * 构造恢复执行的 prompt
 *
 * 不依赖 Claude Code 的 --resume（session 在 SIGTERM 后会丢失），
 * 而是将原始任务 + 累积历史 Q&A + 最新人类回复重新组合为新 prompt，新会话从零开始。
 */
export function buildResumePrompt(
  task: PlatformTask,
  context: TaskContext,
  version: number,
): string {
  const config = getConfig();
  // 渲染累积的多轮 Q&A 历史
  let historyBlock = "";
  if (context.history && context.history.length > 0) {
    const rounds = context.history
      .map((h, i) => `### 第 ${i + 1} 轮\n- **你的问题**: ${h.question}\n- **人类回复**: ${h.reply || "（等待回复中）"}`)
      .join("\n\n");
    historyBlock = `\n## 历史对话\n\n${rounds}`;
  }

  // 用原始 prompt 打底，追加人类回复上下文
  // originalPrompt 已含 NEEDS_HUMAN 协议，不再重复注入
  const base = `${context.originalPrompt}

---
## 执行状态

这是第 ${version} 次尝试执行。${historyBlock}

最近一次，你提出了以下问题：
> ${context.question}

人类在禅道回复了：
${context.humanReply}

## 指令

${config.promptResumeInstruction}`;

  return base;
}
