import { tavernTW } from '../../i18n/tavernTW.js'
/**
 * 小说转酒馆 · 四步向导（① 选范围 → ② 抽取 → ③ 整理 → ④ 生成）。
 *
 * Adapted from rolecard-editor (MIT, Copyright (c) 2026 axxdllw)
 * https://github.com/axxdllw/rolecard-editor
 * —— src/features/novel/{RangeStep,ExtractStep,ReviewStep,GenerateStep}.tsx 的流程语义
 * 在本项目数据模型（TavernCard / LoreBook / novelCard+novelWizard 管线）上重写：
 * 时间点滑杆、逐块抽取（可中断、坏块行内标红继续）、实体表（勾选/隐藏/改名/合并）、
 * 单角色卡 / 世界卡 / 全部角色批量（≤6）三种生成模式，AI 辅助可关闭走纯规则组装。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../base/Button.js'
import { Select } from '../base/Select.js'
import type { SelectOption } from '../base/Select.js'
import { Switch } from '../base/Switch.js'
import { showToast } from '../base/toastState.js'
import { useTranslate } from '../../i18n/index.js'
import type { TranslationKey } from '../../i18n/index.js'
import { useSettings } from '../../services/settings.js'
import { runTavernAiJson } from '../../services/tavern/aiRun.js'
import { parseNovelFile, type ParsedNovel } from '../../services/tavern/novelParse.js'
import {
  buildExtractRequest,
  buildNovelCardRequest,
  chunkText,
  EMPTY_OVERRIDES,
  estimateExtraction,
  formatRoster,
  isHidden,
  isRecommended,
  isSelected,
  mergeEntities,
  mergeOverride,
  normalizeName,
  parseExtraction,
  parseNovelCard,
  planChunks,
  renameOverride,
  setSelected,
  setHidden,
  toDraftCard,
  type ChunkExtraction,
  type ChunkResult,
  type EntityKind,
  type LoreEntryInput,
  type MergedEntity,
  type ReviewOverrides,
} from '../../services/tavern/novelCard.js'
import {
  assembleByRules,
  buildGenInput,
  buildStyleTemplates,
  loreEntriesFrom,
  protagonistCandidates,
  resultsUpTo,
  storyOf,
  summarizeOutcome,
  timePointLabel,
  visibleAppearances,
  worldLinesOf,
  type GenOutcome,
  type StyleTemplate,
} from '../../services/tavern/novelWizard.js'
import { useTavern, useTavernView } from '../../services/tavern/tavernStore.js'
import { TAVERN_LIMITS, type LoreEntry, type TavernCard } from '../../services/tavern/types.js'
import styles from './TavernView.module.css'

/** 全部模式的建卡上限（防误伤：一次最多 6 张角色卡） */
const MAX_GEN_CARDS = 6
/** 行内错误提示的红色（无独立 CSS 类，用主题 token 内联） */
const DANGER_STYLE = { color: 'var(--dsw-alias-state-error-primary)' }
const STEP_MARKS = ['①', '②', '③', '④'] as const
const STEP_KEYS: TranslationKey[] = [
  'tavernNovelStep1',
  'tavernNovelStep2',
  'tavernNovelStep3',
  'tavernNovelStep4',
]
const KIND_KEYS: Record<EntityKind, TranslationKey> = {
  character: 'tavernNovelKindCharacter',
  place: 'tavernNovelKindPlace',
  organization: 'tavernNovelKindOrganization',
  term: 'tavernNovelKindTerm',
}
/** 描述写法模板静态表（纯函数，一次构建） */
const STYLE_TEMPLATES: StyleTemplate[] = buildStyleTemplates()

type GenMode = 'character' | 'world' | 'all'
type KindFilter = 'all' | EntityKind
type Progress = { done: number; total: number; phase: 'extract' | 'generate' }

const loreEntryFromInput = (input: LoreEntryInput, index: number): LoreEntry => ({
  id: `ne-${Date.now().toString(36)}-${index}`,
  keys: input.keys.slice(0, TAVERN_LIMITS.KEYS_PER_ENTRY),
  secondaryKeys: [],
  comment: input.comment,
  content: input.content,
  constant: input.constant === true,
  selective: false,
  caseSensitive: false,
  wholeWord: true,
  useRegex: false,
  order: Math.max(0, 100 - index),
  depth: 4,
  position: 'defs',
  enabled: true,
})

/** 模型选择器：跟随全局 / 提供商快捷项 / 手输自定义 id（抽取与生成共用） */
const ModelPicker = ({
  label,
  value,
  onChange,
  globalModel,
  showDeepseek,
  disabled,
}: {
  label: string
  value: string
  onChange: (model: string) => void
  globalModel: string
  showDeepseek: boolean
  disabled: boolean
}) => {
  const t = useTranslate()
  const [draft, setDraft] = useState('')
  const quick = showDeepseek
    ? [
        { value: 'deepseek-chat', label: 'deepseek-chat' },
        { value: 'deepseek-reasoner', label: 'deepseek-reasoner' },
      ]
    : []
  const options: SelectOption<string>[] = [
    {
      value: '',
      label: globalModel
        ? `${t('tavernNovelModelFollow')} · ${globalModel}`
        : t('tavernNovelModelFollow'),
    },
    ...quick,
    ...(value !== '' && !quick.some((item) => item.value === value)
      ? [{ value, label: `${value}（${t('tavernNovelModelCustom')}）` }]
      : []),
  ]
  const applyDraft = () => {
    const next = draft.trim()
    if (next === '') {
      return
    }
    onChange(next)
    setDraft('')
  }
  return (
    <div className={styles.labeledField}>
      <span className={styles.fieldLabel}>{label}</span>
      <div className={styles.toolbar}>
        <Select
          value={value}
          options={options}
          onChange={onChange}
          ariaLabel={label}
          disabled={disabled}
        />
        <input
          className={styles.input}
          style={{ width: 180 }}
          value={draft}
          placeholder={t('tavernNovelModelCustom')}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              applyDraft()
            }
          }}
        />
        <Button
          size="s"
          variant="outlined"
          disabled={disabled || draft.trim() === ''}
          onClick={applyDraft}
        >
          {t('tavernNovelModelUse')}
        </Button>
      </div>
    </div>
  )
}

export const NovelPane = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const localize = locale === 'zh-TW' ? tavernTW : (text: string) => text
  const globalModel = useSettings((state) => state.model)
  const apiProvider = useSettings((state) => state.apiProvider)
  const fileRef = useRef<HTMLInputElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  const [step, setStep] = useState(1)
  const [novel, setNovel] = useState<ParsedNovel | null>(null)
  const [chapterSel, setChapterSel] = useState<number[]>([])
  const [tpIndex, setTpIndex] = useState(-1)
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [results, setResults] = useState<ChunkResult[]>([])
  const [overrides, setOverrides] = useState<ReviewOverrides>(EMPTY_OVERRIDES)
  const [error, setError] = useState('')

  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [renaming, setRenaming] = useState<{ id: string; text: string } | null>(null)

  const [mode, setMode] = useState<GenMode>('character')
  const [protagonistId, setProtagonistId] = useState('')
  const [userRole, setUserRole] = useState('')
  const [styleKey, setStyleKey] = useState<string>('plain')
  const [greetings, setGreetings] = useState(1)
  const [instruction, setInstruction] = useState('')
  const [aiAssist, setAiAssist] = useState(true)
  const [worldName, setWorldName] = useState('')
  const [outcome, setOutcome] = useState<GenOutcome | null>(null)

  // 卸载时中断在途请求，避免向已销毁的组件回写状态
  useEffect(
    () => () => {
      abortRef.current?.abort()
      abortRef.current = null
    },
    []
  )

  const plans = useMemo(
    () => (novel ? planChunks(novel.chapters, chapterSel) : []),
    [novel, chapterSel]
  )
  const estimate = useMemo(() => estimateExtraction(plans), [plans])
  // 时间点：滑杆下标（含）；-1（默认）= 全书结尾
  const tp = plans.length
    ? tpIndex < 0
      ? plans.length - 1
      : Math.min(Math.max(tpIndex, 0), plans.length - 1)
    : -1
  const visibleResults = useMemo(() => resultsUpTo(results, tp), [results, tp])
  const entities = useMemo(() => mergeEntities(results, overrides), [results, overrides])
  const chunkCount = plans.length || 1
  const styleTemplate =
    STYLE_TEMPLATES.find((item) => item.value === styleKey) ?? STYLE_TEMPLATES[0]
  const candidates = useMemo(
    () => protagonistCandidates(entities, visibleResults, overrides),
    [entities, visibleResults, overrides]
  )
  const protagonist = protagonistId
    ? (entities.find((item) => item.id === protagonistId) ?? null)
    : null
  const protagonistVisible = protagonist
    ? candidates.some((item) => item.id === protagonist.id)
    : false

  const visibleChunkIds = useMemo(
    () => new Set(visibleResults.map((result) => result.chunkId)),
    [visibleResults]
  )
  const batchChars = useMemo(
    () =>
      entities.filter(
        (entity) =>
          entity.kind === 'character' &&
          !isHidden(entity, overrides) &&
          isSelected(entity, overrides, chunkCount) &&
          entity.mentions.some((mention) => visibleChunkIds.has(mention.chunkId))
      ),
    [entities, overrides, chunkCount, visibleChunkIds]
  )
  const worldPreview = useMemo(() => {
    const lines = worldLinesOf(visibleResults)
      .split('\n')
      .filter((line) => line !== '')
    return lines.slice(0, 20).join('\n')
  }, [visibleResults])
  const rows = useMemo(
    () =>
      entities.filter(
        (entity) =>
          (kindFilter === 'all' || entity.kind === kindFilter) && !isHidden(entity, overrides)
      ),
    [entities, kindFilter, overrides]
  )
  const hiddenRows = useMemo(
    () => entities.filter((entity) => isHidden(entity, overrides)),
    [entities, overrides]
  )

  const resetDownstream = () => {
    setResults([])
    setOverrides(EMPTY_OVERRIDES)
    setOutcome(null)
    setRenaming(null)
    setProgress(null)
    setProtagonistId('')
  }

  const loadFile = async (file: File) => {
    setError('')
    setBusy(false)
    setNovel(null)
    setChapterSel([])
    setTpIndex(-1)
    resetDownstream()
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const parsed = await parseNovelFile(file.name, bytes)
      setNovel(parsed)
      setChapterSel(parsed.chapters.map((_, index) => index))
      setStep(1)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const toggleChapter = (index: number, on: boolean) => {
    if (results.length) {
      // 章节范围变化会让既有分块失效，回到全新抽取
      resetDownstream()
    }
    setChapterSel((prev) =>
      on ? [...prev, index].sort((a, b) => a - b) : prev.filter((item) => item !== index)
    )
  }

  /* ---------------- ② 抽取 ---------------- */

  const runExtraction = async () => {
    if (!novel || !plans.length || busy) {
      return
    }
    setBusy(true)
    setResults([])
    setOverrides(EMPTY_OVERRIDES)
    setOutcome(null)
    setError('')
    const controller = new AbortController()
    abortRef.current = controller
    const collected: ChunkResult[] = []
    try {
      for (const [index, plan] of plans.entries()) {
        if (controller.signal.aborted) {
          break
        }
        setProgress({ done: index, total: plans.length, phase: 'extract' })
        const request = buildExtractRequest({
          bookTitle: novel.title,
          chunkText: chunkText(novel.chapters, plan),
          roster: collected.length ? formatRoster(mergeEntities(collected)) : '',
          world: plan.label,
        })
        let extraction: ChunkExtraction
        try {
          const output = await runTavernAiJson(
            { system: request.system, user: request.user },
            { signal: controller.signal, model }
          )
          extraction = parseExtraction(output)
        } catch (e) {
          if (controller.signal.aborted) {
            break
          }
          extraction = {
            summary: '',
            characters: [],
            world: [],
            error: e instanceof Error ? e.message : String(e),
          }
        }
        collected.push({ chunkId: `c${index}`, order: index, label: plan.label, extraction })
        setResults([...collected])
      }
      if (controller.signal.aborted) {
        setError(t('tavernNovelExtractCancelled'))
      }
    } finally {
      setBusy(false)
      abortRef.current = null
      setProgress(null)
    }
  }

  /* ---------------- ④ 生成 ---------------- */

  const runGeneration = async () => {
    if (!novel || busy || !results.length) {
      return
    }
    let targets: MergedEntity[] = []
    if (mode === 'character') {
      if (!protagonist) {
        showToast({ key: 'tavernNovelProtagonistRequired' })
        return
      }
      if (!protagonistVisible) {
        showToast({ key: 'tavernNovelProtagonistMissing' })
        return
      }
      targets = [protagonist]
    } else if (mode === 'all') {
      targets = batchChars.slice(0, MAX_GEN_CARDS)
    }
    const withWorld = mode !== 'character'
    const total = targets.length + (withWorld ? 1 : 0)
    if (total === 0) {
      showToast({ key: 'tavernNovelNeedRoster' })
      return
    }
    setBusy(true)
    setOutcome(null)
    setError('')
    const controller = new AbortController()
    abortRef.current = controller
    const state = useTavern.getState()
    const made: GenOutcome['cards'] = []
    const failed: string[] = []
    let seq = 0
    let stopped = false

    const persist = (
      card: Partial<TavernCard>,
      entries: readonly LoreEntryInput[],
      fallbackName: string,
      cardMode: 'character' | 'world'
    ): boolean => {
      const cardId = `novelcard-${Date.now().toString(36)}-${seq}`
      seq += 1
      const cardName = card.name?.trim() || fallbackName
      let bookId: string | undefined
      if (entries.length) {
        const book = {
          id: `novelbook-${cardId}`,
          name: `${cardName} · ${novel.title}`.slice(0, TAVERN_LIMITS.BOOK_NAME),
          entries: entries.map(loreEntryFromInput),
          recursive: false,
          scanDepth: 2,
          budgetTokens: 1024,
        }
        if (state.upsertBook(book)) {
          bookId = book.id
        } else {
          showToast({ key: 'tavernBookLimit' })
        }
      }
      if (
        !state.upsertCard({ ...card, name: cardName, id: cardId, ...(bookId ? { bookId } : {}) })
      ) {
        showToast({ key: 'tavernCardLimit' })
        return false
      }
      made.push({ name: cardName, entries: entries.length, mode: cardMode })
      return true
    }

    try {
      for (const [index, entity] of targets.entries()) {
        if (controller.signal.aborted) {
          break
        }
        setProgress({ done: index, total, phase: 'generate' })
        if (!aiAssist) {
          const assembled = assembleByRules({
            mode: 'character',
            novelTitle: novel.title,
            entity,
            entities,
            results: visibleResults,
            plans,
            tpIndex: tp,
            userRole,
            style: styleTemplate.value,
            greetings,
            overrides,
          })
          const entries = loreEntriesFrom(assembled.entries, storyOf(visibleResults), () => '')
          if (!persist(assembled.card, entries, entity.name, 'character')) {
            stopped = true
            break
          }
          continue
        }
        try {
          const request = buildNovelCardRequest(
            buildGenInput({
              mode: 'character',
              novelTitle: novel.title,
              entity,
              entities,
              results: visibleResults,
              plans,
              tpIndex: tp,
              userRole,
              style: styleTemplate,
              greetings,
              overrides,
              instruction,
            })
          )
          const output = await runTavernAiJson(
            { system: request.system, user: request.user },
            { signal: controller.signal, model }
          )
          const draft = parseNovelCard(output)
          if (draft.error) {
            failed.push(draft.name || entity.name)
            continue
          }
          const { card } = toDraftCard(draft, [], { storyEntry: false })
          // 前情提要作为第一条常量条目进世界书（loreEntriesFrom 首位）
          const entries = loreEntriesFrom(draft.worldEntries, draft.story_so_far, () => '')
          if (!persist(card, entries, entity.name, 'character')) {
            stopped = true
            break
          }
        } catch {
          if (controller.signal.aborted) {
            break
          }
          failed.push(entity.name)
        }
      }
      if (!stopped && withWorld) {
        if (controller.signal.aborted) {
          setError(t('tavernNovelGenerateCancelled'))
        } else {
          setProgress({ done: targets.length, total, phase: 'generate' })
          const worldTitle = (worldName.trim() || novel.title).slice(0, TAVERN_LIMITS.NAME)
          if (!aiAssist) {
            const assembled = assembleByRules({
              mode: 'world',
              novelTitle: novel.title,
              entities,
              results: visibleResults,
              plans,
              tpIndex: tp,
              userRole,
              style: styleTemplate.value,
              greetings,
              overrides,
            })
            const entries = loreEntriesFrom(assembled.entries, storyOf(visibleResults), () => '')
            if (!persist(assembled.card, entries, worldTitle, 'world')) {
              stopped = true
            }
          } else {
            try {
              const request = buildNovelCardRequest(
                buildGenInput({
                  mode: 'world',
                  novelTitle: novel.title,
                  entities,
                  results: visibleResults,
                  plans,
                  tpIndex: tp,
                  userRole,
                  style: styleTemplate,
                  greetings,
                  worldName: worldTitle,
                  overrides,
                  instruction,
                })
              )
              const output = await runTavernAiJson(
                { system: request.system, user: request.user },
                { signal: controller.signal, model }
              )
              const draft = parseNovelCard(output)
              if (draft.error) {
                failed.push(worldTitle)
              } else {
                const { card } = toDraftCard(draft, [], { storyEntry: false })
                const entries = loreEntriesFrom(draft.worldEntries, draft.story_so_far, () => '')
                if (!persist(card, entries, worldTitle, 'world')) {
                  stopped = true
                }
              }
            } catch {
              if (controller.signal.aborted) {
                setError(t('tavernNovelGenerateCancelled'))
              } else {
                failed.push(worldTitle)
              }
            }
          }
        }
      }
      setOutcome(summarizeOutcome(made, failed, plans, tp))
      if (made.length) {
        showToast({ key: 'tavernNovelGenerated', params: { cards: made.length } })
      }
    } finally {
      setBusy(false)
      abortRef.current = null
      setProgress(null)
    }
  }

  const goStep = (next: number) => {
    if (busy) {
      return
    }
    setStep(next)
    setError('')
    setRenaming(null)
  }

  const reached = (n: number): boolean =>
    n === 1 || (n === 2 ? !!novel && plans.length > 0 : results.length > 0)

  const progressText = progress
    ? progress.phase === 'extract'
      ? t('tavernNovelExtracting', { done: progress.done, total: progress.total })
      : t('tavernNovelGenerating', { done: progress.done, total: progress.total })
    : ''

  /* ---------------- 渲染 ---------------- */

  return (
    <div className={styles.pane}>
      <div className={styles.hint}>{t('tavernNovelIntro')}</div>

      {/* 步骤条 */}
      <div className={styles.tabs} role="tablist">
        {STEP_KEYS.map((key, index) => {
          const n = index + 1
          const enabled = reached(n) && !busy
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={step === n}
              className={step === n ? styles.tabActive : styles.tab}
              disabled={!enabled}
              style={enabled ? undefined : { opacity: 0.45, cursor: 'not-allowed' }}
              onClick={() => goStep(n)}
            >
              {STEP_MARKS[index]} {t(key)}
            </button>
          )
        })}
      </div>

      {error ? (
        <div className={styles.hint} role="alert" style={DANGER_STYLE}>
          {localize(error)}
        </div>
      ) : null}

      <input
        ref={fileRef}
        type="file"
        accept=".txt,.md,.markdown,.html,.htm,.epub,text/plain,text/markdown,text/html,application/epub+zip"
        style={{ display: 'none' }}
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) {
            void loadFile(file)
          }
        }}
      />

      {/* ① 选范围 */}
      {step === 1 ? (
        <div className={styles.form}>
          <div className={styles.toolbar}>
            <Button
              variant="primary"
              size="m"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
            >
              {t('tavernNovelPick')}
            </Button>
            {novel ? (
              <span className={styles.count}>
                {t('tavernNovelParsed', {
                  title: novel.title,
                  chapters: novel.chapters.length,
                  words: novel.totalWords.toLocaleString(),
                })}
              </span>
            ) : null}
          </div>
          {novel?.truncated ? (
            <div className={styles.hint}>
              {t('tavernNovelTruncated')}
            </div>
          ) : null}
          {novel ? (
            <>
              <div className={styles.list}>
                {novel.chapters.map((chapter, index) => (
                  <div key={index} className={styles.listRow}>
                    <Switch
                      checked={chapterSel.includes(index)}
                      disabled={busy}
                      onChange={(value) => toggleChapter(index, value)}
                      label={chapter.title || `#${index + 1}`}
                    />
                    <span className={styles.listTitle}>{chapter.title || `#${index + 1}`}</span>
                    <span className={styles.entryMeta}>{chapter.words.toLocaleString()}</span>
                  </div>
                ))}
              </div>
              <div className={styles.listRow}>
                <span className={styles.fieldLabel}>{t('tavernNovelTimePoint')}</span>
                {plans.length > 1 ? (
                  <input
                    type="range"
                    min={0}
                    max={plans.length - 1}
                    step={1}
                    value={tp < 0 ? plans.length - 1 : tp}
                    disabled={busy}
                    style={{
                      flex: 1,
                      minWidth: 140,
                      accentColor: 'var(--dsw-alias-brand-primary)',
                    }}
                    onChange={(event) => setTpIndex(Number(event.target.value))}
                  />
                ) : (
                  <span className={styles.entryMeta}>
                    {t('tavernNovelSingleChunk')}
                  </span>
                )}
                <span className={styles.entryMeta}>{timePointLabel(plans, tp, locale)}</span>
              </div>
              <div className={styles.toolbar}>
                <span className={styles.hint}>
                  {t('tavernNovelPlan', {
                    chunks: estimate.chunks,
                    tokens: estimate.estTokens.toLocaleString(),
                    calls: estimate.calls,
                  })}
                </span>
                <Button
                  variant="primary"
                  size="m"
                  disabled={busy || !plans.length}
                  onClick={() => goStep(2)}
                >
                  {t('tavernNovelNext')}：{t('tavernNovelStep2')}
                </Button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {/* ② 抽取 */}
      {step === 2 ? (
        <div className={styles.form}>
          <div className={styles.fieldLabel}>
            {t('tavernNovelStep2')} ·{' '}
            {t('tavernNovelPlan', {
              chunks: estimate.chunks,
              tokens: estimate.estTokens.toLocaleString(),
              calls: estimate.calls,
            })}
          </div>
          <ModelPicker
            label={t('tavernNovelModel')}
            value={model}
            onChange={setModel}
            globalModel={globalModel}
            showDeepseek={apiProvider === 'deepseek'}
            disabled={busy}
          />
          <div className={styles.toolbar}>
            {busy ? (
              <>
                <span className={styles.hint}>{progressText}</span>
                <Button variant="dangerOutlined" size="m" onClick={() => abortRef.current?.abort()}>
                  {t('tavernNovelCancel')}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                size="m"
                disabled={!plans.length}
                onClick={() => void runExtraction()}
              >
                {results.length ? t('tavernNovelReExtract') : t('tavernNovelExtract')}
              </Button>
            )}
          </div>
          {plans.length ? (
            <div className={styles.list}>
              <div className={styles.fieldLabel}>{t('tavernNovelChunkPlan')}</div>
              {plans.map((plan, index) => {
                const result = results.find((item) => item.order === index)
                const running = busy && progress?.phase === 'extract' && progress.done === index
                const failedRow = result?.extraction.error
                const summaryLine = result ? result.extraction.summary.split('\n')[0].trim() : ''
                return (
                  <div key={plan.label + index} className={styles.listRow}>
                    <span className={styles.listTitle}>{plan.label}</span>
                    <span className={styles.entryMeta}>
                      {t('tavernNovelChunkChars', { chars: plan.chars.toLocaleString(locale), tok: plan.estTokens.toLocaleString(locale) })}
                    </span>
                    {failedRow ? (
                      <span className={styles.entryMeta} role="alert" style={DANGER_STYLE}>
                        {t('tavernNovelChunkFailed', { n: index + 1 })}
                        {failedRow ? `：${localize(failedRow)}` : ''}
                      </span>
                    ) : result ? (
                      <span className={styles.entryMeta} title={result.extraction.summary}>
                        {t('tavernNovelChunkDone')} {summaryLine.slice(0, 60) || t('tavernNovelNoSummary')}
                      </span>
                    ) : running ? (
                      <span className={styles.hint}>
                        {t('tavernNovelExtracting', {
                          done: progress ? progress.done + 1 : index + 1,
                          total: plans.length,
                        })}
                      </span>
                    ) : (
                      <span className={styles.entryMeta}>
                        {t('tavernNovelPending')}
                      </span>
                    )}
                  </div>
                )
              })}
            </div>
          ) : null}
          <div className={styles.toolbar}>
            <Button variant="outlined" size="m" disabled={busy} onClick={() => goStep(1)}>
              {t('tavernNovelBack')}：{t('tavernNovelStep1')}
            </Button>
            <Button
              variant="primary"
              size="m"
              disabled={busy || !results.length}
              onClick={() => goStep(3)}
            >
              {t('tavernNovelNext')}：{t('tavernNovelStep3')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* ③ 整理 */}
      {step === 3 ? (
        <div className={styles.form}>
          <div className={styles.fieldLabel}>
            {t('tavernNovelRoster')} · {t('tavernNovelTimePoint')}：{timePointLabel(plans, tp, locale)}
          </div>
          <div className={styles.tabs} role="tablist">
            {(['all', 'character', 'place', 'organization', 'term'] as KindFilter[]).map((kind) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={kindFilter === kind}
                className={kindFilter === kind ? styles.tabActive : styles.tab}
                disabled={busy}
                onClick={() => setKindFilter(kind)}
              >
                {kind === 'all'
                  ? t('tavernNovelFilterAll')
                  : t(KIND_KEYS[kind]) +
                    ` ${entities.filter((item) => item.kind === kind && !isHidden(item, overrides)).length}`}
              </button>
            ))}
          </div>
          {rows.length ? (
            <div className={styles.list}>
              {rows.map((entity) => {
                const selected = isSelected(entity, overrides, chunkCount)
                const mergeTargets = entities.filter(
                  (other) =>
                    other.kind === entity.kind &&
                    other.id !== entity.id &&
                    !isHidden(other, overrides) &&
                    (normalizeName(other.name) === normalizeName(entity.name) ||
                      other.aliases.some((alias) => entity.aliases.includes(alias)) ||
                      entity.aliases.some((alias) => other.aliases.includes(alias)))
                )
                const descFirst = entity.description.split('\n')[0].trim()
                const renamingSelf = renaming?.id === entity.id ? renaming : null
                return (
                  <div key={entity.id} className={styles.listRow}>
                    <Switch
                      checked={selected}
                      disabled={busy}
                      onChange={(value) =>
                        setOverrides(setSelected(overrides, entities, [entity], value, chunkCount))
                      }
                      label={entity.name}
                    />
                    {renamingSelf ? (
                      <input
                        className={styles.input}
                        style={{ width: 180 }}
                        autoFocus
                        value={renamingSelf.text}
                        disabled={busy}
                        onChange={(event) =>
                          setRenaming({ id: entity.id, text: event.target.value })
                        }
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.currentTarget.blur()
                          } else if (event.key === 'Escape') {
                            setRenaming(null)
                          }
                        }}
                        onBlur={() => {
                          if (renaming && renaming.id === entity.id) {
                            setOverrides(renameOverride(overrides, entity, renaming.text))
                            setRenaming(null)
                          }
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className={styles.listTitle}
                        title={t('tavernNovelRenameEntity')}
                        disabled={busy}
                        onClick={() => setRenaming({ id: entity.id, text: entity.name })}
                      >
                        {entity.name}
                      </button>
                    )}
                    <span className={styles.chipBadge}>{t(KIND_KEYS[entity.kind])}</span>
                    {overrides.selected === null && isRecommended(entity, chunkCount) ? (
                      <span className={styles.chipBadge}>{t('tavernNovelRecommended')}</span>
                    ) : null}
                    <span className={styles.entryMeta}>
                      {t('tavernNovelAppear', {
                        count: visibleAppearances(entity, visibleResults),
                      })}
                    </span>
                    {descFirst ? (
                      <span className={styles.hint} style={{ flex: '1 1 100%' }}>
                        {descFirst.slice(0, 80)}
                      </span>
                    ) : null}
                    <span className={styles.toolbar} style={{ marginLeft: 'auto', gap: 6 }}>
                      {mergeTargets.length && !busy ? (
                        <Select
                          value=""
                          options={mergeTargets.map((other) => ({
                            value: other.id,
                            label: other.name,
                          }))}
                          placeholder={t('tavernNovelMergeInto')}
                          ariaLabel={`${t('tavernNovelMergeInto')} ${entity.name}`}
                          disabled={busy}
                          onChange={(targetId) => {
                            const target = entities.find((item) => item.id === targetId)
                            if (target) {
                              setOverrides(mergeOverride(overrides, [target, entity]))
                            }
                          }}
                        />
                      ) : null}
                      <Button
                        size="s"
                        variant="outlined"
                        disabled={busy}
                        onClick={() => {
                          setOverrides(setHidden(overrides, [entity], true))
                          if (protagonistId === entity.id) {
                            setProtagonistId('')
                          }
                          if (renaming?.id === entity.id) {
                            setRenaming(null)
                          }
                        }}
                      >
                        {t('tavernNovelHideEntity')}
                      </Button>
                    </span>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className={styles.empty}>
              {rows.length === 0 && entities.length > 0
                ? t('tavernNovelFilterEmpty')
                : t('tavernNovelEmptyEntities')}
            </div>
          )}
          {hiddenRows.length ? (
            <div className={styles.bookMeta}>
              <span className={styles.entryMeta}>
                {t('tavernNovelHiddenCount', { count: hiddenRows.length })}
              </span>
              {hiddenRows.map((entity) => (
                <Button
                  key={entity.id}
                  size="s"
                  variant="outlined"
                  disabled={busy}
                  onClick={() => setOverrides(setHidden(overrides, [entity], false))}
                >
                  {t('tavernNovelShowEntity')}：{entity.name}
                </Button>
              ))}
            </div>
          ) : null}
          {worldPreview ? (
            <>
              <div className={styles.fieldLabel}>{t('tavernNovelWorldPreview')}</div>
              <pre className={styles.simReport}>{worldPreview}</pre>
            </>
          ) : null}
          <div className={styles.toolbar}>
            <Button variant="outlined" size="m" disabled={busy} onClick={() => goStep(2)}>
              {t('tavernNovelBack')}：{t('tavernNovelStep2')}
            </Button>
            <Button variant="primary" size="m" disabled={busy} onClick={() => goStep(4)}>
              {t('tavernNovelNext')}：{t('tavernNovelStep4')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* ④ 生成 */}
      {step === 4 ? (
        <div className={styles.form}>
          {outcome ? (
            <>
              {/* 结果页 */}
              <div className={styles.fieldLabel}>{t('tavernNovelResultTitle')}</div>
              <div className={styles.hint}>
                {t('tavernNovelResultCards', {
                  count: outcome.cards.length,
                  entries: outcome.totalEntries,
                  timePoint: outcome.timePoint,
                })}
              </div>
              {outcome.cards.length ? (
                <div className={styles.list}>
                  {outcome.cards.map((item, index) => (
                    <div key={`${item.name}-${index}`} className={styles.listRow}>
                      <span className={styles.listTitle}>{item.name}</span>
                      <span className={styles.chipBadge}>
                        {item.mode === 'world' ? t('tavernNovelWorldBadge') : t('tavernTabCards')}
                      </span>
                      <span className={styles.entryMeta}>{t('tavernNovelEntriesCount', { count: item.entries })}</span>
                    </div>
                  ))}
                </div>
              ) : null}
              {outcome.failed.length ? (
                <div className={styles.hint} role="alert" style={DANGER_STYLE}>
                  {t('tavernNovelResultFailed', { names: outcome.failed.join('、') })}
                </div>
              ) : null}
              <div className={styles.toolbar}>
                <Button
                  variant="primary"
                  size="m"
                  onClick={() => useTavernView.getState().setTab('cards')}
                >
                  {t('tavernNovelGoCards')}
                </Button>
                <Button
                  variant="outlined"
                  size="m"
                  disabled={busy}
                  onClick={() => setOutcome(null)}
                >
                  {t('tavernNovelBackToForm')}
                </Button>{' '}
              </div>
            </>
          ) : (
            <>
              <ModelPicker
                label={t('tavernNovelGenModel')}
                value={model}
                onChange={setModel}
                globalModel={globalModel}
                showDeepseek={apiProvider === 'deepseek'}
                disabled={busy}
              />
              <div className={styles.labeledField}>
                <span className={styles.fieldLabel}>{t('tavernNovelMode')}</span>
                <Select<GenMode>
                  value={mode}
                  options={[
                    { value: 'character', label: t('tavernNovelModeCharacter') },
                    { value: 'world', label: t('tavernNovelModeWorld') },
                    { value: 'all', label: `${t('tavernNovelModeAll')}（≤${MAX_GEN_CARDS}）` },
                  ]}
                  onChange={setMode}
                  ariaLabel={t('tavernNovelMode')}
                  disabled={busy}
                />
              </div>
              {mode === 'character' ? (
                <div className={styles.labeledField}>
                  <span className={styles.fieldLabel}>{t('tavernNovelProtagonist')}</span>
                  <Select
                    value={protagonist?.id ?? ''}
                    options={candidates.map((item) => ({
                      value: item.id,
                      label: `${item.name} · ${t('tavernNovelAppear', {
                        count: visibleAppearances(item, visibleResults),
                      })}`,
                    }))}
                    placeholder={candidates.length ? '' : t('tavernNovelNoCandidate')}
                    ariaLabel={t('tavernNovelProtagonist')}
                    disabled={busy || !candidates.length}
                    onChange={setProtagonistId}
                  />
                  {protagonist && !protagonistVisible ? (
                    <div className={styles.hint} role="alert" style={DANGER_STYLE}>
                      {t('tavernNovelProtagonistMissing')}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {mode !== 'character' ? (
                <div className={styles.labeledField}>
                  <span className={styles.fieldLabel}>{t('tavernNovelWorldName')}</span>
                  <input
                    className={styles.input}
                    value={worldName}
                    placeholder={novel?.title ?? ''}
                    disabled={busy}
                    onChange={(event) => setWorldName(event.target.value)}
                  />
                  {mode === 'all' ? (
                    <span className={styles.hint}>
                      {t('tavernNovelBatchHint', {
                        picked: batchChars.length,
                        max: Math.min(batchChars.length, MAX_GEN_CARDS),
                      })}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <div className={styles.labeledField}>
                <span className={styles.fieldLabel}>{t('tavernNovelUserRole')}</span>
                <input
                  className={styles.inputWide}
                  value={userRole}
                  placeholder={t('tavernNovelUserRolePlaceholder')}
                  disabled={busy}
                  onChange={(event) => setUserRole(event.target.value)}
                />
              </div>
              <div className={styles.labeledField}>
                <span className={styles.fieldLabel}>{t('tavernNovelStyleLabel')}</span>
                <Select
                  value={styleTemplate.value}
                  options={STYLE_TEMPLATES.map((item) => ({
                    value: item.value,
                    label: localize(item.label),
                  }))}
                  ariaLabel={t('tavernNovelStyleLabel')}
                  disabled={busy}
                  onChange={setStyleKey}
                />
              </div>
              <div className={styles.labeledField}>
                <span className={styles.fieldLabel}>{t('tavernNovelGreetCount')}</span>
                <input
                  type="number"
                  className={styles.numInput}
                  min={1}
                  max={5}
                  step={1}
                  value={greetings}
                  disabled={busy}
                  onChange={(event) =>
                    setGreetings(
                      Math.min(5, Math.max(1, Math.round(Number(event.target.value) || 1)))
                    )
                  }
                />
              </div>
              <div className={styles.labeledField}>
                <span className={styles.fieldLabel}>{t('tavernNovelInstruction')}</span>
                <textarea
                  className={styles.textarea}
                  rows={3}
                  value={instruction}
                  disabled={busy}
                  onChange={(event) => setInstruction(event.target.value)}
                />
              </div>
              <div className={styles.labeledField}>
                <label className={styles.flagToggle}>
                  <Switch
                    checked={aiAssist}
                    disabled={busy}
                    onChange={setAiAssist}
                    label={t('tavernNovelAiAssist')}
                  />
                  {t('tavernNovelAiAssist')}
                </label>
                <span className={styles.hint}>{t('tavernNovelAiAssistDesc')}</span>
              </div>
              <div className={styles.toolbar}>
                {busy ? (
                  <>
                    <span className={styles.hint}>{progressText}</span>
                    <Button
                      variant="dangerOutlined"
                      size="m"
                      onClick={() => abortRef.current?.abort()}
                    >
                      {t('tavernNovelCancel')}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="primary"
                    size="m"
                    disabled={!results.length || (mode === 'character' && !protagonist)}
                    onClick={() => void runGeneration()}
                  >
                    {t('tavernNovelStartGen')}
                  </Button>
                )}
                <Button variant="outlined" size="m" disabled={busy} onClick={() => goStep(3)}>
                  {t('tavernNovelBack')}：{t('tavernNovelStep3')}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}
