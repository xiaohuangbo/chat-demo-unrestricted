import { useCallback, useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useSettings } from '../../services/settings.js'
import { importSharedSession, initChat } from '../../services/chat/store.js'
import {
  decodeSharePayload,
  sharedTitle,
  unpackSharePayload,
  type SharedPayload,
} from '../../services/share/payload.js'
import { fetchPaste, isAllowedPasteUrl } from '../../services/share/paste.js'
import { decryptShare, unlockShareSecret } from '../../services/share/crypto.js'
import { checkShareBodySignature, type ShareSignatureStatus } from '../../services/share/pqc.js'
import { isShareBurned, markShareBurned } from '../../services/share/burn.js'
import { isShareExpired } from '../../services/share/expiry.js'
import { clearShareRoute, type ShareRoute } from '../../services/share/route.js'
import { useBackHandler } from '../../services/nativeBack.js'
import { Button } from '../base/Button.js'
import { Toast } from '../base/Toast.js'
import { showToast } from '../base/toastState.js'
import { Markdown } from '../markdown/Markdown.js'
import { SHARE_ENCRYPTION_LABELS } from './labels.js'
import { SignatureIdentity } from './SignatureIdentity.js'
import styles from './ShareView.module.css'

type ShareErrorReason =
  | 'notFound'
  | 'invalid'
  | 'network'
  | 'unsupported'
  | 'burned'
  | 'decrypt'
  | 'expired'

type ShareState =
  | { kind: 'loading' }
  | { kind: 'ready'; payload: SharedPayload; sig?: ShareSignatureStatus; sigAlgo?: string; sigPk?: string }
  | { kind: 'locked'; wrong: boolean }
  | { kind: 'error'; reason: ShareErrorReason }

/**
 * 分享页：只读渲染别人分享的对话，不读 API Key、不发模型请求、不写本地存储，
 * 只有点「继续对话」才把内容导入成本地新会话。
 */
export const ShareView = ({ route }: { route: ShareRoute }) => {
  const t = useTranslate()
  const [state, setState] = useState<ShareState>({ kind: 'loading' })
  const [importing, setImporting] = useState(false)
  const [password, setPassword] = useState('')
  const [unlocking, setUnlocking] = useState(false)

  // APK 返回手势：分享页先回到应用本体，再按返回才退出
  useBackHandler(true, clearShareRoute)

  const applyPayload = useCallback((payload: SharedPayload | null) => {
    if (!payload) {
      setState({ kind: 'error', reason: 'invalid' })
      return
    }
    setState(
      isShareExpired(payload.expiresAt)
        ? { kind: 'error', reason: 'expired' }
        : { kind: 'ready', payload }
    )
  }, [])

  /** secret 由密码解锁时传入；普通链接直接用片段里的密钥材料 */
  const loadShare = useCallback(
    async (secret: string | null, signal?: AbortSignal) => {
      if (route.kind === 'data') {
        applyPayload(decodeSharePayload(route.data))
        return
      }
      const { sharePasteEndpoint, shareEnclosedEndpoint } = useSettings.getState()
      if (!isAllowedPasteUrl(route.url, sharePasteEndpoint, shareEnclosedEndpoint)) {
        setState({ kind: 'error', reason: 'unsupported' })
        return
      }
      if (route.kind === 'sealed') {
        if (isShareExpired(route.expiresAt)) {
          setState({ kind: 'error', reason: 'expired' })
          return
        }
        if (route.burn && isShareBurned(route.id)) {
          setState({ kind: 'error', reason: 'burned' })
          return
        }
      }
      let text: string
      try {
        text = await fetchPaste(route.url, signal)
      } catch (error) {
        if (signal?.aborted) {
          return
        }
        const status = (error as { status?: number }).status
        if (route.kind === 'sealed' && (status === 404 || status === 410)) {
          // 服务端已删除：阅后即焚是首次读取后删除，过期是 TTL 到期
          setState({ kind: 'error', reason: route.burn ? 'burned' : 'expired' })
          return
        }
        if (route.kind === 'remote' && (status === 404 || status === 410)) {
          // 非加密链接没有焚毁标记：服务端删除后只能按「链接不存在」提示
          setState({ kind: 'error', reason: 'notFound' })
          return
        }
        setState({ kind: 'error', reason: 'network' })
        return
      }
      if (route.kind === 'sealed') {
        let payload: SharedPayload | null = null
        try {
          payload = unpackSharePayload(
            await decryptShare(text, secret ?? route.secret, route.algorithm)
          )
        } catch {
          payload = null
        }
        if (!payload) {
          if (!signal?.aborted) {
            setState({ kind: 'error', reason: 'decrypt' })
          }
          return
        }
        if (isShareExpired(payload.expiresAt)) {
          setState({ kind: 'error', reason: 'expired' })
          return
        }
        if (route.burn) {
          // 阅后即焚：第一次成功解密后在本机记下标记
          markShareBurned(route.id)
        }
        // 2.7.49 PQC 签名：解密成功不代表内容可信——粘贴服务改过一个字节也要报
        const sigCheck = await checkShareBodySignature(text)
        setState({
          kind: 'ready',
          payload,
          sig: sigCheck.status,
          sigAlgo: sigCheck.algo,
          sigPk: sigCheck.pk,
        })
        return
      }
      applyPayload(decodeSharePayload(text))
    },
    [route, applyPayload]
  )

  useEffect(() => {
    const controller = new AbortController()
    setState({ kind: 'loading' })
    setPassword('')
    if (route.kind === 'sealed' && route.password) {
      // 先做不需要解密的检查：过期与焚毁
      if (isShareExpired(route.expiresAt)) {
        setState({ kind: 'error', reason: 'expired' })
        return () => controller.abort()
      }
      if (route.burn && isShareBurned(route.id)) {
        setState({ kind: 'error', reason: 'burned' })
        return () => controller.abort()
      }
      setState({ kind: 'locked', wrong: false })
      return () => controller.abort()
    }
    void loadShare(null, controller.signal)
    return () => controller.abort()
  }, [route, loadShare])

  const unlock = async () => {
    if (route.kind !== 'sealed' || !route.password || unlocking) {
      return
    }
    setUnlocking(true)
    try {
      const secret = await unlockShareSecret(route.secret, route.salt, password)
      await loadShare(secret)
    } catch {
      setState({ kind: 'locked', wrong: true })
    } finally {
      setUnlocking(false)
    }
  }

  const importChat = async () => {
    if (state.kind !== 'ready' || importing) {
      return
    }
    setImporting(true)
    try {
      await initChat()
      const id = importSharedSession({
        title: sharedTitle(state.payload, t('sharedFallbackTitle')),
        turns: state.payload.m.map((turn) => ({
          role: turn.r === 'u' ? 'user' : 'assistant',
          text: turn.x,
          thinking: turn.c,
        })),
        tavernName: state.payload.tv?.n,
      })
      if (id === null) {
        showToast({ key: 'shareImportFailed' })
        return
      }
      clearShareRoute()
    } finally {
      setImporting(false)
    }
  }

  const errorText = (reason: ShareErrorReason): string => {
    switch (reason) {
      case 'unsupported':
        return t('shareUnsupportedSource')
      case 'network':
        return t('shareNetworkError')
      case 'burned':
        return t('shareBurned')
      case 'decrypt':
        return t('shareDecryptFailed')
      case 'expired':
        return t('shareExpired')
      case 'notFound':
        return t('shareNotFound')
      default:
        return t('shareInvalid')
    }
  }

  return (
    <div className={styles.page}>
      <div className={styles.sheet}>
        <header className={styles.header}>
          <div className={styles.badges}>
            <span className={styles.badge}>{t('shareBadge')}</span>
            {route.kind === 'sealed' ? (
              <span className={styles.badge}>
                {t('shareSealedBadge')} · {t(SHARE_ENCRYPTION_LABELS[route.algorithm])}
              </span>
            ) : null}
            {route.kind === 'sealed' && route.password ? (
              <span className={styles.badge}>{t('sharePasswordBadge')}</span>
            ) : null}
            {route.kind === 'sealed' && route.burn ? (
              <span className={styles.badge}>{t('shareSealedBurnBadge')}</span>
            ) : null}
            {state.kind === 'ready' && state.payload.tv ? (
              <span className={styles.roleBadge} title={t('tavernEntry')}>
                {t('shareTavernBadge', { name: state.payload.tv.n })}
              </span>
            ) : null}
            {state.kind === 'ready'
              ? (state.payload.ro ?? []).map((name) => (
                  <span key={name} className={styles.roleBadge} title={t('shareRolesBadgeTitle')}>
                    {name}
                  </span>
                ))
              : null}
          </div>
          {state.kind === 'ready' ? (
            <h1 className={styles.title}>{sharedTitle(state.payload, t('sharedFallbackTitle'))}</h1>
          ) : (
            <h1 className={styles.title}>{t('shareConversationTitle')}</h1>
          )}
        </header>

        {state.kind === 'loading' ? <p className={styles.hint}>{t('shareLoading')}</p> : null}

        {state.kind === 'locked' ? (
          <form
            className={styles.lockBox}
            onSubmit={(event) => {
              event.preventDefault()
              void unlock()
            }}
          >
            <h2 className={styles.lockTitle}>{t('sharePasswordTitle')}</h2>
            <p className={styles.lockDesc}>{t('sharePasswordDesc')}</p>
            <input
              type="password"
              className={styles.lockInput}
              value={password}
              autoFocus
              autoComplete="current-password"
              placeholder={t('sharePasswordPlaceholder')}
              aria-label={t('sharePasswordPlaceholder')}
              onChange={(event) => setPassword(event.target.value)}
            />
            {state.wrong ? (
              <p className={styles.lockError} role="alert">
                {t('sharePasswordWrong')}
              </p>
            ) : null}
            <Button size="m" type="submit" disabled={unlocking || password === ''}>
              {t('sharePasswordUnlock')}
            </Button>
          </form>
        ) : null}

        {state.kind === 'error' ? (
          <div className={styles.errorBox} role="alert">
            <p className={styles.errorText}>{errorText(state.reason)}</p>
          </div>
        ) : null}

        {state.kind === 'ready' ? (
          <>
            <p className={styles.warning}>{t('shareContentWarning')}</p>
            {state.sig === 'verified' || state.sig === 'invalid' ? (
              <>
                <p
                  className={styles.sigBadge}
                  data-share-sig={state.sig}
                  data-tone={state.sig === 'verified' ? 'confirm' : 'error'}
                >
                  {state.sig === 'verified'
                    ? t('sharedSignatureVerified', { algo: state.sigAlgo ?? 'PQC' })
                    : t('sharedSignatureInvalid')}
                </p>
                {state.sigPk ? (
                  <div data-share-sig-identity>
                    <SignatureIdentity pk={state.sigPk} algo={state.sigAlgo} />
                  </div>
                ) : null}
              </>
            ) : null}
            {state.payload.cs ? (
              <details className={styles.summary} data-share-compression>
                <summary className={styles.summaryHead}>
                  <span>{t('sharedSummaryTitle')}</span>
                  {state.payload.cs.r > 0 ? (
                    <span className={styles.summaryRounds}>
                      {t('sharedSummaryRounds', { rounds: state.payload.cs.r })}
                    </span>
                  ) : null}
                </summary>
                <div className={styles.summaryBody}>{state.payload.cs.s}</div>
              </details>
            ) : null}
            <div className={styles.messages}>
              {state.payload.m.map((turn, index) =>
                turn.r === 'u' ? (
                  <div key={index} className={styles.userRow}>
                    {turn.i?.length ? (
                      <div className={styles.userImages}>
                        {turn.i.map((image, order) => (
                          <img
                            key={order}
                            className={styles.userImage}
                            src={image.d}
                            alt={image.n ?? ''}
                            loading="lazy"
                          />
                        ))}
                      </div>
                    ) : null}
                    {turn.f?.length ? (
                      <div className={styles.userFiles}>
                        {turn.f.map((name, order) => (
                          <span key={order} className={styles.userFile} title={name}>
                            📎 {name}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <div className={styles.userBubble}>{turn.x}</div>
                  </div>
                ) : (
                  <div key={index} className={styles.assistant}>
                    {turn.k?.length ? (
                      <details className={styles.tools}>
                        <summary className={styles.toolsSummary}>
                          {t('sharedToolSteps', { count: turn.k.length })}
                        </summary>
                        <ol className={styles.toolList}>
                          {turn.k.map((tool, step) => (
                            <li key={step} className={styles.toolItem} data-status={tool.s}>
                              <span className={styles.toolName}>{tool.n}</span>
                              <span className={styles.toolState}>
                                {t(
                                  tool.s === 'ok'
                                    ? 'toolStatusDone'
                                    : tool.s === 'error'
                                      ? 'toolStatusError'
                                      : 'toolStatusRejected'
                                )}
                              </span>
                              {tool.d ? <div className={styles.toolDetail}>{tool.d}</div> : null}
                              {tool.r ? <div className={styles.toolResult}>{tool.r}</div> : null}
                            </li>
                          ))}
                        </ol>
                      </details>
                    ) : null}
                    {turn.c !== undefined ? (
                      <details className={styles.thinking}>
                        <summary className={styles.thinkingSummary}>{t('sharedThinking')}</summary>
                        <div className={styles.thinkingBody}>
                          <Markdown
                            content={turn.c}
                            loading={false}
                            cacheKey={`share-thinking-${index}`}
                            disableLink={false}
                          />
                        </div>
                      </details>
                    ) : null}
                    <Markdown
                      content={turn.x}
                      loading={false}
                      cacheKey={`share-text-${index}`}
                      disableLink={false}
                    />
                  </div>
                )
              )}
            </div>
          </>
        ) : null}

        <footer className={styles.footer}>
          {state.kind === 'ready' ? (
            <Button size="l" onClick={() => void importChat()} disabled={importing}>
              {t('shareContinueChat')}
            </Button>
          ) : null}
          <Button size="l" variant="outlined" onClick={clearShareRoute}>
            {t('shareOpenApp')}
          </Button>
        </footer>
      </div>
      <Toast />
    </div>
  )
}
