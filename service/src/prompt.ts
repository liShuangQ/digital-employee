/**
 * Prompt 构造 — 首次执行 / 恢复执行 / 协议注入
 */

import { injectNeedsHumanProtocol } from "./needs-human.js";
import type { PlatformTask } from "./task-platform/client.js";
import type { AttachmentResult } from "./attachments.js";
import type { TaskContext } from "./agent-protocol/types.js";
import { getConfig } from "./config.js";

/**
 * 清理 HTML 描述为纯文本（部分任务平台 desc 可能含 HTML）
 */
export function stripHtml(html: string): string {
    return (
        html
            .replace(/<\/p>/gi, "\n\n")
            .replace(/<\/div>/gi, "\n")
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<li[^>]*>/gi, "- ")
            .replace(/<\/li>/gi, "\n")
            .replace(
                /<h[1-6][^>]*>(.*?)<\/h[1-6]>/gi,
                (_, text) => `## ${text}\n`,
            )
            .replace(/<strong[^>]*>(.*?)<\/strong>/gi, "**$1**")
            .replace(/<b[^>]*>(.*?)<\/b>/gi, "**$1**")
            .replace(/<em[^>]*>(.*?)<\/em>/gi, "*$1*")
            .replace(/<i[^>]*>(.*?)<\/i>/gi, "*$1*")
            .replace(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, "[$2]($1)")
            .replace(/<code[^>]*>(.*?)<\/code>/gi, "`$1`")
            .replace(/<pre[^>]*>(.*?)<\/pre>/gis, "```\n$1\n```")
            .replace(/<[^>]+>/g, "")
            .replace(/&nbsp;/g, " ")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&amp;/g, "&")
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/\n{3,}/g, "\n\n")
            .trim()
    );
}

/**
 * 构造附件清单段
 * - 无附件或全失败且无内容时返回空串
 * - 成功项列相对路径；失败项标 ⚠️ + 原因
 */
function buildAttachmentBlock(attachments?: AttachmentResult[]): string {
    if (!attachments || attachments.length === 0) return "";
    const lines = attachments.map((a) =>
        a.ok
            ? `- ${a.path}`
            : `- ⚠️ ${a.name} 下载失败（${a.error ?? "未知原因"}），可忽略或参考任务描述`,
    );
    return `## 附件

任务带有以下附件，已下载到本地。请按需读取（PDF/Word 等文档可直接用 Read 工具或对应 skill 读取）：
${lines.join("\n")}

`;
}

/** 构造首次执行的 prompt */
export function buildInitialPrompt(
    task: PlatformTask,
    rolePrompt?: string,
    attachments?: AttachmentResult[],
): string {
    const config = getConfig();
    const cleanDesc = stripHtml(task.desc);

    const rolePrefix = rolePrompt ? `${rolePrompt}\n\n` : "";

    const attachmentBlock = buildAttachmentBlock(attachments);

    const base = `${rolePrefix}## 任务

标题: ${task.title}
任务: ${cleanDesc}

${attachmentBlock}${config.promptInitialInstruction}`;

    // 注意：NEEDS_HUMAN 协议不注入 prompt.md。
    // 原因：Agent 用 Read 工具读 prompt.md 时，会连 NEEDS_HUMAN 格式说明的行号前缀
    // （如 "35\t<每个问题占一行...>"）一起回显，导致模型照抄格式说明触发误判。
    // 协议改由 -p 短指令（PROMPT_SHORT_INSTRUCTION）传递——短指令是命令行参数，
    // 不经 Read 工具，无行号污染。
    return base;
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
    let historyBlock = "";
    if (context.history && context.history.length > 0) {
        const rounds = context.history
            .map(
                (h, i) =>
                    `### 第 ${i + 1} 轮\n- **你的问题**: ${h.question}\n- **人类回复**: ${h.reply || "（等待回复中）"}`,
            )
            .join("\n\n");
        historyBlock = `\n## 历史对话\n\n${rounds}`;
    }

    const base = `${context.originalPrompt}

---
## 执行状态

这是第 ${version} 次尝试执行。${historyBlock}

最近一次，你提出了以下问题：
> ${context.question}

人类在任务平台回复了：
${context.humanReply}

## 指令

${config.promptResumeInstruction}`;

    return base;
}
