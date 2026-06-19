/**
 * 共享类型 —— task-adapter 内部数据模型
 *
 * 字段形状与 service/src/task-platform/client.ts 的 PlatformTask / ActionRecord 对齐，
 * 是两端 REST 契约的一部分。修改这些字段 = 修改契约。
 */

export type TaskStatus = "wait" | "doing" | "done" | "closed" | "cancel";

/** 任务详情中的操作记录（审计日志，模仿禅道 actions） */
export interface ActionRecord {
  actor: string;
  action: string;   // commented | assigned | status_changed | uploaded | edited
  comment: string;
  date: string;     // "YYYY-MM-DD HH:mm:ssZ"
}

export interface TaskFile {
  id: number;
  name: string;
  url: string;      // 相对路径 "/api/files/:id"，client 端拼 baseUrl
}

export interface Task {
  id: number;
  title: string;
  status: TaskStatus;
  assignedTo: string;
  priority: number;
  desc: string;
  estimate: number;
  consumed: number;
  deadline: string;
  type: string;             // 任务类型，如 "开发"、"测试"、"需求分析"
  openedDate: string;
  lastEditedDate: string;
  actions: ActionRecord[];  // 审计/操作时间线（评论 + 指派 + 状态变更）
  files: TaskFile[];        // 附件列表
}

export interface Comment {
  id: number;
  task: number;
  account: string;
  content: string;
  date: string;
}

/** UI 账号信息（GET /internal/accounts 返回） */
export interface AccountInfo {
  ai: string;        // AI 账号（resume 触发目标）
  humans: string[];  // 人类账号
}
