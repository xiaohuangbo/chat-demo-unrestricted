import { formatDate } from '../../utils/format.js'
import * as db from './db.js'
import { mergeHistory as storeMergeHistory, replaceHistory, useChatStore } from './store.js'
import type { MergeHistoryResult } from './store.js'
import type { Session } from './types.js'

export { BackupError } from './history/errors.js'
import type { ImportOptions, ImportProgress, ImportSummary } from './history/importArchive.js'

export type { ImportOptions, ImportProgress, ImportSummary, MergeHistoryResult }

// 导入、导出与全部删除串行处理，避免读取归档时数据被清空或两个替换事务交错。
let backupQueue: Promise<unknown> = Promise.resolve()

const enqueueBackup = <T>(run: () => Promise<T>): Promise<T> => {
  const task = backupQueue.then(run)
  backupQueue = task.catch(() => {})
  return task
}

const backupFileName = (date: Date) => `deepseek_data-${formatDate(date)}.zip`

/** 导出为历史会话导出格式的 ZIP，可再次导入。 */
export const exportHistory = (): Promise<{ name: string; blob: Blob }> =>
  enqueueBackup(async () => {
    // 列表和已加载内容保留导出开始时的快照；未打开的会话逐条读取，不填满详情缓存。
    const { sessions, sessionCache } = useChatStore.getState()
    async function* readSessions(): AsyncGenerator<Session> {
      for (const summary of sessions) {
        const session = Object.hasOwn(sessionCache, summary.id)
          ? sessionCache[summary.id]
          : await db.loadSession(summary.id)
        if (!session) {
          throw new Error(`History session disappeared during export: ${summary.id}`)
        }
        // 详情读取期间可能重命名，归档标题与开始时的列表保持一致。
        yield { ...session, ...summary }
      }
    }
    const { exportArchive } = await import('./history/exportArchive.js')
    const now = new Date()
    const blob = await exportArchive(readSessions())
    return { name: backupFileName(now), blob }
  })

/**
 * 确认覆盖后调用：先检查 ZIP 格式与版本，校验失败时保留正在生成的回答；
 * 通过后从 ZIP 流式写入暂存，成功才替换原有会话与图片原件。
 * `onProgress` 汇报已处理的 ZIP 条目数、总数与已写入暂存的会话数，供设置页画进度条。
 * `options` 是导入选项（分支 / 单对话消息上限 / 只导入最近若干个对话），缺省与之前一致。
 * 返回导入摘要：归档里的对话数、实际导入数、因「只导入最近 N 个」略过的数量。
 */
export const importHistory = (
  file: File,
  onProgress?: (progress: ImportProgress) => void,
  options: ImportOptions = {}
): Promise<ImportSummary> =>
  enqueueBackup(async () => {
    const { checkArchiveFormat, importArchive } = await import('./history/importArchive.js')
    await checkArchiveFormat(file)
    let summary: ImportSummary = { total: 0, imported: 0, skippedBySessionLimit: 0 }
    await replaceHistory(async () => {
      summary = await importArchive(file, onProgress, options)
    })
    return summary
  })

/**
 * 追加合并导入（移植自 DeepChat）：校验 ZIP 并写入暂存后增量合入本地，
 * 绝不删除任何现有会话与附件；同 ID 对话保留消息更全或更新的版本。
 * 进度语义与覆盖导入一致，返回新增 / 更新 / 保留计数供界面反馈。
 * `skippedBySessionLimit` 是因「只导入最近 N 个」而未参与合并的对话数。
 */
export const mergeHistory = (
  file: File,
  onProgress?: (progress: ImportProgress) => void,
  options: ImportOptions = {}
): Promise<MergeHistoryResult & { skippedBySessionLimit: number }> =>
  enqueueBackup(async () => {
    const { checkArchiveFormat, importArchive } = await import('./history/importArchive.js')
    await checkArchiveFormat(file)
    let summary: ImportSummary = { total: 0, imported: 0, skippedBySessionLimit: 0 }
    const result = await storeMergeHistory(async () => {
      summary = await importArchive(file, onProgress, options)
    })
    return { ...result, skippedBySessionLimit: summary.skippedBySessionLimit }
  })

/** 确认删除后调用：以空历史原子替换全部本地会话与附件，保留 API Key 和其他设置。 */
export const clearHistory = (): Promise<void> =>
  enqueueBackup(async () => {
    await replaceHistory(async () => {})
  })
