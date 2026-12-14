import type { EngineInterface as Engine } from 'claude-code'
import type { LifecycleRecord, ResumeTarget } from '../types'
import { inspectionOrigin, inspectRecords, loadRecord, ownerOf } from './store'

export type Selection = { target: ResumeTarget; driver?: string; token?: number; revision?: number }

export function matchesResume(target: ResumeTarget, rec: LifecycleRecord | undefined): boolean {
  return rec !== undefined && (rec.phase === 'post' || rec.phase === 'ready') &&
    rec.root === target.root && rec.branch === target.branch && rec.base === target.base && rec.head === target.head &&
    rec.lifecycleId === target.lifecycleId && rec.pr === target.pr && rec.slug?.toLowerCase() === target.slug &&
    rec.headPlace?.isCrossRepository !== true && (rec.headPlace?.repo ?? target.slug).toLowerCase() === target.slug &&
    (rec.headPlace?.branch ?? target.branch) === target.branch
}

async function gitRead($: Engine, cwd: string | undefined, args: string[]): Promise<string | undefined> {
  const read = await $.process.run(['git', ...args], { cwd, timeoutMs: 5000 })
  return read.exitCode === 0 && !read.isStdoutTruncated ? read.stdout.replace(/\r?\n$/, '') : undefined
}

export async function checkoutProblem($: Engine, target: ResumeTarget, here = true, state: 'OPEN' | 'MERGED' | 'CLOSED' = 'OPEN'): Promise<string | undefined> {
  const { root, branch, base, head, slug, pr } = target
  try {
    if (here && await gitRead($, undefined, ['rev-parse', '--show-toplevel']) !== root) return 'the session is in another checkout'
    if (await gitRead($, root, ['rev-parse', '--show-toplevel']) !== root) return 'the checkout is missing'
    for (const push of [false, true]) {
      const origin = await inspectionOrigin($, root, push)
      if (origin?.host !== 'github.com' || origin.slug !== slug) return 'the origin or its push destination does not match'
    }
    const fields = 'number,url,state,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository'
    const view = await $.process.run(['gh', 'pr', 'view', String(pr), '--json', fields], { cwd: root, timeoutMs: 30_000 })
    if (view.exitCode !== 0 || view.isStdoutTruncated) return 'GitHub could not confirm the PR'
    const read = JSON.parse(view.stdout)
    if (read.number !== pr || read.url?.toLowerCase() !== `https://github.com/${slug}/pull/${pr}` || read.state !== state) {
      return `GitHub did not confirm this PR as ${state}`
    }
    const repo = `${read.headRepositoryOwner?.login}/${read.headRepository?.name}`.toLowerCase()
    if (read.isCrossRepository !== false || repo !== slug) return `the PR head repository (${repo}) cannot be verified as ${slug}`
    if (read.baseRefName !== base || read.headRefName !== branch || read.headRefOid !== head) {
      return `the PR base, branch or head changed (now ${read.headRefName} at ${read.headRefOid} → ${read.baseRefName})`
    }
    if (await gitRead($, root, ['rev-parse', '--abbrev-ref', 'HEAD']) !== branch || await gitRead($, root, ['rev-parse', 'HEAD']) !== head) {
      return 'the checked-out branch or commit does not match'
    }
    if (await gitRead($, root, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal']) !== '') {
      return 'the checkout is dirty or its status is unknown'
    }
  } catch {
    return 'the checkout or PR could not be verified'
  }
  return undefined
}

export async function selectResume(
  $: Engine, root: string, sessionCwd: string | undefined, bases: readonly string[], selector: string,
): Promise<Selection | string> {
  const { slug, matches, visibility } = await inspectRecords($, root, bases, selector)
  const name = `${slug ?? root} ${selector}`
  if (!slug || (await inspectionOrigin($, root))?.host !== 'github.com') return `${name}: use a checkout with a verified GitHub origin.`
  if (matches.length > 1) return `${name}: ambiguous lifecycle. Check /pr-gate status ${selector} in the owning checkout.`
  const one = matches[0]
  if (one === undefined) return `${name}: not visible here (${visibility}). Check /pr-gate status ${selector} in the owning checkout.`
  const rec = one.record
  const expected = `${name} (${rec.branch} at ${rec.head})`
  const retry = `Check /pr-gate status ${selector} in the original checkout, then retry /pr-gate resume ${selector} when the record can be verified.`
  if ((visibility !== 'local only' && visibility !== 'exact relay key') ||
      (one.source !== 'local' && one.source !== 'relay') || one.pending.length > 0) {
    return `${expected}: ${visibility}; ${one.source} cannot confirm an active lifecycle here. ${retry}`
  }
  const checkout = one.source === 'local' ? rec.root : one.mirrorRoot
  if (!checkout || !rec.lifecycleId || !rec.head || !rec.branch || rec.branch === 'HEAD' || !rec.base || rec.pr === undefined) {
    return `${expected}: no verified checkout with this lifecycle. ${retry}`
  }
  const target = { root: checkout, slug, pr: rec.pr, branch: rec.branch, head: rec.head, base: rec.base, lifecycleId: rec.lifecycleId, isShared: one.source === 'relay' }
  const lease = one.lease && one.lease.until > await $.clock.now() ? one.lease : undefined
  const driver = one.source === 'relay' ? lease?.holder : (await ownerOf($, checkout, rec.branch))?.sessionId
  const problem = await checkoutProblem($, target, checkout === root)
  if (problem) return `${expected}: ${problem}. ${retry}`
  const local = await loadRecord($, checkout, target.branch)
  if (!matchesResume(target, local) || (one.source === 'relay' && (local?.relayRev !== one.revision || local?.relayKey !== selector))) {
    return `${expected}: the local record no longer matches. ${retry}`
  }
  if (checkout !== root || sessionCwd !== checkout) {
    return `${expected}: start a new Claude Code session in ${checkout} and run /pr-gate resume ${selector} there.`
  }
  return { target, driver, token: lease?.token, revision: one.revision }
}
