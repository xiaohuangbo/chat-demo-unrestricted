import { placeTW } from '../../i18n/placesTW.js'
import { getRegionName, provinces, specialPlaceName, type UserLocation } from '../location.js'
import type { Locale, ReminderPlatform } from '../settings.js'
import { formatDate } from '../../utils/format.js'

/**
 * latest_reminder 伪造配置（设置 → 遥测）。
 *
 * 官方文档（guides/latest_reminder）：格式 `<date>,<weekday>,<location>,<platform>,<language>`；
 * `location` 允许为空；`platform` 只有 `App` / `Web`；`language` 必须写成该语言自身的名字
 * （如 `English`、`中文`、`日本語`），且 `weekday` 用 `language` 对应的语言书写。
 * 星期由伪造日期自动派生，不提供手填，避免拼写不在服务端列表里被 400。
 */
export type ReminderForgery = {
  enabled: boolean
  /** 'YYYY-MM-DD'；空串跟随真实日期 */
  date: string
  /** 空串跟随通用设置的位置 */
  location: string
  /** 空串跟随界面语言；非空必须在 FORGERY_LANGUAGES 中 */
  language: string
  platform: ReminderPlatform
}

/**
 * 官方支持语言列表的常用子集；`value` 必须与文档写法逐字一致，
 * `locale` 用于 Intl 派生对应语言的星期名。
 */
export const FORGERY_LANGUAGES: readonly {
  value: string
  label: string
  lang: string
  locale: string
}[] = [
  { value: '中文', label: '简体中文', lang: 'zh-CN', locale: 'zh-CN' },
  { value: '中文繁體', label: '繁體中文', lang: 'zh-TW', locale: 'zh-TW' },
  { value: '中文香港', label: '繁體中文（港）', lang: 'zh-HK', locale: 'zh-HK' },
  { value: 'English', label: 'English', lang: 'en', locale: 'en-US' },
  { value: '日本語', label: '日本語', lang: 'ja', locale: 'ja-JP' },
  { value: '한국어', label: '한국어', lang: 'ko', locale: 'ko-KR' },
  { value: 'русский', label: 'Русский', lang: 'ru', locale: 'ru-RU' },
  { value: 'Deutsch', label: 'Deutsch', lang: 'de', locale: 'de-DE' },
  { value: 'français', label: 'Français', lang: 'fr', locale: 'fr-FR' },
  { value: 'español', label: 'Español', lang: 'es', locale: 'es-ES' },
  { value: 'italiano', label: 'Italiano', lang: 'it', locale: 'it-IT' },
  { value: 'português', label: 'Português', lang: 'pt', locale: 'pt-PT' },
  { value: 'polski', label: 'Polski', lang: 'pl', locale: 'pl-PL' },
  { value: 'Türkçe', label: 'Türkçe', lang: 'tr', locale: 'tr-TR' },
  { value: 'TiếngViệt', label: 'Tiếng Việt', lang: 'vi', locale: 'vi-VN' },
  { value: 'ไทย', label: 'ไทย', lang: 'th', locale: 'th-TH' },
  { value: 'हिन्दी', label: 'हिन्दी', lang: 'hi', locale: 'hi-IN' },
  { value: 'العربية', label: 'العربية', lang: 'ar', locale: 'ar-SA' },
  { value: 'Indonesia', label: 'Bahasa Indonesia', lang: 'id', locale: 'id-ID' },
  { value: 'Melayu', label: 'Bahasa Melayu', lang: 'ms', locale: 'ms-MY' },
]

export const findForgeryLanguage = (value: string) =>
  FORGERY_LANGUAGES.find((entry) => entry.value === value)

/** 严格解析 YYYY-MM-DD 为本地中午的 Date；非法或回滚日期（如 2 月 31 日）返回 null */
export const parseForgeryDate = (value: string): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) {
    return null
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day, 12)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? date
    : null
}

/** 从设置里提取伪造配置；开关关闭返回 null（等同不伪造） */
export const reminderForgery = (settings: {
  reminderForgeryEnabled: boolean
  reminderForgeryDate: string
  reminderForgeryLocation: string
  reminderForgeryLanguage: string
  reminderForgeryPlatform: ReminderPlatform
}): ReminderForgery | null =>
  settings.reminderForgeryEnabled
    ? {
        enabled: true,
        date: settings.reminderForgeryDate,
        location: settings.reminderForgeryLocation,
        language: settings.reminderForgeryLanguage,
        platform: settings.reminderForgeryPlatform,
      }
    : null

const locationName = (location: UserLocation | null, locale: Locale): string => {
  if (!location) {
    return ''
  }
  if (location.custom) {
    return location.custom
  }
  if (location.place) {
    return specialPlaceName(location.place, locale)
  }
  if (location.region === 'CN' && locale.startsWith('zh')) {
    const province = provinces.find((item) => item.code === location.province)
    const city = province?.cities.find((item) => item.code === location.city)
    const name = city?.name ?? province?.name ?? getRegionName('CN', locale)
    return locale === 'zh-TW' ? placeTW(name) : name
  }
  return getRegionName(location.region, locale)
}

/**
 * 单个字段必须不含逗号与换行。
 *
 * 服务端把整串 latest_reminder 按逗号严格解析成五个字段：
 * `<date>,<weekday>,<location>,<platform>,<language>`，多一个逗号或换行都会让后面的文字
 * 被当成别的字段，直接回 400（unknown platform / unknown language）。自定义位置里也可能带逗号，
 * 所以这里统一把字段内的逗号折成空格。
 */
export const reminderField = (value: string | null | undefined): string =>
  (value ?? '')
    .replace(/[,\uFF0C\n\r\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * 星期首字母大写修正。
 *
 * 服务端（实测）会校验星期与日期、语言的匹配，且要求首字母大写的写法：
 * `вторник`→`Вторник`、`mardi`→`Mardi`、`terça-feira`→`Terça-feira`
 * （注意只大写**首字母**，连字符后保持小写）。Intl 在俄语 / 法语 / 西语 / 意语 /
 * 葡语 / 波兰语等 locale 返回小写，需归一化；CJK、泰文、天城文、阿拉伯文无大小写，
 * toUpperCase 为空操作。非拉丁文字的逐词大写反而会制造不存在的拼法。
 */
const capitalizeFirst = (value: string): string =>
  value.charAt(0).toUpperCase() + value.slice(1)

/** 模型约定的五项信息；日期与星期使用浏览器本地时区，避免 UTC 日期跨日。 */
export const createLatestReminder = (
  { locale, location }: { locale: Locale; location: UserLocation | null },
  now = new Date(),
  forgery: ReminderForgery | null = null
): string => {
  const active = forgery && forgery.enabled ? forgery : null
  const date = (active ? parseForgeryDate(active.date) : null) ?? now
  // 语言必须取官方列表里的写法；不在列表内时退回界面语言对应值
  const entry = active ? findForgeryLanguage(active.language) : undefined
  const language = entry?.value ?? FORGERY_LANGUAGES.find((item) => item.locale === locale)?.value ?? 'English'
  // 星期按语言段对应的语言书写（官方文档要求），用 Intl 派生，用户无需手填
  const weekdayLocale = entry?.locale ?? locale
  const locationText =
    active && reminderField(active.location)
      ? reminderField(active.location)
      : locationName(location, locale)
  return [
    formatDate(date),
    capitalizeFirst(new Intl.DateTimeFormat(weekdayLocale, { weekday: 'long' }).format(date)),
    locationText,
    active?.platform === 'App' ? 'App' : 'Web',
    language,
  ]
    .map(reminderField)
    .join(',')
}
