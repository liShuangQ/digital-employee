/**
 * Worktree Pool — 预建 N 个 worktree slot 的生命周期管理
 *
 * 状态机: idle → acquire (in_use) → release (idle)
 *
 * NEEDS_HUMAN 时不锁 slot：worker 把半成品 commit+push 到任务分支后 release，
 * 释放池子容量；人工指派回 AI 后 resume 走 acquire({resumeBranch}) 把同一条分支
 * checkout 回来继续。多轮对话共用同一条 task-{role}-{taskId} 分支，代码自然累积。
 */

import { execFile } from "child_process";
import { existsSync, rmSync, mkdirSync } from "fs";
import path from "path";
import type { RouteTable } from "./routing.js";
import { info, warn, debug } from "./logger.js";

// ── 分支命名（确定性，多轮对话共用同一条分支） ──

/**
 * 任务分支名：task-{role}-{taskId 5位补零}
 *
 * NEEDS_HUMAN 的半成品和最终 done 结果都 push 到这同一条分支。
 * 多轮对话 / BullMQ 重试共享同一分支，代码自然累积。
 */
export function taskBranch(role: string, taskId: number): string {
  return `task-${role}-${String(taskId).padStart(5, "0")}`;
}

// ── 类型 ──

export interface WorktreeSlot {
  id: number;
  dir: string;
  status: "idle" | "in_use" | "locked";
  taskId: number | null;
  branch: string | null;
  repoPath: string;
  lockedAt: number | null;
}

export interface PoolStatus {
  total: number;
  idle: number;
  inUse: number;
  locked: number;
  waiters: number;
}

// ── WorktreePool ──

export class WorktreePool {
  private slots: WorktreeSlot[] = [];
  private waiters: Array<(value: void) => void> = [];
  /** Promise chain for serializing git operations within this pool */
  private gitQueue: Promise<void> = Promise.resolve();
  private defaultBranch: string = "main";
  private configuredBranch: string | undefined;

  constructor(
    private business: string,
    private repoPath: string,
    private poolSize: number,
    private workspaceBase: string,
    configuredBranch?: string,
  ) {
    this.configuredBranch = configuredBranch;
    if (configuredBranch) {
      this.defaultBranch = configuredBranch;
    }
  }

  // ── Git helper ──

  /** Execute a git command, serialized via internal promise chain */
  private runGit(args: string[], cwd: string): Promise<string> {
    const task = () =>
      new Promise<string>((resolve, reject) => {
        execFile("git", args, { cwd }, (err: Error | null, stdout: string, stderr: string) => {
          if (err) {
            const detail = stderr?.trim() || err.message;
            reject(new Error(`git ${args.join(" ")} (cwd=${cwd}): ${detail}`));
          } else {
            resolve(stdout.trim());
          }
        });
      });
    // Chain onto the serial queue; errors are caught per-task
    const p: Promise<string | void> = this.gitQueue.then(() => task());
    // Keep the chain alive regardless of this task's outcome
    this.gitQueue = p.then(() => {}, () => {});
    return p as Promise<string>;
  }

  // ── Lifecycle ──

  /** Initialize pool: create or reuse worktree slots. Idempotent. */
  async init(): Promise<void> {

    // Detect the repo default branch from HEAD (e.g. main vs master)
    // Skip autodetect if a branch was explicitly configured
    if (!this.configuredBranch) {
      const headRef = await this.runGit(["symbolic-ref", "--short", "HEAD"], this.repoPath);
      if (headRef) {
        this.defaultBranch = headRef;
      }
    }

    const poolDir = path.join(this.workspaceBase, this.business);
    if (!existsSync(poolDir)) {
      mkdirSync(poolDir, { recursive: true });
    }

    for (let i = 0; i < this.poolSize; i++) {
      const dir = path.join(poolDir, `wt-${i}`);

      if (existsSync(dir)) {
        const valid = await this.isWorktreeValid(dir);
        if (valid) {
          // Reuse existing — but reset to clean main if on a task branch
          await this.resetSlotDir(dir);
          this.slots.push({
            id: i, dir, status: "idle", taskId: null, branch: null,
            repoPath: this.repoPath, lockedAt: null,
          });
          info("pool", `slot ${i} 复用已有 worktree`, { dir });
          continue;
        }
        // Corrupted — clean up and rebuild
        warn("pool", `slot ${i} worktree 无效，正在重建`, { dir });
        rmSync(dir, { recursive: true, force: true });
      }

      // Create fresh worktree
      await this.runGit(["worktree", "add", "--detach", dir, this.defaultBranch], this.repoPath);
      this.slots.push({
        id: i, dir, status: "idle", taskId: null, branch: null,
        repoPath: this.repoPath, lockedAt: null,
      });
      info("pool", `slot ${i} 已创建 worktree`, { dir });
    }

    info("pool", `已初始化`, {
      business: this.business,
      poolSize: this.poolSize,
      poolDir,
    });
  }

  private async isWorktreeValid(dir: string): Promise<boolean> {
    try {
      await this.runGit(["rev-parse", "--git-dir"], dir);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 硬重置一个 worktree 目录：丢弃所有本地修改 + 删未跟踪文件。
   *
   * 必须在任何 checkout 之前调用。原因：worker 执行任务时会往 worktree 写入
   * prompt.md、agent-output.log（已跟踪文件的修改）以及 Agent 产出的代码（可能
   * 是未跟踪文件）。这些残留会导致后续 checkout 失败（"local changes would be
   * overwritten"）。`git clean -fdx` 只删未跟踪文件，删不掉已跟踪文件的修改，
   * 所以必须先 `git reset --hard` 再 `clean`。
   */
  private async hardReset(dir: string): Promise<void> {
    // reset --hard：丢弃已跟踪文件的修改（prompt.md / agent-output.log 等）
    await this.runGit(["reset", "--hard"], dir).catch(() => {});
    // clean -fdx：删未跟踪文件与目录（.ai-attachments、Agent 新建文件等）
    await this.runGit(["clean", "-fdx"], dir).catch(() => {});
  }

  /** Reset a worktree dir to clean main state (used during init for existing dirs) */
  private async resetSlotDir(dir: string): Promise<void> {
    try {
      // 先丢弃所有本地修改（prompt.md/agent-output.log 等），否则 checkout 会因
      // "local changes would be overwritten" 失败
      await this.hardReset(dir);
      const branch = await this.runGit(["rev-parse", "--abbrev-ref", "HEAD"], dir);
      if (branch && branch !== this.defaultBranch && branch !== "HEAD") {
        // On a task branch — detach then delete it
        await this.runGit(["checkout", "--detach"], dir);
        await this.runGit(["branch", "-D", branch], dir).catch(() => {});
         info("pool", `初始化时清理残留分支`, { dir, branch });
      }
      // 再清一次（checkout 后可能有新文件）
      await this.hardReset(dir);
    } catch (err) {
       warn("pool", `重置 worktree 目录失败，将重建`, {
        dir,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err; // caller will rm + rebuild
    }
  }

  // ── Acquire / Release / Resume ──

  /**
   * Acquire a slot for a task. Blocks until one is free (with a hard timeout
   * that acts as a deadlock backstop — see ACQUIRE_TIMEOUT_MS).
   *
   * @param opts.resumeBranch 若指定，且该分支在远端存在，则 checkout 复用它
   *                          （用于 NEEDS_HUMAN 恢复，多轮对话共用同一条分支）。
   *                          未指定时按 {role}/{taskId} 生成确定性正式分支名，
   *                          远端不存在则从 defaultBranch 新建。
   */
  async acquire(
    taskId: number,
    role: string,
    version: number,
    opts?: { resumeBranch?: string },
  ): Promise<WorktreeSlot> {
    let slot = this.slots.find((s) => s.status === "idle");
    if (!slot) {
      // 等待空闲 slot，带超时兜底：超时后 throw → BullMQ 重试，释放并发槽，
      // 避免某个任务永久占住 Worker 并发槽形成死锁。
      const ACQUIRE_TIMEOUT_MS = 9 * 60 * 60 * 1000; // 9h
      const timer = setTimeout(() => {
        // 超时唤醒（若仍无 idle slot，下方检查会 throw）
        const idx = this.waiters.indexOf(noopResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        noopResolve();
      }, ACQUIRE_TIMEOUT_MS);
      let noopResolve: () => void = () => {};
      await new Promise<void>((resolve) => {
        noopResolve = resolve;
        this.waiters.push(resolve);
      });
      clearTimeout(timer);

      slot = this.slots.find((s) => s.status === "idle");
      if (!slot) {
        throw new Error(
          `acquire 等待 slot 超时 (${ACQUIRE_TIMEOUT_MS / 1000}s)，释放并发槽触发 BullMQ 重试`,
        );
      }
    }

    slot.status = "in_use";
    slot.taskId = taskId;

    try {
      await this.runGit(["fetch", "origin"], slot.dir).catch(() => {});
      const branch = opts?.resumeBranch ?? taskBranch(role, taskId);

      // 冲突预清理：若目标分支已被另一个 slot 占用（同 taskId 的 BullMQ 重试场景，
      // 上一次失败的 job 可能没跑完 release 就被重试，wt-0 仍 checkout 在 task 分支上），
      // 先把那个占用 slot 复位（硬重置 + detached + 删本地分支），否则本 slot 的 checkout
      // 会被 git worktree 独占机制拒绝（"already used by worktree at ..."）。
      const owner = this.slots.find((s) => s !== slot && s.branch === branch);
      if (owner) {
        warn("pool", `目标分支已被 slot ${owner.id} 占用，先复位`, { branch, ownerSlot: owner.id, ownerDir: owner.dir });
        await this.hardReset(owner.dir);
        await this.runGit(["checkout", "--detach"], owner.dir).catch(() => {});
        await this.runGit(["branch", "-D", branch], owner.dir).catch(() => {});
        owner.branch = null;
      }

      // 本 slot checkout 前先硬重置，丢弃上一次任务残留的本地修改（prompt.md 等），
      // 否则 checkout 会因 "local changes would be overwritten" 失败。
      await this.hardReset(slot.dir);

      // 分支在远端已存在 → checkout 复用（多轮对话 / BullMQ 重试 共用同一条分支）
      // 不存在 → 从 defaultBranch 新建确定性分支
      // 注意：ls-remote 的 pattern 是对 ref 全名做 fnmatch（末尾段通配），
      // "task-dev-500136" 会误匹配 "feature/task-dev-500136" 等。必须加 refs/heads/
      // 前缀做精确匹配，避免新任务误把别的同名后缀分支当成可复用分支。
      const remoteExists = await this.runGit(
        ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], slot.dir,
      ).then((out) => out.trim().length > 0).catch(() => false);

      if (remoteExists) {
        await this.runGit(["checkout", "-B", branch, `origin/${branch}`], slot.dir);
      } else {
        await this.runGit(["checkout", "--detach", this.defaultBranch], slot.dir);
        await this.runGit(["pull", "--ff-only", "origin", this.defaultBranch], slot.dir).catch(() => {});
        // checkout -B（而非 -b）：即使本地残留同名分支（上次失败未清理）也能强制重置，
        // 避免 "a branch named 'xxx' already exists" 导致任务无法重试。
        await this.runGit(["checkout", "-B", branch], slot.dir);
      }

      slot.branch = branch;
       info("pool", `slot 已获取`, { slotId: slot.id, taskId, branch, dir: slot.dir, resumed: remoteExists });
    } catch (err) {
      // acquire failed — release slot back to idle
      slot.status = "idle";
      slot.taskId = null;
      slot.branch = null;
      throw err;
    }

    return slot;
  }

  /** Release a slot: local cleanup only (remote branch preserved for review). */
  async release(slot: WorktreeSlot): Promise<void> {
    if (slot.branch) {
      // 先硬重置丢弃任务产物（prompt.md/agent-output.log/Agent 代码修改），
      // 否则 checkout --detach 会因 "local changes would be overwritten" 失败。
      // 注意：done 分支的代码已 commit+push，reset --hard 只丢未提交的，不影响已提交成果。
      await this.hardReset(slot.dir);
      try {
        await this.runGit(["checkout", "--detach"], slot.dir);
      } catch (err) {
         warn("pool", `释放时 checkout main 失败`, {
          slotId: slot.id, error: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        await this.runGit(["branch", "-D", slot.branch], slot.dir);
      } catch (err) {
         debug("pool", `分支删除失败（可能不存在）`, {
          slotId: slot.id, branch: slot.branch,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    await this.hardReset(slot.dir);

    slot.status = "idle";
    slot.taskId = null;
    slot.branch = null;
    slot.lockedAt = null;

    // Wake next waiter
    const next = this.waiters.shift();
    if (next) next();

     info("pool", `slot 已释放`, { slotId: slot.id });
  }

  /**
   * Resume a task by acquiring a fresh slot and checking out the previously
   * pushed wip branch (read from Redis waiting:{taskId}.branch by the caller).
   *
   * Plan A 后不再有 locked 状态：NEEDS_HUMAN 会 push wip 分支后 release slot。
   * 恢复时由 worker 读出 branch 名传入。此方法保留为 acquire 的薄封装，
   * 兼容老的调用点（不传 branch = 全新分支）。
   */
  async resume(
    taskId: number,
    role: string,
    version: number,
    opts?: { resumeBranch?: string },
  ): Promise<WorktreeSlot> {
    return this.acquire(taskId, role, version, opts);
  }

  // ── Status ──

  getStatus(): PoolStatus {
    return {
      total: this.slots.length,
      idle: this.slots.filter((s) => s.status === "idle").length,
      inUse: this.slots.filter((s) => s.status === "in_use").length,
      locked: this.slots.filter((s) => s.status === "locked").length,
      waiters: this.waiters.length,
    };
  }
}

// ── PoolManager (global singleton) ──

class PoolManager {
  private pools = new Map<string, WorktreePool>();

  /**
   * Initialize pools from repos.jsonc route table.
   * Must be called once at startup, before any Worker starts.
   */
  async init(routeTable: RouteTable | null, poolSize: number): Promise<void> {
    if (!routeTable || Object.keys(routeTable.repos).length === 0) {
      throw new Error("repos.jsonc 不存在或为空，请配置 config/repos.jsonc");
    }

    for (const [repoId, repoConfig] of Object.entries(routeTable.repos)) {
      const pool = new WorktreePool(
        repoId,
        repoConfig.path,
        poolSize,
        repoConfig.workspace_base,
        repoConfig.default_branch,
      );
      await pool.init();
      this.pools.set(repoConfig.path, pool);
      info("pool-manager", `仓库 "${repoId}" 的 Pool 已注册`, { repoPath: repoConfig.path });
    }
  }

  getPool(repoPath: string): WorktreePool {
    const pool = this.pools.get(repoPath);
    if (!pool) {
      throw new Error(`No worktree pool found for repoPath: ${repoPath}`);
    }
    return pool;
  }
}

export const poolManager = new PoolManager();
