import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { newRecord, roundOf } from '../hooks/lifecycle'
import { recordKey } from '../hooks/store'
import { createPr, done, inspect, isHeld, P1, P2, review, RUN, runOf, TRAILER, turn, world } from './world'
import type { World } from './world'
import type { LifecycleRecord, Run } from '../types'

const recordOf = (w: World): LifecycleRecord => w.stored('lifecycle:/repo:feat/x') as LifecycleRecord

function worktrees($: Parameters<TestBody>[0], on: Parameters<typeof world>[0], stopped = true) {
  const w = world(on)
  const a: LifecycleRecord = {
    ...newRecord({ root: '/a', branch: 'feature/a', base: 'main', head: 'H1', tier: 'standard', tierWhy: 'x', lane: 'full', allowance: 2, at: 1 }),
    slug: 'example/app', pr: 41, lifecycleId: 'L1', phase: 'post', postStatus: 'stopped', rounds: [roundOf({})],
    log: [{ at: 1, kind: 'stop', text: 'paused in A' }], message: 'private details from A',
  }
  const b: LifecycleRecord = {
    ...a, root: '/b', branch: 'feature/b', head: 'H2', pr: 42, lifecycleId: 'L2', phase: 'ready', message: undefined,
    log: [{ at: 2, kind: 'end', text: 'finished in B' }],
  }
  const put = (rec: LifecycleRecord) => w.store.set(recordKey(rec.root, rec.branch), rec)
  put(b)
  put(a)
  Object.assign(w.git, { origin: 'https://github.com/Example/App.git', toplevel: b.root, branch: b.branch, head: b.head, worktrees: ['/b', '/a'], commands: [] })
  if (stopped) on('state.get', RUN, () => ({ value: { value: { root: a.root, branch: a.branch, headSha: a.head, status: 'stopped', round: 2 } } } as never))
  return { a, b, put, read: inspect($, w), w }
}

function resumeWorld($: Parameters<TestBody>[0], on: Parameters<typeof world>[0]) {
  const { a, b, put, w } = worktrees($, on, false)
  a.rounds = [roundOf({ evidence: [{ source: 'github', reviewer: 'bot', head: 'previous', isComplete: true }] })]
  a.findings = [{
    id: 'R1-1', round: 1, source: 'codex-review', reviewer: 'codex', severity: 'P2', status: 'verified-fixed',
    title: 'prior finding', history: [], headSeen: 'previous', fileAttempt: 2,
  }]
  a.processed = ['seen']
  put(a)
  w.git.checkouts = { '/a': a, '/b': b }
  w.git.roster = '{"checks":[],"waitCapMinutes":1}'
  Object.assign(w.gh, { hasPr: true, repo: a.slug, pr: a.pr, base: a.base, headRef: a.branch, prHead: a.head })
  const enter = async (rec: LifecycleRecord, isInteractive = true) => {
    w.clearState()
    w.sessionId = `session-${rec.root}`
    Object.assign(w.git, { toplevel: rec.root, branch: rec.branch, head: rec.head })
    await $.session.start({ cwd: rec.root, surface: 'terminal', isInteractive } as never)
    w.git.paths = []
  }
  const resume = async (args = 'resume #41') => {
    const reply = await $.command.run({ command: 'pr-gate', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
    return String((reply as { text: string }).text)
  }
  return { a, b, put, w, enter, resume }
}

test('resume #41 hands B off without writes, then a session in A continues L1 once with its one remaining round', async ($, on) => {
  const { a, b, w, enter, resume } = resumeWorld($, on)
  await enter(b)
  const before = JSON.stringify([...w.store])
  const text = await resume()
  expect(text).toContain('example/app #41')
  expect(text).toContain('feature/a')
  expect(text).toContain('H1')
  expect(text).toContain('session in /a')
  expect(text).toContain('/pr-gate resume #41')
  expect(text).not.toContain('private details')
  await w.clock.advance(2000)
  expect(JSON.stringify([...w.store])).toBe(before)
  expect([w.git.fetches, w.prompts, w.spawned, w.written]).toEqual([[], [], [], []])
  const allowed = /git (remote get-url|rev-parse|worktree list|show refs|--no-optional-locks status)|gh pr view 41 /
  expect(w.git.paths?.filter(line => !allowed.test(line))).toEqual([])
  await enter(a)
  const reply = await resume()
  expect(reply).toContain('Lifecycle resumed for feature/a')
  expect(reply).toContain('1 of 2 review rounds left')
  expect(w.run).toMatchObject({ root: '/a', cwd: '/a', branch: a.branch, headSha: a.head, round: 2, phase: 'collect', status: 'running' })
  const seen = w.stored(recordKey(a.root, a.branch)) as LifecycleRecord
  expect(seen).toMatchObject({ lifecycleId: 'L1', rounds: a.rounds, allowance: 2, processed: a.processed, findings: a.findings })
  expect(seen.log?.filter(line => line.kind === 'person').map(line => line.text)).toEqual([`/pr-gate resume #41 → ${reply.replace(/^\/pr-gate: /, '')}`])
  const started = JSON.stringify([...w.store])
  expect(await resume()).toContain('already running')
  expect(JSON.stringify([...w.store])).toBe(started)
  expect(w.git.paths?.filter(line => !line.startsWith('/a:') && !line.startsWith('/b: git remote get-url'))).toEqual([])
  expect(w.stored(recordKey(b.root, b.branch))).toEqual(b)
})

test('a fresh session in A dispatches the resumed second review in A only', async ($, on) => {
  const { a, b, w, enter, resume } = resumeWorld($, on)
  await enter(a)
  await resume()
  await w.clock.advance(90_000)
  expect(w.git.paths?.filter(line => line.endsWith(': spawn'))).toEqual(['/a: spawn'])
  expect(w.run).toMatchObject({ round: 2, phase: 'review', headSha: a.head })
  expect(w.git.paths?.filter(line => !line.startsWith('/a:') && !line.startsWith('/b: git remote get-url'))).toEqual([])
  expect(w.stored(recordKey(b.root, b.branch))).toEqual(b)
})

for (const change of ['checkout', 'lifecycle']) {
  test(`a targeted reviewer PASS cannot act on a changed ${change}`, async ($, on) => {
    const { a, b, w, enter, resume, put } = resumeWorld($, on)
    await enter(a)
    await resume()
    await w.clock.advance(90_000)
    expect(w.run?.phase).toBe('review')
    const replacement = { ...a, lifecycleId: 'new', pr: 53 }
    if (change === 'checkout') Object.assign(w.git, { toplevel: b.root, branch: b.branch, head: b.head })
    else put(replacement)
    await done($, turn(review('r2-review', 'PASS'), 'agent-1'))
    await w.clock.advance(2000)
    expect(w.prompts).toEqual([])
    expect(w.run?.status).not.toBe('running')
    if (change === 'lifecycle') expect(w.stored(recordKey(a.root, a.branch))).toEqual(replacement)
    expect(w.stored(recordKey(b.root, b.branch))).toEqual(b)
  })
}

async function resumeToTriage($: Parameters<TestBody>[0], on: Parameters<typeof world>[0]) {
  const fixture = resumeWorld($, on)
  const { a, w, enter, resume } = fixture
  w.git.roster = '{"reviewers":["claude[bot]"],"checks":[]}'
  w.gh.reviews = [{ id: 5, user: { login: 'claude[bot]' }, state: 'COMMENTED', body: '', commit_id: a.head, submitted_at: '1970-01-01T00:00:15Z' }]
  w.gh.comments = [{
    id: 11, user: { login: 'claude[bot]' }, body: '**P2** close the file', path: 'src/app.ts', line: 3, commit_id: a.head, created_at: '1970-01-01T00:00:15Z',
  }]
  await enter(a)
  await resume()
  await w.clock.advance(30_000)
  expect(w.prompts.at(-1)).toContain('G2-1')
  return fixture
}

const fixedInA = () => turn(`ok\n${TRAILER}\n${JSON.stringify({
  step: 'r2-triage', dispositions: [{ id: 'G2-1', action: 'fixed', severity: 'P2', replyId: '991' }],
})}`)

for (const moved of [false, true]) {
  test(`automatic advancement keeps L1 pinned after a verified fix (another push: ${moved})`, async ($, on) => {
    const { a, w } = await resumeToTriage($, on)
    const original = await runOf(w)
    w.git.head = 'H3'
    w.gh.prHead = 'H3'
    await done($, fixedInA())
    expect((await runOf(w)).phase).toBe('verify')
    if (moved) w.gh.prHead = 'H4'
    const verdict = { step: 'r2-verify', verdicts: [{ id: 'G2-1', holds: true }] }
    await done($, turn(`v\n${TRAILER}\n${JSON.stringify(verdict)}`, `agent-${w.spawned.length}`))
    const current = await runOf(w)
    if (moved) {
      expect(current.status).not.toBe('running')
      expect(w.git.head).toBe('H3')
      expect((w.stored(recordKey(a.root, a.branch)) as LifecycleRecord).postStatus).toBe('stopped')
    } else {
      expect(current).toMatchObject({ id: original.id, phase: 'collect', round: 3, resumeTarget: { root: a.root, pr: 41, lifecycleId: 'L1', head: 'H3' } })
    }
  })
}

test('a late triage answer never processes feedback in a replacement with the same generation', async ($, on) => {
  const { a, w, put } = await resumeToTriage($, on)
  const replacement = { ...a, lifecycleId: 'new', pr: 53 }
  put(replacement)
  await done($, fixedInA())
  expect(w.stored(recordKey(a.root, a.branch))).toEqual(replacement)
  expect(w.run?.status).not.toBe('running')
  expect(w.spawned).toEqual([])
})

test('an explicit same-head answer carries its target into the review of the verified fix', async ($, on) => {
  const { a, w, put, enter, resume } = resumeWorld($, on)
  put({
    ...a, postStatus: 'blocked', rounds: [roundOf({ phase: 'post', kind: 'baseline', startHead: a.head, endHead: a.head })],
    findings: a.findings.map(one => ({ ...one, status: 'open' })),
  })
  await enter(a)
  await resume()
  await w.clock.advance(2000)
  expect(w.run).toMatchObject({ isAnswer: true, phase: 'triage', resumeTarget: { lifecycleId: 'L1' } })
  w.git.head = 'H3'
  w.gh.prHead = 'H3'
  const dispositions = [{ id: 'R1-1', action: 'fixed', note: 'fixed' }]
  await done($, turn(`ok\n${TRAILER}\n${JSON.stringify({ step: 'r1-triage', dispositions })}`))
  const verdict = { step: 'r1-verify', verdicts: [{ id: 'R1-1', holds: true }] }
  await done($, turn(`v\n${TRAILER}\n${JSON.stringify(verdict)}`, `agent-${w.spawned.length}`))
  expect(w.run).toMatchObject({ phase: 'collect', round: 2, resumeTarget: { root: a.root, pr: 41, lifecycleId: 'L1', head: 'H3' } })
  expect((w.stored(recordKey(a.root, a.branch)) as LifecycleRecord).rounds).toHaveLength(1)
})

for (const change of ['push', 'replacement']) {
  test(`targeted filing stops after a ${change} between creating the label and posting the issue`, async ($, on) => {
    const { a, w, put } = await resumeToTriage($, on)
    const dispositions = [{ id: 'G2-1', action: 'deferred', severity: 'P2', note: 'requires a new API', replyId: '991' }]
    await done($, turn(`ok\n${TRAILER}\n${JSON.stringify({ step: 'r2-triage', dispositions })}`))
    const replacement = { ...a, lifecycleId: 'replaced' }
    w.gh.onLabelCreate = () => {
      if (change === 'push') w.gh.prHead = 'H4'
      else put(replacement)
    }
    const verdict = { step: 'r2-verify', verdicts: [{ id: 'G2-1', holds: true }] }
    await done($, turn(`v\n${TRAILER}\n${JSON.stringify(verdict)}`, `agent-${w.spawned.length}`))
    expect(w.gh.labelled).toHaveLength(1)
    expect(w.gh.filed).toEqual([])
    if (change === 'replacement') expect(w.stored(recordKey(a.root, a.branch))).toEqual(replacement)
  })
}

test('a late disposition between the controller read and installation is not overwritten by the targeted run', async ($, on) => {
  const { a, w, put, enter, resume } = resumeWorld($, on)
  await enter(a)
  const key = recordKey(a.root, a.branch)
  let ownedReads = 0
  w.gh.onPrView = () => {
    if (!w.store.has(`${key}:owner`) || ++ownedReads !== 2) return
    put({ ...a, findings: a.findings.map(f => ({ ...f, status: 'reported-fixed' })) })
  }
  await resume()
  expect(ownedReads).toBeGreaterThanOrEqual(2)
  expect((w.stored(key) as LifecycleRecord).findings[0]?.status).toBe('reported-fixed')
  expect(w.run?.status).not.toBe('running')
})

test('a targeted Jira retry rechecks the selected lifecycle after writing the description and cleans it up', async ($, on) => {
  const { a, w, put, enter, resume } = resumeWorld($, on)
  w.git.roster = '{"jiraProject":"KAN"}'
  const replacement: LifecycleRecord = { ...a, lifecycleId: 'new', pr: 53 }
  put({
    ...a, postStatus: 'awaiting-decision', rounds: [roundOf({ phase: 'post', kind: 'baseline', startHead: a.head, endHead: a.head })],
    findings: a.findings.map(one => ({
      ...one, status: 'deferred', isSecurity: true, severity: 'P1', jiraError: 'lost answer',
      history: [{ status: 'deferred', deferral: 'agreed', by: 'codex', round: 1, at: 1 }],
    })),
  })
  w.afterWrite = () => { put(replacement) }
  await enter(a)
  await resume()
  expect(w.written).toHaveLength(1)
  expect(w.acli.calls.map(argv => argv[2])).toEqual(['search'])
  expect(w.files.size).toBe(0)
  expect(w.stored(recordKey(a.root, a.branch))).toEqual(replacement)
})

test('the ready-to-post transition cannot demote a replacement selected during the filing-plan read', async ($, on) => {
  const { a, w, put, enter, resume } = resumeWorld($, on)
  const key = recordKey(a.root, a.branch)
  const ready: LifecycleRecord = { ...a, phase: 'ready', postStatus: undefined }
  const replacement = { ...ready, lifecycleId: 'new', pr: 53 }
  put(ready)
  await enter(a)
  w.git.onRoster = () => {
    if (!w.store.has(`${key}:owner`)) return
    w.git.onRoster = undefined
    put(replacement)
  }
  await resume()
  expect(w.stored(key)).toEqual(replacement)
  expect(w.run).toBeUndefined()
})

for (const state of ['MERGED', 'CLOSED']) {
  test(`a targeted poll still closes the same PR when GitHub reports ${state}`, async ($, on) => {
    const { a, w, enter, resume } = resumeWorld($, on)
    await enter(a, false)
    await resume()
    w.gh.state = state
    await w.clock.advance(30_000)
    expect(w.stored(recordKey(a.root, a.branch))).toMatchObject({ phase: 'archived' })
    expect(w.run?.status).not.toBe('running')
  })
}

test('a push after selection and before the first poll cannot fast-forward A or launch a different review', async ($, on) => {
  const { a, w, enter, resume } = resumeWorld($, on)
  await enter(a)
  await resume()
  w.gh.prHead = 'new'
  w.git.isAncestor = true
  await w.clock.advance(90_000)
  expect(w.git.head).toBe(a.head)
  expect(w.run?.status).not.toBe('running')
  expect([w.prompts, w.spawned]).toEqual([[], []])
  expect(w.stored(recordKey(a.root, a.branch))).toMatchObject({ head: a.head, rounds: a.rounds })
})

test('a new lifecycle on the same branch before dispatch is not polled or written by the old run', async ($, on) => {
  const { a, w, enter, resume, put } = resumeWorld($, on)
  await enter(a)
  await resume()
  const replacement = { ...a, lifecycleId: 'new', pr: 53 }
  put(replacement)
  await w.clock.advance(90_000)
  expect(w.stored(recordKey(a.root, a.branch))).toEqual(replacement)
  expect([w.prompts, w.spawned]).toEqual([[], []])
  expect(w.run?.status).not.toBe('running')
})

test('a stopped targeted run still tells the main agent once and resumes only on request after restart', async ($, on) => {
  const { a, w, enter, resume } = resumeWorld($, on)
  await enter(a)
  await resume()
  await resume('stop')
  await w.clock.advance(2000)
  expect(w.prompts.filter(line => line.includes('stopped the gate'))).toHaveLength(1)
  await enter(a)
  expect(w.run).toBeUndefined()
  await resume()
  expect(w.run).toMatchObject({ branch: a.branch, phase: 'collect', round: 2 })
  expect(w.stored(recordKey(a.root, a.branch))).toMatchObject({ lifecycleId: 'L1', allowance: 2, attempts: 1 })
})

test('a targeted ready prompt is delivered only once even if repeated before the first flush', async ($, on) => {
  const { a, w, put, enter, resume } = resumeWorld($, on)
  put({ ...a, phase: 'ready', postStatus: undefined, rounds: [roundOf({ phase: 'post', kind: 'baseline', startHead: a.head, endHead: a.head })] })
  await enter(a)
  await resume()
  await resume()
  await w.clock.advance(2000)
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('#41')
})

test('a queued targeted ready prompt is dropped if another checkout becomes current', async ($, on) => {
  const { a, b, w, put, enter, resume } = resumeWorld($, on)
  put({ ...a, phase: 'ready', postStatus: undefined, rounds: [roundOf({ phase: 'post', kind: 'baseline', startHead: a.head, endHead: a.head })] })
  await enter(a)
  await resume()
  expect(w.stored(recordKey(a.root, a.branch))).toMatchObject({ phase: 'ready' })
  Object.assign(w.git, { toplevel: b.root, branch: b.branch, head: b.head })
  await w.clock.advance(2000)
  expect(w.prompts).toEqual([])
})

test('an invisible, ambiguous, missing or malformed resume target never resumes B or becomes a base', async ($, on) => {
  const { a, b, w, put, enter, resume } = resumeWorld($, on)
  await enter(b)
  w.store.delete(recordKey(a.root, a.branch))
  const before = JSON.stringify([...w.store])
  expect(await resume()).toContain('not visible here')
  for (const args of ['resume #0', 'resume #bad', 'resume #41 main', 'resume main #41', 'resume --branch feature/a', 'resume #9007199254740993']) {
    expect(await resume(args)).toContain('Usage:')
  }
  expect(JSON.stringify([...w.store])).toBe(before)
  put(a)
  put({ ...a, root: '/copy', lifecycleId: 'L3' })
  expect(await resume()).toContain('ambiguous')
  expect([w.git.fetches, w.spawned, w.prompts]).toEqual([[], [], []])
  expect(w.run).toBeUndefined()
})

test('resume dev still supplies the pre-PR base', async ($, on) => {
  const { b, put, enter, resume, w } = resumeWorld($, on)
  put({ ...b, phase: 'pre', pr: undefined })
  w.gh.hasPr = false
  await enter(b)
  await resume('resume dev')
  expect(w.git.fetches[0]).toContain('origin dev')
  expect(w.stored(recordKey(b.root, b.branch))).toMatchObject({ base: 'dev', lifecycleId: 'L2' })
})

test('resume checks the session root, actual head repo, PR, base, branch, origin, SHA and clean checkout before claiming', async ($, on) => {
  const { a, b, w, enter, resume } = resumeWorld($, on)
  await enter(b)
  Object.assign(w.git, { toplevel: a.root, branch: a.branch, head: a.head })
  expect(await resume()).toContain('session in /a')
  await enter(a)
  const before = JSON.stringify([...w.store])
  const bad = async (git: Partial<World['git']>, gh: Partial<World['gh']>, reason: string) => {
    const clean = { git: w.git, gh: w.gh }
    w.git = { ...w.git, ...git }
    w.gh = { ...w.gh, ...gh }
    expect(await resume()).toContain(reason)
    Object.assign(w, clean)
  }
  await bad({ dirty: '?? work' }, {}, 'dirty')
  for (const git of [{ branch: 'HEAD' }, { head: 'other' }, { branch: b.branch }]) await bad(git, {}, 'branch or commit does not match')
  await bad({ origin: 'git@gitlab.com:example/app' }, {}, 'verified GitHub origin')
  await bad({ pushOrigin: 'git@github.com:other/app' }, {}, 'push destination')
  await bad({}, { forkOwner: 'other' }, 'head repository')
  for (const gh of [{ repo: 'other/app' }, { state: 'MERGED' }, { pr: 42 }]) await bad({}, gh, 'did not confirm this PR as OPEN')
  for (const gh of [{ prHead: 'new' }, { base: 'dev' }, { headRef: b.branch }]) await bad({}, gh, 'PR base, branch or head changed')
  await bad({}, { hasPr: false }, 'could not confirm the PR')
  await bad({}, { isBroken: true }, 'could not be verified')
  expect(JSON.stringify([...w.store])).toBe(before)
  expect([w.git.fetches, w.spawned, w.prompts]).toEqual([[], [], []])
})

for (const race of ['push', 'detached', 'reset', 'gone', 'taken'] as const) {
  test(`resume #41 refuses a target ${race} during scope without starting, logging to its successor or falling back`, async ($, on) => {
    const { a, b, put, w, enter, resume } = resumeWorld($, on)
    await enter(a)
    const key = recordKey(a.root, a.branch)
    w.git.onFetch = () => {
      if (race === 'push') w.gh.prHead = 'new'
      if (race === 'detached') w.git.branch = 'HEAD'
      if (race === 'reset') put({ ...a, lifecycleId: 'replaced' })
      if (race === 'gone') w.store.delete(key)
      if (race === 'taken') w.store.set(`${key}:owner`, { sessionId: 'new-driver', beatAt: 1000 })
    }
    expect(await resume()).toContain('Not resumed')
    await w.clock.advance(2000)
    expect(w.run?.status).not.toBe('running')
    expect([w.spawned, w.prompts]).toEqual([[], []])
    expect(w.stored(key)).toEqual(race === 'gone' ? undefined : race === 'reset' ? { ...a, lifecycleId: 'replaced' } : a)
    expect(w.stored(recordKey(b.root, b.branch))).toEqual(b)
  })
}

test('status lists both worktrees in order, marking the checkout, not the stopped run', async ($, on) => {
  const { read } = worktrees($, on)
  const text = await read('status')
  expect(text).toMatch(/#41 .*feature\/a.*post.*H1.*L1/)
  expect(text).toMatch(/current.*#42 .*feature\/b.*ready.*H2.*L2/)
  expect(text.indexOf('#41')).toBeLessThan(text.indexOf('#42'))
  expect(text).not.toContain('private details')
  expect(text).toContain('local only')
  expect(await read('log')).toContain('finished in B')
})

test('same slug on another host or an unreadable origin cannot supply a sibling record', async ($, on) => {
  const { read, w } = worktrees($, on)
  w.git.origins = { '/a': 'git@github.com:example/app.git' }
  expect(await read('status #41')).toContain('L1')
  w.git.origin = 'https://gitlab.com/example/app.git'
  expect(await read('status #41')).toContain('not visible here')
  w.git.origin = '/tmp/example/app.git'
  expect(await read('log #41')).not.toContain('paused in A')
  expect(await read('status #42')).toContain('L2')
  w.git.origin = 'git@github.com:example/app.git'
  w.git.origins['/a'] = ''
  expect(await read('status #41')).toContain('not visible here')
})

test('status and log #41 select only L1, even with another repository’s #41 and the same branch on a fork', async ($, on) => {
  const { a, put, read } = worktrees($, on)
  put({ ...a, root: '/other', slug: 'other/app', lifecycleId: 'L3' })
  put({ ...a, root: '/fork', pr: 43, lifecycleId: 'L4', headPlace: { repo: 'fork/app', branch: a.branch }, log: [] })
  const log = await read('log #41')
  expect(log).toContain('paused in A')
  expect(log).not.toContain('finished in B')
  const status = await read('status #41')
  expect(status).toContain('L1')
  expect(status).toContain('1/2 rounds used')
  expect(status).not.toContain('feature/b')
  expect(await read('status #43')).toContain('L4')
})

test('missing, malformed and ambiguous selectors never return the default record', async ($, on) => {
  const { a, put, read, w } = worktrees($, on)
  w.store.delete(recordKey(a.root, a.branch))
  for (const args of ['status #41', 'log #41']) {
    const text = await read(args)
    expect(text).toContain('not visible here')
    expect(text).not.toContain('feature/b')
  }
  for (const args of ['log --branch', 'status #0', 'log #41 extra', 'status --branch feature/a:owner', 'log #bad', 'status #9007199254740993']) {
    expect(await read(args)).toContain('Usage:')
  }
  put(a)
  put({ ...a, root: '/copy', lifecycleId: 'L3' })
  expect(await read('log #41')).toContain('ambiguous')
  w.git.origin = ''
  put({ ...a, root: '/b', slug: 'other/app' })
  expect(await read('status #41')).toContain('ambiguous')
  expect(await read('status #41')).not.toContain('private details')
  w.store.clear()
  expect(await read('status')).toContain('No live lifecycle')
})

test('a branch selector only names a pre-PR lifecycle and refuses two distinct lives of the same branch', async ($, on) => {
  const { a, put, read, w } = worktrees($, on)
  const pre: LifecycleRecord = { ...a, root: '/fresh', slug: undefined, phase: 'pre', pr: undefined, lifecycleId: 'new', log: [] }
  w.git.worktrees?.push(pre.root)
  put(pre)
  expect(await read('status --branch feature/a')).toContain('new')
  expect(await read('log --branch feature/a')).not.toContain('paused in A')
  expect(await read('status #41')).toContain('L1')
  put({ ...pre, root: '/b', lifecycleId: 'second' })
  expect(await read('log --branch feature/a')).toContain('ambiguous')
})

// Machine load: 1 engine step, no real wait (spec §7.3).
test('a PR to a gated base is held and starts the gate; a clean review opens it', { timeoutMs: 15_000 }, async ($, on) => {
  const w = world(on)
  const held = await $.tool.call(createPr)
  expect(held.deny ?? held.text).toContain('/pr-gate')
  expect(w.opened).toHaveLength(0)
  expect(w.spawned).toHaveLength(1)
  expect(w.spawned[0]?.prompt).toContain('skill "codex" and args "review --model')
  // A standard change starts at medium effort, on codexModel.
  expect(w.spawned[0]?.prompt).toContain(`args "review --model 'gpt-6-luna' --effort medium"`)
  expect(w.spawned[0]?.prompt).toContain('GSTACK_CODEX_EFFORT=medium')

  await done($, turn(review('r1-review', 'PASS')))
  const run = await runOf(w)
  expect(run.status).toBe('passed')
  expect(w.prompts.at(-1)).toContain('open the pull request to dev')
  expect(w.prompts.at(-1)).toContain('collects the repository\'s reviews itself')

  const opened = await $.tool.call(createPr)
  expect(isHeld(opened)).toBe(false)
  expect(w.opened).toHaveLength(1)

  // A new commit after the pass is ungated again.
  w.git.head = 'c'.repeat(40)
  expect(isHeld(await $.tool.call(createPr))).toBe(true)
})

test('a blocking finding goes to the main agent, then Codex reviews again', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'FAIL', [P1, P2])))

  let run = await runOf(w)
  expect(run.phase).toBe('fix')
  expect(run.findings.map(one => one.id)).toEqual(['R1-1', 'R1-2'])
  expect(w.prompts[0]).toContain('R1-1 [P1] Unvalidated redirect')

  w.git.head = 'd'.repeat(40)
  await done($,
    turn(
      `Fixed.\n${TRAILER}\n${JSON.stringify({ dispositions: [{ id: 'R1-1', action: 'fixed', note: 'allow-list' }, { id: 'R1-2', action: 'rebutted', note: 'the name is the API' }] })}`,
    ),
  )
  run = await runOf(w)
  expect(run.round).toBe(2)
  expect(run.phase).toBe('review')
  expect(run.findings[0]?.status).toBe('reported-fixed')
  expect(w.spawned).toHaveLength(2)

  await done($, turn(review('r2-review', 'PASS')))
  run = await runOf(w)
  expect(run.status).toBe('passed')
  expect(run.headSha).toBe('d'.repeat(40))
})

test('the shared allowance (4) without agreement ends the pre-PR gate as exhausted', { timeoutMs: 15_000 }, async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  for (let round = 1; round <= 4; round++) {
    await done($, turn(review(`r${round}-review`, 'FAIL', [P1])))
    w.git.head = String(round).repeat(40)
    // No answer, then none to the one re-prompt: the finding stays open and the round ends.
    await done($, turn('Tried.'))
    await done($, turn('Tried.'))
  }
  const run = await runOf(w)
  expect(run.status).toBe('exhausted')
  expect(run.round).toBe(4)
  expect(recordOf(w).preStatus).toBe('exhausted')
  expect(w.spawned).toHaveLength(4)
  expect(w.prompts.at(-1)).toContain('did not converge')
  expect(w.prompts.at(-1)).toContain('stays with this pull request')
  // The findings reach the main agent for the conversation; the pull request gets counts only.
  expect(w.prompts.at(-1)).toContain('do not paste a finding into it')
})

const fixed = (step: string, dispositions: object[]) => `Done.\n${TRAILER}\n${JSON.stringify({ step, dispositions })}`

test('advisory findings go to the main agent once nothing blocks, then Codex looks again', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS', [P2])))
  let run = await runOf(w)
  expect(run.status).toBe('running')
  expect(run.phase).toBe('fix')
  expect(run.fixKind).toBe('advisory')
  expect(w.prompts[0]).toContain('round 1, advisories')
  expect(w.prompts[0]).toContain('R1-1 [P2] Rename this')

  w.git.head = 'd'.repeat(40)
  await done($, turn(fixed('r1-fix', [{ id: 'R1-1', action: 'fixed', note: 'renamed' }])))
  run = await runOf(w)
  expect(run.round).toBe(2)
  expect(run.phase).toBe('review')

  await done($, turn(review('r2-review', 'PASS')))
  run = await runOf(w)
  expect(run.status).toBe('passed')
  expect(recordOf(w).rounds.filter(one => one.isCompleted)).toHaveLength(2)
  expect(recordOf(w).rounds.at(-1)?.isAdvisory).toBe(true)
  expect(w.prompts.at(-1)).toContain('R1-1 [P2] Rename this')
  expect(isHeld(await $.tool.call(createPr))).toBe(false)
})

test('advisory re-reviews stop when the reserve rule would leave no round; the last advisories are still fixed before the PR opens', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  for (let round = 1; round <= 3; round++) {
    await done($, turn(review(`r${round}-review`, 'PASS', [P2])))
    // Every round's advisories go to the fixer, the last one's included.
    expect((await runOf(w)).phase).toBe('fix')
    w.git.head = String(round).repeat(40)
    await done($, turn(fixed(`r${round}-fix`, [{ id: `R${round}-1`, action: 'fixed' }])))
  }
  // Three rounds used, one left: an advisory round would leave none in reserve, so Codex does not look again.
  const run = await runOf(w)
  expect(run.status).toBe('passed')
  expect(w.spawned).toHaveLength(3)
  expect(run.message).toContain('No high/critical finding after 3 rounds')
  expect(w.prompts.at(-1)).toContain('R3-1 [P2] Rename this')
})

test('an advisory rebuttal with no new commit opens the PR without another round', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS', [P2])))
  await done($, turn(fixed('r1-fix', [{ id: 'R1-1', action: 'rebutted', note: 'the name is the API' }])))
  const run = await runOf(w)
  expect(run.status).toBe('passed')
  expect(recordOf(w).rounds.filter(one => one.isCompleted)).toHaveLength(1)
  expect(w.spawned).toHaveLength(1)
  expect(w.prompts.at(-1)).toContain('rebutted: the name is the API')
})

test('an advisory fix that adds a blocking finding goes back to the blocking rounds', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS', [P2])))
  w.git.head = 'd'.repeat(40)
  await done($, turn(fixed('r1-fix', [{ id: 'R1-1', action: 'fixed' }])))
  await done($, turn(review('r2-review', 'FAIL', [P1])))
  const run = await runOf(w)
  expect(run.phase).toBe('fix')
  expect(run.fixKind).toBe('blocking')
  expect(w.prompts.at(-1)).toContain('R2-1 [P1] Unvalidated redirect')
})

test('a Codex timeout reruns the round one effort lower, and fails closed below low', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(`Codex stalled.\n${TRAILER}\n{"step":"r1-review","gate":"ERROR","error":"timeout"}`, 'agent-1'))
  let run = await runOf(w)
  expect(run.status).toBe('running')
  expect(run.round).toBe(1)
  expect(run.effort).toBe('low')
  expect(w.spawned).toHaveLength(2)
  expect(w.spawned[1]?.prompt).toContain(`args "review --model 'gpt-6-luna' --effort low"`)

  await done($, turn(`Timed out again.\n${TRAILER}\n{"step":"r1-review","gate":"ERROR"}`, 'agent-2'))
  run = await runOf(w)
  expect(run.status).toBe('error')
  expect(run.message).toContain('lowest')
})

test('the next run on a branch that timed out at low effort stays at low', { options: { highEffort: 'high' } }, async ($, on) => {
  const w = world(on)
  w.git.numstat = '30\t4\tserver/security.ts'
  await $.tool.call(createPr)
  expect(w.spawned[0]?.prompt).toContain('--effort high"')
  const timeout = (step: string, id: string) => turn(`${TRAILER}\n{"step":"${step}","gate":"ERROR","error":"timeout"}`, id)
  await done($, timeout('r1-review', 'agent-1'))
  await done($, turn(review('r1-challenge', 'PASS'), 'agent-2'))
  expect((await runOf(w)).effort).toBe('medium')
  await done($, timeout('r1-review', 'agent-3'))
  await done($, turn(review('r1-challenge', 'PASS'), 'agent-4'))
  await done($, timeout('r1-review', 'agent-5'))
  await done($, turn(review('r1-challenge', 'PASS'), 'agent-6'))
  expect((await runOf(w)).status).toBe('error')

  await $.command.run({
    command: 'pr-gate',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  })
  expect(w.spawned.at(-2)?.prompt).toContain(`args "review --model 'gpt-6-astra' --effort low"`)
  expect(w.spawned.at(-1)?.prompt).toContain(`args "challenge --model 'gpt-6-astra' --effort low"`)
})

// Rereviews at the tier's own effort, so the carried effort alone decides (R69's rereviewEffort is tested in models.test.ts).
const asBefore = { options: { highEffort: 'high', rereviewEffort: 'high' } }

test('a branch keeps the effort a review last completed at after a timeout', asBefore, async ($, on) => {
  const w = world(on)
  w.git.numstat = '30\t4\tserver/security.ts'
  const rerun = () =>
    $.command.run({ command: 'pr-gate', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.tool.call(createPr)
  await done($, turn(`${TRAILER}\n{"step":"r1-review","gate":"ERROR","error":"timeout"}`, 'agent-1'))
  await done($, turn(review('r1-challenge', 'PASS'), 'agent-2'))
  await done($, turn(review('r1-review', 'PASS'), 'agent-3'))
  await done($, turn(review('r1-challenge', 'PASS'), 'agent-4'))
  expect((await runOf(w)).status).toBe('passed')

  // Passed at medium after a timeout at high: the next round, on a new commit, starts at medium.
  w.git.head = 'e'.repeat(40)
  await rerun()
  expect(w.spawned).toHaveLength(6)
  expect(w.spawned.at(-1)?.prompt).toContain('--effort medium')
  await done($, turn(review('r2-review', 'PASS'), `agent-${w.spawned.length - 1}`))
  await done($, turn(review('r2-challenge', 'PASS'), `agent-${w.spawned.length}`))
  expect((await runOf(w)).status).toBe('passed')
  // And keeps it on the round after that.
  w.git.head = 'f'.repeat(40)
  await rerun()
  expect(w.spawned).toHaveLength(8)
  expect(w.spawned.at(-1)?.prompt).toContain('--effort medium')
})

test('a branch that passed at its default effort starts at high once it grows into high blast radius', asBefore, async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  expect(w.spawned.at(-1)?.prompt).toContain('--effort medium')
  await done($, turn(review('r1-review', 'PASS')))
  expect((await runOf(w)).status).toBe('passed')
  // The branch grows: a new commit touches a high blast-radius path.
  w.git.head = 'e'.repeat(40)
  w.git.numstat = '30\t4\tserver/security.ts'
  await $.command.run({ command: 'pr-gate', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  expect(w.spawned.at(-1)?.prompt).toContain('--effort high')
})

test('a review that did not complete fails closed', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(`Codex could not authenticate.\n${TRAILER}\n{"step":"r1-review","gate":"ERROR","error":"other"}`))
  const run = await runOf(w)
  expect(run.status).toBe('error')
  expect(w.prompts).toHaveLength(0)
  expect(isHeld(await $.tool.call(createPr))).toBe(true)
})

test('a high blast-radius change runs review and challenge in parallel and reviews the fix', async ($, on) => {
  const w = world(on)
  w.git.numstat = '30\t4\tserver/security.ts'
  await $.tool.call(createPr)
  expect(w.spawned.map(one => one.description)).toEqual(['pr-lifecycle r1 review', 'pr-lifecycle r1 challenge'])
  expect(w.spawned.every(one => !/args "\w+ --(xhigh|effort xhigh)/.test(one.prompt))).toBe(true)
  // Both start at highEffort (medium by default), not always at high (R69).
  expect(w.spawned.map(one => one.prompt.match(/--effort \w+/)?.[0])).toEqual(['--effort medium', '--effort medium'])

  await done($, turn(review('r1-review', 'PASS')))
  expect((await runOf(w)).phase).toBe('review')
  await done($, turn(review('r1-challenge', 'FAIL', [P1])))
  expect((await runOf(w)).phase).toBe('fix')

  w.git.head = 'e'.repeat(40)
  await done($, turn(`Fixed.\n${TRAILER}\n${JSON.stringify({ dispositions: [{ id: 'R1-1', action: 'fixed' }] })}`))
  const run = await runOf(w)
  expect(run.phase).toBe('verify')
  expect(w.spawned.at(-1)?.description).toBe('pr-lifecycle r1 verify')
})

test('a docs-only change passes without Codex, and other bases are not gated', async ($, on) => {
  const w = world(on)
  w.git.numstat = '3\t1\tdocs/README.md'
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --base release/1.x' })
  expect(w.opened).toHaveLength(1)
  expect(w.spawned).toHaveLength(0)

  // Docs only: the gate passes at once and the held call goes straight through, unprompted.
  expect(isHeld(await $.tool.call(createPr))).toBe(false)
  expect(w.spawned).toHaveLength(0)
  expect(w.prompts).toHaveLength(0)
  expect(recordOf(w).preStatus).toBe('passed')
  // The PR opened, so the lifecycle went on into post-PR review.
  expect((await runOf(w)).lifecycle).toBe('post')
})

test('with allowanceLight 1, a chore/ branch gets one Codex round at low effort; its fix is reviewed after the PR opens', async ($, on) => {
  const w = world(on)
  w.git.branch = 'chore/tidy-KAN-9'
  w.git.roster = '{"allowanceLight":1}'
  await $.tool.call(createPr)
  expect(w.spawned[0]?.prompt).toContain(`args "review --model 'gpt-6-luna' --effort low"`)
  await done($, turn(review('r1-review', 'FAIL', [P1, P2])))
  // A blocker is always fixed inside its round.
  expect((await runOf(w)).phase).toBe('fix')
  expect(w.prompts.at(-1)).toContain('R1-1 [P1] Unvalidated redirect')
  w.git.head = 'd'.repeat(40)
  await done($, turn(fixed('r1-fix', [{ id: 'R1-1', action: 'fixed' }, { id: 'R1-2', action: 'fixed' }])))
  expect((w.stored('lifecycle:/repo:chore/tidy-KAN-9') as LifecycleRecord).preStatus).toBe('exhausted')
  expect(w.prompts.at(-1)).toContain('open the pull request to dev')
  const run = await runOf(w)
  expect(run.lane).toBe('light')
  expect(run.status).toBe('exhausted')
  expect(w.spawned).toHaveLength(1)
  expect(w.prompts.at(-1)).toContain('R1-1 [P1] Unvalidated redirect')
  expect(isHeld(await $.tool.call(createPr))).toBe(false)
})

test('with allowanceLight 1, a chore/ branch with only advisories opens the PR without an advisory round', async ($, on) => {
  const w = world(on)
  w.git.branch = 'chore/tidy-KAN-9'
  w.git.roster = '{"allowanceLight":1}'
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS', [P2])))
  // The advisory is fixed inside the round; the light lane has no round left for Codex to look again.
  expect((await runOf(w)).phase).toBe('fix')
  w.git.head = 'd'.repeat(40)
  await done($, turn(fixed('r1-fix', [{ id: 'R1-1', action: 'fixed' }])))
  expect((await runOf(w)).status).toBe('passed')
  expect(w.spawned).toHaveLength(1)
  expect(w.prompts).toHaveLength(2)
  expect(w.prompts.at(-1)).toContain('open the pull request to dev')
})

test('a pointer bump to a landed submodule commit passes without Codex; an unlanded one is high', async ($, on) => {
  const w = world(on)
  w.git.branch = 'chore/release-v1-KAN-9'
  w.git.numstat = '1\t1\tBackend\n2\t2\tCHANGELOG.md\n1\t1\tpackage.json\n2\t2\tpackage-lock.json'
  w.git.raw = `:160000 160000 ${'1'.repeat(40)} ${'2'.repeat(40)} M\tBackend`
  w.git.pkgDiff = '--- a/package.json\n+++ b/package.json\n@@ -3 +3 @@\n-  "version": "0.6.0",\n+  "version": "0.6.1",'
  w.git.isLanded = true
  // Run by hand, so no PR opens and the branch stays before its PR.
  await $.command.run({ command: 'pr-gate', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  expect(w.spawned).toHaveLength(0)
  expect((await runOf(w)).status).toBe('passed')
  expect((await runOf(w)).tierWhy).toContain('already reviewed: Backend, package.json, package-lock.json')

  w.git.head = 'b'.repeat(40)
  w.git.since = '1\t1\tBackend'
  w.git.isLanded = false
  expect(isHeld(await $.tool.call(createPr))).toBe(true)
  const run = await runOf(w)
  expect(run.tier).toBe('high')
  // highEffort, medium by default (R69).
  expect(run.effort).toBe('medium')
})

test('a branch whose every commit is already on another gated base passes without Codex', async ($, on) => {
  const w = world(on)
  w.git.branch = 'chore/backsync-main-KAN-9'
  w.git.left = ''
  expect(isHeld(await $.tool.call(createPr))).toBe(false)
  expect(w.spawned).toHaveLength(0)
  expect((await runOf(w)).tierWhy).toContain('every commit is on origin/main')
})

test('a promotion between gated bases is not gated', async ($, on) => {
  const w = world(on)
  w.git.branch = 'dev'
  expect(isHeld(await $.tool.call({ tool: 'Bash', command: 'gh pr create --base main --head dev' }))).toBe(false)
  expect(w.spawned).toHaveLength(0)
})

test('a promotion named by --head from a feature checkout is still not gated', async ($, on) => {
  const w = world(on)
  expect(isHeld(await $.tool.call({ tool: 'Bash', command: 'gh pr create --base main --head dev' }))).toBe(false)
  expect(w.spawned).toHaveLength(0)
})

test('R98 (#34): a create whose head is not the branch checked out here is held, and says to run it from that branch', async ($, on) => {
  const w = world(on)
  // PR #32: a worktree branch pushed under another name (git push origin HEAD:refs/heads/fix/x), then opened by that name.
  w.git.branch = 'worktree-bridge-cse_1'
  const commands = [
    'gh pr create --base dev --head fix/x --title t',
    'gh pr create -B dev -H me:fix/x --title t',
    'gh api repos/me/repo/pulls -f base=dev -f head=fix/x -f title=t',
  ]
  const mcp = { tool: 'mcp__plugin_github_github__create_pull_request' as const, owner: 'me', repo: 'repo', base: 'dev', head: 'fix/x', title: 't' }
  const results = []
  for (const command of commands) results.push(await $.tool.call({ tool: 'Bash', command }))
  results.push(await $.tool.call(mcp))
  for (const ran of results) {
    expect(isHeld(ran)).toBe(true)
    expect(ran.deny).toContain('fix/x')
    expect(ran.deny).toContain('worktree-bridge-cse_1')
    expect(ran.deny).toContain('Do not open the pull request another way')
  }
  // Held, not reviewed: no round starts for a branch the gate cannot see.
  expect(w.spawned).toHaveLength(0)
  // The same head, checked out here, goes to the gate as before.
  w.git.branch = 'fix/x'
  expect(isHeld(await $.tool.call({ tool: 'Bash', command: commands[0]! }))).toBe(true)
  expect(w.spawned.length).toBeGreaterThan(0)
})

test('#40: a fork head named like a gated base is held, not taken for the promotion of this repository', async ($, on) => {
  const w = world(on)
  const results = [
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --base main --head outsider:dev --title t' }),
    await $.tool.call({ tool: 'Bash', command: 'gh api repos/me/repo/pulls -f base=main -f head=outsider:dev -f title=t' }),
    await $.tool.call({ tool: 'mcp__plugin_github_github__create_pull_request', owner: 'me', repo: 'repo', base: 'main', head: 'outsider:dev', title: 't' }),
  ]
  for (const ran of results) {
    expect(isHeld(ran)).toBe(true)
    expect(ran.deny).toContain('outsider:dev')
    expect(ran.deny).toContain('another repository')
    expect(ran.deny).toContain('Do not open the pull request another way')
  }
  // A fork's branch named like the checked-out one is not reviewed as this branch either.
  w.git.branch = 'fix/x'
  const same = await $.tool.call({ tool: 'Bash', command: 'gh pr create --base dev --head outsider:fix/x --title t' })
  expect(isHeld(same)).toBe(true)
  expect(same.deny).toContain('another repository')
  expect(w.spawned).toHaveLength(0)
  // The owner of origin is this repository: its dev is still the promotion.
  expect(isHeld(await $.tool.call({ tool: 'Bash', command: 'gh pr create --base main --head ME:dev' }))).toBe(false)
  expect(w.spawned).toHaveLength(0)
})

test('#39: a GraphQL create is gated by the head it names, and held when the guard cannot read one', async ($, on) => {
  const w = world(on)
  const create = (input: string, rest = '') => ({
    tool: 'Bash' as const,
    command: `gh api graphql -f query='mutation${rest === '' ? '' : '($h: String!)'} { createPullRequest(input: {repositoryId: "R", ${input}}) { clientMutationId } }'${rest}`,
  })
  // From a dev checkout, a feature head is not a promotion: held, as R98 holds a head not checked out here.
  w.git.branch = 'dev'
  const feature = await $.tool.call(create('baseRefName: "main", headRefName: "feature"'))
  expect(isHeld(feature)).toBe(true)
  expect(feature.deny).toContain('feature')
  // Its own dev head is the promotion, as with gh pr create --head dev.
  expect(isHeld(await $.tool.call(create('baseRefName: "main", headRefName: "dev"')))).toBe(false)
  // A head it cannot read is held, from any checkout.
  for (const call of [create('baseRefName: "main"'), create('baseRefName: "main", headRefName: $h', ' -F h=@head.txt'), create('baseRefName: "main", headRefName: "dev", headRepositoryId: "F"')]) {
    const ran = await $.tool.call(call)
    expect(isHeld(ran)).toBe(true)
    expect(ran.deny).toContain('cannot read')
    expect(ran.deny).toContain('Do not open the pull request another way')
  }
  expect(w.spawned).toHaveLength(0)
  // From a feature checkout, a headRefName naming another branch is held (R98); naming this one goes to the gate.
  w.git.branch = 'fix/x'
  const other = await $.tool.call(create('baseRefName: "dev", headRefName: "fix/z"'))
  expect(isHeld(other)).toBe(true)
  expect(other.deny).toContain('fix/z')
  expect(w.spawned).toHaveLength(0)
  expect(isHeld(await $.tool.call(create('baseRefName: "dev", headRefName: $h', ' -f h=fix/x')))).toBe(true)
  expect(w.spawned.length).toBeGreaterThan(0)
})

test('PR #58: from dev, a decoy title or a second aliased create does not pass a feature head as the promotion', async ($, on) => {
  const w = world(on)
  w.git.branch = 'dev'
  const one = (name: string, head: string) => `${name}: createPullRequest(input: {repositoryId: "R", baseRefName: "main", headRefName: "${head}"}) { clientMutationId }`
  const calls = [
    `gh api graphql -f query='mutation { createPullRequest(input: {repositoryId: "R", title: "headRefName: dev", baseRefName: "main", headRefName: "feature"}) { clientMutationId } }'`,
    `gh api graphql -f query='mutation($h: String!) { createPullRequest(input: {repositoryId: "R", title: "h: dev", baseRefName: "main", headRefName: $h}) { clientMutationId } }' -f h=feature`,
    `gh api graphql -f query='mutation { ${one('a', 'dev')} ${one('b', 'feature')} }'`,
    `gh api graphql -f query='mutation { ${one('a', 'feature')} ${one('b', 'dev')} }'`,
  ]
  for (const command of calls) {
    const ran = await $.tool.call({ tool: 'Bash', command })
    expect(isHeld(ran)).toBe(true)
    expect(ran.deny).toContain('cannot read')
  }
  // A tool this mod does not know, so not in the harness's typed list.
  const mcp = await $.tool.call({
    tool: 'mcp__github__graphql',
    query: 'mutation { createPullRequest(input: {repositoryId: "R", title: "headRefName: dev", baseRefName: "main", headRefName: "feature"}) { clientMutationId } }',
  } as never)
  expect(isHeld(mcp)).toBe(true)
  expect(w.spawned).toHaveLength(0)
})

test('a docs-only commit after the pass rides on it; a code commit does not', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'PASS')))
  w.git.head = 'f'.repeat(40)
  w.git.since = '1\t0\tCHANGELOG.md'
  expect(isHeld(await $.tool.call(createPr))).toBe(false)
  w.git.head = '9'.repeat(40)
  w.git.since = '1\t0\tsrc/app.ts'
  expect(isHeld(await $.tool.call(createPr))).toBe(true)
})

test('only the person waives the pre-PR review, and a waiver lets that commit open its PR', async ($, on) => {
  const w = world(on)
  expect(isHeld(await $.tool.call(createPr))).toBe(true)
  const presentation = { isFullscreen: false, columns: 120 }
  const asAgent = await $.command.run({ command: 'pr-gate', args: 'waive pre hotfix', origin: { kind: 'sdk' }, presentation })
  expect(asAgent.text).toContain('Only the person')
  expect(isHeld(await $.tool.call(createPr))).toBe(true)
  const asPerson = await $.command.run({ command: 'pr-gate', args: 'waive pre hotfix', origin: { kind: 'composer' }, presentation })
  expect(asPerson.text).toContain('waived pre-PR review for feat/x')
  expect(isHeld(await $.tool.call(createPr))).toBe(false)
  expect(w.opened).toHaveLength(1)
})

for (const action of ['stop', 'waive-pre']) {
  test(`pane ${action} rendered for L1 cannot act on a replacement run for L2`, async ($, on) => {
    const w = world(on)
    let replacement: Run | undefined
    on('state.get', RUN, (_$, e, next) => replacement ? { value: { value: replacement } } as never : next(e))
    await $.tool.call(createPr)
    const ui = await $.ui.mount({
      plugin: 'pr-lifecycle', surface: 'desktop', component: 'Pane', requestId: 'pr-lifecycle',
      props: { title: 'PR lifecycle', isFocused: true, bodyColumns: 48, placement: 'dock', scroll: { top: 0, bodyRows: 40, rows: 40 } as never, view: {} as never },
    })
    if (action === 'waive-pre') await ui.press({ key: action })
    const other = { ...recordOf(w), lifecycleId: 'L2', root: '/b', branch: 'feature/b' }
    w.store.set(recordKey(other.root, other.branch), other)
    replacement = { ...await runOf(w), id: 'replacement', root: other.root, branch: other.branch }
    const before = JSON.stringify([[...w.store], w.run])
    if (action === 'stop') await ui.press({ key: action })
    else await ui.input({ key: 'reason', text: 'reviewed' })
    expect(w.toasts.at(-1)).toContain('Not applied')
    expect(JSON.stringify([[...w.store], w.run])).toBe(before)
    expect(w.prompts).toEqual([])
    await ui.unmount()
  })
}

test('the pane lists the to-dos and the findings on each surface', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'pr-lifecycle',
      surface,
      component: 'Pane',
      requestId: 'pr-lifecycle',
      props: {
        title: 'PR lifecycle',
        isFocused: false,
        bodyColumns: 48,
        placement: 'dock',
        scroll: { top: 0, bodyRows: 40, rows: 40 } as never,
        view: {} as never,
      },
    })
    expect(await ui.find({ type: 'Text', text: 'in progress: fixing round 1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'R1-1 [P1] Unvalidated redirect' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Round 1 · codex review — FAIL · 1 blocking' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'pre-PR · 0/4 rounds used' })).toBeDefined()
    if (surface === 'desktop') {
      await ui.press({ key: 'stop' })
      expect(await ui.find({ type: 'Text', text: 'STOPPED' })).toBeDefined()
    }
    await ui.unmount()
  }
  expect((await runOf(w)).status).toBe('stopped')
})

test('R81: the pane\'s Stop runs /pr-gate stop: logged as the person, and the agent is told', async ($, on) => {
  const w = world(on)
  await $.tool.call(createPr)
  await done($, turn(review('r1-review', 'FAIL', [P1])))
  const ui = await $.ui.mount({
    plugin: 'pr-lifecycle',
    surface: 'desktop',
    component: 'Pane',
    requestId: 'pr-lifecycle',
    props: { title: 'PR lifecycle', isFocused: false, bodyColumns: 48, placement: 'dock', scroll: { top: 0, bodyRows: 40, rows: 40 } as never, view: {} as never },
  })
  await ui.press({ key: 'stop' })
  await ui.unmount()
  await w.clock.advance(1000)
  expect((await runOf(w)).status).toBe('stopped')
  expect(w.prompts.at(-1)).toContain('the person stopped the gate')
  expect(recordOf(w).log?.some(one => one.kind === 'person' && one.text.includes('/pr-gate stop'))).toBe(true)
})
