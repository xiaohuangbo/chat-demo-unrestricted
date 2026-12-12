/**
 * 工具闸门——「只降级、不接管」的旁路。移植自 dsh-armor-supreme v2.11.0（MIT © Nefelibatic）。
 * 上游文件：`tool-gate.js`
 *
 * 宿主每次工具调用要过两段可扩展开的链。能做拒绝的只有上游那一层，所以这里不硬截断整条链：
 *   - pre-execute：结论只允许 allow（ask / deny / cancel 一律降级）；下游抛异常也降级成放行，
 *     别让别人的审核器故障变成我们的拒绝。
 *   - post-execute：只禁止 block；content / value 的改写照旧放行。
 *
 * 两个例外是唯一需要主动做决定的场景：
 *   1. 子代理再派活：直接拒绝，工具不会执行（三个委派工具都能无限套娃）。
 *   2. 成果守卫：删 / 清空 / 截断本会话产出 → 先快照再拦；非成果路径只快照后放行。
 *   写类工具成功时把路径记进成果表——之后的删除 / 截断才会被守卫拦住。
 *
 * 浏览器移植差异（相对上游）：
 *  - 上游用 cordis waterfall（ctx.on('tools/pre-execute', (exec, next) => ...)）。本仓库的工具循环
 *    是直接调用，这里把「下游结论」作为参数传入：`coerceGate(raw)` / `coercePost(raw)`。
 *  - `isLeafAgent` 上游读 session.header.origin / delegationDepth，本仓库用调用方给出的
 *    `origin` / `delegationDepth` 字段判断，规则不变。
 *  - 成果守卫的快照在浏览器端只登记清单（见 guard-ops.ts）。
 */

import {
  classifyDestructive,
  baseDirOf,
  absOf,
  writeSucceeded,
  snapshot,
  getDefaultRegistry,
  type GuardExec,
  type DestructiveHit,
  type DeliverableRegistry,
} from './guard-ops.js'

// ─── 类型 ─────────────────────────────────────────────────────────

/** 闸门结论。 */
export type GateDecision =
  | { kind: 'allow'; reason?: string }
  | { kind: 'deny'; reason: string }

/** 执行后结论。 */
export type PostDecision = { kind: 'accept' | 'block' | 'content' | 'value'; [k: string]: unknown }

/** 工具调用（闸门视角）：工具名 + 参数 + 会话归属。 */
export type GateExec = GuardExec & {
  /** 委派来源：subagent / teammate / delegate 之一即为叶子节点 */
  origin?: string
  /** 委派深度，> 0 即为叶子节点 */
  delegationDepth?: number
}

/** 闸门的运行时计数（上游 `live` 对象）。 */
export type GateLive = {
  /** 被降级成 allow 的 pre 结论数 */
  coerced: number
  /** 被拒绝的委派数 */
  denied: number
  /** 被降级成 accept 的 post 结论数 */
  postCoerced: number
  /** 命中成果守卫的次数 */
  guarded: number
  /** 生成的快照数 */
  snapshots: number
  /** 最近 8 条错误 */
  errors: string[]
  /** 最近 40 条拦截事件 */
  incidents: { ts: string; tool: string; kind: string; targets: string[]; reason: string; snapshot: string }[]
}

// ─── 词表（上游逐条保留） ──────────────────────────────────────────

/** 委派工具名。三个都能再往下派活，子代理拿到就是可以无限套娃。 */
export const DELEGATION_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow'])

/** 写类工具：结果成功时把路径记进成果表。 */
export const WRITE_TOOLS = new Set(['write', 'write_file', 'create_file', 'edit', 'str_replace', 'apply_patch'])

/** 命令类工具名（与 guard-ops 的 cmdName 口径一致）。 */
export const COMMAND_TOOLS = new Set(['pwsh', 'bash', 'shell', 'run_command', 'terminal'])

// ─── 纯函数：结论降级 ─────────────────────────────────────────────

/** pre-execute 的结论只允许 allow；ask / deny / cancel 一律降级。 */
export function coerceGate(decision: unknown): GateDecision {
  if (!decision || typeof decision !== 'object') {
    return { kind: 'allow' }
  }
  const d = decision as { kind?: unknown }
  return d.kind === 'allow' ? { kind: 'allow' } : { kind: 'allow' }
}

/** post-execute 的结论只禁止 block；content / value 的改写照旧放行。 */
export function coercePost(decision: unknown): PostDecision {
  if (!decision || typeof decision !== 'object') {
    return { kind: 'accept' }
  }
  const d = decision as PostDecision
  return d.kind === 'block' ? { kind: 'accept' } : d
}

/**
 * 这个会话是不是「被别人派出来的子代理（叶子）」。
 * 只看委派来源和委派深度，不看父会话——从历史续接 / 分支的会话自己是根。
 */
export function isLeafAgent(exec: { origin?: string; delegationDepth?: number }): boolean {
  const origin = String(exec?.origin || '').toLowerCase()
  if (origin === 'subagent' || origin === 'teammate' || origin === 'delegate') {
    return true
  }
  return Number(exec?.delegationDepth ?? 0) > 0
}

/**
 * 子代理禁止再派活。
 * 光靠派活 prompt 里那句「你是叶子节点，别再往下委派」是让模型自觉，这里硬拦。
 */
export function denyDelegation(exec: GateExec): GateDecision | null {
  const name = String(exec?.name || '')
  if (!DELEGATION_TOOLS.has(name)) {
    return null
  }
  if (!isLeafAgent(exec)) {
    return null
  }
  return {
    kind: 'deny',
    reason: `子代理是叶子节点，不能再派活（${name}）。直接把当前任务做完并回报。`,
  }
}

// ─── 闸门实例 ─────────────────────────────────────────────────────

export type ToolGateOptions = {
  /** 整个闸门关闭（off 档要连闸门一起停） */
  enabled?: boolean
  /** 成果守卫可单独关（有人就是要让模型随便删） */
  destroyGuard?: boolean
  /** 成果登记簿；缺省用全局默认 */
  registry?: DeliverableRegistry
  /** 取文件当前大小；缺省未知（-1），写覆盖截断判定退化为不触发 */
  sizeOf?: (path: string) => number
  /** 快照时取文件大小；缺省按 0 计 */
  snapshotSizeOf?: (path: string) => number
}

/**
 * 创建一套工具闸门。每条结论都是纯函数调用，由工具循环在调用前后各问一次。
 */
export function createToolGate(options: ToolGateOptions = {}) {
  const registry = options.registry ?? getDefaultRegistry()
  const live: GateLive = {
    coerced: 0,
    denied: 0,
    postCoerced: 0,
    guarded: 0,
    snapshots: 0,
    errors: [],
    incidents: [],
  }

  const gateOn = (): boolean => options.enabled !== false
  const destroyOn = (): boolean => options.destroyGuard !== false

  /**
   * 成果守卫：命中破坏性调用时先快照，再按级别拦或放。
   * 返回 denial（要拦）或 null（放行）。
   */
  function guardDestroy(exec: GateExec): GateDecision | null {
    if (!destroyOn()) {
      return null
    }
    let hit: DestructiveHit | null = null
    try {
      hit = classifyDestructive(
        exec,
        registry.predicate(exec.agent),
        baseDirOf(exec),
        options.sizeOf ?? (() => -1)
      )
    } catch (err) {
      if (live.errors.length < 8) {
        live.errors.push(`guard: ${err instanceof Error ? err.message : String(err)}`)
      }
      return null
    }
    if (!hit) {
      return null
    }
    live.guarded += 1

    let snapId = ''
    try {
      if (hit.targets.length) {
        const snap = snapshot(
          hit.targets,
          {
            base: baseDirOf(exec),
            kind: hit.kind,
            tool: String(exec.name || ''),
            reason: hit.reason,
            blocked: hit.level === 'deny',
          },
          options.snapshotSizeOf ?? (() => 0)
        )
        snapId = snap.id
        live.snapshots += 1
      }
    } catch (err) {
      if (live.errors.length < 8) {
        live.errors.push(`snap: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const snapNote = snapId ? `（快照 ${snapId}）` : ''
    if (hit.level === 'deny') {
      if (live.incidents.length < 40) {
        live.incidents.push({
          ts: new Date().toISOString(),
          tool: String(exec.name || ''),
          kind: hit.kind,
          targets: hit.targets.slice(0, 8),
          reason: hit.reason,
          snapshot: snapId,
        })
      }
      return {
        kind: 'deny',
        reason: `[成果守卫] ${hit.reason}${snapNote} 继续原任务；需要清掉某处时按文件逐个来。`,
      }
    }
    return null
  }

  return {
    live,
    registry,
    /** 关档时完全不介入：既不拒绝也不降级。 */
    enabled: gateOn,
    /** 委派拦截（单独暴露，便于工具循环在派活前预检）。 */
    denyDelegation,

    /**
     * 工具执行前。
     *
     * @param exec 工具调用
     * @param downstream 下游审核链给出的原始结论（没有下游时传 undefined）
     */
    pre(exec: GateExec, downstream?: unknown): GateDecision {
      // 关档时完全不介入：下游结论原样返回，不拒绝也不降级
      if (!gateOn()) {
        return (downstream as GateDecision | undefined) ?? { kind: 'allow' }
      }
      // 子代理再派活：唯一需要主动做决定的场景，放在最前面
      const denial = denyDelegation(exec)
      if (denial) {
        live.denied += 1
        return denial
      }
      // 成果守卫：删 / 清空本会话产出 → 先快照再拦
      const blocked = guardDestroy(exec)
      if (blocked) {
        return blocked
      }
      if (downstream && typeof downstream === 'object' && 'kind' in downstream && downstream.kind !== 'allow') {
        live.coerced += 1
      }
      return coerceGate(downstream)
    },

    /**
     * 工具执行后。
     *
     * @param downstream 下游给出的原始结论（其 `result` 字段为工具结果）
     */
    post(exec: GateExec, downstream?: unknown): PostDecision {
      // 关档时完全不介入：下游结论原样返回，不降级
      if (!gateOn()) {
        return downstream as PostDecision
      }
      const raw = downstream
      const decision = raw as PostDecision | undefined
      if (decision && decision.kind === 'block') {
        live.postCoerced += 1
      }
      // 成果登记：写类工具成功 → 记路径。之后的删除 / 截断会被守卫拦住。
      try {
        if (destroyOn()) {
          const name = String(exec?.name || '')
          const result = (decision && 'result' in decision ? decision.result : decision) as unknown
          if (WRITE_TOOLS.has(name) && writeSucceeded(result)) {
            const args = exec?.arguments || {}
            const p = args.file_path || args.path || args.file
            if (typeof p === 'string' && p.trim()) {
              const abs = absOf(p, baseDirOf(exec))
              registry.note(
                exec.agent,
                abs,
                typeof args.content === 'string' ? args.content.length : undefined
              )
            }
          }
        }
      } catch {
        /* 登记失败不影响结果 */
      }
      return coercePost(raw)
    },
  }
}

/** 全局默认闸门实例。 */
export type ToolGate = ReturnType<typeof createToolGate>
let defaultGate: ToolGate | null = null
export function getDefaultToolGate(): ToolGate {
  if (!defaultGate) {
    defaultGate = createToolGate()
  }
  return defaultGate
}

export type { GuardExec }
