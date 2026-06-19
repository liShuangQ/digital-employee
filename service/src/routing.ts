/**
 * 仓库路由 — 根据 projectId + subprojectName 解析工作区路径
 *
 * 路由表模式: config/repos.jsonc 必须存在，按表解析仓库路径
 */

import { existsSync, readFileSync } from "fs";
import path from "path";

/** 子项目配置 */
export interface SubprojectConfig {
  path: string;           // 子项目在仓库中的相对路径
  persona: string;        // 人设文件名 (如 CLAUDE.md)
}

/** 仓库配置 */
export interface RepoConfig {
  path: string;                      // 仓库本地路径
  workspace_base: string;            // 工作区根目录
  default_branch?: string;           // 默认分支 (未配置时自动检测)
  subprojects: Record<string, SubprojectConfig>;
  default_subproject: string;
}

/** 路由表配置 */
export interface RouteTable {
  repos: Record<string, RepoConfig>;
}

/** 解析后的工作区信息 */
export interface ResolvedWorkspace {
  repoPath: string;            // 仓库路径 (用于 git worktree add)
  workspaceBase: string;       // 工作区根目录 (task-{id}-v{ver} 的父目录)
  subproject: SubprojectConfig | null; // 子项目配置
  subprojectName: string;      // 子项目名称
}

/** Strip single-line (//) and multi-line (/* *\/) comments from JSONC text */
function stripJsoncComments(text: string): string {
  return text
    .replace(/\/\*[^]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

/**
 * 加载路由表配置
 * 配置文件不存在时返回 null (回退到单仓库模式)
 */
export function loadRouteTable(): RouteTable | null {
  // 先尝试项目级 config/repos.jsonc，再尝试 dist 同级的 config/repos.jsonc
  const candidates = [
    path.resolve(process.cwd(), "config/repos.jsonc"),
    path.resolve(process.cwd(), "../config/repos.jsonc"),
  ];

  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      try {
        const raw = readFileSync(filePath, "utf-8");
        const stripped = stripJsoncComments(raw);
        return JSON.parse(stripped) as RouteTable;
      } catch (e) {
        // 配置文件存在但解析失败（如 JSON 语法错误、多余的尾逗号）。
        // 直接抛出，避免被误报为"文件不存在或为空"，掩盖真正的问题。
        throw new Error(`repos.jsonc 解析失败 (${filePath}): ${(e as Error).message}`);
      }
    }
  }

  return null;
}

/**
 * 从路由表解析工作区
 *
 * @param projectId  - 仓库/项目标识 (禅道 project 字段 或 @repo 约定)
 * @param subproject - 子项目名 (@subproject 约定)
 * @param routeTable - 路由表 (loadRouteTable 返回)
 */
export function resolveWorkspace(
  projectId: string | undefined,
  subproject: string | undefined,
  routeTable: RouteTable | null,
): ResolvedWorkspace {
  // 路由表模式
  if (routeTable && projectId) {
    const repo = routeTable.repos[projectId];
    if (repo) {
      const subName = subproject ?? repo.default_subproject;
      const sub = repo.subprojects[subName] ?? null;

      return {
        repoPath: repo.path,
        workspaceBase: repo.workspace_base,
        subproject: sub,
        subprojectName: subName,
      };
    }
  }

  // 路由表不存在或 projectId 未匹配
  if (!projectId) {
    throw new Error(
      `无法解析工作区: 任务描述缺少 @repo 约定（repos.jsonc 已配置但任务未指定 @repo）。请在任务描述中添加 "@repo: <repoId>"，@repo 对应 repos.jsonc 中 repos 的 key。`,
    );
  }
  throw new Error(
    `无法解析工作区: repos.jsonc${routeTable ? " 中未找到" : " 不存在"} projectId="${projectId}"。请检查 config/repos.jsonc 配置。`,
  );
}

/**
 * 从任务描述中解析 @subproject 约定
 *
 * 支持格式（兼容全角符号与空格变体）:
 *   @subproject: frontend
 *   @subproject: frontend,backend  (多个子项目，逗号分隔)
 *   ＠subproject：前端            (全角 ＠ 和 ：)
 *   @subproject : frontend        (指令词与冒号间有空格)
 *
 * 返回子项目名或 undefined
 */
export function parseSubprojectFromDesc(desc: string): string | undefined {
  const match = desc.match(/[＠@]subproject\s*[：:]\s*([^\n,]+(?:,[^\n,]+)*)/i);
  return match ? match[1].trim() : undefined;
}

/**
 * 从任务描述中解析 @repo 约定
 *
 * 支持格式（兼容全角符号与空格变体）:
 *   @repo: bncp
 *   ＠repo：bncp        (全角 ＠ 和 ：)
 *   @repo : bncp        (指令词与冒号间有空格)
 *
 * 返回仓库标识或 undefined
 */
export function parseRepoFromDesc(desc: string): string | undefined {
  const match = desc.match(/[＠@]repo\s*[：:]\s*([^\n]+)/i);
  return match ? match[1].trim() : undefined;
}

/**
 * 从任务描述中解析 @call 约定（任务级指派人覆盖）
 *
 * 支持格式（兼容全角符号与空格变体）:
 *   @call: zhangsan
 *   ＠call：张三        (全角 ＠ 和 ：)
 *   @call : zhangsan    (指令词与冒号间有空格)
 *
 * 返回指派人账号或 undefined（值为空时返回空串 ""，由调用方按 falsy 处理）
 */
export function parseCallFromDesc(desc: string): string | undefined {
  const match = desc.match(/[＠@]call\s*[：:]\s*([^\n]+)/i);
  return match ? match[1].trim() : undefined;
}
