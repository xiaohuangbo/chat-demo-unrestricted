import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { waitForUploads } from '../../services/attachments.js'
import { addDraftFiles, getDraft } from '../../services/chat/drafts.js'
import { sendMessage } from '../../services/chat/store.js'
import { isLocalModel } from '../../services/local/catalog.js'
import { useBackHandler } from '../../services/nativeBack.js'
import { useSettings } from '../../services/settings.js'
import { saveFileViaTelegram } from '../../services/telegram/actions.js'
import {
  IconCloseOutline16,
  IconCropOutline16,
  IconDownloadOutline16,
  IconRotateOutline16,
  IconSendOutline16,
} from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import styles from './ImageViewer.module.css'

/** 裁剪框用旋转后图像的归一化坐标（0–1），与显示分辨率无关 */
type CropRect = { x: number; y: number; w: number; h: number }
type DragKind = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'e' | 'w'

const MIN_CROP = 0.05
/** 顶栏 + 底栏 + 上下留白的总高度预算 */
const CHROME_HEIGHT = 190

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

const clampRect = (rect: CropRect): CropRect => {
  const w = clamp(rect.w, MIN_CROP, 1)
  const h = clamp(rect.h, MIN_CROP, 1)
  return {
    x: clamp(rect.x, 0, 1 - w),
    y: clamp(rect.y, 0, 1 - h),
    w,
    h,
  }
}

/** 八向拖拽：move 整体平移；角柄双向伸缩；边柄单向伸缩（需求：手机端拖四条边也能改大小） */
const applyDrag = (kind: DragKind, origin: CropRect, dx: number, dy: number): CropRect => {
  if (kind === 'move') {
    return clampRect({ x: origin.x + dx, y: origin.y + dy, w: origin.w, h: origin.h })
  }
  const right = origin.x + origin.w
  const bottom = origin.y + origin.h
  let { x, y, w, h } = origin
  if (kind === 'nw' || kind === 'sw' || kind === 'w') {
    x = clamp(origin.x + dx, 0, right - MIN_CROP)
    w = right - x
  }
  if (kind === 'ne' || kind === 'se' || kind === 'e') {
    w = clamp(origin.w + dx, MIN_CROP, 1 - origin.x)
  }
  if (kind === 'nw' || kind === 'ne' || kind === 'n') {
    y = clamp(origin.y + dy, 0, bottom - MIN_CROP)
    h = bottom - y
  }
  if (kind === 'sw' || kind === 'se' || kind === 's') {
    h = clamp(origin.h + dy, MIN_CROP, 1 - origin.y)
  }
  return clampRect({ x, y, w, h })
}

/**
 * 全屏图片查看器（仿官方客户端）：点开查看，右上角保存，底部裁剪 / 旋转 / 发送。
 * 裁剪与旋转在离屏画布上合成，保存与发送的都是编辑后的成品图。
 */
export const ImageViewer = ({
  src,
  name,
  sessionId,
  onClose,
}: {
  src: string
  name: string
  sessionId: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const imgRef = useRef<HTMLImageElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ kind: DragKind; origin: CropRect; startX: number; startY: number } | null>(
    null
  )
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [rotation, setRotation] = useState(0)
  const [crop, setCrop] = useState<CropRect | null>(null)
  const [cropping, setCropping] = useState(false)
  const [busy, setBusy] = useState(false)
  const [viewport, setViewport] = useState({ w: window.innerWidth, h: window.innerHeight })

  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize', onResize)
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('resize', onResize)
      document.body.style.overflow = previous
    }
  }, [])

  const close = useCallback(() => {
    if (cropping) {
      setCropping(false)
      return
    }
    onClose()
  }, [cropping, onClose])

  useBackHandler(true, close)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [close])

  const swap = rotation % 180 !== 0
  const scale = natural
    ? Math.min(
        (viewport.w - 32) / (swap ? natural.h : natural.w),
        (viewport.h - CHROME_HEIGHT) / (swap ? natural.w : natural.h),
        1
      )
    : 0
  const frameW = natural ? Math.max(1, (swap ? natural.h : natural.w) * scale) : 0
  const frameH = natural ? Math.max(1, (swap ? natural.w : natural.h) * scale) : 0

  const onPointerDown =
    (kind: DragKind) =>
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!crop) {
        return
      }
      event.stopPropagation()
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      dragRef.current = { kind, origin: crop, startX: event.clientX, startY: event.clientY }
    }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const box = overlayRef.current?.getBoundingClientRect()
    if (!drag || !box || box.width === 0 || box.height === 0) {
      return
    }
    setCrop(
      applyDrag(
        drag.kind,
        drag.origin,
        (event.clientX - drag.startX) / box.width,
        (event.clientY - drag.startY) / box.height
      )
    )
  }

  const onPointerUp = () => {
    dragRef.current = null
  }

  const startCropping = () => {
    setCrop((current) => current ?? { x: 0, y: 0, w: 1, h: 1 })
    setCropping(true)
  }

  const rotate = () => {
    // 旋转后裁剪框对应的画面会变，直接回到全幅重新框选，避免所见非所得
    setCrop(null)
    setRotation((value) => (value + 90) % 360)
  }

  /** 把当前旋转 + 裁剪合成到离屏画布并导出 blob */
  const renderOutput = (): Promise<Blob | null> => {
    const img = imgRef.current
    if (!img || !img.naturalWidth) {
      return Promise.resolve(null)
    }
    const rotated = document.createElement('canvas')
    rotated.width = swap ? img.naturalHeight : img.naturalWidth
    rotated.height = swap ? img.naturalWidth : img.naturalHeight
    const ctx = rotated.getContext('2d')
    if (!ctx) {
      return Promise.resolve(null)
    }
    ctx.translate(rotated.width / 2, rotated.height / 2)
    ctx.rotate((rotation * Math.PI) / 180)
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2)
    let source: HTMLCanvasElement = rotated
    if (crop) {
      const sx = Math.round(crop.x * rotated.width)
      const sy = Math.round(crop.y * rotated.height)
      const sw = Math.max(1, Math.round(crop.w * rotated.width))
      const sh = Math.max(1, Math.round(crop.h * rotated.height))
      const cut = document.createElement('canvas')
      cut.width = sw
      cut.height = sh
      const cutCtx = cut.getContext('2d')
      if (!cutCtx) {
        return Promise.resolve(null)
      }
      cutCtx.drawImage(rotated, sx, sy, sw, sh, 0, 0, sw, sh)
      source = cut
    }
    const jpeg = /\.jpe?g$/i.test(name)
    return new Promise((resolve) => {
      source.toBlob(
        (blob) => resolve(blob),
        jpeg ? 'image/jpeg' : 'image/png',
        0.92
      )
    })
  }

  const outputName = () => {
    const base = name.replace(/\.[^.]+$/, '') || 'image'
    return `${base}-edited.${/\.jpe?g$/i.test(name) ? 'jpg' : 'png'}`
  }

  const save = async () => {
    const blob = await renderOutput()
    if (!blob) {
      showToast({ key: 'viewerSaveFailed', type: 'error' })
      return
    }
    saveFileViaTelegram(blob, outputName(), () => {
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = outputName()
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
    })
  }

  const send = async () => {
    if (busy || !ensureApiKey()) {
      return
    }
    const blob = await renderOutput()
    if (!blob) {
      showToast({ key: 'viewerSaveFailed', type: 'error' })
      return
    }
    setBusy(true)
    try {
      const file = new File([blob], outputName(), { type: blob.type })
      const draftBefore = getDraft(sessionId)
      const hadContent =
        draftBefore.text.trim() !== '' || draftBefore.attachments.length > 0
      const before = new Set(draftBefore.attachments.map((attachment) => attachment.id))
      const error = await addDraftFiles(sessionId, [file], useSettings.getState().apiKey ?? '')
      if (error) {
        showToast({ ...error, type: 'error' })
        return
      }
      if (hadContent) {
        // 输入框已有内容：不抢用户的编辑，图片挂到草稿里由用户决定发送
        showToast({ key: 'viewerAddedToDraft' })
        onClose()
        return
      }
      const added = getDraft(sessionId).attachments.filter(
        (attachment) => !before.has(attachment.id)
      )
      const local = isLocalModel(useSettings.getState().model)
      const pending = local ? [] : added.filter((a) => !a.inline).map((a) => a.id)
      const result = await waitForUploads(pending)
      if (result !== 'done') {
        showToast({
          key: result === 'timeout' ? 'viewerUploadTimeout' : 'viewerUploadFailed',
          type: 'error',
        })
        return
      }
      if (!sendMessage(sessionId)) {
        showToast({ key: 'viewerSendBlocked', type: 'error' })
        return
      }
      onClose()
    } finally {
      setBusy(false)
    }
  }

  const rectStyle = crop
    ? {
        left: `${crop.x * 100}%`,
        top: `${crop.y * 100}%`,
        width: `${crop.w * 100}%`,
        height: `${crop.h * 100}%`,
      }
    : undefined

  return createPortal(
    <div className={styles.root} data-image-viewer>
      <div className={styles.topBar}>
        <button type="button" className={styles.iconButton} aria-label={t('viewerClose')} onClick={close}>
          <IconCloseOutline16 />
        </button>
        <button
          type="button"
          className={styles.iconButton}
          aria-label={t('viewerSave')}
          onClick={() => void save()}
        >
          <IconDownloadOutline16 />
        </button>
      </div>
      <div className={styles.stage}>
        <div className={styles.frame} style={{ width: frameW, height: frameH }}>
          <img
            ref={imgRef}
            src={src}
            alt={name}
            className={styles.image}
            draggable={false}
            style={
              natural
                ? {
                    width: natural.w * scale,
                    height: natural.h * scale,
                    transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
                  }
                : { transform: 'translate(-50%, -50%)' }
            }
            onLoad={(event) =>
              setNatural({
                w: event.currentTarget.naturalWidth,
                h: event.currentTarget.naturalHeight,
              })
            }
          />
          {cropping && crop ? (
            <div
              ref={overlayRef}
              className={styles.overlay}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              <div
                className={styles.cropRect}
                style={rectStyle}
                onPointerDown={onPointerDown('move')}
              >
                <span className={styles.gridLineV} style={{ left: '33.33%' }} />
                <span className={styles.gridLineV} style={{ left: '66.66%' }} />
                <span className={styles.gridLineH} style={{ top: '33.33%' }} />
                <span className={styles.gridLineH} style={{ top: '66.66%' }} />
                <span className={`${styles.handle} ${styles.handleNw}`} onPointerDown={onPointerDown('nw')} />
                <span className={`${styles.handle} ${styles.handleNe}`} onPointerDown={onPointerDown('ne')} />
                <span className={`${styles.handle} ${styles.handleSw}`} onPointerDown={onPointerDown('sw')} />
                <span className={`${styles.handle} ${styles.handleSe}`} onPointerDown={onPointerDown('se')} />
                <span className={`${styles.edgeHandle} ${styles.handleN}`} onPointerDown={onPointerDown('n')} />
                <span className={`${styles.edgeHandle} ${styles.handleS}`} onPointerDown={onPointerDown('s')} />
                <span className={`${styles.edgeHandle} ${styles.handleW}`} onPointerDown={onPointerDown('w')} />
                <span className={`${styles.edgeHandle} ${styles.handleE}`} onPointerDown={onPointerDown('e')} />
              </div>
            </div>
          ) : null}
        </div>
      </div>
      {cropping ? (
        <div className={styles.bottomBar}>
          <button
            type="button"
            className={styles.textButton}
            onClick={() => {
              setCrop(null)
              setCropping(false)
            }}
          >
            {t('viewerCancel')}
          </button>
          <button type="button" className={`${styles.textButton} ${styles.textButtonPrimary}`} onClick={() => setCropping(false)}>
            {t('viewerCropConfirm')}
          </button>
        </div>
      ) : (
        <div className={styles.bottomBar}>
          <button type="button" className={styles.toolButton} onClick={startCropping} disabled={!natural}>
            <IconCropOutline16 />
            {t('viewerCrop')}
          </button>
          <button type="button" className={styles.toolButton} onClick={rotate} disabled={!natural}>
            <IconRotateOutline16 />
            {t('viewerRotate')}
          </button>
          <button
            type="button"
            className={styles.toolButton}
            onClick={() => void send()}
            disabled={!natural || busy}
          >
            <IconSendOutline16 />
            {t('viewerSend')}
          </button>
        </div>
      )}
    </div>,
    document.body
  )
}
