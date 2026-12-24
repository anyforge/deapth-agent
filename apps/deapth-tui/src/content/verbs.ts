import { getLocale } from '../i18n/runtime.js'
import { messages } from '../i18n/runtime.js'

/** Tool name → progress verb, resolved against the active language at call time. */
export const toolVerbs = (): Record<string, string> => messages().content.verbs

export const toolVerb = (name: string): string | undefined => toolVerbs()[name]

/** Classic "thinking" verbs (adapted from Hermes's 15). */
export const VERBS = [
  'pondering',
  'contemplating',
  'musing',
  'cogitating',
  'ruminating',
  'deliberating',
  'mulling',
  'reflecting',
  'processing',
  'reasoning',
  'analyzing',
  'computing',
  'synthesizing',
  'formulating',
  'brainstorming',
  // self-hype / self-banter / self-encouragement (inflated style)
  'vibing',
  'cooking',
  'burning',
  'charging',
  'locked in',
  'caffeinating',
  'plotting',
  'manifesting',
  'thriving',
  'hustling',
  'scrapping',
  'battling',
  'powering up',
  'in the zone',
  'self-hyping',
  'doing my best',
  'winging it',
  'summoning',
  'on a roll',
  'flexing',
  'warming up'
]

/** Chinese verb list (used when the locale starts with zh): self-hype / self-deprecation / encouragement. */
export const VERBS_ZH = [
  '思考中',
  '琢磨中',
  '盘算中',
  '头脑风暴中',
  '推理中',
  '分析中',
  '合成中',
  '酝酿中',
  // self-hype / chuunibyou / encouragement
  '战斗中',
  '燃烧中',
  '自嗨中',
  '冲鸭',
  '起飞中',
  '元气满满',
  '干劲爆棚',
  '兴奋搓手中',
  '燃烧脑细胞',
  '原地起飞',
  '给自己打气中',
  '自我攻略中',
  '卷起来了',
  '狂飙中',
  '蓄力中',
  '认真干活中',
  '自信满满',
  '努力营业中',
  '激情创作中',
  '大喊我可以',
  '不装了摊牌了'
]

/** Busy verb list for the current language. */
export const busyVerbs = (): string[] => (String(getLocale() || '').toLowerCase().startsWith('zh') ? VERBS_ZH : VERBS)
