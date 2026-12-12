import * as db from '../db.js'
import type { Session } from '../types.js'
import { BackupError, fail } from './errors.js'
import type { SessionIndexEntry } from './format.js'
import { INDEX_PATH, MANIFEST_PATH, USER_PATH, parseSessionPath, sessionFilesDir } from './paths.js'
import { checkManifest, readSessionFile, readSessionIndex } from './schema.js'
import { toLocalSession, type ImportBranches } from './toLocal.js'
import {
  ArchiveError,
  isZipFile,
  readArchive,
  readEntry,
  skipEntry,
  type ArchiveEntry,
} from './zipReader.js'

/** 导入进度：已处理的会话数与总会话数（附件随会话一起读取，按键不计） */
export type ImportProgress = { done: number; total: number }

/** 导入选项（2.7.61）：三项都缺省时行为与之前逐字节一致。 */
export type ImportOptions = {
  /** 分支：all 保留全部节点（默认）；current 只保留每个对话当前显示的分支 */
  branches?: ImportBranches
  /** 单个对话最多保留的消息条数；缺省不限 */
  maxMessages?: number
  /** 只导入最近更新的若干个对话（按索引的 updated_at 取最新的）；缺省全部导入 */
  maxSessions?: number
}

/** 导入结果摘要：被选项略过的对话数，供界面如实告知。 */
export type ImportSummary = {
  /** 归档里的对话总数 */
  total: number
  /** 实际导入的对话数 */
  imported: number
  /** 因「只导入最近 N 个」而略过的对话数 */
  skippedBySessionLimit: number
}

/**
 * 从索引里挑出要导入的会话 ID。
 * 与官方索引的排序口径一致：updated_at 降序，其次 inserted_at 降序，最后 id 升序。
 */
export const selectSessionIds = (
  index: SessionIndexEntry[],
  maxSessions: number | undefined
): Set<string> | null => {
  if (maxSessions === undefined || !(maxSessions > 0) || index.length <= maxSessions) {
    return null
  }
  const ranked = [...index].sort((a, b) => {
    const byUpdated = Date.parse(b.updated_at) - Date.parse(a.updated_at)
    if (byUpdated !== 0) {
      return byUpdated
    }
    const byInserted = Date.parse(b.inserted_at) - Date.parse(a.inserted_at)
    return byInserted !== 0 ? byInserted : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return new Set(ranked.slice(0, maxSessions).map((entry) => entry.id))
}

const fileOwner = (path: string) => /^chat_sessions\/([^/]+)_files\//.exec(path)?.[1]

/** 从原件字节补充图片 MIME；无法识别时为空字符串，图片身份仍由归档的 is_image 决定。 */
const imageType = (bytes: Uint8Array): string => {
  const startsWith = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte)
  const header = new TextDecoder('ascii').decode(bytes.subarray(0, 12))
  if (startsWith(0xff, 0xd8, 0xff)) {
    return 'image/jpeg'
  }
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return 'image/png'
  }
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) {
    return 'image/gif'
  }
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') {
    return 'image/webp'
  }
  if (startsWith(0x42, 0x4d)) {
    return 'image/bmp'
  }
  if (startsWith(0x49, 0x49, 0x2a, 0) || startsWith(0x4d, 0x4d, 0, 0x2a)) {
    return 'image/tiff'
  }
  if (header.slice(4, 8) === 'ftyp' && ['avif', 'avis'].includes(header.slice(8, 12))) {
    return 'image/avif'
  }
  return ''
}

const readJson = async (entry: ArchiveEntry): Promise<unknown> => {
  const decoder = new TextDecoder('utf-8')
  let text = ''
  for await (const chunk of entry.stream) {
    text += decoder.decode(chunk, { stream: true })
  }
  text += decoder.decode()
  try {
    return JSON.parse(text)
  } catch {
    return fail('backupInvalidJson')
  }
}

/**
 * 检查 ZIP 格式、首个 manifest 条目及格式版本。
 * 校验失败时保留正在生成的回答和现有暂存数据。
 */
export const checkArchiveFormat = async (file: File): Promise<void> => {
  if (!(await isZipFile(file))) {
    fail('backupUnrecognized')
  }
  try {
    for await (const entry of readArchive(file)) {
      if (entry.path !== MANIFEST_PATH) {
        fail('backupUnrecognized')
      }
      checkManifest(await readJson(entry))
      return
    }
  } catch (error) {
    throw error instanceof ArchiveError ? new BackupError('backupIncomplete') : error
  }
  fail('backupUnrecognized')
}

/**
 * 按会话读取 JSON 和对应文件，保留归档物理顺序的格式校验。
 * 也支持会话与图片交错排列、index 位于末尾的条目顺序。
 * 写入导入暂存存储；调用方负责先清空暂存，成功后替换正式数据，失败时清理暂存。
 *
 * 选项见 ImportOptions；设置了「只导入最近 N 个」时先读一次索引确定范围，
 * 被略过的会话连同它的图片都不读取，返回值如实报告略过了多少个。
 */
export const importArchive = async (
  file: File,
  onProgress?: (progress: ImportProgress) => void,
  options: ImportOptions = {}
): Promise<ImportSummary> => {
  if (!(await isZipFile(file))) {
    fail('backupUnrecognized')
  }
  // 限制会话数时索引排在会话文件之后，先单独把它读出来确定导入范围。
  let selected: Set<string> | null = null
  if (options.maxSessions !== undefined && options.maxSessions > 0) {
    for await (const entry of readArchive(file)) {
      if (entry.path === INDEX_PATH) {
        selected = selectSessionIds(readSessionIndex(await readJson(entry)), options.maxSessions)
        break
      }
    }
  }
  const imported = new Set<string>()
  const skipped = new Set<string>()
  // 归档里的对话总数（不受「只导入最近 N 个」影响），用于返回摘要。
  let archiveSessions = 0
  const firstImageOffset = new Map<string, number>()
  const fileSessions = new Map<string, Set<string>>()
  // 同一图片可能出现在多个会话目录，待写入的原件也参与去重。
  const stored = new Map<string, string>()
  let manifest = false
  let index: SessionIndexEntry[] | undefined
  let currentSessionId: string | undefined
  let totalSessions = 0

  const maxSessionBatchCount = 32
  const maxSessionBatchBytes = 2 * 1024 * 1024
  let sessionBatch: Session[] = []
  let sessionBatchBytes = 0
  const flushSessions = async () => {
    if (!sessionBatch.length) {
      return
    }
    await flushImages()
    await db.addStagingSessions(sessionBatch)
    sessionBatch = []
    sessionBatchBytes = 0
    if (imported.size < totalSessions) {
      onProgress?.({ done: imported.size, total: totalSessions })
    }
  }

  const maxImageBatchCount = 16
  const maxImageBatchBytes = 4 * 1024 * 1024
  let imageBatch: db.StoredFile[] = []
  let imageBatchBytes = 0
  const flushImages = async () => {
    if (!imageBatch.length) {
      return
    }
    await db.saveStagingFiles(imageBatch)
    imageBatch = []
    imageBatchBytes = 0
  }
  const saveImage = async (entry: ArchiveEntry, id: string) => {
    if (entry.offset >= (firstImageOffset.get(id) ?? Infinity)) {
      await skipEntry(entry)
      return
    }
    if (imageBatchBytes + entry.size > maxImageBatchBytes) {
      await flushImages()
    }
    const blob = await readEntry(entry, imageType)
    imageBatch.push({ id, blob })
    imageBatchBytes += blob.size
    firstImageOffset.set(id, entry.offset)
    stored.set(id, blob.type)
    if (imageBatch.length >= maxImageBatchCount || imageBatchBytes >= maxImageBatchBytes) {
      await flushImages()
    }
  }

  try {
    const entries: ArchiveEntry[] = []
    const filesBySession = new Map<string, ArchiveEntry[]>()
    for await (const entry of readArchive(file)) {
      entries.push(entry)
      const id = parseSessionPath(entry.path)
      if (id !== null) {
        filesBySession.set(id, [])
      } else {
        filesBySession.get(fileOwner(entry.path) ?? '')?.push(entry)
      }
    }
    totalSessions = filesBySession.size
    // 限制会话数时，进度与校验都只针对被选中的会话。
    archiveSessions = totalSessions
    if (selected) {
      for (const id of filesBySession.keys()) {
        if (!selected.has(id)) {
          skipped.add(id)
        }
      }
      totalSessions -= skipped.size
    }
    onProgress?.({ done: 0, total: totalSessions })
    for (const entry of entries) {
      const { path } = entry
      const sessionId = parseSessionPath(path)
      if (!manifest) {
        if (path !== MANIFEST_PATH) {
          fail('backupUnrecognized')
        }
        checkManifest(await readJson(entry))
        manifest = true
      } else if (path === USER_PATH && !index && imported.size === 0) {
        // 账号信息（已脱敏）不导入；文件可能缺失。
        await skipEntry(entry)
      } else if (sessionId !== null && !index) {
        if (skipped.has(sessionId)) {
          // 不在导入范围内的会话：不解析，它的图片随后也一并跳过。
          await skipEntry(entry)
          continue
        }
        if (sessionBatchBytes + entry.size > maxSessionBatchBytes) {
          await flushSessions()
        }
        const local = toLocalSession(readSessionFile(await readJson(entry)), options)
        if (local.session.id !== sessionId || imported.has(sessionId)) {
          fail('backupIncomplete')
        }
        imported.add(sessionId)
        currentSessionId = sessionId
        for (const fileEntry of filesBySession.get(sessionId) ?? []) {
          const id = local.images.get(fileEntry.path)
          await (id === undefined ? skipEntry(fileEntry) : saveImage(fileEntry, id))
        }
        for (const message of local.session.messages) {
          if (message.role !== 'user') {
            continue
          }
          for (const attachment of message.files) {
            let sessions = fileSessions.get(attachment.id)
            if (!sessions) {
              sessions = new Set()
              fileSessions.set(attachment.id, sessions)
            }
            sessions.add(sessionId)
          }
        }
        sessionBatch.push(local.session)
        sessionBatchBytes += entry.size
        if (
          sessionBatch.length >= maxSessionBatchCount ||
          sessionBatchBytes >= maxSessionBatchBytes
        ) {
          await flushSessions()
        }
      } else if (path === INDEX_PATH && !index) {
        index = readSessionIndex(await readJson(entry))
        await flushSessions()
      } else if (
        skipped.has(fileOwner(path) ?? '') ||
        (index
          ? !imported.has(fileOwner(path) ?? '')
          : !currentSessionId || !path.startsWith(sessionFilesDir(currentSessionId)))
      ) {
        if (skipped.has(fileOwner(path) ?? '')) {
          // 被略过的会话的图片：归档里的位置仍然合法，只是不读取。
          await skipEntry(entry)
        } else {
          // 附件正文已随所属会话处理，此处仍校验归档中的位置。
          fail('backupIncomplete')
        }
      }
    }
  } catch (error) {
    throw error instanceof ArchiveError ? new BackupError('backupIncomplete') : error
  }
  if (!manifest) {
    fail('backupUnrecognized')
  }
  // index 只列出成功写出的会话：每个会话文件都在索引里，导入的正好是被选中的那些。
  const listed = new Set(index?.map((entry) => entry.id))
  if (
    !index ||
    listed.size !== index.length ||
    (selected ? [...selected].some((id) => !imported.has(id)) : listed.size !== imported.size) ||
    [...imported].some((id) => !listed.has(id))
  ) {
    fail('backupIncomplete')
  }
  await flushSessions()
  const targetSessions = new Set<string>()
  for (const [id, type] of stored) {
    if (!type) {
      continue
    }
    for (const sessionId of fileSessions.get(id) ?? []) {
      targetSessions.add(sessionId)
    }
  }
  if (targetSessions.size > 0) {
    await db.updateStagingFileTypes(stored, targetSessions)
  }
  if (totalSessions > 0) {
    onProgress?.({ done: imported.size, total: totalSessions })
  }
  return {
    total: archiveSessions,
    imported: imported.size,
    skippedBySessionLimit: skipped.size,
  }
}
