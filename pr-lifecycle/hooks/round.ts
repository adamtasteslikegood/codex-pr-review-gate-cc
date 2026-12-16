// pr-lifecycle's rounds: each step is an agent, and its `turn.complete` moves the
// round on. A round that ends goes into the lifecycle record, and the controller
// (`advance`) chooses what comes next from the record alone. Nothing here waits
// on a step inside one dispatch. `advance` lives here, not in register.tsx: the
// engine follows `$` across files only into function declarations it can see.

import { atom, update } from 'claude-code'
import type { EngineInterface, PluginOptions } from 'claude-code'
import type { ResumeTarget } from '../types'
import { checkoutProblem, matchesResume } from './resume'
import type { Selection } from './resume'

import type { CheckState, Effort, Evidence, Finding, LifecycleRecord, LogEntry, MergeMethod, Pending, RanModels, Role, RoundRecord, Run, RunStatus, Severity, Standing, Step, Waiver } from '../types'
import {
  compileRisk,
  fixPrompt,
  lowerOf,
  heldPrompt,
  isModelId,
  prPrompt,
  readDispositions,
  readLinks,
  readReview,
  readTrailer,
  readTriage,
  readCheck,
  readVerdicts,
  readVerify,
  readyPrompt,
  replyIdOf,
  replyIdsOf,
  reportPrompt,
  reviewPrompt,
  stepDown,
  stepOf,
  TRAILER,
  triagePrompt,
  verifyPrompt,
} from './core'
import {
  collectionDone,
  isTrusted,
  isWorkflowFile,
  postsFor,
  readCheckRuns,
  readInlineComments,
  readIssueComments,
  readRequested,
  readRequiredChecks,
  readRequiredWorkflows,
  readReviews,
  readRoster,
  readSources,
  readStatuses,
  severityHint,
  SOURCES_QUERY,
  SOURCES_WITH_FILES_QUERY,
} from './github'
import type { Check, Feedback, RequiredCheck, RequiredWorkflow, Roster, Source } from './github'
import {
  acceptRebuttal,
  answersOf,
  applyAnswer,
  applyLinks,
  decideNext,
  dropLink,
  holdText,
  lapseWaivers,
  checksOwed,
  isAcceptedRebuttal,
  isBlocking,
  isChargedRound,
  isDisputed,
  isLinkOwed,
  isDeferralOwed,
  isReverifyOwed,
  lastCoveredHead,
  markHeld,
  markVerified,
  mergeFindings,
  mergeHolds,
  newLifecycleId,
  newRecord,
  nextIds,
  mayAcknowledge,
  filingPeak,
  gateGrant,
  GATE_ROUNDS,
  lateBlockers,
  planIssues,
  raisedIn,
  readDiff,
  refuseLink,
  rejections,
  relocate,
  roundOf,
  ruleDeferral,
  securityHolds,
  standingOf,
  triage,
  unresolvedBlockers,
  usedRounds,
  verificationOwed,
  waivedIds,
  linkTo,
  withLinkedPeak,
  titlesAtAnyPeak,
  FILING_MARK,
  filingMark,
  githubBody,
  withRound,
  isFileable,
  isAcliMissing,
  jiraAdvice,
  ACLI_NOT_STARTED,
  WRITE_FAILED,
  isFollowUpRef,
  isSettledByIssue,
  issueBody,
  issueLine,
  issueOf,
  issueTitle,
  isMergeFileable,
  ticketLine,
  ticketTitle,
  titleOf,
  untrackedSecurity,
} from './lifecycle'
import type { Allowances, MergeKind, Next, TicketItem, TriageClass, WithId } from './lifecycle'
import {
  beatLease,
  dropLease,
  forgetLeases,
  claimAgeMs,
  isHeldByOther,
  ledgerCall,
  liveRecords,
  LOG_CAP,
  loadRecord,
  logEvent,
  ownerOf,
  recordKey,
  RelayMoved,
  RelayRefused,
  releaseLease,
  setOwner,
  StaleRecord,
  transact,
  updateRecord,
} from './store'
import type { LeaseHeld, LeaseIdentity } from './store'
// `.github/pr-gate.json` as the base has it (R67): in relay.ts, which reads `sharedStore` from it and must not import this file.
import { baseFileOf, filingSecret, leaseSecret } from './relay'

export const PANE = 'pr-lifecycle'
const RUN = { plugin: 'pr-lifecycle', key: 'run' } as const
const runAtom = atom(RUN, null)
const tickAtom = atom({ plugin: 'pr-lifecycle', key: 'tick' } as const, 0)
export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

type Engine = EngineInterface

export type Config = {
  allowances: Allowances
  bases: string[]
  enforce: boolean
  enforceMerge: boolean
  fixer: 'main' | 'subagent'
  fixReview: 'auto' | 'always' | 'never'
  onExhausted: 'open-pr' | 'stop'
  openPr: boolean
  highRisk: RegExp | undefined
  stepTimeoutMs: number
  routineRoundMs: number
  waitCapMs: number
  quietMs: number
  /** Effort for a standard change (reviewEffort). */
  effort: Effort
  /** Effort for a light-lane (chore/) branch that is not high blast radius. */
  lightEffort: Effort
  /** Effort a high blast-radius change starts at (R69). */
  highEffort: Effort
  /** Effort of every Codex dispatch after a lifecycle's first review round, never above the tier's own start (R69). */
  rereviewEffort: Effort
  light: RegExp | undefined
  /** The Claude model of the sub-agents that run Codex (R68); undefined inherits the session's model. */
  runnerModel: string | undefined
  /** The Claude model of the fix sub-agent and the fix reviewer (R68); undefined inherits the session's model. */
  fixAgentModel: string | undefined
  /** The Codex model for standard and light-lane changes (R69); undefined names none, so gstack's own order picks it. */
  codexModel: string | undefined
  /** The Codex model for high blast-radius changes (R69); undefined names none. */
  codexModelHigh: string | undefined
  /** The spec handle each filed issue's title names (R92); undefined names none. Repository file only. */
  issueSpec: string | undefined
  /** How the agent merges once nothing holds the merge (R93). Repository file only. */
  mergeMethod: MergeMethod
  /** How often the merge watcher reads a waiting record's PR state, in minutes (spec §5.13.3, R95). Repository file only. */
  mergeWatchMinutes: number
  /** The Jira project a security finding's ticket is filed in (spec §5.13.7), such as `KAN`; undefined files none. Repository file only. */
  jiraProject: string | undefined
  /** Plugin options whose value was invalid, each with why: the default applies to them. */
  badOptions: string[]
}

const isEffort = (value: unknown): value is Effort => value === 'high' || value === 'medium' || value === 'low'

const effortOf = (value: unknown, fallback: Effort): Effort => (isEffort(value) ? value : fallback)

/** What the plugin and a repository's file default each model to. One place, so a model rename is one change. */
export const MODELS = { runnerModel: 'sonnet', fixAgentModel: 'opus', codexModel: 'gpt-6-luna', codexModelHigh: 'gpt-6-astra' } as const

type ModelKey = keyof typeof MODELS

/** A model setting: { model } when valid (undefined for an empty string, which names none), undefined when invalid. */
const modelOf = (value: unknown): { model: string | undefined } | undefined => {
  if (typeof value !== 'string') return undefined
  const said = value.trim()
  if (said === '') return { model: undefined }
  return isModelId(said) ? { model: said } : undefined
}

/** The most rounds an allowance may be set to, by the options or by a repository's file. */
const CAPS = { standard: 10, high: 12, light: 10 } as const

/** A whole count of at least 1, or undefined. */
const countOf = (value: unknown): number | undefined => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined
}

export function configOf(options: PluginOptions): Config {
  const number = (key: string, fallback: number): number => countOf(options[key]) ?? fallback
  const badOptions: string[] = []
  // Unset is the default; an empty string names no model; anything else invalid is the default, and reported.
  const model = (key: ModelKey): string | undefined => {
    if (options[key] === undefined) return MODELS[key]
    const read = modelOf(options[key])
    if (read !== undefined) return read.model
    badOptions.push(`${key} (not a model id)`)
    return MODELS[key]
  }
  const effort = (key: string, fallback: Effort): Effort => {
    if (options[key] !== undefined && !isEffort(options[key])) badOptions.push(`${key} (not low, medium or high)`)
    return effortOf(options[key], fallback)
  }
  const bases = String(options.bases ?? 'dev,main')
    .split(',')
    .map(one => one.trim())
    .filter(one => one !== '')
  return {
    // 0.3.1's maxRounds is read when allowanceStandard is unset (a hand-written options file).
    allowances: {
      standard: Math.min(number('allowanceStandard', number('maxRounds', 4)), CAPS.standard),
      high: Math.min(number('allowanceHigh', 6), CAPS.high),
      light: Math.min(number('allowanceLight', 3), CAPS.light),
    },
    bases: bases.length > 0 ? bases : ['dev', 'main'],
    enforce: options.enforce !== false,
    enforceMerge: options.enforceMerge !== false,
    fixer: options.fixer === 'subagent' ? 'subagent' : 'main',
    fixReview: options.fixReview === 'always' || options.fixReview === 'never' ? options.fixReview : 'auto',
    onExhausted: options.onExhausted === 'stop' ? 'stop' : 'open-pr',
    openPr: options.openPr !== false,
    highRisk: compileRisk(String(options.highRiskPaths ?? '')),
    stepTimeoutMs: number('stepTimeoutMinutes', 30) * 60_000,
    routineRoundMs: number('routineRoundMinutes', 3) * 60_000,
    waitCapMs: number('waitCapMinutes', 20) * 60_000,
    quietMs: number('quietMinutes', 3) * 60_000,
    effort: effort('reviewEffort', 'medium'),
    lightEffort: effort('lightEffort', 'low'),
    highEffort: effort('highEffort', 'medium'),
    rereviewEffort: effort('rereviewEffort', 'low'),
    light: compileRisk(String(options.lightBranches ?? '^chore/')),
    runnerModel: model('runnerModel'),
    fixAgentModel: model('fixAgentModel'),
    codexModel: model('codexModel'),
    codexModelHigh: model('codexModelHigh'),
    issueSpec: undefined,
    mergeMethod: 'merge',
    mergeWatchMinutes: 5,
    jiraProject: undefined,
    badOptions,
  }
}

/** What the plugin options got wrong, said where the person sees it, as R67 says a repository file's. */
export const badOptionsNote = (bad: readonly string[]): string => `Plugin options: ignored ${bad.join(', ')}; the defaults apply instead.`

/**
 * A repository's own round settings over the plugin options (R67): `.github/pr-gate.json` on the base may set allowanceStandard,
 * allowanceHigh, allowanceLight, lightBranches, onExhausted, highRiskPaths, issueSpec (R92), mergeMethod (R93), mergeWatchMinutes (R95)
 * and jiraProject (spec §5.13.7), and the models and efforts (R68, R69),
 * each read as configOf reads the option. A key whose value is invalid is left to the option and named in `ignored`; an empty
 * regular expression turns its match off, and an empty model names none, as the option does.
 */
export function overrideConfig(c: Config, text: string | undefined): { config: Config; ignored: string[] } {
  if (text === undefined || text.trim() === '') return { config: c, ignored: [] }
  let row: unknown
  try {
    row = JSON.parse(text)
  } catch {
    return { config: c, ignored: ['the file (not valid JSON)'] }
  }
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return { config: c, ignored: ['the file (not a JSON object)'] }
  const r = row as Record<string, unknown>
  const ignored: string[] = []
  const bad = (key: string, why: string): undefined => {
    ignored.push(`${key} (${why})`)
    return undefined
  }
  const count = (key: 'allowanceStandard' | 'allowanceHigh' | 'allowanceLight', cap: number): number | undefined => {
    const value = r[key]
    if (value === undefined) return undefined
    const n = typeof value === 'number' || typeof value === 'string' ? countOf(value) : undefined
    return n === undefined ? bad(key, 'not a number of at least 1') : Math.min(n, cap)
  }
  // Set or not, and what to: an empty string sets "no match", which compileRisk alone cannot tell from an invalid pattern.
  const pattern = (key: 'lightBranches' | 'highRiskPaths'): { re: RegExp | undefined } | undefined => {
    const value = r[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string') return bad(key, 'not a string')
    if (value.trim() === '') return { re: undefined }
    const re = compileRisk(value)
    return re === undefined ? bad(key, 'not a valid regular expression') : { re }
  }
  const standard = count('allowanceStandard', CAPS.standard)
  const high = count('allowanceHigh', CAPS.high)
  const lightRounds = count('allowanceLight', CAPS.light)
  const light = pattern('lightBranches')
  const onExhausted =
    r.onExhausted === undefined || r.onExhausted === 'open-pr' || r.onExhausted === 'stop' ? r.onExhausted : bad('onExhausted', 'not open-pr or stop')
  const issueSpec =
    r.issueSpec === undefined ? undefined : typeof r.issueSpec === 'string' && r.issueSpec.trim() !== '' ? r.issueSpec.trim().slice(0, 80) : bad('issueSpec', 'not a non-empty string')
  const mergeMethod =
    r.mergeMethod === undefined || r.mergeMethod === 'merge' || r.mergeMethod === 'squash' || r.mergeMethod === 'rebase'
      ? r.mergeMethod
      : bad('mergeMethod', 'not merge, squash or rebase')
  const watch = r.mergeWatchMinutes
  const mergeWatchMinutes =
    watch === undefined ? undefined : typeof watch === 'number' && Number.isInteger(watch) && watch >= 1 && watch <= 60 ? watch : bad('mergeWatchMinutes', 'not a whole number of minutes from 1 to 60')
  const jira = r.jiraProject
  const jiraProject =
    jira === undefined ? undefined : typeof jira === 'string' && /^[A-Z][A-Z0-9]+$/.test(jira) ? jira : bad('jiraProject', 'not a Jira project key such as KAN')
  const highRisk = pattern('highRiskPaths')
  // Set or not, and to what: an empty string sets "no model", which undefined alone cannot tell from unset.
  const model = (key: ModelKey): { model: string | undefined } | undefined =>
    r[key] === undefined ? undefined : (modelOf(r[key]) ?? bad(key, 'not a model id'))
  const models = {
    runnerModel: model('runnerModel'),
    fixAgentModel: model('fixAgentModel'),
    codexModel: model('codexModel'),
    codexModelHigh: model('codexModelHigh'),
  }
  const effort = (key: string): Effort | undefined => {
    const value = r[key]
    return value === undefined ? undefined : isEffort(value) ? value : bad(key, 'not low, medium or high')
  }
  const efforts = { effort: effort('reviewEffort'), lightEffort: effort('lightEffort'), highEffort: effort('highEffort'), rereviewEffort: effort('rereviewEffort') }
  // The collection waits are the roster's to read (readRoster drops a bad one); they are reported here with the rest.
  for (const key of ['quietMinutes', 'waitCapMinutes']) {
    const value = r[key]
    if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && value >= 1)) bad(key, 'not a number of minutes of at least 1')
  }
  return {
    config: {
      ...c,
      allowances: { standard: standard ?? c.allowances.standard, high: high ?? c.allowances.high, light: lightRounds ?? c.allowances.light },
      onExhausted: onExhausted ?? c.onExhausted,
      issueSpec: issueSpec ?? c.issueSpec,
      mergeMethod: mergeMethod ?? c.mergeMethod,
      mergeWatchMinutes: mergeWatchMinutes ?? c.mergeWatchMinutes,
      jiraProject: jiraProject ?? c.jiraProject,
      highRisk: highRisk === undefined ? c.highRisk : highRisk.re,
      light: light === undefined ? c.light : light.re,
      effort: efforts.effort ?? c.effort,
      lightEffort: efforts.lightEffort ?? c.lightEffort,
      highEffort: efforts.highEffort ?? c.highEffort,
      rereviewEffort: efforts.rereviewEffort ?? c.rereviewEffort,
      runnerModel: models.runnerModel === undefined ? c.runnerModel : models.runnerModel.model,
      fixAgentModel: models.fixAgentModel === undefined ? c.fixAgentModel : models.fixAgentModel.model,
      codexModel: models.codexModel === undefined ? c.codexModel : models.codexModel.model,
      codexModelHigh: models.codexModelHigh === undefined ? c.codexModelHigh : models.codexModelHigh.model,
    },
    ignored,
  }
}

/** What a repository's file got wrong, said once where the person sees it (R67). */
export const ignoredNote = (base: string, ignored: readonly string[]): string =>
  `The base's .github/pr-gate.json (origin/${base}): ignored ${ignored.join(', ')}; the plugin options apply instead.`

export const elapsed = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
}

/** Sets a step, adding it ahead of the closing "open PR" step when it is new. */
export function withStep(steps: readonly Step[], step: Step): Step[] {
  if (steps.some(one => one.id === step.id)) {
    return steps.map(one => (one.id === step.id ? { ...one, ...step } : one))
  }
  const last = steps.findIndex(one => one.id === 'pr')
  return last < 0 ? [...steps, step] : [...steps.slice(0, last), step, ...steps.slice(last)]
}

// The module's own: what `register` was last given, and what a reload resets.
let config: Config = configOf({})
// Unknown after a reload, so the first event looks; false once no run is on.
let isLive = true
let ticker: { cancel: () => void } | undefined
// One poll at a time: ticks overlap while gh is slow.
let isPolling = false

export function setup(c: Config): void {
  config = c
  queued = []
  required.clear()
  botApps.clear()
  // A reload drops the module's timers: the merge watcher starts afresh when something needs it.
  stopWatcher()
  watchRoots.clear()
  // And its kept relay leases: the next boundary claims afresh (Task 8).
  forgetLeases()
}

// This session (#13): its id, read once, and whether a person is at its prompt (session.start says; a reload keeps the default).
let me: string | undefined
let isInteractive = true
// When this session last beat for its run's record; 0 makes the next tick claim it.
let beatAt = 0
const BEAT_MS = 30_000
/** How often the ticker beats a relay lease (Task 8, spec §4): well inside its 120 s, and each action boundary beats it too. */
export const RELAY_BEAT_MS = 60_000
// The ticker's period: RELAY_BEAT_MS while the run's record is on the relay, else BEAT_MS.
let beatEvery = BEAT_MS
// Who holds the lease a claim was refused for, and until when (R105): a person is told, never left with a bare "another session".
let heldNote: string | undefined

/** Why the last `claimRecord` was refused on the relay, for the person: who holds the lifecycle until when. Undefined otherwise. */
export const heldNoteOf = (): string | undefined => heldNote

const heldText = (lease: LeaseHeld): string =>
  `session ${lease.holder.slice(0, 8)}${lease.principal === undefined ? '' : ` of ${lease.principal}`} holds this lifecycle until ${new Date(lease.until).toISOString()}`

export function setSession(interactive: boolean): void {
  isInteractive = interactive
  me = undefined
}

export async function sessionIdOf($: Engine): Promise<string> {
  me ??= await $.session.id()
  return me
}

/**
 * Makes this session the record's owner (#13): a start, a resume or a person's command takes the record. A headless session
 * (`-p`, the SDK) never takes one another session holds; false then. On the relay (Task 8, R105) an interactive session takes the
 * lease, which only the same principal may while it is live, and a headless one claims it; a 423 is false, and `heldNoteOf` says who
 * holds it until when. A relay that refuses this checkout is false too: it stands down, never falls back.
 */
export async function claimRecord($: Engine, root: string, branch: string, selection?: Selection): Promise<boolean> {
  return !!(await claimDriver($, root, branch, selection))
}

export async function claimDriver(
  $: Engine, root: string, branch: string, request?: Selection | { postWaiver: 'local' | 'shared' },
): Promise<{ lease?: LeaseIdentity } | undefined> {
  heldNote = undefined
  const selection = request && 'target' in request ? request : undefined
  const postWaiver = request && 'postWaiver' in request ? request.postWaiver : undefined
  const now = await $.clock.now()
  const id = await sessionIdOf($)
  const before = await ownerOf($, root, branch)
  if (selection && (!matchesResume(selection.target, await loadRecord($, root, branch)) || before?.sessionId !== selection.driver)) return undefined
  if (!isInteractive && isHeldByOther(before, id, now)) return undefined
  const requireRelay = selection?.target.isShared === true || postWaiver === 'shared'
  const lease = await setOwner($, root, branch, { sessionId: id, beatAt: now }, { isTake: isInteractive && !requireRelay && !postWaiver, requireRelay })
  if (requireRelay && ('down' in lease || 'local' in lease)) {
    heldNote = 'the relay could not confirm ownership'
    return undefined
  }
  if ('held' in lease || 'lost' in lease || 'refused' in lease || 'free' in lease) {
    const held = 'held' in lease ? lease.held : 'lost' in lease ? lease.held : undefined
    // A refused credential says so, as a stand-down on a refused commit does: never a bare "another session runs this lifecycle".
    heldNote = held !== undefined ? heldText(held) : 'refused' in lease ? new RelayRefused(lease.refused).message : undefined
    if (heldNote !== undefined) $.ui.status(`pr-gate: ${heldNote}`)
    return undefined
  }
  beatEvery = 'mine' in lease ? RELAY_BEAT_MS : BEAT_MS
  beatAt = now
  if (before !== undefined && before.sessionId !== id) {
    const line = `session ${id.slice(0, 8)} took the record over from ${before.sessionId.slice(0, 8)}`
    await logEvent($, root, branch, 'session', line, selection?.target.lifecycleId)
  }
  return 'mine' in lease ? { lease: lease.mine } : {}
}

/** Whether another session holds the record now: this one then sends its agent nothing and stands down. */
export async function isOwnedElsewhere($: Engine, root: string, branch: string): Promise<boolean> {
  return isHeldByOther(await ownerOf($, root, branch), await sessionIdOf($), await $.clock.now())
}

async function retainFirstLease($: Engine, run: RecordKey, lease: LeaseIdentity): Promise<void> {
  if (run.id && !run.resumeTarget?.isShared && !run.lease) {
    await patch($, run.id, one => one.lease ? one : { ...one, lease })
  }
}

/**
 * The ticker's beat, on its first tick and then every 30 s (every RELAY_BEAT_MS on the relay): false when another session holds the
 * record. A ticker never takes a record another session holds, not even a restarted one: only a person's command, or an owner gone
 * quiet, moves it (#13). On the relay it beats the lease, or claims it with none kept; a relay down, or a record not on it, beats the
 * local owner as before.
 */
async function beat($: Engine, run: Run, now: number): Promise<boolean> {
  if (beatAt !== 0 && now - beatAt < beatEvery) return true
  const lease = await beatLease($, run.root, run.branch, async () => !run.resumeTarget?.isShared)
  if ('mine' in lease) {
    await retainFirstLease($, run, lease.mine)
    beatEvery = RELAY_BEAT_MS
    beatAt = now
    return true
  }
  if (run.resumeTarget?.isShared || (!('local' in lease) && !('down' in lease))) return false
  beatEvery = BEAT_MS
  if (await isOwnedElsewhere($, run.root, run.branch)) return false
  return claimRecord($, run.root, run.branch)
}

/** Whether this session may act on the run's record now; when another session holds it, this one stands down (#13). */
export async function isStillMine($: Engine, run: Pick<Run, 'root' | 'branch'>): Promise<boolean> {
  if (!(await isOwnedElsewhere($, run.root, run.branch))) return true
  await standDown($, run)
  return false
}

async function pauseResume($: Engine, run: RecordKey, problem: string): Promise<void> {
  const target = run.resumeTarget
  if (!target) return
  const message = `${problem}; check /pr-gate status #${target.pr}.`
  $.ui.status(`pr-gate: ${message}`)
  if (!run.id) return
  const lease = target.isShared ? target.lease : run.lease
  const stopped = await patch($, run.id, one => ({ ...one, status: 'stopped', phase: 'done', message, pending: [], activity: '' }))
  if (!stopped || !matchesResume(target, await loadRecord($, target.root, target.branch))) return
  if (!(await isOwnedElsewhere($, target.root, target.branch))) {
    await updateRecord($, target.root, target.branch, one => matchesResume(target, one) ? { ...one, postStatus: 'stopped', message } : one)
    await releaseLease($, target.root, target.branch, lease)
  }
}

/**
 * An action boundary (Task 8, spec §4): called before each agent turn, sub-agent spawn and gh write. On the relay it beats the
 * lease (or claims one this session doesn't keep) and is true only on a 200; a 409, 423 or 410 has emptied the kept lease, and this
 * session stands down. A relay down, or a record not on it, answers `isStillMine`. A step already in flight may finish.
 */
export async function boundary($: Engine, run: RecordKey): Promise<boolean> {
  const target = run.resumeTarget
  if (target) {
    const at = run.headSha ? { ...target, head: run.headSha } : target
    const problem = await checkoutProblem($, at, true, run.closed)
    const current = await loadRecord($, target.root, target.branch)
    const matches = run.archivedGeneration === undefined ? matchesResume(target, current)
      : current?.phase === 'archived' && current.generation === run.archivedGeneration && current.head === target.head
    if (problem || !matches) {
      await pauseResume($, run, problem ?? 'the selected lifecycle changed')
      return false
    }
    if (run.id && !(await isRunning($, run.id))) return false
  }
  return confirmOwner($, run)
}

async function confirmOwner($: Engine, run: RecordKey): Promise<boolean> {
  // With no running run of this record, a boundary beats only a lease this session keeps (Task 8 review): never claims one, which
  // nothing would beat or release. The end of a run's prompt, after its release, then leaves the relay with no lease.
  const mayClaim = async (): Promise<boolean> => {
    if (run.resumeTarget?.isShared) return false
    const live = await getRun($)
    return live !== null && live.status === 'running' && sameRecord(live, run)
  }
  const lease = await beatLease($, run.root, run.branch, mayClaim)
  if (!run.resumeTarget?.isShared && ('local' in lease || 'down' in lease || 'unkept' in lease)) return isStillMine($, run)
  if ('mine' in lease) {
    await retainFirstLease($, run, lease.mine)
    // A boundary's beat is the ticker's too: its next falls RELAY_BEAT_MS after this one.
    beatEvery = RELAY_BEAT_MS
    beatAt = await $.clock.now()
    return true
  }
  await standDown($, run, 'held' in lease ? lease.held : 'lost' in lease ? lease.held : undefined)
  return false
}

/**
 * A change the shared store would not take at a non-pure site (Task 8): a stale commit, a lease another session holds, a record
 * moved under another lifecycle, or a refusal. This session stands down with a log line; never a crash. False for any other error.
 */
export async function isStoodDownBy($: Engine, key: Pick<Run, 'root' | 'branch'>, error: unknown): Promise<boolean> {
  if (!((error instanceof StaleRecord && error.isHeld) || error instanceof RelayMoved || error instanceof RelayRefused)) return false
  const held = error instanceof StaleRecord ? error.lease : undefined
  // A start refused here says why, as a refused claim does.
  heldNote = held === undefined ? error.message : heldText(held)
  await standDown($, key, held, error.message)
  return true
}

/**
 * A plain stale commit at a non-pure site (a 409 with no lease held elsewhere): the run is kept, nothing of this change is written,
 * and the next tick works from the relay's record (spec §14). Only a 423, a moved record or a refusal stands down.
 */
export const isKeptBy = (error: unknown): boolean => error instanceof StaleRecord && !error.isHeld

/**
 * Another session runs this record's lifecycle: this one drops its copy of the run, unfinished, and leaves the record alone. Its
 * line goes through `logEvent`, the relay's lease-free `log` for a record there (spec §5), never a commit.
 */
async function standDown($: Engine, run: RecordKey, held?: LeaseHeld, why?: string): Promise<void> {
  const live = await getRun($)
  if (run.paneRecord && !samePaneRecord(run.paneRecord, await loadRecord($, run.root, run.branch))) return
  if (live === null || (live.root === run.root && live.branch === run.branch)) {
    stopTicker()
    isLive = false
    await update($, runAtom, () => null)
  }
  // Its kept lease is gone too (spec §4): its next ownership check reads the relay, and never answers "mine" from the cache.
  await dropLease($, run.root, run.branch)
  const retry = run.resumeTarget?.isShared
    ? `The relay did not confirm ownership. Wait for connectivity and lease release or expiry, then retry /pr-gate resume #${run.resumeTarget.pr}.`
    : undefined
  if (retry) $.ui.toast(`pr-gate: ${retry}`)
  $.ui.status(`pr-gate: ${retry ?? (held === undefined ? 'another session runs this lifecycle' : heldText(held))}`)
  const text = `session ${(await sessionIdOf($)).slice(0, 8)} stood down: ${retry ?? 'another session runs the record'}`
  const said = held !== undefined ? `${text} (${heldText(held)})` : why !== undefined ? `${text} (${why})` : text
  // A relay that refuses the line too stands nothing further down: the session already did.
  await logEvent($, run.root, run.branch, 'session', said, run.paneRecord?.lifecycleId ?? run.resumeTarget?.lifecycleId).catch(() => undefined)
}

export const isLiveNow = (): boolean => isLive
export const setLive = (v: boolean): void => {
  isLive = v
}

/** The effort a branch's tier and lane call for, before any carried or timeout step-down: `c` is the base's settings (configFor). */
export const defaultEffort = (rec: Pick<LifecycleRecord, 'tier' | 'lane'>, c: Config): Effort =>
  rec.tier === 'high' ? c.highEffort : rec.lane === 'light' ? c.lightEffort : c.effort

/** The Codex model the gate names for a tier (R69); undefined names none, so gstack's own order picks it. */
export const codexModelFor = (tier: LifecycleRecord['tier'], c: Config): string | undefined => (tier === 'high' ? c.codexModelHigh : c.codexModel)

/**
 * The Claude model of a sub-agent (R68): the fixer and the pre-PR fix reviewer get fixAgentModel; the Codex runners (review,
 * challenge, and the post-PR rebuttal check) get runnerModel. Undefined inherits the session's model.
 */
export const agentModelFor = (role: Role, lifecycle: Run['lifecycle'], c: Config): string | undefined =>
  role === 'fix' || (role === 'verify' && lifecycle === 'pre') ? c.fixAgentModel : c.runnerModel

// Prompts decided while a /pr-gate command (or the session start) holds the turn: the host refuses a submit then, so they wait here.
// Each outermost hold is a batch: its flush sends only its own entries, and a note merges only within it (PR #19 review).
type Queued = { text: string; key: RecordKey; batch: number; isNote?: boolean }
let holdDepth = 0
let batch = 0
let queued: Queued[] = []

export const resumeQueued = (target: ResumeTarget): boolean => queued.some(one =>
  one.key.resumeTarget?.lifecycleId === target.lifecycleId && sameRecord(one.key, target))

/** The record a prompt is about: it is sent only while this session still holds it (#13). */
export type RecordKey = Pick<Run, 'root' | 'branch' | 'resumeTarget' | 'lease'> & Partial<Pick<Run, 'id' | 'headSha'>> & {
  closed?: 'MERGED' | 'CLOSED'
  archivedGeneration?: number
  paneRecord?: LifecycleRecord
  paneLease?: LeaseIdentity
}

const sameRecord = (a: RecordKey, b: RecordKey): boolean => a.root === b.root && a.branch === b.branch

export type PaneTarget = {
  record: LifecycleRecord; slug: string; key: string; accepted?: boolean; attemptSaved?: boolean; release?: () => void; lease?: LeaseIdentity
}

const paneIdentity = (rec: LifecycleRecord) => [rec.root, rec.branch, rec.base, rec.lifecycleId, rec.generation, rec.slug, rec.pr, rec.head, rec.phase]

const samePaneRecord = (expected: LifecycleRecord, current: LifecycleRecord | undefined): boolean =>
  current !== undefined && JSON.stringify(paneIdentity(current)) === JSON.stringify(paneIdentity(expected))

export const paneKey = (rec: LifecycleRecord, run: Run | null, slug: string): string => JSON.stringify([
  slug, ...paneIdentity(rec), rec.preStatus, rec.postStatus, rec.waivers.length,
  run?.id, run?.lifecycleId, run?.root, run?.branch, run?.base, run?.headSha, run?.lifecycle, run?.round, run?.phase, run?.status, run?.effort,
])

export async function paneRun($: Engine, pane: PaneTarget, rec: LifecycleRecord | undefined): Promise<Run | null | undefined> {
  if (!rec || await isOwnedElsewhere($, rec.root, rec.branch)) return undefined
  let matched: Run | null | undefined
  await update($, runAtom, current => {
    const live = current ?? null
    matched = paneKey(rec, live, pane.slug) === pane.key ? live : undefined
    return live
  })
  return matched
}

export async function confirmPanePre($: Engine, pane: PaneTarget, written: LifecycleRecord, run: Run | null): Promise<string | undefined> {
  const { root, branch, relayRev } = written
  if (relayRev === undefined && pane.record.relayRev === undefined) return undefined
  const saved = await loadRecord($, root, branch)
  const waiver = written.waivers.at(-1)
  if (!saved || !samePaneRecord(written, saved) || !waiver) return 'The review changed. Check /pr-gate status.'
  if (saved.relayRev !== undefined && saved.relayRev > (relayRev ?? 0) && saved.waivers.some(one =>
    one.scope === waiver.scope && one.at === waiver.at && one.head === waiver.head && one.base === waiver.base &&
    one.by === waiver.by && one.reason === waiver.reason)) return undefined
  const message = 'Waiver pending relay confirmation. Check /pr-gate status after reconnecting, then resume the review.'
  if (run?.status === 'running') {
    const stopped = await patch($, run.id, one => ({
      ...one, status: 'stopped', phase: 'done', message, pending: [], activity: '',
      steps: one.steps.map(step => step.state === 'running' ? { ...step, state: 'skipped' } : step),
    }), pane.release)
    if (stopped) {
      dropQueued(run)
      stopTicker()
      isLive = false
      $.ui.status(undefined)
      await releaseLease($, root, branch, pane.lease)
    }
  }
  return message
}

/** Submits a prompt unless another session took its record meanwhile; this one then stands down instead (#13). */
async function deliver($: Engine, key: RecordKey, text: string): Promise<void> {
  const { root, branch, resumeTarget, closed, archivedGeneration, paneRecord } = key
  if (resumeTarget && (await getRun($))?.status === 'running') return
  try {
    if (paneRecord && !samePaneRecord(paneRecord, await loadRecord($, root, branch))) return
    if (!(await boundary($, { root, branch, resumeTarget, closed, archivedGeneration, paneRecord }))) return
    if (paneRecord && !samePaneRecord(paneRecord, await loadRecord($, root, branch))) return
    await $.prompt.submit({ text }).catch(() => undefined)
  } finally {
    if (resumeTarget?.isShared) await releaseLease($, root, branch, paneRecord ? key.paneLease : resumeTarget.lease)
  }
}

/**
 * Within one command's batch, an action's note and a prompt for the same record become one prompt: the note's first line leads it
 * (R81). What the note says holds the merge follows the prompt, so a failing check is not lost behind a ready prompt (gate R2-4);
 * only the note's own next step gives way to the prompt's.
 */
export function mergeNotes(held: readonly Queued[]): Queued[] {
  const isPair = (a: Queued, b: Queued): boolean => a.batch === b.batch && sameRecord(a.key, b.key)
  return held.flatMap(one => {
    if (one.isNote === true) return held.some(each => each.isNote !== true && isPair(each, one)) ? [] : [one]
    const note = held.find(each => each.isNote === true && isPair(each, one))
    if (note === undefined) return [one]
    const [lead = '', ...rest] = note.text.split('\n\n')
    const holds = rest.filter(part => !part.startsWith('Your next step:')).join('\n\n')
    return [{ ...one, text: [lead, one.text, ...(holds === '' ? [] : [holds])].join('\n\n') }]
  })
}

/**
 * Drops everything queued about `key`'s record and not yet sent: a stop or reset supersedes it (R81, PR #19 review). Every batch, the
 * caller's own too: a stop run while another command holds the turn shares that command's batch (gate R4-5), and stop and reset
 * call this before they queue their own note.
 */
export function dropQueued(key: RecordKey): void {
  queued = queued.filter(one => !sameRecord(one.key, key))
}

/** Runs `body` with the prompts it decides held back; once it has returned, its own batch is sent one second later, in order. */
export async function holdingPrompts<T>($: Engine, body: () => Promise<T>): Promise<T> {
  if (holdDepth === 0) batch += 1
  const mine = batch
  holdDepth += 1
  try {
    return await body()
  } finally {
    holdDepth -= 1
    if (holdDepth === 0 && queued.some(one => one.batch === mine)) {
      $.clock.after(1000, () => {
        const held = mergeNotes(queued.filter(one => one.batch === mine))
        queued = queued.filter(one => one.batch !== mine)
        void (async () => {
          for (const one of held) await deliver($, one.key, one.text)
        })()
      })
    }
  }
}

/**
 * Sends a prompt about `key`'s record to the main agent now, or after the command that holds the turn has returned. Either way
 * the owner is checked at delivery: a session that lost the record sends nothing (#13). `isNote`: an action's note, which a prompt
 * of the same command and record absorbs (R81).
 */
export async function say($: Engine, key: RecordKey, text: string, isNote = false): Promise<void> {
  if (holdDepth > 0) {
    queued.push({ text, key, batch, ...(isNote ? { isNote } : {}) })
    return
  }
  await deliver($, key, text)
}

/** The person's action, told to the agent (R81): what they did, what still holds, and the agent's next step. Queued as a note. */
export async function tellAgent($: Engine, key: RecordKey, did: string, next: string, standing?: Standing): Promise<void> {
  const lines = [`pr-gate: the person ${did}.`]
  const holds = standing === undefined ? '' : holdText(standing)
  if (holds !== '') lines.push('', holds)
  lines.push('', `Your next step: ${next}`)
  await say($, key, lines.join('\n'), true)
}

export async function getRun($: Engine): Promise<Run | null> {
  return (await $.state.get(RUN)).value ?? null
}

/** Whether run `id` is still the one in flight and running: a step re-reads it after a long await (finding 29, R80). */
async function isRunning($: Engine, id: string): Promise<boolean> {
  const live = await getRun($)
  return live !== null && live.id === id && live.status === 'running'
}

let runWrites = Promise.resolve()

export async function reserveRunWrite(): Promise<() => void> {
  const prior = runWrites
  let release!: () => void
  runWrites = new Promise<void>(resolve => { release = resolve })
  await prior
  return release
}

/**
 * Applies a change to the run in flight; a run that ended or was replaced is left alone, and null comes back for it (final review
 * M2), so a caller's `after === null` also catches a run stopped or waived since it was read.
 */
export async function patch($: Engine, id: string, change: (run: Run) => Run, reserved?: () => void): Promise<Run | null> {
  const release = reserved ?? await reserveRunWrite()
  let after: Run | null = null
  try {
    await update($, runAtom, run => {
      const isOurs = run !== null && run !== undefined && run.id === id && run.status === 'running'
      after = isOurs ? change(run) : null
      return isOurs ? after : (run ?? null)
    })
    return after
  } finally {
    release()
  }
}

/** Sets the closing "open PR" step of the run shown, running or not. */
export async function markPr($: Engine, state: Step['state'], detail: string | undefined): Promise<void> {
  await update($, runAtom, run =>
    run === null || run === undefined ? null : { ...run, steps: run.steps.map(step => (step.id === 'pr' ? { ...step, state, detail } : step)) },
  )
}

export async function git($: Engine, cwd: string | undefined, args: string[], timeoutMs = 30_000): Promise<{ isOk: boolean; out: string; err: string }> {
  const ran = await $.process.run(['git', ...args], { cwd, timeoutMs })
  return { isOk: ran.exitCode === 0, out: ran.stdout.trim(), err: ran.stderr.trim() }
}

/**
 * A `git fetch` tried once more when it fails (R1-10), so nothing is reviewed against a stale base. A ref the remote does not have is
 * no failure: there is nothing to fetch, and the caller finds the ref missing itself. `err` is git's own words, cut short.
 */
export async function fetchTwice($: Engine, cwd: string | undefined, args: string[], timeoutMs: number): Promise<{ isOk: boolean; err: string }> {
  let err = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    const ran = await git($, cwd, ['fetch', ...args], timeoutMs)
    if (ran.isOk || /couldn't find remote ref/i.test(ran.err)) return { isOk: true, err: '' }
    err = ran.err.split('\n').filter(Boolean).at(-1)?.slice(0, 200) ?? ''
  }
  return { isOk: false, err: err === '' ? 'git fetch failed' : err }
}

/**
 * Brings a clean local checkout up to the PR head (R71): a fetch, then a merge that only fast-forwards. True when HEAD is the PR
 * head after it. A dirty checkout, one with commits the PR lacks, or one on another branch is left as it is: that is the person's to sort out.
 */
export async function syncToHead($: Engine, root: string, branch: string, prHead: string): Promise<boolean> {
  const local = await git($, root, ['rev-parse', 'HEAD'])
  if (!local.isOk) return false
  if (local.out === prHead) return true
  // Only the PR's own branch is moved: a checkout switched to another branch meanwhile is never fast-forwarded to the PR head.
  const on = await git($, root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!on.isOk || on.out !== branch) return false
  const dirty = await git($, root, ['status', '--porcelain', '--untracked-files=no'])
  if (!dirty.isOk || dirty.out !== '') return false
  if (!(await fetchTwice($, root, ['--quiet', 'origin', branch], 60_000)).isOk) return false
  if (!(await git($, root, ['merge-base', '--is-ancestor', local.out, prHead])).isOk) return false
  if (!(await git($, root, ['merge', '--ff-only', '--quiet', prHead], 60_000)).isOk) return false
  const after = await git($, root, ['rev-parse', 'HEAD'])
  if (!after.isOk || after.out !== prHead) return false
  await logEvent($, root, branch, 'head', `caught the checkout up from ${local.out.slice(0, 7)} to the PR head ${prHead.slice(0, 7)}`)
  return true
}

/** gh can report the PR head from before a push that just landed (R71): origin's branch is the truth when it is the local HEAD. */
export async function isPushed($: Engine, root: string, branch: string, local: string): Promise<boolean> {
  const remote = await git($, root, ['ls-remote', 'origin', `refs/heads/${branch}`])
  return remote.isOk && remote.out.split(/\s/)[0] === local
}

/** Who wrote the local commits no origin branch has, for a stop that names them (R71): "abc1234 by Ann, def5678 by Bob". */
export async function unpushedBy($: Engine, root: string): Promise<string> {
  const log = await git($, root, ['log', '--format=%h by %an', 'HEAD', '--not', '--remotes=origin'])
  const lines = log.isOk ? log.out.split('\n').filter(Boolean) : []
  return lines.length === 0 ? '' : ` (${lines.slice(0, 5).join(', ')}${lines.length > 5 ? ', ...' : ''})`
}

/** The record's waivers at `head`, with each finding waiver whose finding's file changed since it was given marked lapsed (R55). */
export async function lapsedAt($: Engine, rec: Pick<LifecycleRecord, 'root' | 'waivers' | 'findings'>, head: string, now: number): Promise<Waiver[]> {
  const froms = [...new Set(rec.waivers.filter(one => one.scope === 'finding' && one.lapsedAt === undefined && one.head !== head).map(one => one.head))]
  const changed = new Map<string, ReadonlySet<string> | 'all'>()
  for (const from of froms) {
    const diff = await git($, rec.root, ['diff', '--name-only', from, head])
    changed.set(from, diff.isOk ? new Set(diff.out.split('\n').filter(Boolean)) : 'all')
  }
  return lapseWaivers(rec.waivers, rec.findings, from => changed.get(from) ?? 'all', head, now)
}

/**
 * The head moved from `from` to `to` (R56): each answered finding a change came near needs a re-check (`invalidate`, R73), and each
 * finding waiver whose finding's file changed since it was given lapses (R55). Git failing flags and lapses everything.
 */
export async function headMoved(
  $: Engine,
  root: string,
  rec: Pick<LifecycleRecord, 'waivers' | 'findings'>,
  from: string | undefined,
  to: string,
  now: number,
): Promise<{ findings: Finding[]; waivers: Waiver[] }> {
  // Only a change near a finding reopens it, read from the head its line was placed at (R73); git failing reopens everything.
  const bases = new Set(rec.findings.map(one => one.lineHead ?? from ?? to).filter(base => base !== to))
  const diffs = new Map<string, ReturnType<typeof readDiff> | 'all'>()
  for (const base of bases) {
    const diff = await git($, root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', base, to], 60_000)
    diffs.set(base, diff.isOk ? readDiff(diff.out) : 'all')
  }
  const findings = relocate(rec.findings, from, to, diffs)
  return { findings, waivers: await lapsedAt($, { root, waivers: rec.waivers, findings }, to, now) }
}

/**
 * A run saw a new head: `headMoved` over its ledger, written to the record at once (`endCollect` and `beginTriage` read the record)
 * and to the run's own copy, which wins over the record's when the two are merged.
 */
export async function onNewHead($: Engine, run: Run, from: string, to: string, now: number): Promise<void> {
  const live = await getRun($)
  const own = live?.id === run.id ? live.findings : run.findings
  // Each finding's flag and its line, placed at the new head (R73), go to both copies.
  let placed = new Map<string, Finding>()
  const flag = (findings: readonly Finding[]): Finding[] =>
    findings.map(one => {
      const at = placed.get(one.id)
      if (at === undefined) return one
      return {
        ...one,
        ...(at.needsRecheck === true ? { needsRecheck: true } : {}),
        ...(at.line === undefined ? {} : { line: at.line }),
        ...(at.lineHead === undefined ? {} : { lineHead: at.lineHead }),
      }
    })
  const move = async (rec: Pick<LifecycleRecord, 'findings' | 'waivers'>): Promise<Waiver[]> => {
    const moved = await headMoved($, run.root, { findings: mergeFindings(rec.findings, own), waivers: rec.waivers }, from, to, now)
    placed = new Map(moved.findings.map(one => [one.id, one]))
    return moved.waivers
  }
  // Read and written under the record's lock (R1-6): a waiver the person gives meanwhile is not overwritten.
  let saved: LifecycleRecord | undefined
  try {
    saved = await updateRecord($, run.root, run.branch, async one => {
      const waivers = await move(one)
      return { ...one, findings: flag(one.findings), waivers }
    })
  } catch (error) {
    // The shared store would not take it (Task 8): this session stands down, and its run's copy is gone with it.
    if (isKeptBy(error) || (await isStoodDownBy($, run, error))) return
    throw error
  }
  if (saved === undefined) await move({ findings: [], waivers: [] })
  await patch($, run.id, one => ({ ...one, findings: flag(one.findings) }))
}

const stopTicker = (): void => {
  ticker?.cancel()
  ticker = undefined
}

export function startTicker($: Engine): void {
  stopTicker()
  // The first tick beats for this session, unless another holds the record (#13).
  beatAt = 0
  ticker = $.clock.every(1000, () => {
    void (async () => {
      const now = await $.clock.now()
      let run = await getRun($)
      if (run === null || run.status !== 'running') {
        stopTicker()
        isLive = false
        return
      }
      if (run.resumeTarget && (beatAt === 0 || now - beatAt >= beatEvery) && !matchesResume(run.resumeTarget, await loadRecord($, run.root, run.branch))) {
        return pauseResume($, run, 'the selected lifecycle changed')
      }
      if (!(await beat($, run, now))) {
        await standDown($, run)
        return
      }
      await update($, tickAtom, () => now)
      if (run.outbox !== undefined) {
        const text = run.outbox
        await patch($, run.id, one => ({ ...one, outbox: undefined }))
        await askTriage($, run.id, text)
        return
      }
      if (run.collect !== undefined) {
        // Collection polls on while a triage turn answers what arrived (R88); only the turn itself has a step timeout.
        await poll($, run)
        // Read afresh after the awaited poll: an afterTriage that saved answers meanwhile is never overwritten by this tick's
        // snapshot (wave 2b gate R1-7). A run the poll ended, or another replaced, is the next tick's.
        const after = await getRun($)
        if (after === null || after.id !== run.id || after.status !== 'running') return
        run = after
        if (run.phase === 'collect') return // waiting on reviewers is not a step: no step timeout while collecting
        // afterTriage settling a turn taken while collecting (A4): the poll clears a stale flag, so the step timeout does not apply.
        if (run.isSettling !== undefined && run.pending.length === 0) return
      }
      // A fixer sub-agent's step times out when it goes quiet, not while it works (R99): its clock restarts at each tool call it makes,
      // and FIXER_CEILING step limits from the start end it however busy it is.
      const fixer = fixerOf(run)
      const quietSince = fixer === undefined ? run.phaseStartedAt : Math.max(run.phaseStartedAt, fixer.seenAt ?? 0)
      const isOverCeiling = fixer !== undefined && now - run.phaseStartedAt > FIXER_CEILING * config.stepTimeoutMs
      if (now - quietSince > config.stepTimeoutMs || isOverCeiling) {
        // The first turn taken while collecting that times out in a round goes back to collecting and is asked again (R88): the gate
        // runs on without the person. Only a second one stops the run.
        // Only a turn still unanswered: an answered one whose afterTriage failed before settling it falls through to the stop below,
        // never a requeue that cannot apply on every tick.
        const isUnanswered = run.pending.some(one => one.answer === undefined)
        if (run.phase === 'triage' && run.collect !== undefined && isUnanswered && (run.midTurnTimeouts ?? 0) === 0) {
          // Missed (the run moved on, or the turn was answered since this tick read it): nothing this tick; the next one reads afresh.
          await requeueMidTurn($, run, now)
          return
        }
        // A main-agent step whose prompt's turn never started could not have been answered: say so, not only that it ran long.
        const isUnseen = run.pending.some(one => one.isMain === true && one.answer === undefined && one.turnId === undefined)
        const why =
          (fixer === undefined
            ? `The ${run.phase} step ran past ${elapsed(config.stepTimeoutMs)}.`
            : isOverCeiling
              ? `The fix step ran past ${elapsed(FIXER_CEILING * config.stepTimeoutMs)}, ${FIXER_CEILING} times the step limit, while its fixer was still working.`
              : `The fixer sub-agent made no tool call for ${elapsed(config.stepTimeoutMs)}.`) +
          (isUnseen ? ' Its prompt\'s turn was never seen: the main agent never started on it, so no answer could count.' : '') +
          // A turn taken while collecting (R88) ends here too, never a triage with nothing in flight: the feedback it was handed stays unprocessed.
          (run.phase === 'triage' && run.collect !== undefined
            ? ' It was answering feedback while reviews were still being collected; that feedback stays unanswered: run /pr-gate resume to collect again and be asked it.'
            : '')
        if (run.phase === 'review') {
          await noteAttempt($, run, why)
          await retryLower($, run, why)
        } else if (run.phase === 'verify' && run.lifecycle === 'post') {
          await holdPost($, run, `the Codex check of a rebuttal did not finish: ${why}`)
        } else {
          // A fixer stopped here may still finish: who it is outlives the run, so its late answer is kept, never dropped (R99).
          if (fixer !== undefined) await keepLate($, run, fixer)
          await noteAttempt($, run, why)
          const ended = await finish($, run.id, 'error', why, true, true)
          // The stop is told to the agent, with its next step, as a hold is (R99): a toast alone left it waiting on a run that had ended.
          if (ended !== null) await say($, ended, timeoutPrompt(ended, why, fixer?.agentId !== undefined))
        }
      }
    })().catch(() => undefined)
  })
}

/** A fixer step is cut off at most this many step limits after it began, however busy its fixer stays (R99). */
export const FIXER_CEILING = 3

/** The fixer sub-agent the run waits on, if its fix step is in flight. */
const fixerOf = (run: Run): Pending | undefined =>
  run.phase === 'fix' ? run.pending.find(one => one.role === 'fix' && one.isMain !== true && one.answer === undefined) : undefined

/** Whether a sub-agent's ended turn may be the late answer of a fixer a step timeout stopped (R99): the run says so, not memory. */
export async function awaitsLate($: Engine, agentId: string | undefined): Promise<boolean> {
  return agentId !== undefined && (await getRun($))?.late !== undefined
}

/**
 * A tool call of the fixer sub-agent in flight restarts its quiet clock (R99); written at most every 10 s. Where the engine gave
 * the fixer no id, no call is known to be its own, so none counts: another sub-agent's must not keep the step alive.
 */
export async function noteSeen($: Engine, run: Run, agentId: string): Promise<void> {
  const fixer = fixerOf(run)
  if (fixer?.agentId === undefined || fixer.agentId !== agentId) return
  const now = await $.clock.now()
  if (now - (fixer.seenAt ?? 0) < 10_000) return
  await patch($, run.id, one => ({ ...one, pending: one.pending.map(each => (each.step === fixer.step ? { ...each, seenAt: now } : each)) }))
}

/**
 * Before a step timeout ends the run: the fixer it stops, and the lifecycle it worked on, so a late answer can be matched (R99).
 * Only a fixer the engine gave an id: a step name is shared by every run's round, so it cannot tell this fixer's answer from another's.
 */
async function keepLate($: Engine, run: Run, fixer: Pending): Promise<void> {
  const agentId = fixer.agentId
  if (agentId === undefined) return
  const rec = await loadRecord($, run.root, run.branch)
  const id = rec?.lifecycleId === undefined ? {} : { lifecycleId: rec.lifecycleId }
  const late = { step: fixer.step, round: run.round, lifecycle: run.lifecycle, generation: rec?.generation ?? 0, agentId, ...id }
  await patch($, run.id, one => ({ ...one, late }))
}

/** Whether a sub-agent's answer is the stopped fixer's (R99): by the id the engine gave it, and only by that. */
const isLateOf = (late: NonNullable<Run['late']>, agentId: string | undefined): boolean => agentId !== undefined && late.agentId === agentId

/** What the agent is told when a step timeout ended the run (R99): what stopped, and how the gate goes on. */
function timeoutPrompt(run: Run, why: string, isFixer: boolean): string {
  const late = isFixer ? ' If the fixer still finishes, its answers are kept on the record, and you are told.' : ''
  const next =
    run.lifecycle === 'pre'
      ? `run the pull request create again from ${run.branch}: it resumes the gate on the branch's head. The person can type /pr-gate resume instead.`
      : `tell the person, who types /pr-gate resume to go on. Merging stays held.`
  return [`pr-gate: round ${run.round} of ${run.branch} stopped with an error: ${why}${late}`, '', `Your next step: ${next}`].join('\n')
}

/**
 * The fixer a step timeout stopped finished after all (R99, #26): its answers are applied to the record, as `afterFix` would have,
 * so the round's rerun has Codex check them instead of the work being done again. Only while nothing ran since: a resume, a reset
 * or another session in between drops it.
 */
async function takeLate($: Engine, run: Run, answer: string, reason: string): Promise<void> {
  const late = run.late
  // The stopped run, and only while it is still stopped: a resume since has started the round again.
  const isStopped = (one: Run | null | undefined): boolean => one !== null && one !== undefined && one.id === run.id && one.status !== 'running'
  let isOurs = false
  await update($, runAtom, one => {
    if (!isStopped(one) || one?.late === undefined) return one ?? null
    isOurs = true
    return { ...one, late: undefined }
  })
  if (late === undefined) return
  if (!isOurs) {
    await logEvent($, run.root, run.branch, 'stop', `${run.lifecycle}-PR round ${late.round}: the fixer stopped by the step timeout finished after the run moved on; nothing kept`)
    return
  }
  if (reason !== 'answer') {
    await logEvent($, run.root, run.branch, 'stop', `${run.lifecycle}-PR round ${late.round}: the fixer stopped by the step timeout ended on ${reason}; nothing kept`)
    return
  }
  if (!(await isStillMine($, run))) return
  const now = await $.clock.now()
  const said = readDispositions(answer)
  let isTaken = false
  let isResumed = false
  let saved: LifecycleRecord | undefined
  try {
    saved = await updateRecord($, run.root, run.branch, async rec => {
      // The lifecycle the fixer worked on, and no other: a reset or a fresh start since makes the answer another lifecycle's.
      if (rec.phase === 'archived' || (rec.generation ?? 0) !== late.generation || rec.lifecycleId !== late.lifecycleId) return rec
      // Read under the record's lock: a resume during the awaits above runs the round again, which owns the record now.
      if (!isStopped(await getRun($))) {
        isResumed = true
        return rec
      }
      isTaken = true
      return {
        ...rec,
        ...(replyIdsOf(answer).length > 0 ? withOwnReplies(rec, answer) : {}),
        findings: rec.findings.map(finding => {
          const one = said.find(each => each.id === finding.id)
          return one === undefined ? finding : applyAnswer(finding, one, late.round, 'fixer', now)
        }),
      }
    })
  } catch (error) {
    // The shared store would not take it (Task 8): this session stands down, and keeps nothing of the late answer.
    if (isKeptBy(error) || (await isStoodDownBy($, run, error))) return
    throw error
  }
  if (isResumed) await logEvent($, run.root, run.branch, 'stop', `${run.lifecycle}-PR round ${late.round}: the fixer stopped by the step timeout finished after a resume; nothing kept`)
  if (saved === undefined || !isTaken) return
  const head = await git($, run.root, ['rev-parse', 'HEAD'])
  const dirty = await git($, run.root, ['status', '--porcelain', '--untracked-files=no'])
  const count = (action: string): number => said.filter(one => one.action === action).length
  const what =
    said.length === 0
      ? 'it reported no answers'
      : `its answers are kept on the record: ${count('fixed')} fixed · ${count('rebutted')} rebutted${count('deferred') > 0 ? ` · ${count('deferred')} deferred` : ''}`
  const at = head.isOk ? ` The branch's head is ${head.out.slice(0, 7)}.` : ''
  await logEvent($, run.root, run.branch, 'head', `${run.lifecycle}-PR round ${late.round}: the fixer finished after the step timeout; ${what}`)
  const commit = dirty.isOk && dirty.out !== '' ? 'it left uncommitted changes: commit them, since reviews read committed code only, then ' : ''
  const next =
    late.lifecycle === 'pre'
      ? `${commit}run the pull request create again from ${run.branch}: the gate resumes and Codex checks these answers on the new head. The person can type /pr-gate resume instead.`
      : `${commit}tell the person, who types /pr-gate resume to go on.`
  await say($, saved, [`pr-gate: round ${late.round}'s fixer finished after the step timeout stopped the run; ${what}.${at}`, '', `Your next step: ${next}`].join('\n'))
}

/**
 * A turn taken while collecting ran past the step timeout, the first time this round (R88): the round goes back to collecting, with
 * no attempt noted. The feedback it left unanswered leaves `handed`, so the next poll asks it again in a turn of its own; a late answer
 * to this turn matches nothing pending (`isTurnOf` knows a turn by its id).
 */
async function requeueMidTurn($: Engine, run: Run, now: number): Promise<boolean> {
  const rec = await loadRecord($, run.root, run.branch)
  const unanswered = (run.triaged ?? []).filter(id => !(rec?.processed ?? []).includes(id))
  const step = run.pending[0]
  let isBack = false
  await patch($, run.id, one => {
    const live = one.pending[0]
    const isSame = one.round === run.round && one.phase === 'triage' && one.collect !== undefined && live !== undefined && step !== undefined &&
      live.step === step.step && live.turnId === step.turnId && live.answer === undefined
    if (!isSame) return one
    isBack = true
    return {
      ...one,
      phase: 'collect',
      phaseStartedAt: now,
      activeMs: one.activeMs + (now - one.phaseStartedAt),
      pending: [],
      isSettling: undefined,
      hasReprompted: false,
      midTurnTimeouts: 1,
      handed: (one.handed ?? []).filter(id => !unanswered.includes(id)),
      activity: 'waiting on reviewers…',
      steps: withStep(one.steps, {
        id: `r${one.round}-triage`,
        label: `Round ${one.round} · answer the reviews (main agent)`,
        state: 'done',
        detail: `timed out after ${elapsed(config.stepTimeoutMs)}; asked again`,
      }),
    }
  })
  if (!isBack) return false
  const what = unanswered.length === 0 ? 'nothing was left unanswered' : `${unanswered.length} unanswered item${unanswered.length === 1 ? '' : 's'} will be asked again`
  await logEvent($, run.root, run.branch, 'head', `post-PR round ${run.round}: a turn taken while collecting timed out after ${elapsed(config.stepTimeoutMs)}; collection goes on, ${what}`)
  $.ui.status(`pr-gate r${run.round}: waiting on reviewers`)
  return true
}

// ------------------------------------------------------------- the end

/**
 * Ends the run in flight. It opens no pull request (the controller decides that); it writes
 * where the branch's next Codex effort starts onto the record. Returns the ended run, or null.
 */
export async function finish(
  $: Engine, id: string, status: RunStatus, message: string, hasTimedOut = false, willPrompt = false, driver?: { lease?: LeaseIdentity },
  reserved?: () => void, pane?: PaneTarget,
): Promise<Run | null> {
  const now = await $.clock.now()
  const paneRecord = pane?.record
  const isOpenable = status === 'passed' || status === 'exhausted' || status === 'waived'
  // A stop mid-round is an attempt: its effort and its findings are kept.
  const before = status === 'stopped' ? await getRun($) : null
  if (before !== null && before.id === id && before.status === 'running') {
    const saved = await noteAttempt($, before, message, pane)
    if (pane) pane.attemptSaved = saved
  }
  if (paneRecord) {
    if (status === 'stopped' && !pane?.attemptSaved) return null
    const { root, branch } = paneRecord
    if (pane && paneRecord.relayRev !== undefined) {
      const lease = await beatLease($, root, branch, async () => false)
      if (!('mine' in lease)) return null
      pane.lease = lease.mine
    }
    if (await isOwnedElsewhere($, root, branch) || !samePaneRecord(paneRecord, await loadRecord($, root, branch))) return null
  }
  let isEnded = false
  const run = await patch($, id, one => {
    if (pane && paneKey(pane.record, one, pane.slug) !== pane.key) return one
    isEnded = true
    return {
      ...one,
      status,
      phase: 'done',
      message,
      endedAt: now,
      pending: [],
      isSettling: undefined,
      activity: '',
      steps: one.steps.map(step =>
        // After the PR opened, its step stays done.
        step.id === 'pr' && one.lifecycle !== 'post'
          ? { ...step, state: isOpenable ? 'pending' : 'skipped', detail: undefined }
          : step.state === 'running'
            ? { ...step, state: status === 'error' ? 'failed' : status === 'stopped' ? 'skipped' : 'done' }
            : step,
      ),
    }
  }, reserved)
  if (!isEnded || run === null) return null
  stopTicker()
  isLive = false
  const ended: Run = run
  const lease = pane ? pane.lease : driver ? driver.lease : ended.resumeTarget?.isShared ? ended.resumeTarget.lease : ended.lease
  const isDone = status === 'passed' || status === 'waived'
  await logEvent($, ended.root, ended.branch, isDone ? 'end' : 'stop', `${ended.lifecycle}-PR round ${ended.round} ${status}: ${message}`, paneRecord?.lifecycleId)
  // A review that completed below the branch's default sets where the next run starts; a run that never completed one keeps the last.
  const hasReviewed = status === 'passed' || status === 'exhausted' || status === 'blocked'
  // What carries is the start lowered by timeouts, never a re-review's own capped effort.
  const carries = ended.carriedEffort ?? ended.effort
  await updateRecord($, ended.root, ended.branch, rec => {
    if (paneRecord && !samePaneRecord(paneRecord, rec)) return rec
    const passedEffort = hasReviewed ? carries : rec.passedEffort
    const start = ended.startEffort ?? 'high'
    const isBelow = passedEffort !== undefined && passedEffort !== start && lowerOf(passedEffort, start) === passedEffort
    return {
      ...rec,
      effort: carries,
      hasTimedOut: hasTimedOut ? true : undefined,
      passedEffort: isBelow ? passedEffort : undefined,
      ...(ended.lifecycle === 'post' && (status === 'error' || status === 'stopped') ? { postStatus: status } : {}),
    }
  }, { isPure: true })
  // The lease this run claimed or took goes back at its end (Task 8); a release that doesn't land is owed.
  if (!willPrompt || !ended.resumeTarget?.isShared) await releaseLease($, ended.root, ended.branch, lease)
  $.ui.status(undefined)
  $.ui.toast(`pr-gate ${status}: ${message}`.slice(0, 300))
  // A post-PR run that ends leaves a record with a PR and no run: the merge watcher reads its state from now on (spec §5.13.3).
  if (ended.lifecycle === 'post') startWatcher($, ended.root)
  return willPrompt && ended.resumeTarget?.isShared ? { ...ended, resumeTarget: { ...ended.resumeTarget, lease } } : ended
}

/**
 * Archives the branch's record (R47): the whole record under its own key, and on the branch's key a seed that keeps only what a
 * fresh start must not repeat (processed feedback, recorded replies and the replies the agent reported, R91). False when there was no live record,
 * or, with `generation`, when the live record is another lifecycle's (A6).
 */
export async function archiveLifecycle($: Engine, root: string, branch: string, now: number, generation?: number): Promise<boolean> {
  try {
    return await transact($, root, branch, async tx => {
      const last = await tx.load()
      if (last === undefined || last.phase === 'archived') return false
      // A caller that read the record earlier archives only that lifecycle, never one a reset and a fresh start put in its place (A6).
      if (generation !== undefined && (last.generation ?? 0) !== generation) return false
      await tx.archive(last, now)
      const { base, head, tier, tierWhy, lane, allowance } = last
      const seed = newRecord({ root, branch, base, head, tier, tierWhy, lane, allowance, at: now })
      // When the head reached the PR (#24) is kept only for the head the seed names: a fresh start on another head looks it up afresh.
      const arrival = last.headArrival?.head === head ? { headArrival: last.headArrival } : {}
      await tx.save({ ...seed, processed: last.processed, replies: last.replies, ownReplies: last.ownReplies, ...arrival, phase: 'archived', generation: (last.generation ?? 0) + 1 })
      return true
    })
  } catch (error) {
    // The shared store would not take it (Task 8): this session stands down, and archived nothing.
    if (isKeptBy(error) || (await isStoodDownBy($, { root, branch }, error))) return false
    throw error
  }
}

export type PrState = 'OPEN' | 'MERGED' | 'CLOSED'

/** Reads a PR's state from gh's JSON; undefined when it is not there. */
export const prStateIn = (json: unknown): PrState | undefined => {
  const state = (json as { state?: unknown } | null)?.state
  return state === 'OPEN' || state === 'MERGED' || state === 'CLOSED' ? state : undefined
}

/**
 * The head and base of PR `pr`, as gh reports them; undefined when gh cannot say, a failed spawn included (final review T8). The base
 * is read with the head, so a PR retargeted since is judged against its new base (gate R3-4).
 */
async function prTipOf($: Engine, root: string, pr: number): Promise<{ head: string; base?: string } | undefined> {
  try {
    const view = await $.process.run(['gh', 'pr', 'view', String(pr), '--json', 'headRefOid,baseRefName'], { cwd: root, timeoutMs: 30_000 })
    if (view.exitCode !== 0) return undefined
    const read = JSON.parse(view.stdout) as { headRefOid?: unknown; baseRefName?: unknown } | null
    const head = read?.headRefOid
    const base = read?.baseRefName
    if (typeof head !== 'string' || head === '') return undefined
    return { head, ...(typeof base === 'string' && base !== '' ? { base } : {}) }
  } catch {
    return undefined
  }
}

/** The state of PR `pr`, as gh reports it; undefined when gh cannot say. */
export async function prStateOf($: Engine, root: string, pr: number): Promise<PrState | undefined> {
  const view = await $.process.run(['gh', 'pr', 'view', String(pr), '--json', 'state'], { cwd: root, timeoutMs: 30_000 })
  if (view.exitCode !== 0) return undefined
  try {
    return prStateIn(JSON.parse(view.stdout))
  } catch {
    return undefined
  }
}

/**
 * The PR was merged or closed (R62): the branch's live run ends with a short message, and its record is archived. After a merge the
 * follow-up issues are checked first (spec §5.12): if one cannot be confirmed, or the check itself fails, the record stays, blocked,
 * the agent gets gh's words, and `/pr-gate resume` checks again. A reset or a fresh start while gh ran ends it with nothing written,
 * said or archived (A6).
 */
export async function closeLifecycle(
  $: Engine,
  root: string,
  branch: string,
  pr: number | undefined,
  state: 'MERGED' | 'CLOSED',
  isWatch = false,
  source?: Run,
): Promise<string> {
  // One close of a branch's lifecycle at a time in this process (the agent's merge and a poll's R62 close can meet): a second one
  // while the first runs does nothing, so no issue is reopened or filed twice. The first one archives the record or blocks it.
  const key = `${root}\0${branch}`
  if (closing.has(key)) return `PR #${pr ?? '?'} from ${branch}: the gate is already closing its lifecycle`
  closing.add(key)
  try {
    const driver = source?.resumeTarget && { root, branch, id: source.id, resumeTarget: source.resumeTarget, closed: state }
    if (driver && !(await boundary($, driver))) return 'The selected lifecycle changed.'
    return await closeOnce($, root, branch, pr, state, isWatch, driver)
  } finally {
    closing.delete(key)
  }
}

/** The branches whose lifecycle `closeLifecycle` is closing now, as `<root>\0<branch>`. */
const closing = new Set<string>()

/** The message a failed post-merge check leaves on the record (spec §5.12); a check that passes later clears it before the archive. */
const MERGE_UNCONFIRMED = 'merged, but the gate could not confirm the follow-up issue of'

/**
 * The message a merge outside the gate leaves while a security finding holds with nothing tracking it (spec §5.13.2): the record is
 * blocked, not archived, until the person waives each one; `/pr-gate waive <id>` then runs the close again.
 */
const MERGE_SECURITY = 'merged before the gate finished, with a security finding still holding that no ticket tracks:'

/** Whether a merged PR's close left the record blocked (spec §5.12, §5.13): a waiver or resume runs the close again, never a round. */
export const isMergeBlocked = (rec: Pick<LifecycleRecord, 'postStatus' | 'message'>): boolean =>
  rec.postStatus === 'blocked' && (rec.message?.includes(MERGE_UNCONFIRMED) === true || rec.message?.includes(MERGE_SECURITY) === true)

/**
 * How the PR merged, for its issues' bodies (spec §5.13.1): under the person's post waiver of the head, with its reason, or outside
 * the gate. Either way what held is filed; `waive post` never releases security.
 */
const mergeKindOf = (rec: Pick<LifecycleRecord, 'waivers' | 'head'>): MergeKind => {
  const waiver = rec.waivers.filter(one => one.scope === 'post' && one.head === rec.head).at(-1)
  return waiver === undefined ? { kind: 'outside' } : { kind: 'post-waiver', reason: waiver.reason }
}

/** The security findings a merged PR's blocked lifecycle waits on the person to waive (spec §5.13.2); none when it is not so blocked. */
export const securityBlockedIds = (rec: LifecycleRecord): string[] =>
  isMergeBlocked(rec) && rec.message?.includes(MERGE_SECURITY) === true ? untrackedSecurity(rec).map(f => f.id) : []

/**
 * Merge-blocked only on a security finding the person must waive (spec §5.13.2), read from the record's state, not its message: one
 * whose security findings were all waived since, even while a close was in flight, is closed again by the watcher's next beat.
 */
const isSecurityOnlyBlocked = (rec: LifecycleRecord): boolean =>
  isMergeBlocked(rec) && rec.message?.includes(MERGE_UNCONFIRMED) !== true && untrackedSecurity(rec).length > 0

/**
 * The last merge block said for each record, by key: its generation, the failing ids and the security ids, never gh's words. The
 * watcher's beat stays quiet while it is the same, so an error text that varies (a request id) is not a new block.
 */
const blockSaid = new Map<string, string>()

async function closeOnce(
  $: Engine, root: string, branch: string, pr: number | undefined, state: 'MERGED' | 'CLOSED', isWatch: boolean, driver?: RecordKey,
): Promise<string> {
  const rec = await loadRecord($, root, branch)
  const replaced = `PR #${pr ?? '?'} from ${branch} was merged, but its lifecycle was stopped, reset or replaced while the gate checked its follow-up issues: ` +
    'nothing was written for it'
  // The state read was of PR `pr` (wave 2b gate R2-3): a record that now names another PR, or none, is a reset and a fresh start
  // since that read, and the old PR's merge or close never ends it.
  if (rec !== undefined && rec.phase !== 'archived' && pr !== undefined && rec.pr !== pr) return replaced
  if (driver?.resumeTarget && !matchesResume(driver.resumeTarget, rec)) return replaced
  let open: Finding[] = []
  // Security findings still holding at the merge that their Jira tickets track (spec §5.13.7): archived, and the person is told.
  let tracked: Finding[] = []
  if (state === 'MERGED' && rec !== undefined && rec.phase !== 'archived') {
    // A merge outside the gate (spec §5.13.1): every finding still holding, but security and any that names an issue, is filed first,
    // through the filing pass, whatever round or phase the record was in. A filing that fails is a failed check, as in §5.12.
    const unfiled: string[] = []
    let filed: LifecycleRecord = rec
    // A security finding with no Jira ticket gets one there, only where the base sets jiraProject (spec §5.13.7); without it the
    // security finding blocks below, and no filing pass runs for it.
    const isUntracked = mergeHolds(rec).some(f => f.isSecurity === true && f.jiraTicket === undefined)
    // A settings read that throws never escapes the close: the security finding then blocks below, and the person is told.
    const isJira = isUntracked && (await configFor($, rec.root, rec.base).then(got => got.config.jiraProject !== undefined, () => false))
    if (mergeHolds(rec).some(isMergeFileable) || isJira) {
      let got: LifecycleRecord | undefined
      let threw: string | undefined
      try {
        got = await fileIssues($, rec, mergeKindOf(rec), driver)
      } catch (error) {
        threw = (error instanceof Error ? error.message : String(error)).slice(0, 200)
      }
      if (got === undefined) {
        if (driver && !(await boundary($, driver))) return replaced
        // A reset or a fresh start while gh ran: nothing more is written (A6). Otherwise another filing pass of this branch held it,
        // or the filing threw: a failed check, which the next watcher beat or a resume runs again, never a success.
        const latest = await loadRecord($, root, branch)
        if (latest === undefined || isMovedFrom(rec, latest)) return replaced
        filed = latest
        unfiled.push(`its findings still holding (${threw === undefined ? 'another filing pass was running' : `the filing itself failed: ${threw}`}; they are filed on the next check)`)
      } else {
        filed = got
        for (const f of mergeHolds(filed).filter(isMergeFileable)) unfiled.push(`${f.id} (could not file its issue: ${f.issueError ?? 'the filing stopped before it'})`)
        // A Jira ticket that failed is a failed check too (wave 2b gate R1-8): the watcher and a resume file it again, so a fix of
        // acli's login, or Jira back up, releases the record without the person's waiver.
        if (isJira) for (const f of untrackedSecurity(filed)) if (f.jiraError !== undefined) unfiled.push(`${f.id} (could not file its Jira ticket: ${f.jiraError})`)
      }
    }
    // §5.12's check runs even when a filing failed: both run in this close, and either failing blocks the record.
    let checked: MergeCheck
    try {
      checked = await checkIssuesAfterMerge($, filed, driver)
    } catch (error) {
      // Never silent (the gate can't get stuck): a check that threw is a failed check, and resume runs it again.
      const said = (error instanceof Error ? error.message : String(error)).slice(0, 200)
      checked = { failed: [`its findings (the check itself failed: ${said})`], lines: [], findings: filed.findings, touched: [] }
    }
    if (checked.moved === true) return replaced
    const done = { ...checked, failed: [...unfiled, ...checked.failed] }
    // Only the fields the check changed are written, onto the record as it is now, under the lock.
    const apply = (latest: LifecycleRecord): Finding[] =>
      latest.findings.map(f => {
        const got = done.touched.includes(f.id) ? done.findings.find(one => one.id === f.id) : undefined
        if (got === undefined) return f
        // A follow-up changed while gh ran is kept, never reverted to the checked one (wave 2b gate R4-9): the late guard below holds it.
        // The check's own refiling writes its follow-up as it goes (keep), so only a third value is someone else's.
        if (f.followUp !== got.followUp && f.followUp !== filed.findings.find(one => one.id === f.id)?.followUp) return f
        return {
          ...f, followUp: got.followUp, followUpLabel: got.followUpLabel, followUpLabelError: got.followUpLabelError, issueError: got.issueError,
          isIssueSent: got.isIssueSent, fileAttempt: got.fileAttempt, isFilingOwed: got.isFilingOwed,
          jiraTicket: got.jiraTicket, jiraError: got.jiraError, jiraSummaries: got.jiraSummaries,
        }
      })
    // What still holds is decided under the lock, from the record as it is now: a waiver given while gh ran counts (review I1).
    let isGone = false
    let security: Finding[] = []
    let why = ''
    let failed = done.failed
    // Each hold as the check left it: one that holds now and did not then, or holds with another status or follow-up, was saved
    // while gh ran (wave 2b gate R3-3, R4-3), whether it needs filing or names an issue the check never read.
    const holdOf = (f: Finding): string => `${f.id}|${f.status}|${f.followUp ?? ''}|${filingPeak(f)}`
    const checkedHolds = new Set(mergeHolds({ findings: done.findings, waivers: filed.waivers }).map(holdOf))
    const saved = await updateRecord($, root, branch, latest => {
      isGone = isMovedFrom(rec, latest)
      if (isGone) return latest
      const findings = apply(latest)
      const log = [...(latest.log ?? []), ...done.lines].slice(-LOG_CAP)
      security = untrackedSecurity({ ...latest, findings })
      // A finding saved while gh ran, after the filing pass read the record, holds unchecked: a failed check, never an archive (wave
      // 2b gate R3-3, R4-3). The next check files it, or reads the issue it names. With a failure already named, that check runs anyway.
      const late = done.failed.length === 0 ? mergeHolds({ ...latest, findings }).filter(f => f.isSecurity !== true && !checkedHolds.has(holdOf(f))) : []
      const next = (f: Finding): string => (isMergeFileable(f) ? 'it is filed on the next check' : 'its issue is checked on the next check')
      failed = [...done.failed, ...late.map(f => `${f.id} (saved while the merge was checked; ${next(f)})`)]
      const named = security.map(f => `${f.id} [${f.severity}] ${titleOf(f)}`)
      why = [
        ...(failed.length === 0 ? [] : [`PR #${pr ?? '?'} ${MERGE_UNCONFIRMED} ${failed.join('; ')}`]),
        ...(security.length === 0 ? [] : [`PR #${pr ?? '?'} from ${branch} ${MERGE_SECURITY} ${named.join('; ')}`]),
      ].join('. ')
      if (why !== '') return { ...latest, findings, postStatus: 'blocked', message: why.slice(0, 1000), log }
      // A check that failed before and passes now: its block and message go, so the archive does not keep a stale failure.
      return { ...latest, findings, log, ...(isMergeBlocked(latest) ? { postStatus: undefined, message: undefined } : {}) }
    }, { isPure: true })
    if (isGone || saved === undefined) return replaced
    const key = recordKey(root, branch)
    if (why !== '') {
      // A collection in flight ends here: its next poll would only run the check again. The watcher, or a resume, does that.
      const run = await getRun($)
      if (run !== null && run.status === 'running' && run.root === root && run.branch === branch) {
        await finish($, run.id, 'blocked', why.slice(0, 300), false, driver !== undefined)
      }
      // The watcher's next beat finding the same block says nothing new; a resume, a waiver or a session start says it again.
      const kinds = `${saved.generation ?? 0}|${failed.map(one => one.split(' (')[0]).join(',')}|${security.map(f => f.id).join(',')}`
      const isRepeat = isWatch && blockSaid.get(key) === kinds
      blockSaid.set(key, kinds)
      if (isRepeat) return why
      const steps = [
        ...(failed.length === 0
          ? []
          : ['Check that gh can read and create issues in the repository (gh auth status), then run /pr-gate resume: the gate checks them again (its merge watcher also retries on its own).']),
        ...(security.length === 0
          ? []
          : [
              `A security finding is never filed as a public issue, so the lifecycle of ${branch} stays open on ${security.map(f => f.id).join(', ')}. Tell the person ` +
                `now: ${isJira ? 'the gate files its Jira ticket again on each check (fix acli\'s login if that is what failed), and a filed ticket releases it; otherwise ' : ''}` +
                `only their ${security.map(f => `/pr-gate waive ${branch}:${f.id} <reason>`).join(', ')}, from this worktree, releases ` +
                `${security.length === 1 ? 'it' : 'them'}, and the gate then archives the lifecycle. Never type that command yourself.`,
            ]),
      ]
      if (security.length > 0) $.ui.toast(`pr-gate: ${`PR #${pr ?? '?'} from ${branch} ${MERGE_SECURITY} ${security.map(f => `${f.id} [${f.severity}] ${titleOf(f)}`).join('; ')}`.slice(0, 280)}`)
      await say($, driver ?? saved, `pr-gate: ${why}. ${steps.join(' ')}`)
      return why
    }
    blockSaid.delete(key)
    tracked = mergeHolds(saved).filter(f => f.isSecurity === true && f.jiraTicket !== undefined)
    if (done.lines.length > 0 || done.touched.length > 0 || isMergeBlocked(rec)) {
      // What the merge filed counts too, whatever its status (spec §5.13.1): each names its labelled issue.
      const holding = new Set(mergeHolds(saved).map(f => f.id))
      const isFiledAtMerge = (f: Finding): boolean =>
        holding.has(f.id) && f.isSecurity !== true && isFollowUpRef(f.followUp) && f.followUpLabel === filingPeak(f)
      open = saved.findings.filter(f => isSettledByIssue(f) || isFiledAtMerge(f))
    }
  }
  const said = `PR #${pr ?? '?'} from ${branch} was ${state === 'MERGED' ? 'merged' : 'closed'}: its lifecycle is archived, its history kept`
  // Only the lifecycle read above is ended and archived: one a reset and a fresh start put in its place is left alone (A6).
  if (rec !== undefined && rec.phase !== 'archived') {
    const latest = await loadRecord($, root, branch)
    if (latest === undefined || latest.phase === 'archived' || (latest.generation ?? 0) !== (rec.generation ?? 0)) return state === 'MERGED' ? replaced : said
  }
  const run = await getRun($)
  if (driver && !(await boundary($, driver))) return replaced
  const hasNotice = driver !== undefined && (open.length > 0 || tracked.length > 0)
  if (run !== null && run.status === 'running' && run.root === root && run.branch === branch) await finish($, run.id, 'stopped', `${said}.`, false, hasNotice)
  const did = await archiveLifecycle($, root, branch, await $.clock.now(), rec === undefined ? undefined : (rec.generation ?? 0))
  const still = [
    ...(open.length === 0 ? [] : [`Follow-up issues still open: ${open.map(issueLine).join('; ')}.`]),
    ...(tracked.length === 0
      ? []
      : [
          `Security findings still holding at the merge, tracked by their Jira tickets, which never settle them: ${tracked.map(ticketLine).join('; ')}. ` +
            'Tell the person now, naming each finding and its ticket.',
        ]),
  ]
  if (did && still.length > 0) {
    const notice = driver ? { ...driver, archivedGeneration: (rec?.generation ?? 0) + 1 } : { root, branch }
    await say($, notice, `pr-gate: PR #${pr ?? '?'} merged. ${still.join(' ')}`)
  } else if (hasNotice && driver?.resumeTarget?.isShared) await releaseLease($, root, branch, driver.resumeTarget.lease)
  if (did && tracked.length > 0) {
    $.ui.toast(`pr-gate: PR #${pr ?? '?'} from ${branch} merged with security findings tracked in Jira, not settled: ${tracked.map(ticketLine).join('; ')}`.slice(0, 280))
  }
  return said
}

// ------------------------------------------------------ the merge watcher

// While this session owns a record with a PR and no run, a slow watcher reads the PR's state (spec §5.13.3, R95): a merge on GitHub's
// website, or by a connector, is never left unseen until a resume. It wakes every minute, and reads each record every
// `mergeWatchMinutes` of the record's own base settings: one `gh pr view` per record per read.
const WATCH_TICK_MS = 60_000
let watcher: { cancel: () => void } | undefined
let watchSince: number | undefined
let isWatchBeating = false
const watchRoots = new Set<string>()
/** Each watched record, by its key: its base's minutes, read once, and when its PR state was last read. */
const watched = new Map<string, { minutes: number; readAt: number }>()

function stopWatcher(): void {
  watcher?.cancel()
  watcher = undefined
  watchSince = undefined
  watched.clear()
}

/** A record the watcher reads: it has a PR, is not archived, and is not merge-blocked only on a security finding still unwaived. */
const isWatchable = (rec: LifecycleRecord): rec is LifecycleRecord & { pr: number } =>
  rec.pr !== undefined && (rec.phase === 'ready' || rec.phase === 'post') && !isSecurityOnlyBlocked(rec)

/**
 * Starts the merge watcher for the records under `root`, unless it runs already. Interactive sessions only: a headless one (a
 * hook's `claude -p`) never runs a lifecycle. Called at session start, when a record reaches ready, and when a post-PR run ends.
 */
export function startWatcher($: Engine, root: string): void {
  if (!isInteractive) return
  watchRoots.add(root)
  if (watcher !== undefined) return
  void $.clock.now().then(now => {
    watchSince ??= now
  }, () => undefined)
  watcher = $.clock.every(WATCH_TICK_MS, () => {
    void watchBeat($).catch(() => undefined)
  })
}

/**
 * One beat: each record of this session's roots that has a PR, no running run and no live owner elsewhere (#13) is read once its
 * minutes have passed; MERGED or CLOSED runs the close (§5.12, §5.13.1) as the agent's own merge does. A failed read waits for the
 * next one, never a stop. The watcher stops itself once no record is left to read or wait on; a run that ends, or a ready record,
 * starts it again.
 */
async function watchBeat($: Engine): Promise<void> {
  if (isWatchBeating) return
  isWatchBeating = true
  try {
    const now = await $.clock.now()
    const run = await getRun($)
    const seen = new Set<string>()
    // A record whose run is running, or that another live session owns, is not read now, but keeps the watcher alive: that owner
    // may die, and the run's end may not restart it (review minor 2).
    let isWaiting = false
    for (const root of watchRoots) {
      for (const rec of await liveRecords($, root, config.bases)) {
        try {
          if (!isWatchable(rec)) continue
          if ((run !== null && run.status === 'running' && run.root === rec.root && run.branch === rec.branch) || (await isOwnedElsewhere($, rec.root, rec.branch))) {
            isWaiting = true
            continue
          }
          const key = recordKey(rec.root, rec.branch)
          seen.add(key)
          let one = watched.get(key)
          if (one === undefined) {
            one = { minutes: (await configFor($, rec.root, rec.base)).config.mergeWatchMinutes, readAt: watchSince ?? now }
            watched.set(key, one)
          }
          if (now - one.readAt < one.minutes * 60_000) continue
          one.readAt = now
          const state = await prStateOf($, rec.root, rec.pr).catch(() => undefined)
          if (state !== 'MERGED' && state !== 'CLOSED') continue
          // Read again after gh (wave 2b gate R2-5): a session that took the record while gh ran keeps it, and this one waits.
          if (await isOwnedElsewhere($, rec.root, rec.branch)) {
            isWaiting = true
            continue
          }
          // A claim the relay refuses (another session holds the lease, Task 8) closes nothing: that session does.
          const driver = await claimDriver($, rec.root, rec.branch)
          if (!driver) {
            isWaiting = true
            continue
          }
          try {
            await holdingPrompts($, () => closeLifecycle($, rec.root, rec.branch, rec.pr, state, true))
          } finally {
            // The lease this beat claimed for the close is released (Task 8 review): no run beats it after.
            await releaseLease($, rec.root, rec.branch, driver.lease)
          }
        } catch {
          // One record's failure is not the others': it is read again at its next beat.
        }
      }
    }
    for (const key of [...watched.keys()]) if (!seen.has(key)) watched.delete(key)
    if (seen.size === 0 && !isWaiting) stopWatcher()
  } finally {
    isWatchBeating = false
  }
}

// ----------------------------------------------------------- the steps

async function spawn($: Engine, run: Run, role: Role, prompt: string): Promise<{ isStarted: boolean; agentId?: string }> {
  // The base's own setting, if it has one (R67, R68); no model inherits the session's.
  const model = agentModelFor(role, run.lifecycle, (await configFor($, run.root, run.base)).config)
  if (!(await boundary($, run)) || (run.resumeTarget && !(await isRunning($, run.id)))) return { isStarted: false }
  const started = await $.agent.spawn({
    prompt,
    description: `pr-lifecycle r${run.round} ${role}`,
    subagentType: 'general-purpose',
    cwd: run.root,
    ...(model === undefined ? {} : { model }),
  })
  return 'deny' in started && typeof started.deny === 'string' ? { isStarted: false } : { isStarted: true, agentId: started.agentId }
}

async function beginReview($: Engine, id: string): Promise<void> {
  const now = await $.clock.now()
  const opened = await patch($, id, run => {
    const roles: Role[] = run.tier === 'high' ? ['review', 'challenge'] : ['review']
    return {
      ...run,
      phase: 'review',
      phaseStartedAt: now,
      pending: roles.map(role => ({ role, step: stepOf(run, role), isStarting: true })),
      activity: '',
      steps: roles.reduce(
        (steps, role) =>
          withStep(steps, {
            id: `r${run.round}-${role}`,
            label: `Round ${run.round} · codex ${role} (${run.effort})`,
            state: 'running',
            detail: undefined,
          }),
        run.steps,
      ),
    }
  })
  if (opened === null) return
  const roles = opened.tier === 'high' ? (['review', 'challenge'] as const) : (['review'] as const)
  $.ui.status(`pr-gate r${opened.round}: codex reviewing (${opened.effort})`)
  // Parallel sub-agents: on a high blast-radius change the review and the challenge run side by side.
  // The review gets the whole ledger; reviewPrompt lists the answered findings it should check.
  await Promise.all(roles.map(async role => {
    const started = await spawn($, opened, role, reviewPrompt(opened, role, opened.findings))
    if (!started.isStarted) return
    await patch($, id, run => run.round !== opened.round || run.phase !== 'review' || run.effort !== opened.effort ? run : {
      ...run,
      pending: run.pending.map(one => one.role === role && one.isStarting ? { role, step: one.step, agentId: started.agentId } : one),
    })
  }))
  const live = await getRun($)
  if (live?.id === id && live.status === 'running' && live.round === opened.round && live.effort === opened.effort && live.pending.some(one => one.isStarting)) {
    await finish($, id, 'error', 'A Codex reviewer sub-agent could not be started.')
  }
}

async function beginFix($: Engine, id: string, notes: string | undefined, kind: Run['fixKind'] = 'blocking'): Promise<void> {
  const now = await $.clock.now()
  const isMain = config.fixer === 'main'
  const opened = await patch($, id, run => ({
    ...run,
    fixKind: kind,
    phase: 'fix',
    phaseStartedAt: now,
    pending: isMain ? [{ role: 'fix', step: stepOf(run, 'fix'), isMain: true }] : [],
    activity: isMain ? 'waiting on the main agent to fix…' : 'starting the fixer…',
    steps: withStep(run.steps, {
      id: `r${run.round}-fix${notes === undefined ? '' : '-again'}`,
      label:
        kind === 'advisory'
          ? `Round ${run.round} · advisories (${isMain ? 'main agent' : 'sub-agent'})`
          : `Round ${run.round} · ${notes === undefined ? 'fix' : 'fix again'} (${isMain ? 'main agent' : 'sub-agent'})`,
      state: 'running',
    }),
  }))
  if (opened === null) return
  $.ui.status(`pr-gate r${opened.round}: ${kind === 'advisory' ? 'addressing advisories' : 'fixing'}`)
  const prompt = fixPrompt(opened, notes, isMain)
  if (!isMain) {
    const { isStarted, agentId } = await spawn($, opened, 'fix', prompt)
    if (!isStarted) {
      await finish($, id, 'error', 'The fixer sub-agent could not be started.')
      return
    }
    await patch($, id, run => ({ ...run, pending: [{ role: 'fix', step: stepOf(run, 'fix'), agentId }], activity: 'waiting on the fixer…' }))
    return
  }
  // Another session runs this record (#13): this one sends its agent nothing. An action boundary (Task 8): an agent turn.
  if (!(await boundary($, opened))) return
  // The boundary is awaited: a stop or a stand-down that landed during it ended the run, and its prompt with it (R114).
  if (!(await isRunning($, id))) return
  // The prompt waits for the session to go idle. The step is armed by the main-loop turn that starts with this prompt
  // (`onTurnStart`, R51), so a turn already running when the findings came in is never read as the fix.
  void $.prompt
    .submit({ text: prompt })
    .then(async entered => {
      if ('drop' in entered && typeof entered.drop === 'string') {
        await finish($, id, 'error', `The findings could not be sent to the main agent: ${entered.drop}`)
      }
    })
    .catch(() => undefined)
}

async function beginVerify($: Engine, id: string, fromSha: string): Promise<void> {
  const now = await $.clock.now()
  const opened = await patch($, id, run => ({
    ...run,
    phase: 'verify',
    phaseStartedAt: now,
    pending: [],
    activity: 'starting the fix reviewer…',
    steps: withStep(run.steps, { id: `r${run.round}-verify`, label: `Round ${run.round} · review the fix`, state: 'running' }),
  }))
  if (opened === null) return
  $.ui.status(`pr-gate r${opened.round}: reviewing the fix`)
  const { isStarted, agentId } = await spawn($, opened, 'verify', verifyPrompt(opened, fromSha))
  if (!isStarted) {
    await finish($, id, 'error', 'The fix reviewer sub-agent could not be started.')
    return
  }
  await patch($, id, run => ({ ...run, pending: [{ role: 'verify', step: stepOf(run, 'verify'), agentId }], activity: 'waiting on the fix reviewer…' }))
}

const POLL_MS = 30_000

/**
 * Post-PR collection: the ticker polls GitHub every 30 s until the roster, the checks and a quiet spell say it is over, or the wait cap.
 * Reviewers are asked again where a turn pushed (R88), not here. */
async function beginCollect($: Engine, id: string): Promise<void> {
  const now = await $.clock.now()
  const opened = await patch($, id, run => ({
    ...run,
    phase: 'collect',
    phaseStartedAt: now,
    collect: { startedAt: now, lastArrivalAt: now, polledAt: 0, headAt: now },
    activity: 'waiting on reviewers…',
    steps: withStep(run.steps, { id: `r${run.round}-collect`, label: `Round ${run.round} · collect reviews (${run.roundKind})`, state: 'running' }),
  }))
  if (opened === null) return
  // When the head reached the PR, read from GitHub again on every collection (#24): a stop and a resume keep a comment's coverage,
  // and a head the branch left and came back to while no session ran takes its later arrival.
  const arrival = await noteArrival($, opened.root, opened.branch, opened.roundStartHead, now)
  if (arrival !== undefined && arrival.at !== now) {
    await patch($, id, run => (run.collect === undefined ? run : { ...run, collect: { ...run.collect, headAt: arrival.at } }))
  }
  $.ui.status(`pr-gate r${opened.round}: waiting on reviewers`)
}

/**
 * Asks a requestReview reviewer to review the PR again: the POST to `requested_reviewers` (1.4.0). A failed or hung request is logged,
 * never a stop. False when its action boundary was lost: this session stood down and asked nobody (R114).
 */
async function askAgain($: Engine, rec: LifecycleRecord, who: string, driver?: Run): Promise<boolean> {
  // An action boundary (Task 8): a gh write.
  if (!(await boundary($, driver?.resumeTarget ? driver : rec))) return false
  const args = ['gh', 'api', '-X', 'POST', `repos/${rec.slug ?? ''}/pulls/${rec.pr ?? ''}/requested_reviewers`, '-f', `reviewers[]=${who}`]
  let why: string | undefined
  try {
    const done = await $.process.run(args, { cwd: rec.root, timeoutMs: 30_000 })
    if (done.exitCode !== 0) why = done.stderr.slice(0, 160)
  } catch (error) {
    why = error instanceof Error ? error.message.slice(0, 160) : 'the request failed'
  }
  if (why !== undefined) await logEvent($, rec.root, rec.branch, 'head', `could not ask ${who} to review again: ${why}`)
  return true
}

type HeadArrival = NonNullable<LifecycleRecord['headArrival']>

/** Where the PR's head branch lives: its repository (a fork's, for a PR from one) and branch name. Absent parts are the record's. */
export type HeadPlace = { repo?: string; branch?: string; isCrossRepository?: boolean }

/**
 * The repository and branch whose activity log holds the PR head's pushes: gh's word from this poll, else the record's, else the
 * PR's own repository and the checked-out branch. A PR from a fork whose repository gh never named has none: the base repository's
 * log would be another branch's.
 */
const pushPlaceOf = (rec: LifecycleRecord, where: HeadPlace = {}): { repo: string; branch: string } | undefined => {
  const place = { ...rec.headPlace, ...where }
  const repo = place.repo ?? (place.isCrossRepository === true ? undefined : rec.slug)
  const branch = place.branch ?? rec.branch
  return repo === undefined || repo === '' || branch === '' ? undefined : { repo, branch }
}

/** The activity rows that move a branch to a commit; a deletion's all-zero sha is none. */
const MOVES = ['push', 'force_push', 'branch_creation']

/** A push into the PR's head branch, as GitHub's repository activity log lists it: the sha it moved the branch to, and when. */
type Push = { after: string; at: number }

/** The head branch's pushes from GitHub's repository activity log (#24); undefined when gh fails or the answer does not parse. */
async function pushesOf($: Engine, rec: LifecycleRecord, where: HeadPlace = {}): Promise<Push[] | undefined> {
  const place = pushPlaceOf(rec, where)
  if (place === undefined) return undefined
  const { repo, branch } = place
  const ref = `refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`
  try {
    const ran = await $.process.run(['gh', 'api', `repos/${repo}/activity?ref=${ref}&per_page=100`], { cwd: rec.root, timeoutMs: 30_000 })
    if (ran.exitCode !== 0) return undefined
    const rows = JSON.parse(ran.stdout) as unknown
    if (!Array.isArray(rows)) return undefined
    return rows.flatMap(row => {
      const one = row as { after?: unknown; timestamp?: unknown; activity_type?: unknown } | null
      const at = typeof one?.timestamp === 'string' ? Date.parse(one.timestamp) : Number.NaN
      const isMove = typeof one?.activity_type === 'string' && MOVES.includes(one.activity_type)
      return isMove && typeof one.after === 'string' && !/^0+$/.test(one.after) && Number.isFinite(at) ? [{ after: one.after, at }] : []
    })
  } catch {
    return undefined
  }
}

/**
 * When `head` was last pushed into the PR's head branch (#24): the latest push into it, never the earliest, since a branch can return
 * to a sha (A, B, then A again: only the last arrival of A is A's arrival now). undefined when GitHub does not say.
 */
export async function pushTimeOf($: Engine, rec: LifecycleRecord, head: string, where: HeadPlace = {}): Promise<number | undefined> {
  const times = (await pushesOf($, rec, where))?.filter(one => one.after === head).map(one => one.at) ?? []
  return times.length === 0 ? undefined : Math.max(...times)
}

/** The head branch's newest push, whatever sha it moved the branch to; undefined when GitHub does not say. */
export async function latestPushOf($: Engine, rec: LifecycleRecord, where: HeadPlace = {}): Promise<Push | undefined> {
  const pushes = await pushesOf($, rec, where)
  if (pushes === undefined || pushes.length === 0) return undefined
  return pushes.reduce((newest, one) => (one.at > newest.at ? one : newest))
}

/**
 * Notes on the record when `head` reached the PR (#24): GitHub's push time when it gives one (never later than now), which replaces
 * a stored time for the same head; else the stored time; else `fallback`, the time the gate first saw it. A record whose
 * `headArrival` names another head never lends that head's time, only a lower bound (`since`): the new head reached the PR after
 * the gate last saw the old one there, and after the old one arrived. undefined when there is no record.
 */
export async function noteArrival(
  $: Engine,
  root: string,
  branch: string,
  head: string,
  fallback: number,
  where: HeadPlace = {},
): Promise<HeadArrival | undefined> {
  const rec = await loadRecord($, root, branch)
  if (rec === undefined) return undefined
  const now = await $.clock.now()
  const read = rec.headArrival
  const stored = read?.head === head ? read : undefined
  const before = read === undefined || stored !== undefined ? undefined : Math.max(read.seenAt ?? 0, read.at, read.since ?? 0)
  const fresh = { head, ...(before === undefined || before <= 0 ? {} : { since: before }) }
  const push = await pushTimeOf($, rec, head, where)
  const at = push === undefined ? undefined : Math.min(push, now)
  const next: HeadArrival =
    at === undefined
      ? (stored ?? { ...fresh, at: Math.min(fallback, now), isPushTime: false })
      : stored?.isPushTime === true && stored.at === at
        ? stored
        : { ...(stored ?? fresh), at, isPushTime: true }
  // Written only over the arrival this read: one another poll wrote meanwhile, for another head, is not replaced by an older one.
  if (next !== stored) {
    await updateRecord($, root, branch, one =>
      one.lifecycleId === rec.lifecycleId && (one.headArrival === undefined || one.headArrival.head === read?.head || one.headArrival.head === head)
        ? { ...one, headArrival: next } : one,
      { isPure: true },
    )
  }
  return next
}

/** A time as GitHub prints it, for the run log. */
const isoOf = (at: number): string => new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z')

/**
 * No silent wait on a guess (#24): while GitHub gives no push time for the head, a roster reviewer's issue comment posted after the
 * head commit's committer date but before the gate first saw the head may or may not be about it. A requestReview reviewer is asked
 * again, once per head, and its reply covers the head; any other roster reviewer's comment counts for the head. Both are logged.
 * Returns the coverage with the counted comments placed on the head.
 */
async function guessCover($: Engine, rec: LifecycleRecord, roster: Roster, arrival: HeadArrival, cover: Feedback[], driver?: Run): Promise<Feedback[]> {
  const head = arrival.head
  const doubtful = cover.filter(one => one.kind === 'comment' && one.head === undefined && one.at < arrival.at && roster.reviewers.includes(one.reviewer))
  const asked = new Set(arrival.asked ?? [])
  const counted = new Set(arrival.counted ?? [])
  const nameOf = (one: Feedback): string | undefined => roster.requestReview.find(name => postsFor(one.reviewer, name))
  const open = doubtful.filter(one => !counted.has(one.id) && !asked.has(nameOf(one) ?? ''))
  if (open.length > 0) {
    // The window's start: a commit is never pushed before it was made (its committer date, read once per head), nor before the
    // gate last saw the head before it on the PR (`since`). Neither known, nothing bounds it.
    let committedAt = arrival.committedAt
    if (committedAt === undefined) {
      const dated = await $.process
        .run(['gh', 'api', `repos/${rec.slug ?? ''}/commits/${head}`, '--jq', '.commit.committer.date'], { cwd: rec.root, timeoutMs: 30_000 })
        .catch(() => undefined)
      const parsed = dated?.exitCode === 0 ? Date.parse(dated.stdout.trim()) : Number.NaN
      committedAt = Number.isFinite(parsed) ? parsed : undefined
    }
    const since = Math.max(committedAt ?? 0, arrival.since ?? 0)
    for (const one of open.filter(each => each.at > since).sort((a, b) => a.at - b.at)) {
      const name = nameOf(one)
      if (name !== undefined) {
        if (asked.has(name)) continue
        // A boundary this session lost (R114): it stood down, so the pass ends here. With its run gone, the next reviewer's boundary
        // would pass on a lease nobody holds, and nothing was asked that a log line or the record could say was.
        if (!(await askAgain($, rec, name, driver))) return cover
        asked.add(name)
        await logEvent($, rec.root, rec.branch, 'head', `${one.reviewer}: comment at ${isoOf(one.at)} may predate ${head.slice(0, 7)}; asked again`)
      } else {
        counted.add(one.id)
        await logEvent($, rec.root, rec.branch, 'head', `${one.reviewer}: comment at ${isoOf(one.at)} counted for ${head.slice(0, 7)}; GitHub gave no push time`)
      }
    }
    const isChanged =
      asked.size !== (arrival.asked ?? []).length || counted.size !== (arrival.counted ?? []).length || committedAt !== arrival.committedAt
    if (isChanged) {
      const dated = committedAt === undefined ? {} : { committedAt }
      await updateRecord($, rec.root, rec.branch, one =>
        one.headArrival?.head !== head ? one : { ...one, headArrival: { ...one.headArrival, asked: [...asked], counted: [...counted], ...dated } },
        { isPure: true },
      )
    }
  }
  return cover.map(one => (counted.has(one.id) ? { ...one, head } : one))
}

/** The round settings for a branch to `base` (R67): the base's file over the plugin options, over the defaults. */
export async function configFor($: Engine, root: string, base: string): Promise<{ config: Config; ignored: string[] }> {
  return overrideConfig(config, await baseFileOf($, root, base))
}

async function rosterOf($: Engine, root: string, base: string): Promise<Roster | undefined> {
  const file = await baseFileOf($, root, base)
  return file === undefined ? undefined : readRoster(file)
}

async function ghJson($: Engine, root: string, path: string): Promise<{ isOk: boolean; out: string; err: string }> {
  const ran = await $.process.run(['gh', 'api', '--paginate', path], { cwd: root, timeoutMs: 60_000 })
  return { isOk: ran.exitCode === 0, out: ran.stdout, err: ran.stderr.trim() || `exit ${ran.exitCode}` }
}

type Fetched = {
  isOk: boolean
  why?: string
  /** The PR was merged or closed (R62): nothing more to collect. */
  closed?: 'MERGED' | 'CLOSED'
  feedback: Feedback[]
  /** Feedback from others: only theirs covers a head; this machine's login never reviews its own PR. */
  cover?: Feedback[]
  checks: Check[]
  prHead: string
  /** Feedback id to the id of this machine's own reply in its thread, posted after it (R35). */
  ownReplies?: Record<string, string>
  /** Where the PR's head branch lives, as gh says (a fork's, for a PR from one), for its push times (#24). */
  where?: HeadPlace
  /** Logins with a pending review request (R89), this machine's own left out. */
  requested?: string[]
}

/** The PR head's checks from `gh pr checks` (R1-9): [] when gh reports none, { unreadable: gh's own words } when it can't say. */
export async function readChecks($: Engine, root: string, pr: number, repo?: string): Promise<{ name: string; bucket: string }[] | { unreadable: string }> {
  let ran: { exitCode: number; stdout: string; stderr: string }
  try {
    ran = await $.process.run(['gh', 'pr', 'checks', String(pr), ...(repo === undefined ? [] : ['--repo', repo]), '--json', 'name,state,bucket'], {
      cwd: root,
      timeoutMs: 30_000,
    })
  } catch (error) {
    ran = { exitCode: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) }
  }
  try {
    const read = JSON.parse(ran.stdout) as unknown
    const row = (one: unknown): Record<string, unknown> => (typeof one === 'object' && one !== null ? (one as Record<string, unknown>) : {})
    if (Array.isArray(read)) return read.map(one => ({ name: String(row(one).name ?? '?'), bucket: String(row(one).bucket ?? '') }))
  } catch {
    // Not JSON: read stderr below.
  }
  return /no checks reported/i.test(ran.stderr) ? [] : { unreadable: ran.stderr.trim().slice(0, 200) || `gh pr checks exited ${ran.exitCode}` }
}

const required = new Map<string, { found: Required; at: number }>()
/** A base's required checks: their names, each with the app its rule names (R110), and the workflows its rules require (R111). */
type Required = { names: Set<string>; checks: RequiredCheck[]; workflows: RequiredWorkflow[] }
/** How long a base's required checks are reused: a check made required since is read again after this (gate R1-4). */
const REQUIRED_TTL_MS = 5 * 60_000

/**
 * The base's required checks (R86): the union of its rulesets and classic protection, cached per repository and base for REQUIRED_TTL_MS.
 * Each source must be parsed, or authoritatively absent (classic's 404 "not protected" or "status checks not enabled"); a throw,
 * a 403 or 500, or a payload that doesn't parse from either makes it unknown, with the reason in gh's own words where it gave one:
 * that holds the merge (R86, gate R3-1, R3-2) and is not cached (PR #19 review).
 */
export async function requiredChecksOf($: Engine, root: string, slug: string | undefined, base: string): Promise<Set<string> | { unknown: string }> {
  const got = await requiredOf($, root, slug, base)
  return 'unknown' in got ? got : got.names
}

/** requiredChecksOf, with the app each check must come from where its rule names one (R110) and the workflows the rules require (R111). */
async function requiredOf($: Engine, root: string, slug: string | undefined, base: string): Promise<Required | { unknown: string }> {
  // Without a known slug (a waiver-only record), gh fills {owner}/{repo} from the checkout's own remote.
  const repo = slug ?? '{owner}/{repo}'
  const key = `${slug ?? root}:${base}`
  const now = await $.clock.now()
  const seen = required.get(key)
  if (seen !== undefined && now - seen.at < REQUIRED_TTL_MS) return seen.found
  const api = (path: string) => $.process.run(['gh', 'api', path], { cwd: root, timeoutMs: 30_000 }).catch((err: unknown) => String(err).slice(0, 160))
  // Pages of 100 (final review M3): GitHub's default of 30 could cut a required-checks rule, and a full page means another may
  // follow, read until one is short (gate R4-4).
  // A base such as release/1.0 is one path segment, encoded (gate R5-1).
  const rulesAt = `repos/${repo}/rules/branches/${encodeURIComponent(base)}`
  const classicAt = `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`
  const readRules = async (): Promise<string | { exitCode: number; stdout: string; stderr: string }> => {
    const all: unknown[] = []
    for (let page = 1; page <= 20; page += 1) {
      const got = await api(`${rulesAt}?per_page=100${page === 1 ? '' : `&page=${page}`}`)
      if (typeof got === 'string' || got.exitCode !== 0) return got
      let rows: unknown
      try {
        rows = JSON.parse(got.stdout)
      } catch {
        return got
      }
      // A payload that isn't a list goes to readRequired as it came, which reads it as unknown.
      if (!Array.isArray(rows)) return got
      all.push(...(rows as unknown[]))
      if (rows.length < 100) return { ...got, stdout: JSON.stringify(all) }
    }
    return 'more than 20 pages of rules'
  }
  const rules = await readRules()
  const classic = await api(classicAt)
  // The endpoint is named, so the person knows what the gh login must be able to read.
  const failed = (at: string, ran: string | { exitCode: number; stderr: string }) =>
    ({ unknown: `gh api ${at}: ${typeof ran === 'string' ? ran : ran.stderr.trim().slice(0, 160) || `exit ${ran.exitCode}`}` })
  if (typeof rules === 'string' || rules.exitCode !== 0) return failed(rulesAt, rules)
  if (typeof classic === 'string') return failed(classicAt, classic)
  // Only GitHub's own words are an authoritative none: a 404 for any other reason (a missing branch or token scope) is unknown (M3).
  // A protected branch that requires no status checks (reviews only, say) answers "Required status checks not enabled" (gate R4-1, R4-2).
  const isClassicNone = classic.exitCode !== 0 && /Branch not protected|Required status checks not enabled/i.test(classic.stderr)
  if (classic.exitCode !== 0 && !isClassicNone) return failed(classicAt, classic)
  const listed = readRequiredChecks(rules.stdout, classic.exitCode === 0 ? classic.stdout : undefined)
  if (listed === undefined) return { unknown: `gh api ${rulesAt} or ${classicAt} returned a payload that does not parse` }
  // A workflows rule that can't be read is unknown too: its checks must never read as not required (R111).
  const workflows = readRequiredWorkflows(rules.stdout)
  if (workflows === undefined) return { unknown: `gh api ${rulesAt} returned a workflows rule that does not parse` }
  const found = { names: new Set(listed.map(one => one.context)), checks: listed, workflows }
  required.set(key, { found, at: now })
  return found
}

/** The app behind a bot login, by id: `<slug>[bot]` is the app `apps/<slug>`. Kept once read; a failed read is asked again. */
const botApps = new Map<string, number>()

/**
 * Who reported each check on the PR's head (R110): the PR's own rollup, read only when a required check names an app or a rule
 * requires a workflow, and only then with each run's workflow file (`hasFiles`, R111). A commit
 * status has no app of its own, so one under a name in `names` takes its creator's when a bot posted it; a status a person's token
 * posted, or whose app can't be read, has none and satisfies no check bound to an app, as GitHub refuses it at merge.
 */
async function sourcesOf(
  $: Engine,
  root: string,
  slug: string | undefined,
  pr: { number: number; headRefOid: string },
  names: ReadonlySet<string>,
  hasFiles: boolean,
): Promise<Source[] | { unreadable: string }> {
  const [owner, name] = (slug ?? '').split('/').slice(-2)
  // Without a known slug, gh fills {owner} and {repo} from the checkout's own remote; -f keeps a numeric owner or name a string.
  const where = owner !== undefined && name !== undefined ? ['-f', `owner=${owner}`, '-f', `name=${name}`] : ['-F', 'owner={owner}', '-F', 'name={repo}']
  const ran = await $.process
    .run(['gh', 'api', 'graphql', '--paginate', ...where, '-F', `number=${pr.number}`, '-f', `query=${hasFiles ? SOURCES_WITH_FILES_QUERY : SOURCES_QUERY}`], {
      cwd: root,
      timeoutMs: 60_000,
    })
    .catch((err: unknown) => ({ exitCode: 1, stdout: '', stderr: String(err) }))
  if (ran.exitCode !== 0) return { unreadable: `gh api graphql: ${ran.stderr.trim().slice(0, 160) || `exit ${ran.exitCode}`}` }
  let sources: Source[]
  try {
    const read = readSources(ran.stdout)
    // The rollup is the PR's newest commit's, whichever that is by now: one for another commit than the standing's is not its CI,
    // nor are pages that answered for two commits (PR #68 review).
    const other = read.heads.find(one => one !== pr.headRefOid)
    if (other !== undefined) return { unreadable: `the PR's head is now ${other.slice(0, 7)}, so GitHub lists that commit's checks` }
    if (read.heads.length === 0) return { unreadable: 'gh api graphql returned no check rollup' }
    sources = read.sources
  } catch {
    return { unreadable: 'gh api graphql returned a payload that does not parse' }
  }
  const out: Source[] = []
  for (const one of sources) {
    if (one.bot === undefined || !names.has(one.name)) {
      out.push(one)
      continue
    }
    let app = botApps.get(one.bot)
    if (app === undefined) {
      const asked = await $.process
        .run(['gh', 'api', `apps/${encodeURIComponent(one.bot)}`, '--jq', '.id'], { cwd: root, timeoutMs: 30_000 })
        .catch(() => ({ exitCode: 1, stdout: '' }))
      const id = asked.exitCode === 0 ? Number(asked.stdout.trim()) : NaN
      if (Number.isInteger(id) && id > 0) {
        app = id
        botApps.set(one.bot, id)
      }
    }
    out.push({ ...one, ...(app === undefined ? {} : { app }) })
  }
  return out
}

type NamedWorkflow = { path: string; repo: string; sha?: string }

async function namedWorkflows(
  $: Engine,
  root: string,
  workflows: readonly RequiredWorkflow[],
): Promise<{ named: NamedWorkflow[]; unreadable?: string }> {
  const named: NamedWorkflow[] = []
  let unreadable: string | undefined
  const repoNames = new Map<number, string>()
  const refs = new Map<string, string>()
  const read = async (at: string, field: string, valid: RegExp): Promise<string | undefined> => {
    const asked = await $.process.run(['gh', 'api', at, '--jq', field], { cwd: root, timeoutMs: 30_000 })
      .catch((err: unknown) => ({ exitCode: 1, stdout: '', stderr: String(err) }))
    const value = asked.stdout.trim()
    if (asked.exitCode === 0 && valid.test(value)) return value
    unreadable ??= `could not verify required workflow source via gh api ${at}: ${asked.stderr.trim().slice(0, 160) || 'unexpected response'}`
    return undefined
  }
  for (const one of workflows) {
    let repo = repoNames.get(one.repositoryId)
    if (repo === undefined) {
      repo = await read(`repositories/${one.repositoryId}`, '.full_name', /^[\w.-]+\/[\w.-]+$/)
      if (repo === undefined) continue
      repoNames.set(one.repositoryId, repo)
    }
    let sha = one.sha
    if (sha === undefined && one.ref !== undefined) {
      const path = `repos/${repo}/commits/${encodeURIComponent(one.ref)}`
      sha = refs.get(path) ?? (await read(path, '.sha', /^[a-f0-9]{40}$/i))?.toLowerCase()
      if (sha === undefined) continue
      refs.set(path, sha)
    }
    named.push({ path: one.path, repo, ...(sha === undefined ? {} : { sha }) })
  }
  return { named, ...(unreadable === undefined ? {} : { unreadable }) }
}

/** The standing of a PR head (R79): the record's findings and review, its checks, and which of them its base requires. */
export async function gatherStanding(
  $: Engine,
  rec: LifecycleRecord,
  pr: { number: number; baseRefName: string; headRefOid: string },
  repo?: string,
): Promise<Standing> {
  const checks = await readChecks($, rec.root, pr.number, repo)
  const at = { head: pr.headRefOid, base: pr.baseRefName }
  if (!Array.isArray(checks)) return standingOf(rec, at, checks)
  const needed = await requiredOf($, rec.root, repo ?? rec.slug, pr.baseRefName)
  const held = checks.map(one => ({ ...one, isRequired: true }))
  // A base whose required checks can't be read makes every reported check required, so a waiver sets none aside (R86, PR19-2).
  // It adds no hold of its own: GitHub's ruleset still enforces required checks at merge (Adam's ruling on gate R2-2, option B).
  if ('unknown' in needed) return standingOf(rec, at, held)
  // A check whose rule names an app is satisfied only by that app (R110); one no rule binds is matched by name, as before.
  const open = new Set(needed.checks.filter(one => one.app === undefined).map(one => one.context))
  const bound = new Map<string, Set<number>>()
  for (const one of needed.checks) if (one.app !== undefined) bound.set(one.context, (bound.get(one.context) ?? new Set<number>()).add(one.app))
  const resolved = await namedWorkflows($, rec.root, needed.workflows)
  const workflows = resolved.named
  const hasWorkflows = needed.workflows.length > 0
  const sources = bound.size === 0 && !hasWorkflows ? [] : await sourcesOf($, rec.root, repo ?? rec.slug, pr, new Set(bound.keys()), hasWorkflows)
  // Who reported a check can't be told: that holds, in gh's own words, and every check stays required meanwhile.
  if (!Array.isArray(sources)) return standingOf(rec, at, { unreadable: sources.unreadable, checks: held })
  // A workflow a rule requires is required as its run's checks on this head (R111): the run names its file as the rule does, and
  // the repository that stores it, so a workflow of the PR's own repository at the same path is not taken for it (PR #70 review).
  const isRunOf = (one: Source, wanted: NamedWorkflow): boolean =>
    one.workflow !== undefined && isWorkflowFile(one.workflow, wanted.path) && one.workflowRepo?.toLowerCase() === wanted.repo.toLowerCase() &&
    (wanted.sha === undefined || wanted.sha === one.workflowSha) && ['pull_request', 'pull_request_target', 'merge_group'].includes(one.workflowEvent ?? '')
  const isOfWorkflow = (one: Source): boolean => workflows.some(wanted => isRunOf(one, wanted))
  // These names' rows are the rollup's own, one per source, so the named app's result is read from its own run even where
  // another rule requires the name from any app (PR #68 review): another app's run, a status no app posted, or a same-named
  // check of a workflow no rule requires, is not the required check.
  const workflowRows = resolved.unreadable === undefined ? sources.filter(isOfWorkflow) : sources
  const sourced = new Set([...bound.keys(), ...workflowRows.map(one => one.name)])
  const ci: CheckState[] = checks.filter(one => !sourced.has(one.name)).map(one => ({ ...one, isRequired: open.has(one.name) }))
  for (const one of sources) {
    const isBound = one.app !== undefined && bound.get(one.name)?.has(one.app) === true
    const isRequired = isBound || isOfWorkflow(one) || open.has(one.name)
    if (sourced.has(one.name)) ci.push({ name: one.name, bucket: one.bucket, isRequired })
  }
  // A required check that never reported holds the merge too, as GitHub's ruleset does (gate R1-3).
  const reported = new Set([...checks, ...sources].map(one => one.name))
  const missing = new Set([...open].filter(name => !reported.has(name)))
  for (const [name, apps] of bound) {
    if ([...apps].some(app => !sources.some(one => one.name === name && one.app === app))) missing.add(name)
  }
  // So does a required workflow with no run on this head: GitHub waits for it, and no check carries its name yet.
  for (const wanted of workflows) {
    if (!sources.some(one => isRunOf(one, wanted))) missing.add(`workflow ${wanted.path} (${wanted.repo})`)
  }
  ci.push(...[...missing].map(name => ({ name, bucket: 'missing', isRequired: true })))
  if (resolved.unreadable !== undefined) {
    return standingOf(rec, at, { unreadable: resolved.unreadable, checks: ci.map(one => ({ ...one, isRequired: true })) })
  }
  return standingOf(rec, at, ci)
}

/** Everything GitHub holds for the PR now. Only these polls establish that feedback arrived. */
async function fetchFeedback($: Engine, rec: LifecycleRecord, readOnly = false): Promise<Fetched> {
  const fail = (why: string): Fetched => ({ isOk: false, why, feedback: [], checks: [], prHead: rec.head })
  if (rec.pr === undefined || rec.slug === undefined) return fail('the PR number or repository is not known')
  // Without this machine's login its own replies would read as reviewer coverage: look it up again, else fail closed.
  let self = rec.self
  if (self === undefined || self === '') {
    const who = await $.process.run(['gh', 'api', 'user', '--jq', '.login'], { cwd: rec.root, timeoutMs: 30_000 })
    self = who.exitCode === 0 ? who.stdout.trim() : ''
    if (self === '') return fail('gh did not say which gh login this machine uses, so its own replies cannot be told from reviews; check gh auth login')
    const found = self
    if (!readOnly) await updateRecord($, rec.root, rec.branch, one => ({ ...one, self: found }), { isPure: true })
  }
  const pr = await $.process.run(['gh', 'pr', 'view', String(rec.pr), '--json', 'headRefOid,state,headRefName,headRepository,headRepositoryOwner,isCrossRepository'], {
    cwd: rec.root,
    timeoutMs: 30_000,
  })
  if (pr.exitCode !== 0) {
    return fail(`gh could not read PR #${rec.pr} (${pr.stderr.trim().slice(0, 160) || `exit ${pr.exitCode}`}); check gh auth login and the network`)
  }
  let prHead: string | undefined
  let state: PrState | undefined
  const where: HeadPlace = {}
  try {
    const read = JSON.parse(pr.stdout) as {
      headRefOid?: unknown
      headRefName?: unknown
      headRepository?: { name?: unknown } | null
      headRepositoryOwner?: { login?: unknown } | null
      isCrossRepository?: unknown
    } | null
    prHead = read?.headRefOid as string | undefined
    state = prStateIn(read)
    if (typeof read?.headRefName === 'string' && read.headRefName !== '') where.branch = read.headRefName
    const owner = read?.headRepositoryOwner?.login
    const name = read?.headRepository?.name
    if (typeof owner === 'string' && owner !== '' && typeof name === 'string' && name !== '') where.repo = `${owner}/${name}`
    if (typeof read?.isCrossRepository === 'boolean') where.isCrossRepository = read.isCrossRepository
  } catch {
    prHead = undefined
  }
  if (state === 'MERGED' || state === 'CLOSED') return { ...fail(`PR #${rec.pr} was ${state.toLowerCase()}`), closed: state }
  if (typeof prHead !== 'string' || prHead === '') {
    return fail(`gh returned unreadable output for PR #${rec.pr} (${pr.stdout.trim().slice(0, 80)}); check gh auth login, rate limits and the network`)
  }
  // Where the head branch lives, kept for the steps that read push times without asking gh for the PR (#24).
  const place = { ...rec.headPlace, ...where }
  if (!readOnly && JSON.stringify(place) !== JSON.stringify(rec.headPlace ?? {})) {
    await updateRecord($, rec.root, rec.branch, one => ({ ...one, headPlace: place }), { isPure: true })
  }
  const at = `repos/${rec.slug}`
  const [reviews, inline, comments, checks, requests, status] = await Promise.all([
    ghJson($, rec.root, `${at}/pulls/${rec.pr}/reviews`),
    ghJson($, rec.root, `${at}/pulls/${rec.pr}/comments`),
    ghJson($, rec.root, `${at}/issues/${rec.pr}/comments`),
    ghJson($, rec.root, `${at}/commits/${prHead}/check-runs`),
    ghJson($, rec.root, `${at}/pulls/${rec.pr}/requested_reviewers`),
    ghJson($, rec.root, `${at}/commits/${prHead}/status`),
  ])
  const bad = [reviews, inline, comments, checks].find(one => !one.isOk)
  if (bad !== undefined) return fail(`gh api failed (${bad.err.slice(0, 160)}); check gh auth login, rate limits and the network`)
  // Pending review requests only add waits (R89): a failed read lists none, and the round goes on by its other signals.
  if (!requests.isOk && !readOnly) await logEvent($, rec.root, rec.branch, 'head', `could not read requested reviewers: ${requests.err.slice(0, 160)}`)
  // A required check some CI posts as a commit status, not a check run (R89): without it, its context would never finish and every
  // round would wait out the cap. A failed or unreadable read falls back to check runs only, and the log says so.
  let statuses: Check[] = []
  if (!status.isOk) {
    if (!readOnly) await logEvent($, rec.root, rec.branch, 'check', `could not read commit statuses: ${status.err.slice(0, 160)}; check runs only`)
  } else {
    try {
      statuses = readStatuses(status.out).map(one => ({ ...one, isStatus: true }))
    } catch {
      if (!readOnly) await logEvent($, rec.root, rec.branch, 'check', 'could not read commit statuses: unreadable JSON from gh; check runs only')
    }
  }
  // A proxy's error page or a cut-off page is not "no feedback" (R12): the poll fails closed.
  try {
    // Only feedback from someone with write access, or on the roster, is read (R1-8); this machine's own rows are sorted out below.
    const roster = await rosterOf($, rec.root, rec.base)
    const all = [...readReviews(reviews.out), ...readInlineComments(inline.out), ...readIssueComments(comments.out)].filter(
      one => one.reviewer === self || isTrusted(one, roster),
    )
    // Of this machine's own comments, only the mod's replies are not feedback (R64): an inline reply in a thread, or a comment
    // whose id is a recorded reply or one the agent reported (R91). The person's other top-level and review comments reach
    // triage. Its inline replies are its replies, which no turn may post twice (R35).
    // A reply recorded as the URL gh printed (before R66) is read as its comment number too.
    // Every reply the agent reported is the gate's own, whatever its answer (R91).
    const replied = new Set([...Object.values(rec.replies).map(replyIdOf), ...(rec.ownReplies ?? [])])
    const isReply = (one: Feedback): boolean =>
      (one.kind === 'inline' && one.threadId !== one.id.slice('inline:'.length)) || replied.has(one.id.slice(one.id.indexOf(':') + 1))
    const feedback = all.filter(one => one.reviewer !== self || !isReply(one))
    const own = all.filter(one => one.reviewer === self && one.kind === 'inline' && isReply(one))
    const others = feedback.filter(one => one.reviewer !== self)
    // One to one (R38): each own reply answers the latest reviewer comment in its thread posted before it that no reply answered yet.
    const ownReplies: Record<string, string> = {}
    for (const mine of [...own].sort((a, b) => a.at - b.at)) {
      const answered = others
        .filter(one => one.kind === 'inline' && one.threadId === mine.threadId && one.at <= mine.at && ownReplies[one.id] === undefined)
        .sort((a, b) => a.at - b.at)
        .at(-1)
      if (answered !== undefined) ownReplies[answered.id] = mine.id.slice('inline:'.length)
    }
    const requested = requests.isOk ? readRequested(requests.out, self) : []
    return { isOk: true, feedback, cover: others, checks: [...readCheckRuns(checks.out), ...statuses], prHead, ownReplies, where, requested }
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error)
    return fail(`gh returned unreadable output (${said}); check gh auth login, rate limits and the network`)
  }
}

/** One poll of a collecting round: fail closed on gh trouble, else end collection when it is done. */
async function poll($: Engine, seen: Run): Promise<void> {
  if (isPolling) return
  isPolling = true
  try {
    await pollOnce($, seen)
  } finally {
    isPolling = false
  }
}

async function pollOnce($: Engine, seen: Run): Promise<void> {
  const now = await $.clock.now()
  // Read again: another tick may have polled since this one read the run. A run collecting, or answering while collecting (R88).
  const read = await getRun($)
  if (read === null || read.id !== seen.id || read.status !== 'running' || read.collect === undefined) return
  if (read.phase !== 'collect' && read.phase !== 'triage') return
  let run: Run = read
  // A settling flag older than the step timeout (A4): afterTriage threw, or its session died, between clearing the turn and its last
  // write. The gate never gets stuck: the flag is cleared, the round goes back to collecting, and the log says so. The answers it
  // recorded stand; what it did not record is asked again.
  const settling = read.isSettling
  // At least five minutes: a slow but healthy afterTriage is not stale (a fetch alone can take two).
  const staleMs = Math.max(config.stepTimeoutMs, 5 * 60_000)
  if (settling !== undefined && read.pending.length === 0 && now - settling > staleMs) {
    const cleared = await patch($, read.id, one =>
      one.isSettling !== settling || one.round !== read.round
        ? one
        : {
            ...one,
            isSettling: undefined,
            phase: 'collect',
            phaseStartedAt: now,
            activeMs: one.activeMs + (now - one.phaseStartedAt),
            hasReprompted: false,
            activity: 'waiting on reviewers…',
          },
    )
    if (cleared === null || cleared.collect === undefined) return
    await logEvent(
      $,
      read.root,
      read.branch,
      'head',
      `post-PR round ${read.round}: the answers to a turn taken while collecting were not settled within ${elapsed(staleMs)}; ` +
        'settling flag cleared, collection goes on',
    )
    run = cleared
  }
  const collect = run.collect
  if (collect === undefined || now - collect.polledAt < POLL_MS) return
  // A triage turn in flight, or afterTriage settling one (A4): this poll only notes arrivals.
  const isTurn = run.phase === 'triage'
  await patch($, run.id, one => ({ ...one, collect: one.collect === undefined ? one.collect : { ...one.collect, polledAt: now } }))
  const rec = await loadRecord($, run.root, run.branch)
  if (run.resumeTarget && !matchesResume(run.resumeTarget, rec)) return pauseResume($, run, 'the selected lifecycle changed')
  if (rec === undefined) {
    await finish($, run.id, 'error', `The lifecycle record of ${run.branch} is gone, so post-PR round ${run.round} cannot go on. Run /pr-gate to start it again.`)
    return
  }
  let got: Fetched
  try {
    got = await fetchFeedback($, rec)
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error)
    got = { isOk: false, why: `gh failed (${said.slice(0, 160)}); check gh auth login, rate limits and the network`, feedback: [], checks: [], prHead: rec.head }
  }
  if (got.closed !== undefined) {
    await closeLifecycle($, run.root, run.branch, rec.pr, got.closed, false, run)
    return
  }
  if (run.resumeTarget && !isTurn && !(await boundary($, run))) return
  if (!got.isOk) {
    // A triage turn is answering: a failed poll is tried again at the next one, not a stop under the agent's feet.
    if (isTurn) return
    await noteAttempt($, run, got.why ?? 'gh failed')
    await finish($, run.id, 'error', `Post-PR round ${run.round} could not read GitHub: ${got.why ?? 'gh failed'}. Fix that, then /pr-gate resume.`)
    return
  }
  const fresh = got.feedback.filter(one => !rec.processed.includes(one.id))
  const lastArrivalAt = Math.max(collect.lastArrivalAt, ...fresh.map(one => Math.min(one.at, now)))
  const seenIds = new Set(run.polled ?? [])
  const isArrival = fresh.some(one => !seenIds.has(one.id))
  // The PR's head, not the local one, is what the round covers (an adopted PR, another agent's push).
  const isNewHead = got.prHead !== run.roundStartHead
  // When the head reached the PR (#24): the record's, read from GitHub on first sight and, while GitHub has given no push time, on
  // each poll; else the time the gate first saw it.
  const known = rec.headArrival?.head === got.prHead ? rec.headArrival : undefined
  const arrival =
    known?.isPushTime === true ? known : ((await noteArrival($, run.root, run.branch, got.prHead, isNewHead ? now : collect.headAt, got.where)) ?? known)
  let headAt = arrival?.at ?? (isNewHead ? now : collect.headAt)
  // While a triage turn answers, a poll only notes what arrived, and when a head it sees reached the PR (#24); the turn's own end
  // reads the head it pushed (R88). Written only to the collection this poll read: the turn's end may have closed it meanwhile.
  if (isTurn) {
    const startedAt = collect.startedAt
    await patch($, run.id, one =>
      one.round !== run.round || one.collect?.startedAt !== startedAt
        ? one
        : {
            ...one,
            collect: { ...one.collect, polledAt: now, lastArrivalAt: isArrival ? now : lastArrivalAt, ...(isNewHead ? {} : { headAt }) },
            polled: fresh.map(each => each.id),
          },
    )
    await updateRecord($, run.root, run.branch, one =>
      one.headArrival?.head !== got.prHead ? one : { ...one, headArrival: { ...one.headArrival, seenAt: now } },
      { isPure: true },
    )
    return
  }
  // The round's first poll has seen no head on the PR yet: the head it reads is the round's own, not a push (an adopted PR whose
  // record holds the local head, or a push before the round first looked). It becomes the round's start head.
  const isFirstPoll = collect.polledAt === 0
  // A push with no turn in flight ends the round on the head it had (R88): someone else's push, or the agent's outside a turn.
  if (isNewHead && !isFirstPoll) {
    await rollOver($, run, collect.startedAt, got.prHead, now)
    return
  }
  // A head taken at the first poll restarts the quiet period: its checks may not be registered yet.
  const arrived = isNewHead || isArrival
  // Judged from the head the round started from (R56).
  if (isNewHead) await onNewHead($, run, run.roundStartHead, got.prHead, now)
  const after = await patch($, run.id, one => ({
    ...one,
    roundStartHead: got.prHead,
    collect: { ...collect, polledAt: now, lastArrivalAt: arrived ? now : lastArrivalAt, headAt },
    polled: fresh.map(each => each.id),
  }))
  if (after === null) return
  // This poll saw the head on the PR: a later head reached it after now, the lower bound of a guess about it (#24).
  await updateRecord($, run.root, run.branch, one =>
    one.headArrival?.head !== got.prHead ? one : { ...one, headArrival: { ...one.headArrival, seenAt: now } },
    { isPure: true },
  )
  const roster = await rosterOf($, run.root, run.base)
  let cover = got.cover ?? got.feedback
  if (roster !== undefined && arrival !== undefined && !arrival.isPushTime) {
    cover = await guessCover($, (await loadRecord($, run.root, run.branch)) ?? rec, roster, arrival, cover, run)
  }
  const capMs = (roster?.waitCapMinutes ?? config.waitCapMs / 60_000) * 60_000
  // The base's required checks (R86): unknown makes every reported check stand in.
  const needed = await requiredOf($, run.root, rec.slug, run.base)
  const judge = () =>
    collectionDone({
      roster,
      feedback: cover,
      checks: got.checks,
      head: got.prHead,
      headAt,
      startedAt: collect.startedAt,
      lastArrivalAt: after.collect?.lastArrivalAt ?? now,
      now,
      quietMs: (roster?.quietMinutes ?? config.quietMs / 60_000) * 60_000,
      capMs,
      requested: got.requested ?? [],
      required: 'unknown' in needed ? 'unknown' : needed.checks,
      // Which check runs are a required workflow's is not in this read (R111): every reported row stands in for them, beside the
      // checks the base requires by name or by app (PR #70 review).
      everyRow: !('unknown' in needed) && needed.workflows.length > 0,
    })
  let done = judge()
  // Coverage that rests on an issue comment (no commit) is checked against the branch's newest push before it ends collection
  // (#24, A→B→A between two polls): the branch may have left the head and come back after the comment. Reviews carry their commit.
  const restsOnComment = cover.some(one => one.kind === 'comment' && one.head === undefined && one.at >= headAt && done.covered.includes(one.reviewer))
  // A PR from a fork whose repository gh never named has no log to read: the stored time stands.
  if (done.isDone && restsOnComment && pushPlaceOf(rec, got.where) !== undefined) {
    const newest = await latestPushOf($, rec, got.where)
    const head7 = got.prHead.slice(0, 7)
    if (newest === undefined) {
      // The gate never gets stuck: a failed check keeps the stored time, and the log says so.
      await logEvent($, run.root, run.branch, 'head', `could not read when ${head7} was last pushed; a comment with no commit ends collection on the stored time`)
    } else if (newest.after !== got.prHead && now - collect.startedAt < capMs) {
      // The head moved during the poll: the next poll reads the new one.
      const moved = `the branch moved to ${newest.after.slice(0, 7)}; reading it at the next poll`
      if (moved !== after.activity) await patch($, run.id, one => ({ ...one, activity: moved }))
      return
    } else if (newest.after === got.prHead && Math.min(newest.at, now) > headAt) {
      headAt = Math.min(newest.at, now)
      const at = headAt
      // A new arrival of the same head: its guesses are over, its lower bound and commit date still hold.
      await updateRecord($, run.root, run.branch, one => {
        const was = one.headArrival
        if (was !== undefined && was.head !== got.prHead) return one
        const kept = { ...(was?.since === undefined ? {} : { since: was.since }), ...(was?.committedAt === undefined ? {} : { committedAt: was.committedAt }) }
        return { ...one, headArrival: { head: got.prHead, at, isPushTime: true, ...kept, seenAt: now } }
      }, { isPure: true })
      await patch($, run.id, one => (one.collect === undefined ? one : { ...one, collect: { ...one.collect, headAt: at } }))
      done = judge()
    }
  }
  if (done.isDone) {
    await endCollect($, after, got, done)
    return
  }
  // Feedback no turn of this round was handed, with one quiet poll since the last arrival: the agent answers it now (R88).
  const handed = new Set(after.handed ?? [])
  const unhanded = fresh.filter(one => one.isFinding && !handed.has(one.id))
  if (unhanded.length > 0 && now - (after.collect?.lastArrivalAt ?? now) >= POLL_MS) {
    await beginTriage($, after.id, false, true)
    return
  }
  const waiting = done.missing.length > 0 ? `waiting on ${done.missing.join(', ')}` : 'waiting for feedback to go quiet'
  if (waiting !== after.activity) await patch($, run.id, one => ({ ...one, activity: waiting }))
}

/**
 * Collection on the round's head is over: its wait is added, `collect` is cleared and its step is marked done. With `when`, only a run
 * it accepts is closed; null when it is not (or the run is gone).
 */
async function closeCollect(
  $: Engine,
  id: string,
  now: number,
  detail: string,
  extra: Partial<Run> = {},
  when: (one: Run) => boolean = () => true,
): Promise<Run | null> {
  let isClosed = false
  const after = await patch($, id, one => {
    isClosed = when(one)
    if (!isClosed) return one
    return {
      ...one,
      // The tail after collection (rollOver, endCollect) gets its own step clock, never collection's (final review M2). A turn taken
      // while collecting keeps its active time.
      phaseStartedAt: now,
      activeMs: one.activeMs + (one.phase === 'collect' ? 0 : now - one.phaseStartedAt),
      ...extra,
      waitMs: one.waitMs + (one.collect === undefined ? 0 : now - one.collect.startedAt),
      collect: undefined,
      steps: withStep(one.steps, { id: `r${one.round}-collect`, label: `Round ${one.round} · collect reviews (${one.roundKind})`, state: 'done', detail }),
    }
  })
  return isClosed ? after : null
}

/**
 * A push seen while collecting, with no turn in flight, ends the round on the head it had (R88). The closed round records the old
 * head as its start and the new one as its end; decideNext opens the next round on the new head: a round, or exhausted after a
 * final-head check, never blocked (the head changed). Feedback left unanswered stays unprocessed, so the next round hands it again.
 */
async function rollOver($: Engine, run: Run, startedAt: number, head: string, now: number): Promise<void> {
  const from = run.roundStartHead
  // This poll saw the new head on the PR: a later head reached it after now (#24).
  await updateRecord(
    $,
    run.root,
    run.branch,
    one => (one.headArrival?.head !== head ? one : { ...one, headArrival: { ...one.headArrival, seenAt: now } }),
    { isPure: true },
  )
  // Judged from the head the round had (R56). Placing a finding at a head is idempotent, so a stand-down below harms nothing.
  await onNewHead($, run, from, head, now)
  // Only the collection this poll read, still collecting: a turn begun, a stop or a reset meanwhile owns the run.
  const isSame = (one: Run): boolean => one.round === run.round && one.phase === 'collect' && one.collect?.startedAt === startedAt
  const closed = await closeCollect($, run.id, now, `ended by the push of ${head.slice(0, 7)}`, {}, isSame)
  if (closed === null) return
  await logEvent($, run.root, run.branch, 'head', `round ${run.round} ended on ${from.slice(0, 7)}: the PR moved to ${head.slice(0, 7)}`)
  // From here no poll runs for the round (`collect` is cleared); a throw below leaves a collect phase with no collection, which the
  // step timeout stops with a message, never a silent wait.
  const ended = await getRun($)
  if (ended === null || ended.id !== run.id || ended.status !== 'running' || ended.round !== run.round) return
  // What Codex owes is checked on the new head first (R72); then the round ends and the next one opens.
  const owed = rebuttalsOwed(ended)
  if (owed.length > 0) await checkRebuttals($, { ...ended, headSha: head }, owed)
  else await endRound($, { ...ended, headSha: head }, true)
}

/** Collection is over: Codex covers a head nobody reviewed (or verification owed); then the feedback goes to triage. */
async function endCollect($: Engine, run: Run, got: Fetched, done: ReturnType<typeof collectionDone>): Promise<void> {
  const now = await $.clock.now()
  const rec = await loadRecord($, run.root, run.branch)
  if (rec === undefined) return
  // Each reviewer who covered the head; each roster reviewer who never did, as missing evidence.
  const roster = await rosterOf($, run.root, run.base)
  const evidence: Evidence[] = [
    ...done.covered.map(reviewer => ({ source: 'github' as const, reviewer, head: got.prHead, isComplete: true })),
    ...(roster?.reviewers ?? [])
      .filter(one => done.missing.includes(one))
      .map(reviewer => ({ source: 'github' as const, reviewer, head: got.prHead, isComplete: false })),
  ]
  // Covered: complete evidence for this very head, now or in an earlier completed round (the pre-PR Codex review of it, say).
  const isCovered = [...evidence, ...rec.rounds.filter(one => one.isCompleted).flatMap(one => one.evidence)].some(
    each => each.isComplete && each.head === got.prHead,
  )
  const isPassThroughRound1 = rec.passThrough !== undefined && rec.rounds.every(one => one.phase !== 'post' || !one.isCompleted)
  // Feedback a turn of this round already answered while collecting (R88) counts as the round's, as it did when it waited until now.
  const hasFindings = got.feedback.some(one => one.isFinding && !rec.processed.includes(one.id)) || (run.handed ?? []).length > 0
  const detail = `${done.covered.length} reviewer${done.covered.length === 1 ? '' : 's'}${done.isComplete ? '' : `, missing ${done.missing.join(', ')}`}`
  const after = await closeCollect($, run.id, now, detail, { evidence, headSha: got.prHead })
  if (after === null) return
  // A fix only reported no longer calls for a full Codex review: the round's own Codex check verifies it (R72).
  if (run.roundKind === 'final-head-check' || (!isCovered && !isPassThroughRound1)) {
    // Codex reads the local checkout: it must be the PR head, or it would review something else.
    // A clean checkout behind the PR head (a reviewer's or a bot's push) catches up on its own (R71).
    const isSynced = await syncToHead($, run.root, run.branch, got.prHead)
    const local = await git($, run.root, ['rev-parse', 'HEAD'])
    if (!(await isRunning($, run.id))) return
    if (!isSynced || !local.isOk || local.out !== got.prHead) {
      const here = local.isOk ? local.out.slice(0, 7) : 'unknown'
      const why = `the local checkout ${here} is not the PR head ${got.prHead.slice(0, 7)}: pull (or push), then run /pr-gate resume`
      await noteAttempt($, after, why)
      await finish($, run.id, 'error', `Post-PR round ${run.round} needs a Codex review, but ${why}.`)
      return
    }
    await beginReview($, run.id) // the Codex fallback: reviewPrompt reads run.diffBase (the last head a review covered, R60)
    return
  }
  // Nobody covered the head and Codex was skipped (a pass-through's round 1): fresh findings still go to triage;
  // only a round with nothing to triage ends here.
  if (!isCovered && !hasFindings) {
    await noteAttempt($, after, `no reviewer covered ${got.prHead.slice(0, 7)} within the wait cap`)
    await finish($, run.id, 'error', `No reviewer covered ${got.prHead.slice(0, 7)} within the wait cap. Run /pr-gate resume to wait again.`)
    return
  }
  await beginTriage($, after.id)
}

/** A post-PR step could not read GitHub or the checkout: an attempt, no round used, and the agent is told its next step. */
async function failPost($: Engine, run: Run, why: string): Promise<void> {
  // A run stopped or waived meanwhile failed nothing: no attempt, no message (finding 29, R80).
  if (!(await isRunning($, run.id))) return
  await noteAttempt($, run, why)
  const ended = await finish($, run.id, 'error', `Post-PR round ${run.round} stopped: ${why}.`, false, true)
  await say($, ended ?? run, `pr-gate: post-PR round ${run.round} on ${run.branch} stopped: ${why}.`)
}

/**
 * Triage: the round's fresh GitHub feedback, Codex's open findings when it ran, and blockers still open from earlier
 * rounds (R32) go to the main agent in one turn. While collection still waits (R88), only the fresh feedback no turn of the round
 * was handed. Nothing to answer and no unreviewed commits end the round clean (R3).
 */
async function beginTriage($: Engine, id: string, isFromCommand = false, isMidCollect = false): Promise<void> {
  const now = await $.clock.now()
  const run = await getRun($)
  if (run === null || run.id !== id || run.status !== 'running') return
  if (isMidCollect && (run.phase !== 'collect' || run.collect === undefined)) return
  const prior = await loadRecord($, run.root, run.branch)
  if (prior === undefined) {
    const why = `The lifecycle record of ${run.branch} is gone, so post-PR round ${run.round} cannot go on. Run /pr-gate to start it again.`
    await finish($, run.id, 'error', why)
    return
  }
  let got: Fetched
  try {
    got = await fetchFeedback($, prior)
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error)
    const why = `gh failed (${said.slice(0, 160)}); check gh auth login, rate limits and the network`
    got = { isOk: false, why, feedback: [], checks: [], prHead: prior.head }
  }
  if (got.closed !== undefined) {
    await closeLifecycle($, run.root, run.branch, prior.pr, got.closed, false, run)
    return
  }
  // Each long await below re-reads the run: one stopped or waived meanwhile asks nothing and decides nothing (finding 29, R80).
  if (!(await isRunning($, id))) return
  if (!got.isOk) {
    await failPost($, run, `GitHub could not be read: ${got.why ?? 'gh failed'}; fix that, then run /pr-gate resume`)
    return
  }
  // Replies this machine already posted in a thread count as replies (R35), whatever an earlier turn reported.
  const own = got.ownReplies ?? {}
  const rec = Object.keys(own).some(key => prior.replies[key] === undefined)
    ? ((await updateRecord($, run.root, run.branch, one => ({ ...one, replies: { ...own, ...one.replies } }), { isPure: true })) ?? prior)
    : prior
  const handed = new Set(run.handed ?? [])
  const items = got.feedback.filter(one => one.isFinding && !rec.processed.includes(one.id) && !(isMidCollect && handed.has(one.id)))
  // Feedback that said there is nothing to act on settles on its own (R83): logged once, and processed so it is never asked about.
  // Comments count too since the no-action read reached them (Adam's ruling of 2026-10-27), so a settling comment leaves the same
  // approval event in the log as a settling review, and never silently disappears from the record.
  const settled = got.feedback.filter(one => !one.isFinding && one.body.trim() !== '' && !rec.processed.includes(one.id))
  for (const one of settled) await logEvent($, run.root, run.branch, 'approval', `${one.reviewer}: ${one.body.split('\n')[0]?.slice(0, 120) ?? ''}`)
  if (settled.length > 0) {
    const processed = (one: LifecycleRecord): string[] => [...new Set([...one.processed, ...settled.map(each => each.id)])]
    await updateRecord($, run.root, run.branch, one => ({ ...one, processed: processed(one) }), { isPure: true })
  }
  const ledger = mergeFindings(rec.findings, run.findings)
  // Changed files are read from a finding's own head (or the previous post round's start) to this round's head (R33).
  const prevStart = rec.rounds.filter(one => one.phase === 'post' && one.isCompleted).at(-1)?.startHead
  const diffs = new Map<string, Set<string> | 'all'>()
  const changedSince = async (base: string): Promise<Set<string> | 'all'> => {
    const seen = diffs.get(base)
    if (seen !== undefined) return seen
    const diff = await git($, run.root, ['diff', '--name-only', base, run.headSha])
    const files = diff.isOk ? new Set(diff.out.split('\n').filter(Boolean)) : ('all' as const)
    diffs.set(base, files)
    return files
  }
  // Fresh ids number after every G{round}-k already in the run or the record (R23).
  const idOf = nextIds(`G${run.round}-`, [run.findings, rec.findings])
  const fresh: Finding[] = []
  // Originals already on the ledger whose peak a new link raised (R90).
  const raised: Finding[] = []
  const listed: { feedback: Feedback; cls: TriageClass; matchId?: string; findingId: string }[] = []
  for (const feedback of items) {
    const title = feedback.body.split('\n')[0]?.replace(/[*_`#>]/g, '').trim().slice(0, 200) || `${feedback.reviewer} ${feedback.kind}`
    const others = ledger.filter(one => one.externalId !== feedback.id)
    // The batch so far too: a review summary and its own inline comment arrive together (R90).
    const placed = triage({ file: feedback.file, line: feedback.line, title, at: feedback.at }, [...others, ...fresh], new Set())
    let cls = placed.cls
    let matchId = placed.matchId
    const base = matchId === undefined ? prevStart : ([...others, ...fresh].find(one => one.id === matchId)?.headSeen ?? prevStart)
    if (feedback.file !== undefined && base !== undefined && base !== run.headSha) {
      const files = await changedSince(base)
      if (files === 'all' || files.has(feedback.file)) {
        cls = 'new-on-changed'
        matchId = undefined
      }
    }
    // Feedback an interrupted attempt already numbered keeps its finding: one id per piece of feedback.
    const known = ledger.find(one => one.externalId === feedback.id)
    if (known !== undefined) {
      listed.push({ feedback, cls, ...(matchId === undefined ? {} : { matchId }), findingId: known.id })
      continue
    }
    const hint = severityHint(feedback.body)
    const finding: Finding = {
      id: idOf(fresh.length + 1),
      round: run.round,
      source: 'github',
      reviewer: feedback.reviewer,
      externalId: feedback.id,
      ...(feedback.threadId === undefined ? {} : { threadId: feedback.threadId }),
      ...(feedback.url === undefined ? {} : { url: feedback.url }),
      severity: hint.severity,
      peakSeverity: hint.severity,
      severitySource: hint.isTagged ? 'tag' : 'hint',
      ...(hint.isSecurity ? { isSecurity: true } : {}),
      title,
      ...(feedback.file === undefined ? {} : { file: feedback.file }),
      ...(feedback.line === undefined ? {} : { line: feedback.line }),
      detail: feedback.body.slice(0, 4000),
      headSeen: run.headSha,
      status: 'open',
      history: [{ round: run.round, status: 'open', by: feedback.reviewer, at: now }],
    }
    // The gate's match is a link (R90): the original's peak rises to the new item's, wherever the original is kept.
    const found = cls === 'duplicate' && matchId !== undefined ? [...ledger, ...fresh].find(one => one.id === matchId) : undefined
    // A link never drops a hold (R90): an original that holds nothing once linked (verified fixed, waived) leaves the new item
    // standing alone, held on its own, since the gate's match is a heuristic (wave 2b gate R1-3). One settled by its issue still
    // takes the link, which settles with it there (R92); a raise or security unsettles it.
    const isHeld = (one: Finding): boolean => {
      const linked = withLinkedPeak(raised.find(each => each.id === one.id) ?? one, linkTo(finding, one, 'gate', run.round, now))
      return isSettledByIssue(linked) || mergeHolds({ findings: [linked], waivers: rec.waivers }).length > 0
    }
    const original = found !== undefined && isHeld(found) ? found : undefined
    if (found !== undefined && original === undefined) {
      cls = 'new-on-reviewed'
      matchId = undefined
    }
    if (original === undefined) fresh.push(finding)
    else {
      const linked = linkTo(finding, original, 'gate', run.round, now)
      const inBatch = fresh.findIndex(one => one.id === original.id)
      if (inBatch !== -1) fresh[inBatch] = withLinkedPeak(fresh[inBatch] as Finding, linked)
      else {
        const at = raised.findIndex(one => one.id === original.id)
        if (at === -1) raised.push(withLinkedPeak(original, linked))
        else raised[at] = withLinkedPeak(raised[at] as Finding, linked)
      }
      fresh.push(linked)
    }
    listed.push({ feedback, cls, ...(matchId === undefined ? {} : { matchId }), findingId: finding.id })
  }
  // Codex's findings of this round still open (the fallback or the final-head check): answered in the same turn.
  // A turn while collecting asks neither: the end of the head's collection does, as before R88.
  const codex = isMidCollect ? [] : run.findings.filter(one => one.source !== 'github' && raisedIn(one, run.round) && one.status === 'open')
  // Findings still open from earlier rounds, of either phase and any severity, come back until answered (R32, R39).
  const listedIds = new Set([...listed.map(one => one.findingId), ...codex.map(one => one.id)])
  const carried = isMidCollect
    ? []
    : mergeHolds({ findings: mergeFindings(ledger, [...fresh, ...raised]), waivers: rec.waivers }).filter(
        // By the round it was raised in, not "touched this round": Codex reopening an earlier finding must not hide it (finding 21, R82).
        one => one.status === 'open' && one.round !== run.round && !listedIds.has(one.id),
      )
  // Commits on the PR since the record's head, not yet reviewed: fetched first, so the log can read them.
  let others: string[] = []
  if (!isMidCollect && got.prHead !== rec.head) {
    // A failed fetch, twice, stops the round here (R1-10): the log would read a stale origin.
    const fetched = await fetchTwice($, run.root, ['--quiet', 'origin'], 60_000)
    if (!fetched.isOk) {
      await failPost($, run, `git could not fetch origin, twice (${fetched.err}); check the network and the remote, then run /pr-gate resume`)
      return
    }
    const log = await git($, run.root, ['log', '--format=%h %an %s', `${rec.head}..${got.prHead}`])
    others = log.isOk ? log.out.split('\n').filter(Boolean) : []
  }
  if (!(await isRunning($, id))) return
  const asked = [...listedIds, ...carried.map(one => one.id)]
  // Nothing new to hand over while collecting: the round goes on collecting.
  if (isMidCollect && asked.length === 0) return
  if (asked.length === 0 && others.length === 0) {
    const rebuttals = rebuttalsOwed(run)
    if (rebuttals.length > 0) await checkRebuttals($, run, rebuttals)
    else await endRound($, run, true)
    return
  }
  const count = asked.length
  // A turn while collecting opens only on the collection the poll saw: a stop, a waiver or a new round meanwhile asks nothing.
  let isOpened = false
  const opened = await patch($, id, one => {
    if (isMidCollect && (one.round !== run.round || one.phase !== 'collect' || one.collect === undefined)) return one
    isOpened = true
    return {
      ...one,
      phase: 'triage',
      phaseStartedAt: now,
      findings: mergeFindings(one.findings, [...fresh, ...raised]),
      triaged: items.map(each => each.id),
      handed: [...new Set([...(one.handed ?? []), ...items.map(each => each.id)])],
      asked,
      pending: [{ role: 'triage', step: stepOf(one, 'triage'), isMain: true }],
      hasReprompted: false,
      activity: isMidCollect ? 'waiting on the main agent to answer feedback while reviews come in…' : 'waiting on the main agent to answer the reviews…',
      steps: withStep(one.steps, {
        id: `r${one.round}-triage`,
        label:
          count === 0
            ? `Round ${one.round} · check the new commits (main agent)`
            : `Round ${one.round} · answer ${count} review item${count === 1 ? '' : 's'}${isMidCollect ? ' while reviews come in' : ''} (main agent)`,
        state: 'running',
      }),
    }
  })
  if (opened === null || !isOpened) return
  $.ui.status(`pr-gate r${opened.round}: answering the reviews`)
  const codexRange = `${opened.diffBase.slice(0, 7)}..${opened.headSha.slice(0, 7)}`
  const intro = isMidCollect
    ? `Reviews are still coming in on ${opened.roundStartHead.slice(0, 7)}: answer these now. Feedback that arrives meanwhile comes in a ` +
      'later turn. A push ends this round when your turn ends, and the next round reviews the new head.'
    : undefined
  const text = triagePrompt(opened, rec, listed, others, { carried, codex, codexRange, ...(intro === undefined ? {} : { intro }) })
  // A command cannot submit a prompt while it holds the turn: the ticker sends it once the command has returned.
  if (isFromCommand) await patch($, id, one => ({ ...one, outbox: text }))
  else await askTriage($, id, text)
}

/**
 * Review feedback on the PR that no round has triaged: a trusted reviewer, never waited for (R76), can post after the lifecycle
 * was ready. undefined when GitHub could not be read.
 */
export async function untriagedFeedback($: Engine, rec: LifecycleRecord, readOnly = false): Promise<Feedback[] | undefined> {
  const got = await fetchFeedback($, rec, readOnly)
  if (!got.isOk) return undefined
  const known = new Set(rec.findings.flatMap(one => (one.externalId === undefined ? [] : [one.externalId])))
  return got.feedback.filter(one => one.isFinding && !rec.processed.includes(one.id) && !known.has(one.id))
}

/** Triages feedback that arrived after the lifecycle was ready, on the same head, as an answer run: no round, no allowance (R76). */
async function startLateTriage($: Engine, rec: LifecycleRecord, target?: ResumeTarget, lease?: LeaseIdentity): Promise<void> {
  const now = await $.clock.now()
  const run = answerRun(rec, [], now, (await configFor($, rec.root, rec.base)).config)
  if (lease) run.lease = lease
  if (!(await installRun($, run, rec, target))) return
  await update($, tickAtom, () => now)
  isLive = true
  startTicker($)
  void $.ui.open({ id: PANE, title: 'PR lifecycle' }).catch(() => undefined)
  await logEvent($, rec.root, rec.branch, 'head', `review feedback arrived after ready at ${rec.head.slice(0, 7)}: triaged on the same head`)
  await beginTriage($, run.id, true)
}

/**
 * Sends the triage prompt. The step is armed by the main-loop turn that starts with it (`onTurnStart`, R51), so a turn
 * already running is never read as the answer.
 */
async function askTriage($: Engine, id: string, text: string): Promise<void> {
  // Another session runs this record (#13): this one sends its agent nothing.
  // An action boundary (Task 8): an agent turn. A run that ended, stood down or was replaced since the caller read it has no boundary
  // to cross, and its prompt is not sent (R114): a tick that waited on its beat must not send what the next tick stood down from.
  const run = await getRun($)
  if (run === null || run.id !== id || run.status !== 'running' || !(await boundary($, run))) return
  // The boundary is awaited: a stop or a stand-down that landed during it ended the run, and its prompt with it (R114).
  if (!(await isRunning($, id))) return
  void $.prompt
    .submit({ text })
    .then(async entered => {
      if ('drop' in entered && typeof entered.drop === 'string') {
        await finish($, id, 'error', `The reviews could not be sent to the main agent: ${entered.drop}`)
      }
    })
    .catch(() => undefined)
}

/** What Codex checks at the end of a post-PR round, on the head the round ends on (`checksOwed`; R36, R58, R72). */
const rebuttalsOwed = (run: Run): Finding[] => checksOwed(run.findings)

/** Keeps every reply id an answer reported as the gate's own (R91), in the order given, once each. */
const withOwnReplies = (rec: LifecycleRecord, answer: string): Pick<LifecycleRecord, 'ownReplies'> => {
  const ids = replyIdsOf(answer)
  return ids.length === 0 ? {} : { ownReplies: [...new Set([...(rec.ownReplies ?? []), ...ids])] }
}

/** The main agent answered the reviews: record the answers and replies at once, then end the round on the PR head GitHub now reports. */
async function afterTriage($: Engine, run: Run): Promise<void> {
  const now = await $.clock.now()
  // "acknowledged" counts only with a reply in the thread, on an item that may take it (R82); stored as a rebuttal, so Codex checks it.
  const said = readTriage(run.pending[0]?.answer ?? '').flatMap(each => {
    if (each.action !== 'acknowledged') return [each]
    const one = run.findings.find(f => f.id === each.id)
    if (one === undefined || !mayAcknowledge(one) || each.replyId === undefined) return []
    return [{ ...each, note: `No change requested: ${each.note ?? 'the comment asks for no change'}` }]
  })
  // The agent's links (R90), checked on canonical ids over the round's ledger and the record (A2): a link from or to an id not on
  // the list, to itself, on a cycle, or one Codex already refused is no answer, and the item is asked about again.
  const proposed = readLinks(run.pending[0]?.answer ?? '')
  const start = await loadRecord($, run.root, run.branch)
  if (run.resumeTarget && !matchesResume(run.resumeTarget, start)) return pauseResume($, run, 'the selected lifecycle changed')
  const kept = start?.findings ?? []
  // The round and the record's generation this turn settles (A4): kept from the start, and read again after each await below.
  const generation = start?.generation ?? 0
  let linked: string[] = []
  const after = await patch($, run.id, one => {
    const ledger = mergeFindings(kept, one.findings)
    const applied = applyLinks(ledger, proposed, one.round, now)
    linked = applied.linked
    // What a link moved or raised joins the run, a finding only the record holds included, so the record takes it below.
    const changed = applied.findings.filter((f, i) => f !== ledger[i])
    return {
      ...one,
      pending: [],
      // A turn taken while collecting is in flight until this settles it (A4): polls only note arrivals meanwhile.
      isSettling: one.collect === undefined ? undefined : now,
      findings: mergeFindings(one.findings, changed).map(finding => {
        if (linked.includes(finding.id)) return finding
        const answer = said.find(each => each.id === finding.id)
        // Answered on its own: whatever link it had is dropped (R90), and the agent refuses the gate's link that way.
        return answer === undefined ? finding : applyAnswer(finding.duplicateOf === undefined ? finding : dropLink(finding), answer, one.round, 'main', now)
      }),
      steps: withStep(one.steps, {
        id: `r${one.round}-triage`,
        label: `Round ${one.round} · answer the reviews (main agent)`,
        state: 'done',
        detail: `${said.length + linked.length} answered`,
      }),
    }
  })
  if (after === null) return
  const isMid = after.collect !== undefined
  // A4: after each await, the run and the record must still be the ones this turn settles. A stop, a new round, a reset, or a poll
  // that cleared a stale settling flag means another path owns them now: this one writes nothing more.
  const isOwn = async (): Promise<boolean> => {
    const live = await getRun($)
    if (live === null || live.id !== run.id || live.status !== 'running' || live.round !== run.round) return false
    if (isMid && live.isSettling !== now) return false
    const current = await loadRecord($, run.root, run.branch)
    return (current?.generation ?? 0) === generation && (!run.resumeTarget || matchesResume(run.resumeTarget, current))
  }
  // Before anything can end the round: answered feedback is processed and its replies are known, so no reply is asked for twice.
  // Feedback still without an answer is not processed (R34): a later round asks again.
  const answered = (feedbackId: string): boolean => after.findings.some(f => f.externalId === feedbackId && (f.status !== 'open' || f.duplicateOf !== undefined))
  const triaged = (run.triaged ?? []).filter(answered)
  if (!(await isOwn())) return
  // Checked again under the record's lock: a reset since isOwn writes nothing into the new record, and this turn stands down.
  let isReset = false
  const rec = await updateRecord($, run.root, run.branch, one => {
    if ((one.generation ?? 0) !== generation || (run.resumeTarget && !matchesResume(run.resumeTarget, one))) {
      isReset = true
      return one
    }
    return {
      ...one,
      ...withOwnReplies(one, run.pending[0]?.answer ?? ''),
      findings: mergeFindings(one.findings, after.findings),
      processed: [...new Set([...one.processed, ...triaged])],
      replies: {
        ...one.replies,
        ...Object.fromEntries(
          [...said, ...proposed.filter(each => linked.includes(each.id))].flatMap(each => {
            const externalId = after.findings.find(f => f.id === each.id)?.externalId
            return each.replyId === undefined || externalId === undefined ? [] : [[externalId, each.replyId]]
          }),
        ),
      },
    }
  }, { isPure: true })
  if (isReset) return
  if (rec === undefined) {
    // The record went while the answers were read (A4): stop with the reason, never leave a settling turn to freeze collection. Only
    // the run this turn settles is stopped; there is no record left whose generation could say more.
    const live = await getRun($)
    const isSame = live !== null && live.id === run.id && live.status === 'running' && live.round === run.round && (!isMid || live.isSettling === now)
    if (isSame) {
      await finish($, run.id, 'error', `The lifecycle record of ${run.branch} is gone, so post-PR round ${run.round} cannot go on. Run /pr-gate to start it again.`)
    }
    return
  }
  // An item left without an answer is asked about once more, as the fix step does (R34); one the person waived meanwhile is not.
  const waived = waivedIds(rec)
  const unanswered = (after.asked ?? []).filter(
    id => after.findings.some(f => f.id === id && f.status === 'open') && !said.some(each => each.id === id) && !linked.includes(id) && !waived.has(id),
  )
  if (unanswered.length > 0 && after.hasReprompted !== true) {
    const step = stepOf(after, 'triage')
    if (!(await isOwn())) return
    const asked = await patch($, run.id, one => ({
      ...one,
      hasReprompted: true,
      isSettling: undefined,
      phaseStartedAt: now,
      pending: [{ role: 'triage', step, isMain: true }],
      steps: withStep(one.steps, { id: `r${one.round}-triage`, label: `Round ${one.round} · answer the reviews again (main agent)`, state: 'running' }),
    }))
    if (asked === null) return
    const ids = unanswered.join(', ')
    await askTriage(
      $,
      run.id,
      `pr-gate: These review items have no answer yet: ${ids}. Answer each one: fix it, rebut it with file:line evidence, or defer it with the reason, ` +
        `replying in its thread where it came from GitHub. Commit and push any fix. End your final message with ${TRAILER} on its own line, then ` +
        `{"step":"${step}","dispositions":[{"id":"${unanswered[0]}","action":"fixed|rebutted|deferred|acknowledged","severity":"P2","note":"...","replyId":"123"}]}`,
    )
    return
  }
  const dirty = await git($, run.root, ['status', '--porcelain', '--untracked-files=no'])
  if (!(await isOwn())) return
  if (dirty.isOk && dirty.out !== '') {
    await failPost($, after, 'the reviews were answered with uncommitted changes left: commit and push them, then run /pr-gate resume')
    return
  }
  // The round ends on the PR head as GitHub reports it now (R28): this machine's push, or another agent's on top of it.
  const local = await git($, run.root, ['rev-parse', 'HEAD'])
  const pr = await $.process.run(['gh', 'pr', 'view', String(rec.pr ?? ''), '--json', 'headRefOid,state'], { cwd: run.root, timeoutMs: 30_000 })
  let prHead: string | undefined
  let state: PrState | undefined
  try {
    const json = pr.exitCode === 0 ? (JSON.parse(pr.stdout) as { headRefOid?: unknown } | null) : undefined
    const read = json?.headRefOid
    prHead = typeof read === 'string' && read !== '' ? read : undefined
    state = prStateIn(json)
  } catch {
    prHead = undefined
  }
  if (!(await isOwn())) return
  if (state === 'MERGED' || state === 'CLOSED') {
    await closeLifecycle($, run.root, run.branch, rec.pr, state, false, run)
    return
  }
  if (!local.isOk || prHead === undefined) {
    const what = !local.isOk ? 'the local HEAD could not be read' : `gh could not read the head of PR #${rec.pr}; check gh auth login and the network`
    await failPost($, after, `${what}, then run /pr-gate resume`)
    return
  }
  // gh may not have seen a push that just landed: origin's branch at the local HEAD is the PR head (R71).
  if (prHead !== local.out && (await isPushed($, run.root, run.branch, local.out))) {
    await logEvent($, run.root, run.branch, 'head', `gh still reported ${prHead.slice(0, 7)}; origin has the push ${local.out.slice(0, 7)}`)
    prHead = local.out
  } else if (prHead !== local.out) {
    // Someone pushed during the answer: fetch the PR head, so the ancestry check and the unpushed list read it (R71). A failed fetch
    // leaves the check to fail closed.
    await fetchTwice($, run.root, ['--quiet', 'origin', run.branch], 60_000)
  }
  const isContained = prHead === local.out || (await git($, run.root, ['merge-base', '--is-ancestor', local.out, prHead])).isOk
  if (!(await isOwn())) return
  if (!isContained) {
    const by = await unpushedBy($, run.root)
    if (!(await isOwn())) return
    await failPost($, after, `commits on ${run.branch} are not on the PR${by}: pull or push, then /pr-gate resume`)
    return
  }
  const endHead = prHead
  // A turn while collecting that pushed nothing: the round goes on collecting on the same head (R88). Its rebuttals and
  // acknowledgements are checked when the head's collection ends.
  if (isMid && endHead === run.roundStartHead) {
    const back = await $.clock.now()
    await patch($, run.id, one => ({
      ...one,
      phase: 'collect',
      phaseStartedAt: back,
      activeMs: one.activeMs + (back - one.phaseStartedAt),
      pending: [],
      isSettling: undefined,
      hasReprompted: false,
      activity: 'waiting on reviewers…',
    }))
    $.ui.status(`pr-gate r${after.round}: waiting on reviewers`)
    return
  }
  // A push in a turn while collecting ends the round on the head it pushed (R88): collection on the old head is over. With `collect`
  // cleared, no poll runs for this round any more, so the awaits below need no settling flag.
  if (isMid) await closeCollect($, run.id, await $.clock.now(), `ended by the push of ${endHead.slice(0, 7)}`, { isSettling: undefined })
  if (endHead !== run.roundStartHead) {
    await onNewHead($, run, run.roundStartHead, endHead, await $.clock.now())
    // The answers given in this run are about the new head already, except a fix only reported: its file changed, so it is checked
    // again (R33). Nothing else is exempt: an answer run reuses its round's number, and its push can touch an accepted rebuttal's file.
    const answeredNow = new Set(said.map(each => each.id))
    const exempt = (findings: readonly Finding[]): Finding[] =>
      findings.map(f => (run.isAnswer !== true && answeredNow.has(f.id) && f.status !== 'reported-fixed' ? { ...f, needsRecheck: undefined } : f))
    await updateRecord($, run.root, run.branch, one => ({ ...one, findings: exempt(one.findings) }), { isPure: true })
    await patch($, run.id, one => ({ ...one, findings: exempt(one.findings) }))
  }
  const ended = await getRun($)
  // After `closeCollect` no settling flag guards the tail (no poll runs for the round): the run, its round and the record's generation do.
  if (ended === null || ended.id !== run.id || ended.status !== 'running' || ended.round !== run.round) return
  if (((await loadRecord($, run.root, run.branch))?.generation ?? 0) !== generation) return
  // The turn pushed (R88): the roster's reviewers are asked again, once, for the head it ended on, however many commits it pushed.
  // Only a run that still owns the turn asks; a failed request is no reason to stop (askAgain logs it and goes on).
  if (endHead !== run.roundStartHead && rec.pr !== undefined && rec.slug !== undefined) {
    const roster = await rosterOf($, run.root, run.base)
    for (const who of roster?.requestReview ?? []) {
      const live = await getRun($)
      if (live === null || live.id !== run.id || live.status !== 'running' || live.round !== run.round) return
      if (((await loadRecord($, run.root, run.branch))?.generation ?? 0) !== generation) return
      if (!(await askAgain($, rec, who, { ...run, headSha: endHead }))) return
    }
  }
  // Codex checks the fixes and rebuttals on the head the round ends on (R72): a reported fix is about that head, and syncToHead
  // brings a clean checkout to it. No round is spent, and no full Codex review is needed only to verify a fix.
  const rebuttals = rebuttalsOwed(ended)
  if (rebuttals.length > 0) {
    await checkRebuttals($, { ...ended, headSha: endHead }, rebuttals)
    return
  }
  await endRound($, { ...ended, headSha: endHead }, true)
}

/** Codex checks the round's rebuttals (R36), and re-verifies fixes whose file changed (R58), on the same head; it spends no round. */
async function checkRebuttals($: Engine, run: Run, rebuttals: readonly Finding[]): Promise<void> {
  const now = await $.clock.now()
  // Codex reads the checkout: it must be the head the rebuttal is about.
  // A clean checkout behind the PR head catches up on its own (R71). A run stopped or waived before or during it goes no further (R80).
  if (!(await isRunning($, run.id))) return
  const isSynced = await syncToHead($, run.root, run.branch, run.headSha)
  if (!(await isRunning($, run.id))) return
  if (!isSynced) {
    await failPost($, run, `the local checkout is not the PR head ${run.headSha.slice(0, 7)}: pull, then /pr-gate resume`)
    return
  }
  // Once Codex has looked at the branch, the check is a re-review (R69): rereviewEffort, never above where the round started. Its
  // first look in the lifecycle starts at the tier's effort (M2), as a round would.
  const c = (await configFor($, run.root, run.base)).config
  const rec = await loadRecord($, run.root, run.branch)
  const isRereview = (rec !== undefined && hasCodexLooked(rec)) || run.evidence.some(one => one.source === 'codex')
  const opened = await patch($, run.id, one => ({
    ...one,
    effort: isRereview ? lowerOf(one.carriedEffort ?? one.effort, c.rereviewEffort) : (one.carriedEffort ?? one.effort),
    carriedEffort: one.carriedEffort ?? one.effort,
    headSha: run.headSha,
    rechecks: rebuttals.map(each => each.id),
    phase: 'verify',
    phaseStartedAt: now,
    pending: [],
    activity: 'starting Codex verification…',
    steps: withStep(one.steps, { id: `r${one.round}-verify`, label: checkLabel(one.round, rebuttals), state: 'running' }),
  }))
  if (opened === null) return
  $.ui.status(`pr-gate r${opened.round}: checking the rebuttals`)
  const { isStarted, agentId } = await spawn($, opened, 'verify', verifyPrompt(opened, opened.roundStartHead, rebuttals))
  if (!isStarted) {
    await holdPost($, opened, 'the Codex check of a rebuttal could not be started')
    return
  }
  await patch($, run.id, one => ({ ...one, pending: [{ role: 'verify', step: stepOf(one, 'verify'), agentId }], activity: '' }))
}

/** The check step's label: rebuttals (links among them), fixes (R58, R72), deferrals (R92 M2), or a mix. */
const checkLabel = (round: number, checked: readonly Finding[]): string => {
  const fixes = checked.filter(one => !isLinkOwed(one) && (isReverifyOwed(one) || one.status === 'reported-fixed')).length
  const deferrals = checked.filter(one => !isLinkOwed(one) && isDeferralOwed(one)).length
  const kinds = [
    ...(checked.length - fixes - deferrals > 0 ? ['rebuttals'] : []),
    ...(fixes > 0 ? ['fixes'] : []),
    ...(deferrals > 0 ? ['deferrals'] : []),
  ]
  return `Round ${round} · codex ${fixes === checked.length ? 'verifies the fixes' : `checks the ${kinds.join(' and ')}`}`
}

async function postReport(
  $: Engine, key: RecordKey, saved: LifecycleRecord | undefined, render: (rec: LifecycleRecord, standing?: Standing) => string,
): Promise<void> {
  let handedOff = false
  try {
    if (!saved) return
    const pr = saved.pr === undefined ? undefined : { number: saved.pr, baseRefName: saved.base, headRefOid: saved.head }
    const standing = pr === undefined ? undefined : await gatherStanding($, saved, pr)
    if (await isPostWaived($, saved) || !(await isStillCurrent($, saved))) return
    await say($, key, render(saved, standing))
    handedOff = true
  } finally {
    if (!handedOff && key.resumeTarget?.isShared && !resumeQueued(key.resumeTarget) && (await getRun($))?.status !== 'running') {
      await releaseLease($, key.root, key.branch, key.resumeTarget.lease)
    }
  }
}

/** Codex could not check a rebuttal or re-verify a fix: the merge is held, never ready on the agent's word alone (R36, R58). */
async function holdPost($: Engine, run: Run, why: string): Promise<void> {
  const ids = (run.rechecks ?? []).join(', ') || 'the rebutted findings'
  // Not only rebuttals: a re-verification (R58) or a deferral (R92 M2) is said plainly.
  const isRebuttalOnly = !run.findings.some(one => (run.rechecks ?? []).includes(one.id) && (isReverifyOwed(one) || isDeferralOwed(one)))
  const what = isRebuttalOnly ? `check the rebuttal of ${ids} again` : `check ${ids} again`
  const nextStep = `run /pr-gate resume to have Codex ${what}, or fix ${ids} and push`
  await noteAttempt($, run, why)
  const ended = await finish($, run.id, 'blocked', `${why}. Next: ${nextStep}`, false, true)
  const saved = await updateRecord($, run.root, run.branch, one => ({ ...one, postStatus: 'blocked', message: why }), { isPure: true })
  await postReport($, ended ?? run, saved, (rec, standing) => heldPrompt(rec, why, nextStep, standing))
}

/**
 * Codex's verdict on each rebuttal, read per finding id (R41): one that holds stays rebutted with Codex's entry; one that does
 * not is open again and goes back to the agent. An id with no readable verdict stays unruled, so it alone is held for a recheck.
 */
async function afterRebuttalCheck($: Engine, run: Run): Promise<void> {
  const now = await $.clock.now()
  const answer = run.pending[0]?.answer ?? ''
  // Codex is the judge (R69): an unusable model, or another than the one named, rules on nothing.
  const said = readCheck(answer)
  const named = run.codexModel
  const marked =
    said.model === undefined ? run : ((await patch($, run.id, one => ({ ...one, ranModels: { ...one.ranModels, verify: said.model } }))) ?? run)
  if (said.failure === 'model') {
    await noteAttempt($, marked, `Codex could not use its model in the rebuttal check: ${said.note ?? 'no repair message'}`)
    await finish($, run.id, 'error', await unusableModel($, marked, said.note))
    return
  }
  if (named !== undefined && said.model !== undefined && said.model !== named) {
    await noteAttempt($, marked, `Codex rebuttal check ran ${said.model}, not ${named}`)
    await finish($, run.id, 'error', await strayModel($, marked, 'rebuttal check', said.model, named))
    return
  }
  const verdicts = readVerdicts(answer)
  // Fail closed: no readable verdict at all is no check. Fixes only reported stay owed, for the next check to rule on (R72): only a
  // rebuttal or a re-verification, which has no other path, holds the lifecycle for it.
  const mustRule = run.findings.filter(f => (run.rechecks ?? []).includes(f.id) && f.status !== 'reported-fixed')
  if (verdicts.size === 0 && mustRule.length === 0) {
    // Once more at once (R72): an owed fix left after the check would cost a whole round.
    const owed = checksOwed(run.findings).filter(f => (run.rechecks ?? []).includes(f.id))
    if (run.hasRetriedCheck !== true && owed.length > 0) {
      const again = await patch($, run.id, one => ({ ...one, hasRetriedCheck: true }))
      if (again !== null) await checkRebuttals($, again, owed)
      return
    }
    // Logged, not noted as an attempt: the round completes here, and an answer run's note would undo the round it answers.
    await logEvent($, run.root, run.branch, 'check', `Codex gave no readable verdict on ${owed.map(f => f.id).join(', ') || 'the reported fixes'}, twice; they stay owed`)
    await endRound($, run, true)
    return
  }
  if (verdicts.size === 0) {
    await holdPost($, run, 'Codex gave no readable verdict on a rebuttal')
    return
  }
  const checked = new Set(run.rechecks ?? [])
  const missing = [...checked].filter(id => !verdicts.has(id))
  const ruled = [...checked].filter(id => verdicts.has(id))
  const held = ruled.filter(id => verdicts.get(id)?.holds === true).length
  const after = await patch($, run.id, one => ({
    ...one,
    pending: [],
    findings: one.findings.map(f => {
      const verdict = checked.has(f.id) ? verdicts.get(f.id) : undefined
      if (verdict === undefined) return f
      // The agent's link (R90), first, whatever the item's status: agreed, it stands; refused, the item stands alone and is asked
      // about again, and a link to that original again is no answer. Never charged.
      if (isLinkOwed(f)) {
        return verdict.holds
          ? { ...f, isLinkChecked: true, history: [...f.history, { round: one.round, status: f.status, note: `Codex: the same problem as ${f.duplicateOf ?? '?'}`, by: 'codex', at: now }] }
          : refuseLink(f, one.round, now, verdict.note ?? 'Codex: a different problem')
      }
      // A re-verified fix (R58): confirmed, it is verified again on this head; refuted, it is open again and goes back to the agent.
      if (isReverifyOwed(f)) {
        return verdict.holds
          ? markVerified(f, one.round, 'codex', now, 'Codex: the fix still holds after its file changed')
          : markHeld(f, one.round, 'codex', now, verdict.note ?? 'Codex: the fix no longer holds')
      }
      // A fix only reported (R72): confirmed, it is verified; refuted, it is open again, with Codex's reason for the agent.
      if (f.status === 'reported-fixed') {
        return verdict.holds
          ? markVerified(f, one.round, 'codex', now, 'Codex: the fix holds')
          : markHeld(f, one.round, 'codex', now, verdict.note ?? 'Codex: the fix does not hold')
      }
      // A deferral (R92 M2): agreed, it waits; refused, it is open again with Codex's reason, back to the agent, and charges the round.
      if (isDeferralOwed(f)) return ruleDeferral(f, verdict.holds, one.round, now, verdict.note)
      // Codex's acceptance is the history entry { status: 'rebutted', by: 'codex' } (isAcceptedRebuttal).
      return verdict.holds ? acceptRebuttal(f, one.round, now) : markHeld(f, one.round, 'codex', now, verdict.note ?? 'Codex did not accept the rebuttal')
    }),
    steps: withStep(one.steps, {
      id: `r${one.round}-verify`,
      label: checkLabel(one.round, one.findings.filter(f => checked.has(f.id))),
      state: 'done',
      detail: [
        `${held} hold${held === 1 ? 's' : ''}`,
        `${ruled.length - held} not accepted`,
        ...(missing.length === 0 ? [] : [`no verdict for ${missing.join(', ')}`]),
      ].join(' · '),
    }),
  }))
  if (after === null) return
  // Reported fixes Codex left out while ruling on others get the same one retry (R72): the verdicts in are kept, only these are asked again.
  const unruled = after.findings.filter(f => missing.includes(f.id) && f.status === 'reported-fixed' && !isReverifyOwed(f))
  if (run.hasRetriedCheck !== true && unruled.length > 0) {
    const again = await patch($, run.id, one => ({ ...one, hasRetriedCheck: true }))
    if (again !== null) await checkRebuttals($, again, unruled)
    return
  }
  await endRound($, after, true)
}

/**
 * Codex timed out: rerun the same round one effort lower, spending no round. At low it
 * fails closed. A reviewer still running is not stopped (there is no way to); its late
 * answer is ignored, as `isMine` knows a sub-agent by the id it was given.
 */
async function retryLower($: Engine, run: Run, why: string): Promise<void> {
  const lower = stepDown(run.effort)
  if (lower === undefined) {
    // The effort that timed out is the carry, not a higher start a re-review ran under: the next run starts no higher than it.
    await patch($, run.id, one => ({ ...one, carriedEffort: lowerOf(one.carriedEffort ?? one.effort, run.effort) }))
    const ended = await finish($, run.id, 'error', `${why} Codex timed out at low effort, the lowest the gate uses.`, true, true)
    if (ended !== null) await say($, ended, timeoutPrompt(ended, ended.message ?? why, false))
    return
  }
  const now = await $.clock.now()
  let isMoved = false
  const moved = await patch($, run.id, one => {
    // Once per timeout: a second tick, or a late answer, finds the effort already lowered.
    if (one.effort !== run.effort || one.phase !== 'review') return one
    isMoved = true
    return {
      ...one,
      effort: lower,
      // A timeout at an effort means the branch cannot finish there either: the carry steps down with it.
      carriedEffort: lowerOf(one.carriedEffort ?? one.effort, lower),
      phaseStartedAt: now,
      pending: [],
      activity: '',
      steps: withStep(one.steps, {
        id: `r${one.round}-timeout-${one.effort}`,
        label: `Round ${one.round} · codex timed out at ${one.effort}`,
        state: 'failed',
        detail: `rerunning at ${lower}`,
      }),
    }
  })
  if (moved === null || !isMoved) return
  $.ui.toast(`pr-gate: Codex timed out at ${run.effort}; rerunning round ${run.round} at ${lower}.`)
  await beginReview($, run.id)
}

/** Codex completed a round in this lifecycle: it records its effort, and a pre-PR round from before 1.2.0, which has none, ran Codex too. */
const hasCodexLooked = (rec: LifecycleRecord): boolean => rec.rounds.some(one => one.isCompleted && (one.effort !== undefined || one.phase === 'pre'))

const continues = (current: Run | null, prior: Run): boolean =>
  current?.status === 'running' && current.id === prior.id && current.round === prior.round && sameRecord(current, prior) &&
  current.resumeTarget?.lifecycleId === prior.resumeTarget?.lifecycleId

async function installRun($: Engine, run: Run, expected: LifecycleRecord, target?: ResumeTarget, prior?: Run): Promise<boolean> {
  if (!target) {
    if (prior) return await patch($, prior.id, current => continues(current, prior) ? run : current) === run
    await update($, runAtom, () => run)
    return true
  }
  const key = prior ? { ...prior, headSha: target.head, resumeTarget: target } : { ...target, resumeTarget: target }
  if (!(await boundary($, key))) return false
  run.resumeTarget = target
  let installed = false
  const release = prior ? await reserveRunWrite() : undefined
  try {
    await updateRecord($, target.root, target.branch, async one => {
      if (!matchesResume(target, one) || one.postStatus !== expected.postStatus ||
          JSON.stringify(one.findings) !== JSON.stringify(expected.findings)) return one
      if (await isOwnedElsewhere($, target.root, target.branch)) return one
      await update($, runAtom, current => {
        installed = prior ? continues(current ?? null, prior) : current?.status !== 'running'
        return installed ? run : current ?? null
      })
      return installed && one.postStatus !== undefined ? { ...one, postStatus: undefined } : one
    })
  } finally {
    release?.()
  }
  if (!installed && prior && continues(await getRun($), prior)) await pauseResume($, key, 'the selected lifecycle changed')
  return installed && await isRunning($, run.id)
}

/** Starts the round the controller chose, on the run in flight or a new one. */
export async function startRound(
  $: Engine, rec: LifecycleRecord, next: Extract<Next, { kind: 'round' }>, target?: ResumeTarget, prior?: Run, lease?: LeaseIdentity,
): Promise<void> {
  const now = await $.clock.now()
  const existing = await getRun($)
  const isOn = existing !== null && existing.status === 'running'
  // An attempt that did not complete is run again under its own number.
  const round = rec.rounds.length === 0 ? 1 : Math.max(...rec.rounds.map(one => one.n)) + (rec.rounds.at(-1)?.isCompleted === false ? 0 : 1)
  // A post-PR or delta review starts from the last head a reviewer read in full, never from commits nobody read (R60).
  const lastHead = lastCoveredHead(rec)
  // The base's own settings (R67): its efforts and Codex models (R69).
  const { config: c } = await configFor($, rec.root, rec.base)
  const start = defaultEffort(rec, c)
  const carried = lowerOf(rec.effort ?? start, start)
  // After the lifecycle's first completed round Codex ran in, every Codex dispatch is a re-review: rereviewEffort, never above the
  // tier's start. A round Codex ran in records its effort; a pre-PR round from before 1.2.0 has none, but Codex ran in every one.
  const isRereview = hasCodexLooked(rec)
  const codexModel = codexModelFor(rec.tier, c)
  const run: Run = {
    id: isOn ? existing.id : `${now}`,
    lifecycleId: rec.lifecycleId,
    cwd: rec.root,
    root: rec.root,
    branch: rec.branch,
    base: rec.base,
    headSha: rec.head,
    tier: rec.tier,
    tierWhy: rec.tierWhy,
    lane: rec.lane,
    effort: isRereview ? lowerOf(carried, c.rereviewEffort) : carried,
    carriedEffort: carried,
    startEffort: start,
    ...(codexModel === undefined ? {} : { codexModel }),
    round,
    status: 'running',
    phase: 'scope',
    hasRefixed: false,
    hasReprompted: false,
    hasRetriedCheck: false,
    fixKind: next.isAdvisory ? 'advisory' : 'blocking',
    steps: isOn
      ? existing.steps
      : [
          { id: 'scope', label: 'Scope & blast radius', state: 'done', detail: `${rec.tier}${rec.lane === 'light' ? ', light lane' : ''}: ${rec.tierWhy}` },
          { id: 'pr', label: `Open PR → ${rec.base}`, state: next.phase === 'pre' ? 'pending' : 'done' },
        ],
    findings: rec.findings,
    pending: [],
    activity: '',
    startedAt: isOn ? existing.startedAt : now,
    phaseStartedAt: now,
    lifecycle: next.phase,
    roundKind: next.roundKind,
    roundStartHead: rec.head,
    roundStartedAt: now,
    diffBase: next.scope === 'delta' && lastHead !== undefined ? lastHead : next.phase === 'post' && lastHead !== undefined ? lastHead : `origin/${rec.base}`,
    evidence: [],
    activeMs: 0,
    waitMs: 0,
  }
  if (lease) run.lease = lease
  else if (isOn && existing.lease) run.lease = existing.lease
  if (!(await installRun($, run, rec, target, prior))) return
  await update($, tickAtom, () => now)
  isLive = true
  startTicker($)
  void $.ui.open({ id: PANE, title: 'PR lifecycle' }).catch(() => undefined)
  if (next.phase === 'pre') await beginReview($, run.id)
  else await beginCollect($, run.id)
}

/** Re-opens triage on the same head for findings a post-PR block left to the agent (R37). It records no round. */
async function startAnswer($: Engine, rec: LifecycleRecord, ids: readonly string[], why: string, target?: ResumeTarget, lease?: LeaseIdentity): Promise<void> {
  const now = await $.clock.now()
  const run = answerRun(rec, ids, now, (await configFor($, rec.root, rec.base)).config)
  if (lease) run.lease = lease
  if (!(await installRun($, run, rec, target))) return
  await update($, tickAtom, () => now)
  isLive = true
  startTicker($)
  void $.ui.open({ id: PANE, title: 'PR lifecycle' }).catch(() => undefined)
  $.ui.status(`pr-gate r${run.round}: answering the open items`)
  const findings = rec.findings.filter(one => ids.includes(one.id))
  const intro = `The review was resumed on the same head: ${why}. Answer each item below; this uses no review round.`
  const rejected = findings.filter(one => rejections(one) > 0).map(one => one.id)
  const except = rejected.length === 0 ? '' : `; ${rejected.join(', ')}: fix or defer only, Codex already rejected its rebuttal`
  const heading = `Still open (fix, rebut or defer each; a security blocker is fixed or rebutted, and it blocks the merge until then${except}):`
  // A command cannot submit a prompt while it holds the turn: the ticker sends it once the command has returned.
  await patch($, run.id, one => ({ ...one, outbox: triagePrompt(run, rec, [], [], { carried: findings, intro, carriedHeading: heading }) }))
}

/**
 * Re-opens the fix step on the same head for findings a pre-PR block left to the agent (R63, the pre-PR twin of `startAnswer`). It
 * records no round: a fix or a rebuttal goes to Codex in the controller's next round, which is what a rebuttal costs before the PR (R40).
 */
async function startFixAnswer($: Engine, rec: LifecycleRecord, ids: readonly string[], why: string, lease?: LeaseIdentity): Promise<void> {
  const now = await $.clock.now()
  const last = rec.rounds.filter(one => one.phase === 'pre' && one.isCompleted).at(-1)
  const round = last?.n ?? 1
  const isMain = config.fixer === 'main'
  const step = `r${round}-fix`
  const run: Run = {
    ...answerRun(rec, ids, now, (await configFor($, rec.root, rec.base)).config),
    round,
    phase: 'fix',
    lifecycle: 'pre',
    roundKind: last?.kind ?? 'discretionary',
    diffBase: `origin/${rec.base}`,
    triaged: undefined,
    steps: [
      { id: 'scope', label: 'Scope & blast radius', state: 'done', detail: `${rec.tier}${rec.lane === 'light' ? ', light lane' : ''}: ${rec.tierWhy}` },
      { id: step, label: `Round ${round} · answer ${ids.join(', ')} (${isMain ? 'main agent' : 'sub-agent'})`, state: 'running' },
      { id: 'pr', label: `Open PR → ${rec.base}`, state: 'pending' },
    ],
    pending: isMain ? [{ role: 'fix', step, isMain: true }] : [],
    activity: isMain ? 'waiting on the main agent to answer the open findings…' : 'starting the fixer…',
  }
  if (lease) run.lease = lease
  await update($, runAtom, () => run)
  await update($, tickAtom, () => now)
  isLive = true
  startTicker($)
  void $.ui.open({ id: PANE, title: 'PR lifecycle' }).catch(() => undefined)
  $.ui.status(`pr-gate r${round}: answering the open findings`)
  const intro = `pr-gate: the pre-PR review was resumed on the same head: ${why}. Answer ${ids.join(', ')} below; this uses no review round.`
  const prompt = `${intro}\n\n${fixPrompt(run, undefined, isMain)}`
  if (isMain) {
    // A command cannot submit a prompt while it holds the turn: the ticker sends it once the command has returned.
    await patch($, run.id, one => ({ ...one, outbox: prompt }))
    return
  }
  const { isStarted, agentId } = await spawn($, run, 'fix', prompt)
  if (!isStarted) {
    await finish($, run.id, 'error', 'The fixer sub-agent could not be started.')
    return
  }
  await patch($, run.id, one => ({ ...one, pending: [{ role: 'fix', step, agentId }], activity: 'waiting on the fixer…' }))
}

/** Codex checks rebuttals it never ruled on, on the same head, as an answer run: no round, no allowance (R39). */
async function startRecheck($: Engine, rec: LifecycleRecord, ids: readonly string[], target?: ResumeTarget, lease?: LeaseIdentity): Promise<void> {
  const now = await $.clock.now()
  const run = answerRun(rec, ids, now, (await configFor($, rec.root, rec.base)).config)
  if (lease) run.lease = lease
  if (!(await installRun($, run, rec, target))) return
  await update($, tickAtom, () => now)
  isLive = true
  startTicker($)
  void $.ui.open({ id: PANE, title: 'PR lifecycle' }).catch(() => undefined)
  await checkRebuttals($, run, rec.findings.filter(one => ids.includes(one.id)))
}

/** A run on the same head that records no round: an answer to a block, or a rebuttal check (R37, R39). */
export function answerRun(rec: LifecycleRecord, ids: readonly string[], now: number, c: Config): Run {
  const last = rec.rounds.filter(one => one.phase === 'post' && one.isCompleted).at(-1)
  const round = last?.n ?? 1
  const findings = rec.findings.filter(one => ids.includes(one.id))
  const run: Run = {
    id: `${now}`,
    lifecycleId: rec.lifecycleId,
    cwd: rec.root,
    root: rec.root,
    branch: rec.branch,
    base: rec.base,
    headSha: rec.head,
    tier: rec.tier,
    tierWhy: rec.tierWhy,
    lane: rec.lane,
    // The carried effort, never above the tier's start as the base's settings have it now (a lowered reviewEffort applies at once).
    effort: lowerOf(rec.effort ?? defaultEffort(rec, c), defaultEffort(rec, c)),
    startEffort: defaultEffort(rec, c),
    ...(codexModelFor(rec.tier, c) === undefined ? {} : { codexModel: codexModelFor(rec.tier, c) }),
    round,
    status: 'running',
    phase: 'triage',
    hasRefixed: false,
    hasReprompted: false,
    hasRetriedCheck: false,
    fixKind: 'blocking',
    steps: [
      { id: 'scope', label: 'Scope & blast radius', state: 'done', detail: `${rec.tier}${rec.lane === 'light' ? ', light lane' : ''}: ${rec.tierWhy}` },
      { id: `r${round}-triage`, label: `Round ${round} · answer ${ids.length} open item${ids.length === 1 ? '' : 's'} (main agent)`, state: 'running' },
      { id: 'pr', label: `Open PR → ${rec.base}`, state: 'done' },
    ],
    findings: rec.findings,
    pending: [{ role: 'triage', step: `r${round}-triage`, isMain: true }],
    activity: 'waiting on the main agent to answer the open items…',
    startedAt: now,
    phaseStartedAt: now,
    lifecycle: 'post',
    roundKind: last?.kind ?? 'baseline',
    roundStartHead: rec.head,
    roundStartedAt: now,
    diffBase: rec.head,
    evidence: [],
    activeMs: 0,
    waitMs: 0,
    triaged: findings.flatMap(one => (one.source === 'github' && one.externalId !== undefined ? [one.externalId] : [])),
    asked: [...ids],
    isAnswer: true,
  }
  return run
}

async function continueRound($: Engine, run: Run, head: string): Promise<void> {
  if (!run.resumeTarget) return advance($, run.root, run.branch, false, 0, run.lifecycle === 'post' ? run : undefined, run.lease)
  const target = { ...run.resumeTarget, head }
  if (!(await boundary($, { ...run, headSha: head, resumeTarget: target }))) return
  await advance($, run.root, run.branch, target, 0, run)
}

/** The round in flight ended, complete or not: append it to the record, then let the controller choose. */
async function endRound($: Engine, run: Run, isCompleted: boolean, outstanding?: string): Promise<void> {
  // A run stopped or waived while this step awaited git or gh records nothing more and decides nothing (finding 29, R80).
  if (!(await isRunning($, run.id))) return
  const now = await $.clock.now()
  // After the PR: the head GitHub last reported for it, whatever is checked out here (an adopted PR, a push from elsewhere).
  const head = run.lifecycle === 'post' ? undefined : await git($, run.root, ['rev-parse', 'HEAD'])
  const endHead = head?.isOk === true ? head.out : run.headSha
  if (run.isAnswer === true) {
    // A fix committed in a resumed pre-PR fix step is a new head (R63, R55, R56): flagged findings and lapsed waivers, as a round's
    // own commits get. `onNewHead` patches the live run, so its findings are read again before they are merged.
    if (run.lifecycle === 'pre' && endHead !== run.roundStartHead) await onNewHead($, run, run.roundStartHead, endHead, now)
    const live = await getRun($)
    const findings = live !== null && live.id === run.id ? live.findings : run.findings
    // An answer on the same head (R37): the ledger and the head move on, no round is recorded.
    // The carry, never the check's capped effort: advance may start a round at once, before finish could restore it.
    let isGone = false
    try {
      await updateRecord($, run.root, run.branch, async rec => {
        // Read again under the record's lock: a stop or waiver given while this step awaited writes nothing (gate R3-3).
        if (!(await isRunning($, run.id)) || (run.resumeTarget && !matchesResume(run.resumeTarget, rec))) {
          isGone = true
          return rec
        }
        return { ...rec, head: endHead, findings: mergeFindings(rec.findings, findings), effort: run.carriedEffort ?? run.effort }
      })
    } catch (error) {
      // The shared store would not take it (Task 8): this session stands down, and records nothing of the round.
      if (isKeptBy(error) || (await isStoodDownBy($, run, error))) return
      throw error
    }
    // A stop given after the write, before the controller reads the record, decides nothing more (gate R3-3).
    if (isCompleted && !isGone && (await isRunning($, run.id))) await continueRound($, run, endHead)
    return
  }
  const current = run.findings.filter(one => raisedIn(one, run.round))
  const round: RoundRecord = {
    n: run.round,
    phase: run.lifecycle,
    kind: run.roundKind,
    isAdvisory: run.fixKind === 'advisory',
    startHead: run.roundStartHead,
    endHead,
    base: run.base,
    isCompleted,
    // Only a round that could draw on the allowance says whether it did: baseline rounds, final-head checks and attempts never do.
    ...(run.lifecycle === 'post' && run.roundKind === 'discretionary' && isCompleted ? { isCharged: isChargedRound(run.findings, run.round) } : {}),
    ...codexOf(run),
    evidence: run.evidence,
    raised: { blocking: current.filter(isBlocking).length, advisory: current.filter(one => !isBlocking(one)).length },
    rebutted: current.filter(one => one.status === 'rebutted').length,
    deferredBlocking: current.filter(one => isBlocking(one) && one.status === 'deferred').length,
    activeMs: run.activeMs + (now - run.phaseStartedAt) * (run.phase === 'collect' ? 0 : 1),
    waitMs: run.waitMs,
    ...(outstanding === undefined ? {} : { outstanding }),
    startedAt: run.roundStartedAt,
    endedAt: now,
  }
  // Before the PR, this round's own commits are a new head (R52, R55, R56); after it, `pollOnce` and `afterTriage` see each one.
  const isMoved = run.lifecycle === 'pre' && endHead !== run.roundStartHead
  // A fix the fix reviewer verified in this round owes no re-verify for the round's own commits only if the reviewer read the end
  // head: a commit that landed while it ran (`run.headSha` is the head it read, not `endHead`) leaves the fix owed (R58, R59).
  const isVerifiedAtEnd = (one: Finding): boolean => {
    const last = answersOf(one).at(-1)
    return one.status === 'verified-fixed' && last?.round === run.round && last.by === 'fix-reviewer' && run.headSha === endHead
  }
  // The head move is read from the record under its lock (R1-6), so a waiver given meanwhile is lapsed or kept, never lost.
  let isGone = false
  try {
    await updateRecord($, run.root, run.branch, async rec => {
      // Read again under the record's lock: a stop or waiver given while this step awaited the clock or git records no round (gate R3-3).
      if (!(await isRunning($, run.id)) || (run.resumeTarget && !matchesResume(run.resumeTarget, rec))) {
        isGone = true
        return rec
      }
      const moved = isMoved
        ? await headMoved($, run.root, { ...rec, findings: mergeFindings(rec.findings, run.findings) }, run.roundStartHead, endHead, now)
        : undefined
      // Each finding keeps its line as placed at the end head (R73); only the re-check flag spares a fix verified at that head.
      const placed = new Map(moved?.findings.map(one => [one.id, one]) ?? [])
      const place = (one: Finding): Finding => {
        const at = placed.get(one.id)
        if (at === undefined) return one
        return {
          ...one,
          ...(at.needsRecheck === true && !isVerifiedAtEnd(at) ? { needsRecheck: true } : {}),
          ...(at.line === undefined ? {} : { line: at.line }),
          ...(at.lineHead === undefined ? {} : { lineHead: at.lineHead }),
        }
      }
      return {
        ...withRound(rec, round),
        head: endHead,
        findings: mergeFindings(rec.findings, run.findings).map(place),
        ...(moved === undefined ? {} : { waivers: moved.waivers }),
        effort: run.carriedEffort ?? run.effort,
      }
    })
  } catch (error) {
    // The shared store would not take it (Task 8): this session stands down, and records nothing of the round.
    if (isKeptBy(error) || (await isStoodDownBy($, run, error))) return
    throw error
  }
  // A stop given after the write, before the controller reads the record, decides nothing more (gate R3-3).
  if (isCompleted && !isGone && (await isRunning($, run.id))) await continueRound($, run, endHead)
}

/** The effort and Codex model a round ran at (R69), when Codex ran in it: what the reviewers reported, else what the gate named. */
const codexOf = (run: Run): Pick<RoundRecord, 'effort' | 'codexModel' | 'ranModels'> => {
  const ran = run.ranModels ?? {}
  if (run.phase !== 'review' && !run.evidence.some(one => one.source === 'codex') && Object.keys(ran).length === 0) return {}
  const model = ran.review ?? Object.values(ran)[0] ?? run.codexModel
  return { effort: run.effort, ...(model === undefined ? {} : { codexModel: model }), ...(Object.keys(ran).length === 0 ? {} : { ranModels: ran }) }
}

/** An attempt that did not complete: its effort is recorded, no round is used. */
async function noteAttempt($: Engine, run: Run, why: string, pane?: PaneTarget): Promise<boolean> {
  const now = await $.clock.now()
  // The attempt's findings and answers stay in the ledger, so a rerun of the round numbers its own after them.
  let accepted = false
  await updateRecord($, run.root, run.branch, async rec => {
    if (pane && !(await paneRun($, pane, rec))) return rec
    accepted = true
    return withRound(
      { ...rec, findings: mergeFindings(rec.findings, run.findings) },
      roundOf({
        n: run.round,
        phase: run.lifecycle,
        kind: run.roundKind,
        startHead: run.roundStartHead,
        endHead: run.headSha,
        isCompleted: false,
        ...codexOf(run),
        activeMs: run.phase === 'collect' ? 0 : now - run.phaseStartedAt,
        waitMs: run.waitMs + (run.phase === 'collect' && run.collect !== undefined ? now - run.collect.startedAt : 0),
        outstanding: why,
        startedAt: run.roundStartedAt,
        endedAt: now,
      }),
    )
  }, { isPure: !pane })
  return accepted
}

// ------------------------------------------------------ the controller

/** A security P1 that is open, or only reported fixed, never rides on exhaustion. */
export const hasSecurityBlocker = (rec: LifecycleRecord): boolean => [...unresolvedBlockers(rec), ...verificationOwed(rec)].some(one => one.isSecurity === true)

/**
 * After a round, or at start: the controller reads the record and does what `decideNext` says. `isResume`: the person or agent ran
 * /pr-gate or resume, which alone re-opens a pre-PR fix step on the same head (R63); a held create or a grant does not. `pass`: 1 when
 * a filing pass cut short by a waiver re-entered it (final review I1); it re-enters at most once, then decides on what it has.
 */
export async function advance(
  $: Engine, root: string, branch: string, isResume: boolean | ResumeTarget = false, pass = 0, prior?: Run, lease?: LeaseIdentity,
): Promise<void> {
  const target = typeof isResume === 'object' ? isResume : undefined
  const key = { root, branch, resumeTarget: target }
  let rec = await loadRecord($, root, branch)
  if (rec === undefined || (target && !matchesResume(target, rec))) return
  if (prior && !continues(await getRun($), prior)) return
  // Every prompt the controller sends (open the PR, ready, held) comes from here: none while another session holds the record (#13).
  if (!(await isStillMine($, { root, branch }))) return
  // A post waiver covering this head ends review work for it (R80): checked before any branch that starts triage, a recheck or a round
  // (PR #19 review), so a waived head gets what the waiver covers and what CI still holds, never the hold or more review.
  const posts = rec.phase !== 'pre' && rec.pr !== undefined && securityHolds(rec).length === 0 ? rec.waivers.filter(one => one.scope === 'post') : []
  // GitHub's head, read once whenever a post waiver exists, decides: a waiver given while a round ran names the PR head, which the
  // record's head may not have reached (the late round records nothing), and a push by someone else after the waiver is not covered
  // by it (gate R1-1, R1-5). When gh cannot say, the record's head decides.
  const tip = rec.pr !== undefined && posts.length > 0 ? await prTipOf($, root, rec.pr) : undefined
  const at = tip?.head ?? rec.head
  if (rec.pr !== undefined && posts.some(one => one.head === at)) {
    // Re-entered after a filing pass (final review I1): the post waiver landed during it, and `waive post` has told the agent what it
    // covers and finished a post run of this branch. Only a run still going is ended here, so nothing waits on it; nothing is said twice.
    if (pass > 0) {
      const live = await getRun($)
      if (live !== null && live.status === 'running' && live.root === root && live.branch === branch) await finish($, live.id, 'waived', 'Waived by the person.')
      return
    }
    const standing = await gatherStanding($, rec, { number: rec.pr, baseRefName: tip?.base ?? rec.base, headRefOid: at })
    if (!(await isStillCurrent($, rec))) return
    await say($, key, `pr-gate: the person's post waiver covers PR #${rec.pr} at ${at.slice(0, 7)}.\n\n${holdText(standing)}`)
    return
  }
  // The waiver covers the checkout's head, but the PR moved past it: no review or waiver covers the PR's head yet.
  const recHead = rec.head
  if (rec.pr !== undefined && at !== recHead && posts.some(one => one.head === recHead)) {
    await say(
      $,
      key,
      `pr-gate: the person's post waiver covers PR #${rec.pr} at ${rec.head.slice(0, 7)}, but the PR head is now ${at.slice(0, 7)}, ` +
        `which no review or waiver covers. The local checkout ${rec.head.slice(0, 7)} is not the PR head: pull (or push), then run /pr-gate resume.`,
    )
    return
  }
  // Where the review can do no more, the gate first adds a round for a late blocker, else files an issue for each held finding but
  // security; it then decides again from what it wrote (R92).
  const driver = target && { ...key, id: prior?.id }
  const filed = await fileIssues($, rec, undefined, driver)
  if (filed === undefined) return
  // A waiver given while the pass ran cut it short: a grant refused, or issues left unfiled. Neither the waive command (a run is going)
  // nor anything else runs the pass again, so the controller re-enters once from the top, where a post waiver is read too (final
  // review I1). A second cut decides on what it has: blocked or exhausted with its resume line, so the run never waits on no one.
  if (pass === 0 && filed.waivers.length !== rec.waivers.length) return advance($, root, branch, isResume, pass + 1, prior, lease)
  rec = filed
  const next = decideNext(rec)
  // Each write checks its decision again on the read taken under the record's lock (F5); a record changed since this read is
  // decided afresh instead of written from a stale decision.
  const isStill = (one: LifecycleRecord): boolean => (!target || matchesResume(target, one)) && JSON.stringify(decideNext(one)) === JSON.stringify(next)
  let isStale = false
  const ifStill = (write: (one: LifecycleRecord) => LifecycleRecord) => (one: LifecycleRecord): LifecycleRecord => {
    if (isStill(one)) return write(one)
    isStale = true
    return one
  }
  // A ready record the controller no longer finds ready is back in post-PR review.
  if (next.kind !== 'ready' && rec.phase === 'ready') {
    const demote = (one: LifecycleRecord): LifecycleRecord =>
      one.phase === 'ready' && decideNext(one).kind !== 'ready' ? { ...one, phase: 'post' } : one
    await updateRecord($, root, branch, target ? ifStill(demote) : demote, { isPure: true })
    if (isStale) return advance($, root, branch, isResume, pass, prior, lease)
  }
  const run = await getRun($)
  if (prior && !continues(run, prior)) return
  const id = run !== null && run.status === 'running' ? run.id : undefined
  if (next.kind === 'round') {
    await startRound($, rec, next, target, prior, lease)
    return
  }
  if (next.kind === 'open-pr') {
    const saved = await updateRecord($, root, branch, ifStill(one => ({ ...one, preStatus: next.status, preHead: one.head })), { isPure: true })
    if (isStale) return advance($, root, branch, isResume, pass, prior, lease)
    const seen = saved ?? rec
    const hasSecurity = hasSecurityBlocker(seen)
    // The base's own setting, if it has one (R67).
    const { onExhausted } = (await configFor($, root, seen.base)).config
    const opens = next.status === 'passed' || (onExhausted === 'open-pr' && !hasSecurity)
    const used = usedRounds(seen)
    const message =
      next.status === 'passed'
        ? seen.passThrough !== undefined
          ? `Codex skipped: ${seen.passThrough}.`
          : `No high/critical finding after ${used} round${used === 1 ? '' : 's'}.`
        : `${heldFindings(seen).length} high/critical finding(s) unresolved or unverified with the allowance spent` +
          `${hasSecurity ? ', one of them security: the PR stays held' : ''}.`
    const ended = id === undefined ? null : await finish($, id, next.status, message)
    if (ended === null || saved === undefined) return
    if (!opens) {
      // The round that just ended leaves the PR held: say so once, with why and what can move it.
      const held = heldReason(saved, onExhausted)
      await markPr($, 'skipped', 'held')
      if (held !== undefined) await say($, saved, heldPrompt(saved, held.why, held.nextStep))
      return
    }
    if (config.openPr) {
      await markPr($, 'running', 'handed to the main agent')
      await say($, saved, prPrompt(ended, saved, next.status))
    }
    return
  }
  if (next.kind === 'ready') {
    // A resume of a ready lifecycle reads GitHub again: feedback that arrived since is triaged before it is ready again (R76).
    const late = isResume && id === undefined ? await untriagedFeedback($, rec) : undefined
    if (late !== undefined && late.length > 0) {
      await startLateTriage($, rec, target, lease)
      return
    }
    // Read before the currency check below, so no await sits between that check and the say.
    const method = (await configFor($, rec.root, rec.base)).config.mergeMethod
    const saved = await updateRecord($, root, branch, ifStill(one => ({ ...one, phase: 'ready', postStatus: undefined, message: undefined })), { isPure: true })
    if (isStale) return advance($, root, branch, isResume, pass, prior, lease)
    const at = (saved ?? rec).head.slice(0, 7)
    if (id !== undefined) await finish($, id, 'passed', `Lifecycle review complete at ${at}: no review finding holds the merge.`, false, saved !== undefined)
    else if (saved !== undefined) await logEvent($, root, branch, 'end', `ready to merge at ${at}`)
    if (saved !== undefined) await say($, key, readyPrompt(saved, method))
    // A ready record has no run to poll GitHub: the merge watcher sees a merge on the website (spec §5.13.3).
    startWatcher($, root)
    return
  }
  const isPre = rec.phase === 'pre'
  // A resume of a pre-PR block the agent can answer on the same head re-opens the fix step for it: no round, no allowance (R63).
  if (isPre && isResume && id === undefined && next.kind === 'blocked' && (next.answer ?? []).length > 0) {
    await startFixAnswer($, rec, next.answer ?? [], next.why, lease)
    return
  }
  // A resume of a post-PR block the agent can answer on the same head re-opens triage for it: no round, no allowance (R37).
  if (!isPre && id === undefined && next.kind === 'blocked' && (next.answer ?? []).length > 0) {
    await startAnswer($, rec, next.answer ?? [], next.why, target, lease)
    return
  }
  // A rebuttal Codex never ruled on: Codex checks it on this head, using no round (R39).
  if (!isPre && id === undefined && next.kind === 'blocked' && (next.recheck ?? []).length > 0) {
    await startRecheck($, rec, next.recheck ?? [], target, lease)
    return
  }
  // Only the post-PR side waits on the person's decision; the run itself ends blocked.
  const runStatus = next.kind === 'awaiting-decision' ? 'blocked' : next.kind
  const saved = await updateRecord(
    $,
    root,
    branch,
    ifStill(one => (isPre ? { ...one, preStatus: runStatus, preHead: one.head, message: next.why } : { ...one, postStatus: next.kind, message: next.why })),
    { isPure: true },
  )
  if (isStale) return advance($, root, branch, isResume, pass, prior, lease)
  if (id !== undefined) await finish($, id, runStatus, `${next.why}. Next: ${next.nextStep}`, false, saved !== undefined)
  if (saved === undefined) return
  // Before the PR: only the round that just ended says so; a rerun on the same record says nothing new.
  if (isPre) {
    if (id !== undefined) await say($, saved, heldPrompt(saved, next.why, next.nextStep))
    return
  }
  await postReport($, key, saved, (record, standing) => reportPrompt(record, next, standing))
}

/** The colour of each severity label the gate makes on an issue's repository (R85, R92). */
const LABEL_COLOURS: Record<Severity, string> = { P0: 'b60205', P1: 'd93f0b', P2: 'fbca04', P3: '0e8a16' }

/**
 * Whether the branch's record, read afresh as `latest`, has moved on from `rec` while gh ran (gate G7-8, R8-2, A6): it is gone or
 * archived, a reset or a fresh start changed its generation, or a stop changed its post-PR status.
 */
const isMovedFrom = (rec: LifecycleRecord, latest: LifecycleRecord | undefined): boolean =>
  latest === undefined ||
  latest.phase === 'archived' ||
  (latest.generation ?? 0) !== (rec.generation ?? 0) ||
  latest.postStatus !== rec.postStatus

// ------------------------------------------------------ Jira tickets (spec §5.13.7)

type Ran = { exitCode: number; stdout: string; stderr: string }

/** One acli call, bounded like every gh call (30 s): a hang, or acli missing, ends as a failure with its words, never a wait or a stop. */
async function acli($: Engine, root: string, args: string[]): Promise<Ran> {
  try {
    return await $.process.run(['acli', ...args], { cwd: root, timeoutMs: 30_000 })
  } catch (e) {
    // A spawn that throws is an acli that could not be started, most often one not installed: said so, for the person's advice.
    return { exitCode: 1, stdout: '', stderr: `${ACLI_NOT_STARTED} (${e instanceof Error ? e.message : String(e)})` }
  }
}

/** acli's words for a failed call, on one line and cut short. */
const acliWords = (got: Ran): string => (got.stderr.trim() || got.stdout.trim() || `acli exited ${got.exitCode}`).replace(/\s+/g, ' ').slice(0, 200)

const JIRA_KEY = /^[A-Z][A-Z0-9]+-\d+$/

/** The key of acli's JSON answer for one work item (`{ key: 'KAN-1', … }`); undefined when it named none. */
const jiraKeyIn = (stdout: string): string | undefined => {
  try {
    const key = (JSON.parse(stdout) as { key?: unknown } | null)?.key
    return typeof key === 'string' && JIRA_KEY.test(key) ? key : undefined
  } catch {
    return undefined
  }
}

/** Jira's longest summary: a longer one fails every create, so the summary is cut here, and the duplicate search matches the cut. */
const SUMMARY_MAX = 255

/**
 * The work item of acli's search answer whose summary is `title` exactly; an error otherwise. The answer is an array of
 * `{ key, fields: { summary } }`, or an object holding that array under `issues` or `values`; any other shape is a failed search.
 */
export const ticketIn = (stdout: string, title: string | readonly string[]): { key?: string; error?: string } => {
  const titles: readonly string[] = typeof title === 'string' ? [title] : title
  let answer: unknown
  try {
    answer = JSON.parse(stdout)
  } catch {
    answer = undefined
  }
  const held = typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? (answer as { issues?: unknown; values?: unknown }) : {}
  const list = Array.isArray(answer) ? answer : Array.isArray(held.issues) ? held.issues : Array.isArray(held.values) ? held.values : undefined
  if (list === undefined) return { error: 'acli did not answer with a list of work items' }
  for (const one of list) {
    const it = typeof one === 'object' && one !== null ? (one as { key?: unknown; fields?: { summary?: unknown } | null }) : {}
    if (typeof it.key === 'string' && JIRA_KEY.test(it.key) && typeof it.fields?.summary === 'string' && titles.includes(it.fields.summary)) return { key: it.key }
  }
  return {}
}

/**
 * Files a security finding's Jira ticket in `project` (spec §5.13.7) through `acli jira workitem create`, with the issue's title and
 * body; the body goes through a file in git's own directory, never on the command line, and the file is removed afterwards. After a
 * failed attempt (`isRetry`), Jira is searched first and a ticket with this exact summary is taken, never filed twice; a failed
 * search files nothing. The search names the finding and this PR (`#<pr>`, in the title), newest first, so a busy project's other
 * PRs, whose ids recur, do not push the ticket off acli's page. `error`: acli's words, or why the body could not be written.
 */
async function fileTicket(
  $: Engine,
  root: string,
  project: string,
  t: TicketItem,
  pr: number | undefined,
  slug?: string,
  driver?: RecordKey,
): Promise<{ key: string; isFound: boolean; error?: undefined } | { error: string }> {
  const summary = t.title.slice(0, SUMMARY_MAX)
  if (t.isRetry) {
    const ofPr = pr === undefined ? '' : ` AND summary ~ "\\"#${pr}\\""`
    // The summary names the repository (R4-4), so the search does too (wave 2b gate R4-6): another repository's tickets in a shared
    // project never fill the page and push this one off it.
    const ofRepo = slug === undefined ? '' : ` AND summary ~ "\\"${slug}\\""`
    const jql = `project = ${project} AND summary ~ "\\"${t.id}\\""${ofPr}${ofRepo} AND labels = security ORDER BY created DESC`
    const search = await acli($, root, ['jira', 'workitem', 'search', '--jql', jql, '--limit', '50', '--json'])
    // Its summary at any peak (PR #28 review): a lost create filed at a lower peak is still this finding's ticket. The summaries
    // saved before earlier creates count too, so one filed under an issueSpec the base has changed since is still found.
    const summaries = [...t.sent, summary, ...t.titles.map(one => one.slice(0, SUMMARY_MAX))]
    const found = search.exitCode === 0 ? ticketIn(search.stdout, summaries) : { error: acliWords(search) }
    if (found.error !== undefined) return { error: `could not search Jira for a ticket a lost answer filed: ${found.error}`.slice(0, 200) }
    if (found.key !== undefined) return { key: found.key, isFound: true }
  }
  // git's own directory: `<root>/.git` is a file in a worktree. Read with the 30 s bound; a failed read falls back to `<root>/.git`.
  let dir = `${root}/.git`
  try {
    const read = await git($, root, ['rev-parse', '--absolute-git-dir'])
    if (read.isOk && read.out !== '') dir = read.out
  } catch {
    // The fallback stands.
  }
  // Named for the PR, the finding and this moment: two records sharing a git directory never write or remove each other's file.
  const nonce = `${await $.clock.now()}-${Math.random().toString(36).slice(2, 8)}`
  const path = `${dir}/pr-gate-jira-${pr ?? 'nopr'}-${t.id}-${nonce}.txt`
  try {
    // Inside the try: a write that fails partway (a full disk) leaves a file the finally removes.
    try {
      await $.fs.write(path, t.body)
    } catch (e) {
      return { error: `${WRITE_FAILED} to ${path}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) }
    }
    if (driver && !(await boundary($, driver))) throw new StoodDown()
    const made = await acli($, root, [
      'jira', 'workitem', 'create', '--project', project, '--type', 'Bug', '--summary', summary, '--description-file', path, '--label', `security,severity-${t.peak}`, '--json',
    ])
    if (made.exitCode !== 0) return { error: acliWords(made) }
    const key = jiraKeyIn(made.stdout)
    return key === undefined ? { error: "acli did not give the new ticket's key" } : { key, isFound: false }
  } finally {
    await $.process.run(['rm', '-f', path], { cwd: root, timeoutMs: 30_000 }).catch(() => undefined)
  }
}

/** What one filing did to a finding, written under the record's lock. */
type Filed = {
  peak: Severity
  was: string | undefined
  followUp: string | undefined
  issueError?: string
  labelError?: string
  isFilingOwed?: boolean
  /** The attempt the filing ledger moved on to, its earlier issue closed (`ledgerOf`'s `isAdvancing`). */
  fileAttempt?: number
}

/**
 * The filing pass (R92, spec §5): where the review can do no more, it first adds a round for a late blocker (`gateGrant`); else it
 * files a GitHub issue for each held finding but security, or labels the issue the agent's follow-up names, with `severity:<peak>`.
 * A failure is recorded on the finding, which holds, and the next pass retries. An issue counts only once GitHub shows its label
 * (A7): GitHub drops the labels of a POST from an account without push access, so a filed issue without it holds as a failed label,
 * and the next pass labels that issue rather than filing another. Each result is saved as its gh call ends. Undefined when the
 * lifecycle was reset, replaced or stopped while gh ran: the caller decides nothing for it (gate G7-8, R8-2). A waiver given
 * meanwhile ends the filing too, and the record with it goes back to the caller, which runs the pass once more from the top (final
 * review I1). Never through a PR-create command line (spec §5.9).
 */
export async function fileIssues($: Engine, rec: LifecycleRecord, merged?: MergeKind, driver?: RecordKey): Promise<LifecycleRecord | undefined> {
  // One filing pass per branch at a time in this process (a pass run again after a waiver can meet the waive command's or a session
  // start's own pass): a second one files nothing and decides nothing, so no issue is posted twice; the first one's caller decides.
  const key = `${rec.root}\0${rec.branch}`
  if (filing.has(key)) return undefined
  filing.add(key)
  try {
    // The filing ledger is settled first for each issue it still lacks (spec §7, §8): the pass then works from the record it left.
    const ready = await settleOwed($, rec, driver)
    return ready === undefined ? undefined : await fileOnce($, ready, merged, driver)
  } catch (error) {
    // A boundary this session lost (Task 8): it stood down, and decides nothing for the pass. A save the shared store would not take
    // stands down the same way (a 423, a moved record), or, a plain stale one, ends the pass for the next to run again (spec §14).
    if (error instanceof StoodDown || isKeptBy(error) || (await isStoodDownBy($, rec, error))) return undefined
    throw error
  } finally {
    filing.delete(key)
  }
}

/** Thrown by a gh write whose action boundary this session lost (Task 8): it has stood down, and the pass that wrote ends. */
class StoodDown extends Error {
  constructor() {
    super('this session stood down: another session holds the lifecycle')
    this.name = 'StoodDown'
  }
}

/** The branches whose filing pass `fileIssues` runs now, as `<root>\0<branch>`. */
const filing = new Set<string>()

/** What a finding's issueError or jiraError says while its POST or acli create runs: only a crash before the answer's save leaves it. */
const ISSUE_SENT = 'an issue was sent to GitHub, but its answer was not saved (the session may have ended); the next pass looks for it first'
const TICKET_SENT = 'a ticket was sent to Jira, but its answer was not saved (the session may have ended); the next pass looks for it first'

/**
 * Marks a finding as filed-but-unanswered before the call that files it (wave 2b gate R1-10), unless an error is already there,
 * which makes the next pass look first anyway. 'archived' when the lifecycle was archived, 'replaced' when it was reset or replaced:
 * the caller files nothing either way (final review N6 tells them apart). 'secret' when
 * the finding is now security-classified: the caller files no public issue for it.
 */
async function markSent(
  $: Engine,
  rec: LifecycleRecord,
  id: string,
  field: 'issueError' | 'jiraError',
  text: string,
  summary?: string,
): Promise<'archived' | 'replaced' | 'secret' | 'sent'> {
  let isArchived = false
  let isGone = false
  let isSecret = false
  const saved = await updateRecord($, rec.root, rec.branch, latest => {
    isArchived = latest.phase === 'archived' && (latest.generation ?? 0) === (rec.generation ?? 0)
    isGone = latest.phase === 'archived' || (latest.generation ?? 0) !== (rec.generation ?? 0)
    if (isGone) return latest
    // A finding marked security since the pass was planned is never POSTed as a public issue (wave 2b gate R4-7): decided under the lock.
    isSecret = field === 'issueError' && latest.findings.some(f => f.id === id && f.isSecurity === true)
    if (isSecret) return latest
    // An issue's POST is marked sent too (wave 2b gate R4-5): an answer clears issueError, never that mark.
    const sent = field === 'issueError' ? { isIssueSent: true as const } : {}
    // A Jira create's exact summary is saved with its mark (PR #28 review): the search after a lost answer matches it.
    const summaries = (f: Finding): Partial<Finding> =>
      summary === undefined || (f.jiraSummaries ?? []).includes(summary) ? {} : { jiraSummaries: [...(f.jiraSummaries ?? []), summary] }
    return {
      ...latest,
      findings: latest.findings.map(f => (f.id !== id ? f : { ...f, ...(f[field] === undefined ? { [field]: text } : {}), ...sent, ...summaries(f) })),
    }
  }, { isPure: true })
  return saved === undefined ? 'replaced' : isArchived ? 'archived' : isGone ? 'replaced' : isSecret ? 'secret' : 'sent'
}

/**
 * The record with its lifecycle id (#29), saved under the lock first for a record from before ids: every mark a pass writes or
 * looks for names it. Undefined when the lifecycle was reset or replaced meanwhile.
 */
async function withLifecycleId($: Engine, rec: LifecycleRecord): Promise<WithId | undefined> {
  if (rec.lifecycleId !== undefined) return { ...rec, lifecycleId: rec.lifecycleId }
  let id: string | undefined
  await updateRecord($, rec.root, rec.branch, latest => {
    // Decided afresh on each run: a pure change runs again after a stale commit (#29 Part B).
    id = undefined
    if (latest.phase === 'archived' || (latest.generation ?? 0) !== (rec.generation ?? 0)) return latest
    id = latest.lifecycleId ?? newLifecycleId()
    return latest.lifecycleId === undefined ? { ...latest, lifecycleId: id } : latest
  }, { isPure: true })
  return id === undefined ? undefined : { ...rec, lifecycleId: id }
}

async function fileOnce($: Engine, given: LifecycleRecord, merged: MergeKind | undefined, driver?: RecordKey): Promise<LifecycleRecord | undefined> {
  if ((given.phase === 'pre' && merged === undefined) || given.pr === undefined) return given
  const rec = await withLifecycleId($, given)
  if (rec === undefined) return undefined
  const now = await $.clock.now()
  const { config: c } = await configFor($, rec.root, rec.base)
  const plan = planIssues(rec, now, c.issueSpec, merged, c.jiraProject !== undefined)
  if (plan.kind === 'none') return rec
  // A reset, a fresh lifecycle or a stop since this pass began ends it (gate G7-8, R8-2): checked before each issue and
  // after its gh calls, so nothing more is filed and no log line lands in another lifecycle's log.
  const isMoved = (latest: LifecycleRecord | undefined): boolean =>
    isMovedFrom(rec, latest) || (driver?.resumeTarget !== undefined && !matchesResume(driver.resumeTarget, latest))
  // A waiver given while a round runs leaves the deciding to that round (the waive command does not advance it): the pass files
  // nothing more and hands back the record with the waiver, which the caller decides, so the run never waits on no one.
  const isWaived = (latest: LifecycleRecord): boolean => latest.waivers.length !== rec.waivers.length
  const isSecretNow = (latest: LifecycleRecord, id: string): boolean => latest.findings.some(f => f.id === id && f.isSecurity === true)
  const ended = async (): Promise<LifecycleRecord | undefined> => {
    const latest = await loadRecord($, rec.root, rec.branch)
    return latest === undefined || isMoved(latest) ? undefined : latest
  }
  if (plan.kind === 'grant') {
    let isGone = false
    let text: string | undefined
    // Decided again under the lock: two passes at once never add more than GATE_ROUNDS between them.
    const saved = await updateRecord($, rec.root, rec.branch, latest => {
      // Decided afresh on each run: a pure change runs again after a stale commit (#29 Part B).
      text = undefined
      isGone = isMoved(latest)
      if (isGone || isWaived(latest)) return latest
      const grant = gateGrant(latest, now)
      if (grant === undefined) return latest
      const n = latest.grants.filter(one => one.by === 'gate').length + 1
      const late = lateBlockers(latest).map(one => one.id)
      text = `the gate added a round for ${late.join(', ')}, first raised after the allowance was spent (${n} of ${GATE_ROUNDS}): the PR's scope may be too wide`
      return { ...latest, grants: [...latest.grants, grant], log: [...(latest.log ?? []), { at: now, kind: 'check' as const, text }].slice(-LOG_CAP) }
    }, { isPure: true })
    if (isGone) return undefined
    if (text !== undefined) $.ui.toast(`pr-gate: ${text}.`)
    return saved ?? rec
  }
  // The filing runs in the step that ended the round, whose clock may be near the step timeout (a verify phase started long ago): it
  // gets a fresh one, so the ticker never stops it as that step (final review M3). Restamped before each issue, as each one is bounded.
  const restamp = async (): Promise<void> => {
    const live = await getRun($)
    if (live === null || live.status !== 'running' || live.root !== rec.root || live.branch !== rec.branch) return
    const at = await $.clock.now()
    await patch($, live.id, one => ({
      ...one,
      phaseStartedAt: at,
      activeMs: one.activeMs + (one.phase === 'collect' ? 0 : at - one.phaseStartedAt),
      activity: 'filing follow-up issues…',
    }))
  }
  // Each gh call is bounded: a hang ends as a failure, recorded on the finding, never a wait.
  const gh = async (args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    try {
      return await $.process.run(['gh', ...args], { cwd: rec.root, timeoutMs: 30_000 })
    } catch (e) {
      return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }
    }
  }
  // An action boundary before each gh write (Task 8): a session that lost the lease has stood down, and the pass ends there.
  const ghWrite = async (args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    if (!(await boundary($, driver ?? rec))) throw new StoodDown()
    return gh(args)
  }
  const failure = (got: { exitCode: number; stderr: string }): string => (got.stderr.trim() || `gh exited ${got.exitCode}`).slice(0, 200)
  // Each result is saved as soon as its gh call ends, with its log line (gate R9-1), so an issue GitHub has is never filed twice. Only
  // a reset or a fresh lifecycle stops that save: a stop or a waiver does not undo an issue already filed. Written only where the
  // follow-up is still the one filed for: a later answer that moved it is filed anew. A peak that rose while gh ran keeps the issue
  // GitHub has (wave 2b gate R6-2): its label is the old peak's, so the next pass labels it as a reused issue, never files another.
  const save = async (id: string, got: Filed, line: LogEntry | undefined): Promise<boolean> => {
    let isGone = false
    const next = await updateRecord($, rec.root, rec.branch, latest => {
      isGone = latest.phase === 'archived' || (latest.generation ?? 0) !== (rec.generation ?? 0)
      if (isGone) return latest
      const findings = latest.findings.map((f): Finding => {
        if (f.id !== id || got.was !== f.followUp) return f
        const attempt = got.fileAttempt === undefined ? {} : { fileAttempt: got.fileAttempt }
        if (got.issueError !== undefined) return got.peak !== filingPeak(f) ? f : { ...f, issueError: got.issueError, ...attempt }
        const owed = { isFilingOwed: got.isFilingOwed === true ? (true as const) : undefined, ...attempt }
        if (got.labelError !== undefined) {
          const label = { followUpLabel: undefined, followUpLabelError: got.labelError }
          return { ...f, followUp: got.followUp, ...label, issueError: undefined, isIssueSent: undefined, ...owed }
        }
        return { ...f, followUp: got.followUp, followUpLabel: got.peak, followUpLabelError: undefined, issueError: undefined, isIssueSent: undefined, ...owed }
      })
      return { ...latest, findings, log: line === undefined ? latest.log : [...(latest.log ?? []), line].slice(-LOG_CAP) }
    }, { isPure: true })
    return next !== undefined && !isGone
  }
  for (const item of plan.items) {
    const current = await loadRecord($, rec.root, rec.branch)
    if (current === undefined || isMoved(current)) return undefined
    if (isWaived(current)) return current
    await restamp()
    const label = `severity:${item.peak}`
    const base = { peak: item.peak, was: item.followUp, followUp: item.followUp }
    const repo = item.reuse?.repo ?? rec.slug
    // A new issue needs the record's repository: with none known, the filing fails where the agent sees it, never a silent wait.
    if (repo === undefined) {
      const got = { ...base, issueError: 'no GitHub repository is known for this branch (its remote is not on github.com)' }
      if (!(await save(item.id, got, { at: await $.clock.now(), kind: 'check', text: `${item.id}: could not file an issue: no repository known` }))) return undefined
      continue
    }
    // Made only when missing: an existing label's colour and description are the repository's (gate R7-7). Its failure is not
    // read: the labels GitHub returns, or the edit, are the check.
    await ghWrite(['label', 'create', label, '--repo', repo, '--color', LABEL_COLOURS[item.peak]])
    const after = await loadRecord($, rec.root, rec.branch)
    if (after === undefined || isMoved(after)) return undefined
    if (isWaived(after)) return after
    // A triage turn may mark the finding security while gh runs (wave 2b gate R4-7): its text never goes into a public issue, and the
    // next pass plans it as a Jira ticket instead.
    if (isSecretNow(after, item.id)) continue
    // The last POST's answer may have been lost after GitHub filed the issue (wave 2b gate R1-5): the repository's issues are read
    // first, and one with this exact title is taken, never filed twice. A failed read files nothing: the next pass reads again.
    const was = after.findings.find(one => one.id === item.id)
    // A record on the relay files through its filing ledger (#29 Part B, spec §7): the repository's issues are always read first for
    // the exact mark, then the claim decides. A record not on it, or a relay that is down, keeps the local path below as it was.
    const ledger: Ledgered =
      item.reuse !== undefined || was === undefined
        ? { kind: 'local', isOwed: false }
        : await ledgerOf($, rec, was, { repo, gh, title: item.title, label, stepTimeoutMs: c.stepTimeoutMs, isAdvancing: true, driver })
    // A fresh claim left with no POST stays claimed: one line names its key, so an admin knows a fileDelete is safe (spec §7). A
    // lifecycle that moved, or was reset or replaced, gets no line in another lifecycle's log (gate G7-8): the person is told in a toast.
    const left = async (why: string): Promise<void> => {
      if (ledger.kind !== 'post') return
      const text = `${item.id}: the filing claim ${ledger.key} was left with no issue filed (${why}): an admin's fileDelete on the relay is safe`
      if (why === MOVED_AWAY || why === REPLACED) $.ui.toast(`pr-gate: ${text}.`)
      else await logEvent($, rec.root, rec.branch, 'check', text)
    }
    if (ledger.kind !== 'local') {
      const latest = await loadRecord($, rec.root, rec.branch)
      if (latest === undefined || isMoved(latest)) {
        await left(MOVED_AWAY)
        return undefined
      }
      if (isWaived(latest)) {
        await left('a waiver came first')
        return latest
      }
      if (isSecretNow(latest, item.id)) {
        await left('the finding is security now')
        continue
      }
    }
    const isOwed = ledger.kind === 'local' ? ledger.isOwed : ledger.kind === 'found' && ledger.isOwed
    const isRetry = ledger.kind === 'local' && item.reuse === undefined && (was?.issueError !== undefined || was?.isIssueSent === true)
    const listed = isRetry ? await listIssues(gh, repo) : undefined
    if (isRetry) {
      // The list is a gh call too: the record is read afresh after it, before the POST or the label edit.
      const latest = await loadRecord($, rec.root, rec.branch)
      if (latest === undefined || isMoved(latest)) return undefined
      if (isWaived(latest)) return latest
      if (isSecretNow(latest, item.id)) continue
    }
    const found = ledger.kind === 'found' ? ledger.issue : listed?.issues === undefined ? undefined : issueFiledFor(listed.issues, filingMark(item.id, rec), item.titles)
    const advanced = ledger.kind !== 'local' && ledger.fileAttempt !== undefined ? { fileAttempt: ledger.fileAttempt } : {}
    let got: Filed
    let text: string | undefined
    if (item.reuse !== undefined) {
      const edit = await ghWrite(['issue', 'edit', String(item.reuse.number), '--repo', repo, '--add-label', label])
      const labelError = edit.exitCode === 0 ? undefined : failure(edit)
      got = { ...base, ...(labelError === undefined ? {} : { labelError }) }
      text = labelError === undefined ? `${item.id}: labelled ${repo}#${item.reuse.number} ${label}` : `${item.id}: could not label ${repo}#${item.reuse.number} ${label}`
    } else if (ledger.kind === 'held') {
      // No POST: another checkout's claim holds it, or a read failed. A stuck claim is logged once, as it first shows (spec §7).
      got = { ...base, issueError: ledger.issueError, ...advanced }
      text = was?.issueError === ledger.issueError ? undefined : ledger.text
    } else if (listed?.error !== undefined) {
      got = { ...base, issueError: `could not read the repository's issues to find one a lost answer filed: ${listed.error}`.slice(0, 200) }
      text = `${item.id}: could not read the issues of ${repo} before filing again`
    } else if (found !== undefined) {
      // Labelled as the R85 reuse path labels an issue, and retitled, where GitHub's list shows it at another peak.
      const edit = await relabelFound(ghWrite, repo, found, label, item.title)
      const labelError = edit === undefined || edit.exitCode === 0 ? undefined : failure(edit)
      got = { ...base, followUp: `#${found.number}`, ...(labelError === undefined ? {} : { labelError }), isFilingOwed: isOwed, ...advanced }
      const how = ledger.kind === 'found' ? `${ledger.how}${othersLine(repo, ledger.others)}` : 'filed by an answer gh lost'
      text = `${item.id}: found ${repo}#${found.number}, ${how}${labelError === undefined ? ` ${label}` : `; could not label it ${label}`}`
    } else {
      // Saved before the POST (wave 2b gate R1-10): a crash before its answer is saved leaves an issueError, so the next pass reads the
      // list first and never files the issue twice. The answer's save below replaces it.
      if (driver && !(await boundary($, driver))) throw new StoodDown()
      const sent = await markSent($, rec, item.id, 'issueError', ISSUE_SENT)
      // The claim is left on these exits too (final review, Task 9): its line is what tells an admin a fileDelete is safe.
      // An archived lifecycle is still this one, so its log keeps the line (final review N6); a replaced one gets a toast.
      if (sent === 'archived' || sent === 'replaced') {
        await left(sent === 'archived' ? ARCHIVED : REPLACED)
        return undefined
      }
      if (sent === 'secret') {
        await left('the finding is security now')
        continue
      }
      const post = await ghWrite(['api', '-X', 'POST', `repos/${repo}/issues`, '-f', `title=${item.title}`, '-f', `body=${item.body}`, '-f', `labels[]=${label}`])
      const filed = post.exitCode === 0 ? filedIssueOf(post.stdout) : undefined
      // The ledger is told before the answer's save (spec §7): a crash between them leaves the claim this checkout's, and its restart
      // finds the issue by its mark and finishes it. One that doesn't land is owed, and sent after the next call that does.
      if (filed !== undefined && ledger.kind === 'post') {
        const result = ledgerResult(repo, filed.number)
        await ledgerCall($, rec.root, rec.branch, { op: 'fileDone', key: ledger.key, result, secret: ledger.secret }, { isOwed: true })
      }
      if (filed === undefined) {
        const issueError = post.exitCode === 0 ? "GitHub did not give the new issue's number" : failure(post)
        got = { ...base, issueError, ...advanced }
        text = `${item.id}: could not file an issue in ${repo}`
      } else if (!filed.labels.includes(label)) {
        // Filed, but GitHub dropped the label (A7): the issue is kept, and the next pass labels it instead of filing another.
        const labelError = `GitHub filed #${filed.number} without its ${label} label (the account may lack push access to label it)`
        got = { ...base, followUp: `#${filed.number}`, labelError, isFilingOwed: isOwed, ...advanced }
        text = `${item.id}: filed ${repo}#${filed.number} without ${label}`
      } else {
        got = { ...base, followUp: `#${filed.number}`, isFilingOwed: isOwed, ...advanced }
        text = `${item.id}: filed ${repo}#${filed.number} ${label}`
      }
    }
    const line = text === undefined ? undefined : { at: await $.clock.now(), kind: 'check' as const, text: text.slice(0, 300) }
    if (!(await save(item.id, got, line))) return undefined
  }
  // Each security finding the review left for the person, or every one still holding at a merge, gets its Jira ticket where the base
  // sets jiraProject (spec §5.13.7). The ticket tracks it and never settles it. A failure keeps acli's words on the finding and the
  // next pass retries: never a GitHub issue in its place, never a stop. The person is told once per lifecycle to log acli in.
  const project = c.jiraProject ?? ''
  for (const t of project === '' ? [] : (plan.tickets ?? [])) {
    const current = await loadRecord($, rec.root, rec.branch)
    if (current === undefined || isMoved(current)) return undefined
    if (isWaived(current)) return current
    await restamp()
    // Saved before acli files it (wave 2b gate R1-10): a crash before the answer is saved makes the next pass search Jira first.
    if ((await markSent($, rec, t.id, 'jiraError', TICKET_SENT, t.title.slice(0, SUMMARY_MAX))) !== 'sent') return undefined
    // An action boundary before acli files (Task 8 review): a security-only pass crosses one too.
    if (!(await boundary($, driver ?? rec))) throw new StoodDown()
    const got = await fileTicket($, rec.root, project, t, rec.pr, rec.slug, driver)
    const said =
      got.error === undefined
        ? `${t.id}: ${got.isFound ? `found Jira ${got.key}, filed by an answer acli lost` : `filed Jira ${got.key}`} (security, severity-${t.peak})`
        : `${t.id}: could not file its Jira ticket in ${project}: ${got.error}`
    let text = said
    const at = await $.clock.now()
    let isGone = false
    let isFirstFailure = false
    // Saved as soon as acli answers, so a ticket Jira has is never filed twice; a ticket another pass saved meanwhile is kept.
    const next = await updateRecord($, rec.root, rec.branch, latest => {
      // Decided afresh on each run: a pure change runs again after a stale commit (#29 Part B).
      text = said
      isGone = latest.phase === 'archived' || (latest.generation ?? 0) !== (rec.generation ?? 0)
      if (isGone) return latest
      const findings = latest.findings.map((f): Finding => {
        if (f.id !== t.id) return f
        if (f.jiraTicket !== undefined) {
          // Another pass saved a ticket first: this one's ticket is kept out of the record, and logged as a possible duplicate.
          if (got.error === undefined && got.key !== f.jiraTicket) text = `${t.id}: filed Jira ${got.key}, but ${f.jiraTicket} was already saved; ${got.key} may be a duplicate`
          return f
        }
        return got.error === undefined ? { ...f, jiraTicket: got.key, jiraError: undefined, jiraSummaries: undefined } : { ...f, jiraError: got.error }
      })
      isFirstFailure = got.error !== undefined && latest.isJiraLoginSaid !== true
      const log = [...(latest.log ?? []), { at, kind: 'check' as const, text: text.slice(0, 300) }].slice(-LOG_CAP)
      return { ...latest, findings, log, ...(isFirstFailure ? { isJiraLoginSaid: true } : {}) }
    }, { isPure: true })
    if (next === undefined || isGone) return undefined
    if (isFirstFailure) {
      $.ui.toast(
        `pr-gate: could not file the Jira ticket of security finding ${t.id} (${got.error ?? ''}). ${jiraAdvice(got.error ?? '')}The gate retries on its next pass.`.slice(0, 280),
      )
    }
  }
  // A stop while gh ran: what was filed is saved, and the caller decides nothing for this pass (gate G7-8, R8-2). Otherwise the
  // caller decides on the record as it is now, with any waiver given meanwhile.
  return ended()
}

/** The label names in GitHub's `labels` field of an issue: the names of its label objects, anything else left out. */
const labelNamesOf = (labels: unknown): string[] =>
  Array.isArray(labels)
    ? labels.flatMap(one => {
        const name = typeof one === 'object' && one !== null ? (one as { name?: unknown }).name : undefined
        return typeof name === 'string' ? [name] : []
      })
    : []

/** The number and label names in GitHub's answer to an issue POST; undefined when it gave no number. */
const filedIssueOf = (stdout: string): { number: number; labels: string[] } | undefined => {
  try {
    const said = JSON.parse(stdout) as { number?: unknown; labels?: unknown }
    const n = said.number
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) return undefined
    return { number: n, labels: labelNamesOf(said.labels) }
  } catch {
    return undefined
  }
}

/**
 * The repository's open issues, newest first, as GitHub's REST list gives them (wave 2b gate R1-5): every page of 100, read until
 * one is short (gate R2-2, R2-6), pull requests left out. An issue a lost answer filed is open; a closed one of the same title is
 * older work, perhaps of a reset lifecycle, and never taken. The list reads its own writes; the search API does not, so it is never
 * used for this. `error`: gh's words when it failed, or the page bound when the list is longer: an incomplete list never authorizes
 * a second POST.
 */
async function listIssues(
  gh: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  repo: string,
): Promise<{ issues: ListedIssue[]; error?: undefined } | { issues?: undefined; error: string }> {
  const issues: ListedIssue[] = []
  for (let page = 1; page <= ISSUE_PAGES; page += 1) {
    const got = await gh(['api', `repos/${repo}/issues?state=open&per_page=100&sort=created&direction=desc${page === 1 ? '' : `&page=${page}`}`])
    if (got.exitCode !== 0) return { error: (got.stderr.trim() || `gh exited ${got.exitCode}`).slice(0, 200) }
    let said: unknown
    try {
      said = JSON.parse(got.stdout)
    } catch {
      return { error: 'gh did not answer with a list of issues' }
    }
    if (!Array.isArray(said)) return { error: 'gh did not answer with a list of issues' }
    for (const one of said) {
      if (typeof one !== 'object' || one === null) continue
      const it = one as { number?: unknown; title?: unknown; body?: unknown; state?: unknown; labels?: unknown; pull_request?: unknown }
      if (it.pull_request !== undefined || it.state !== 'open' || typeof it.number !== 'number' || typeof it.title !== 'string') continue
      issues.push({ number: it.number, title: it.title, body: typeof it.body === 'string' ? it.body : '', labels: labelNamesOf(it.labels) })
    }
    if (said.length < 100) return { issues }
  }
  return { error: `the repository has more than ${ISSUE_PAGES * 100} open issues and pull requests to read` }
}

/** An open issue as `listIssues` reads it. */
type ListedIssue = { number: number; title: string; body: string; labels: string[] }

/**
 * The open issue an earlier attempt filed for a finding, by its filing mark, or, for one whose body has no mark at all (filed before
 * marks), by its title at any peak (PR #28 review): the peak may have risen since the POST whose answer was lost. An issue with
 * another mark, of an earlier lifecycle's finding of the same id, is never taken (PR #28 review, lifecycle.ts:828).
 */
const issueFiledFor = (issues: readonly ListedIssue[], mark: string, titles: readonly string[]): ListedIssue | undefined =>
  issues.find(one => one.body.includes(mark)) ?? issues.find(one => !one.body.includes(FILING_MARK) && titles.includes(one.title))

/**
 * Brings an issue a lost answer filed up to the finding's current peak: its label, with any other `severity:` label the gate put
 * there taken off, and its title. Undefined when GitHub's list shows it as it should be, so nothing is sent.
 */
async function relabelFound(
  gh: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  repo: string,
  found: ListedIssue,
  label: string,
  title: string,
): Promise<{ exitCode: number; stdout: string; stderr: string } | undefined> {
  const stale = found.labels.filter(one => one.startsWith('severity:') && one !== label)
  if (found.labels.includes(label) && stale.length === 0 && found.title === title) return undefined
  return gh([
    'issue', 'edit', String(found.number), '--repo', repo, '--add-label', label,
    ...(stale.length === 0 ? [] : ['--remove-label', stale.join(',')]),
    ...(found.title === title ? [] : ['--title', title]),
  ])
}

/** The most pages of 100 `listIssues` reads before it fails rather than miss an issue a lost answer filed. */
const ISSUE_PAGES = 10

/** A bounded gh call as the filing pass and the merge check make it. */
type Gh = (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>

/** A finding's key in the relay's filing ledger (spec §7): `<lifecycleId>:<id>:<attempt>`, the attempt starting at 1. */
const ledgerKey = (rec: WithId, f: Pick<Finding, 'id' | 'fileAttempt'>): string => `${rec.lifecycleId}:${f.id}:${(f.fileAttempt ?? 0) + 1}`

/** An issue as the ledger records it: built the same way every time, so a retry's `fileDone` matches the first byte for byte. */
const ledgerResult = (repo: string, n: number): { number: number; url: string } => ({ number: n, url: `https://github.com/${repo}/issues/${n}` })

/** What a finding's issueError says while another checkout's claim on its filing holds and no issue carries its mark (spec §7). */
const MOVED_AWAY = 'the lifecycle moved'
const REPLACED = 'the lifecycle was reset or replaced'
const ARCHIVED = 'the lifecycle was archived'
const CLAIM_PENDING = "another checkout claimed this finding's filing on the relay and has not finished it: nothing is filed here; the next pass reads the claim again"
const CLAIM_STUCK = "another checkout's claim on this finding's filing is stuck (older than the step timeout, and no issue carries its mark): it waits for an admin's fileDelete on the relay"

/**
 * What the relay's filing ledger says of one finding's filing (#29 Part B, spec §7), after the repository's open issues are read
 * for its exact mark (`listIssues`, which reads its own writes):
 * - `local`: the record is not on the relay, or no filing secret could be kept: the local path, as it was. `isOwed`: the relay is
 *   down, so the issue the local path files is owed to the ledger (section 8);
 * - `post`: this checkout's claim, fresh or its own after a lost answer, and no marked issue: POST, then `fileDone`;
 * - `found`: the issue to use, the ledger's own result or the lowest-numbered marked issue (`others`: the rest, which a fallback
 *   filed twice, for the person to close; never closed here). `isOwed`: the ledger doesn't have it yet (another checkout's young
 *   claim, or an adoption the relay would not take);
 * - `held`: no POST: a read that failed, or another checkout's claim with no marked issue (stuck once older than the step timeout).
 * Another checkout's claim older than the step timeout, with a marked issue, is adopted with `fileAdopt` by this session as the
 * lease's holder, after its boundary; a session that doesn't hold the lease is refused (423) and uses the issue locally. `saved`:
 * the issue the record already names (a fallback's), finished in the ledger by this checkout's own claim when no open issue
 * carries the mark. `exclude`: the closed issue a merge check files anew for.
 */
type Ledgered = (
  | { kind: 'local'; isOwed: boolean }
  | { kind: 'post'; key: string; secret: string }
  | { kind: 'found'; issue: ListedIssue; others: number[]; isOwed: boolean; how: string }
  | { kind: 'held'; issueError: string; text: string }
) & { fileAttempt?: number }

/**
 * The relay's own stale age for a filing claim (relay `FILING_STALE_MS`, 30 minutes): `fileAdopt` is refused (409) before it. A
 * claim shows as stuck after the step timeout, but is adopted only once both have passed.
 */
const ADOPT_STALE_MS = 30 * 60_000

async function ledgerOf(
  $: Engine,
  rec: WithId,
  f: Finding,
  at: {
    repo: string; gh: Gh; title: string; label: string; stepTimeoutMs: number; saved?: number; exclude?: number; isAdvancing?: boolean; driver?: RecordKey
  },
): Promise<Ledgered> {
  // A record not on the relay keeps the local path, and no filing secret is made for it.
  if ((await loadRecord($, rec.root, rec.branch))?.relayRev === undefined) return { kind: 'local', isOwed: false }
  const secret = await filingSecret($, rec.root, rec.lifecycleId)
  if (secret === undefined) return { kind: 'local', isOwed: false }
  const key = ledgerKey(rec, f)
  if (at.driver && !(await boundary($, at.driver))) throw new StoodDown()
  const claim = await ledgerCall($, rec.root, rec.branch, { op: 'fileClaim', key, secret })
  if (claim === undefined) return { kind: 'local', isOwed: false }
  if ('down' in claim) return { kind: 'local', isOwed: true }
  if (!('status' in claim) || claim.status !== 200) {
    const status = 'status' in claim ? claim.status : 0
    return { kind: 'held', issueError: `the relay would not take this finding's filing claim (HTTP ${status}); the next pass claims it again`, text: `${f.id}: the relay would not take the filing claim ${key} (HTTP ${status})` }
  }
  const filing = (claim.json.filing ?? {}) as { state?: unknown; at?: unknown; result?: unknown }
  const isMine = claim.json.isMine === true
  const listed = await listIssues(at.gh, at.repo)
  if (listed.error !== undefined) {
    return {
      kind: 'held',
      issueError: `could not read the repository's issues to find one already filed: ${listed.error}`.slice(0, 200),
      text: `${f.id}: could not read the issues of ${at.repo} before filing`,
    }
  }
  const mark = filingMark(f.id, rec)
  const marked = listed.issues.filter(one => one.body.includes(mark) && one.number !== at.exclude).sort((a, b) => a.number - b.number)
  const listedAs = (n: number): ListedIssue => listed.issues.find(one => one.number === n) ?? { number: n, title: at.title, body: '', labels: [at.label] }
  const result = filing.result as { number?: unknown } | undefined
  if (filing.state === 'done' && typeof result?.number === 'number') {
    const n = result.number
    // The issue a finding already names is never advanced past (final review N4): an owed finding settles on its own done issue.
    if (at.isAdvancing === true && at.saved !== n && !listed.issues.some(one => one.number === n)) {
      // The ledger's issue is closed and the finding holds again before a merge (its follow-up no longer names an issue): the next
      // attempt is filed, as the merge check files it, never the closed issue adopted again.
      const fileAttempt = (f.fileAttempt ?? 0) + 1
      // A deeper closed attempt advances again: its count wins over this one (PR #54 G1-4).
      const next = await ledgerOf($, rec, { ...f, fileAttempt }, { ...at, exclude: n })
      return { ...next, fileAttempt: next.fileAttempt ?? fileAttempt }
    }
    return { kind: 'found', issue: listedAs(n), others: marked.map(one => one.number).filter(one => one !== n), isOwed: false, how: 'the filing ledger has it' }
  }
  const found = marked[0] ?? (isMine && at.saved !== undefined ? listedAs(at.saved) : undefined)
  const others = marked.map(one => one.number).filter(one => one !== found?.number)
  if (isMine) {
    if (found === undefined) return { kind: 'post', key, secret }
    // The claim is this checkout's (a restart after its POST): finished with its own filing secret. One that doesn't land is owed.
    await ledgerCall($, rec.root, rec.branch, { op: 'fileDone', key, result: ledgerResult(at.repo, found.number), secret }, { isOwed: true })
    return { kind: 'found', issue: found, others, isOwed: false, how: 'its mark found, and the filing ledger told' }
  }
  const age = claimAgeMs(filing, await $.clock.now())
  const isStale = age >= at.stepTimeoutMs
  if (found === undefined) {
    // Never claimed afresh: its POST may already be on its way. The driver adopts it once a marked issue shows, or an admin deletes it.
    return isStale
      ? { kind: 'held', issueError: CLAIM_STUCK, text: `${f.id}: the filing claim ${key} is stuck: another checkout claimed it over ${Math.round(at.stepTimeoutMs / 60_000)} minutes ago and no issue carries its mark; it waits for an admin's fileDelete` }
      : { kind: 'held', issueError: CLAIM_PENDING, text: `${f.id}: another checkout is filing it (claim ${key}); nothing filed here` }
  }
  // Adopted only once the relay's own stale age has passed too: before it, `fileAdopt` is refused and the issue is used locally.
  if (age < Math.max(at.stepTimeoutMs, ADOPT_STALE_MS)) return { kind: 'found', issue: found, others, isOwed: true, how: "another checkout's claim, still young, is left to it" }
  // A stale claim whose issue the search found: adopted by the lease's holder, at an action boundary (PR #51 review G1-2).
  if (!(await boundary($, at.driver ?? rec))) throw new StoodDown()
  const lease = await leaseSecret($)
  const adopt = lease === undefined ? undefined : await ledgerCall($, rec.root, rec.branch, { op: 'fileAdopt', key, result: ledgerResult(at.repo, found.number), secret: lease })
  const isAdopted = adopt !== undefined && 'status' in adopt && adopt.status === 200
  return { kind: 'found', issue: found, others, isOwed: !isAdopted, how: isAdopted ? "a stale claim's issue, adopted in the filing ledger" : "a stale claim's issue; the relay did not take its adoption" }
}

/** The log words for marked issues a fallback filed twice (spec §8): named for the person to close, never closed by the gate. */
const othersLine = (repo: string, others: readonly number[]): string =>
  others.length === 0 ? '' : `; ${others.map(n => `${repo}#${n}`).join(', ')} carr${others.length === 1 ? 'ies' : 'y'} the same filing mark: close by hand`

/**
 * Settles the filing ledger for each finding whose issue it still lacks (`isFilingOwed`): filed while the relay was down, or the
 * marked issue of another checkout's young claim (spec §7, §8). Runs before a filing pass and a merge check. The lowest-numbered
 * marked issue is the one kept, and the record moves to it; the others are logged for the person to close. A relay still down, or
 * a claim still young, leaves the finding owed. Undefined when the lifecycle was reset or replaced meanwhile.
 */
async function settleOwed($: Engine, given: LifecycleRecord, driver?: RecordKey): Promise<LifecycleRecord | undefined> {
  const owed = given.findings.filter(f => f.isFilingOwed === true && f.isSecurity !== true && f.followUp !== undefined)
  if (owed.length === 0 || given.slug === undefined) return given
  const rec = await withLifecycleId($, given)
  if (rec === undefined) return undefined
  const repo = given.slug
  const { config: c } = await configFor($, rec.root, rec.base)
  const gh: Gh = async args => {
    try {
      return await $.process.run(['gh', ...args], { cwd: rec.root, timeoutMs: 30_000 })
    } catch (e) {
      return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }
    }
  }
  const ghWrite: Gh = async args => {
    if (!(await boundary($, driver ?? rec))) throw new StoodDown()
    return gh(args)
  }
  for (const f of owed) {
    const peak = filingPeak(f)
    const label = `severity:${peak}`
    const title = issueTitle(f, rec, c.issueSpec)
    const saved = issueOf(f.followUp, repo)
    const mine = saved?.repo === repo ? { saved: saved.number } : {}
    // A refile made while the relay was down, after the ledger's issue closed (final review I2): the done attempt's issue is no longer
    // open, so the next attempt is claimed and finished with the refile's marked issue, never the closed one taken back.
    const ledger = await ledgerOf($, rec, f, { repo, gh, title, label, stepTimeoutMs: c.stepTimeoutMs, ...mine, isAdvancing: true, driver })
    if (ledger.kind !== 'found') continue
    const advanced = ledger.fileAttempt !== undefined ? { fileAttempt: ledger.fileAttempt } : {}
    const n = ledger.issue.number
    const isMoving = saved?.repo !== repo || saved.number !== n
    const edit = isMoving ? await relabelFound(ghWrite, repo, ledger.issue, label, title) : undefined
    const labelError = edit === undefined || edit.exitCode === 0 ? undefined : (edit.stderr.trim() || `gh exited ${edit.exitCode}`).slice(0, 200)
    const at = await $.clock.now()
    const text = `${f.id}: ${isMoving ? `moved from ${f.followUp ?? ''} to ${repo}#${n}` : `${repo}#${n}`} (${ledger.how})${othersLine(repo, ledger.others)}`
    let isGone = false
    await updateRecord($, rec.root, rec.branch, latest => {
      isGone = isMovedFrom(rec, latest)
      if (isGone) return latest
      const findings = latest.findings.map((one): Finding => {
        // A follow-up changed since it was read is someone else's, and kept.
        if (one.id !== f.id || one.followUp !== f.followUp) return one
        const moved: Partial<Finding> = !isMoving
          ? {}
          : labelError === undefined
            ? { followUp: `#${n}`, followUpLabel: peak, followUpLabelError: undefined }
            : { followUp: `#${n}`, followUpLabel: undefined, followUpLabelError: labelError }
        return { ...one, ...moved, ...advanced, isFilingOwed: ledger.isOwed ? true : undefined }
      })
      return { ...latest, findings, log: [...(latest.log ?? []), { at, kind: 'check' as const, text: text.slice(0, 300) }].slice(-LOG_CAP) }
    }, { isPure: true })
    if (isGone) return undefined
  }
  const latest = await loadRecord($, rec.root, rec.branch)
  return latest === undefined || isMovedFrom(rec, latest) ? undefined : latest
}

/**
 * What the post-merge check found (spec §5.12): each finding whose issue it could not confirm, with gh's words (`failed`), the log
 * lines, the findings with any issue filed again (`touched` names them). `moved`: the lifecycle was reset or replaced while gh ran,
 * and the caller writes, says and archives nothing (A6).
 */
export type MergeCheck = { moved: true } | { moved?: undefined; failed: string[]; lines: LogEntry[]; findings: Finding[]; touched: string[] }

/**
 * After a merge (spec §5.12, decision M3): each finding settled by its issue still has an open issue. A closed one is reopened with a
 * comment; a missing one, or one gh cannot reopen, is filed again with its title and body. An issue filed again whose answer lacks
 * its label keeps its number and holds as a failed label (A7); the next check labels it, never files another. Before each GitHub
 * change, and after the last read, the record is read afresh: one reset or replaced since ends the check with `moved` (A6).
 * Never through a PR-create command line (spec §5.9).
 */
export async function checkIssuesAfterMerge($: Engine, given: LifecycleRecord, driver?: RecordKey): Promise<MergeCheck> {
  try {
    const ready = await settleOwed($, given, driver)
    return ready === undefined ? { moved: true } : await checkOnce($, ready, driver)
  } catch (error) {
    // A boundary this session lost (Task 8): it stood down, and the caller writes, says and archives nothing, as for a move.
    if (error instanceof StoodDown || isKeptBy(error) || (await isStoodDownBy($, given, error))) return { moved: true }
    throw error
  }
}

async function checkOnce($: Engine, given: LifecycleRecord, driver?: RecordKey): Promise<MergeCheck> {
  const rec = await withLifecycleId($, given)
  if (rec === undefined) return { moved: true }
  const failed: string[] = []
  const lines: LogEntry[] = []
  const touched = new Map<string, Finding>()
  const waived = waivedIds(rec)
  // After a merge outside the gate (spec §5.13.1), a finding still holding that names an issue is checked here too, never filed
  // anew: its issue may be the agent's (R85), or one whose label GitHub dropped, and it may be gone. The same holds for a merge under
  // a post waiver; on the gate's own merge with nothing waived, none holds.
  const held = new Set(mergeHolds(rec).filter(f => f.isSecurity !== true && isFollowUpRef(f.followUp)).map(f => f.id))
  // A finding settled by its issue, or one whose issue this check filed again without its label (A7): that issue gets the label.
  const isLabelOwed = (f: Finding): boolean =>
    !waived.has(f.id) &&
    isFollowUpRef(f.followUp) &&
    ((isFileable(f) && f.followUpLabelError !== undefined) || (held.has(f.id) && f.followUpLabel !== filingPeak(f)))
  const targets = rec.findings.filter(f => isSettledByIssue(f) || isLabelOwed(f) || held.has(f.id))
  // Each Jira ticket that tracks a security finding still holding (spec §5.13.7) is read too.
  const tickets = mergeHolds(rec).filter(f => f.isSecurity === true && f.jiraTicket !== undefined)
  if (targets.length === 0 && tickets.length === 0) return { failed, lines, findings: rec.findings, touched: [] }
  const { config: c } = await configFor($, rec.root, rec.base)
  // Each gh call is bounded: a hang ends as a failure, with gh's words, never a wait.
  const gh = async (args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    try {
      return await $.process.run(['gh', ...args], { cwd: rec.root, timeoutMs: 30_000 })
    } catch (e) {
      return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }
    }
  }
  // An action boundary before each gh write (Task 8): a session that lost the lease has stood down, and the pass ends there.
  const ghWrite = async (args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    if (!(await boundary($, driver ?? rec))) throw new StoodDown()
    return gh(args)
  }
  const words = (got: { exitCode: number; stderr: string }): string => (got.stderr.trim() || `gh exited ${got.exitCode}`).slice(0, 200)
  const log = async (text: string): Promise<void> => {
    lines.push({ at: await $.clock.now(), kind: 'check', text: text.slice(0, 300) })
  }
  const isMoved = async (): Promise<boolean> => isMovedFrom(rec, await loadRecord($, rec.root, rec.branch))
  // A refiled finding's issue fields, written under the lock at once (wave 2b gate R1-6) and kept in `touched` for the close, which
  // writes them again. True when the record moved meanwhile (A6): nothing is written, and the check ends with `moved`. With
  // `isPublic` (the mark before a public POST), a finding marked security since the check began is not written and sets `isSecret`,
  // decided under the lock as markSent decides it (wave 2b gate R5-1): the caller POSTs nothing.
  let isSecret = false
  const keep = async (next: Finding, isPublic = false): Promise<boolean> => {
    let isGone = false
    let isChanged = false
    isSecret = false
    const was = rec.findings.find(one => one.id === next.id)?.followUp
    const saved = await updateRecord($, rec.root, rec.branch, latest => {
      isGone = isMovedFrom(rec, latest)
      if (isGone) return latest
      isSecret = isPublic && latest.findings.some(f => f.id === next.id && f.isSecurity === true)
      if (isSecret) return latest
      // A follow-up someone changed while gh ran is kept, never overwritten (wave 2b gate R4-9): the close's late guard holds it.
      isChanged = latest.findings.some(f => f.id === next.id && f.followUp !== was && f.followUp !== next.followUp)
      if (isChanged) return latest
      const findings = latest.findings.map((f): Finding => f.id !== next.id ? f : {
        ...f, followUp: next.followUp, followUpLabel: next.followUpLabel, followUpLabelError: next.followUpLabelError, issueError: next.issueError,
        isIssueSent: next.isIssueSent, fileAttempt: next.fileAttempt, isFilingOwed: next.isFilingOwed,
        jiraTicket: next.jiraTicket, jiraError: next.jiraError, jiraSummaries: next.jiraSummaries,
      })
      return { ...latest, findings }
    }, { isPure: true })
    if (saved === undefined) isGone = true
    if (!isGone && !isChanged && !isSecret) touched.set(next.id, next)
    return isGone
  }
  for (const f of targets) {
    const peak = filingPeak(f)
    const label = `severity:${peak}`
    const ref = issueOf(f.followUp, rec.slug)
    if (ref === undefined) {
      // A shorthand follow-up (#123) with no repository on the record: a failed check, never a silent skip into the archive (wave 2b
      // gate R5-2), as the refile below fails with no repository: the record blocks with this reason, and resume checks again.
      failed.push(`${f.id} (could not check ${f.followUp ?? 'its issue'}: no GitHub repository is known for it)`)
      await log(`${f.id}: could not check ${f.followUp ?? 'its issue'} after the merge: no repository is known for it`)
      continue
    }
    const where = `${ref.repo}#${ref.number}`
    const view = await gh(['issue', 'view', String(ref.number), '--repo', ref.repo, '--json', 'state'])
    let state: unknown
    try {
      state = view.exitCode === 0 ? (JSON.parse(view.stdout) as { state?: unknown } | null)?.state : undefined
    } catch {
      state = undefined
    }
    // Filed again only when GitHub says the issue does not exist (deleted, or moved away). Any other failed read (a 502, a rate
    // limit, a timeout, a repository gh cannot see) is a failed check: the record is not archived, and resume reads it again.
    const isGone = view.exitCode !== 0 && /Could not resolve to an issue or pull request/i.test(view.stderr)
    if (state !== 'OPEN' && state !== 'CLOSED' && !isGone) {
      failed.push(`${f.id} (could not read ${where}: ${view.exitCode === 0 ? `gh read its state as ${String(state)}` : words(view)})`)
      await log(`${f.id}: could not read ${where} after the merge`)
      continue
    }
    // An issueError left by an earlier failed refile is stale once the issue is open: it goes, so the archive shows no failure.
    const cleared = (): void => {
      if (f.issueError !== undefined) touched.set(f.id, { ...f, issueError: undefined })
    }
    if (state === 'OPEN' && !isLabelOwed(f)) {
      cleared()
      await log(`${f.id}: ${where} open after the merge`)
      continue
    }
    if (await isMoved()) return { moved: true }
    let why = view.exitCode === 0 ? `gh read the issue's state as ${String(state)}` : words(view)
    let isOpen = state === 'OPEN'
    if (state === 'CLOSED') {
      const comment = `Reopened by pr-gate: PR #${rec.pr ?? '?'} merged without fixing ${f.id}. It stays open as the follow-up.`
      const reopen = await ghWrite(['issue', 'reopen', String(ref.number), '--repo', ref.repo, '--comment', comment])
      if (reopen.exitCode === 0) {
        await log(`${f.id}: reopened ${where} after the merge`)
        isOpen = true
      } else {
        why = words(reopen)
        // A failed answer may come after GitHub reopened it (a 502, a timeout: wave 2b gate R6-4): the state is read again, and only
        // an issue GitHub still shows closed is filed again. A failed read is a failed check: resume reads it again, nothing is filed.
        if (await isMoved()) return { moved: true }
        const again = await gh(['issue', 'view', String(ref.number), '--repo', ref.repo, '--json', 'state'])
        let now: unknown
        try {
          now = again.exitCode === 0 ? (JSON.parse(again.stdout) as { state?: unknown } | null)?.state : undefined
        } catch {
          now = undefined
        }
        if (now === 'OPEN') {
          await log(`${f.id}: reopened ${where} after the merge (gh lost the answer)`)
          isOpen = true
        } else if (now !== 'CLOSED') {
          failed.push(`${f.id} (could not reopen ${where}: ${why}; could not read it again: ${again.exitCode === 0 ? `gh read its state as ${String(now)}` : words(again)})`)
          await log(`${f.id}: could not confirm ${where} after the merge`)
          continue
        }
      }
      if (await isMoved()) return { moved: true }
    }
    if (isOpen && !isLabelOwed(f)) {
      cleared()
      continue
    }
    if (isOpen) {
      // Filed again by an earlier check without its label (A7): labelled now, as the filing pass labels an issue it reuses.
      await ghWrite(['label', 'create', label, '--repo', ref.repo, '--color', LABEL_COLOURS[peak]])
      if (await isMoved()) return { moved: true }
      const edit = await ghWrite(['issue', 'edit', String(ref.number), '--repo', ref.repo, '--add-label', label])
      if (edit.exitCode === 0) {
        touched.set(f.id, { ...f, followUpLabel: peak, followUpLabelError: undefined, issueError: undefined })
        await log(`${f.id}: labelled ${where} ${label} after the merge`)
        continue
      }
      touched.set(f.id, { ...f, followUpLabelError: words(edit) })
      failed.push(`${f.id} (label-failed: could not label ${where} ${label}: ${words(edit)})`)
      await log(`${f.id}: could not label ${where} ${label} after the merge`)
      continue
    }
    // Gone, or not reopened: filed again in this repository, labelled as before.
    if (rec.slug === undefined) {
      failed.push(`${f.id} (${why}; filing it again: no GitHub repository is known for this branch)`)
      await log(`${f.id}: could not confirm ${where} after the merge`)
      continue
    }
    await ghWrite(['label', 'create', label, '--repo', rec.slug, '--color', LABEL_COLOURS[peak]])
    if (await isMoved()) return { moved: true }
    const was = state === 'CLOSED' ? 'could not be reopened' : 'is gone'
    const title = issueTitle(f, rec, c.issueSpec)
    // On the relay, a finding filed anew after its issue closed is a new attempt in the filing ledger (spec §7): its key advances,
    // saved with the mark before the POST. A retry after a lost answer or a held claim (an issueError, a sent mark) keeps its key.
    const isRetry = f.issueError !== undefined || f.isIssueSent === true
    const ahead: Finding = isRetry ? f : { ...f, fileAttempt: (f.fileAttempt ?? 0) + 1 }
    const exclude = ref.repo === rec.slug ? { exclude: ref.number } : {}
    const ledger = await ledgerOf($, rec, ahead, { repo: rec.slug, gh, title, label, stepTimeoutMs: c.stepTimeoutMs, ...exclude, driver })
    if (ledger.kind !== 'local' && (await isMoved())) return { moved: true }
    // The finding as this refile writes it: with the advanced attempt only where the ledger is used.
    const g: Finding = ledger.kind === 'local' ? f : ahead
    const isOwed = ledger.kind === 'local' ? ledger.isOwed : ledger.kind === 'found' && ledger.isOwed
    const owed = isOwed ? { isFilingOwed: true as const } : { isFilingOwed: undefined }
    if (ledger.kind === 'held') {
      if (await keep({ ...g, issueError: ledger.issueError })) return { moved: true }
      failed.push(`${f.id} (${why}; filing it again: ${ledger.issueError})`)
      await log(ledger.text)
      continue
    }
    // The last refile's answer may have been lost after GitHub filed the issue (wave 2b gate R1-5): the repository's issues are read
    // first, and one with this exact title, other than the issue it replaces, is taken. A failed read files nothing this time.
    const listed = ledger.kind !== 'local' || !isRetry ? undefined : await listIssues(gh, rec.slug)
    if (listed !== undefined && (await isMoved())) return { moved: true }
    const others = (listed?.issues ?? []).filter(one => !(ref.repo === rec.slug && one.number === ref.number))
    const titles = titlesAtAnyPeak(f, one => issueTitle(one, rec, c.issueSpec))
    const found = ledger.kind === 'found' ? ledger.issue : listed?.issues === undefined ? undefined : issueFiledFor(others, filingMark(f.id, rec), titles)
    const how = ledger.kind === 'found' ? `${ledger.how}${othersLine(rec.slug, ledger.others)}` : 'filed by an answer gh lost'
    if (listed?.error !== undefined) {
      const issueError = `could not read the repository's issues to find one a lost answer filed: ${listed.error}`.slice(0, 200)
      if (await keep({ ...f, issueError })) return { moved: true }
      failed.push(`${f.id} (${why}; filing it again: ${issueError})`)
      await log(`${f.id}: could not confirm ${where} after the merge`)
      continue
    }
    if (found !== undefined) {
      // Labelled as the R85 reuse path labels an issue, and retitled, where GitHub's list shows it at another peak.
      const edit = await relabelFound(ghWrite, rec.slug, found, label, title)
      if (edit === undefined || edit.exitCode === 0) {
        const settled = { ...g, followUp: `#${found.number}`, followUpLabel: peak, followUpLabelError: undefined, issueError: undefined, isIssueSent: undefined, ...owed }
        if (await keep(settled)) return { moved: true }
        await log(`${f.id}: ${where} ${was}; found ${rec.slug}#${found.number} ${label}, ${how}`)
        continue
      }
      const unlabelled = { ...g, followUp: `#${found.number}`, followUpLabel: undefined, followUpLabelError: words(edit), issueError: undefined, isIssueSent: undefined, ...owed }
      if (await keep(unlabelled)) return { moved: true }
      failed.push(`${f.id} (label-failed: could not label ${rec.slug}#${found.number} ${label}: ${words(edit)})`)
      await log(`${f.id}: ${where} ${was}; found ${rec.slug}#${found.number}, ${how}; could not label it ${label}`)
      continue
    }
    const body = githubBody(f, rec)
    // Saved before the POST (wave 2b gate R1-10): a crash before its answer is saved makes the next check read the list first.
    const sent: Finding = { ...g, issueError: f.issueError ?? ISSUE_SENT, isIssueSent: true }
    if (await keep(sent, true)) return { moved: true }
    if (isSecret) {
      // Marked security while gh ran (wave 2b gate R5-1, R5-3): no public issue; a failed check, so the record is not archived.
      failed.push(`${f.id} (marked security while the merge was checked: no public issue is filed for it)`)
      await log(`${f.id}: ${where} ${was}; not filed again: it is now marked security`)
      continue
    }
    const post = await ghWrite(['api', '-X', 'POST', `repos/${rec.slug}/issues`, '-f', `title=${title}`, '-f', `body=${body}`, '-f', `labels[]=${label}`])
    const filed = post.exitCode === 0 ? filedIssueOf(post.stdout) : undefined
    // The ledger is told before the answer's save, as the filing pass tells it (spec §7); one that doesn't land is owed.
    if (filed !== undefined && ledger.kind === 'post') {
      const result = ledgerResult(rec.slug, filed.number)
      await ledgerCall($, rec.root, rec.branch, { op: 'fileDone', key: ledger.key, result, secret: ledger.secret }, { isOwed: true })
    }
    // Each answer is written to the record as soon as GitHub gives it (wave 2b gate R1-6): a crash or a later throw before the close
    // saves never files the issue again, and a lost answer leaves its issueError, so the next check reads the list first.
    if (filed === undefined) {
      const issueError = post.exitCode === 0 ? "GitHub did not give the new issue's number" : words(post)
      if (await keep({ ...sent, issueError })) return { moved: true }
      failed.push(`${f.id} (${why}; filing it again: ${issueError})`)
      await log(`${f.id}: could not confirm ${where} after the merge`)
      continue
    }
    if (!filed.labels.includes(label)) {
      // Filed, but GitHub dropped the label (A7): the new issue is kept, and the next check labels it instead of filing another.
      const labelError = `GitHub filed #${filed.number} without its ${label} label (the account may lack push access to label it)`
      const unlabelled = { ...g, followUp: `#${filed.number}`, followUpLabel: undefined, followUpLabelError: labelError, issueError: undefined, isIssueSent: undefined, ...owed }
      if (await keep(unlabelled)) return { moved: true }
      failed.push(`${f.id} (label-failed: ${labelError})`)
      await log(`${f.id}: ${where} ${was}; filed ${rec.slug}#${filed.number} without ${label}`)
      continue
    }
    const settled = { ...g, followUp: `#${filed.number}`, followUpLabel: peak, followUpLabelError: undefined, issueError: undefined, isIssueSent: undefined, ...owed }
    if (await keep(settled)) return { moved: true }
    await log(`${f.id}: ${where} ${was}; filed ${rec.slug}#${filed.number} ${label}`)
  }
  // A ticket Jira answers for is logged, whatever its status. One Jira says does not exist is filed again, Jira searched first after a
  // failed attempt, and saved at once. Any other failed read (acli missing, not logged in, a timeout) is a failed check: the record
  // is not archived, and the next check reads it again.
  for (const f of tickets) {
    const key = f.jiraTicket ?? ''
    const view = await acli($, rec.root, ['jira', 'workitem', 'view', key, '--json'])
    if (view.exitCode === 0 && jiraKeyIn(view.stdout) !== undefined) {
      await log(`${f.id}: Jira ${key} exists after the merge`)
      continue
    }
    const said = `${view.stderr} ${view.stdout}`
    const isGone = view.exitCode !== 0 && /does not exist|not found/i.test(said) && !isAcliMissing(said) && !/unauthorized/i.test(said)
    if (!isGone) {
      failed.push(`${f.id} (could not read Jira ${key}: ${view.exitCode === 0 ? 'acli named no work item' : acliWords(view)})`)
      await log(`${f.id}: could not read Jira ${key} after the merge`)
      continue
    }
    if (await isMoved()) return { moved: true }
    const project = c.jiraProject ?? key.replace(/-\d+$/, '')
    // Always searched first: Jira says "does not exist" too of a ticket acli's account may not see, which must not be filed twice.
    const title = ticketTitle(f, rec, c.issueSpec)
    const again = {
      id: f.id, peak: filingPeak(f), title, titles: titlesAtAnyPeak(f, one => ticketTitle(one, rec, c.issueSpec)),
      sent: f.jiraSummaries ?? [], body: issueBody(f, rec, mergeKindOf(rec)), isRetry: true,
    }
    await log(`${f.id}: Jira says ${key} does not exist; filing it again, searching Jira first`)
    // The summary acli may file is saved first (PR #28 review): a create whose answer is lost is found by it, whatever issueSpec says next.
    const summary = title.slice(0, SUMMARY_MAX)
    const marked: Finding = again.sent.includes(summary) ? f : { ...f, jiraSummaries: [...again.sent, summary] }
    if (marked !== f && (await keep(marked))) return { moved: true }
    if (!(await boundary($, driver ?? rec))) throw new StoodDown()
    const got = await fileTicket($, rec.root, project, again, rec.pr, rec.slug, driver)
    if (got.error !== undefined) {
      if (await keep({ ...marked, jiraError: got.error })) return { moved: true }
      failed.push(`${f.id} (Jira ${key} is gone; filing it again: ${got.error})`)
      await log(`${f.id}: Jira ${key} is gone; could not file it again`)
      continue
    }
    if (await keep({ ...marked, jiraTicket: got.key, jiraError: undefined, jiraSummaries: undefined })) return { moved: true }
    await log(`${f.id}: Jira ${key} is gone; ${got.isFound ? `found Jira ${got.key}, filed by an answer acli lost` : `filed Jira ${got.key}`}`)
  }
  if (await isMoved()) return { moved: true }
  return { failed, lines, findings: rec.findings.map(f => touched.get(f.id) ?? f), touched: [...touched.keys()] }
}

/** Whether a post waiver now covers the record's head, read afresh: what a hold sent after a slow gather checks first (M1). */
async function isPostWaived($: Engine, rec: LifecycleRecord): Promise<boolean> {
  const latest = await loadRecord($, rec.root, rec.branch)
  return latest !== undefined && latest.waivers.some(one => one.scope === 'post' && one.head === rec.head) && securityHolds(latest).length === 0
}

/**
 * Whether `rec` is still the branch's live lifecycle, at the same head and state, read afresh. A report or note gathered over a slow
 * await is dropped once a reset archived the record, a fresh lifecycle replaced it, or a push, a stop or a new round moved it on: the
 * queue's drop cannot reach work still awaiting (gate G7-3).
 */
export async function isStillCurrent($: Engine, rec: LifecycleRecord): Promise<boolean> {
  const latest = await loadRecord($, rec.root, rec.branch)
  return (
    latest !== undefined &&
    latest.phase !== 'archived' &&
    (latest.generation ?? 0) === (rec.generation ?? 0) &&
    latest.head === rec.head &&
    latest.pr === rec.pr &&
    latest.postStatus === rec.postStatus &&
    latest.rounds.length === rec.rounds.length &&
    latest.rounds[0]?.startedAt === rec.rounds[0]?.startedAt
  )
}

/** Blockers that hold an exhausted gate: unresolved, or only reported fixed. */
const heldFindings = (rec: LifecycleRecord): Finding[] => [...unresolvedBlockers(rec), ...verificationOwed(rec)]

/**
 * Why the pre-PR gate holds the PR, and the next step; undefined when it does not hold it for a settled reason. `onExhausted` is the
 * effective setting for the record's base (configFor, R67).
 */
export function heldReason(rec: LifecycleRecord, onExhausted: Config['onExhausted']): { why: string; nextStep: string } | undefined {
  if (rec.preStatus === 'blocked') {
    // The controller's own next step for this block (R49): a deferral is never "fix or rebut".
    const next = decideNext(rec)
    if (next.kind === 'blocked') return { why: next.why, nextStep: next.nextStep }
    return { why: rec.message ?? 'a decision is needed', nextStep: 'run /pr-gate resume, which decides again from the record' }
  }
  if (rec.preStatus !== 'exhausted') return undefined
  const holding = heldFindings(rec)
  const isSecurity = hasSecurityBlocker(rec)
  if (!isSecurity && onExhausted === 'open-pr') return undefined
  const n = holding.length
  const unverified = verificationOwed(rec).filter(one => one.isSecurity === true)
  const security =
    unverified.length > 0
      ? `, and a security fix not yet verified (${unverified.map(one => one.id).join(', ')}) never rides on an exhausted review`
      : ', one of them security, which never rides on an exhausted review'
  return {
    why:
      `the pre-PR review allowance is spent with ${n} high/critical finding${n === 1 ? '' : 's'} unresolved or unverified` +
      (isSecurity ? security : ', and onExhausted is stop'),
    // With the allowance spent, a new round or a release is the person's: the agent tells them, it never types their command (R49).
    nextStep: `tell the person why ${holding.map(one => one.id).join(', ') || 'the open findings'} still ${n === 1 ? 'holds' : 'hold'} the PR, then stop`,
  }
}

// ------------------------------------------------- what each answer does

async function afterReview($: Engine, run: Run): Promise<void> {
  const now = await $.clock.now()
  const results = run.pending.map(one => ({ role: one.role, result: readReview(one.answer ?? '') }))
  // What each role ran (R69). A model failure or another model than the one named, in any role, is checked before anything of the
  // attempt is used: a timeout retry, a finding, a verified or accepted ruling. The attempt is discarded whole, as a timeout's is.
  const ran: RanModels = Object.fromEntries(results.flatMap(one => (one.result.model === undefined ? [] : [[one.role, one.result.model]])))
  const named = run.codexModel
  // An unusable model's own stop, with gstack's repair message, comes first, as in the rebuttal check.
  const unusable = results.find(one => one.result.failure === 'model')
  const stray = named === undefined ? undefined : results.find(one => one.result.model !== undefined && one.result.model !== named)
  if (unusable !== undefined || stray !== undefined) {
    const marked = (await patch($, run.id, one => ({ ...one, ...(Object.keys(ran).length === 0 ? {} : { ranModels: ran }) }))) ?? run
    if (unusable !== undefined) {
      await noteAttempt($, marked, `Codex ${unusable.role} could not use its model`)
      await finish($, run.id, 'error', await unusableModel($, marked, unusable.result.note))
    } else if (stray !== undefined && named !== undefined) {
      await noteAttempt($, marked, `Codex ${stray.role} ran ${stray.result.model ?? '?'}, not ${named}`)
      await finish($, run.id, 'error', await strayModel($, marked, stray.role, stray.result.model ?? '?', named))
    }
    return
  }
  const failed = results.find(one => one.result.gate === 'ERROR')
  if (failed !== undefined && failed.result.failure === 'timeout') {
    // Nothing of this attempt is kept, a parallel reviewer's findings included: it reruns whole.
    await noteAttempt($, run, `Codex ${failed.role} timed out at ${run.effort}`)
    await retryLower($, run, `Codex ${failed.role} timed out at ${run.effort}: ${failed.result.note ?? 'no verdict'}.`)
    return
  }
  const prior = await loadRecord($, run.root, run.branch)
  // A rerun of round N (after a stop, an error or uncommitted changes) numbers after what that round already raised.
  const idOf = nextIds(`R${run.round}-`, [run.findings, prior?.findings ?? []])
  // Blockers still open from earlier rounds go to this round's fix step too; the fixer can still rebut a stale one.
  const carried = new Set(prior === undefined ? [] : unresolvedBlockers(prior).filter(one => one.status === 'open').map(one => one.id))
  const fresh: Finding[] = []
  for (const { role, result } of results) {
    for (const one of result.findings) {
      fresh.push({
        ...one,
        id: idOf(fresh.length + 1),
        round: run.round,
        source: role === 'challenge' ? 'codex-challenge' : 'codex-review',
        reviewer: 'codex',
        peakSeverity: one.severity,
        ...(severityHint(`${one.title} ${one.detail ?? ''}`).isSecurity ? { isSecurity: true } : {}),
        headSeen: run.headSha,
        status: 'open',
        history: [{ round: run.round, status: 'open', by: role === 'challenge' ? 'codex-challenge' : 'codex', at: now }],
      })
    }
  }
  const verified = new Set(results.flatMap(one => one.result.verified))
  const held = new Set(results.flatMap(one => one.result.held))
  const after = await patch($, run.id, one => ({
    ...one,
    ...(Object.keys(ran).length === 0 ? {} : { ranModels: ran }),
    pending: [],
    // A finding this review left out keeps its status: only an explicit verified or held moves it.
    findings: [
      ...one.findings.map(old => {
        // A rebuttal Codex accepts stays rebutted, with Codex's entry (R44); a fix it confirms is verified.
        const confirmed = old.status === 'rebutted' ? acceptRebuttal(old, one.round, now) : markVerified(old, one.round, 'codex', now)
        // After the PR opens, a dispute is the person's (R40): a review's ruling does not move it.
        // Only a fix or a rebuttal is Codex's to rule on (R45): a deferral is released by the person's waiver alone.
        // A verified fix whose file changed is Codex's to re-verify (R58): verified clears the flag, held reopens it.
        const isTheirs = (one.lifecycle === 'post' && isDisputed(old)) || (old.status !== 'reported-fixed' && old.status !== 'rebutted' && !isReverifyOwed(old))
        // A hold names no reason in a review's trailer: say so, rather than leave the agent's own fix note to read as the open item.
        const heldNote = `Codex held it in the round ${one.round} review, without a reason`
        const ruled = isTheirs ? old : verified.has(old.id) ? confirmed : held.has(old.id) ? markHeld(old, one.round, 'codex', now, heldNote) : old
        return carried.has(ruled.id) && ruled.status === 'open' && !raisedIn(ruled, one.round) ? markHeld(ruled, one.round, 'pr-gate', now) : ruled
      }),
      ...fresh,
    ],
    // After the PR, the GitHub evidence collected this round stays beside Codex's.
    evidence: [
      ...(one.lifecycle === 'post' ? one.evidence.filter(each => each.source === 'github') : []),
      ...results
        .filter(each => each.result.gate !== 'ERROR')
        .map(each => ({ source: 'codex' as const, reviewer: each.role === 'challenge' ? 'codex-challenge' : 'codex', head: one.headSha, isComplete: true })),
    ],
    steps: results.reduce(
      (steps, { role, result }) =>
        withStep(steps, {
          id: `r${one.round}-${role}`,
          label: `Round ${one.round} · codex ${role}`,
          state: result.gate === 'ERROR' ? 'failed' : 'done',
          detail:
            result.gate === 'ERROR'
              ? (result.note ?? 'did not complete')
              : `${result.gate} · ${result.findings.filter(isBlocking).length} blocking, ${result.findings.filter(f => !isBlocking(f)).length} advisory`,
        }),
      one.steps,
    ),
  }))
  if (after === null) return
  if (failed !== undefined) {
    // Fail closed: a review that did not complete is never a pass, and no round is spent on it. A model failure stopped above (R69).
    await noteAttempt($, after, `Codex ${failed.role} did not complete`)
    await finish($, run.id, 'error', `Codex ${failed.role} did not complete: ${failed.result.note ?? 'no verdict'}`)
    return
  }
  // Codex's ruling goes into the record's ledger at once, not only when the round ends.
  const rec = await updateRecord($, run.root, run.branch, one => ({ ...one, findings: mergeFindings(one.findings, after.findings) }), { isPure: true })
  if (rec === undefined) return
  // Every finding is answered inside its round, blocking and advisory alike (R17): fixing costs no review round.
  // A rebuttal or fix Codex held is open again, and goes back to the fixer with the round's new findings.
  // Whether Codex re-reviews an advisory fix before the PR opens is the controller's call (reserve rule);
  // otherwise the free post-PR baseline round reviews that head.
  const toFix = after.findings.filter(one => raisedIn(one, after.round) && one.status === 'open')
  if (after.lifecycle === 'post') {
    // The main agent answers Codex and GitHub together in triage. A final-head check goes there too, so the
    // reviewers' feedback on it enters the ledger and gets its reply; a fix it makes changes the head, which
    // the controller never certifies (exhausted, not ready).
    await beginTriage($, after.id)
    return
  }
  if (toFix.length > 0) {
    await beginFix($, run.id, undefined, toFix.some(isBlocking) ? 'blocking' : 'advisory')
    return
  }
  await endRound($, after, true)
}

/** Whether a repository's file sets `key` at all, valid or not: the stop then names the file, not the option. */
const fileSets = (file: string | undefined, key: string): boolean => {
  try {
    const row: unknown = JSON.parse(file ?? '')
    return typeof row === 'object' && row !== null && !Array.isArray(row) && (row as Record<string, unknown>)[key] !== undefined
  } catch {
    return false
  }
}

/** The setting that names a run's Codex model (R69), and where to change it: the base's file when it sets the key, else the option. */
async function modelSetting($: Engine, run: Run): Promise<{ key: string; named: string | undefined; fix: string }> {
  const key = run.tier === 'high' ? 'codexModelHigh' : 'codexModel'
  const isFile = fileSets(await baseFileOf($, run.root, run.base), key)
  const named = codexModelFor(run.tier, (await configFor($, run.root, run.base)).config)
  const fix = isFile
    ? `change ${key} in .github/pr-gate.json on origin/${run.base}`
    : named === undefined
      ? `set the plugin option ${key} to a model this account can use (or fix GSTACK_CODEX_MODEL or Codex config.toml)`
      : `change the plugin option ${key}, or set ${key} in the base's .github/pr-gate.json`
  return { key, named, fix }
}

/** gstack stopped on the Codex model (R69): what the person reads, with its repair message and the one setting that names the model. */
async function unusableModel($: Engine, run: Run, note: string | undefined): Promise<string> {
  const { named, fix } = await modelSetting($, run)
  // What the reviewer saw run, else what the gate named; gstack may have picked it itself.
  const which = Object.values(run.ranModels ?? {})[0] ?? run.codexModel ?? named ?? 'the model gstack picked'
  return (
    `Codex could not use ${which}: ${note ?? 'gstack gave no repair message'}. No other model was tried and no review round was used. ` +
    `Next: ${fix}, then run /pr-gate resume.`
  )
}

/** A reviewer ran another model than the gate named (R69): never accepted, as a silent fallback would be. */
async function strayModel($: Engine, run: Run, role: string, ran: string, named: string): Promise<string> {
  const { key, fix } = await modelSetting($, run)
  return (
    `Codex ${role} ran ${ran}, not ${named}, the model ${key} names: the gate never accepts another model, and no review round was used. ` +
    `Next: run /pr-gate resume to review on ${named} again, or ${fix}.`
  )
}

async function afterFix($: Engine, run: Run): Promise<void> {
  const now = await $.clock.now()
  const answer = run.pending[0]?.answer ?? ''
  const said = readDispositions(answer)
  const head = await git($, run.root, ['rev-parse', 'HEAD'])
  const dirty = await git($, run.root, ['status', '--porcelain', '--untracked-files=no'])
  const fromSha = run.headSha
  const newSha = head.isOk ? head.out : fromSha
  const count = (action: string): number => said.filter(one => one.action === action).length
  const after = await patch($, run.id, one => ({
    ...one,
    pending: [],
    headSha: newSha,
    findings: one.findings.map(finding => {
      const answer = said.find(each => each.id === finding.id)
      return answer === undefined ? finding : applyAnswer(finding, answer, one.round, config.fixer === 'main' ? 'main' : 'fixer', now)
    }),
    steps: one.steps.map(step =>
      step.state === 'running' && step.id.startsWith(`r${one.round}-fix`)
        ? {
            ...step,
            state: 'done',
            detail:
              said.length === 0
                ? newSha === fromSha
                  ? 'no change, no report'
                  : 'committed, no report'
                : `${count('fixed')} fixed · ${count('rebutted')} rebutted${count('deferred') > 0 ? ` · ${count('deferred')} deferred` : ''}`,
          }
        : step,
    ),
  }))
  if (after === null) return
  if (replyIdsOf(answer).length > 0) await updateRecord($, run.root, run.branch, one => ({ ...one, ...withOwnReplies(one, answer) }), { isPure: true })
  // A finding of this round left without an answer gets the fix step once more (no round consumed); then it stays open.
  // One the person waived while the round ran is not asked about again.
  const waived = waivedIds((await loadRecord($, run.root, run.branch)) ?? { waivers: [] })
  const unanswered = after.findings.filter(
    one => raisedIn(one, after.round) && one.status === 'open' && !said.some(each => each.id === one.id) && !waived.has(one.id),
  )
  if (unanswered.length > 0 && after.hasReprompted !== true) {
    await patch($, run.id, one => ({ ...one, hasReprompted: true }))
    const ids = unanswered.map(one => one.id).join(', ')
    await beginFix(
      $,
      run.id,
      `These findings have no answer yet: ${ids}. Answer each one: fix it, rebut it with a reason, or defer it with a reason, in the same ${TRAILER} block.`,
      after.fixKind,
    )
    return
  }
  if (dirty.isOk && dirty.out !== '') {
    await noteAttempt($, after, 'the fixer left uncommitted changes')
    await finish($, run.id, 'error', 'The fixer left uncommitted changes. Reviews read committed code only: commit them and run /pr-gate resume.')
    return
  }
  const wantsVerify = config.fixReview === 'always' || (config.fixReview === 'auto' && after.tier === 'high')
  if (after.fixKind === 'blocking' && wantsVerify && !after.hasRefixed && newSha !== fromSha) {
    await beginVerify($, run.id, fromSha)
    return
  }
  await endRound($, after, true)
}

async function afterVerify($: Engine, run: Run): Promise<void> {
  if (run.lifecycle === 'post') {
    await afterRebuttalCheck($, run)
    return
  }
  const now = await $.clock.now()
  const verdict = readVerify(run.pending[0]?.answer ?? '')
  const after = await patch($, run.id, one => ({
    ...one,
    pending: [],
    hasRefixed: verdict.isRead && !verdict.isOk,
    // The fix reviewer confirmed the round's blocking fixes.
    findings: verdict.isOk
      ? one.findings.map(f => (raisedIn(f, one.round) && isBlocking(f) && f.status === 'reported-fixed' ? markVerified(f, one.round, 'fix-reviewer', now) : f))
      : one.findings,
    steps: withStep(one.steps, {
      id: `r${one.round}-verify`,
      label: `Round ${one.round} · review the fix`,
      state: 'done',
      detail: verdict.isOk ? 'fix holds' : verdict.isRead ? 'sent back to the fixer' : 'no readable verdict: the fixes stay unverified',
    }),
  }))
  if (after === null) return
  // No readable verdict: the round ends with its fixes still owed verification, which the next Codex round or exhaustion holds.
  if (verdict.isOk || !verdict.isRead) await endRound($, after, true)
  else await beginFix($, run.id, verdict.notes ?? 'The fix does not settle the findings.')
}

// The main loop's turn in progress, from its `turn.start` to its `turn.complete`: what a main-agent tool call belongs to.
let mainTurn: string | undefined

/** Whether a pending step is the one this event's loop and turn answer: a sub-agent by its id, the main agent by its own turn (R51). */
export const isTurnOf = (one: Pending, agentId: string | undefined, turnId: string | undefined = mainTurn): boolean =>
  one.isMain === true ? agentId === undefined && one.turnId !== undefined && one.turnId === turnId : one.agentId !== undefined && one.agentId === agentId

/**
 * A main-loop turn started. When its text carries the step marker of a main-agent step still waiting (the `"step":"…"` every
 * step prompt embeds), that turn is the step's own: only its completion is the answer, and the step's clock starts now (R51).
 */
export async function onTurnStart($: Engine, agentId: string | undefined, turnId: string, text: string): Promise<void> {
  if (agentId !== undefined) return
  mainTurn = turnId
  const run = await getRun($)
  if (run === null || run.status !== 'running') return
  // Armed once: a later turn carrying the same text (the prompt pasted again) does not take the step from its own turn.
  const isStep = (one: Pending): boolean =>
    one.isMain === true && one.answer === undefined && one.turnId === undefined && text.includes(`"step":"${one.step}"`)
  if (!run.pending.some(isStep)) return
  const now = await $.clock.now()
  await patch($, run.id, one => ({ ...one, phaseStartedAt: now, pending: one.pending.map(each => (isStep(each) ? { ...each, turnId } : each)) }))
}

/** One agent's turn ended: record its answer, and move on once the step's agents are all in. */
export async function onAnswer($: Engine, agentId: string | undefined, answer: string, reason: string, turnId?: string): Promise<void> {
  if (agentId === undefined && turnId === mainTurn) mainTurn = undefined
  const run = await getRun($)
  // A fixer the step timeout stopped finished after all (R99): its answer is kept, never dropped.
  if (run !== null && run.status !== 'running' && run.late !== undefined && isLateOf(run.late, agentId)) {
    await takeLate($, run, answer, reason)
    return
  }
  if (run === null || run.status !== 'running') {
    isLive = false
    return
  }
  // A sub-agent is known by the id the engine gave it, or by the step it names in its
  // trailer; the main agent by the turn that began with its step's prompt (R51).
  const named = readTrailer(answer)?.step
  const isMine = (one: Pending): boolean =>
    !one.isStarting && (one.isMain === true ? isTurnOf(one, agentId, turnId) : one.agentId !== undefined ? one.agentId === agentId : named === one.step)
  if (!run.pending.some(isMine)) return
  if (run.resumeTarget && !matchesResume(run.resumeTarget, await loadRecord($, run.root, run.branch))) {
    return pauseResume($, run, 'the selected lifecycle changed')
  }
  // A result that lands after another session took the record over is not this session's to act on (#13).
  if (!(await (run.resumeTarget?.isShared ? confirmOwner($, run) : isStillMine($, run)))) return
  if (reason === 'aborted') {
    await finish($, run.id, 'stopped', `The ${run.phase} step was interrupted.`)
    return
  }
  if (reason !== 'answer') {
    await finish($, run.id, 'error', `The ${run.phase} step ended on ${reason === 'refusal' ? 'a refusal' : 'an API error'}.`)
    return
  }
  const after = await patch($, run.id, one => ({
    ...one,
    activity: '',
    pending: one.pending.map(each => (isMine(each) ? { ...each, answer, activity: undefined } : each)),
  }))
  if (after === null || after.pending.some(one => one.answer === undefined)) return
  if (after.phase === 'review') await afterReview($, after)
  else if (after.phase === 'fix') await afterFix($, after)
  else if (after.phase === 'verify') await afterVerify($, after)
  else if (after.phase === 'triage') await afterTriage($, after)
}
