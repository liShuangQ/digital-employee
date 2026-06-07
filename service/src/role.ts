/**
 * 角色映射工具函数
 * 任务 type → 内部 role 的映射 + 从 personas/ 文件读取角色提示词。
 */

import { readFileSync, existsSync } from "fs";

/** 根据任务 type 查映射表得到内部 role。未匹配或 type 为空时返回 defaultRole。 */
export function parseTaskType(
  taskType: string | undefined,
  mapping: Record<string, string>,
  defaultRole: string,
): string {
  if (!taskType) return defaultRole;
  return mapping[taskType] ?? defaultRole;
}

/** 从 personas/{role}.md 读取角色提示词，可选替换 {{task_info}} 占位符。文件不存在时返回空字符串。 */
/** 从 personas/{role}.md 读取角色提示词。文件不存在时返回空字符串。 */
export function readRolePrompt(role: string): string {
    const personaFile = `personas/${role}.md`;
    if (!existsSync(personaFile)) return "";
    return readFileSync(personaFile, "utf-8").trim();
}
