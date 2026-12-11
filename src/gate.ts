import type {
  CheckCompatibilityRequestJson,
  CheckCompatibilityResponseJson,
  PackageJson,
  PackageStatusJson,
} from './gen/public/protocol/v1/protocol_pb.js'
import { checkProcedure, requiredMinors, sdkVersion } from './protocol.generated.js'
import { connectError, warnOnce } from './warn.js'

// Before a report goes to a server, the gate asks the server's CheckCompatibility whether it serves
// each package the report needs, at the minor this release was built against, and skips reports
// while the answer says no. Reports share one answer per server: one that holds them back is asked
// again after five minutes, one that lets them through is refreshed behind them every hour, and a
// failed ask is retried after a backoff. Nothing runs between reports.

const sdk = 'sdk-crawlers'
const timeoutMs = 2000
// No report waits for an ask past this long after it started, however many reports share it.
const deadlineMs = 2 * timeoutMs
const recheckMs = 5 * 60_000
const refreshMs = 60 * 60_000
const backoffMs = 5000
const backoffCapMs = 5 * 60_000
const compat = 'https://compat.pugs.dev/#'

const request = encodeURIComponent(
  JSON.stringify({ sdk, sdkVersion, requiredMinors } satisfies CheckCompatibilityRequestJson),
)

interface Package {
  minor: number
  status: PackageStatusJson | undefined
  sunsetDate: string | undefined
}

// A server older than CheckCompatibility, or the packages a newer one lists.
type Answer = 'no-check' | Map<string, Package>

// What an answer means: the line a skipped report prints, or the deprecations a sent one warns about.
type Verdict = { hold: string } | { deprecations: { name: string; line: string }[] }

type Result = { answer: Answer } | { failure: unknown }

interface Ask {
  deadline: number
  done: Promise<void>
}

interface State {
  verdict: Verdict | undefined
  answeredAt: number
  recheckAt: number
  failures: number
  retryAt: number
  failure: unknown
  stale: boolean
  ask: Ask | undefined
}

const states = new Map<string, State>()

/** Whether a report may go to base: true to send it, false to skip it. Never rejects. */
export async function ready(base: string): Promise<boolean> {
  const s = state(base)
  abandon(s)
  const now = Date.now()
  const due = now >= s.retryAt
  const verdict = s.verdict
  const holds = verdict !== undefined && 'hold' in verdict
  // A report waits for an answer when BatchCreate said the server changed, when there is no answer,
  // and when the answer holds reports back and is due to be asked again.
  if (s.stale || (verdict === undefined && (due || s.ask !== undefined)) || (holds && now >= s.recheckAt && due)) {
    await wait(s, s.ask ?? start(base, s))
  } else if (verdict !== undefined && !holds && now >= s.answeredAt + refreshMs && due && s.ask === undefined) {
    // An answer that lets reports through is refreshed every hour, behind them.
    start(base, s)
  }
  return decide(base, s)
}

/** Resolves once base has no ask in flight, such as an hourly refresh, or at that ask's
 * deadline, so the caller can hand the ask to its host with the report. Never rejects. */
export async function settled(base: string): Promise<void> {
  const s = states.get(base)
  if (s === undefined) return
  abandon(s)
  if (s.ask !== undefined) await wait(s, s.ask)
}

/** BatchCreate answered 404: the next report to base asks again and waits, even in a backoff. */
export function stale(base: string): void {
  state(base).stale = true
}

function state(base: string): State {
  let s = states.get(base)
  if (s === undefined) {
    s = {
      verdict: undefined,
      answeredAt: 0,
      recheckAt: 0,
      failures: 0,
      retryAt: 0,
      failure: undefined,
      stale: false,
      ask: undefined,
    }
    states.set(base, s)
  }
  return s
}

function start(base: string, s: State): Ask {
  s.stale = false
  const ask: Ask = { deadline: Date.now() + deadlineMs, done: Promise.resolve() }
  s.ask = ask
  ask.done = land(base, s, ask)
  return ask
}

async function land(base: string, s: State, ask: Ask): Promise<void> {
  try {
    const result = await call(base)
    // An ask abandoned at its deadline was counted as a failure, so its late result is ignored.
    if (s.ask !== ask) return
    if ('answer' in result) answered(s, result.answer)
    else fail(s, result.failure)
  } catch (err) {
    // No test reaches this: nothing after call() throws on a checked answer. It keeps waiters from ever rejecting.
    if (s.ask === ask) fail(s, err)
  } finally {
    if (s.ask === ask) s.ask = undefined
  }
}

async function call(base: string): Promise<Result> {
  let res: Response
  try {
    res = await fetch(`${base}${checkProcedure}?connect=v1&encoding=json&message=${request}`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    return { failure: err instanceof Error && err.cause ? err.cause : err }
  }
  if (!res.ok) {
    const { code, message } = await connectError(res)
    // A server older than CheckCompatibility answers 404, or unimplemented from a Connect handler.
    if (res.status === 404 || code === 'unimplemented') return { answer: 'no-check' }
    return { failure: `${res.status}: ${message}` }
  }
  try {
    const answer = packages(await res.json())
    if (answer !== undefined) return { answer }
  } catch {}
  return { failure: 'an answer without a packages list' }
}

function packages(body: unknown): Map<string, Package> | undefined {
  const list: unknown = (body as CheckCompatibilityResponseJson | null)?.packages
  if (!Array.isArray(list) || list.length === 0) return undefined
  const byName = new Map<string, Package>()
  for (const entry of list as unknown[]) {
    const { name, minor = 0, status, sunsetDate } = (entry ?? {}) as PackageJson
    if (
      typeof name !== 'string' ||
      !Number.isInteger(minor) ||
      (status !== undefined && typeof status !== 'string') ||
      (sunsetDate !== undefined && typeof sunsetDate !== 'string')
    ) {
      return undefined
    }
    if (!byName.has(name)) byName.set(name, { minor, status, sunsetDate })
  }
  return byName
}

function answered(s: State, answer: Answer): void {
  const now = Date.now()
  s.verdict = judge(answer)
  s.answeredAt = now
  s.recheckAt = now + jitter(recheckMs)
  s.failures = 0
  s.retryAt = 0
  s.failure = undefined
}

// Keeps any answer: a failed re-ask or refresh leaves reports to the one before it.
function fail(s: State, failure: unknown): void {
  s.failures++
  s.retryAt = Date.now() + jitter(Math.min(backoffMs * 2 ** (s.failures - 1), backoffCapMs))
  s.failure = failure
}

function abandon(s: State): void {
  if (s.ask !== undefined && Date.now() >= s.ask.deadline) giveUp(s, s.ask)
}

function giveUp(s: State, ask: Ask): void {
  if (s.ask !== ask) return
  s.ask = undefined
  fail(s, `no answer within ${deadlineMs} ms`)
}

// Waits for ask to land, or until its deadline. On Workers an ask another request started may
// never settle in this one, so the deadline is what ends the wait there.
async function wait(s: State, ask: Ask): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const landed = await Promise.race([
    ask.done.then(() => true),
    new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), ask.deadline - Date.now())
      // In Node the fetch keeps the process alive while the ask runs; the timer bounding the wait needn't.
      ;(timer as { unref?: () => void }).unref?.()
    }),
  ])
  clearTimeout(timer)
  if (!landed) giveUp(s, ask)
}

function decide(base: string, s: State): boolean {
  const verdict = s.verdict
  if (verdict === undefined) {
    warnOnce(
      `check:${base}`,
      `CheckCompatibility failed at ${base}, so reports are skipped until it answers`,
      s.failure,
    )
    return false
  }
  if ('hold' in verdict) {
    warnOnce(`hold:${verdict.hold}`, verdict.hold)
    return false
  }
  for (const { name, line } of verdict.deprecations) warnOnce(`deprecated:${name}`, line)
  return true
}

function judge(answer: Answer): Verdict {
  if (answer === 'no-check') {
    return hold(`this server doesn't answer CheckCompatibility, so it is older than ${sdk} ${sdkVersion} supports`, sdk)
  }
  const deprecations: { name: string; line: string }[] = []
  for (const [name, needed] of Object.entries(requiredMinors)) {
    const pkg = answer.get(name)
    if (pkg === undefined) {
      return hold(`this server doesn't serve ${name} yet, and ${sdk} ${sdkVersion} needs minor ${needed} or later`, sdk)
    }
    switch (pkg.status) {
      case 'PACKAGE_STATUS_SERVED':
      case 'PACKAGE_STATUS_DEPRECATED':
        if (pkg.minor < needed) {
          return hold(
            `this server serves ${name} minor ${pkg.minor}, and ${sdk} ${sdkVersion} needs minor ${needed} or later`,
            sdk,
          )
        }
        if (pkg.status === 'PACKAGE_STATUS_DEPRECATED') {
          const line = pkg.sunsetDate
            ? `pug releases from ${pkg.sunsetDate} may stop serving ${name}; upgrade ${sdk}.`
            : `this server has deprecated ${name}; upgrade ${sdk}.`
          deprecations.push({ name, line: `${line} ${compat}${name}` })
        }
        break
      case 'PACKAGE_STATUS_DISABLED':
        return hold(`this server has ${name} turned off`, name)
      case 'PACKAGE_STATUS_REMOVED':
        return hold(`this server no longer serves ${name}; upgrade ${sdk} past ${sdkVersion}`, name)
      default:
        return hold(`this server marks ${name} with a status ${sdk} ${sdkVersion} doesn't know; upgrade ${sdk}`, name)
    }
  }
  return { deprecations }
}

// A skipped report's line: the facts, and the compat.pugs.dev section that explains them.
function hold(facts: string, anchor: string): Verdict {
  return { hold: `skipping reports: ${facts}. ${compat}${anchor}` }
}

function jitter(ms: number): number {
  return Math.round(ms * (0.8 + 0.4 * Math.random()))
}
