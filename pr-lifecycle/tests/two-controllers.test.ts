import { expect, test } from 'claude-code/testing'
import type { MockClock, TestBody } from 'claude-code/testing'
import type { HttpInit, HttpResponse } from 'claude-code'

import { newRecord } from '../hooks/lifecycle'
import { fileIssues, isStoodDownBy } from '../hooks/round'
import { claimLease, forgetLeases, forgetOptIns, keptLease, recordKey, releaseLease, saveRecord, StaleRecord, updateRecord } from '../hooks/store'
import type { Finding, LifecycleRecord } from '../types'
import { PRINCIPALS } from './contract'
import { bodyText, fakeRelay } from './relay-fake'
import type { FakeRelay } from './relay-fake'
import { createPr, done, P1, review, TRAILER, turn, world } from './world'
import type { World } from './world'

// #29 Part B, Task 11 (spec §4, §7, §14): two controllers run one PR through the relay. Checkout A (`/repo`, session-1) and checkout B
// (`/repo-2`, session-2) share one fake relay, one fake GitHub and one clock, each with its own plugin store. A is the mod itself,
// driven through the test's `$`; B is the mod's own store and round code over its own engine stand-in. Where B must drive (dispatch a
// step), `$` is handed over to it: the world's store, session id and checkout root become B's, as a second session's mod would see them.
// Both sign in as Adam, so a person's take moves the lease between them (P(b)).

const URL_ = 'https://relay.example.org'
const SHARED = JSON.stringify({ sharedStore: { url: URL_, aud: 'aud-tag' } })
const SLUG = 'me/repo'
const BRANCH = 'feat/x'
const OBJECT = `${SLUG}@${BRANCH}`
const ROOT_A = '/repo'
const ROOT_B = '/repo-2'
const PR = 7
const PR_BRANCH = 'feat/y'
const PR_OBJECT = `${SLUG}#${PR}`
const MERGED = { kind: 'outside' } as const
const { ADAM, CODEX } = PRINCIPALS

type Dispatch = Parameters<TestBody>[0]
type Fetch = (url: string, init?: HttpInit) => Promise<HttpResponse>
/** One call the relay answered: the session that sent it, its op, the object (`@` a branch's, `#` a PR's) and the answer's status. */
type Seen = { by: string; op: string; at: string; status: number }
/** One checkout: its root, its session, its own plugin store, and the mod's engine as its store and round code see it. */
type Checkout = { root: string; sessionId: string; store: Map<string, unknown>; $: never }
type Two = { w: World; fake: FakeRelay; seen: Seen[]; after: { fn?: (one: Seen) => Promise<void> }; a: Checkout; b: Checkout }

/** The mod's own engine for `sessionId` over `store` (filing-ledger.test.ts has the same), with its relay calls through `fetch`. */
function engineOf(w: World, fetch: Fetch, store: Map<string, unknown>, sessionId: string): never {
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
    http: { fetch },
    env: { get: async (name: string) => ({ PR_GATE_RELAY_TOKEN: 'adam-token', PR_GATE_RELAY_URL: URL_ })[name] },
    session: { id: async () => sessionId },
    state: { get: async () => ({ value: null }), set: async () => ({ isSet: true }) },
    ui: { status: () => undefined, toast: () => undefined },
    store: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      delete: async (key: string) => void store.delete(key),
      keys: async () => [...store.keys()],
    },
  } as never
}

/**
 * Two checkouts of one repo that opts in on its base, on one relay and one GitHub. Every relay answer is tapped into `seen`, with the
 * session that asked, and `after.fn` runs right after one, before its caller reads it. A is the world's own session at first.
 */
function twoWorlds(on: Parameters<typeof world>[0]): Two {
  forgetOptIns()
  forgetLeases()
  const w = world(on)
  w.git.roster = SHARED
  const fake = fakeRelay(on, { clock: w.clock as unknown as MockClock, grants: { [SLUG]: { [ADAM]: 'operate', [CODEX]: 'operate' } } })
  on('env.get', (_$, e) => ({ value: ({ PR_GATE_RELAY_TOKEN: 'adam-token', PR_GATE_RELAY_URL: URL_ } as Record<string, string>)[e.name] }))
  const seen: Seen[] = []
  const after: Two['after'] = {}
  const real: Fetch = fake.fetch
  const tapped = (by: () => string): Fetch => async (url, init) => {
    const answer = await real(url, init)
    const op = (JSON.parse(bodyText(init) ?? '{}') as { op?: string }).op ?? ''
    const one: Seen = { by: by(), op, at: url.includes('/branch/') ? '@' : '#', status: answer.status }
    seen.push(one)
    await after.fn?.(one)
    return answer
  }
  // The mod's own fetches, as whichever session `$` is now.
  fake.fetch = tapped(() => w.sessionId)
  const a: Checkout = { root: ROOT_A, sessionId: 'session-1', store: w.store, $: undefined as never }
  a.$ = engineOf(w, tapped(() => a.sessionId), a.store, a.sessionId)
  const b: Checkout = { root: ROOT_B, sessionId: 'session-2', store: new Map(), $: undefined as never }
  b.$ = engineOf(w, tapped(() => b.sessionId), b.store, b.sessionId)
  return { w, fake, seen, after, a, b }
}

/** B's checkout learns the lifecycle: A's mirror of `branch`, as B's own (its root, none of A's secrets or kept state). */
function mirror(from: Checkout, to: Checkout, branch = BRANCH): void {
  const rec = from.store.get(recordKey(from.root, branch)) as LifecycleRecord
  to.store.set(recordKey(to.root, branch), { ...structuredClone(rec), root: to.root })
}

/** `$` becomes B's session: the mod now reads B's store, B's session id and B's checkout root, with no run of its own yet. */
async function handOver($: Dispatch, two: Two): Promise<void> {
  two.w.store = two.b.store
  two.w.git.toplevel = ROOT_B
  two.w.clearState()
  two.w.sessionId = two.b.sessionId
  await $.session.start({ cwd: ROOT_B, surface: 'terminal', isInteractive: true } as never)
}

const asPerson = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 120 } }
const say = ($: Dispatch, args: string) => $.command.run({ command: 'pr-gate', args, ...asPerson } as never) as Promise<{ text: string }>
const by = (seen: Seen[], sessionId: string): Seen[] => seen.filter(one => one.by === sessionId)
const opsOf = (seen: Seen[]): string[] => seen.map(one => `${one.op}${one.at}=${one.status}`)
const linesOf = (fake: FakeRelay, id = OBJECT) => fake.objects.get(id)?.log.lines ?? []
const fixed = (id: string) => `Fixed.\n${TRAILER}\n${JSON.stringify({ step: 'r1-fix', dispositions: [{ id, action: 'fixed', note: 'done' }] })}`
const grant = (reason: string) => (rec: LifecycleRecord): LifecycleRecord => ({ ...rec, grants: [...rec.grants, { n: 1, reason, head: rec.head, at: 1 }] })
const reasons = (rec: unknown): string[] => ((rec as LifecycleRecord | undefined)?.grants ?? []).map(one => one.reason)

const HELD: Finding = {
  id: 'R1-1',
  round: 1,
  source: 'codex-review',
  reviewer: 'codex',
  severity: 'P1',
  title: 'the cache is read before its lock',
  headSeen: 'a'.repeat(40),
  status: 'open',
  history: [],
}

const seed = (root: string, branch = BRANCH): LifecycleRecord =>
  newRecord({ root, branch, base: 'dev', head: 'a'.repeat(40), tier: 'standard', tierWhy: 'x', lane: 'full', allowance: 4, at: 1 })

/** A post-PR record of PR 7 (branch feat/y) with one P1 still holding, saved onto the relay by A, and A's claim of its lease. */
async function postPr(two: Two): Promise<LifecycleRecord> {
  const rec: LifecycleRecord = { ...seed(ROOT_A, PR_BRANCH), phase: 'post', pr: PR, slug: SLUG, findings: [HELD] }
  await saveRecord(two.a.$, rec)
  expect('mine' in (await claimLease(two.a.$, ROOT_A, PR_BRANCH, false))).toBe(true)
  return two.a.store.get(recordKey(ROOT_A, PR_BRANCH)) as LifecycleRecord
}

const recordIn = (c: Checkout, branch = PR_BRANCH): LifecycleRecord => c.store.get(recordKey(c.root, branch)) as LifecycleRecord
const findingIn = (c: Checkout): Finding | undefined => recordIn(c).findings.find(one => one.id === HELD.id)
const filingOf = (fake: FakeRelay, rec: LifecycleRecord) => fake.objects.get(PR_OBJECT)?.filings[`${rec.lifecycleId ?? ''}:${HELD.id}:1`]

for (const timing of ['after the waiver', 'after the issuance read but before the save']) {
  test(`R121: adoption in a second checkout ${timing} blocks the first checkout online and offline`, async ($, on) => {
    const two = twoWorlds(on)
    const { w, fake, a, b, seen, after } = two
    const merge = { tool: 'Bash' as const, command: 'gh pr merge 1 --merge' }
    w.gh.hasPr = true
    w.gh.mergeAnswer = 'fail'
    expect((await $.tool.call(merge)).deny).toBeDefined()
    let adopted = ''
    let heldByB: string | undefined
    const adopt = async () => {
      await handOver($, two)
      adopted = (await say($, 'start dev')).text
      if (timing === 'after the waiver') await w.clock.advance(2000)
      heldByB = (await $.tool.call(merge)).deny
      w.store = a.store
      w.git.toplevel = a.root
      w.clearState()
      w.sessionId = a.sessionId
    }
    if (timing !== 'after the waiver') after.fn = async one => {
      if (one.by !== a.sessionId || one.op !== 'read' || one.at !== '#') return
      after.fn = undefined
      await adopt()
    }
    expect((await say($, 'waive post checked')).text).toContain('waived post-PR review')
    expect(fake.objects.get(OBJECT)?.record).toMatchObject({ waivers: [{ scope: 'post', prAtIssue: 1 }] })
    expect(recordIn(a, BRANCH).relayKey).toBe('@feat/x')
    if (timing === 'after the waiver') await adopt()
    expect(adopted).toContain('adopted into post-PR review')
    expect(heldByB).toContain('post-PR round 1 owed')
    const target = structuredClone(fake.objects.get(`${SLUG}#1`))
    expect(target?.record).toMatchObject({ phase: 'post', pr: 1, waivers: [], findings: [] })
    if (timing === 'after the waiver') expect(target?.lease?.holder).toBe(b.sessionId)
    expect(recordIn(b, BRANCH).lifecycleId).not.toBe(recordIn(a, BRANCH).lifecycleId)
    const from = seen.length
    const held = []
    for (const offline of [true, false, true]) {
      fake.down = offline
      held.push((await $.tool.call(merge)).deny?.includes('confirm') ?? false)
    }
    expect(w.opened).toEqual([])
    expect(held).toEqual([true, true, true])
    expect(opsOf(seen.slice(from))).toEqual(['read@=200', 'read#=200'])
    expect(fake.objects.get(`${SLUG}#1`)).toEqual(target)
  })
}

async function stoppedPR($: Dispatch, on: Parameters<typeof world>[0], interactive = true) {
  const two = twoWorlds(on)
  const { w, a, b } = two
  await saveRecord(a.$, { ...seed(ROOT_A, PR_BRANCH), phase: 'post', postStatus: 'stopped', pr: PR, slug: SLUG })
  mirror(a, b, PR_BRANCH)
  w.git.branch = PR_BRANCH
  Object.assign(w.gh, { hasPr: true, pr: PR, headRef: PR_BRANCH })
  await $.session.start({ cwd: ROOT_A, surface: 'terminal', isInteractive: interactive } as never)
  two.seen.length = 0
  return two
}

test('a targeted resume never claims from an offline mirror or uses a mirror of another lifecycle', async ($, on) => {
  const { fake, seen, a, b, w } = await stoppedPR($, on)
  const before = JSON.stringify([...a.store])
  fake.down = true
  expect((await say($, 'resume #7')).text).toContain('relay unavailable')
  fake.down = false
  await updateRecord(b.$, ROOT_B, PR_BRANCH, rec => ({ ...rec, lifecycleId: 'new-id' }))
  expect((await say($, 'resume #7')).text).toContain('Not resumed')
  expect(JSON.stringify([...a.store])).toBe(before)
  expect(by(seen, a.sessionId).filter(one => !['read', 'list'].includes(one.op))).toEqual([])
  expect([w.git.fetches, w.spawned, w.prompts]).toEqual([[], [], []])
})

test('targeted resume respects a headless session’s live lease restriction', async ($, on) => {
  const { seen, a, b, w } = await stoppedPR($, on, false)
  await claimLease(b.$, ROOT_B, PR_BRANCH, true)
  expect((await say($, 'resume #7')).text).toContain('another session')
  expect(by(seen, a.sessionId).filter(one => !['read', 'list'].includes(one.op))).toEqual([])
  expect(w.run).toBeUndefined()
})

test('R117: targeted interactive resume waits for release, then claims the same relay object and logs exactly once', async ($, on) => {
  const { fake, seen, a, b, w } = await stoppedPR($, on)
  const id = recordIn(a).lifecycleId
  await claimLease(b.$, ROOT_B, PR_BRANCH, true)
  const held = await say($, 'resume #7')
  expect(held.text).toContain('Not resumed')
  expect(held.text).toContain('/pr-gate resume #7')
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe(b.sessionId)
  expect(w.run).toBeUndefined()
  expect(linesOf(fake, PR_OBJECT)).toEqual([])
  await releaseLease(b.$, ROOT_B, PR_BRANCH, await keptLease(b.$, ROOT_B, PR_BRANCH))
  expect((await say($, 'resume #7')).text).toContain('Lifecycle resumed')
  expect(w.run).toMatchObject({ root: ROOT_A, branch: PR_BRANCH, phase: 'collect' })
  expect(recordIn(a).lifecycleId).toBe(id)
  const mine = by(seen, a.sessionId)
  expect(mine.filter(one => one.op === 'take')).toEqual([])
  expect(opsOf(mine)).toContain('claim#=200')
  expect(opsOf(mine)).toContain('beat#=200')
  expect(linesOf(fake, PR_OBJECT).filter(line => line.text.includes('resume #7'))).toHaveLength(1)
})

for (const change of ['same', 'replacement', 'new lease', 'installing']) {
  test(`pane shared post waiver releases only its retained lease at delivery: ${change}`, async ($, on) => {
    const { fake, seen, a, b, w } = await stoppedPR($, on)
    expect((await say($, 'resume #7')).text).toContain('Lifecycle resumed')
    const ui = await $.ui.mount({
      plugin: 'pr-lifecycle', surface: 'terminal', component: 'Pane', requestId: 'pr-lifecycle',
      props: { title: 'PR lifecycle', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { top: 0, bodyRows: 40, rows: 40 } as never, view: {} as never },
    })
    await ui.press({ key: 'waive-post' })
    await ui.input({ key: 'reason', text: 'checked' })
    expect(w.run?.status).toBe('waived')
    const held = fake.objects.get(PR_OBJECT)?.lease
    expect(held?.holder).toBe(a.sessionId)
    if (change !== 'same') await updateRecord(a.$, ROOT_A, PR_BRANCH, rec => ({ ...rec, lifecycleId: 'L2', waivers: [] }))
    const acquired = change === 'new lease' || change === 'installing'
    let release!: () => void
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const resume = new Promise<void>(resolve => { release = resolve })
    let starting: Promise<{ text: string }> | undefined
    if (acquired) {
      await claimLease(b.$, ROOT_B, PR_BRANCH, true)
      if (change === 'installing') {
        w.gh.onPrView = async () => {
          w.gh.onPrView = undefined
          entered()
          await resume
        }
        starting = say($, 'resume')
        await waiting
      } else {
        expect((await say($, 'resume')).text).toContain('Lifecycle resumed')
        expect(w.run).toMatchObject({ status: 'running', lifecycleId: 'L2' })
      }
      expect(fake.objects.get(PR_OBJECT)?.lease?.token).not.toBe(held?.token)
    }
    const current = fake.objects.get(PR_OBJECT)?.lease
    const before = seen.length
    await w.clock.advance(1000)
    expect(w.prompts).toHaveLength(change === 'same' ? 1 : 0)
    if (acquired) {
      expect(fake.objects.get(PR_OBJECT)?.lease).toMatchObject({ holder: a.sessionId, token: current?.token })
    } else expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
    expect(seen.slice(before).filter(one => one.op === 'releaseIf')).toHaveLength(acquired ? 0 : 1)
    expect(seen.some(one => one.op === 'release')).toBe(false)
    release()
    if (starting) expect((await starting).text).toContain('Lifecycle resumed')
    await ui.unmount()
  })
}

for (const action of ['stop', 'waive-post']) {
  test(`pane ${action} keeps its original lease when allow takes a new one between save and finish`, async ($, on) => {
    const { fake, a, w, seen } = await stoppedPR($, on)
    expect((await say($, 'resume #7')).text).toContain('Lifecycle resumed')
    const ui = await $.ui.mount({
      plugin: 'pr-lifecycle', surface: 'terminal', component: 'Pane', requestId: 'pr-lifecycle',
      props: { title: 'PR lifecycle', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { top: 0, bodyRows: 40, rows: 40 } as never, view: {} as never },
    })
    const before = seen.length
    const original = fake.objects.get(PR_OBJECT)?.lease?.token
    let replacement: number | undefined
    w.beforeRead = async key => {
      if (key !== recordKey(ROOT_A, PR_BRANCH)) return
      const stored = recordIn(a)
      if (action === 'stop' ? stored.attempts === 0 : !stored.waivers.length) return
      w.beforeRead = undefined
      await say($, 'allow 1 replacement')
      replacement = fake.objects.get(PR_OBJECT)?.lease?.token
    }
    await ui.press({ key: action })
    if (action !== 'stop') await ui.input({ key: 'reason', text: 'checked' })
    expect(replacement).toBeGreaterThan(original ?? Infinity)
    expect(w.run?.status).toBe(action === 'stop' ? 'stopped' : 'waived')
    await w.clock.advance(2000)
    expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(replacement)
    expect(opsOf(seen.slice(before))).not.toContain('releaseIf#=200')
    await ui.unmount()
  })

  for (const timing of ['none', 'before delivery', 'in flight']) {
    test(`pane ${action} releases the confirming beat's identity only (same-session take: ${timing})`, async ($, on) => {
      const { fake, a, w, seen } = await stoppedPR($, on)
      expect((await say($, 'resume #7')).text).toContain('Lifecycle resumed')
      const ui = await $.ui.mount({
        plugin: 'pr-lifecycle', surface: 'desktop', component: 'Pane', requestId: 'pr-lifecycle',
        props: { title: 'PR lifecycle', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { top: 0, bodyRows: 40, rows: 40 } as never, view: {} as never },
      })
      await ui.press({ key: action })
      if (action !== 'stop') await ui.input({ key: 'reason', text: 'checked' })
      expect(w.run?.status).toBe(action === 'stop' ? 'stopped' : 'waived')
      const held = fake.objects.get(PR_OBJECT)?.lease
      expect(held?.holder).toBe(a.sessionId)
      if (timing !== 'none') await updateRecord(a.$, ROOT_A, PR_BRANCH, rec => ({ ...rec, lifecycleId: 'L2', waivers: [] }))
      const replace = async () => {
        await claimLease(a.$, ROOT_A, PR_BRANCH, true)
        expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe((held?.token ?? 0) + 1)
      }
      if (timing === 'before delivery') await replace()
      const fetch = fake.fetch
      fake.fetch = async (url, init) => {
        const op = JSON.parse(bodyText(init) ?? '{}').op
        if (timing === 'in flight' && (op === 'releaseIf' || op === 'release')) await replace()
        return fetch(url, init)
      }
      const from = seen.length
      await w.clock.advance(2000)
      const delivered = opsOf(seen.slice(from))
      expect(w.prompts).toHaveLength(timing === 'none' ? 1 : 0)
      if (timing === 'none') {
        expect(delivered).toContain('releaseIf#=200')
        expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
      } else {
        if (timing === 'in flight') expect(delivered).toContain('releaseIf#=409')
        expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe((held?.token ?? 0) + 1)
        expect((await keptLease(a.$, ROOT_A, PR_BRANCH))?.token).toBe((held?.token ?? 0) + 1)
      }
      await ui.unmount()
    })
  }
}

test('R105: ordinary interactive resume still takes a live same-principal lease', async ($, on) => {
  const { fake, seen, a, b, w } = await stoppedPR($, on)
  await claimLease(b.$, ROOT_B, PR_BRANCH, true)
  expect((await say($, 'resume')).text).toContain('Lifecycle resumed')
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe(a.sessionId)
  expect(by(seen, a.sessionId).filter(one => one.op === 'take')).toHaveLength(1)
  expect(w.run).toMatchObject({ root: ROOT_A, branch: PR_BRANCH, phase: 'collect' })
})

test('R117: a third holder between the last read and claim cannot be evicted by explicit resume', async ($, on) => {
  const { fake, a, b, w } = await stoppedPR($, on)
  await claimLease(b.$, ROOT_B, PR_BRANCH, true)
  const fetch = fake.fetch
  const c: Checkout = { root: '/repo-3', sessionId: 'session-3', store: new Map(), $: undefined as never }
  c.$ = engineOf(w, fetch, c.store, c.sessionId)
  mirror(a, c, PR_BRANCH)
  let observed = false
  fake.fetch = async (url, init) => {
    if (['take', 'claim'].includes(JSON.parse(bodyText(init) ?? '{}').op)) {
      await claimLease(c.$, c.root, PR_BRANCH, true)
      observed = fake.objects.get(PR_OBJECT)?.lease?.holder === c.sessionId
    }
    return fetch(url, init)
  }
  const answer = await say($, 'resume #7')
  expect(observed).toBe(true)
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe(c.sessionId)
  expect(answer.text).toContain('Not resumed')
  expect(w.run).toBeUndefined()
  expect([w.spawned, w.prompts]).toEqual([[], []])
})

test('R117: a cached lease cannot dispatch after takeover and a relay outage', async ($, on) => {
  const { fake, b, w } = await stoppedPR($, on)
  w.git.roster = JSON.stringify({ ...JSON.parse(SHARED), checks: [], waitCapMinutes: 1 })
  expect((await say($, 'resume #7')).text).toContain('Lifecycle resumed')
  await claimLease(b.$, ROOT_B, PR_BRANCH, true)
  fake.down = true
  await w.clock.advance(90_000)
  expect([w.spawned, w.prompts]).toEqual([[], []])
  expect(w.run?.status).not.toBe('running')
  expect(w.toasts.join(' ')).toContain('/pr-gate resume #7')
})

test('R117: the targeted reviewer needs a positive beat even immediately after a successful poll boundary', async ($, on) => {
  const { fake, w } = await stoppedPR($, on)
  w.git.roster = JSON.stringify({ ...JSON.parse(SHARED), checks: [], waitCapMinutes: 1 })
  await say($, 'resume #7')
  let lost = false
  w.gh.onPrView = () => {
    if (w.run?.phase !== 'review') return
    lost = true
    fake.down = true
  }
  await w.clock.advance(90_000)
  expect(lost).toBe(true)
  expect([w.spawned, w.prompts]).toEqual([[], []])
  expect(w.run?.status).not.toBe('running')
})

test('R117: a targeted automatic second round stays shared and cannot launch an offline review', async ($, on) => {
  const { fake, w } = await stoppedPR($, on)
  w.git.roster = JSON.stringify({ ...JSON.parse(SHARED), reviewers: ['claude[bot]'], checks: [], waitCapMinutes: 1 })
  w.gh.reviews = [{ id: 5, user: { login: 'claude[bot]' }, state: 'COMMENTED', body: '', commit_id: w.git.head, submitted_at: '1970-01-01T00:00:15Z' }]
  w.gh.comments = [{
    id: 11, user: { login: 'claude[bot]' }, body: '**P2** close the file', path: 'src/app.ts', line: 3, commit_id: w.git.head, created_at: '1970-01-01T00:00:15Z',
  }]
  await say($, 'resume #7')
  await w.clock.advance(30_000)
  expect(w.prompts.at(-1)).toContain('G1-1')
  w.git.head = 'b'.repeat(40)
  w.gh.prHead = w.git.head
  const dispositions = [{ id: 'G1-1', action: 'fixed', severity: 'P2', replyId: '991' }]
  await done($, turn(`ok\n${TRAILER}\n${JSON.stringify({ step: 'r1-triage', dispositions })}`))
  const verdict = { step: 'r1-verify', verdicts: [{ id: 'G1-1', holds: true }] }
  await done($, turn(`v\n${TRAILER}\n${JSON.stringify(verdict)}`, 'agent-1'))
  expect(w.run).toMatchObject({ phase: 'collect', round: 2, resumeTarget: { head: w.git.head, isShared: true } })
  fake.down = true
  await w.clock.advance(90_000)
  expect(w.spawned).toHaveLength(1)
  expect(w.run?.status).not.toBe('running')
})

test('R117: a merge seen during explicit collection cannot file an issue after the relay goes away', async ($, on) => {
  const { fake, w, a } = await stoppedPR($, on)
  await updateRecord(a.$, ROOT_A, PR_BRANCH, rec => ({ ...rec, findings: [HELD] }))
  await say($, 'resume #7')
  w.gh.state = 'MERGED'
  w.gh.onLabelCreate = () => { fake.down = true }
  await w.clock.advance(30_000)
  expect(w.gh.labelled).toHaveLength(1)
  expect(w.gh.filed).toEqual([])
  expect(w.prompts).toEqual([])
  expect(recordIn(a).phase).not.toBe('archived')
})

for (const reason of ['waived', 'stale']) {
  test(`R117: a suppressed ${reason} terminal report releases its shared lease`, async ($, on) => {
    const { fake, w, a, seen } = await stoppedPR($, on)
    w.git.roster = JSON.stringify({ ...JSON.parse(SHARED), reviewers: ['claude[bot]'], checks: [] })
    w.gh.reviews = [{ id: 5, user: { login: 'claude[bot]' }, state: 'COMMENTED', body: '', commit_id: w.git.head, submitted_at: '1970-01-01T00:00:15Z' }]
    w.gh.comments = [{
      id: 11, user: { login: 'claude[bot]' }, body: '**P1** close the file', path: 'src/app.ts', line: 3, commit_id: w.git.head, created_at: '1970-01-01T00:00:15Z',
    }]
    await say($, 'resume #7')
    await w.clock.advance(30_000)
    const unanswered = turn(`ok\n${TRAILER}\n${JSON.stringify({ step: 'r1-triage', dispositions: [] })}`)
    await done($, unanswered)
    await w.clock.advance(1000)
    const sent = w.prompts.length
    let changed = false
    w.gh.onChecks = async () => {
      if (w.run?.status !== 'blocked') return
      changed = true
      await updateRecord(a.$, ROOT_A, PR_BRANCH, rec => reason === 'waived'
        ? { ...rec, waivers: [...rec.waivers, { scope: 'post', head: rec.head, reason: 'waived', by: 'person', at: 31_000 }] }
        : { ...rec, postStatus: 'stopped' })
    }
    await done($, unanswered)
    expect(changed).toBe(true)
    expect(w.prompts).toHaveLength(sent)
    expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
    expect(opsOf(seen).at(-1)).toBe('releaseIf#=200')
  })
}

test('R119: a resumed round retains its original claim when the same session takes again before completion', async ($, on) => {
  const { fake, a, w } = await stoppedPR($, on)
  w.git.roster = JSON.stringify({ ...JSON.parse(SHARED), checks: [], waitCapMinutes: 1 })
  await say($, 'resume #7')
  await w.clock.advance(90_000)
  expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(1)
  await claimLease(a.$, ROOT_A, PR_BRANCH, true)
  await done($, turn(review('r1-review', 'PASS'), 'agent-1'))
  await w.clock.advance(2000)
  expect(w.run?.status).toBe('passed')
  expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(2)
  expect(await keptLease(a.$, ROOT_A, PR_BRANCH)).toMatchObject({ token: 2 })
})

test('R119: the person’s Stop notice releases the lease it took so another session can claim immediately', async ($, on) => {
  const { fake, b, w } = await stoppedPR($, on)
  await say($, 'resume #7')
  await say($, 'stop')
  expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(2)
  await w.clock.advance(2000)
  expect(w.prompts.at(-1)).toContain('stopped the gate')
  expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
  expect(await claimLease(b.$, ROOT_B, PR_BRANCH, false)).toMatchObject({ mine: { token: 3 } })
})

for (const command of ['waive post maintenance', 'reset']) {
  test(`R119: ${command} cleans up its own fresh claim on the resumed run`, async ($, on) => {
    const { fake, w, seen } = await stoppedPR($, on)
    await say($, 'resume #7')
    const from = seen.length
    await say($, command)
    await w.clock.advance(2000)
    expect(w.run?.status).not.toBe('running')
    const acquired = opsOf(seen.slice(from).filter(one => one.op === 'take' || one.op === 'claim'))
    expect(acquired).toEqual([command === 'reset' ? 'take#=200' : 'claim#=200'])
    expect(opsOf(seen.slice(from))).toContain('releaseIf#=200')
    expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
  })
}

test('R119: queued resume cleanup cannot release a same-session replacement during its final heartbeat', async ($, on) => {
  const { fake, a, w, after } = await stoppedPR($, on)
  w.git.roster = JSON.stringify({ ...JSON.parse(SHARED), checks: [], waitCapMinutes: 1 })
  await say($, 'resume #7')
  await w.clock.advance(90_000)
  const first = fake.objects.get(PR_OBJECT)?.lease?.token
  expect(first).toBe(1)
  after.fn = async one => {
    if (w.run?.status !== 'passed' || one.op !== 'beat') return
    after.fn = undefined
    await claimLease(a.$, ROOT_A, PR_BRANCH, true)
  }
  await done($, turn(review('r1-review', 'PASS'), 'agent-1'))
  await w.clock.advance(2000)
  expect(after.fn).toBeUndefined()
  expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(2)
  expect(await keptLease(a.$, ROOT_A, PR_BRANCH)).toMatchObject({ token: 2 })
})

for (const offline of [false, true]) {
  test(`R117: a shared continuation needs a confirmed heartbeat for its final prompt (offline: ${offline})`, async ($, on) => {
    const { fake, w, seen } = await stoppedPR($, on)
    w.git.roster = JSON.stringify({ ...JSON.parse(SHARED), checks: [], waitCapMinutes: 1 })
    await say($, 'resume #7')
    await w.clock.advance(90_000)
    expect(w.spawned).toHaveLength(1)
    seen.length = 0
    w.gh.onPrView = () => {
      if (w.run?.status === 'passed') fake.down = offline
    }
    await done($, turn(review('r1-review', 'PASS'), 'agent-1'))
    await w.clock.advance(2000)
    expect(w.prompts).toHaveLength(offline ? 0 : 1)
    if (!offline) {
      expect(opsOf(seen).slice(-2)).toEqual(['beat#=200', 'releaseIf#=200'])
      expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
    }
  })
}

test('a controller taking the lease after the resume commit fences the first dispatch', async ($, on) => {
  const { after, a, b, w, fake } = await stoppedPR($, on)
  after.fn = async one => {
    if (one.op !== 'commit' || one.by !== a.sessionId) return
    after.fn = undefined
    await claimLease(b.$, ROOT_B, PR_BRANCH, true)
  }
  expect((await say($, 'resume #7')).text).toContain('Not resumed')
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe(b.sessionId)
  expect(recordIn(a).postStatus).toBe('stopped')
  expect(w.run?.status).not.toBe('running')
  expect([w.spawned, w.prompts]).toEqual([[], []])
})

test('R119: the first checkout check refusing after a targeted claim releases it without starting a run', async ($, on) => {
  const { after, a, w, fake, seen } = await stoppedPR($, on)
  after.fn = async one => {
    if (one.op !== 'claim' || one.by !== a.sessionId) return
    after.fn = undefined
    w.git.branch = 'another'
  }
  expect((await say($, 'resume #7')).text).toContain('Not resumed')
  expect(after.fn).toBeUndefined()
  expect(fake.objects.get(PR_OBJECT)?.lease).toBeNull()
  expect(opsOf(seen).slice(-2)).toEqual(['claim#=200', 'releaseIf#=200'])
  expect(w.run).toBeUndefined()
  expect([w.spawned, w.prompts]).toEqual([[], []])
})

test('R119: a cancelled targeted start releases only its own claim', async ($, on) => {
  const { after, a, w, fake } = await stoppedPR($, on)
  after.fn = async one => {
    if (one.op !== 'commit' || one.by !== a.sessionId) return
    after.fn = undefined
    await claimLease(a.$, ROOT_A, PR_BRANCH, true)
    w.git.branch = 'another'
  }
  expect((await say($, 'resume #7')).text).toContain('Not resumed')
  expect(after.fn).toBeUndefined()
  expect(fake.objects.get(PR_OBJECT)?.lease?.token).toBe(2)
  expect(await keptLease(a.$, ROOT_A, PR_BRANCH)).toMatchObject({ token: 2 })
  expect([w.spawned, w.prompts]).toEqual([[], []])
})

test('resume does not take back a lease lost during scope, even with an unexpired cached lease', async ($, on) => {
  const { a, b, w, fake, seen } = await stoppedPR($, on)
  await claimLease(a.$, ROOT_A, PR_BRANCH, true)
  seen.length = 0
  w.git.onFetch = async () => {
    w.git.onFetch = undefined
    await claimLease(b.$, ROOT_B, PR_BRANCH, true)
  }
  expect((await say($, 'resume #7')).text).toContain('Not resumed')
  expect(fake.objects.get(PR_OBJECT)?.lease?.holder).toBe(b.sessionId)
  expect(by(seen, a.sessionId).filter(one => !['read', 'list'].includes(one.op))).toEqual([])
  expect(recordIn(a).postStatus).toBe('stopped')
  expect(w.run).toBeUndefined()
})

test('a refused targeted lease starts no work and writes no command to the relay', async ($, on) => {
  const { fake, seen, w, a } = await stoppedPR($, on)
  fake.grant(ADAM, SLUG, 'read')
  expect((await say($, 'resume #7')).text).toContain('refused')
  expect(by(seen, a.sessionId).filter(one => one.op === 'commit' || one.op === 'log')).toEqual([])
  expect(w.run).toBeUndefined()
  expect([w.spawned, w.prompts]).toEqual([[], []])
})

test('no new dispatch after a takeover; an acknowledged action may finish, its commit is refused, its filing goes through the ledger', { timeoutMs: 15_000 }, async ($, on) => {
  const two = twoWorlds(on)
  const { w, fake, seen, after, a, b } = two
  await $.session.start({ cwd: ROOT_A, surface: 'terminal', isInteractive: true } as never)
  await $.tool.call(createPr)
  expect(w.spawned).toHaveLength(1)
  // B, Adam at his other checkout, takes the lease the moment A's boundary beat before the fix prompt is acknowledged.
  let took: unknown
  let isCommitted = false
  after.fn = async one => {
    if (one.by !== a.sessionId || took !== undefined) return
    if (one.op === 'commit' && one.status === 200) isCommitted = true
    else if (isCommitted && one.op === 'beat' && one.status === 200) {
      mirror(a, b)
      took = await claimLease(b.$, ROOT_B, BRANCH, true)
    }
  }
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  after.fn = undefined
  expect(took).toMatchObject({ mine: { holder: b.sessionId, principal: ADAM, token: 2 } })
  // The acknowledged action went out: A's fix prompt, sent under the beat the relay answered before the take.
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('R1-1')
  // It finishes. A's next commit is refused (423), and A starts nothing more: no prompt, no sub-agent, no run.
  const from = seen.length
  w.git.head = 'd'.repeat(40)
  await done($, turn(fixed('R1-1')))
  const late = by(seen.slice(from), a.sessionId)
  expect(late.filter(one => one.op === 'commit').map(one => one.status)).toEqual([423])
  expect(late.filter(one => ['take', 'claim'].includes(one.op))).toEqual([])
  expect(w.prompts).toHaveLength(1)
  expect(w.spawned).toHaveLength(1)
  expect(w.run).toBeNull()
  expect(fake.objects.get(OBJECT)?.lease).toMatchObject({ holder: b.sessionId, token: 2 })
  // The new holder dispatches: B's mod resumes the lifecycle from the relay's record and spawns its review.
  await handOver($, two)
  const resumed = seen.length
  expect((await say($, 'start')).text).toContain('Lifecycle resumed for feat/x')
  expect(w.spawned).toHaveLength(2)
  expect(w.run?.root).toBe(ROOT_B)
  expect(by(seen.slice(resumed), b.sessionId).filter(one => one.op === 'commit' || one.op === 'beat').every(one => one.status === 200)).toBe(true)

  // The filing: A holds PR 7's lease and files the finding; B takes the lease while A's POST is in flight (its boundary acknowledged).
  const rec = await postPr(two)
  let isTaken = false
  w.gh.onIssue = async () => {
    if (isTaken) return
    isTaken = true
    mirror(a, b, PR_BRANCH)
    expect(await claimLease(b.$, ROOT_B, PR_BRANCH, true)).toMatchObject({ mine: { holder: b.sessionId } })
  }
  const filing = seen.length
  expect(await fileIssues(a.$, recordIn(a), MERGED)).toBeUndefined()
  w.gh.onIssue = undefined
  // A's POST and its fileDone landed (the ledger is fenced by the filing secret, not the lease); its record's save was refused (423).
  expect(w.gh.filed).toHaveLength(1)
  expect(filingOf(fake, rec)).toMatchObject({ state: 'done', result: { number: 21 } })
  const mine = by(seen.slice(filing), a.sessionId)
  expect(mine.filter(one => one.op === 'fileDone').map(one => one.status)).toEqual([200])
  expect(mine.filter(one => one.op === 'commit').at(-1)?.status).toBe(423)
  // B's own pass finds A's issue by its mark and the ledger's done filing: no second POST, and B's record names #21.
  await fileIssues(b.$, recordIn(b), MERGED)
  expect(w.gh.filed).toHaveLength(1)
  expect(findingIn(b)?.followUp).toBe('#21')
  expect(filingOf(fake, rec)).toMatchObject({ state: 'done', result: { number: 21 } })
})

test('the other stands down', { timeoutMs: 15_000 }, async ($, on) => {
  const two = twoWorlds(on)
  const { w, fake, seen, a, b } = two
  await $.session.start({ cwd: ROOT_A, surface: 'terminal', isInteractive: true } as never)
  await $.tool.call(createPr)
  expect(w.spawned).toHaveLength(1)
  // B's half is driven at engine level, through the mod's own store and round code (claimLease, updateRecord, isStoodDownBy) over B's
  // engine, not by a second instance of the mod. B, a headless session in its own checkout, only claims: A's live lease holds it off,
  // B's change is refused, and B stands down.
  mirror(a, b)
  const lease = fake.objects.get(OBJECT)?.lease
  expect(await claimLease(b.$, ROOT_B, BRANCH, false)).toMatchObject({ held: { holder: a.sessionId } })
  const error = await updateRecord(b.$, ROOT_B, BRANCH, grant('b')).then(() => undefined, (e: unknown) => e)
  expect((error as StaleRecord).isHeld).toBe(true)
  expect(await isStoodDownBy(b.$, { root: ROOT_B, branch: BRANCH }, error)).toBe(true)
  expect(fake.objects.get(OBJECT)?.lease).toEqual(lease)
  expect(reasons(fake.objects.get(OBJECT)?.record)).toEqual([])
  expect(linesOf(fake).filter(one => one.text.includes('stood down')).map(one => one.holder)).toEqual([b.sessionId])
  // A drives on: its review's result is taken, and its fix prompt goes out.
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  expect(w.prompts).toHaveLength(1)
  expect(w.run?.status).toBe('running')
  // Then Adam, at B's checkout, takes the lease. A's ticker's next beat is lost (409): A stands down, through `log`, and starts nothing.
  expect(await claimLease(b.$, ROOT_B, BRANCH, true)).toMatchObject({ mine: { holder: b.sessionId } })
  const from = seen.length
  await w.clock.advance(61_000)
  const lost = by(seen.slice(from), a.sessionId)
  expect(opsOf(lost.filter(one => ['beat', 'commit', 'log'].includes(one.op)))).toEqual(['beat@=409', 'log@=200'])
  expect(w.run).toBeNull()
  expect(w.prompts).toHaveLength(1)
  expect(w.spawned).toHaveLength(1)
  expect(linesOf(fake).filter(one => one.text.includes('stood down')).map(one => one.holder)).toEqual([b.sessionId, a.sessionId])
  // B now drives alone: its mod resumes the lifecycle and dispatches, and every beat and commit it sends is taken.
  await handOver($, two)
  const resumed = seen.length
  await say($, 'start')
  expect(w.spawned).toHaveLength(2)
  await w.clock.advance(61_000)
  const driving = seen.slice(resumed)
  expect(driving.every(one => one.by === b.sessionId)).toBe(true)
  expect(driving.filter(one => one.op === 'commit' || one.op === 'beat').every(one => one.status === 200)).toBe(true)
  expect(fake.objects.get(OBJECT)?.lease?.holder).toBe(b.sessionId)
})

test('a takeover after a lapse fences out the old holder\'s commit', { timeoutMs: 15_000 }, async (_$, on) => {
  // Both checkouts through the mod's store code (the mod's own ticker would never let A's lease lapse while the clock runs).
  const { w, fake, a, b } = twoWorlds(on)
  await saveRecord(a.$, seed(ROOT_A))
  expect(await claimLease(a.$, ROOT_A, BRANCH, false)).toMatchObject({ mine: { token: 1 } })
  // A goes quiet (a sleeping laptop): its lease lapses, and B, in its own checkout, takes the lifecycle over with a higher token.
  await w.clock.advance(121_000)
  mirror(a, b)
  expect(await claimLease(b.$, ROOT_B, BRANCH, false)).toMatchObject({ mine: { holder: b.sessionId, token: 2 } })
  // A wakes and writes what it had: refused (423) with B's lease named, and the relay's record and rev stay as they were.
  const rev = fake.objects.get(OBJECT)?.rev
  const error = await updateRecord(a.$, ROOT_A, BRANCH, grant('stale')).then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(StaleRecord)
  expect((error as StaleRecord).isHeld).toBe(true)
  expect((error as StaleRecord).lease).toMatchObject({ holder: b.sessionId, principal: ADAM, token: 2 })
  expect(fake.objects.get(OBJECT)?.rev).toBe(rev)
  // A's own claim now meets B's lease; B's change lands, and only B's.
  expect(await claimLease(a.$, ROOT_A, BRANCH, false)).toMatchObject({ held: { holder: b.sessionId } })
  await updateRecord(b.$, ROOT_B, BRANCH, grant('driver'))
  expect(reasons(fake.objects.get(OBJECT)?.record)).toEqual(['driver'])
  expect(fake.objects.get(OBJECT)?.rev).toBe((rev ?? 0) + 1)
})

test('neither files a finding twice', { timeoutMs: 15_000 }, async (_$, on) => {
  const two = twoWorlds(on)
  const { w, fake, seen, a, b } = two
  const rec = await postPr(two)
  // Both checkouts run a filing pass at once: B's starts while A's POST is in flight. B holds no lease, so it files nothing.
  let isRacing = false
  w.gh.onIssue = async () => {
    if (isRacing) return
    isRacing = true
    mirror(a, b, PR_BRANCH)
    expect(await fileIssues(b.$, recordIn(b), MERGED)).toBeUndefined()
  }
  await fileIssues(a.$, recordIn(a), MERGED)
  w.gh.onIssue = undefined
  expect(isRacing).toBe(true)
  expect(w.gh.filed).toHaveLength(1)
  expect(findingIn(a)?.followUp).toBe('#21')
  expect(filingOf(fake, rec)).toMatchObject({ state: 'done', result: { number: 21 } })
  // A's run ends and releases the lease; B claims it and runs its pass again, with no followUp in its record yet. It doesn't POST.
  await releaseLease(a.$, ROOT_A, PR_BRANCH, await keptLease(a.$, ROOT_A, PR_BRANCH))
  expect(await claimLease(b.$, ROOT_B, PR_BRANCH, false)).toMatchObject({ mine: { holder: b.sessionId } })
  expect(findingIn(b)?.followUp).toBeUndefined()
  const from = seen.length
  await fileIssues(b.$, recordIn(b), MERGED)
  expect(w.gh.filed).toHaveLength(1)
  expect(findingIn(b)?.followUp).toBe('#21')
  expect(seen.slice(from).filter(one => one.op === 'fileDone')).toEqual([])
  expect(filingOf(fake, rec)).toMatchObject({ state: 'done', result: { number: 21 } })
  expect(Object.keys(fake.objects.get(PR_OBJECT)?.filings ?? {})).toHaveLength(1)
})

test('a stale startGate commit (409) is not retried and a second start recovers', { timeoutMs: 15_000 }, async ($, on) => {
  const two = twoWorlds(on)
  const { w, fake, seen, after, a, b } = two
  // B started the lifecycle earlier and left it; A's checkout holds a mirror of it at the relay's rev 1.
  await saveRecord(b.$, seed(ROOT_B))
  mirror(b, a)
  expect(fake.objects.get(OBJECT)?.rev).toBe(1)
  await $.session.start({ cwd: ROOT_A, surface: 'terminal', isInteractive: true } as never)
  // Between A's start taking the lease and reading the record, and its commit, B takes the lease, commits a change and releases it again.
  let isWritten = false
  let hasTaken = false
  after.fn = async one => {
    if (one.by !== a.sessionId || isWritten) return
    if (one.op === 'take' || one.op === 'claim') hasTaken = true
    if (one.op !== 'read' || !hasTaken) return
    isWritten = true
    expect(await claimLease(b.$, ROOT_B, BRANCH, true)).toMatchObject({ mine: { holder: b.sessionId } })
    await updateRecord(b.$, ROOT_B, BRANCH, grant('b'))
    await releaseLease(b.$, ROOT_B, BRANCH, await keptLease(b.$, ROOT_B, BRANCH))
  }
  const from = seen.length
  const reply = (await say($, 'start')).text
  after.fn = undefined
  expect(isWritten).toBe(true)
  // A's commit met rev 2 (409). It is not sent again: nothing is saved, nothing is dispatched, and the person is told to start again.
  expect(by(seen.slice(from), a.sessionId).filter(one => one.op === 'commit').map(one => one.status)).toEqual([409])
  expect(reply).toContain('Not started: another writer changed the shared lifecycle record meanwhile')
  expect(w.spawned).toEqual([])
  expect(w.run ?? null).toBeNull()
  expect(fake.objects.get(OBJECT)?.rev).toBe(2)
  expect(reasons(fake.objects.get(OBJECT)?.record)).toEqual(['b'])
  // A second /pr-gate start recovers. It is not the ticker: the failed start left no run for a tick to drive, so the path that keeps
  // a run through a plain 409 is not driven here. The start works from the relay's record, B's change in it: A's commit lands at rev 3.
  const next = seen.length
  expect((await say($, 'start')).text).toContain('Lifecycle resumed for feat/x')
  expect(by(seen.slice(next), a.sessionId).filter(one => one.op === 'commit').map(one => one.status)).toEqual([200])
  expect(fake.objects.get(OBJECT)?.rev).toBe(3)
  expect(reasons(fake.objects.get(OBJECT)?.record)).toEqual(['b'])
  expect(w.spawned).toHaveLength(1)
  expect(fake.objects.get(OBJECT)?.lease?.holder).toBe(a.sessionId)
})
