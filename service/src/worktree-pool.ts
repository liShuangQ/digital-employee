/**
 * Worktree Pool — 预建 N 个 worktree slot 的生命周期管理
 *
 * 状态机: idle → acquire (in_use) → release (idle)
 *                     ↓
 *                lock (locked) → resume (in_use) → release (idle)
 */

import { execFile } from "child_process";
import { existsSync, rmSync, mkdirSync } from "fs";
import path from "path";
import crypto from "crypto";
import type { RouteTable } from "./routing.js";
import { info, warn, debug } from "./logger.js";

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
          info("pool", `slot ${i} reused existing worktree`, { dir });
          continue;
        }
        // Corrupted — clean up and rebuild
        warn("pool", `slot ${i} has invalid worktree, rebuilding`, { dir });
        rmSync(dir, { recursive: true, force: true });
      }

      // Create fresh worktree
      await this.runGit(["worktree", "add", "--detach", dir, this.defaultBranch], this.repoPath);
      this.slots.push({
        id: i, dir, status: "idle", taskId: null, branch: null,
        repoPath: this.repoPath, lockedAt: null,
      });
      info("pool", `slot ${i} created worktree`, { dir });
    }

    info("pool", `initialized`, {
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

  /** Reset a worktree dir to clean main state (used during init for existing dirs) */
  private async resetSlotDir(dir: string): Promise<void> {
    try {
      const branch = await this.runGit(["rev-parse", "--abbrev-ref", "HEAD"], dir);
      if (branch && branch !== this.defaultBranch) {
        // On a task branch — clean it up
        await this.runGit(["checkout", "--detach"], dir);
        await this.runGit(["branch", "-D", branch], dir).catch(() => {});
        info("pool", `cleaned up leftover branch on init`, { dir, branch });
      }
      // Always clean untracked files
      await this.runGit(["clean", "-fdx"], dir).catch(() => {});
    } catch (err) {
      warn("pool", `failed to reset worktree dir, will rebuild`, {
        dir,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err; // caller will rm + rebuild
    }
  }

  // ── Acquire / Release / Lock / Resume ──

  /** Acquire a slot for a task. Blocks until one is free. */
  async acquire(taskId: number, role: string, version: number): Promise<WorktreeSlot> {
    let slot = this.slots.find((s) => s.status === "idle");
    if (!slot) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      return this.acquire(taskId, role, version);
    }

    slot.status = "in_use";
    slot.taskId = taskId;

    try {
      // Sync to latest main
      await this.runGit(["fetch", "origin"], slot.dir).catch(() => {});
      await this.runGit(["checkout", "--detach", this.defaultBranch], slot.dir);
      await this.runGit(["pull", "--ff-only", "origin", this.defaultBranch], slot.dir).catch(() => {});
      await this.runGit(["clean", "-fdx"], slot.dir);

      // Create task branch
      const hex = crypto.randomBytes(2).toString("hex");
      const branch = `task-${role}-${String(taskId).padStart(5, "0")}-${hex}-v${version}`;
      await this.runGit(["checkout", "-b", branch], slot.dir);

      slot.branch = branch;
      info("pool", `slot acquired`, { slotId: slot.id, taskId, branch, dir: slot.dir });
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
      try {
        await this.runGit(["checkout", "--detach"], slot.dir);
      } catch (err) {
        warn("pool", `checkout main failed during release`, {
          slotId: slot.id, error: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        await this.runGit(["branch", "-D", slot.branch], slot.dir);
      } catch (err) {
        debug("pool", `branch delete failed (may not exist)`, {
          slotId: slot.id, branch: slot.branch,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    try {
      await this.runGit(["clean", "-fdx"], slot.dir);
    } catch (err) {
      debug("pool", `clean failed during release`, {
        slotId: slot.id, error: err instanceof Error ? err.message : String(err),
      });
    }

    slot.status = "idle";
    slot.taskId = null;
    slot.branch = null;
    slot.lockedAt = null;

    // Wake next waiter
    const next = this.waiters.shift();
    if (next) next();

    info("pool", `slot released`, { slotId: slot.id });
  }

  /** Lock a slot for human review — no git operations. */
  lock(slot: WorktreeSlot, taskId: number): void {
    slot.status = "locked";
    slot.taskId = taskId;
    slot.lockedAt = Date.now();
    info("pool", `slot locked`, { slotId: slot.id, taskId });
  }

  /** Resume a locked slot by taskId. Falls back to acquire if not found. */
  async resume(taskId: number, role: string, version: number): Promise<WorktreeSlot> {
    const slot = this.slots.find((s) => s.status === "locked" && s.taskId === taskId);
    if (!slot) {
      info("pool", `no locked slot for task ${taskId}, falling back to acquire`);
      return this.acquire(taskId, role, version);
    }

    if (slot.branch) {
      await this.runGit(["checkout", slot.branch], slot.dir);
    }
    slot.status = "in_use";
    slot.lockedAt = null;
    info("pool", `slot resumed`, { slotId: slot.id, taskId, branch: slot.branch });
    return slot;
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
      info("pool-manager", `pool registered for repo "${repoId}"`, { repoPath: repoConfig.path });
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
