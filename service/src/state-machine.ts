/**
 * 任务状态机 — wait → doing → done
 */

import type { TaskClient } from "./task-platform/client.js";

type TaskStatus = "wait" | "doing" | "done";

const VALID_TRANSITIONS: Record<string, TaskStatus[]> = {
  wait: ["doing"],
  doing: ["done"],
  done: [],
};

/** 校验状态流转是否合法 */
export function canTransition(from: string, to: string): boolean {
  const allowed = VALID_TRANSITIONS[from];
  return allowed ? allowed.includes(to as TaskStatus) : false;
}

/** 执行状态流转，调用禅道 API */
export async function transition(
  taskClient: TaskClient,
  taskId: number,
  from: string,
  to: string,
): Promise<void> {
  if (!canTransition(from, to)) {
    throw new Error(
      `Invalid state transition: ${from} → ${to} (task ${taskId})`,
    );
  }

  await taskClient.updateTaskStatus(taskId, to);
}
