import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkProcedure, requiredMinors, sdkVersion } from './protocol.generated.js'

type Gate = typeof import('./gate.js')

const base = 'https://pug.example'
const fetchMock = vi.fn<typeof fetch>()

// A fresh gate and a fresh warnOnce, as in a new isolate. With constants, the gate is built
// against the contract's example release, sdk-crawlers 0.2.0 needing sdk.events.v1 minor 4, so
// its lines read exactly as the contract writes them, whatever this release's version is.
async function load(constants?: { sdkVersion: string; requiredMinors: Record<string, number> }): Promise<Gate> {
  vi.resetModules()
  if (constants) vi.doMock('./protocol.generated.js', () => ({ checkProcedure, ...constants }))
  return import('./gate.js')
}
const contract = { sdkVersion: '0.2.0', requiredMinors: { 'sdk.events.v1': 4 } }

const lines = () => vi.mocked(console.warn).mock.calls.map(call => String(call[0]))
const failure = (detail: string) =>
  `@pug-sh/crawlers: CheckCompatibility failed at ${base}, so reports are skipped until it answers (${detail})`

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })
// An answer as pug's protojson writes it: a zero minor and the zero status are left out.
const answer = (...packages: unknown[]) => json({ packages, serverVersion: '0.0.72' })
const events = (status: string | undefined, minor: number | undefined, extra: object = {}) => ({
  name: 'sdk.events.v1',
  minor,
  status,
  ...extra,
})
const served = () => answer(events('PACKAGE_STATUS_SERVED', requiredMinors['sdk.events.v1']))
const notFound = () => new Response('404 page not found', { status: 404, statusText: 'Not Found' })
const down = () => new Response('upstream down', { status: 503, statusText: 'Service Unavailable' })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

// A report's decision, readable before it resolves.
function report(gate: Gate, at = base) {
  const decision: { send?: boolean } = {}
  const done = gate.ready(at).then(send => {
    decision.send = send
  })
  return { decision, done }
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-12T00:00:00Z') })
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.doUnmock('./protocol.generated.js')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('the CheckCompatibility gate', () => {
  const toSdk = 'https://compat.pugs.dev/#sdk-crawlers'
  const toPackage = 'https://compat.pugs.dev/#sdk.events.v1'
  const behind = `@pug-sh/crawlers: skipping reports: this server serves sdk.events.v1 minor 3, and sdk-crawlers 0.2.0 needs minor 4 or later. ${toSdk}`
  const noCheck = `@pug-sh/crawlers: skipping reports: this server doesn't answer CheckCompatibility, so it is older than sdk-crawlers 0.2.0 supports. ${toSdk}`
  const removed = `@pug-sh/crawlers: skipping reports: this server no longer serves sdk.events.v1; upgrade sdk-crawlers past 0.2.0. ${toPackage}`
  const unknown = `@pug-sh/crawlers: skipping reports: this server marks sdk.events.v1 with a status sdk-crawlers 0.2.0 doesn't know; upgrade sdk-crawlers. ${toPackage}`

  it.each([
    ['served at the needed minor', () => answer(events('PACKAGE_STATUS_SERVED', 4)), true, []],
    ['served above it', () => answer(events('PACKAGE_STATUS_SERVED', 5)), true, []],
    [
      'deprecated with a sunset date',
      () => answer(events('PACKAGE_STATUS_DEPRECATED', 4, { sunsetDate: '2027-06-01' })),
      true,
      [
        `@pug-sh/crawlers: pug releases from 2027-06-01 may stop serving sdk.events.v1; upgrade sdk-crawlers. ${toPackage}`,
      ],
    ],
    [
      'deprecated with none',
      () => answer(events('PACKAGE_STATUS_DEPRECATED', 4)),
      true,
      [`@pug-sh/crawlers: this server has deprecated sdk.events.v1; upgrade sdk-crawlers. ${toPackage}`],
    ],
    ['served below it', () => answer(events('PACKAGE_STATUS_SERVED', 3)), false, [behind]],
    [
      'deprecated below it',
      () => answer(events('PACKAGE_STATUS_DEPRECATED', 3, { sunsetDate: '2027-06-01' })),
      false,
      [behind],
    ],
    [
      'a package it does not list',
      () => answer({ name: 'sdk.profiles.v1', minor: 9, status: 'PACKAGE_STATUS_SERVED' }),
      false,
      [
        `@pug-sh/crawlers: skipping reports: this server doesn't serve sdk.events.v1 yet, and sdk-crawlers 0.2.0 needs minor 4 or later. ${toSdk}`,
      ],
    ],
    [
      'disabled',
      () => answer(events('PACKAGE_STATUS_DISABLED', 4)),
      false,
      [`@pug-sh/crawlers: skipping reports: this server has sdk.events.v1 turned off. ${toPackage}`],
    ],
    ['removed', () => answer(events('PACKAGE_STATUS_REMOVED', 4)), false, [removed]],
    [
      'PACKAGE_STATUS_UNSPECIFIED at minor 99',
      () => answer(events('PACKAGE_STATUS_UNSPECIFIED', 99)),
      false,
      [unknown],
    ],
    ['no status at minor 99', () => answer(events(undefined, 99)), false, [unknown]],
    ['a status added later at minor 99', () => answer(events('PACKAGE_STATUS_PAUSED', 99)), false, [unknown]],
    ['a 404', notFound, false, [noCheck]],
    [
      'a 501 whose body says unimplemented',
      () => json({ code: 'unimplemented', message: 'not served' }, { status: 501, statusText: 'Not Implemented' }),
      false,
      [noCheck],
    ],
    [
      'a package listed twice, removed first',
      () => answer(events('PACKAGE_STATUS_REMOVED', 4), events('PACKAGE_STATUS_SERVED', 4)),
      false,
      [removed],
    ],
    [
      'a package listed twice, served first',
      () => answer(events('PACKAGE_STATUS_SERVED', 4), events('PACKAGE_STATUS_REMOVED', 4)),
      true,
      [],
    ],
  ])('decides %s', async (_, respond, send, expected) => {
    const gate = await load(contract)
    fetchMock.mockImplementation(async () => respond())
    for (let i = 0; i < 3; i++) expect(await gate.ready(base)).toBe(send)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(lines()).toEqual(expected)
  })

  it('asks with a keyless JSON GET', async () => {
    const gate = await load()
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    fetchMock.mockImplementation(async () => served())
    expect(await gate.ready(base)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    const prefix = `${base}${checkProcedure}?connect=v1&encoding=json&message=`
    expect(String(url).startsWith(prefix)).toBe(true)
    expect(JSON.parse(decodeURIComponent(String(url).slice(prefix.length)))).toEqual({
      sdk: 'sdk-crawlers',
      sdkVersion,
      requiredMinors,
    })
    expect(init).toEqual({ signal: expect.any(AbortSignal) })
    expect(timeout).toHaveBeenCalledWith(2000)
  })

  it.each([
    ['a 429', () => json({ code: 'resource_exhausted', message: 'slow down' }, { status: 429 }), '429: slow down'],
    ['a 503', down, '503: Service Unavailable'],
    [
      'a network error',
      () => Promise.reject(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })),
      'Error: connect ECONNREFUSED',
    ],
    [
      'a timeout',
      () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      'TimeoutError: The operation was aborted due to timeout',
    ],
    [
      'a redirect',
      () =>
        new Response(null, { status: 302, statusText: 'Found', headers: { location: 'https://elsewhere.example/' } }),
      '302: Found',
    ],
    ['a 2xx that is not JSON', () => new Response('<html>ok</html>'), 'an answer without a packages list'],
    ['an empty object', () => json({}), 'an answer without a packages list'],
    ['packages that are not a list', () => json({ packages: {} }), 'an answer without a packages list'],
    ['an empty packages list', () => json({ packages: [] }), 'an answer without a packages list'],
    [
      'a minor as a string',
      () => answer(events('PACKAGE_STATUS_SERVED', '3' as never)),
      'an answer without a packages list',
    ],
    [
      'an entry with no name',
      () => answer({ minor: 1, status: 'PACKAGE_STATUS_SERVED' }),
      'an answer without a packages list',
    ],
  ])('counts %s as a failure, never as an older server', async (_, respond, detail) => {
    const gate = await load()
    fetchMock.mockImplementationOnce(async () => respond())
    expect(await gate.ready(base)).toBe(false)
    expect(lines()).toEqual([failure(detail)])
    // A failure is retried after its 5 s backoff. An older server would wait five minutes.
    await vi.advanceTimersByTimeAsync(4999)
    expect(await gate.ready(base)).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    fetchMock.mockImplementationOnce(async () => served())
    expect(await gate.ready(base)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('shares one ask', async () => {
    const gate = await load()
    const reply = deferred<Response>()
    fetchMock.mockReturnValue(reply.promise)
    const reports = Promise.all(Array.from({ length: 10 }, () => gate.ready(base)))
    reply.resolve(served())
    expect(await reports).toEqual(Array(10).fill(true))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  describe('backs off after failures', () => {
    it('for 5 s, doubling to 300 s', async () => {
      const gate = await load()
      fetchMock.mockImplementation(async () => down())
      expect(await gate.ready(base)).toBe(false)
      const waits = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]
      for (const [i, wait] of waits.entries()) {
        await vi.advanceTimersByTimeAsync(wait - 1)
        expect(await gate.ready(base)).toBe(false)
        expect(fetchMock).toHaveBeenCalledTimes(i + 1)
        await vi.advanceTimersByTimeAsync(1)
        expect(await gate.ready(base)).toBe(false)
        expect(fetchMock).toHaveBeenCalledTimes(i + 2)
      }
    })

    it.each([
      [0, 4000],
      [0.999, 5998],
    ])('by 20%% either way: at random %s the first wait is %i ms', async (random, wait) => {
      vi.mocked(Math.random).mockReturnValue(random)
      const gate = await load()
      fetchMock.mockImplementation(async () => down())
      expect(await gate.ready(base)).toBe(false)
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(await gate.ready(base)).toBe(false)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await gate.ready(base)).toBe(false)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('starting over after an answer', async () => {
      const gate = await load()
      fetchMock.mockImplementationOnce(async () => down())
      fetchMock.mockImplementationOnce(async () => down())
      fetchMock.mockImplementationOnce(async () => served())
      expect(await gate.ready(base)).toBe(false)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await gate.ready(base)).toBe(false)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await gate.ready(base)).toBe(true)
      // The hourly refresh fails: its backoff is 5 s again, not the 20 s a third failure in a row gets.
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      fetchMock.mockImplementationOnce(async () => down())
      expect(await gate.ready(base)).toBe(true)
      await gate.settled(base)
      expect(fetchMock).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(await gate.ready(base)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(1)
      fetchMock.mockImplementationOnce(async () => served())
      expect(await gate.ready(base)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(5)
    })
  })

  it.each([
    ['a hold', () => answer(events('PACKAGE_STATUS_SERVED', 0))],
    ['a no-check answer', notFound],
  ])('re-asks %s after five minutes, and waits for the answer', async (_, first) => {
    const gate = await load()
    fetchMock.mockImplementationOnce(async () => first())
    expect(await gate.ready(base)).toBe(false)
    await vi.advanceTimersByTimeAsync(299_999)
    expect(await gate.ready(base)).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    const reply = deferred<Response>()
    fetchMock.mockReturnValueOnce(reply.promise)
    const { decision, done } = report(gate)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(decision.send).toBeUndefined()
    reply.resolve(served())
    await done
    expect(decision.send).toBe(true)
  })

  describe('refreshes in the background after an hour', () => {
    it('sending on the answer it has while the refresh runs', async () => {
      const gate = await load()
      fetchMock.mockImplementationOnce(async () => served())
      expect(await gate.ready(base)).toBe(true)
      await vi.advanceTimersByTimeAsync(59 * 60_000)
      expect(await gate.ready(base)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      const reply = deferred<Response>()
      fetchMock.mockReturnValueOnce(reply.promise)
      expect(await gate.ready(base)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      // settled() is what a report hands its host, so the refresh isn't cut off with the request.
      let settled = false
      const settling = gate.settled(base).then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
      reply.resolve(answer(events('PACKAGE_STATUS_REMOVED', 1)))
      await settling
      expect(settled).toBe(true)
      expect(await gate.ready(base)).toBe(false)
    })

    it('keeping the answer when the refresh fails, and refreshing again after the backoff', async () => {
      const gate = await load()
      fetchMock.mockImplementationOnce(async () => served())
      expect(await gate.ready(base)).toBe(true)
      await vi.advanceTimersByTimeAsync(61 * 60_000)
      fetchMock.mockImplementationOnce(async () => down())
      expect(await gate.ready(base)).toBe(true)
      await gate.settled(base)
      expect(await gate.ready(base)).toBe(true)
      expect(lines()).toEqual([])
      await vi.advanceTimersByTimeAsync(4_999)
      expect(await gate.ready(base)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      fetchMock.mockImplementationOnce(async () => served())
      expect(await gate.ready(base)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })
  })

  it('re-asks after stale, even in a backoff', async () => {
    const gate = await load()
    fetchMock.mockImplementationOnce(async () => served())
    expect(await gate.ready(base)).toBe(true)

    // BatchCreate answered 404: the next report asks first, and waits for the answer.
    gate.stale(base)
    const reply = deferred<Response>()
    fetchMock.mockReturnValueOnce(reply.promise)
    const { decision, done } = report(gate)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(decision.send).toBeUndefined()
    reply.resolve(served())
    await done
    expect(decision.send).toBe(true)

    // A failed re-ask keeps the answer.
    gate.stale(base)
    fetchMock.mockImplementationOnce(async () => down())
    expect(await gate.ready(base)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // Its backoff runs, and a re-ask still goes.
    gate.stale(base)
    fetchMock.mockImplementationOnce(async () => answer(events('PACKAGE_STATUS_REMOVED', 1)))
    expect(await gate.ready(base)).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('keeps one answer per endpoint', async () => {
    const gate = await load()
    const old = 'https://old.example'
    fetchMock.mockImplementation(async url => (String(url).startsWith(old) ? notFound() : served()))
    expect(await gate.ready(old)).toBe(false)
    expect(await gate.ready(base)).toBe(true)
    expect(await gate.ready(old)).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  describe('gives up on an abandoned ask', () => {
    it('at its deadline, counting it as a failure and ignoring its late answer', async () => {
      const gate = await load()
      const first = deferred<Response>()
      fetchMock.mockReturnValueOnce(first.promise)
      const { decision, done } = report(gate)
      await vi.advanceTimersByTimeAsync(3_999)
      expect(decision.send).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      await done
      expect(decision.send).toBe(false)
      expect(lines()).toEqual([failure('no answer within 4000 ms')])

      await vi.advanceTimersByTimeAsync(4_999)
      expect(await gate.ready(base)).toBe(false)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      fetchMock.mockImplementationOnce(async () => served())
      expect(await gate.ready(base)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(2)

      first.resolve(answer(events('PACKAGE_STATUS_REMOVED', 1)))
      await vi.advanceTimersByTimeAsync(0)
      expect(await gate.ready(base)).toBe(true)
    })

    it('settling at the deadline of a refresh nobody waits for', async () => {
      const gate = await load()
      fetchMock.mockImplementationOnce(async () => served())
      expect(await gate.ready(base)).toBe(true)
      await vi.advanceTimersByTimeAsync(61 * 60_000)
      fetchMock.mockReturnValueOnce(deferred<Response>().promise)
      expect(await gate.ready(base)).toBe(true)
      let settled = false
      const settling = gate.settled(base).then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(3_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await settling
      expect(settled).toBe(true)
      // The refresh failed, so the answer stands and the next one waits out the backoff.
      expect(await gate.ready(base)).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('warns once per isolate', () => {
    it('for any number of reports skipped for one reason', async () => {
      const gate = await load(contract)
      fetchMock.mockImplementation(async () => notFound())
      for (let i = 0; i < 20; i++) expect(await gate.ready(base)).toBe(false)
      expect(lines()).toEqual([noCheck])
    })

    it('and again when the reason changes', async () => {
      const gate = await load(contract)
      fetchMock.mockImplementationOnce(async () => answer(events('PACKAGE_STATUS_SERVED', 3)))
      fetchMock.mockImplementation(async () => answer(events('PACKAGE_STATUS_REMOVED', 4)))
      expect(await gate.ready(base)).toBe(false)
      await vi.advanceTimersByTimeAsync(300_000)
      expect(await gate.ready(base)).toBe(false)
      await vi.advanceTimersByTimeAsync(300_000)
      expect(await gate.ready(base)).toBe(false)
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(lines()).toEqual([behind, removed])
    })
  })

  it.each([
    [
      'a fetch that throws synchronously',
      () => {
        throw new TypeError('fetch is not a function')
      },
      'TypeError: fetch is not a function',
    ],
    [
      'a body whose json() throws',
      () =>
        ({
          ok: true,
          status: 200,
          json: () => {
            throw new Error('boom')
          },
        }) as unknown as Promise<Response>,
      'an answer without a packages list',
    ],
  ])('never rejects on %s', async (_, respond, detail) => {
    const gate = await load()
    fetchMock.mockImplementationOnce(respond as typeof fetch)
    await expect(gate.ready(base)).resolves.toBe(false)
    await expect(gate.settled(base)).resolves.toBeUndefined()
    expect(lines()).toEqual([failure(detail)])
    await vi.advanceTimersByTimeAsync(5_000)
    fetchMock.mockImplementationOnce(async () => served())
    await expect(gate.ready(base)).resolves.toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
