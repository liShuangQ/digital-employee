/**
 * NEEDS_HUMAN 协议 — 解析、格式化、注入
 */

import type { HumanRequest } from "./agent-protocol/types.js";
import { getConfig } from "./config.js";

/**
 * 匹配最后一个 <<NEEDS_HUMAN>>...<<END>> 块。
 *
 * 为什么取最后一个：Agent 可能在思考过程中先提及/演示 NEEDS_HUMAN 格式（解释性），
 * 然后在最后才真正输出提问。取最后一个块能避免误匹配到前面的解释性内容。
 *
 * 实现：findLast 正则匹配所有块，取最后一个。ES2024 的 String.prototype.matchAll
 * 遍历后取末尾，避免回溯歧义。
 */
const NEEDS_HUMAN_RE = /<<NEEDS_HUMAN>>[\s\S]*?<<END>>/g;

/** 单个问题 + 选项 */
interface QuestionItem {
  question: string;
  options: string[];
}

/** 从协议内容中解析编号问题列表 */
function parseQuestionItems(content: string): QuestionItem[] {
  // 按 "1. " "2. " 等编号拆分
  const parts = content.split(/\n(?=\d+\.\s)/);
  const items: QuestionItem[] = [];

  for (const part of parts) {
    const lines = part.trim().split("\n");
    const qText = lines[0].replace(/^\d+\.\s*/, "").trim();
    if (!qText) continue;

    const options = lines.slice(1)
      .filter((l) => l.trim().startsWith("-"))
      .map((l) => l.trim().replace(/^-\s*/, ""));

    items.push({ question: qText, options });
  }

  return items;
}

/** 从原始输出中解析 NEEDS_HUMAN 请求（取最后一个 <<NEEDS_HUMAN>>...<<END>> 块） */
export function parseHumanRequest(raw: string): HumanRequest | null {
  // 取所有匹配块中的最后一个（Agent 可能先演示格式，最后才真正提问）
  const matches = [...raw.matchAll(NEEDS_HUMAN_RE)];
  if (matches.length === 0) return null;
  const match = matches[matches.length - 1];

  // 从整个块中提取 <<NEEDS_HUMAN>> 和 <<END>> 之间的内容
  const inner = match[0].replace(/^<<NEEDS_HUMAN>>/, "").replace(/<<END>>$/, "");
  // stream-json 模式下换行符被 JSON 转义为 \\n，归一化为真实换行符
  const content = inner.trim().replace(/\\n/g, "\n");

  // 尝试新格式: "1. 问题\n   - 选项\n2. 问题\n   - 选项"
  const items = parseQuestionItems(content);
  if (items.length > 0) {
    const question = items.map((it, i) => `${i + 1}. ${it.question}`).join("\n");
    const options = items.flatMap((it) => it.options);
    return { question, options, rawBlock: match[0] };
  }

  // 兼容旧格式: "问题: xxx"
  const qMatch = content.match(/问题:\s*\n?([\s\S]*?)(?=\n选项:|\n?<<END>>|$)/);
  const question = qMatch ? qMatch[1].trim() : content.split("\n")[0];

  const optMatch = content.match(/选项:\s*\n([\s\S]*?)$/);
  const options = optMatch
    ? optMatch[1]
        .split("\n")
        .filter((l) => l.trim().startsWith("-"))
        .map((l) => l.trim().replace(/^-\s*/, ""))
    : [];

  return { question, options, rawBlock: match[0] };
}

/** 将 NEEDS_HUMAN 请求格式化为平台评论文本 */
export function formatHumanComment(request: HumanRequest): string {
  const config = getConfig();

  // 尝试解析为结构化问题列表
  const items = parseQuestionItems(
    request.rawBlock
      .replace(/^<<NEEDS_HUMAN>>\s*(?:\\n|\n)/, "")
      .replace(/\s*<<END>>$/, "")
  );

  if (items.length > 0) {
    // 每个问题 + 其选项独立展示
    const lines = items.map((it) => {
      let s = `**${it.question}**`;
      if (it.options.length > 0) {
        s += "\n选项: " + it.options.join(" / ");
      }
      return s;
    });
    return `${config.humanCommentPrefix}\n\n${lines.join("\n\n")}\n\n${config.humanCommentFooter}`;
  }

  // 回退旧格式
  let comment = `${config.humanCommentPrefix} ${request.question}`;
  if (request.options.length > 0) {
    comment +=
      "\n\n选项:\n" +
      request.options.map((o, i) => `  ${i + 1}. ${o}`).join("\n");
  }
  comment += `\n\n${config.humanCommentFooter}`;
  return comment;
}

/** 在 prompt 末尾注入 NEEDS_HUMAN 协议说明 */
export function injectNeedsHumanProtocol(prompt: string): string {
  const config = getConfig();
  return prompt + "\n" + config.promptNeedsHumanProtocol;
}
