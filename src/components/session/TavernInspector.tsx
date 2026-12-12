import { tavernTW } from '../../i18n/tavernTW.js'
import { useMemo } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { getRole } from '../../services/companion.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { contextWindowFor } from '../../services/chat/contextUsage.js'
import {
  computeTavernContextBudget,
  planTavernTurn,
} from '../../services/chat/tavernTurn.js'
import type { Session } from '../../services/chat/types.js'
import { estimateTokens } from '../../services/chat/sessionStats.js'
import { useSettings } from '../../services/settings.js'
import {
  loreHitStats,
  personaSource,
  swipeSummary,
} from '../../services/tavern/inspect.js'
import { useTavern } from '../../services/tavern/tavernStore.js'
import styles from './DeveloperToolsDialog.module.css'

/**
 * 开发者工具 → 酒馆（2.7.47 深度耦合）：把酒馆会话每轮「幕后」组装出来的东西摊开——
 * 生效卡与状态条、下一轮 will-be system 全文、深度注记、世界书逐条命中、人设来源、
 * 采样与上下文预算、swipe 候选。全部现算（planTavernTurn 是纯函数），不写任何状态。
 */
export const TavernInspector = ({ session }: { session: Session }) => {
  const t = useTranslate()
  const meta = session.tavern
  const cards = useTavern((state) => state.cards)
  const books = useTavern((state) => state.books)
  const presets = useTavern((state) => state.presets)
  const templates = useTavern((state) => state.templates)
  const personas = useTavern((state) => state.personas)
  const regexScripts = useTavern((state) => state.regexScripts)
  const tw = useSettings((state) => state.locale === 'zh-TW')
  const model = useSettings((state) => state.model)
  const globalPersona = useTavern((state) => state.persona)
  const userName = useTavern((state) => state.userName)
  const defaultPresetId = useSettings((state) => state.tavernDefaultPresetId)

  const report = useMemo(() => {
    if (!meta) {
      return null
    }
    const visible = getVisibleMessages(session)
    const lines = visible.map((message) =>
      message.role === 'user'
        ? message.content
        : message.blocks
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('')
    )
    const lastUser = [...visible].reverse().find((message) => message.role === 'user')
    const plan = planTavernTurn(
      meta,
      lastUser?.content ?? '',
      visible.map((message) => ({
        role: message.role,
        content:
          message.role === 'user'
            ? message.content
            : message.blocks
                .filter((block) => block.type === 'text')
                .map((block) => block.text)
                .join(''),
      })),
      userName || 'User',
      model
    )
    const ids = meta.cardIds?.length ? meta.cardIds : [meta.cardId]
    const sessionCards = ids
      .map((id) => cards.find((card) => card.id === id))
      .filter((card): card is NonNullable<typeof card> => card !== undefined)
    const bookIds = [...sessionCards.map((card) => card.bookId ?? ''), ...(meta.bookIds ?? [])]
    const sessionBooks = books.filter((book) => bookIds.includes(book.id))
    const hits = loreHitStats(sessionBooks, lines, estimateTokens)
    const persona = personaSource(meta, personas, (id) => {
      const role = getRole(id)
      return role ? { name: role.name, prompt: role.prompt } : undefined
    }, tw ? tavernTW : undefined)
    const presetId = meta.presetId || defaultPresetId
    const preset = presetId ? presets.find((item) => item.id === presetId) : undefined
    const templateId = meta.templateId
    const template = templates.find(
      (item) => item.id === (templateId ?? '') || (templateId === undefined && item.id === '')
    )
    const globalRegex = regexScripts.filter((script) => script.enabled)
    const sessionRegex = (meta.regexIds ?? [])
      .map((id) => regexScripts.find((script) => script.id === id))
      .filter((script): script is NonNullable<typeof script> => script !== undefined)
    const budget = computeTavernContextBudget(model)
    return {
      visible,
      sessionCards,
      sessionBooks,
      hits,
      persona,
      preset,
      template,
      globalRegex,
      sessionRegex,
      plan,
      swipes: swipeSummary(visible),
      budget,
      systemTokens: plan ? estimateTokens(plan.system) : 0,
      historyTokens: plan ? estimateTokens(lines.join('\n')) : 0,
    }
  }, [session, meta, cards, books, presets, templates, personas, regexScripts, model, userName, defaultPresetId, tw])

  if (!meta) {
    return <div className={styles.empty}>{t('devToolsTavernNotTavern')}</div>
  }
  if (!report) {
    return <div className={styles.empty}>{t('devToolsTavernNotTavern')}</div>
  }
  const { plan } = report
  const personaText =
    report.persona.kind === 'global' ? globalPersona : report.persona.text
  return (
    <section className={styles.panel} data-tavern-inspector>
      <div className={styles.group}>
        <div className={styles.groupTitle}>{t('devToolsTavernCards')}</div>
        {report.sessionCards.length === 0 ? (
          <p className={styles.note}>{t('devToolsTavernCardsMissing')}</p>
        ) : (
          <ul className={styles.kvList}>
            {report.sessionCards.map((card) => (
              <li key={card.id}>
                <b>{card.name}</b>{' '}
                <span className={styles.badge}>
                  {t('devToolsTavernSpec', { spec: card.spec })}
                </span>{' '}
                · {t('devToolsTavernFields', {
                  desc: estimateTokens(card.description),
                  pers: estimateTokens(card.personality),
                  greet: 1 + card.alternateGreetings.length,
                })}
                {card.status && card.status.trim() !== '' ? (
                  <div className={styles.statusBlock} data-card-status>
                    {card.status.slice(0, 400)}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className={styles.note}>
          {t('devToolsTavernSwipes', {
            multi: report.swipes.multi,
            total: report.swipes.total,
            latest: report.swipes.latest,
          })}
        </p>
      </div>

      <div className={styles.group}>
        <div className={styles.groupTitle}>{t('devToolsTavernPersona')}</div>
        <p>
          <span className={styles.badge}>{tw ? { inline: '會話', role: '角色', tavern: '酒館', global: '全域', none: '無' }[report.persona.kind] : report.persona.kind}</span> {report.persona.label}
        </p>
        {report.persona.kind === 'global' ? (
          <p className={styles.note}>
            {t('devToolsTavernGlobalPersona', { tokens: estimateTokens(globalPersona) })}
          </p>
        ) : (
          <pre className={styles.rawSmall}>{personaText.slice(0, 600)}</pre>
        )}
      </div>

      <div className={styles.group}>
        <div className={styles.groupTitle}>{t('devToolsTavernBooks')}</div>
        {report.sessionBooks.length === 0 ? (
          <p className={styles.note}>{t('devToolsTavernBooksEmpty')}</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>{t('devToolsTavernBook')}</th>
                  <th>{t('devToolsTavernEntry')}</th>
                  <th>{t('devToolsTavernKeys')}</th>
                  <th>{t('devToolsTavernPos')}</th>
                  <th>{t('devToolsTavernHits')}</th>
                </tr>
              </thead>
              <tbody>
                {report.hits.map((hit) => (
                  <tr key={`${hit.bookId}-${hit.entryId}`} data-lore-row>
                    <td>{hit.bookName}</td>
                    <td>{hit.comment || hit.entryId}</td>
                    <td>{hit.constant ? '∅' : hit.keys.join(', ')}</td>
                    <td>
                      {hit.position}
                      {hit.position === 'depth' ? `@${hit.depth}` : ''}
                    </td>
                    <td>
                      {hit.hits}
                      {hit.matched.length ? ` (${hit.matched.join('/')})` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className={styles.group}>
        <div className={styles.groupTitle}>{t('devToolsTavernSampling')}</div>
        <p className={styles.note}>
          {report.preset
            ? t('devToolsTavernPresetOn', {
                name: report.preset.name,
                temp: report.preset.temperature,
                topP: report.preset.topP,
              })
            : t('devToolsTavernPresetOff')}
          {' · '}
          {report.template
            ? t('devToolsTavernTemplate', { name: report.template.name })
            : t('devToolsTavernTemplateDefault')}
          {' · '}
          {t('devToolsTavernRegex', {
            global: report.globalRegex.length,
            session: report.sessionRegex.length,
          })}
        </p>
      </div>

      <div className={styles.group}>
        <div className={styles.groupTitle}>{t('devToolsTavernContext')}</div>
        <p className={styles.note}>
          {t('devToolsTavernContextLine', {
            window: formatK(contextWindowFor(model)),
            budget:
              report.budget === 0
                ? t('devToolsTavernTruncationOff')
                : formatK(report.budget),
            system: formatK(report.systemTokens),
            history: formatK(report.historyTokens),
          })}
        </p>
      </div>

      {plan ? (
        <>
          <div className={styles.group}>
            <div className={styles.groupTitle}>{t('devToolsTavernSystem')}</div>
            <p className={styles.note}>{t('devToolsTavernSystemHint')}</p>
            <pre className={styles.rawSmall} data-tavern-system>
              {plan.system}
            </pre>
          </div>
          {plan.notes.length ? (
            <div className={styles.group}>
              <div className={styles.groupTitle}>{t('devToolsTavernNotes')}</div>
              <ul className={styles.kvList}>
                {plan.notes.map((note, index) => (
                  <li key={`${note.depth}-${index}`}>
                    <span className={styles.badge}>d{note.depth}</span> {note.content.slice(0, 160)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : (
        <p className={styles.note}>{t('devToolsTavernPlanFailed')}</p>
      )}
    </section>
  )
}

const formatK = (tokens: number): string =>
  tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)
