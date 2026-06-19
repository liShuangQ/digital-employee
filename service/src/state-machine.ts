/**
 * 任务状态机 — wait → doing → done / closed / cancel
 */

import type { TaskClient, TaskStatus } from "./task-platform/client.js";

const VALID_TRANSITIONS: Record<string, TaskStatus[]> = {
  wait: ["doing"],
  doing: ["done", "closed", "cancel"],
  done: ["closed"],
  closed: [],
  cancel: [],
};

/** 校验状态流转是否合法 */
export function canTransition(from: string, to: string): boolean {
  const allowed = VALID_TRANSITIONS[from];
  return allowed ? allowed.includes(to as TaskStatus) : false;
}

/** 执行状态流转。currentName 参数为兼容签名保留，REST 客户端忽略它。 */
export async function transition(
  client: TaskClient,
  taskId: number,
  currentName: string,
  from: string,
  to: string,
): Promise<void> {
  if (!canTransition(from, to)) {
    throw new Error(
      `Invalid state transition: ${from} → ${to} (task ${taskId})`,
    );
  }

  await client.updateTaskStatusPrefix(taskId, currentName, to as TaskStatus);
}
