/**
 * 附件下载编排 —— 遍历 PlatformTask.files，下载到 worktree 的 .ai-attachments/
 *
 * 由 Worker 在 executeTask 阶段调用（此时已 acquire worktree 且 TaskClient 可用）。
 * 单个附件失败不阻断，降级继续；通过 .git/info/exclude 本地排除避免污染任务分支。
 */

import { mkdirSync, existsSync, readFileSync, appendFileSync, renameSync, unlinkSync } from "fs";
import { execFileSync } from "child_process";
import path from "path";
import type { TaskClient } from "./task-platform/client.js";
import { warn } from "./logger.js";

export interface AttachmentResult {
  ok: boolean;
  /** 相对 workDir 的路径，如 ".ai-attachments/需求文档.pdf"；失败时为空串 */
  path: string;
  /** 文件名 */
  name: string;
  /** 失败原因（ok=false 时有值） */
  error?: string;
}

const ATTACH_DIR_NAME = ".ai-attachments";
const EXCLUDE_LINE = `${ATTACH_DIR_NAME}/`;

/** 支持从 URL 后缀推断的扩展名 */
const KNOWN_EXTS = [".pdf", ".docx", ".doc", ".txt", ".md", ".xlsx", ".xls", ".pptx", ".ppt", ".csv", ".rtf"];

/** 从 URL 路径推断扩展名，无法推断返回 ".bin" */
function inferExtFromUrl(url: string): string {
  const pathname = url.split("?")[0];
  const lower = pathname.toLowerCase();
  for (const ext of KNOWN_EXTS) {
    if (lower.endsWith(ext)) return ext;
  }
  return ".bin";
}

/**
 * 确保 .git/info/exclude 包含 .ai-attachments/（本地排除，不污染目标仓库 .gitignore）
 *
 * 关键：worktree 下 `${workDir}/.git` 是一个 gitfile（非目录），且 git 实际读取的
 * info/exclude 位于公共 gitdir（所有 worktree 共享）。用 `git rev-parse --git-path info/exclude`
 * 解析出正确路径。`.ai-attachments/` 模式对所有任务相同，共享是幂等的，安全。
 *
 * 失败只 warn，不抛错（最坏情况是附件被 commit，但不阻断任务）。
 */
function ensureLocalExclude(workDir: string, taskId: number): void {
  let excludePath = "";
  try {
    excludePath = execFileSync("git", ["-C", workDir, "rev-parse", "--git-path", "info/exclude"], {
      encoding: "utf-8",
    }).trim();
    excludePath = path.resolve(workDir, excludePath);

    let content = "";
    if (existsSync(excludePath)) {
      content = readFileSync(excludePath, "utf-8");
    }
    if (!content.includes(EXCLUDE_LINE)) {
      appendFileSync(excludePath, `\n# digital-employee 附件目录\n${EXCLUDE_LINE}\n`);
    }
  } catch (err) {
    warn("attachments", `写入 .git/info/exclude 失败，附件可能被提交`, {
      taskId, excludePath: excludePath ?? "(unresolved)",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 下载任务附件到 worktree/.ai-attachments/
 *
 * @param files 附件 URL 数组
 * @param workDir worktree 根目录
 * @param taskId 任务 id（日志用）
 * @param client TaskClient 实例
 * @returns 每个附件的下载结果
 */
export async function downloadAttachments(
  files: string[],
  workDir: string,
  taskId: number,
  client: TaskClient,
): Promise<AttachmentResult[]> {
  if (files.length === 0) return [];

  const attachDir = path.join(workDir, ATTACH_DIR_NAME);
  mkdirSync(attachDir, { recursive: true });
  ensureLocalExclude(workDir, taskId);

  const results: AttachmentResult[] = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < files.length; i++) {
    const url = files[i];
    const tmpPath = path.join(attachDir, `attachment-${i}.tmp`);
    try {
      const cdName = await client.downloadFile(url, tmpPath);
      let finalName: string;
      if (cdName) {
        finalName = path.basename(cdName);
      } else {
        finalName = `attachment-${i}${inferExtFromUrl(url)}`;
      }
      if (usedNames.has(finalName)) {
        const dot = finalName.lastIndexOf(".");
        const stem = dot > 0 ? finalName.slice(0, dot) : finalName;
        const ext = dot > 0 ? finalName.slice(dot) : "";
        let n = 1;
        while (usedNames.has(`${stem}-${n}${ext}`)) n++;
        finalName = `${stem}-${n}${ext}`;
      }
      usedNames.add(finalName);
      const finalPath = path.join(attachDir, finalName);
      renameSync(tmpPath, finalPath);
      results.push({ ok: true, path: `${ATTACH_DIR_NAME}/${finalName}`, name: finalName });
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch { /* ignore */ }
      const name = `attachment-${i}${inferExtFromUrl(url)}`;
      results.push({ ok: false, path: "", name, error: err instanceof Error ? err.message : String(err) });
      warn("attachments", `附件下载失败，跳过`, {
        taskId, index: i, name, url,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}
