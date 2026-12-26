import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { newChat } from '../../services/chat/store.js'
import { closeLab } from '../../services/lab/labStore.js'
import { IconFlaskOutline16, IconSearchOutline16, IconSendOutline16 } from '../base/icons.js'
import { Modal } from '../base/Modal.js'
import { closeBetaModeDialog, useBetaModeDialog } from './betaModeState.js'
import { openSearchEngine } from '../beta/searchEngineState.js'
import { closeMobileSider } from './mobileSiderState.js'
import styles from './BetaModeDialog.module.css'

/**
 * Beta 模式选择弹窗：侧栏「Beta」按钮打开，二选一后开启对应模式的新会话。
 * 模式写进 Session.betaMode，首条消息创建会话时落地（见 store.newChat / sendMessage）。
 */
export const BetaModeDialog = () => {
  const t = useTranslate()
  const open = useBetaModeDialog((state) => state.open)
  if (!open) {
    return null
  }
  const start = (mode: 'prefix' | 'fim') => {
    closeBetaModeDialog()
    closeLab()
    newChat({ betaMode: mode })
    closeMobileSider()
  }
  return (
    <Modal title={t('betaDialogTitle')} closable onClose={closeBetaModeDialog}>
      <div className={styles.body}>
        <p className={styles.desc}>{t('betaDialogDesc')}</p>
        <div className={styles.options}>
          <button type="button" className={styles.option} onClick={() => start('prefix')}>
            <span className={styles.optionIcon}>
              <IconSendOutline16 />
            </span>
            <span className={styles.optionTitle}>{t('betaOptionPrefixTitle')}</span>
            <span className={styles.optionDesc}>{t('betaOptionPrefixDesc')}</span>
          </button>
          <button type="button" className={styles.option} onClick={() => start('fim')}>
            <span className={styles.optionIcon}>
              <IconFlaskOutline16 />
            </span>
            <span className={styles.optionTitle}>{t('betaOptionFimTitle')}</span>
            <span className={styles.optionDesc}>{t('betaOptionFimDesc')}</span>
          </button>
          <button
            type="button"
            className={clsx(styles.option, styles.optionWide)}
            onClick={() => {
              closeBetaModeDialog()
              closeLab()
              closeMobileSider()
              openSearchEngine()
            }}
          >
            <span className={styles.optionIcon}>
              <IconSearchOutline16 />
            </span>
            <span className={styles.optionTitle}>{t('betaOptionSearchTitle')}</span>
            <span className={styles.optionDesc}>{t('betaOptionSearchDesc')}</span>
          </button>
        </div>
        <p className={styles.hint}>{t('betaSessionHint')}</p>
      </div>
    </Modal>
  )
}
