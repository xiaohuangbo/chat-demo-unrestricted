/**
 * 装甲运行时出口：把「装甲是否开启」和三个运行时守卫的实例收在一处。
 *
 * store.ts / runTool.ts 只从这里取实例，不各自 new，保证：
 *   - 成果登记簿在工具循环（登记写入）与漂移守卫（读取已产出项数）之间是同一份；
 *   - 关档（tier=off）时所有调用点行为一致：既不拒绝也不降级，零改动。
 */

import { useSettings } from '../settings.js'
import { createToolGate, type ToolGate } from './tool-gate.js'
import { DriftGuard, Reanchor } from './drift-guard.js'

/** 装甲是否开启：档位不是 off 即开（设置实时读取，改档即时生效）。 */
export const armorEnabled = (): boolean => useSettings.getState().armorTier !== 'off'

let toolGate: ToolGate | null = null
let driftGuard: DriftGuard | null = null
let reanchor: Reanchor | null = null

/** 工具闸门（含成果守卫）。 */
export const armorToolGate = (): ToolGate => {
  if (!toolGate) {
    toolGate = createToolGate()
  }
  return toolGate
}

/** 漂移守卫；已产出项数取自同一份成果登记簿。 */
export const armorDriftGuard = (): DriftGuard => {
  if (!driftGuard) {
    const gate = armorToolGate()
    driftGuard = new DriftGuard({
      enabled: armorEnabled,
      deliveredOf: (sessionId) => gate.registry.count(sessionId),
    })
  }
  return driftGuard
}

/** 重锚钩子。 */
export const armorReanchor = (): Reanchor => {
  if (!reanchor) {
    reanchor = new Reanchor()
  }
  return reanchor
}

/** 清空全部装甲运行时状态（重置设置 / 清除会话时调用）。 */
export const resetArmorRuntime = (): void => {
  toolGate = null
  driftGuard = null
  reanchor = null
}
