import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { normalizeStoredSession } from './normalizeStoredSession.js'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'

/** IndexedDB 存储结构版本；新增或调整存储、索引时递增。 */
const DB_VERSION = 11

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>('chat-demo', DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      // 初始化当前格式需要的存储与索引，不迁移旧消息。
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    },
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary)

/** 读取全部会话详情（消息树）；会话搜索在本机扫描时用，读到时统一做结构兜底 */
export const loadAllSessions = async (): Promise<Session[]> => {
  const rows = await (await getDB()).getAll('sessions')
  return rows
    .map((row) => normalizeStoredSession(row))
    .filter((session): session is Session => session !== undefined)
}

export const loadSession = async (id: string): Promise<Session | undefined> =>
  normalizeStoredSession(await (await getDB()).get('sessions', id))

export const saveSession = async (session: Session, files: StoredFile[] = []): Promise<void> => {
  const summary = storedSummary(session)
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        for (const file of files) {
          await tx.objectStore('files').put(file)
        }
        await tx.objectStore('sessions').put(session)
        await tx.objectStore('sessionSummaries').put(summary)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = normalizeStoredSession(await sessions.get(id))
        if (session) {
          session.title = title
          session.titleSource = 'user'
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/**
 * 批量置顶 / 取消置顶：只改标记，不动 updatedAt（排序仍按最近更新）。
 * 未加载的会话也从库里读出来一起改，列表与详情保持一致。
 */
export const setSessionPinned = async (ids: readonly string[], pinned: boolean): Promise<void> => {
  if (!ids.length) {
    return
  }
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const summaries = tx.objectStore('sessionSummaries')
        for (const id of ids) {
          const session = normalizeStoredSession(await sessions.get(id))
          if (!session) {
            continue
          }
          if (pinned) {
            session.pinned = true
          } else {
            delete session.pinned
          }
          await sessions.put(session)
          const summary = await summaries.get(id)
          if (summary) {
            await summaries.put(storedSummary(session))
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 归档标记与置顶类似，只更新详情和轻量列表元数据，不触碰消息内容或时间戳。 */
export const setSessionArchived = async (
  ids: readonly string[],
  archived: boolean
): Promise<void> => {
  if (!ids.length) {
    return
  }
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const summaries = tx.objectStore('sessionSummaries')
        for (const id of ids) {
          const session = normalizeStoredSession(await sessions.get(id))
          if (!session) {
            continue
          }
          if (archived) {
            session.archived = true
          } else {
            delete session.archived
          }
          await sessions.put(session)
          const summary = await summaries.get(id)
          if (summary) {
            await summaries.put(storedSummary(session))
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 只被本会话引用的附件本地 id：删除会话后本地原件与云端副本可据此一并清理 */
export const listExclusiveFileIds = async (sessionId: string): Promise<string[]> => {
  const db = await getDB()
  const summaries = await db.getAll('sessionSummaries')
  const target = summaries.find((summary) => summary.id === sessionId)
  const fileIds: string[] = target?.fileIds ?? []
  if (!fileIds.length) {
    return []
  }
  return fileIds.filter(
    (fileId) => summaries.filter((summary) => (summary.fileIds ?? []).includes(fileId)).length <= 1
  )
}

export const deleteSession = async (sessionId: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const summary = await summaries.get(sessionId)
        await tx.objectStore('sessions').delete(sessionId)
        await summaries.delete(sessionId)
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  if (!files.length) {
    return
  }
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await (await getDB()).get('files', id))?.blob

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

/** 批量写入暂存会话：一次事务写入一批，减少导入时的 IndexedDB 往返 */
export const addStagingSessions = async (sessions: Session[]): Promise<void> => {
  if (!sessions.length) {
    return
  }
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([...sessions.map((session) => tx.store.add(session)), tx.done])
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/**
 * 回填 MIME，保留归档中的 isImage 标识。
 * 只处理引用了可识别图片原件的会话，不再全表游标扫描。
 */
export const updateStagingFileTypes = async (
  types: ReadonlyMap<string, string>,
  sessionIds: ReadonlySet<string>
): Promise<void> => {
  if (sessionIds.size === 0) {
    return
  }
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([
    (async () => {
      try {
        for (const id of sessionIds) {
          const session = await tx.store.get(id)
          if (!session) {
            continue
          }
          let changed = false
          for (const message of session.messages) {
            if (message.role !== 'user') {
              continue
            }
            for (const file of message.files) {
              const type = types.get(file.id) ?? ''
              if (file.mimeType !== type) {
                file.mimeType = type
                changed = true
              }
            }
          }
          if (changed) {
            await tx.store.put(session)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换会话、摘要和原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 */
export const commitStaging = async (): Promise<SessionSummary[]> => {  const summaries: SessionSummary[] = []
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      await target.clear()
      if (to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        await target.put(cursor.value)
        if (to === 'sessions') {
          const summary = storedSummary(cursor.value as Session)
          await tx.objectStore('sessionSummaries').put(summary)
          summaries.push(toSessionSummary(summary))
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  return summaries
}

export type MergeStagingResult = {
  summaries: SessionSummary[]
  added: number
  updated: number
  kept: number
  updatedIds: string[]
  filesAdded: number
}

/** 同 ID 会话择优：消息更全的胜出，数量相同取更新时间更晚的 */
const shouldPreferStagedSession = (staged: Session, existing: Session): boolean => {
  if (staged.messages.length !== existing.messages.length) {
    return staged.messages.length > existing.messages.length
  }
  return staged.updatedAt > existing.updatedAt
}

/** 归档不携带的本地字段（置顶、归档、角色绑定、会话系统提示词等），合并更新时从现有记录继承 */
const LOCAL_INHERIT_FIELDS = [
  'pinned',
  'archived',
  'roleId',
  'roleIds',
  'mutedRoleIds',
  'systemPrompt',
  'titleSource',
  'betaMode',
] as const

const inheritLocalFields = (staged: Session, existing: Session): Session => {
  const merged: Session = { ...staged }
  for (const field of LOCAL_INHERIT_FIELDS) {
    if (merged[field] === undefined && existing[field] !== undefined) {
      Object.assign(merged, { [field]: existing[field] })
    }
  }
  return merged
}

/**
 * 追加合并导入（移植自 DeepChat）：绝不清空或删除正式库里的任何既有对话与附件。
 * 小批量短事务逐批从暂存合入，超大备份不会撑爆移动端 WebView，中途意外中断也不伤旧存档；
 * 同 ID 对话保留消息更全或更新的版本，本地专属字段从现有记录继承。
 */
export const mergeStaging = async (): Promise<MergeStagingResult> => {
  const database = await getDB()

  // 原件：只补缺失的 id，已有的不动
  let filesAdded = 0
  const fileKeys = await database.getAllKeys('filesStaging')
  for (let i = 0; i < fileKeys.length; i += 5) {
    const batch = fileKeys.slice(i, i + 5)
    const tx = database.transaction(['files', 'filesStaging'], 'readwrite')
    try {
      const targetFiles = tx.objectStore('files')
      const stagingFiles = tx.objectStore('filesStaging')
      for (const id of batch) {
        const [staged, existingKey] = await Promise.all([
          stagingFiles.get(id),
          targetFiles.getKey(id),
        ])
        if (staged && existingKey === undefined) {
          await targetFiles.put(staged)
          filesAdded += 1
        }
        await stagingFiles.delete(id)
      }
      await tx.done
    } catch (error) {
      abortTransaction(tx)
      throw error
    }
  }

  let added = 0
  let updated = 0
  let kept = 0
  const updatedIds: string[] = []
  const sessionKeys = await database.getAllKeys('sessionsStaging')
  for (let i = 0; i < sessionKeys.length; i += 10) {
    const batch = sessionKeys.slice(i, i + 10)
    const tx = database.transaction(
      ['sessions', 'sessionSummaries', 'sessionsStaging'],
      'readwrite'
    )
    try {
      const targetSessions = tx.objectStore('sessions')
      const targetSummaries = tx.objectStore('sessionSummaries')
      const stagingSessions = tx.objectStore('sessionsStaging')
      for (const id of batch) {
        const [staged, existing] = await Promise.all([
          stagingSessions.get(id),
          targetSessions.get(id),
        ])
        if (staged && typeof staged.id === 'string' && Array.isArray(staged.messages)) {
          if (!existing) {
            await targetSessions.put(staged)
            await targetSummaries.put(storedSummary(staged))
            added += 1
          } else if (shouldPreferStagedSession(staged, existing)) {
            const merged = inheritLocalFields(staged, existing)
            await targetSessions.put(merged)
            await targetSummaries.put(storedSummary(merged))
            updated += 1
            updatedIds.push(merged.id)
          } else {
            kept += 1
          }
        }
        await stagingSessions.delete(id)
      }
      await tx.done
    } catch (error) {
      abortTransaction(tx)
      throw error
    }
  }

  const summaries = (await database.getAll('sessionSummaries')).map(toSessionSummary)
  return { summaries, added, updated, kept, updatedIds, filesAdded }
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}

/** 本地存储体检（2.7.59）：逐表统计格式 / 记录数 / 占用，并列出可修复的异常 */
export type StoreAudit = {
  /** 存储名，同时是 i18n schema 键的映射源 */
  name: 'sessions' | 'sessionSummaries' | 'files' | 'sessionsStaging' | 'filesStaging'
  count: number
  bytes: number
}

export type StorageAudit = {
  stores: StoreAudit[]
  totalBytes: number
  /** files 里未被任何会话引用的孤儿原件 id */
  orphanFileIds: string[]
  /** sessionSummaries 里没有对应 session 的孤儿摘要 id */
  orphanSummaryIds: string[]
  /** sessions 里缺少对应摘要的会话 id（列表页看不到，但详情在） */
  missingSummaryIds: string[]
  /** normalizeStoredSession 判为损坏、读取时会被丢弃的会话 id */
  invalidSessionIds: string[]
  /** 上次中断导入遗留的暂存条数 */
  stagingLeftover: number
}

const jsonBytes = (value: unknown): number => {
  try {
    return new Blob([JSON.stringify(value)]).size
  } catch {
    return 0
  }
}

/** 只读体检：不改任何数据 */
export const auditStorage = async (): Promise<StorageAudit> => {
  const database = await getDB()
  const [sessions, summaries, files, stagingSessions, stagingFiles] = await Promise.all([
    database.getAll('sessions'),
    database.getAll('sessionSummaries'),
    database.getAll('files'),
    database.getAll('sessionsStaging'),
    database.getAll('filesStaging'),
  ])
  const sessionIds = new Set(sessions.map((session) => session.id))
  const summaryIds = new Set(summaries.map((summary) => summary.id))
  // 被引用原件 = 所有会话（含暂存）用户消息里的 file.id 并集
  const referenced = new Set<string>()
  for (const session of [...sessions, ...stagingSessions]) {
    for (const message of session.messages ?? []) {
      if (message.role === 'user') {
        for (const file of message.files ?? []) {
          referenced.add(file.id)
        }
      }
    }
  }
  for (const summary of summaries) {
    for (const fileId of summary.fileIds ?? []) {
      referenced.add(fileId)
    }
  }
  const orphanFileIds = files.map((file) => file.id).filter((id) => !referenced.has(id))
  const orphanSummaryIds = summaries.map((s) => s.id).filter((id) => !sessionIds.has(id))
  const missingSummaryIds = sessions.map((s) => s.id).filter((id) => !summaryIds.has(id))
  const invalidSessionIds: string[] = []
  for (const session of sessions) {
    if (!normalizeStoredSession(session)) {
      invalidSessionIds.push(session.id)
    }
  }
  const stores: StoreAudit[] = [
    { name: 'sessions', count: sessions.length, bytes: sessions.reduce((sum, s) => sum + jsonBytes(s), 0) },
    { name: 'sessionSummaries', count: summaries.length, bytes: summaries.reduce((sum, s) => sum + jsonBytes(s), 0) },
    { name: 'files', count: files.length, bytes: files.reduce((sum, f) => sum + (f.blob?.size ?? 0), 0) },
    { name: 'sessionsStaging', count: stagingSessions.length, bytes: stagingSessions.reduce((sum, s) => sum + jsonBytes(s), 0) },
    { name: 'filesStaging', count: stagingFiles.length, bytes: stagingFiles.reduce((sum, f) => sum + (f.blob?.size ?? 0), 0) },
  ]
  return {
    stores,
    totalBytes: stores.reduce((sum, store) => sum + store.bytes, 0),
    orphanFileIds,
    orphanSummaryIds,
    missingSummaryIds,
    invalidSessionIds,
    stagingLeftover: stagingSessions.length + stagingFiles.length,
  }
}

export type StorageRepairResult = {
  removedFiles: number
  removedSummaries: number
  rebuiltSummaries: number
  clearedStaging: number
}

/** 按体检结果修复：删孤儿原件与孤儿摘要、为缺摘要的会话重建摘要、清空遗留暂存；损坏会话只报告不删（保守） */
export const repairStorage = async (audit: StorageAudit): Promise<StorageRepairResult> => {
  const database = await getDB()
  const result: StorageRepairResult = {
    removedFiles: 0,
    removedSummaries: 0,
    rebuiltSummaries: 0,
    clearedStaging: 0,
  }
  if (audit.orphanFileIds.length) {
    const tx = database.transaction('files', 'readwrite')
    try {
      for (const id of audit.orphanFileIds) {
        await tx.objectStore('files').delete(id)
        result.removedFiles += 1
      }
      await tx.done
    } catch (error) {
      abortTransaction(tx)
      throw error
    }
  }
  if (audit.orphanSummaryIds.length || audit.missingSummaryIds.length) {
    const tx = database.transaction(['sessions', 'sessionSummaries'], 'readwrite')
    try {
      const summaryStore = tx.objectStore('sessionSummaries')
      for (const id of audit.orphanSummaryIds) {
        await summaryStore.delete(id)
        result.removedSummaries += 1
      }
      for (const id of audit.missingSummaryIds) {
        const session = await tx.objectStore('sessions').get(id)
        if (session) {
          await summaryStore.put(storedSummary(session))
          result.rebuiltSummaries += 1
        }
      }
      await tx.done
    } catch (error) {
      abortTransaction(tx)
      throw error
    }
  }
  if (audit.stagingLeftover) {
    await clearStaging()
    result.clearedStaging = audit.stagingLeftover
  }
  return result
}
