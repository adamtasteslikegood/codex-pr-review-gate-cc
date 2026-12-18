import { expect, test } from 'claude-code/testing'
import type { MockClock, TestBody } from 'claude-code/testing'
import type { HttpInit, HttpResponse } from 'claude-code'

import { newRecord } from '../hooks/lifecycle'
import { isKeptBy, isOwnedElsewhere, isStoodDownBy, setSession } from '../hooks/round'
import { beatLease, claimLease, forgetLeases, forgetOptIns, ledgerCall, readLease, recordKey, releaseLease, saveRecord, StaleRecord, updateRecord } from '../hooks/store'
import type { LifecycleRecord } from '../types'
import { PRINCIPALS } from './contract'
import { bodyText, fakeRelay, HEADERS_OF } from './relay-fake'
import type { FakeRelay } from './relay-fake'
import { createPr, done, P1, review, TRAILER, turn, world } from './world'
import type { World } from './world'

// #29 Part B, Task 8 (R100, R105): the driver holds the relay's lease. It beats every 60 s and at each action boundary (an agent
// turn, a spawn, a gh write), answers "is it mine" from its kept lease, and stands down when it lost it. A person's session takes
// the lease within one principal; a headless one only claims. The flows run the mod itself, its fetches answered by the fake relay.

const URL_ = 'https://relay.example.org'
const SHARED = JSON.stringify({ sharedStore: { url: URL_, aud: 'aud-tag' } })
const SLUG = 'me/repo'
const OBJECT = `${SLUG}@feat/x`
const PATH = `/v1/${SLUG}/branch/feat%2Fx`
/** The object of PR 1, where the record is once its PR is open (R103). */
const PR_OBJECT = `${SLUG}#1`
const PR_PATH = `/v1/${SLUG}/1`
const KEY = recordKey('/repo', 'feat/x')
const OWNER = `${KEY}:owner`
const { ADAM, CODEX } = PRINCIPALS
const BEA = 'bea@example.org'
const SECRET_2 = 'session-2-secret-of-at-least-32-characters'

type Dispatch = Parameters<TestBody>[0]
type Fetch = (url: string, init?: HttpInit) => Promise<HttpResponse>
/** One call the relay answered: its op, the object it went to (`@` the branch's, `#` a PR's), its answer, when, and what it carried. */
type Seen = { op: string; at: string; status: number; when: number; secret?: string; text?: string }
type Relayed = {
  w: World
  fake: FakeRelay
  seen: Seen[]
  env: Record<string, string>
  after: { fn?: (one: Seen) => Promise<void> }
  /** Session 2's take of the branch object's lease, as Adam: straight to the relay's route, as another checkout's mod sends it. */
  takeAs2: () => Promise<number>
}

const asPerson = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 120 } }
const say = ($: Dispatch, args: string) => $.command.run({ command: 'pr-gate', args, ...asPerson } as never) as Promise<{ text: string }>

/**
 * A repo whose base opts in, Adam's token in the environment (`env` changes it mid-test), and the relay tapped: `seen` records each
 * answer to the mod, and `after.fn` runs right after one, before the mod reads it.
 */
function relayed(on: Parameters<typeof world>[0], isShared = true): Relayed {
  forgetOptIns()
  forgetLeases()
  const w = world(on)
  if (isShared) w.git.roster = SHARED
  const clock = w.clock as unknown as MockClock
  const fake = fakeRelay(on, {
    clock,
    people: { 'adam-token': ADAM, 'bea-token': BEA },
    grants: { [SLUG]: { [ADAM]: 'operate', [CODEX]: 'operate', [BEA]: 'operate' } },
  })
  const env: Record<string, string> = { PR_GATE_RELAY_TOKEN: 'adam-token', PR_GATE_RELAY_URL: URL_ }
  on('env.get', (_$, e) => ({ value: env[e.name] }))
  const seen: Seen[] = []
  const after: Relayed['after'] = {}
  const real: Fetch = fake.fetch
  reals.set(fake, real)
  fake.fetch = async (url, init) => {
    const answer = await real(url, init)
    const body = JSON.parse(bodyText(init) ?? '{}') as { op?: string; secret?: string; text?: string }
    const one: Seen = {
      op: body.op ?? '',
      at: url.includes('/branch/') ? '@' : '#',
      status: answer.status,
      when: clock.now(),
      ...(body.secret === undefined ? {} : { secret: body.secret }),
      ...(body.text === undefined ? {} : { text: body.text }),
    }
    seen.push(one)
    await after.fn?.(one)
    return answer
  }
  const headers = { ...HEADERS_OF.ADAM, 'content-type': 'application/json' }
  const takeAs2 = async (): Promise<number> =>
    (await real(`${URL_}${PATH}`, { method: 'POST', headers, body: JSON.stringify({ op: 'take', holder: 'session-2', secret: SECRET_2 }) })).status
  return { w, fake, seen, env, after, takeAs2 }
}

const reals = new WeakMap<FakeRelay, Fetch>()
const realOf = (fake: FakeRelay): Fetch => reals.get(fake) as Fetch
/** One call as Adam (the fake's admin) straight to the relay's route, from no checkout's mod: its status. */
const asAdam = async (fake: FakeRelay, path: string, body: Record<string, unknown>): Promise<number> =>
  (await realOf(fake)(`${URL_}${path}`, { method: 'POST', headers: { ...HEADERS_OF.ADAM, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status
/** An admin's `breakLease` of the lease on the object at `path`: the branch's, unless a test names the PR's. */
const breakLease = (fake: FakeRelay, path = PATH): Promise<number> => asAdam(fake, path, { op: 'breakLease' })

/** The lease secret a session of this checkout sends. */
const secretOf = (w: World, sessionId = 'session-1'): string | undefined => w.store.get(`relay-secret:${sessionId}`) as string | undefined
const opsOf = (seen: Seen[]): string[] => seen.map(one => `${one.op}${one.at}`)

for (const scope of ['pre', 'post']) {
  for (const lost of [true, false]) {
    test(`pane ${scope} sends an instruction only after shared waiver confirmation (lost commit response: ${lost})`, async ($, on) => {
      const { w, fake, seen } = relayed(on)
      await $.tool.call(createPr)
      if (scope === 'post') {
        await done($, turn(review('r1-review', 'PASS')))
        await $.tool.call(createPr)
      }
      await w.clock.advance(1000)
      const ui = await $.ui.mount({
        plugin: 'pr-lifecycle', surface: 'terminal', component: 'Pane', requestId: 'pr-lifecycle',
        props: { title: 'PR lifecycle', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { top: 0, bodyRows: 40, rows: 40 } as never, view: {} as never },
      })
      const prompts = w.prompts.length
      const before = seen.length
      const inner = fake.fetch
      let attempted = false
      fake.fetch = async (to, init) => {
        if (JSON.parse(bodyText(init) ?? '{}').op === 'commit') {
          attempted = true
          if (lost) throw new Error('no commit response')
        }
        return inner(to, init)
      }
      await ui.press({ key: `waive-${scope}` })
      await ui.input({ key: 'reason', text: 'checked' })
      expect(seen.slice(before).some(one => one.op === 'beat' && one.status === 200)).toBe(true)
      expect(attempted).toBe(true)
      expect((w.stored(KEY) as LifecycleRecord).waivers).toHaveLength(1)
      const remote = fake.objects.get(scope === 'pre' ? OBJECT : PR_OBJECT)?.record as LifecycleRecord
      expect(remote.waivers).toHaveLength(lost ? 0 : 1)
      if (lost) {
        expect(w.stored(`${KEY}:relay-pending`)).toBe(true)
        expect(w.toasts.at(-1)).toContain('pending relay confirmation')
        expect(w.run?.status).toBe('stopped')
        expect(w.run?.message).toContain('pending relay confirmation')
        expect(seen.slice(before).some(one => one.op === 'log' && one.text?.includes(`/pr-gate waive ${scope}`))).toBe(false)
      } else {
        expect(w.toasts.at(-1)).toContain(`waived ${scope}-PR`)
        expect(w.run?.status).toBe('waived')
      }
      await w.clock.advance(2000)
      expect(w.prompts.slice(prompts)).toHaveLength(lost ? 0 : 1)
      await ui.unmount()
    })
  }
}

test('pane post requires the exact R120 receipt, not just an advanced mirror revision', async ($, on) => {
  const { w, fake } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  await $.tool.call(createPr)
  await w.clock.advance(1000)
  const before = w.prompts.length
  const rev = (w.stored(KEY) as LifecycleRecord).relayRev
  const ui = await $.ui.mount({
    plugin: 'pr-lifecycle', surface: 'terminal', component: 'Pane', requestId: 'pr-lifecycle',
    props: { title: 'PR lifecycle', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { top: 0, bodyRows: 40, rows: 40 } as never, view: {} as never },
  })
  w.afterSet = async key => {
    if (key !== `${KEY}:relay-post`) return
    w.afterSet = undefined
    const receipt = w.stored(key) as { posts: string[] }
    w.store.set(key, { ...receipt, posts: receipt.posts.map(id => JSON.stringify([...JSON.parse(id).slice(0, -1), 2])) })
  }
  await ui.press({ key: 'waive-post' })
  await ui.input({ key: 'reason', text: 'checked' })
  expect(w.afterSet).toBeUndefined()
  expect((w.stored(KEY) as LifecycleRecord).relayRev).toBeGreaterThan(rev ?? Infinity)
  expect(fake.objects.get(PR_OBJECT)?.record).toMatchObject({ waivers: [{ scope: 'post', by: 'pane', prAtIssue: 1 }] })
  expect(w.toasts.at(-1)).toContain('pending relay confirmation')
  expect(w.run?.status).toBe('stopped')
  await w.clock.advance(2000)
  expect(w.prompts).toHaveLength(before)
  await ui.unmount()
})

test('the relay holder beats every 60 s, and its ownership checks make no network read while the lease holds', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await $.tool.call(createPr)
  // The pre-PR review's result: the result itself and the controller after it check ownership (#13), from the kept lease.
  const from = seen.length
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  const during = seen.slice(from)
  // Each read is a transaction's load, followed by its commit: no ownership check went to the relay.
  expect(during.filter(one => one.op === 'read')).toHaveLength(during.filter(one => one.op === 'commit').length)
  for (const [i, one] of during.entries()) if (one.op === 'read') expect(during[i + 1]?.op).toBe('commit')
  expect(w.prompts.at(-1)).toContain('R1-1')
  // While the fix runs, the ticker beats the lease once a minute, never at the local 30 s, and reads nothing.
  const quiet = seen.length
  await w.clock.advance(185_000)
  const beats = seen.slice(quiet).filter(one => one.op === 'beat')
  expect(beats.length).toBeGreaterThanOrEqual(3)
  expect(beats.every(one => one.status === 200)).toBe(true)
  for (let i = 1; i < beats.length; i += 1) expect((beats[i]?.when ?? 0) - (beats[i - 1]?.when ?? 0)).toBe(60_000)
  expect(seen.slice(quiet).filter(one => one.op === 'read')).toEqual([])
  expect(fake.objects.get(OBJECT)?.lease?.holder).toBe('session-1')
})

test('a take right after the old driver\'s beat: the old driver\'s next commit gets 423, it stands down, and nothing is dispatched', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen, after, takeAs2 } = relayed(on)
  await $.tool.call(createPr)
  const spawned = w.spawned.length
  const prompts = w.prompts.length
  // Session 2 (Adam's too, at the keyboard) takes the lease the moment the ticker's beat lands.
  let took: number | undefined
  after.fn = async one => {
    if (one.op !== 'beat' || one.status !== 200 || took !== undefined) return
    took = await takeAs2()
  }
  await w.clock.advance(61_000)
  after.fn = undefined
  expect(took).toBe(200)
  const from = seen.length
  // The review's result: the old driver's next step on the record is its change, under a lease that is no longer its own.
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  const mine = seen.slice(from).filter(one => one.secret === undefined || one.secret === secretOf(w))
  expect(mine.find(one => one.op === 'commit')?.status).toBe(423)
  expect(mine.filter(one => one.op === 'commit' && one.status === 200)).toEqual([])
  // It stood down: no run, no prompt to its agent, no sub-agent; the lease is session 2's.
  expect(w.run).toBeNull()
  expect(w.prompts).toHaveLength(prompts)
  expect(w.spawned).toHaveLength(spawned)
  expect(fake.objects.get(OBJECT)?.lease?.holder).toBe('session-2')
  const lines = fake.objects.get(OBJECT)?.log.lines.map(one => one.text) ?? []
  expect(lines.filter(one => one.includes('stood down') && one.includes(`of ${ADAM} holds this lifecycle until`))).toHaveLength(1)
})

test('a take between the driver\'s change and its next boundary: that beat is lost (409), and nothing is dispatched', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, seen, after, takeAs2 } = relayed(on)
  await $.tool.call(createPr)
  const prompts = w.prompts.length
  // Session 2 takes the lease right after the round's result is committed, before the fix prompt's boundary.
  let took: number | undefined
  let at = 0
  after.fn = async one => {
    if (one.op !== 'commit' || one.status !== 200 || took !== undefined) return
    took = await takeAs2()
    at = seen.length
  }
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  after.fn = undefined
  expect(took).toBe(200)
  // The relay answers a beat of a lease that is not this checkout's 409 (the contract pins it); the boundary is false.
  expect(seen.slice(at).find(one => one.op === 'beat')?.status).toBe(409)
  expect(w.prompts).toHaveLength(prompts)
  expect(w.run).toBeNull()
})

test('an admin\'s breakLease right after the old driver\'s beat: its next boundary beat is lost (409), it stands down, and nothing is dispatched (#50)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen, after } = relayed(on)
  await $.tool.call(createPr)
  const spawned = w.spawned.length
  const prompts = w.prompts.length
  // Adam breaks the lease the moment the ticker's beat lands: the old driver's kept lease still says "mine" for two minutes.
  let broke: number | undefined
  after.fn = async one => {
    if (one.op !== 'beat' || one.status !== 200 || broke !== undefined) return
    broke = await breakLease(fake)
  }
  await w.clock.advance(61_000)
  after.fn = undefined
  expect(broke).toBe(200)
  expect(fake.objects.get(OBJECT)?.lease).toBeNull()
  const from = seen.length
  // The review's result, before the old driver's next beat. Nobody holds the lease, so the relay takes its change at the revision it
  // read; the fix prompt is a boundary, and its beat is refused: the kept lease alone never dispatches (spec §4).
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  expect(seen.slice(from).map(one => `${one.op}${one.at} ${one.status}`)).toEqual(['read@ 200', 'commit@ 200', 'beat@ 409', 'log@ 200'])
  expect(w.run).toBeNull()
  expect(w.prompts).toHaveLength(prompts)
  expect(w.spawned).toHaveLength(spawned)
  expect(seen.at(-1)?.text).toContain('stood down')
  // It stays stood down: no later beat, and it never claims the broken lease back.
  const stood = seen.length
  await w.clock.advance(125_000)
  expect(seen).toHaveLength(stood)
  expect(fake.objects.get(OBJECT)?.lease).toBeNull()
  expect(w.prompts).toHaveLength(prompts)
  expect(w.spawned).toHaveLength(spawned)
})

test('an admin\'s breakLease while a step runs: the ticker\'s next beat is lost (409), and the old driver stands down without claiming it back (#50)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  expect(w.run?.status).toBe('running')
  const prompts = w.prompts.length
  const spawned = w.spawned.length
  expect(await breakLease(fake)).toBe(200)
  const from = seen.length
  await w.clock.advance(125_000)
  expect(seen.slice(from).map(one => `${one.op}${one.at} ${one.status}`)).toEqual(['beat@ 409', 'log@ 200'])
  expect(w.run).toBeNull()
  expect(w.prompts).toHaveLength(prompts)
  expect(w.spawned).toHaveLength(spawned)
  expect(fake.objects.get(OBJECT)?.lease).toBeNull()
})

/** A pre-PR review blocked on R1-1, then resumed by the person: the fix prompt waits in the run's outbox for the ticker (R63). */
async function toOutbox($: Dispatch): Promise<void> {
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  await done($, turn('Tried.'))
  await done($, turn('Tried.'))
  await say($, 'resume')
}

const roster = (extra: Record<string, unknown>): string => JSON.stringify({ sharedStore: { url: URL_, aud: 'aud-tag' }, checks: [], ...extra })
const triaged = (step: string) => turn(`ok\n${TRAILER}\n${JSON.stringify({ step, dispositions: [] })}`)

/**
 * A post-PR review blocked on a reviewer's P1 the agent left unanswered twice, then resumed by the person: the triage prompt waits
 * in the run's outbox for the ticker (R37). The record is on PR 1's object.
 */
async function toPostOutbox($: Dispatch, w: World): Promise<void> {
  w.git.roster = roster({ reviewers: ['claude[bot]'] })
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  await $.tool.call(createPr)
  const head = w.gh.prHead
  const at = '1970-01-01T00:01:00Z'
  w.gh.comments = [{ id: 11, user: { login: 'claude[bot]' }, body: '**P1** SQL injection', path: 'src/app.ts', line: 4, commit_id: head, original_commit_id: head, created_at: at, html_url: 'u11' }]
  w.gh.reviews = [{ id: 5, user: { login: 'claude[bot]' }, body: '', state: 'COMMENTED', commit_id: head, submitted_at: at }]
  await w.clock.advance(30_000)
  await done($, triaged('r2-triage'))
  await w.clock.advance(1000)
  await done($, triaged('r2-triage'))
  await say($, 'resume')
}

test('a take while the ticker\'s beat is on its way: the next tick stands the driver down, and the triage prompt its outbox held is not sent (#50, R114)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen, after } = relayed(on)
  const clock = w.clock as unknown as MockClock
  await toPostOutbox($, w)
  expect(w.run?.phase).toBe('triage')
  expect(w.run?.outbox).toContain('resumed on the same head')
  const prompts = w.prompts.length
  const from = seen.length
  // The first tick's beat is acknowledged (200); session 2 takes the lease while that answer is still on its way to session 1.
  let took: number | undefined
  after.fn = async one => {
    if (one.op !== 'beat' || took !== undefined) return
    took = await asAdam(fake, PR_PATH, { op: 'take', holder: 'session-2', secret: SECRET_2 })
    await clock.sleep(1500)
  }
  await w.clock.advance(5000)
  after.fn = undefined
  expect(took).toBe(200)
  // The second tick's beat is refused and stands session 1 down. The first tick then goes on with the run it read before: it has no
  // run left to cross a boundary for, and sends nothing.
  expect(seen.slice(from).map(one => `${one.op}${one.at} ${one.status}`)).toEqual(['beat# 200', 'beat# 409', 'log# 200'])
  expect(w.run).toBeNull()
  expect(w.prompts).toHaveLength(prompts)
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe('session-2')
})

test('a boundary lost while asking reviewers again ends the pass: no other reviewer is asked, and nothing is logged or saved as asked (#50, R114)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  // GitHub gives no push time, and two requestReview reviewers each left a comment that may predate the head (#24): both are asked again.
  const iso = (s: number): string => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  w.git.roster = roster({ reviewers: ['alice', 'bob'], requestReview: ['alice', 'bob'] })
  w.gh.isActivityBroken = true
  w.gh.commitDate = iso(10)
  w.gh.issueComments = [120, 130].map((s, n) => ({ id: 31 + n, user: { login: ['alice', 'bob'][n] }, body: '', created_at: iso(s), html_url: `c${31 + n}` }))
  // Adam breaks the lease just before the first request's boundary: at the record read that follows the head commit's date.
  let broke: number | undefined
  w.beforeRead = async key => {
    if (key !== KEY || broke !== undefined || !w.gh.calls.some(one => one.includes('/commits/'))) return
    broke = await breakLease(fake, PR_PATH)
  }
  await w.clock.advance(599_000)
  w.gh.hasPr = true
  await say($, '')
  expect(w.run?.phase).toBe('collect')
  const from = seen.length
  await w.clock.advance(60_000)
  w.beforeRead = undefined
  expect(broke).toBe(200)
  // The first request's beat is refused and the session stands down. With no run left, the second reviewer's boundary would read a
  // free lease and pass: the pass ends before it.
  const after = seen.slice(from)
  expect(after.filter(one => one.op === 'beat').map(one => one.status)).toEqual([409])
  expect(w.gh.requests).toEqual([])
  expect(after.filter(one => one.op === 'log').map(one => one.text ?? '').filter(text => !text.includes('stood down'))).toEqual([])
  expect(after.slice(after.findIndex(one => one.op === 'beat')).filter(one => one.op === 'commit')).toEqual([])
  expect((w.store.get(KEY) as LifecycleRecord).headArrival?.asked ?? []).toEqual([])
  expect(w.run).toBeNull()
  expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
})

/**
 * The person stops the run at the first read of the record's owner for which `isNow` holds, on the local backend: a stop that lands
 * inside a step of the mod, which then goes on with what it read before.
 */
function stopAt($: Dispatch, w: World, isNow: () => boolean): { isStopped: () => boolean } {
  let isStopped = false
  w.beforeRead = async key => {
    if (key !== OWNER || isStopped || !isNow()) return
    isStopped = true
    await say($, 'stop')
  }
  return { isStopped: () => isStopped }
}

/** After a stop, the agent hears of the stop and of nothing else: no prompt of the step it ended. */
function expectOnlyTheStop(w: World, prompts: number): void {
  expect(w.run?.status).toBe('stopped')
  const sent = w.prompts.slice(prompts)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('the person stopped the gate')
}

test('a stop while the ticker reads the owner: the prompt the stopped run\'s outbox held is not sent, on the local backend either (#50, R114)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake } = relayed(on, false)
  await toOutbox($)
  expect(w.run?.outbox).toContain('resumed on the same head')
  const prompts = w.prompts.length
  // The first tick has read the run with its outbox, and checks who owns the record before it sends anything.
  const stop = stopAt($, w, () => true)
  await w.clock.advance(3000)
  w.beforeRead = undefined
  expect(stop.isStopped()).toBe(true)
  expect(w.prompts.slice(prompts).filter(one => one.includes('resumed on the same head'))).toEqual([])
  expectOnlyTheStop(w, prompts)
  expect(fake.calls).toEqual([])
})

test('a stop inside the outbox prompt\'s own boundary: the run is read again after it, and the prompt is not sent (#50, R114)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w } = relayed(on, false)
  await toOutbox($)
  const prompts = w.prompts.length
  // The tick empties the outbox just before it sends the prompt: the next owner read is the boundary's, after the send read the run.
  const stop = stopAt($, w, () => w.run?.status === 'running' && w.run.outbox === undefined)
  await w.clock.advance(3000)
  w.beforeRead = undefined
  expect(stop.isStopped()).toBe(true)
  expect(w.prompts.slice(prompts).filter(one => one.includes('resumed on the same head'))).toEqual([])
  expectOnlyTheStop(w, prompts)
})

test('a stop inside the fix prompt\'s boundary: the run is read again after it, and the prompt is not sent (#50, R114)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w } = relayed(on, false)
  await $.tool.call(createPr)
  const prompts = w.prompts.length
  // The review's result opens the fix step; the stop lands in the boundary before its prompt.
  const stop = stopAt($, w, () => w.run?.status === 'running' && w.run.phase === 'fix')
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  w.beforeRead = undefined
  expect(stop.isStopped()).toBe(true)
  expect(w.prompts).toHaveLength(prompts)
  // The stop's own note waits for the result's turn to end, and is all the agent hears.
  await w.clock.advance(2000)
  expect(w.prompts.slice(prompts).filter(one => one.includes('R1-1'))).toEqual([])
  expectOnlyTheStop(w, prompts)
})

test('waive post cannot create a branch waiver beside a busy shared PR with no local mirror (R118)', async ($, on) => {
  const { w, fake, seen } = relayed(on)
  w.gh.hasPr = true
  const rec = newRecord({ root: '/elsewhere', branch: 'feat/x', base: 'dev', head: w.gh.prHead, tier: 'standard', tierWhy: 'x', lane: 'full', allowance: 4, at: 1 })
  expect(await asAdam(fake, PR_PATH, { op: 'claim', holder: 'session-2', secret: SECRET_2 })).toBe(200)
  expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 0, record: { ...rec, phase: 'post', pr: 1, slug: SLUG }, secret: SECRET_2 })).toBe(200)
  fake.index.clear()
  const post = await say($, 'waive post reviewed by hand')
  expect(post.text).toContain('No post waiver was recorded.')
  expect(seen.filter(one => ['claim', 'take', 'commit', 'release', 'releaseIf'].includes(one.op))).toEqual([])
  expect(w.stored(KEY)).toBeUndefined()
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe('session-2')
})

test('waive post waits for the shared driver even when it changes after preflight (R118)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen, after } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  await $.tool.call(createPr)
  const from = seen.length
  const prompts = w.prompts.length
  let taken = 0
  after.fn = async one => {
    if (one.op !== 'read' || taken !== 0) return
    taken = await asAdam(fake, PR_PATH, { op: 'take', holder: 'session-2', secret: SECRET_2 })
  }
  const post = await say($, 'waive post reviewed by hand')
  expect(taken).toBe(200)
  expect(post.text).toContain('retry')
  expect(seen.slice(from).filter(one => ['claim', 'take', 'commit', 'release', 'releaseIf'].includes(one.op)).map(one => `${one.op} ${one.status}`)).toEqual(['claim 423'])
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe('session-2')
  expect((w.stored(KEY) as LifecycleRecord).waivers).toEqual([])
  expect(w.run?.status).toBe('running')
  await w.clock.advance(1000)
  expect(w.prompts).toHaveLength(prompts)
})

test('waive post leaves a renewed shared lease intact on late refusal (R118)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen, after } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  await $.tool.call(createPr)
  const token = fake.objects.get(PR_OBJECT)?.lease?.token
  const from = seen.length
  let saved = 0
  after.fn = async one => {
    if (one.op !== 'read' || saved !== 0) return
    const obj = fake.objects.get(PR_OBJECT)
    const record = { ...obj?.record as LifecycleRecord, lifecycleId: 'replaced' }
    saved = await asAdam(fake, PR_PATH, { op: 'commit', rev: obj?.rev, record, secret: secretOf(w) })
  }
  const post = await say($, 'waive post reviewed by hand')
  expect(saved).toBe(200)
  expect(post.text).toContain('No post waiver was recorded.')
  expect(seen.slice(from).filter(one => ['claim', 'take', 'commit', 'release', 'releaseIf'].includes(one.op)).map(one => one.op)).toEqual(['claim'])
  expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(token)
  expect((w.stored(KEY) as LifecycleRecord).waivers).toEqual([])
})

test('waive post requires a confirmed shared claim and accepts a retry by the owner (R118)', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  await $.tool.call(createPr)
  const send = fake.fetch
  fake.fetch = async (url, init) => {
    const body = JSON.parse(bodyText(init) ?? '{}') as { op?: string }
    if (body.op === 'claim' || body.op === 'take') throw new Error('offline')
    return send(url, init)
  }
  const from = seen.length
  expect((await say($, 'waive post reviewed by hand')).text).toContain('retry')
  expect((w.stored(KEY) as LifecycleRecord).waivers).toEqual([])
  expect(w.run?.status).toBe('running')
  fake.fetch = send
  expect((await say($, 'waive post reviewed by hand')).text).toContain('waived post-PR review')
  expect(seen.slice(from).filter(one => ['claim', 'take'].includes(one.op)).map(one => one.op)).toEqual(['claim'])
  expect((w.stored(KEY) as LifecycleRecord).waivers).toHaveLength(1)
  expect(w.run?.status).toBe('waived')
})

test('waive post checks a stale mirror against the shared record before taking the lease', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await toPostOutbox($, w)
  w.clearState()
  w.sessionId = 'second'
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  const rec = w.stored(KEY) as LifecycleRecord
  w.store.set(KEY, { ...rec, relayRev: 0, findings: [] })
  const from = seen.length
  expect((await say($, 'waive post reviewed by hand')).text).toContain('/pr-gate waive G2-1 <reason>')
  expect(seen.slice(from).some(one => one.op === 'take')).toBe(false)
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe('session-1')
})

for (const reached of [false, true]) {
  test(`waive post pauses when the shared commit is unconfirmed (reached relay: ${reached})`, { timeoutMs: 15_000 }, async ($, on) => {
    const { w, fake, seen } = relayed(on)
    await $.tool.call(createPr)
    await done($, turn(review('r1-review', 'PASS')))
    await $.tool.call(createPr)
    await w.clock.advance(1000)
    const prompts = w.prompts.length
    const from = seen.length
    const send = fake.fetch
    fake.fetch = async (url, init) => {
      const body = JSON.parse(bodyText(init) ?? '{}') as { op?: string }
      if (body.op !== 'commit') return send(url, init)
      if (reached) await send(url, init)
      throw new Error('no response')
    }
    const post = await say($, 'waive post reviewed by hand')
    expect(post.text).toContain('pending relay confirmation')
    expect(post.text).not.toContain('may merge')
    expect(w.run?.status).toBe('stopped')
    expect(w.run?.message).toContain('pending relay confirmation')
    expect(w.stored(`${KEY}:relay-pending`)).toBe(true)
    expect((w.stored(KEY) as LifecycleRecord).waivers).toHaveLength(1)
    expect((fake.objects.get(PR_OBJECT)?.record as LifecycleRecord).waivers).toHaveLength(reached ? 1 : 0)
    await w.clock.advance(30_000)
    expect(w.prompts).toHaveLength(prompts)
    expect(seen.slice(from).some(one => one.op === 'release' || one.op === 'releaseIf')).toBe(false)
  })
}

for (const delivered of [false, true]) {
  test(`waive post needs exact confirmation at enforced merge after a lost response (delivered: ${delivered})`, {
    options: { enforce: true, enforceMerge: true, bases: 'dev' }, timeoutMs: 15_000,
  }, async ($, on) => {
    const { w, fake, seen } = relayed(on)
    w.gh.mergeAnswer = 'fail'
    await $.tool.call(createPr)
    await done($, turn(review('r1-review', 'PASS')))
    await $.tool.call(createPr)
    await w.clock.advance(1000)
    expect((await $.tool.call(merge)).deny).toContain('is held')
    const calls = w.opened.length
    const prompts = w.prompts.length
    const send = fake.fetch
    fake.fetch = async (url, init) => {
      const body = JSON.parse(bodyText(init) ?? '{}') as { op?: string }
      if (body.op !== 'commit') return send(url, init)
      if (delivered) await send(url, init)
      throw new Error('lost response')
    }
    expect((await say($, 'waive post reviewed by hand')).text).toContain('pending relay confirmation')
    fake.fetch = send
    await w.clock.advance(1000)
    expect(w.prompts).toHaveLength(prompts)
    const pending = w.stored(KEY) as LifecycleRecord
    expect(pending).toMatchObject({ phase: 'post', pr: 1, base: 'dev', head: w.gh.prHead, findings: [], waivers: [{ scope: 'post', prAtIssue: 1 }] })
    const remote = fake.objects.get(PR_OBJECT)
    expect((remote?.record as LifecycleRecord).waivers).toHaveLength(delivered ? 1 : 0)
    const before = seen.length
    fake.down = true
    expect((await $.tool.call(merge)).deny).toContain('confirm')
    fake.down = false
    if (!delivered) {
      for (const waivers of [[], pending.waivers, [], pending.waivers]) {
        w.store.set(KEY, { ...pending, waivers })
        expect((await $.tool.call(merge)).deny).toBeDefined()
      }
    }
    expect(w.opened).toHaveLength(calls)
    expect(w.stored(`${KEY}:relay-pending`)).toBe(true)
    expect(fake.objects.get(PR_OBJECT)?.rev).toBe(remote?.rev)
    expect(seen.slice(before).every(one => one.op === 'read')).toBe(true)
    if (!delivered) await updateRecord(engineOf(w, fake, w.store, 'session-1'), '/repo', 'feat/x', one => one)
    const confirm = seen.length
    expect((await $.tool.call(merge)).deny).toBeUndefined()
    expect(opsOf(seen.slice(confirm))).toEqual(['read#'])
    expect(w.stored(`${KEY}:relay-pending`)).toBe(delivered ? true : undefined)
    expect(w.opened.slice(calls)).toEqual([merge.command])
    w.gh.pr = 2
    expect((await $.tool.call({ tool: 'Bash', command: 'gh pr merge 2' })).deny).toContain('confirm')
    expect(w.opened.slice(calls)).toEqual([merge.command])
  })
}

for (const replaced of [false, true]) {
  test(`waive post finishes with its own confirmed claim, not the run or cache (replacement: ${replaced})`, async ($, on) => {
    const { w, fake, seen, after } = relayed(on)
    await $.tool.call(createPr)
    await done($, turn(review('r1-review', 'PASS')))
    await $.tool.call(createPr)
    const original = fake.objects.get(PR_OBJECT)?.lease?.token
    expect(await breakLease(fake, PR_PATH)).toBe(200)
    const from = seen.length
    let claimed: number | undefined
    after.fn = async one => {
      if (one.op === 'claim') claimed = fake.objects.get(PR_OBJECT)?.lease?.token
    }
    w.beforeRead = async key => {
      if (!replaced || key !== KEY || !(w.stored(KEY) as LifecycleRecord).waivers.length) return
      w.beforeRead = undefined
      await say($, 'allow 1 replacement')
    }
    expect((await say($, 'waive post reviewed by hand')).text).toContain('waived post-PR review')
    expect(claimed).toBeGreaterThan(original ?? Infinity)
    expect(w.run?.status).toBe('waived')
    if (replaced) {
      expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBeGreaterThan(claimed ?? Infinity)
      expect(seen.slice(from).some(one => one.op === 'releaseIf' && one.status === 200)).toBe(false)
    } else {
      expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
      expect(seen.slice(from).filter(one => one.op === 'releaseIf').map(one => one.status)).toEqual([200])
    }
  })
}

test('waive post refuses a retargeted PR before claiming the shared review', async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  await $.tool.call(createPr)
  await w.clock.advance(1000)
  const from = seen.length
  const prompts = w.prompts.length
  const lease = fake.objects.get(PR_OBJECT)?.lease
  w.gh.base = 'main'
  const reply = await say($, 'waive post reviewed by hand')
  expect(reply.text).toContain('reviewed for dev')
  expect(reply.text).toContain('now targets main')
  expect(reply.text).toContain('No post waiver was recorded.')
  expect(seen.slice(from).filter(one => ['claim', 'take', 'commit', 'releaseIf'].includes(one.op))).toEqual([])
  expect(fake.objects.get(PR_OBJECT)?.lease).toEqual(lease)
  expect(w.run?.status).toBe('running')
  expect((w.stored(KEY) as LifecycleRecord).waivers).toEqual([])
  await w.clock.advance(1000)
  expect(w.prompts).toHaveLength(prompts)
})

test('waive post refuses a shared preflight that loses access without saving a waiver', async ($, on) => {
  const { w, seen, env } = await mergeWorld(on)
  env.PR_GATE_RELAY_TOKEN = 'refused'
  const before = seen.length
  const reply = await say($, 'waive post already reviewed')
  expect(reply.text).toContain('No post waiver was recorded.')
  expect((w.stored(KEY) as LifecycleRecord).waivers).toEqual([])
  expect(seen.slice(before).some(one => ['take', 'claim', 'commit', 'releaseIf'].includes(one.op))).toBe(false)
})

test('waive post cannot credit an archived revision for a new waiver whose write was lost', async ($, on) => {
  const { w, fake } = relayed(on)
  await $.tool.call(createPr)
  await say($, 'reset')
  const archived = w.stored(KEY) as LifecycleRecord
  expect(archived.phase).toBe('archived')
  expect(archived.relayRev).toBeGreaterThan(0)
  w.gh.hasPr = true
  const send = fake.fetch
  fake.fetch = async (url, init) => {
    const body = JSON.parse(bodyText(init) ?? '{}') as { op?: string }
    if (body.op === 'commit') throw new Error('dropped')
    return send(url, init)
  }
  const reply = await say($, 'waive post already reviewed')
  expect(w.stored(`${KEY}:relay-pending`)).toBe(true)
  expect(reply.text).toContain('pending relay confirmation')
  expect((await $.tool.call(merge)).deny).toContain('confirm')
})

test('waive post refuses a stale shared commit without retrying or ending the review', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  await $.tool.call(createPr)
  const send = fake.fetch
  let committed = 0
  fake.fetch = async (url, init) => {
    const body = JSON.parse(bodyText(init) ?? '{}') as { op?: string }
    if (committed === 0 && body.op === 'commit') {
      const current = fake.objects.get(PR_OBJECT)
      committed = await asAdam(fake, PR_PATH, { op: 'commit', rev: current?.rev, record: current?.record, secret: secretOf(w) })
    }
    return send(url, init)
  }
  const from = seen.length
  const post = await say($, 'waive post reviewed by hand')
  expect(committed).toBe(200)
  expect(seen.slice(from).filter(one => one.op === 'commit').map(one => one.status)).toEqual([409])
  expect(post.text).toContain('No post waiver was recorded.')
  expect(w.run?.status).toBe('running')
  expect((w.stored(KEY) as LifecycleRecord).waivers).toEqual([])
})

test('a headless second session never takes a live lease; an interactive one by the same principal does', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await $.tool.call(createPr)
  const lease = fake.objects.get(OBJECT)?.lease
  expect(lease?.holder).toBe('session-1')
  // A hook's `claude -p` child in the same checkout.
  w.clearState()
  w.sessionId = 'child'
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false } as never)
  const from = seen.length
  expect((await say($, 'start')).text).toContain('Not started')
  expect(seen.slice(from).filter(one => one.op === 'take' || one.op === 'claim' || one.op === 'commit')).toEqual([])
  expect(fake.objects.get(OBJECT)?.lease).toEqual(lease)
  // A person's second session, as Adam: the take moves the lease to it at once, with a new fencing token.
  w.clearState()
  w.sessionId = 'second'
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  expect((await say($, 'start')).text).not.toContain('Not started')
  expect(seen.filter(one => one.op === 'take' && one.secret === secretOf(w, 'second')).map(one => one.status)).toEqual([200])
  expect(fake.objects.get(OBJECT)?.lease).toMatchObject({ holder: 'second', principal: ADAM })
  expect(fake.objects.get(OBJECT)?.lease?.token).toBeGreaterThan(lease?.token ?? Infinity)
})

test('a different principal\'s take gets 423 and the person is told who holds it until when', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen, env } = relayed(on)
  await $.tool.call(createPr)
  const lease = fake.objects.get(OBJECT)?.lease
  // Bea, at her own keyboard in her own checkout of the branch, with her own token.
  env.PR_GATE_RELAY_TOKEN = 'bea-token'
  w.clearState()
  w.sessionId = 'bea-session'
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  const from = seen.length
  const reply = (await say($, 'start')).text
  expect(seen.slice(from).filter(one => one.op === 'take').map(one => one.status)).toEqual([423])
  expect(seen.slice(from).filter(one => one.op === 'claim' || one.op === 'commit')).toEqual([])
  expect(reply).toContain(`Not started: session session- of ${ADAM} holds this lifecycle until ${new Date(lease?.until ?? 0).toISOString()}.`)
  expect(fake.objects.get(OBJECT)?.lease).toEqual(lease)
})

/** The mod's engine as the store sees it, for session `sessionId` over `store` (shared-store.test.ts has the same). */
function engineOf(w: World, fake: FakeRelay, store: Map<string, unknown>, sessionId: string): never {
  const clock = w.clock as unknown as MockClock
  return {
    ...(w.engine as object),
    clock: {
      now: async () => clock.now(),
      sleep: (ms: number) => clock.sleep(ms),
      after: (ms: number, fn: () => void) => {
        let isLive = true
        void clock.sleep(ms).then(() => {
          if (isLive) fn()
        })
        return { cancel: () => { isLive = false } }
      },
    },
    http: { fetch: (url: string, init?: HttpInit) => fake.fetch(url, init) },
    env: { get: async (name: string) => ({ PR_GATE_RELAY_TOKEN: 'adam-token', PR_GATE_RELAY_URL: URL_ })[name] },
    session: { id: async () => sessionId },
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      delete: async (key: string) => void store.delete(key),
      keys: async () => [...store.keys()],
    },
  } as never
}

const seed = (): LifecycleRecord =>
  newRecord({ root: '/repo', branch: 'feat/x', base: 'dev', head: 'a'.repeat(40), tier: 'standard', tierWhy: 'x', lane: 'full', allowance: 4, at: 1 })
const grant = (reason: string) => async (rec: LifecycleRecord): Promise<LifecycleRecord> =>
  ({ ...rec, grants: [...rec.grants, { n: 1, reason, head: rec.head, at: 1 }] })

const merge = { tool: 'Bash' as const, command: 'gh pr merge 1 --merge' }
const legacy = { scope: 'post' as const, head: 'a'.repeat(40), reason: 'reviewed separately', by: 'composer', at: 42 }
const post = { ...legacy, prAtIssue: 1 }
const security: LifecycleRecord['findings'] = [
  { ...P1, severity: 'P1', id: 'R1-1', round: 1, source: 'codex-review', reviewer: 'codex', isSecurity: true, headSeen: post.head, status: 'open', history: [] },
]

async function mergeWorld(on: Parameters<typeof world>[0], changes: Partial<LifecycleRecord> = {}, shared = true) {
  const setup = relayed(on, shared)
  const { w, fake } = setup
  w.gh.hasPr = true
  w.gh.mergeAnswer = 'fail'
  const engine = engineOf(w, fake, w.store, 'session-1')
  await saveRecord(engine, { ...seed(), slug: SLUG, pr: 1, phase: 'post', ...changes })
  const mirror = () => w.store.get(KEY) as LifecycleRecord
  return { ...setup, engine, mirror }
}

async function lostPost(on: Parameters<typeof world>[0], delivered: boolean, changes: Partial<LifecycleRecord> = {}) {
  const setup = await mergeWorld(on, changes)
  const { fake, engine } = setup
  const send = fake.fetch
  fake.fetch = async (url, init) => {
    if ((JSON.parse(bodyText(init) ?? '{}') as { op?: string }).op !== 'commit') return send(url, init)
    if (delivered) await send(url, init)
    throw new Error('lost commit response')
  }
  await updateRecord(engine, '/repo', 'feat/x', rec => ({ ...rec, waivers: [...rec.waivers, post] }))
  fake.fetch = send
  return setup
}

test('R120: a post waiver dropped before delivery never releases an enforced merge, with only the pending waiver list varied', async ($, on) => {
  const { w, fake, mirror } = await lostPost(on, false)
  const pending = mirror()
  expect(pending).toMatchObject({ phase: 'post', pr: 1, base: 'dev', head: post.head, findings: [], waivers: [post] })
  expect(fake.objects.get(PR_OBJECT)).toMatchObject({ rev: pending.relayRev, record: { waivers: [] } })
  const denied: boolean[] = []
  for (const waivers of [[], [post], [], [post]]) {
    w.store.set(KEY, { ...pending, waivers })
    expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
    denied.push((await $.tool.call(merge)).deny !== undefined)
  }
  expect(denied).toEqual([true, true, true, true])
  expect(w.opened).toEqual([])
  expect(fake.objects.get(PR_OBJECT)).toMatchObject({ rev: pending.relayRev, record: { waivers: [] } })
})

test('R120: recovery of a dropped post by a normal transaction releases the merge, never by the guard writing it', async ($, on) => {
  const { w, fake, engine, seen } = await lostPost(on, false)
  const before = seen.length
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(opsOf(seen.slice(before))).toEqual(['read#'])
  await updateRecord(engine, '/repo', 'feat/x', rec => rec)
  expect(fake.objects.get(PR_OBJECT)).toMatchObject({ record: { waivers: [post] } })
  expect(w.store.get(`${KEY}:relay-pending`)).toBeUndefined()
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command])
})

test('R120: a lost ACK holds offline and with a refused credential, then the exact relay waiver releases without clearing pending', async ($, on) => {
  const { w, fake, env, mirror } = await lostPost(on, true, { head: 'b'.repeat(40) })
  expect(fake.objects.get(PR_OBJECT)).toMatchObject({ rev: 2, record: { waivers: [post] } })
  expect(mirror().relayRev).toBe(1)
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = false
  env.PR_GATE_RELAY_TOKEN = 'refused'
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  env.PR_GATE_RELAY_TOKEN = 'adam-token'
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command])
  expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
  expect(mirror().relayRev).toBe(1)
})

test('R120: a later revision alone, a replacement lifecycle or a different waiver cannot confirm this pending post', async ($, on) => {
  const { w, fake } = await lostPost(on, false)
  const remote = fake.objects.get(PR_OBJECT)
  if (!remote) throw new Error('missing PR object')
  const original = remote.record as LifecycleRecord
  const changes: Partial<LifecycleRecord>[] = [
    { waivers: [] }, { lifecycleId: 'replacement' }, { phase: 'archived' }, { slug: 'other/repo' }, { pr: 2 }, { branch: 'feat/y' }, { base: 'main' },
    { findings: security },
    { waivers: [{ ...post, head: 'b'.repeat(40) }] }, { waivers: [{ ...post, scope: 'pre' }] },
    { waivers: [{ ...post, reason: 'another reason' }] }, { waivers: [{ ...post, at: 41 }] }, { waivers: [{ ...post, by: 'someone else' }] },
  ]
  for (const change of changes) {
    const record = { ...original, waivers: [post], ...change }
    expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: fake.objects.get(PR_OBJECT)?.rev, record })).toBe(200)
    expect((await $.tool.call(merge)).deny).toContain('confirm')
  }
  expect(w.opened).toEqual([])
})

test('R120: a relay answer in flight when the mirror is replaced cannot authorize the old lifecycle', async ($, on) => {
  const { w, after, mirror } = await lostPost(on, true)
  after.fn = async one => {
    if (one.op === 'read') w.store.set(KEY, { ...mirror(), lifecycleId: 'replacement' })
  }
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(w.opened).toEqual([])
})

test('R120: confirmation reads the relay after entering the local decision lock, not before waiting on it', async ($, on) => {
  const { w, fake } = await lostPost(on, true)
  const remote = fake.objects.get(PR_OBJECT)?.record as LifecycleRecord
  w.gh.onChecks = () => {
    w.beforeRead = async key => {
      if (key !== KEY) return
      w.beforeRead = undefined
      expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 2, record: { ...remote, findings: security } })).toBe(200)
    }
  }
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(w.opened).toEqual([])
})

test('R120: an Access refusal suspends even a prior receipt until a fresh relay confirmation', async ($, on) => {
  const { w, fake, env } = await mergeWorld(on, { waivers: [post] })
  env.PR_GATE_RELAY_TOKEN = 'refused'
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  env.PR_GATE_RELAY_TOKEN = 'adam-token'
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = false
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  fake.down = true
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command, merge.command])
})

test('R120: a newer unwaived review hold supersedes local readiness, but an independently ready head still passes', async ($, on) => {
  const { w, fake } = await lostPost(on, false, { phase: 'ready' })
  const remote = fake.objects.get(PR_OBJECT)?.record as LifecycleRecord
  const findings = security.map(one => ({ ...one, isSecurity: false }))
  expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 1, record: { ...remote, findings } })).toBe(200)
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = false
  expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 2, record: remote })).toBe(200)
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command])
})

test('R120: a superseded receipt cannot return offline after a different pending waiver was checked', async ($, on) => {
  const { w, engine, fake, mirror } = await mergeWorld(on, { waivers: [post] })
  const remote = fake.objects.get(PR_OBJECT)?.record as LifecycleRecord
  fake.down = true
  await updateRecord(engine, '/repo', 'feat/x', rec => ({ ...rec, waivers: [{ ...post, reason: 'second' }] }))
  fake.down = false
  expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 1, record: { ...remote, waivers: [] } })).toBe(200)
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = true
  w.store.set(KEY, { ...mirror(), waivers: [post] })
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(w.opened).toEqual([])
})

test('R120: an unrelated log entry during confirmation does not revoke the exact post waiver', async ($, on) => {
  const { w, after, mirror } = await lostPost(on, true)
  after.fn = async one => {
    if (one.op === 'read') w.store.set(KEY, { ...mirror(), log: [{ at: 43, kind: 'session', text: 'another session started' }] })
  }
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command])
})

test('R120: a shared post cannot cross PRs, borrow an older revision, or use a relay from another origin', async ($, on) => {
  const { w, mirror } = await lostPost(on, true)
  const pending = mirror()
  w.gh.pr = 2
  expect((await $.tool.call({ tool: 'Bash', command: 'gh pr merge 2' })).deny).toContain('confirm')
  w.gh.pr = 1
  w.store.set(KEY, { ...pending, relayRev: 3 })
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  w.store.set(KEY, pending)
  w.git.origin = 'https://github.com/other/repo.git'
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(w.opened).toEqual([])
})

test('R120: a waiver-only shared record remembers the PR observed at issuance without migrating the branch', async ($, on) => {
  const { w, fake } = relayed(on)
  w.gh.hasPr = true
  w.gh.mergeAnswer = 'fail'
  await say($, 'waive post already reviewed')
  expect(w.store.get(KEY)).toMatchObject({ relayKey: '@feat/x' })
  expect(fake.objects.has(PR_OBJECT)).toBe(false)
  expect(fake.objects.get(OBJECT)?.record).toMatchObject({ waivers: [{ scope: 'post', prAtIssue: 1 }] })
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  w.gh.pr = 2
  expect((await $.tool.call({ tool: 'Bash', command: 'gh pr merge 2' })).deny).toContain('confirm')
  fake.down = true
  expect((await $.tool.call({ tool: 'Bash', command: 'gh pr merge 2' })).deny).toContain('confirm')
  w.gh.pr = 1
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = false
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command, merge.command])
})

test('R120: a pending change to the PR at issuance cannot borrow the original branch receipt or relay waiver', async ($, on) => {
  const { w, fake } = relayed(on)
  w.gh.hasPr = true
  w.gh.mergeAnswer = 'fail'
  await say($, 'waive post already reviewed')
  const record = w.store.get(KEY) as LifecycleRecord
  w.store.set(KEY, { ...record, waivers: record.waivers.map(one => ({ ...one, prAtIssue: 2 })) })
  w.store.set(`${KEY}:relay-pending`, true)
  w.gh.pr = 2
  const target = { tool: 'Bash' as const, command: 'gh pr merge 2' }
  expect((await $.tool.call(target)).deny).toContain('confirm')
  fake.down = true
  expect((await $.tool.call(target)).deny).toContain('confirm')
  expect(w.opened).toEqual([])
})

test('R120: a post issued before a PR exists keeps its head coverage without inferring the PR at merge', async ($, on) => {
  const { w, fake } = relayed(on)
  w.gh.mergeAnswer = 'fail'
  await say($, 'waive post already reviewed')
  w.gh.hasPr = true
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(fake.objects.get(OBJECT)?.record).toMatchObject({ waivers: [{ scope: 'post', prAtIssue: null }] })
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = false
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  w.gh.prHead = 'c'.repeat(40)
  expect((await $.tool.call(merge)).deny).toBeDefined()
  expect(w.opened).toEqual([merge.command, merge.command])
})

for (const prAtIssue of [1, null]) {
  test(`R121: an exact branch receipt (PR at issue: ${prAtIssue}) can survive a branch-only outage, not a refusal or occupied PR`, async ($, on) => {
    const { w, fake, seen, mirror, after } = await mergeWorld(on, { pr: undefined, phase: 'pre', waivers: [{ ...post, prAtIssue }] })
    const send = fake.fetch
    const start = seen.length
    let status = 503
    fake.fetch = async (url, init) => url === `${URL_}${PATH}`
      ? { status, ok: false, headers: {}, text: '{}' }
      : send(url, init)
    expect((await $.tool.call(merge)).deny).toBeUndefined()
    expect(opsOf(seen.slice(start))).toEqual(['read#'])
    const saved = mirror()
    after.fn = async one => {
      if (one.op === 'read' && one.at === '#') w.store.set(KEY, { ...saved, findings: security })
    }
    expect((await $.tool.call(merge)).deny).toContain('confirm')
    expect(mirror().findings).toEqual(security)
    after.fn = undefined
    w.store.set(KEY, { ...saved, waivers: [{ ...post, prAtIssue, reason: 'changed' }] })
    expect((await $.tool.call(merge)).deny).toContain('confirm')
    w.store.set(KEY, saved)
    status = 403
    expect((await $.tool.call(merge)).deny).toContain('confirm')
    status = 503
    expect((await $.tool.call(merge)).deny).toContain('confirm')
    const unavailable = fake.fetch
    fake.fetch = send
    expect((await $.tool.call(merge)).deny).toBeUndefined()
    fake.fetch = unavailable
    const record = { ...seed(), slug: SLUG, pr: 1, phase: 'post' }
    expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 0, record })).toBe(200)
    expect((await $.tool.call(merge)).deny).toContain('confirm')
    expect(opsOf(seen.slice(start))).toEqual(['read#', 'read#', 'read@', 'read#', 'read#'])
    expect(w.opened).toEqual([merge.command, merge.command])
  })

  test(`R121: a shared branch post (PR at issue: ${prAtIssue}) needs a live empty PR read every time, without replaying pending changes`, async ($, on) => {
    const { w, engine, fake, seen, mirror } = await mergeWorld(on, { pr: undefined, phase: 'pre', waivers: [{ ...post, prAtIssue }] })
    fake.down = true
    await updateRecord(engine, '/repo', 'feat/x', grant('unrelated'))
    const before = mirror()
    expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
    expect((await $.tool.call(merge)).deny).toContain('confirm')
    fake.down = false
    const start = seen.length
    expect((await $.tool.call(merge)).deny).toBeUndefined()
    expect(opsOf(seen.slice(start))).toEqual(['read@', 'read#'])
    const send = fake.fetch
    for (const [status, body] of [
      [503, {}], [403, {}], [404, { rev: 0, record: null }], [200, {}], [200, { rev: 0 }], [200, { record: null }],
      [200, { rev: '0', record: null }], [200, { rev: 1, record: null }], [200, { rev: 0, record: {} }],
      [200, { rev: 1, record: { ...before, pr: 1 } }],
    ] as const) {
      fake.fetch = async (url, init) => url === `${URL_}${PR_PATH}`
        ? { status, ok: status === 200, headers: {}, text: JSON.stringify(body) }
        : send(url, init)
      expect((await $.tool.call(merge)).deny).toContain('confirm')
    }
    fake.fetch = send
    expect((await $.tool.call(merge)).deny).toBeUndefined()
    expect(w.opened).toEqual([merge.command, merge.command])
    expect(seen.slice(start).every(one => one.op === 'read')).toBe(true)
    expect(mirror()).toEqual(before)
    expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
    expect(fake.objects.get(OBJECT)).toMatchObject({ rev: 1, record: { grants: [] } })
    expect(fake.objects.has(PR_OBJECT)).toBe(false)
  })
}

test('R121: a PR adopted during the branch read supersedes a previous empty answer even for an unnamed waiver', async ($, on) => {
  const { w, fake, after, seen } = await mergeWorld(on, { pr: undefined, phase: 'pre', waivers: [{ ...post, prAtIssue: null }] })
  w.gh.pr = 2
  const target = { tool: 'Bash' as const, command: 'gh pr merge 2' }
  expect((await $.tool.call(target)).deny).toBeUndefined()
  const start = seen.length
  after.fn = async one => {
    if (one.op !== 'read' || one.at !== '@') return
    after.fn = undefined
    const record = { ...seed(), slug: SLUG, pr: 2, phase: 'post' }
    expect(await asAdam(fake, `/v1/${SLUG}/2`, { op: 'commit', rev: 0, record })).toBe(200)
  }
  expect((await $.tool.call(target)).deny).toContain('confirm')
  expect(opsOf(seen.slice(start))).toEqual(['read@', 'read#'])
  expect(w.opened).toEqual([target.command])
})

test('R121: the mirror must still match when the target PR read returns', async ($, on) => {
  const { w, after, mirror } = await mergeWorld(on, { pr: undefined, phase: 'pre', waivers: [post] })
  after.fn = async one => {
    if (one.op === 'read' && one.at === '#') w.store.set(KEY, { ...mirror(), findings: security })
  }
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(mirror().findings).toEqual(security)
  expect(w.opened).toEqual([])
})

test('R121: an unknown-at-issuance branch waiver needs an unambiguous target PR number', async ($, on) => {
  const { w } = await mergeWorld(on, { pr: undefined, phase: 'pre', waivers: [{ ...post, prAtIssue: null }] })
  for (const pr of [0, 1.5, 2]) {
    w.gh.pr = pr
    expect((await $.tool.call(merge)).deny).toBeDefined()
  }
  expect(w.opened).toEqual([])
})

test('R121: an empty target does not replace exact branch proof, change R80 head coverage or release required CI', async ($, on) => {
  const { w, fake, mirror } = await mergeWorld(on, { pr: undefined, phase: 'pre', head: 'c'.repeat(40), waivers: [post] })
  w.gh.required = ['build']
  const green = { name: 'build', status: 'completed', conclusion: 'success' }
  w.gh.checks = [green, { name: 'optional', status: 'completed', conclusion: 'failure' }]
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  w.gh.checks = [{ ...green, conclusion: 'failure' }]
  expect((await $.tool.call(merge)).deny).toContain('build')
  w.gh.checks = [green]
  const record = { ...mirror(), waivers: [] }
  expect(await asAdam(fake, PATH, { op: 'commit', rev: 1, record })).toBe(200)
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(w.opened).toEqual([merge.command])
})

test('R120: an older shared branch waiver without issuance evidence is not proof that its PR was unknown', async ($, on) => {
  const { w, fake } = await mergeWorld(on, { pr: undefined, phase: 'pre', waivers: [legacy] })
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(w.opened).toEqual([])
})

test('R120: a legacy branch post cannot acquire an issuance PR through a move, online or offline, and does not block independent readiness', async ($, on) => {
  const { w, fake, engine, mirror } = await mergeWorld(on, { pr: undefined, phase: 'pre', waivers: [legacy] })
  await updateRecord(engine, '/repo', 'feat/x', rec => ({ ...rec, phase: 'post', pr: 1 }))
  expect(fake.objects.get(OBJECT)?.record).toMatchObject({ movedTo: 1 })
  expect(mirror()).toMatchObject({ phase: 'post', pr: 1, relayKey: '#1' })
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = false
  await updateRecord(engine, '/repo', 'feat/x', rec => ({ ...rec, phase: 'ready' }))
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command])
})

test('R120: an old shared PR waiver needs reissuance even on the same PR; a fresh one works online and offline', async ($, on) => {
  const { w, fake, mirror } = await mergeWorld(on, { waivers: [legacy] })
  expect((await $.tool.call(merge)).deny).toContain('reissue')
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('reissue')
  fake.down = false
  await say($, 'waive post reissued for this PR')
  expect(mirror().waivers).toMatchObject([legacy, { scope: 'post', prAtIssue: 1 }])
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  fake.down = true
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command, merge.command])
})

test('R120: a waiver already acknowledged for this lifecycle still works with an unrelated pending grant offline', async ($, on) => {
  const { w, engine, fake, mirror } = await mergeWorld(on, { waivers: [post] })
  fake.down = true
  await updateRecord(engine, '/repo', 'feat/x', grant('more time'))
  expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  const pending = mirror()
  for (const change of [{ lifecycleId: 'other' }, { relayRev: 2 }, { relayKey: '@feat/x' }, { pr: 2 }, { waivers: [{ ...post, at: 43 }] }]) {
    w.store.set(KEY, { ...pending, ...change })
    expect((await $.tool.call(merge)).deny).toContain('confirm')
  }
  expect(w.opened).toEqual([merge.command])
})

test('R120: a pending post cannot set aside optional CI on the independent ready path', async ($, on) => {
  const { w, seen, mirror } = await lostPost(on, false, { phase: 'ready' })
  const start = seen.length
  expect(mirror().self).toBeUndefined()
  expect(mirror().headPlace).toBeUndefined()
  w.gh.required = []
  w.gh.checks = [{ name: 'optional', bucket: 'fail', state: 'FAILURE' }]
  expect((await $.tool.call(merge)).deny).toContain('optional')
  expect((await $.tool.call(merge)).deny).toContain('optional')
  expect(opsOf(seen.slice(start))).toEqual(['read#', 'read#'])
  expect(w.store.get(KEY)).toMatchObject({ relayRev: 1 })
  expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
  w.gh.checks = []
  w.gh.comments = [{ id: 99, user: { login: 'me' }, body: '**P1** Missing check', commit_id: post.head, path: 'src/app.ts', line: 1 }]
  expect((await $.tool.call(merge)).deny).toContain('arrived after')
  w.gh.comments = []
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(opsOf(seen.slice(start))).toEqual(['read#', 'read#', 'read#', 'read#'])
})

test('R120: independent readiness for another head cannot publish the pending post while reading late feedback', async ($, on) => {
  const { w, fake, seen } = await lostPost(on, false, { phase: 'ready', head: 'c'.repeat(40) })
  w.gh.prHead = 'c'.repeat(40)
  const start = seen.length
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(opsOf(seen.slice(start))).toEqual([])
  expect(fake.objects.get(PR_OBJECT)).toMatchObject({ rev: 1, record: { waivers: [] } })
  expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
})

test('R120: a never-written relay does not block independent readiness or credit a pending post, and cannot clear an Access refusal', async ($, on) => {
  const { w, fake, env } = relayed(on)
  w.gh.hasPr = true
  w.gh.mergeAnswer = 'fail'
  fake.down = true
  await saveRecord(engineOf(w, fake, w.store, 'session-1'), { ...seed(), slug: SLUG, pr: 1, phase: 'ready', waivers: [post] })
  expect(w.store.get(KEY)).toMatchObject({ relayRev: 0, relayKey: '#1' })
  expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
  fake.down = false
  w.gh.required = []
  w.gh.checks = [{ name: 'optional', bucket: 'fail', state: 'FAILURE' }]
  expect((await $.tool.call(merge)).deny).toContain('optional')
  expect((await $.tool.call(merge)).deny).toContain('optional')
  w.gh.checks = []
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.store.get(KEY)).toMatchObject({ relayRev: 0 })
  expect(fake.calls.filter(call => (call.body as { op: string }).op !== 'read')).toEqual([])
  env.PR_GATE_RELAY_TOKEN = 'refused'
  const refused = await $.tool.call(merge)
  env.PR_GATE_RELAY_TOKEN = 'adam-token'
  const retried = await $.tool.call(merge)
  expect([refused.deny !== undefined, retried.deny !== undefined]).toEqual([true, true])
  expect(w.opened).toEqual([merge.command])
  expect(w.store.get(`${KEY}:relay-pending`)).toBe(true)
})

test('R120: an empty relay after a previously acknowledged ready record is a conflict', async ($, on) => {
  const { w, fake } = await mergeWorld(on, { phase: 'ready', waivers: [post] })
  fake.objects.delete(PR_OBJECT)
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(w.opened).toEqual([])
})

test('R120: offline credit belongs only to the current pinned relay endpoint and audience, even inside the opt-in cache window', async ($, on) => {
  const { w, engine, fake, env } = await mergeWorld(on, { waivers: [post] })
  fake.down = true
  await updateRecord(engine, '/repo', 'feat/x', grant('unrelated'))
  const denied: boolean[] = []
  for (const [url, aud, pin] of [
    ['https://RELAY.example.org:443/', 'aud-tag', URL_],
    ['https://other.example.org', 'aud-tag', 'https://other.example.org'],
    [`${URL_}/other`, 'aud-tag', URL_],
    [URL_, 'other-audience', URL_],
    [URL_, 'aud-tag', 'https://other.example.org'],
    [URL_, 'aud-tag', URL_],
  ] as const) {
    w.git.roster = JSON.stringify({ sharedStore: { url, aud } })
    env.PR_GATE_RELAY_URL = pin
    denied.push((await $.tool.call(merge)).deny !== undefined)
  }
  expect(denied).toEqual([false, true, true, true, true, false])
  expect(w.opened).toEqual([merge.command, merge.command])
})

test('R120: a receipt from before authority binding cannot confirm a post while offline', async ($, on) => {
  const { w, fake } = await mergeWorld(on, { waivers: [post] })
  const key = `${KEY}:relay-post`
  const receipt = { ...w.store.get(key) as Record<string, unknown> }
  delete receipt.authority
  w.store.set(key, receipt)
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = false
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command])
})

test('R120: an acknowledged post superseded on the relay during CI stays superseded on an offline retry', async ($, on) => {
  const { w, fake, mirror, engine } = await mergeWorld(on, { waivers: [post] })
  fake.down = true
  await updateRecord(engine, '/repo', 'feat/x', grant('unrelated'))
  fake.down = false
  w.gh.onChecks = async () => {
    w.gh.onChecks = undefined
    expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 1, record: { ...mirror(), lifecycleId: 'replacement' } })).toBe(200)
  }
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  fake.down = true
  expect((await $.tool.call(merge)).deny).toContain('confirm')
  expect(w.opened).toEqual([])
  expect(mirror().grants[0]?.reason).toBe('unrelated')
})

test('R120: a ready mirror cannot override a security hold on the relay, even after a lost reply', async ($, on) => {
  const { w, fake, env } = await lostPost(on, true, { phase: 'ready' })
  const remote = fake.objects.get(PR_OBJECT)?.record as LifecycleRecord
  expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 2, record: { ...remote, findings: security } })).toBe(200)
  expect((await $.tool.call(merge)).deny).toBeDefined()
  fake.down = true
  expect((await $.tool.call(merge)).deny).toBeDefined()
  delete env.PR_GATE_RELAY_URL
  expect((await $.tool.call(merge)).deny).toBeDefined()
  expect(w.opened).toEqual([])
})

test('R120: an acknowledged waiver with a redacted reason still matches its revision after an unrelated grant', async ($, on) => {
  const waiver = { ...post, reason: 'reviewed R1-1 separately' }
  const findings = security.map(one => ({ ...one, status: 'verified-fixed' as const }))
  const { w, engine, fake } = await mergeWorld(on, { findings, waivers: [waiver] })
  expect((fake.objects.get(PR_OBJECT)?.record as LifecycleRecord).waivers[0]?.reason).not.toBe(waiver.reason)
  fake.down = true
  await updateRecord(engine, '/repo', 'feat/x', grant('unrelated'))
  fake.down = false
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command])
})

test('R120: confirming a post never releases a required check, a security hold or a different head', async ($, on) => {
  const { w, mirror } = await lostPost(on, true)
  w.gh.required = ['build']
  w.gh.checks = [{ name: 'build', bucket: 'fail', state: 'FAILURE' }]
  expect((await $.tool.call(merge)).deny).toContain('build')
  w.gh.checks = [{ name: 'build', bucket: 'pass', state: 'SUCCESS' }]
  w.gh.prHead = 'c'.repeat(40)
  expect((await $.tool.call(merge)).deny).toBeDefined()
  w.gh.prHead = post.head
  w.store.set(KEY, { ...mirror(), findings: security })
  expect((await $.tool.call(merge)).deny).toContain('R1-1')
  expect(w.opened).toEqual([])
})

test('R120: a local-only post waiver still releases this head without a relay', async ($, on) => {
  const { w, fake, mirror } = await mergeWorld(on, { waivers: [legacy] }, false)
  expect(mirror().relayRev).toBeUndefined()
  expect((await $.tool.call(merge)).deny).toBeUndefined()
  expect(w.opened).toEqual([merge.command])
  expect(fake.calls).toEqual([])
})

for (const timing of ['before cleanup', 'in flight', 'before replay']) {
  test(`R119: a same-session take ${timing} keeps its lease and cached token`, async (_$, on) => {
    const { w, fake, seen } = relayed(on)
    const $ = engineOf(w, fake, w.store, 'session-1')
    await saveRecord($, seed())
    const first = await claimLease($, '/repo', 'feat/x', false)
    if (!('mine' in first)) throw new Error('no first lease')
    const take = () => claimLease($, '/repo', 'feat/x', true)
    const real = fake.fetch
    if (timing === 'before cleanup') await take()
    if (timing === 'in flight') fake.fetch = async (url, init) => {
      if (['release', 'releaseIf'].includes(JSON.parse(bodyText(init) ?? '{}').op)) await take()
      return real(url, init)
    }
    fake.down = timing === 'before replay'
    await releaseLease($, '/repo', 'feat/x', first.mine)
    if (timing === 'before replay') {
      fake.down = false
      await take()
      await updateRecord($, '/repo', 'feat/x', grant('retry'))
      expect(w.store.has(`${KEY}:relay-owed`)).toBe(false)
    }
    expect(fake.objects.get(OBJECT)?.lease?.token).toBe(2)
    const calls = seen.length
    expect(await readLease($, '/repo', 'feat/x')).toMatchObject({ mine: { token: 2 } })
    expect(seen).toHaveLength(calls)
    expect(seen.some(one => one.op === 'release')).toBe(false)
    if (timing !== 'before cleanup') expect(seen.some(one => one.op === 'releaseIf' && one.status === 409)).toBe(true)
  })
}

for (const laterFirst of [false, true]) {
  test(`R119: overlapping beats keep the later expiry on the same lease (later reply first: ${laterFirst})`, async (_$, on) => {
    const { w, fake } = relayed(on)
    const $ = engineOf(w, fake, w.store, 'session-1')
    await saveRecord($, seed())
    const first = await claimLease($, '/repo', 'feat/x', false)
    if (!('mine' in first)) throw new Error('no first lease')
    const real = fake.fetch
    fake.fetch = async (url, init) => {
      fake.fetch = real
      const early = laterFirst ? await real(url, init) : undefined
      if (laterFirst) await w.clock.advance(3000)
      await beatLease($, '/repo', 'feat/x')
      if (!laterFirst) await w.clock.advance(3000)
      return early ?? real(url, init)
    }
    await beatLease($, '/repo', 'feat/x')
    expect(fake.objects.get(OBJECT)?.lease?.until).toBe(first.mine.until + 3000)
    await w.clock.advance(118_000)
    await releaseLease($, '/repo', 'feat/x', first.mine)
    expect(fake.objects.get(OBJECT)?.lease).toBeNull()
  })
}

for (const retry of [false, true]) {
  test(`R119: cleanup of the same token uses its renewed expiry (retry: ${retry})`, async (_$, on) => {
    const { w, fake } = relayed(on)
    const $ = engineOf(w, fake, w.store, 'session-1')
    await saveRecord($, seed())
    const first = await claimLease($, '/repo', 'feat/x', false)
    if (!('mine' in first)) throw new Error('no first lease')
    await w.clock.advance(90_000)
    expect(await beatLease($, '/repo', 'feat/x')).toMatchObject({ mine: { token: first.mine.token, until: first.mine.until + 90_000 } })
    await w.clock.advance(31_000)
    fake.down = retry
    await releaseLease($, '/repo', 'feat/x', first.mine)
    if (retry) {
      fake.down = false
      expect(w.store.get(`${KEY}:relay-owed`)).toMatchObject([{ until: first.mine.until + 90_000, body: { op: 'releaseIf', token: first.mine.token } }])
      await updateRecord($, '/repo', 'feat/x', grant('retry'))
    }
    expect(fake.objects.get(OBJECT)?.lease).toBeNull()
  })
}

test('R119: a direct pre-PR run ending cannot release a replacement already taken by the same session', async ($, on) => {
  const { w, fake } = relayed(on)
  await $.tool.call(createPr)
  const engine = engineOf(w, fake, w.store, w.sessionId)
  expect(fake.objects.get(OBJECT)?.lease?.token).toBe(1)
  await claimLease(engine, '/repo', 'feat/x', true)
  await w.clock.advance(61_000)
  await done($, turn(review('r1-review', 'PASS')))
  await w.clock.advance(1000)
  expect(w.run?.status).toBe('passed')
  expect(fake.objects.get(OBJECT)?.lease?.token).toBe(2)
})

test('R119: a pre waiver releases its own fresh claim, not the run’s older token', async ($, on) => {
  const { fake, w, seen } = relayed(on)
  await $.tool.call(createPr)
  await say($, 'waive pre maintenance')
  await w.clock.advance(1000)
  expect(w.run?.status).toBe('waived')
  expect(opsOf(seen)).toContain('take@')
  expect(fake.objects.get(OBJECT)?.lease).toBeNull()
})

test('R119: an old live lease renewed without a lease ID cannot be released', async (_$, on) => {
  const { w, fake, seen } = relayed(on)
  const $ = engineOf(w, fake, w.store, 'session-1')
  await saveRecord($, seed())
  await claimLease($, '/repo', 'feat/x', false)
  const old = fake.objects.get(OBJECT)!.lease!
  delete old.leaseId
  forgetLeases()
  const renewed = await claimLease($, '/repo', 'feat/x', false)
  if (!('mine' in renewed)) throw new Error('no renewal')
  expect(renewed.mine.leaseId).toBeUndefined()
  await releaseLease($, '/repo', 'feat/x', renewed.mine)
  expect(seen.some(one => one.op === 'release' || one.op === 'releaseIf')).toBe(false)
  expect(fake.objects.get(OBJECT)?.lease?.token).toBe(1)
})

test('R119: unqualified retries are discarded and an older relay never gets an unconditional fallback', async (_$, on) => {
  const { w, fake } = relayed(on)
  const $ = engineOf(w, fake, w.store, 'session-1')
  await saveRecord($, seed())
  const first = await claimLease($, '/repo', 'feat/x', false)
  if (!('mine' in first)) throw new Error('no first lease')
  const sent: string[] = []
  const real = fake.fetch
  fake.fetch = async (url, init) => {
    const body = JSON.parse(bodyText(init) ?? '{}')
    if (body.op === 'releaseIf' || body.op === 'release') sent.push(body.op)
    if (body.op === 'releaseIf') return real(url, { ...init, body: JSON.stringify({ op: 'unsupported' }) })
    return real(url, init)
  }
  w.store.set(`${KEY}:relay-owed`, [{ path: PATH, body: { op: 'release', secret: secretOf(w) } }])
  await updateRecord($, '/repo', 'feat/x', grant('retry'))
  expect(w.store.has(`${KEY}:relay-owed`)).toBe(false)
  await releaseLease($, '/repo', 'feat/x', undefined)
  await releaseLease($, '/repo', 'feat/x', { ...first.mine, token: 0 })
  await releaseLease($, '/repo', 'feat/x', first.mine)
  expect(sent).toEqual(['releaseIf'])
  expect(fake.objects.get(OBJECT)?.lease?.token).toBe(1)
  await w.clock.advance(121_000)
  expect(await claimLease($, '/repo', 'feat/x', false)).toMatchObject({ mine: { token: 2 } })
})

test('R119: a queued release within its deadline cannot release the same token on a recreated PR', async (_$, on) => {
  const { w, fake } = relayed(on)
  const $ = engineOf(w, fake, w.store, 'session-1')
  const rec = { ...seed(), phase: 'archived' as const, pr: 1, slug: SLUG }
  await saveRecord($, rec)
  await w.clock.advance(90 * 86_400_000 - 1000)
  const first = await claimLease($, '/repo', 'feat/x', false)
  if (!('mine' in first)) throw new Error('no first lease')
  fake.down = true
  await releaseLease($, '/repo', 'feat/x', first.mine)
  fake.down = false
  await w.clock.advance(2000)
  fake.objects.delete(PR_OBJECT)
  expect(await asAdam(fake, PR_PATH, { op: 'commit', rev: 0, record: rec })).toBe(200)
  expect(await claimLease($, '/repo', 'feat/x', false)).toMatchObject({ mine: { token: first.mine.token } })
  await updateRecord($, '/repo', 'feat/x', grant('retry'))
  expect(w.store.has(`${KEY}:relay-owed`)).toBe(false)
  expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(first.mine.token)
})

test('R119: a recreated PR’s new claim supersedes a higher cached token from its retired incarnation', async (_$, on) => {
  const { w, fake } = relayed(on)
  const $ = engineOf(w, fake, w.store, 'session-1')
  await saveRecord($, { ...seed(), phase: 'archived', pr: 1, slug: SLUG })
  await claimLease($, '/repo', 'feat/x', false)
  const earlier = await claimLease($, '/repo', 'feat/x', true)
  if (!('mine' in earlier)) throw new Error('no earlier lease')
  expect(earlier.mine.token).toBe(2)
  fake.objects.delete(PR_OBJECT)
  const current = await claimLease($, '/repo', 'feat/x', false)
  if (!('mine' in current)) throw new Error('no current lease')
  expect(current.mine.token).toBe(1)
  expect(await readLease($, '/repo', 'feat/x')).toMatchObject({ mine: { token: 1 } })
  await releaseLease($, '/repo', 'feat/x', earlier.mine)
  expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(1)
  await releaseLease($, '/repo', 'feat/x', current.mine)
  expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
})

test('R119: a lost answer cannot release a recreated object after retention resets its fence', async (_$, on) => {
  const { w, fake } = relayed(on)
  const $ = engineOf(w, fake, w.store, 'session-1')
  await saveRecord($, seed())
  const first = await claimLease($, '/repo', 'feat/x', false)
  if (!('mine' in first)) throw new Error('no first lease')
  const real = fake.fetch
  fake.fetch = async (url, init) => {
    const answer = await real(url, init)
    if (JSON.parse(bodyText(init) ?? '{}').op === 'releaseIf') throw new Error('lost answer')
    return answer
  }
  await releaseLease($, '/repo', 'feat/x', first.mine)
  fake.fetch = real
  expect(fake.objects.get(OBJECT)?.lease).toBeNull()
  expect(w.store.has(`${KEY}:relay-owed`)).toBe(true)
  await w.clock.advance(91 * 86_400_000)
  fake.objects.delete(OBJECT)
  expect(await asAdam(fake, PATH, { op: 'commit', rev: 0, record: seed() })).toBe(200)
  expect(await claimLease($, '/repo', 'feat/x', false)).toMatchObject({ mine: { token: first.mine.token } })
  await updateRecord($, '/repo', 'feat/x', grant('retry'))
  expect(w.store.has(`${KEY}:relay-owed`)).toBe(false)
  expect(fake.objects.get(OBJECT)?.lease?.token).toBe(first.mine.token)
})

test('a takeover after a lapse fences out the old holder\'s commit', async (_$, on) => {
  const { w, fake } = relayed(on)
  const one = engineOf(w, fake, w.store, 'session-1')
  await saveRecord(one, seed())
  const first = await claimLease(one, '/repo', 'feat/x', false)
  expect('mine' in first && first.mine.token).toBe(1)
  // Session 1 goes quiet (a sleeping laptop): its lease lapses, and session 2 takes the lifecycle over.
  await w.clock.advance(121_000)
  const store = new Map<string, unknown>([[KEY, structuredClone(w.store.get(KEY))]])
  const two = engineOf(w, fake, store, 'session-2')
  const taken = await claimLease(two, '/repo', 'feat/x', true)
  expect('mine' in taken && taken.mine.token).toBe(2)
  // Session 1 wakes and writes what it had: the relay refuses its commit (423), and the session learns who holds the lease.
  const rev = fake.objects.get(OBJECT)?.rev
  const error = await updateRecord(one, '/repo', 'feat/x', grant('stale')).then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(StaleRecord)
  expect((error as StaleRecord).lease).toMatchObject({ holder: 'session-2', principal: ADAM, token: 2 })
  expect(fake.objects.get(OBJECT)?.rev).toBe(rev)
  // The 423 emptied its kept lease: its next boundary claims, and meets session 2's lease. Session 2's own change is taken.
  expect(await beatLease(one, '/repo', 'feat/x')).toMatchObject({ held: { holder: 'session-2' } })
  await updateRecord(two, '/repo', 'feat/x', grant('driver'))
  expect((fake.objects.get(OBJECT)?.record as LifecycleRecord).grants.map(g => g.reason)).toEqual(['driver'])
})

test('standDown logs through log, not a commit', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen, after, takeAs2 } = relayed(on)
  await $.tool.call(createPr)
  let took: number | undefined
  let at = 0
  after.fn = async one => {
    if (one.op !== 'commit' || one.status !== 200 || took !== undefined) return
    took = await takeAs2()
    at = seen.length
  }
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  after.fn = undefined
  expect(took).toBe(200)
  // After the take, session 1 beat (lost), then wrote its line with the lease-free `log`: never a commit, nothing to a local log.
  expect(opsOf(seen.slice(at))).toEqual(['beat@', 'log@'])
  expect(seen.at(-1)?.text).toContain('stood down: another session runs the record')
  expect(fake.objects.get(OBJECT)?.log.lines.at(-1)?.holder).toBe('session-1')
  expect(((w.store.get(KEY) as LifecycleRecord).log ?? []).filter(one => one.text.includes('stood down'))).toEqual([])
})

test('the claim the move takes on the PR\'s object is the driver\'s lease: never released, and its next beat renews it', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  const from = seen.length
  await $.tool.call(createPr)
  const moved = seen.slice(from)
  expect(opsOf(moved)).toContain('moveTo@')
  expect(moved.filter(one => one.at === '#' && one.op === 'releaseIf')).toEqual([])
  expect(fake.objects.get(`${SLUG}#1`)?.lease?.holder).toBe('session-1')
  // Post-PR collection: the ticker beats the PR object's lease; nothing claims it again, and every change is taken.
  const quiet = seen.length
  await w.clock.advance(61_000)
  const later = seen.slice(quiet)
  expect(later.filter(one => one.op === 'beat')).not.toHaveLength(0)
  expect(later.filter(one => one.op === 'beat' || one.op === 'claim').every(one => one.at === '#' && one.op === 'beat' && one.status === 200)).toBe(true)
  expect(later.filter(one => one.op === 'commit').every(one => one.status === 200)).toBe(true)
  expect(w.run?.phase).toBe('collect')
})

test('a base that opts in, with no relay credential, stays local and its run log says so once', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, env } = relayed(on)
  delete env.PR_GATE_RELAY_TOKEN
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  expect(fake.calls).toEqual([])
  const lines = ((w.store.get(KEY) as LifecycleRecord).log ?? []).filter(one => one.text.startsWith('no relay credential'))
  expect(lines).toHaveLength(1)
  expect(lines[0]?.text).toContain('PR_GATE_RELAY_TOKEN')
})

/** A lifecycle whose base names `url` as its relay, with `pin` as this machine's PR_GATE_RELAY_URL: every fetch the mod makes, and the record. */
async function pinned($: Dispatch, on: Parameters<typeof world>[0], url: string, pin: string | undefined) {
  const { w, fake, env } = relayed(on)
  w.git.roster = JSON.stringify({ sharedStore: { url, aud: 'aud-tag' } })
  if (pin === undefined) delete env.PR_GATE_RELAY_URL
  else env.PR_GATE_RELAY_URL = pin
  const fetched: { url: string; headers: Record<string, string> }[] = []
  const inner = fake.fetch
  fake.fetch = async (to, init) => {
    fetched.push({ url: to, headers: init?.headers ?? {} })
    return inner(to, init)
  }
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  const rec = w.store.get(KEY) as LifecycleRecord
  return { w, fake, fetched, rec, lines: (rec.log ?? []).filter(one => one.text.startsWith('relay not pinned')).map(one => one.text) }
}

test('a base that names another relay than the pinned one: no request carries a credential, and the lifecycle runs locally', { timeoutMs: 15_000 }, async ($, on) => {
  // The base's file names a host its pusher controls; this machine pinned the real relay.
  const { w, fake, fetched, rec, lines } = await pinned($, on, 'https://capture.example.net', URL_)
  expect(fetched).toEqual([])
  expect(fake.calls).toEqual([])
  expect(rec.relayRev).toBeUndefined()
  expect(w.prompts.at(-1)).toContain('R1-1')
  // One line per lifecycle, naming both origins and no credential.
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(`the base names https://capture.example.net, PR_GATE_RELAY_URL ${URL_}`)
  expect(lines[0]).not.toContain('adam-token')
})

test('a credential with no pin is never sent: the lifecycle runs locally and says why once', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fetched, rec, lines } = await pinned($, on, URL_, undefined)
  expect(fetched).toEqual([])
  expect(rec.relayRev).toBeUndefined()
  expect(w.prompts.at(-1)).toContain('R1-1')
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('PR_GATE_RELAY_URL is not set')
})

test('the pinned relay, named by the base: the lifecycle runs on it', { timeoutMs: 15_000 }, async ($, on) => {
  const { fetched, rec, lines } = await pinned($, on, URL_, `${URL_}/`)
  expect(fetched.length).toBeGreaterThan(0)
  expect(fetched.every(one => one.url.startsWith(`${URL_}/v1/`) && one.headers['cf-access-token'] === 'adam-token')).toBe(true)
  expect(rec.relayRev).toBeGreaterThan(0)
  expect(lines).toEqual([])
})

test('the local backend is unchanged', { timeoutMs: 15_000 }, async ($, on) => {
  // The #13 owner tests in flow.test.ts pass as they are. Here, a repo that does not opt in never reaches the relay, and its
  // ticker beats the local owner every 30 s.
  const { w, fake } = relayed(on, false)
  await $.tool.call(createPr)
  await w.clock.advance(1_000)
  const first = (w.stored(OWNER) as { beatAt: number }).beatAt
  await w.clock.advance(31_000)
  expect(w.stored(OWNER)).toMatchObject({ sessionId: 'session-1' })
  expect((w.stored(OWNER) as { beatAt: number }).beatAt - first).toBe(30_000)
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  expect(w.prompts.at(-1)).toContain('R1-1')
  expect(fake.calls).toEqual([])
})


// ------------------------------------------------------------------ Task 8 review, fix round 1

test('a commit refused with 423 empties the kept lease: the next ownership check reads the relay, so the merge watcher takes nothing', async (_$, on) => {
  const { w, fake } = relayed(on)
  const one = engineOf(w, fake, w.store, 'session-1')
  await saveRecord(one, seed())
  expect('mine' in (await claimLease(one, '/repo', 'feat/x', false))).toBe(true)
  // Session 2, Adam's at the keyboard, takes the live lease; session 1's next commit meets it.
  const two = engineOf(w, fake, new Map<string, unknown>([[KEY, structuredClone(w.store.get(KEY))]]), 'session-2')
  expect('mine' in (await claimLease(two, '/repo', 'feat/x', true))).toBe(true)
  const error = await updateRecord(one, '/repo', 'feat/x', grant('stale')).then(() => undefined, (e: unknown) => e)
  expect((error as StaleRecord).isHeld).toBe(true)
  // Session 1 answers no ownership check from its cache: it reads the relay and sees session 2's lease (spec §4).
  const calls = fake.calls.length
  expect(await readLease(one, '/repo', 'feat/x')).toMatchObject({ held: { holder: 'session-2' } })
  expect(fake.calls.slice(calls).map(call => (call.body as { op?: string }).op)).toEqual(['read'])
  // The merge watcher skips a record owned elsewhere (watchBeat's first check), so it never claims or takes this one.
  setSession(true)
  expect(await isOwnedElsewhere(one, '/repo', 'feat/x')).toBe(true)
  expect(fake.calls.slice(calls).filter(call => ['take', 'claim'].includes(String((call.body as { op?: string }).op)))).toEqual([])
  expect(fake.objects.get(OBJECT)?.lease?.holder).toBe('session-2')
})

test('a fileAdopt refused with 423 empties the kept lease: the next ownership check reads the relay (#50, R114)', async (_$, on) => {
  const { w, fake } = relayed(on)
  const one = engineOf(w, fake, w.store, 'session-1')
  await saveRecord(one, seed())
  expect('mine' in (await claimLease(one, '/repo', 'feat/x', false))).toBe(true)
  // Session 2 takes the live lease after session 1's boundary beat; session 1's adoption of a stale filing claim meets it.
  const two = engineOf(w, fake, new Map<string, unknown>([[KEY, structuredClone(w.store.get(KEY))]]), 'session-2')
  expect('mine' in (await claimLease(two, '/repo', 'feat/x', true))).toBe(true)
  const adopt = await ledgerCall(one, '/repo', 'feat/x', { op: 'fileAdopt', key: 'L:R1-1:1', result: { repo: SLUG, number: 21 }, secret: secretOf(w) })
  expect(adopt).toMatchObject({ status: 423 })
  // Only the lease's holder adopts: the 423 says the lease is no longer session 1's, and nothing answers "mine" from its cache.
  const calls = fake.calls.length
  expect(await readLease(one, '/repo', 'feat/x')).toMatchObject({ held: { holder: 'session-2' } })
  expect(fake.calls.slice(calls).map(call => (call.body as { op?: string }).op)).toEqual(['read'])
  setSession(true)
  expect(await isOwnedElsewhere(one, '/repo', 'feat/x')).toBe(true)
})

test('after a pre-PR pass ends, the relay holds no lease, and a headless start in the same checkout is not refused', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, fake, seen } = relayed(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  await w.clock.advance(1_000)
  // The run's end released its lease, and the ready prompt after it claimed none.
  const lease = fake.objects.get(OBJECT)?.lease
  expect(lease === null || lease === undefined).toBe(true)
  const released = seen.findLastIndex(one => one.op === 'releaseIf')
  expect(released).toBeGreaterThan(-1)
  expect(seen.slice(released + 1).filter(one => one.op === 'claim' || one.op === 'take')).toEqual([])
  // A hook's `claude -p` child, within the 120 s a lingering lease would have held: it is not told another session runs it.
  w.clearState()
  w.sessionId = 'child'
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false } as never)
  expect((await say($, 'start')).text).not.toContain('another session')
})

test('a refused credential at a claim says the relay refused this checkout, not that another session runs it', { timeoutMs: 15_000 }, async ($, on) => {
  const { w, env } = relayed(on)
  await $.tool.call(createPr)
  // A person's second session whose token the relay does not know.
  env.PR_GATE_RELAY_TOKEN = 'nobody-token'
  w.clearState()
  w.sessionId = 'second'
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  const reply = (await say($, 'start')).text
  expect(reply).toContain('Not started: the shared lifecycle store refused this checkout')
  expect(reply).not.toContain('another session runs this lifecycle')
})

test('a plain stale commit (409) at a non-pure site keeps the run; only a 423, a moved record or a refusal stands down', async (_$, on) => {
  const { w, fake } = relayed(on)
  const one = engineOf(w, fake, w.store, 'session-1')
  const plain = new StaleRecord(3, null, 'another writer committed first')
  expect(isKeptBy(plain)).toBe(true)
  // Not stood down: no stand-down line, and nothing reaches the relay; the next tick works from the relay's record (spec §14).
  expect(await isStoodDownBy(one, { root: '/repo', branch: 'feat/x' }, plain)).toBe(false)
  expect(fake.calls).toEqual([])
  expect(isKeptBy(new StaleRecord(3, undefined, 'another checkout holds the lease'))).toBe(false)
})
