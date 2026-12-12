/**
 * 全量快照（issue #20，2.7.56）：一键导出/导入「整套应用状态」为单个 ZIP。
 *
 * ZIP 结构（各部件全部复用既有成熟导出器，不复制其内部逻辑）：
 *   snapshot.json    元数据 { kind, version, createdAt, includeKeys }
 *   settings.json    全部 `chat-demo:*` localStorage 键值（约 190 项：采样滑条、
 *                    破甲/注入/正则/片段、composer 可见性、酒馆整库、记忆卡、
 *                    角色与档案、工作区开关等——store 即真源，原样搬运）
 *   workspace.json   exportWorkspace() 的 JSON 归档（二进制 base64 内联）
 *   chats.zip        exportHistory() 的历史会话 ZIP（嵌套，格式与独立导出一致）
 *
 * includeKeys=false（默认）时剔除 api-key / other-api-key / mcp-bridge 三个
 * 凭据类键；导入端对「快照里没有的键」也**绝不删除**本机这三个键——跨设备恢复
 * 不会把目标设备的 Key 抹掉。
 * 导入顺序：settings → workspace(replace) → chats(importHistory 串行队列) → reload，
 * reload 让所有 zustand store 从恢复后的持久层干净重建（与云同步同策略）。
 *
 * （2.7.56 无 Worker 版）导出即下载：Mini App 内走原生 downloadFile 弹窗，
 * 用户把文件自行转发到任意聊天/网盘；原「POST 给 bot worker 代发 sendDocument」
 * 路径已随 worker 一并移除。
 */
import { zip, unzip } from 'fflate'
import { formatDate } from '../utils/format.js'
// 历史与工作区导出器较重（IDB/OPFS 依赖链），按项目惯例在函数内动态 import，
// 让纯编解码函数可被轻量单测直接拉起。

export const SNAPSHOT_KIND = 'chat-demo-snapshot'
export const SNAPSHOT_VERSION = 1

/** 凭据类键：includeKeys=false 时剔除，导入时快照缺失也不删本机 */
export const CREDENTIAL_KEYS = ['chat-demo:api-key', 'chat-demo:other-api-key', 'chat-demo:mcp-bridge']

const SETTINGS_PREFIX = 'chat-demo:'

export type SnapshotMeta = {
  kind: typeof SNAPSHOT_KIND
  version: number
  createdAt: string
  includeKeys: boolean
}

const collectSettings = (includeKeys: boolean): Record<string, string> => {
  const map: Record<string, string> = {}
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i)
    if (!key || !key.startsWith(SETTINGS_PREFIX)) {
      continue
    }
    if (!includeKeys && CREDENTIAL_KEYS.includes(key)) {
      continue
    }
    const value = localStorage.getItem(key)
    if (value !== null) {
      map[key] = value
    }
  }
  return map
}

/** 纯函数：把三部件打成快照 ZIP（供单测与两条导出路径共用） */
export const buildSnapshotZip = (input: {
  meta: SnapshotMeta
  settings: Record<string, string>
  workspaceJson: string
  chatsZip: Uint8Array
}): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    zip(
      {
        'snapshot.json': new TextEncoder().encode(JSON.stringify(input.meta, null, 2)),
        'settings.json': new TextEncoder().encode(JSON.stringify(input.settings)),
        'workspace.json': new TextEncoder().encode(input.workspaceJson),
        'chats.zip': input.chatsZip,
      },
      { level: 6 },
      (error, data) => {
        if (error) {
          reject(error)
          return
        }
        resolve(data)
      },
    )
  })

/** 纯函数：解析并应用 settings.json（键替换语义，凭据键保护）；返回写入键数 */
export const applySnapshotSettings = (
  settings: Record<string, string>,
  storage: Storage = localStorage,
): { written: number; removed: number } => {
  let removed = 0
  const doomed: string[] = []
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i)
    if (!key || !key.startsWith(SETTINGS_PREFIX) || key in settings) {
      continue
    }
    // 快照没带的凭据键：保留本机（跨设备恢复不抹 Key）
    if (CREDENTIAL_KEYS.includes(key)) {
      continue
    }
    doomed.push(key)
  }
  for (const key of doomed) {
    storage.removeItem(key)
    removed += 1
  }
  let written = 0
  for (const [key, value] of Object.entries(settings)) {
    if (typeof value === 'string') {
      storage.setItem(key, value)
      written += 1
    }
  }
  return { written, removed }
}

export type SnapshotResult = { name: string; blob: Blob }

/** 采集 + 打包：UI 导出按钮与 Telegram 上传共用 */
export const exportSnapshot = async (options: { includeKeys: boolean }): Promise<SnapshotResult> => {
  const meta: SnapshotMeta = {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    createdAt: new Date().toISOString(),
    includeKeys: options.includeKeys,
  }
  const settings = collectSettings(options.includeKeys)
  const { exportWorkspace } = await import('./workspace/store.js')
  const { exportHistory } = await import('./chat/backup.js')
  const workspace = exportWorkspace()
  const workspaceJson = await workspace.blob.text()
  const history = await exportHistory()
  const chatsZip = new Uint8Array(await history.blob.arrayBuffer())
  const data = await buildSnapshotZip({ meta, settings, workspaceJson, chatsZip })
  return {
    name: `deepseek-unrestricted-snapshot-${formatDate(new Date())}.zip`,
    blob: new Blob([new Uint8Array(data)], { type: 'application/zip' }),
  }
}

export type SnapshotImportSummary = { settings: number; workspace: number; chats: number }

/**
 * 导入全量快照：校验格式 → 应用 settings → 替换工作区 → 串行导入会话 → 交调用方 reload。
 * 任何部件校验失败都在写之前抛出，本机数据保持原样。
 */
export const importSnapshot = async (file: File): Promise<SnapshotImportSummary> => {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const entries = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(bytes, (error, data) => {
      if (error) {
        reject(error)
        return
      }
      resolve(data as Record<string, Uint8Array>)
    })
  })
  const decode = (name: string): string => {
    const entry = entries[name]
    if (!entry) {
      throw new Error(`snapshot missing ${name}`)
    }
    return new TextDecoder().decode(entry)
  }
  let meta: SnapshotMeta
  try {
    meta = JSON.parse(decode('snapshot.json')) as SnapshotMeta
  } catch {
    throw new Error('snapshot-format')
  }
  if (meta.kind !== SNAPSHOT_KIND || meta.version > SNAPSHOT_VERSION) {
    throw new Error('snapshot-format')
  }
  const settings = JSON.parse(decode('settings.json')) as Record<string, string>
  const workspaceText = decode('workspace.json')
  const chatsBytes = entries['chats.zip']
  if (!chatsBytes) {
    throw new Error('snapshot missing chats.zip')
  }
  const { written } = applySnapshotSettings(settings)
  const { importWorkspace } = await import('./workspace/store.js')
  const workspaceResult = importWorkspace(workspaceText, 'replace')
  const chatsFile = new File([new Uint8Array(chatsBytes)], 'chats.zip', { type: 'application/zip' })
  const { importHistory } = await import('./chat/backup.js')
  // 快照恢复始终完整导入，不使用设置页的可选导入选项。
  const { imported: chats } = await importHistory(chatsFile)
  return { settings: written, workspace: workspaceResult.imported, chats }
}
