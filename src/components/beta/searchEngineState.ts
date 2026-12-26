import { create } from 'zustand'

/**
 * Beta「纯搜索引擎」面板状态（2.7.76）：从侧栏 Beta 弹窗进入，绕开模型直连
 * DeepSeek Search API。查询历史与高级选项落 localStorage（按浏览器共享，不含密钥），
 * 结果本身不持久化——搜索引擎是即时工具面板，不是会话。
 */
export type SearchEngineTab = 'text' | 'text_to_image' | 'image_to_image'

export type SearchEngineHistoryItem = {
  id: string
  tab: SearchEngineTab
  query: string
  /** 图搜时的来源描述（url 或「本地文件」），历史列表展示用 */
  imageHint: string
  at: number
}

type SearchEngineState = {
  open: boolean
  setOpen: (open: boolean) => void
}

export const useSearchEngine = create<SearchEngineState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}))

export const openSearchEngine = () => useSearchEngine.setState({ open: true })
export const closeSearchEngine = () => useSearchEngine.setState({ open: false })

const HISTORY_KEY = 'search-engine-history'
const HISTORY_LIMIT = 12

export const loadSearchHistory = (): SearchEngineHistoryItem[] => {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    if (!raw) {
      return []
    }
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed
      .filter(
        (item): item is SearchEngineHistoryItem =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as SearchEngineHistoryItem).query === 'string'
      )
      .slice(0, HISTORY_LIMIT)
  } catch {
    return []
  }
}

export const pushSearchHistory = (item: SearchEngineHistoryItem): SearchEngineHistoryItem[] => {
  const next = [item, ...loadSearchHistory().filter((old) => old.query !== item.query || old.tab !== item.tab)].slice(
    0,
    HISTORY_LIMIT
  )
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next))
  } catch {
    // 存储配额满只影响历史面板，不影响搜索本身
  }
  return next
}

export const clearSearchHistory = (): SearchEngineHistoryItem[] => {
  try {
    localStorage.removeItem(HISTORY_KEY)
  } catch {
    // 忽略
  }
  return []
}
