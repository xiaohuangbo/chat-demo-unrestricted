import { useRef, useState } from 'react'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { useSettings } from '../../services/settings.js'
import {
  SearchApiError,
  runSearch,
  type ImageSearchResult,
  type SearchResponse,
} from '../../services/api/searchApi.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { IconCloseOutline16, IconSearchOutline16, IconTrashOutline16 } from '../base/icons.js'
import { Modal } from '../base/Modal.js'
import { FallbackImage } from '../search/FallbackImage.js'
import { SiteLogo } from '../search/SiteLogo.js'
import {
  clearSearchHistory,
  closeSearchEngine,
  loadSearchHistory,
  pushSearchHistory,
  useSearchEngine,
  type SearchEngineHistoryItem,
} from './searchEngineState.js'
import styles from './SearchEnginePanel.module.css'

type Tab = 'text' | 'text_to_image' | 'image_to_image'

const clampCount = (value: number): number => Math.min(50, Math.max(1, Math.round(value) || 10))

/** dataURL → 纯 base64（无 data: 前缀），面板本地文件路径用 */
const dataUrlToPureBase64 = (dataUrl: string): string => dataUrl.replace(/^data:[^;]+;base64,/, '')

/**
 * Beta「纯搜索引擎」（2.7.76）：不经过模型，客户端直连 DeepSeek Search API。
 * 三个 tab = 文档的三种 type：text（网页，支持 site:/lang:/after: 等原生操作符，
 * 原样透传）、text_to_image（以文搜图）、image_to_image（以图搜图：URL 或本地文件
 * → 纯 base64，可选 region 相对坐标裁剪）。高级选项直接暴露 ori_question /
 * localization / need_content / count 四个请求字段。图片结果用返回的临时直链
 * （约 7 天、免 Key、不计费），加载失败回退缩略图 → 原站地址。
 */
export const SearchEnginePanel = () => {
  const t = useTranslate()
  const open = useSearchEngine((state) => state.open)
  const apiKey = useSettings((state) => state.apiKey ?? '')
  const [tab, setTab] = useState<Tab>('text')
  const [query, setQuery] = useState('')
  const [imageUrl, setImageUrl] = useState('')
  const [imageData, setImageData] = useState<{ dataUrl: string; base64: string; name: string } | null>(null)
  const [region, setRegion] = useState({ x_min: '', y_min: '', x_max: '', y_max: '' })
  const [count, setCount] = useState(10)
  const [oriQuestion, setOriQuestion] = useState('')
  const [localization, setLocalization] = useState('')
  const [needContent, setNeedContent] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [response, setResponse] = useState<SearchResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [history, setHistory] = useState<SearchEngineHistoryItem[]>(loadSearchHistory)
  const abortRef = useRef<AbortController | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  if (!open) {
    return null
  }

  const trimmedQuery = query.trim()
  const hasImage = imageData !== null || imageUrl.trim() !== ''
  const regionValues = [Number(region.x_min), Number(region.y_min), Number(region.x_max), Number(region.y_max)]
  const regionFilled = Object.values(region).some((value) => value.trim() !== '')
  const regionValid = regionValues.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)
  const canSearch =
    apiKey.trim() !== '' &&
    !loading &&
    (tab === 'image_to_image'
      ? hasImage
      : trimmedQuery !== '') &&
    (tab !== 'image_to_image' || !regionFilled || regionValid)

  /** region 只在 image_to_image 生效；值来自高级选项当前输入 */
  const regionBody = () => {
    if (!regionFilled || !regionValid) {
      return undefined
    }
    return {
      x_min: Number(region.x_min) || 0,
      y_min: Number(region.y_min) || 0,
      x_max: Number(region.x_max) || 1,
      y_max: Number(region.y_max) || 1,
    }
  }

  type PerformInput = {
    tab: Tab
    query: string
    image?: { url: string } | { base64: string; region?: ReturnType<typeof regionBody> }
  }

  const performSearch = async (input: PerformInput) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setError('')
    setResponse(null)
    try {
      const result = await runSearch(
        apiKey,
        {
          type: input.tab,
          query: input.query,
          count: clampCount(count),
          ...(input.tab === 'image_to_image' && input.image ? { image: input.image } : {}),
          ...(oriQuestion.trim() !== '' ? { ori_question: oriQuestion.trim() } : {}),
          ...(localization.trim() !== '' ? { localization: localization.trim() } : {}),
          need_content: needContent,
        },
        { signal: controller.signal }
      )
      setResponse(result)
      setHistory(
        pushSearchHistory({
          id: `${Date.now().toString(36)}`,
          tab: input.tab,
          query: input.query,
          imageHint:
            input.tab === 'image_to_image'
              ? 'base64' in (input.image ?? {})
                ? imageData?.name || 'local'
                : imageUrl.trim()
              : '',
          at: Date.now(),
        })
      )
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') {
        return
      }
      setError(
        caught instanceof SearchApiError
          ? `${caught.message}${caught.retryable ? `（${t('searchEngineRetryHint')}）` : ''}`
          : caught instanceof Error
            ? caught.message
            : String(caught)
      )
    } finally {
      if (abortRef.current === controller) {
        setLoading(false)
      }
    }
  }

  const search = () =>
    performSearch({
      tab,
      query: trimmedQuery,
      ...(tab === 'image_to_image'
        ? {
            image: imageData
              ? { base64: imageData.base64, region: regionBody() }
              : { url: imageUrl.trim(), ...(regionBody() ? { region: regionBody() } : {}) },
          }
        : {}),
    })

  const pickFile = (file: File | null) => {
    if (!file) {
      return
    }
    if (!/image\/(jpeg|png|gif|webp)/.test(file.type)) {
      setError(t('searchEngineBadFile'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      const base64 = dataUrlToPureBase64(dataUrl)
      if (base64.length === 0) {
        setError(t('searchEngineBadFile'))
        return
      }
      setError('')
      setImageData({ dataUrl, base64, name: file.name })
    }
    reader.onerror = () => setError(t('searchEngineBadFile'))
    reader.readAsDataURL(file)
  }

  const restore = (item: SearchEngineHistoryItem) => {
    // 历史一键复搜：显式参数直接执行，不依赖 setState 之后的闭包状态
    setTab(item.tab)
    setQuery(item.query)
    if (item.tab === 'image_to_image' && /^https?:\/\//.test(item.imageHint)) {
      setImageUrl(item.imageHint)
      void performSearch({ tab: item.tab, query: item.query, image: { url: item.imageHint } })
    } else if (item.tab !== 'image_to_image') {
      void performSearch({ tab: item.tab, query: item.query })
    }
  }

  const tabs: { value: Tab; label: string }[] = [
    { value: 'text', label: t('searchEngineTabWeb') },
    { value: 'text_to_image', label: t('searchEngineTabImage') },
    { value: 'image_to_image', label: t('searchEngineTabSimilar') },
  ]
  const isImageTab = tab !== 'text'
  const results = response?.results ?? []
  const imageResults = results.filter((item): item is ImageSearchResult => item.type !== 'text')

  return (
    <Modal
      title={t('searchEngineTitle')}
      closable
      onClose={() => {
        abortRef.current?.abort()
        closeSearchEngine()
      }}
      contentStyle={{ width: 'min(980px, 96vw)', maxHeight: '92vh' }}
      mainClassName={styles.main}
    >
      <div className={styles.searchEngine}>
        <div className={styles.bar}>
          <span className={styles.barIcon}>
            <IconSearchOutline16 />
          </span>
          <input
            className={styles.barInput}
            value={query}
            placeholder={t(isImageTab ? 'searchEnginePlaceholderImage' : 'searchEnginePlaceholder')}
            aria-label={t('searchEngineTitle')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void search()
              }
            }}
          />
          <Button
            variant="primary"
            size="m"
            disabled={!canSearch}
            onClick={() => void search()}
          >
            {loading ? t('searchEngineSearching') : t('searchEngineGo')}
          </Button>
        </div>
        <div className={styles.tabs} role="tablist">
          {tabs.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={tab === item.value}
              className={clsx(styles.tab, tab === item.value && styles.tabActive)}
              onClick={() => setTab(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {tab === 'image_to_image' ? (
          <div className={styles.imageInputs}>
            <input
              className={styles.fieldInput}
              value={imageUrl}
              placeholder={t('searchEngineImageUrl')}
              aria-label={t('searchEngineImageUrl')}
              maxLength={8192}
              spellCheck={false}
              onChange={(event) => setImageUrl(event.target.value)}
            />
            <input
              ref={fileRef}
              type="file"
              accept="image/jpeg,image/png,image/gif,image/webp"
              className={styles.hiddenFile}
              onChange={(event) => pickFile(event.target.files?.[0] ?? null)}
            />
            <Button variant="outlined" size="m" onClick={() => fileRef.current?.click()}>
              {t('searchEngineImageUpload')}
            </Button>
            {imageData ? (
              <span className={styles.fileChip}>
                <img className={styles.fileThumb} src={imageData.dataUrl} alt="" />
                <span className={styles.fileName}>{imageData.name}</span>
                <IconButton
                  size="xs"
                  icon={<IconCloseOutline16 />}
                  aria-label={t('searchEngineImageClear')}
                  onClick={() => setImageData(null)}
                />
              </span>
            ) : null}
          </div>
        ) : null}
        <div className={styles.advanced}>
          <button
            type="button"
            className={styles.advancedToggle}
            onClick={() => setAdvancedOpen(!advancedOpen)}
          >
            {advancedOpen ? '▾' : '▸'} {t('searchEngineAdvanced')}
          </button>
          {advancedOpen ? (
            <div className={styles.advancedBody}>
              <label className={styles.advancedField}>
                <span className={styles.advancedLabel}>count</span>
                <input
                  className={styles.fieldInput}
                  type="number"
                  min={1}
                  max={50}
                  value={count}
                  title={t('searchEngineCountHint')}
                  onChange={(event) => setCount(clampCount(Number(event.target.value)))}
                />
              </label>
              <label className={styles.advancedField}>
                <span className={styles.advancedLabel}>ori_question</span>
                <input
                  className={styles.fieldInput}
                  value={oriQuestion}
                  placeholder={t('searchEngineOriHint')}
                  maxLength={10_000}
                  spellCheck={false}
                  onChange={(event) => setOriQuestion(event.target.value)}
                />
              </label>
              <label className={styles.advancedField}>
                <span className={styles.advancedLabel}>localization</span>
                <input
                  className={styles.fieldInput}
                  value={localization}
                  placeholder={t('searchEngineLocalizationHint')}
                  maxLength={64}
                  spellCheck={false}
                  onChange={(event) => setLocalization(event.target.value)}
                />
              </label>
              <label className={styles.advancedCheck}>
                <input
                  type="checkbox"
                  checked={needContent}
                  onChange={(event) => setNeedContent(event.target.checked)}
                />
                <span>need_content（{t('searchEngineNeedContentHint')}）</span>
              </label>
              {tab === 'image_to_image' ? (
                <div className={styles.regionRow}>
                  <span className={styles.advancedLabel}>{t('searchEngineRegion')}</span>
                  {(['x_min', 'y_min', 'x_max', 'y_max'] as const).map((key) => (
                    <input
                      key={key}
                      className={styles.regionInput}
                      type="number"
                      step={0.05}
                      min={0}
                      max={1}
                      value={region[key]}
                      aria-label={`region.${key}`}
                      placeholder={key}
                      onChange={(event) => setRegion({ ...region, [key]: event.target.value })}
                    />
                  ))}
                  {regionFilled && !regionValid ? (
                    <span className={styles.regionWarn}>{t('searchEngineRegionWarn')}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        {apiKey.trim() === '' ? (
          <div className={styles.notice}>{t('searchEngineNeedKey')}</div>
        ) : null}
        {error !== '' ? <div className={styles.error}>{error}</div> : null}
        {loading ? <div className={styles.loading}>{t('searchEngineSearching')}</div> : null}
        {!loading && results.length === 0 && !error ? (
          history.length > 0 ? (
            <div className={styles.history}>
              <div className={styles.historyHead}>
                <span>{t('searchEngineHistory')}</span>
                <button type="button" className={styles.historyClear} onClick={() => setHistory(clearSearchHistory())}>
                  <IconTrashOutline16 /> {t('searchEngineHistoryClear')}
                </button>
              </div>
              <div className={styles.historyChips}>
                {history.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.historyChip}
                    onClick={() => restore(item)}
                    title={item.query || item.imageHint}
                  >
                    <span className={styles.historyTab}>{tabs.find((x) => x.value === item.tab)?.label}</span>
                    <span className={styles.historyQuery}>{item.query || item.imageHint}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className={styles.hint}>{t('searchEngineDesc')}</div>
          )
        ) : null}
        {!loading && results.length > 0 ? (
          <div className={styles.results}>
            {tab === 'text' ? (
              results.map((item) => (
                <div className={styles.webItem} key={item.url || item.title}>
                  <div className={styles.webMeta}>
                    <SiteLogo url={item.site_icon} className={styles.webFavicon} />
                    <span className={styles.webSite}>{item.site_name || item.url}</span>
                    {item.date ? <span className={styles.webDate}>{item.date.slice(0, 10)}</span> : null}
                    {item.rerank_score >= 1.5 ? (
                      <span className={styles.badgeGood}>{t('searchEngineGood')}</span>
                    ) : null}
                    {item.authority >= 3 ? (
                      <span className={styles.badgeAuthority}>{t('searchEngineAuthority')}</span>
                    ) : null}
                  </div>
                  <a className={styles.webTitle} href={item.url} target="_blank" rel="noreferrer">
                    {item.title || item.url}
                  </a>
                  <div className={styles.webUrl}>{item.url}</div>
                  {item.snippet ? <div className={styles.webSnippet}>{item.snippet}</div> : null}
                  {item.summary && item.summary !== item.snippet ? (
                    <details className={styles.webSummary}>
                      <summary>{t('searchEngineSummary')}</summary>
                      <p>{item.summary}</p>
                    </details>
                  ) : null}
                  {item.type === 'text' && item.content ? (
                    <details className={styles.webSummary}>
                      <summary>{t('searchEngineContent')}</summary>
                      <p className={styles.webContent}>{item.content}</p>
                    </details>
                  ) : null}
                </div>
              ))
            ) : (
              <div className={styles.imageGrid}>
                {imageResults.map((item) => {
                  const src = item.image.thumbnail_url ?? item.image.url ?? item.image.originurl
                  return (
                    <div className={styles.imageCard} key={item.url || src || item.title}>
                      <a
                        className={styles.imageAnchor}
                        href={item.image.url ?? item.image.thumbnail_url ?? item.image.originurl ?? item.url}
                        target="_blank"
                        rel="noreferrer"
                        title={t('searchEngineOpenImage')}
                      >
                        <FallbackImage
                          key={src ?? ''}
                          src={src ?? ''}
                          fallback={<IconSearchOutline16 />}
                          className={styles.imageBox}
                          imgClassName={styles.imageImg}
                          skeletonClassName={styles.imageSkeleton}
                          fallbackClassName={styles.imageSkeleton}
                          style={undefined}
                        />
                      </a>
                      <div className={styles.imageTitle}>{item.title || item.image.image_alt || item.url}</div>
                      <a className={styles.imageSource} href={item.url} target="_blank" rel="noreferrer">
                        {item.site_name || item.url}
                      </a>
                      {item.snippet ? <div className={styles.imageSnippet}>{item.snippet}</div> : null}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
