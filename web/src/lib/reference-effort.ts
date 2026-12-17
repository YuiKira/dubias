import type { BankModel } from '@lmfpd/shared/types'
import type { I18n } from '@/i18n'

export function effortLabel(effort: string | null, t: I18n['t']) {
  if (effort === null) return t('library.unknownEffort')
  return effort === 'default' ? t('api.effortDefault') : effort
}

export function referenceLevels(model: BankModel, t: I18n['t']) {
  return model.reference_efforts?.map(({ effort }) => effortLabel(effort, t)).join(' / ') ?? ''
}
