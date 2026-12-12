import type { ImportOptions } from '../../services/chat/backup.js'

/**
 * 导入历史对话确认框里的选项状态（2.7.61）。
 *
 * 三项的默认值就是「与之前完全一致」的导入：导入全部分支、全部对话、不限制消息数。
 */

/** 分支开关：开 = 导入全部分支（默认），关 = 只导入当前显示的分支 */
export type ImportOptionState = {
  importAllBranches: boolean
  /** 只导入最近更新的若干个对话；null = 全部导入 */
  maxSessions: number | null
  /** 单个对话最多保留的消息数；null = 不限制 */
  maxMessages: number | null
}

export const defaultImportOptions = (): ImportOptionState => ({
  importAllBranches: true,
  maxSessions: null,
  maxMessages: null,
})

/** 界面状态 → 导入选项。两项数字为 null 时不传该字段。 */
export const toImportOptions = (state: ImportOptionState): ImportOptions => ({
  branches: state.importAllBranches ? 'all' : 'current',
  ...(state.maxSessions === null ? {} : { maxSessions: state.maxSessions }),
  ...(state.maxMessages === null ? {} : { maxMessages: state.maxMessages }),
})

/** 被选项略过的对话数；为 0 时结果里不显示这一句。 */
export const skippedSessionCount = (skippedBySessionLimit: number): number =>
  skippedBySessionLimit > 0 ? skippedBySessionLimit : 0
