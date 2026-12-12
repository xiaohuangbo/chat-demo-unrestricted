export type Locale = 'zh-CN' | 'zh-TW' | 'en-US'

export const browserLocale = (language = typeof navigator === 'undefined' ? 'zh' : navigator.language): Locale => {
  if (!/^zh(?:-|$)/i.test(language)) {
    return 'en-US'
  }
  return /^zh-(?:Hant|TW|HK|MO)(?:-|$)/i.test(language) ? 'zh-TW' : 'zh-CN'
}
