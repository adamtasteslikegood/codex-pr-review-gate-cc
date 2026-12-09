import { expect, test } from 'claude-code/testing'

import {
  collectionDone,
  hasOtherSteps,
  isNoAction,
  isTrusted,
  isWorkflowFile,
  readCheckRuns,
  readInlineComments,
  readIssueComments,
  readJsonList,
  readPrAction,
  readRequested,
  readRequired,
  readRequiredChecks,
  readRequiredWorkflows,
  readReviews,
  readRoster,
  readSources,
  readStatuses,
  severityHint,
  SOURCES_QUERY,
  SOURCES_WITH_FILES_QUERY,
} from '../hooks/github'
import type { Feedback } from '../hooks/github'

const at = (iso: string) => Date.parse(iso)

test('paginated gh output is read as one list', async () => {
  expect(readJsonList('[{"id":1}]\n[{"id":2}]')).toEqual([{ id: 1 }, { id: 2 }])
  expect(readJsonList('')).toEqual([])
  expect(() => readJsonList('not json')).toThrow()
  // A page's body may hold `] [`: only a page boundary splits the text.
  const pages = readJsonList('[{"id":1,"body":"a ] [ b"}][{"id":2,"body":"c"}]')
  expect(pages).toHaveLength(2)
  expect((pages[0] as { body: string }).body).toBe('a ] [ b')
  // Escaped quotes and braces inside a string are data, not boundaries.
  const escaped = readJsonList('[{"body":"say \\"}{\\" ok"}][{"body":"x"}]')
  expect(escaped).toHaveLength(2)
  expect((escaped[0] as { body: string }).body).toBe('say "}{" ok')
  // Consecutive top-level objects are separate pages too.
  expect(readJsonList('{"id":1}{"id":2}')).toEqual([{ id: 1 }, { id: 2 }])
})

test('unreadable gh output fails loudly; blank output is still nothing', async () => {
  expect(() => readJsonList('oops')).toThrow('unreadable JSON from gh')
  expect(() => readReviews('oops')).toThrow()
  expect(() => readCheckRuns('oops')).toThrow()
  expect(readCheckRuns('')).toEqual([])
  expect(readReviews('  \n')).toEqual([])
})

test('check runs from paginated pages, or one unpaginated object', async () => {
  const pages = '{"total_count":2,"check_runs":[{"name":"a","status":"completed","conclusion":"success"}]}'
    + '{"total_count":2,"check_runs":[{"name":"b","status":"in_progress","conclusion":null}]}'
  expect(readCheckRuns(pages)).toEqual([
    { name: 'a', status: 'completed', conclusion: 'success' },
    { name: 'b', status: 'in_progress', conclusion: null },
  ])
})

test('reviews, inline comments and issue comments become feedback with stable ids', async () => {
  const reviews = readReviews(JSON.stringify([
    { id: 7, user: { login: 'copilot-pull-request-reviewer[bot]' }, body: 'Looks fine', state: 'COMMENTED', commit_id: 'b', submitted_at: '2026-10-16T10:00:00Z', html_url: 'u' },
    { id: 8, user: { login: 'claude[bot]' }, body: '', state: 'APPROVED', commit_id: 'b', submitted_at: '2026-10-16T10:01:00Z' },
  ]))
  expect(reviews.map(one => [one.id, one.reviewer, one.head, one.isFinding])).toEqual([
    ['review:7', 'copilot-pull-request-reviewer[bot]', 'b', true],
    ['review:8', 'claude[bot]', 'b', false],
  ])
  const inline = readInlineComments(JSON.stringify([
    { id: 11, user: { login: 'claude[bot]' }, body: '**P1** SQL injection', path: 'src/db.ts', line: 4, commit_id: 'b', created_at: '2026-10-16T10:02:00Z', html_url: 'u2' },
    { id: 12, user: { login: 'me' }, body: 'Fixed in c', path: 'src/db.ts', line: 4, in_reply_to_id: 11, commit_id: 'b', created_at: '2026-10-16T10:03:00Z' },
  ]))
  expect(inline[0]).toMatchObject({ id: 'inline:11', file: 'src/db.ts', line: 4, threadId: '11', isFinding: true, at: at('2026-10-16T10:02:00Z') })
  expect(inline[1]).toMatchObject({ id: 'inline:12', threadId: '11' })
  const comments = readIssueComments(JSON.stringify([{ id: 21, user: { login: 'rovo[bot]' }, body: 'nit: typo', created_at: '2026-10-16T10:04:00Z' }]))
  expect(comments[0]).toMatchObject({ id: 'comment:21', reviewer: 'rovo[bot]', isFinding: true })
  expect(comments[0]?.head).toBeUndefined()
})

test('check runs and the roster file are read; a bad roster is ignored', async () => {
  expect(readCheckRuns(JSON.stringify({ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }))).toEqual([
    { name: 'ci', status: 'completed', conclusion: 'success' },
  ])
  expect(readRoster('{"reviewers":["claude[bot]"],"checks":["ci"],"quietMinutes":2}')).toEqual({
    reviewers: ['claude[bot]'],
    checks: ['ci'],
    requestReview: [],
    trusted: [],
    quietMinutes: 2,
  })
  // A wait under a minute would end collection on the first poll: it falls back to the plugin option, like the user options.
  expect(readRoster('{"quietMinutes":0,"waitCapMinutes":-5}')).toEqual({ reviewers: [], checks: [], requestReview: [], trusted: [] })
  expect(readRoster('{"waitCapMinutes":0.5}')).toEqual({ reviewers: [], checks: [], requestReview: [], trusted: [] })
  // A huge wait would never time out: it is capped at a day.
  expect(readRoster('{"quietMinutes":1e308,"waitCapMinutes":100000}')).toEqual({
    reviewers: [], checks: [], requestReview: [], trusted: [], quietMinutes: 1440, waitCapMinutes: 1440,
  })
  expect(readRoster('{')).toBeUndefined()
  expect(readRoster('')).toBeUndefined()
})

test('a severity is read from the reviewer\'s own words, P2 when it says none', async () => {
  expect(severityHint('**P1** SQL injection')).toEqual({ severity: 'P1', isSecurity: true, isTagged: true })
  expect(severityHint('Critical: crashes on empty input')).toEqual({ severity: 'P1', isSecurity: false, isTagged: false })
  expect(severityHint('nit: typo')).toEqual({ severity: 'P3', isSecurity: false, isTagged: true })
  // A security hint never drops below P2 unless the reviewer tagged a severity itself.
  expect(severityHint('minor: possible XSS here')).toEqual({ severity: 'P2', isSecurity: true, isTagged: false })
  expect(severityHint('Consider renaming')).toEqual({ severity: 'P2', isSecurity: false, isTagged: false })
})

const base = { head: 'b', headAt: 0, startedAt: 0, lastArrivalAt: 0, quietMs: 180_000, capMs: 1_200_000 }
const fb = (reviewer: string, head?: string, when = 10) => ({ id: `review:${reviewer}`, kind: 'review' as const, reviewer, body: '', head, at: when, isFinding: false })

test('with a roster, collection ends once every listed reviewer covered the head and every listed check finished', async () => {
  const roster = { reviewers: ['claude[bot]', 'copilot'], checks: ['ci'], requestReview: [], trusted: [] }
  const checks = [{ name: 'ci', status: 'completed', conclusion: 'success' }]
  expect(collectionDone({ ...base, roster, feedback: [fb('claude[bot]', 'b')], checks, now: 60_000 })).toMatchObject({ isDone: false, missing: ['copilot'] })
  expect(collectionDone({ ...base, roster, feedback: [fb('claude[bot]', 'b'), fb('copilot', 'b')], checks, now: 60_000 })).toMatchObject({ isDone: true, isComplete: true })
  // A review of an older head does not cover this one.
  expect(collectionDone({ ...base, roster, feedback: [fb('claude[bot]', 'b'), fb('copilot', 'a')], checks, now: 60_000 }).isDone).toBe(false)
})

test('#14: a trusted reviewer is never waited for, but its review already in covers the head', async () => {
  const roster = { reviewers: [], checks: ['ci'], requestReview: [], trusted: ['claude[bot]'] }
  const checks = [{ name: 'ci', status: 'completed', conclusion: 'success' }]
  expect(collectionDone({ ...base, roster, feedback: [], checks, now: 60_000 })).toMatchObject({ isDone: true, isComplete: true, covered: [] })
  expect(collectionDone({ ...base, roster, feedback: [fb('claude[bot]', 'b')], checks, now: 60_000 }).covered).toEqual(['claude[bot]'])
  // Trusted, so its comments are triaged even with no write access (R1-8).
  const bot = { ...fb('claude[bot]', 'b'), association: 'NONE' }
  expect(isTrusted(bot, roster)).toBe(true)
  expect(isTrusted(bot, { ...roster, trusted: [] })).toBe(false)
})

test('R89: a running required check holds collection; a completed one is a signal, so no quiet wait; with no signal, the quiet window decides', async () => {
  const running = [{ name: 'ci', status: 'in_progress', conclusion: null }]
  const done = [{ name: 'ci', status: 'completed', conclusion: 'failure' }]
  expect(collectionDone({ ...base, feedback: [], checks: running, now: 600_000 }).isDone).toBe(false)
  // Unknown required checks: every reported check stands in, and is a signal.
  expect(collectionDone({ ...base, feedback: [], checks: done, lastArrivalAt: 500_000, now: 600_000 })).toMatchObject({ isDone: true, isComplete: true })
  // No required check, no request, no roster: only the quiet window.
  expect(collectionDone({ ...base, required: [], feedback: [], checks: done, lastArrivalAt: 500_000, now: 600_000 }).isDone).toBe(false)
  const quiet = { ...base, required: [], feedback: [], checks: done, lastArrivalAt: 400_000, now: 600_000 }
  expect(collectionDone(quiet)).toMatchObject({ isDone: true, isComplete: true })
})

test('the wait cap ends collection with what arrived, marked incomplete', async () => {
  const roster = { reviewers: ['copilot'], checks: [], requestReview: [], trusted: [] }
  expect(collectionDone({ ...base, roster, feedback: [], checks: [], now: 1_200_000 })).toEqual({ isDone: true, isComplete: false, missing: ['copilot'], covered: [] })
})

test('with a roster, only its reviewers cover the head', async () => {
  const roster = { reviewers: ['claude[bot]'], checks: [], requestReview: [], trusted: [] }
  expect(collectionDone({ ...base, roster, feedback: [fb('claude[bot]', 'b'), fb('netlify[bot]', 'b')], checks: [], now: 60_000 }).covered).toEqual(['claude[bot]'])
})

test('#24: a roster reviewer\'s comment with no commit covers the head from the head\'s time on, whenever collection began', async () => {
  const roster = { reviewers: ['claude[bot]'], checks: [], requestReview: [], trusted: [] }
  const said = (at: number) => ({ id: 'comment:31', kind: 'comment' as const, reviewer: 'claude[bot]', body: '', at, isFinding: false })
  // The head reached the PR at 100; collection began (again) at 5,000, long after the comment.
  const resumed = { ...base, roster, required: [] as string[], checks: [], headAt: 100, startedAt: 5_000, lastArrivalAt: 5_000, now: 5_030 }
  expect(collectionDone({ ...resumed, feedback: [said(100)] })).toMatchObject({ isDone: true, isComplete: true, covered: ['claude[bot]'] })
  expect(collectionDone({ ...resumed, feedback: [said(4_000)] })).toMatchObject({ isDone: true, isComplete: true, covered: ['claude[bot]'] })
  // A comment from before the head reached the PR is about an older head.
  expect(collectionDone({ ...resumed, feedback: [said(99)] })).toMatchObject({ isDone: false, missing: ['claude[bot]'], covered: [] })
})

test('without a roster, an issue comment (a deploy-preview bot) does not cover the head; a review or inline comment does', async () => {
  const comment = { id: 'comment:1', kind: 'comment' as const, reviewer: 'netlify[bot]', body: 'Preview ready', at: 10, isFinding: true }
  const inline = { id: 'inline:2', kind: 'inline' as const, reviewer: 'copilot', body: 'x', head: 'b', at: 10, isFinding: true }
  const now = 600_000
  expect(collectionDone({ ...base, feedback: [comment], checks: [], now }).covered).toEqual([])
  expect(collectionDone({ ...base, feedback: [comment, inline, fb('claude[bot]', 'b')], checks: [], now }).covered).toEqual(['copilot', 'claude[bot]'])
})

const bash = (command: string) => readPrAction('Bash', { command })

test('gh pr create and gh pr merge, with and without a number or --auto', async () => {
  expect(bash('gh pr create --base dev --title x')).toMatchObject({ action: 'create', base: 'dev', via: 'gh pr create' })
  expect(bash('cd /repo && gh pr merge 12 --squash')).toMatchObject({ action: 'merge', number: 12, cwd: '/repo' })
  // The merge step pins the reviewed head (wave 2b gate R2-4): the sha is the flag's value, never read as the PR.
  expect(bash('gh pr merge 12 --merge --match-head-commit 0123abc')).toMatchObject({ action: 'merge', number: 12 })
  expect(bash('gh pr merge --match-head-commit 0123abc 12 --merge')).toMatchObject({ action: 'merge', number: 12 })
  expect(bash('gh pr merge --auto --squash')).toMatchObject({ action: 'merge', number: undefined })
  expect(bash('gh pr merge https://github.com/me/repo/pull/9')).toMatchObject({ action: 'merge', number: 9 })
  expect(bash('gh pr view 12')).toBeUndefined()
})

test('gh api REST and GraphQL calls that open or merge a PR', async () => {
  expect(bash('gh api repos/me/repo/pulls -f base=dev -f head=feat/x -f title=t')).toMatchObject({ action: 'create', base: 'dev', head: 'feat/x', repo: 'me/repo' })
  expect(bash('gh api -X PUT repos/me/repo/pulls/12/merge')).toMatchObject({ action: 'merge', number: 12, repo: 'me/repo' })
  expect(bash("gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"X\"}) { clientMutationId } }'")).toMatchObject({ action: 'merge' })
  expect(bash("gh api graphql -f query='mutation { enqueuePullRequest(input: {pullRequestId: \"X\"}) { clientMutationId } }'")).toMatchObject({ action: 'merge' })
  expect(bash("gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"X\"}) { clientMutationId } }'")).toMatchObject({ action: 'merge' })
  expect(bash("gh api graphql -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'")).toMatchObject({ action: 'create' })
  // Reading pulls is not opening one.
  expect(bash('gh api repos/me/repo/pulls')).toBeUndefined()
  expect(bash('gh api repos/me/repo/pulls/12/comments')).toBeUndefined()
})

test('#39: a GraphQL create carries its headRefName and baseRefName, and a head it cannot read is marked', async () => {
  const literal = "gh api graphql -f query='mutation { createPullRequest(input: {repositoryId: \"R\", baseRefName: \"main\", headRefName: \"feature/x\", title: \"t\"}) { clientMutationId } }'"
  expect(bash(literal)).toMatchObject({ action: 'create', base: 'main', head: 'feature/x' })
  expect(bash(literal)?.isHeadUnread).toBeUndefined()
  // A variable is read from its -f or -F value.
  const variable = "gh api graphql -f query='mutation($h: String!) { createPullRequest(input: {repositoryId: \"R\", baseRefName: \"dev\", headRefName: $h}) { clientMutationId } }' -f h=fix/y"
  expect(bash(variable)).toMatchObject({ action: 'create', base: 'dev', head: 'fix/y' })
  // A JSON body through curl, its quotes escaped, and its variables.
  const curl =
    'curl -X POST https://api.github.com/graphql -d \'{"query":"mutation($h: String!) { createPullRequest(input: {baseRefName: \\"main\\", headRefName: $h}) { clientMutationId } }","variables":{"h":"feature"}}\''
  expect(bash(curl)).toMatchObject({ action: 'create', base: 'main', head: 'feature' })
  // No headRefName, a variable with no readable value, or a head in another repository: never taken for the checked-out branch.
  expect(bash("gh api graphql -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'")).toMatchObject({ action: 'create', isHeadUnread: true })
  expect(bash("gh api graphql -f query='mutation($h: String!) { createPullRequest(input: {baseRefName: \"dev\", headRefName: $h}) { clientMutationId } }' -F h=@head.txt")).toMatchObject({
    action: 'create',
    isHeadUnread: true,
  })
  expect(
    bash("gh api graphql -f query='mutation { createPullRequest(input: {baseRefName: \"dev\", headRefName: \"dev\", headRepositoryId: \"F\"}) { clientMutationId } }'"),
  ).toMatchObject({ action: 'create', head: 'dev', isHeadUnread: true })
  // An MCP tool that sends the mutation, with its variables as an object.
  const query = 'mutation($h: String!) { createPullRequest(input: {baseRefName: "main", headRefName: $h}) { clientMutationId } }'
  expect(readPrAction('mcp__github__graphql', { query, variables: { h: 'feature' } })).toMatchObject({ action: 'create', base: 'main', head: 'feature' })
  expect(readPrAction('mcp__github__graphql', { query })).toMatchObject({ action: 'create', isHeadUnread: true })
})

test('PR #58: field-shaped text in a title, or a second aliased create, never decides the head', async () => {
  const gql = (input: string, rest = '') => bash(`gh api graphql -f query='mutation($h: String!) { createPullRequest(input: {repositoryId: "R", ${input}}) { clientMutationId } }'${rest}`)
  // A title that reads like the field comes before the real head: the guard can't tell which is the field, so the head is unread.
  expect(gql('title: "headRefName: dev", baseRefName: "main", headRefName: "feature"')).toMatchObject({ isHeadUnread: true })
  expect(gql('title: "x", body: "headRefName: dev", baseRefName: "main", headRefName: "feature"')).toMatchObject({ isHeadUnread: true })
  // The same for a variable: a title `h: dev` shadows -f h=feature.
  expect(gql('title: "h: dev", baseRefName: "main", headRefName: $h', ' -f h=feature')).toMatchObject({ isHeadUnread: true })
  // A base read two ways is no base: the create is held against the first gated base, never let through as another base's.
  expect(gql('title: "baseRefName: release", baseRefName: "main", headRefName: "feature"')?.base).toBeUndefined()
  // Text that agrees with the field, or names no field, changes nothing.
  expect(gql('title: "fix the guard", baseRefName: "main", headRefName: "feature"')).toMatchObject({ base: 'main', head: 'feature' })
  expect(gql('title: "fix the guard", baseRefName: "main", headRefName: "feature"')?.isHeadUnread).toBeUndefined()
  // The MCP route reads the same.
  const query = 'mutation { createPullRequest(input: {title: "headRefName: dev", baseRefName: "main", headRefName: "feature"}) { clientMutationId } }'
  expect(readPrAction('mcp__github__graphql', { query })).toMatchObject({ action: 'create', isHeadUnread: true })
  // Two aliased creates in one mutation, in either order: the whole call is unread, whatever the first one's head.
  const one = (name: string, head: string) => `${name}: createPullRequest(input: {repositoryId: "R", baseRefName: "main", headRefName: "${head}"}) { clientMutationId }`
  expect(bash(`gh api graphql -f query='mutation { ${one('a', 'dev')} ${one('b', 'feature')} }'`)).toMatchObject({ isHeadUnread: true })
  expect(bash(`gh api graphql -f query='mutation { ${one('a', 'feature')} ${one('b', 'dev')} }'`)).toMatchObject({ isHeadUnread: true })
})

test('both GitHub MCP connectors', async () => {
  expect(readPrAction('mcp__plugin_github_github__create_pull_request', { owner: 'me', repo: 'repo', base: 'dev', head: 'feat/x' })).toMatchObject({
    action: 'create',
    base: 'dev',
    head: 'feat/x',
    repo: 'me/repo',
  })
  expect(readPrAction('mcp__plugin_github_github__merge_pull_request', { owner: 'me', repo: 'repo', pullNumber: 3 })).toMatchObject({ action: 'merge', number: 3 })
  const graphql = 'mcp__claude_ai_github-graphql-mcp__manage_pull_requests'
  expect(readPrAction(graphql, { action: 'create', repo: 'me/repo', base: 'dev', head: 'feat/x' })).toMatchObject({ action: 'create', base: 'dev' })
  expect(readPrAction(graphql, { action: 'merge', repo: 'me/repo', number: 4 })).toMatchObject({ action: 'merge', number: 4 })
  expect(readPrAction(graphql, { action: 'enqueue', repo: 'me/repo', number: 4 })).toMatchObject({ action: 'merge', number: 4 })
  expect(readPrAction(graphql, { action: 'get', repo: 'me/repo', number: 4 })).toBeUndefined()
})

test('an unknown GitHub tool that reads as opening or merging a PR is held; others are not', async () => {
  expect(readPrAction('mcp__someone_github__merge_pr', { n: 1 })).toMatchObject({ action: 'merge', isUnknown: true })
  expect(readPrAction('mcp__gh_tools__pulls', { method: 'create_pull_request' })).toBeUndefined()
  expect(readPrAction('mcp__acme-github__pulls', { method: 'create_pull_request' })).toMatchObject({ action: 'create', isUnknown: true })
  expect(readPrAction('mcp__acme-github__issues', { action: 'create' })).toBeUndefined()
  expect(readPrAction('Read', { file_path: 'merge.ts' })).toBeUndefined()
})

// Fix round 1 (R18): the classifier fails closed on flags, aliases, quoting, nesting and other routes.

test('bash: global flags, aliases, quoting and line continuations still hold', async () => {
  expect(bash('gh -R me/r pr merge 5')).toMatchObject({ action: 'merge', number: 5, repo: 'me/r' })
  expect(bash('gh --repo=me/r pr create')).toMatchObject({ action: 'create', repo: 'me/r' })
  expect(bash('gh pr new')).toMatchObject({ action: 'create' })
  expect(bash('"gh" pr \'create\'')).toMatchObject({ action: 'create' })
  expect(bash('gh pr \\\ncreate')).toMatchObject({ action: 'create' })
  expect(bash('/usr/bin/gh pr create')).toMatchObject({ action: 'create' })
})

test('bash: mixed commands, merge wins', async () => {
  expect(bash('gh pr merge 5 --auto && gh pr create')).toMatchObject({ action: 'merge' })
  expect(bash('gh pr create && gh pr merge 5')).toMatchObject({ action: 'merge' })
  expect(bash('echo hi; $(gh pr create)')).toMatchObject({ action: 'create' })
})

test('bash: the merge target', async () => {
  expect(bash('gh pr merge --body 7 5')).toMatchObject({ action: 'merge', number: 5 })
  expect(bash('gh pr merge feat-x')).toMatchObject({ action: 'merge', number: undefined, isUnknown: true })
  expect(bash('gh pr merge https://github.com/o/r/pull/9')).toMatchObject({ action: 'merge', number: 9 })
  expect(bash('gh pr merge --auto --squash')?.isUnknown).toBeUndefined()
})

test('bash: gh api route forms', async () => {
  expect(bash('gh api -XPOST repos/o/r/pulls')).toMatchObject({ action: 'create' })
  expect(bash('gh api repos/o/r/pulls/ -f title=t')).toMatchObject({ action: 'create' })
  expect(bash('gh api repos/o/r/pulls?x=1 -ftitle=t')).toMatchObject({ action: 'create' })
  expect(bash('gh api --field=title=t repos/o/r/pulls')).toMatchObject({ action: 'create' })
  expect(bash('gh api --method=PUT /repos/o/r/pulls/4/merge')).toMatchObject({ action: 'merge', number: 4 })
  expect(bash('gh api graphql -F query=@m.gql')).toMatchObject({ action: 'merge', isUnknown: true })
  expect(bash("gh api graphql -f query='mutation { enablePullRequestAutoMerge(input:{}) { clientMutationId } }'")).toMatchObject({ action: 'merge' })
  expect(bash('curl -X PUT https://api.github.com/repos/o/r/pulls/5/merge')).toMatchObject({ action: 'merge' })
  expect(bash('curl --request POST https://api.github.com/repos/o/r/pulls -d {}')).toMatchObject({ action: 'create' })
  expect(bash('hub pull-request -m x')).toMatchObject({ action: 'create' })
})

test('bash: reads stay free', async () => {
  expect(bash('gh api repos/o/r/pulls -f state=open -X GET')).toBeUndefined()
  expect(bash('gh pr view 5')).toBeUndefined()
  expect(bash('gh pr list')).toBeUndefined()
  expect(bash('gh api repos/o/r/pulls/5/comments')).toBeUndefined()
  expect(bash("gh api graphql -f query='{ viewer { login } }'")).toBeUndefined()
})

test('mcp: renamed, re-cased and nested calls still hold', async () => {
  const graphql = 'mcp__claude_ai_github-graphql-mcp__manage_pull_requests'
  const written = readPrAction('mcp__plugin_github_github__pull_request_write', { method: 'create', owner: 'o', repo: 'r', title: 't', head: 'h', base: 'b' })
  expect(written).toMatchObject({ action: 'create', repo: 'o/r', base: 'b', head: 'h' })
  expect(written?.isUnknown).toBeUndefined()
  expect(readPrAction(graphql, { action: 'MERGE', number: 2 })).toMatchObject({ action: 'merge', number: 2 })
  expect(readPrAction(graphql, { action: 'enable_auto_merge' })).toMatchObject({ action: 'merge' })
  expect(readPrAction(graphql, { operation: 'merge' })).toMatchObject({ action: 'merge' })
  expect(readPrAction('mcp__github__pulls', { title: 't', head: 'h', base: 'b', action: 'create' })).toMatchObject({ action: 'create' })
  expect(readPrAction('mcp__github__rest', { method: 'PUT', path: '/repos/o/r/pulls/1/merge' })).toMatchObject({ action: 'merge' })
  expect(readPrAction('mcp__github__graphql', { query: 'mutation { mergePullRequest(input:{}) { clientMutationId } }' })).toMatchObject({ action: 'merge' })
  expect(readPrAction('mcp__acme-github__tool', { tool: 'merge_pull_request' })).toMatchObject({ action: 'merge' })
  expect(readPrAction('mcp__acme-github__tool', { args: { inner: [{ op: 'merge_pull_request' }] } })).toMatchObject({ action: 'merge' })
})

test('mcp: open and new are create verbs only where they name the operation', async () => {
  expect(readPrAction('mcp__plugin_github_github__list_pull_requests', { state: 'open', owner: 'o', repo: 'r' })).toBeUndefined()
  expect(readPrAction('mcp__claude_ai_github-graphql-mcp__manage_pull_requests', { action: 'list', state: 'OPEN' })).toBeUndefined()
  expect(readPrAction('mcp__github__pulls', { action: 'open', title: 't' })).toMatchObject({ action: 'create', isUnknown: true })
  expect(readPrAction('mcp__github__open_pull_request', { title: 't' })).toMatchObject({ action: 'create', isUnknown: true })
})

// Fix round 3 (R19): structural input only; curl graphql and long mutations held.

test('bash r19: curl graphql and rest on any host, upper-case gh, hostname flag, unreadable queries', async () => {
  const mutation = '{"query":"mutation { mergePullRequest(input:{}) { clientMutationId } }"}'
  expect(bash(`curl -X POST https://api.github.com/graphql -d '${mutation}'`)).toMatchObject({ action: 'merge' })
  expect(bash('curl -X POST https://api.github.com/graphql -d @q.json')).toMatchObject({ action: 'merge', isUnknown: true })
  expect(bash('curl -X PUT https://ghe.corp/api/v3/repos/o/r/pulls/5/merge')).toMatchObject({ action: 'merge', number: 5 })
  expect(bash('GH pr create')).toMatchObject({ action: 'create' })
  expect(bash('gh api graphql -f query="$Q"')).toMatchObject({ action: 'merge', isUnknown: true })
  expect(bash('gh --hostname h.example pr merge 3')).toMatchObject({ action: 'merge', number: 3 })
})

test('bash r19: prose, other subcommands and variables inside literal queries are not commands', async () => {
  expect(bash("gh api graphql -f query='mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}) { thread { id } } }' -f id=X")).toBeUndefined()
  expect(bash('gh issue create --title "pr merge bug"')).toBeUndefined()
  expect(bash('git commit -m "docs: gating of gh pr ' + 'create"')).toBeUndefined()
  expect(bash('grep -rn "gh pr ' + 'merge" docs')).toBeUndefined()
  expect(bash("git commit -F - <<'EOF'\nsubject\n\ngh pr " + 'create --base dev\nEOF')).toBeUndefined()
  expect(bash('cat <<-EOF\n\tgh pr ' + 'merge 5\n\tEOF\necho done')).toBeUndefined()
})

test('mcp r19: a long mutation string under any key, and pullrequest as one word', async () => {
  const long = 'mutation M { mergePullRequest(input: { pullRequestId: "' + 'x'.repeat(150) + '" }) { clientMutationId } }'
  expect(readPrAction('mcp__github__graphql', { mutation: long })).toMatchObject({ action: 'merge', isUnknown: true })
  expect(readPrAction('mcp__github__graphql', { doc: { nested: [long.replace('mergePullRequest', 'createPullRequest')] } })).toMatchObject({ action: 'create' })
  expect(readPrAction('mcp__github__pullrequest', { action: 'merge' })).toMatchObject({ action: 'merge' })
})

test('mcp r19: file, branch, comment, search and list tools are not held', async () => {
  const file = { path: 'pr-lifecycle/hooks/github.ts', content: 'x', message: 'fix pr gate' }
  expect(readPrAction('mcp__plugin_github_github__create_or_update_file', file)).toBeUndefined()
  expect(readPrAction('mcp__plugin_github_github__create_branch', { branch: 'feat/pr-lifecycle' })).toBeUndefined()
  expect(readPrAction('mcp__plugin_github_github__pull_request_review_write', { method: 'create', body: 'Looks good, merge when green', pullNumber: 1 })).toBeUndefined()
  expect(readPrAction('mcp__plugin_github_github__add_issue_comment', { body: 'ready to merge the pr' })).toBeUndefined()
  expect(readPrAction('mcp__plugin_github_github__search_pull_requests', { query: 'merge conflict' })).toBeUndefined()
  expect(readPrAction('mcp__acme-github__list_open_pull_requests', {})).toBeUndefined()
  expect(readPrAction('mcp__acme-github__get_new_pull_requests', {})).toBeUndefined()
  expect(readPrAction('mcp__github__pulls', { action: 'list', type: 'open' })).toBeUndefined()
})

test('mcp r19: tool-name verbs, and what stays held after the narrowing', async () => {
  expect(readPrAction('mcp__acme-github__submit_pull_request', {})).toMatchObject({ action: 'create', isUnknown: true })
  expect(readPrAction('mcp__acme-github__enable_pr_auto_merge', {})).toMatchObject({ action: 'merge', isUnknown: true })
  expect(readPrAction('mcp__plugin_github_github__merge_pull_request', { pullNumber: 3 })).toMatchObject({ action: 'merge' })
  expect(readPrAction('mcp__github__rest', { method: 'PUT', path: '/repos/o/r/pulls/1/merge' })).toMatchObject({ action: 'merge' })
  expect(readPrAction('mcp__acme-github__tool', { tool: 'merge_pull_request' })).toMatchObject({ action: 'merge' })
  expect(readPrAction('mcp__github__pulls', { title: 't', head: 'h', base: 'b', action: 'create' })).toMatchObject({ action: 'create' })
})

test('mcp: reads, reviews and long prose stay free', async () => {
  expect(readPrAction('mcp__plugin_github_github__pull_request_read', { method: 'get', pullNumber: 1 })).toBeUndefined()
  expect(readPrAction('mcp__acme-github__list_merged', {})).toBeUndefined()
  expect(readPrAction('mcp__plugin_github_github__create_pull_request_review', { body: 'x' })).toBeUndefined()
  expect(readPrAction('mcp__claude_ai_github-graphql-mcp__manage_pull_requests', { action: 'list' })).toBeUndefined()
  expect(readPrAction('mcp__acme-github__pulls', { body: 'please merge this later, it will create a pull request when the long prose runs on and on'.padEnd(130, '.') })).toBeUndefined()
})

// Fix round 4 (R20): here-strings are not heredocs; shell-fed heredocs and nested MCP operations are read.

const mergeCmd = 'gh pr ' + 'merge 5'
const createCmd = 'gh pr ' + 'create'

test('bash r20: here-strings and arithmetic shifts are not heredocs', async () => {
  expect(bash('cat <<< "hello"\n' + mergeCmd)).toMatchObject({ action: 'merge', number: 5 })
  expect(bash('cat <<<hello\n' + mergeCmd)).toMatchObject({ action: 'merge', number: 5 })
  expect(bash('echo $((1<<2))\n' + mergeCmd)).toMatchObject({ action: 'merge', number: 5 })
})

test('bash r20: heredoc bodies fed to a shell are read; bodies written to a file are not', async () => {
  expect(bash('bash <<EOF\n' + mergeCmd + '\nEOF')).toMatchObject({ action: 'merge', number: 5 })
  expect(bash("bash -s <<'EOF'\n" + createCmd + '\nEOF')).toMatchObject({ action: 'create' })
  expect(bash('ssh h <<EOF\n' + mergeCmd + '\nEOF')).toMatchObject({ action: 'merge', number: 5 })
  expect(bash('cat <<EOF | bash\n' + mergeCmd + '\nEOF')).toMatchObject({ action: 'merge', number: 5 })
  expect(bash('cat > notes.md <<EOF\n' + mergeCmd + '\nEOF')).toBeUndefined()
  expect(bash("git commit -F - <<'EOF'\nsubject\n\n" + createCmd + ' --base dev\nEOF')).toBeUndefined()
})

test('mcp r20: operation keys at any depth, more key names, and endpoint paths', async () => {
  const call = { method: 'tools/call', params: { name: 'merge_pull_request', arguments: { pullNumber: 5 } } }
  expect(readPrAction('mcp__github__tools', call)).toMatchObject({ action: 'merge', isUnknown: true })
  expect(readPrAction('mcp__acme-github__run', { action: 'x', command: 'pr create' })).toMatchObject({ action: 'create', isUnknown: true })
  expect(readPrAction('mcp__github__pulls', { verb: 'merge', pull_number: 3 })).toMatchObject({ action: 'merge' })
  expect(readPrAction('mcp__github__call', { endpoint: 'PUT /repos/o/r/pulls/2/merge' })).toMatchObject({ action: 'merge' })
})

test('mcp r20: open and new still yield to a primary key', async () => {
  expect(readPrAction('mcp__github__pulls', { action: 'list', type: 'open' })).toBeUndefined()
  expect(readPrAction('mcp__plugin_github_github__list_pull_requests', { state: 'open' })).toBeUndefined()
})

test('R1-8: the author association is read from either spelling, and only write access or the roster is kept', async () => {
  const [review] = readReviews(JSON.stringify([{ id: 1, user: { login: 'a' }, body: 'x', state: 'COMMENTED', author_association: 'MEMBER' }]))
  const [inline] = readInlineComments(JSON.stringify([{ id: 2, user: { login: 'b' }, body: 'x', authorAssociation: 'NONE' }]))
  const [comment] = readIssueComments(JSON.stringify([{ id: 3, user: { login: 'c' }, body: 'x' }]))
  expect(review?.association).toBe('MEMBER')
  expect(inline?.association).toBe('NONE')
  expect(comment?.association).toBeUndefined()
  const roster = { reviewers: ['b'], checks: [], requestReview: ['copilot'], trusted: [] }
  const one = (reviewer: string, association?: string) => ({ ...(comment as Feedback), reviewer, ...(association === undefined ? {} : { association }) })
  expect(['OWNER', 'MEMBER', 'COLLABORATOR'].every(each => isTrusted(one('x', each), undefined))).toBe(true)
  expect(isTrusted(one('x', 'CONTRIBUTOR'), undefined)).toBe(false)
  expect(isTrusted(one('x', 'NONE'), roster)).toBe(false)
  expect(isTrusted(one('b', 'NONE'), roster)).toBe(true)
  expect(isTrusted(one('copilot', 'NONE'), roster)).toBe(true)
  // A row without an association is kept: its text is still fenced.
  expect(isTrusted(one('x'), undefined)).toBe(true)
})

test('F3: a requestReview name keeps the bot that posts for it, and nothing more', async () => {
  const [base] = readIssueComments(JSON.stringify([{ id: 3, user: { login: 'c' }, body: 'x', author_association: 'NONE' }]))
  const by = (reviewer: string): Feedback => ({ ...(base as Feedback), reviewer })
  const roster = { reviewers: [], checks: [], requestReview: ['copilot'], trusted: [] }
  expect(isTrusted(by('copilot-pull-request-reviewer[bot]'), roster)).toBe(true)
  expect(isTrusted(by('copilot[bot]'), roster)).toBe(true)
  expect(isTrusted(by('copilot'), roster)).toBe(true)
  // Not over-matched: a human login with the prefix, a longer bot name, a bot whose name only contains it.
  expect(isTrusted(by('copilot-fan'), roster)).toBe(false)
  expect(isTrusted(by('copilotx[bot]'), roster)).toBe(false)
  expect(isTrusted(by('my-copilot[bot]'), roster)).toBe(false)
  expect(isTrusted(by('copilot-pull-request-reviewer'), roster)).toBe(false)
})

test('R83: only positive no-action evidence settles a review (review G2-2)', async () => {
  // Untagged but actionable: never settled.
  expect(isNoAction('COMMENTED', 'The reset path deletes the pending findings. Preserve them before archiving.')).toBe(false)
  // Clean approvals.
  expect(isNoAction('APPROVED', '')).toBe(true)
  expect(isNoAction('APPROVED', 'LGTM')).toBe(true)
  expect(isNoAction('COMMENTED', 'No actionable findings in this diff.')).toBe(true)
  expect(isNoAction('COMMENTED', 'Reviewed 1d4fa73 against main. No actionable findings in this roadmap-only diff.')).toBe(true)
  expect(isNoAction('COMMENTED', '## No blocking findings 🎉')).toBe(true)
  expect(isNoAction('APPROVED', 'Thanks!')).toBe(true)
  // The verdict leads the body, and what follows it is scanned for a request (Adam's ruling of 2026-10-27, discussion #15 item 33).
  // This case was asserted false while the whole body had to be no-action forms: a scope note asks for nothing, so it settles now.
  expect(isNoAction('COMMENTED', 'Reviewed 1d4fa73 against main. No actionable findings in this roadmap-only diff.\n\nScope: docs only.')).toBe(true)
  expect(isNoAction('COMMENTED', 'LGTM. Preserve the pending findings before archiving.')).toBe(false)
  expect(isNoAction('APPROVED', 'LGTM. Preserve the pending findings before archiving.')).toBe(false)
  expect(isNoAction('COMMENTED', 'LGTM. Reset still deletes pending findings.')).toBe(false)
  expect(isNoAction('APPROVED', 'LGTM, the cache is never cleared')).toBe(false)
  expect(isNoAction('COMMENTED', 'No blocking findings.\n\nHowever, the cache is never cleared.')).toBe(false)
  expect(isNoAction('COMMENTED', 'Thanks!')).toBe(false)
  // A trailing scope phrase is a fixed shape, not any run of words (round 2): the rest of the sentence is a finding.
  expect(isNoAction('COMMENTED', 'No actionable findings in this PR but the cache is never cleared')).toBe(false)
  expect(isNoAction('COMMENTED', 'No blocking issues for this change and the reset deletes pending findings')).toBe(false)
  // Approval text mixed with a requested fix.
  expect(isNoAction('APPROVED', 'LGTM, but please rename X')).toBe(false)
  expect(isNoAction('COMMENTED', 'No blocking findings. You should add a test.')).toBe(false)
  expect(isNoAction('APPROVED', 'LGTM. Should we also cover the retry path?')).toBe(false)
  expect(isNoAction('COMMENTED', 'No blocking findings, however the cache is never cleared.')).toBe(false)
  // A severity tag or a strong word means there is something to act on.
  expect(isNoAction('COMMENTED', 'No blocking findings; one P2 note inline.')).toBe(false)
  expect(isNoAction('CHANGES_REQUESTED', 'LGTM')).toBe(false)
})

test('item 33: the forms the reviewers in use write settle, with the head they name and the validation they show', async () => {
  // Every one of these was triaged as a finding by 1.5.0 on cookbook PRs 3785, 3748 and 3749.
  expect(isNoAction('COMMENTED', 'No blocking findings remain at `8dba6cb`.')).toBe(true)
  expect(isNoAction('COMMENTED', 'No blocking findings remain at `6f53e1a`.')).toBe(true)
  expect(isNoAction('COMMENTED', 'No further findings in the delta since 61c98ff..8dba6cb.')).toBe(true)
  expect(isNoAction(undefined, 'No changes needed.', 'comment')).toBe(true)
  expect(isNoAction(undefined, 'No changes needed on this delta.', 'comment')).toBe(true)
  expect(isNoAction(undefined, 'Ready to merge; no actionable issues were found.', 'comment')).toBe(true)
  expect(isNoAction(undefined, 'No additional branch change is needed.', 'comment')).toBe(true)
  // A review that shows the validation it ran still settles: the lines after the verdict ask for nothing.
  const shown = 'No blocking findings.\n\n- strict harness plan QA: 24 tasks, 0 blockers\n- all 200 harness tests passed\n- Prettier passed'
  expect(isNoAction('COMMENTED', shown)).toBe(true)
  // A comment carries no state of its own, and still needs a settling verdict, not only a polite line.
  expect(isNoAction(undefined, 'Thanks!', 'comment')).toBe(false)
  expect(isNoAction(undefined, '', 'comment')).toBe(false)
  // A request after the verdict still goes to triage, however the verdict reads.
  expect(isNoAction(undefined, 'No changes needed.\n\nHowever, the cache is never cleared.', 'comment')).toBe(false)
  expect(isNoAction('COMMENTED', 'No blocking findings remain at `8dba6cb`.\n\nPlease rename the flag.')).toBe(false)
})

test('PR #32 review: a severity the reviewer tagged after a settling verdict is a finding, through every reader', async () => {
  const tagged = 'No blocking findings.\n\n[P1] The reset deletes pending findings.'
  for (let i = 0; i < 2; i++) {
    // Twice over: a global tag regex would keep its position between calls and miss the tag on the second.
    expect(isNoAction('COMMENTED', tagged)).toBe(false)
    expect(isNoAction('APPROVED', tagged)).toBe(false)
    expect(isNoAction(undefined, tagged, 'comment')).toBe(false)
    expect(isNoAction(undefined, tagged, 'inline')).toBe(false)
  }
  expect(isNoAction('COMMENTED', 'No blocking findings.\n\n- P2: the flag is never read')).toBe(false)
  expect(isNoAction('COMMENTED', 'Ready to merge.\n\n**P3** typo in the README')).toBe(false)
  const at = '1970-01-01T00:01:00Z'
  const [review] = readReviews(JSON.stringify([{ id: 1, user: { login: 'a' }, body: tagged, state: 'COMMENTED', commit_id: 'h', submitted_at: at }]))
  const [comment] = readIssueComments(JSON.stringify([{ id: 2, user: { login: 'a' }, body: tagged, created_at: at }]))
  const [inline] = readInlineComments(JSON.stringify([{ id: 3, user: { login: 'a' }, body: tagged, path: 'x.ts', line: 1, created_at: at }]))
  expect([review?.isFinding, comment?.isFinding, inline?.isFinding]).toEqual([true, true, true])
  // A genuine multi-line approval with no tag still settles in all three.
  const plain = 'No blocking findings.\n\n- all 700 tests passed\n- lint clean'
  const [r2] = readReviews(JSON.stringify([{ id: 4, user: { login: 'a' }, body: plain, state: 'COMMENTED', commit_id: 'h', submitted_at: at }]))
  const [c2] = readIssueComments(JSON.stringify([{ id: 5, user: { login: 'a' }, body: plain, created_at: at }]))
  const [i2] = readInlineComments(JSON.stringify([{ id: 6, user: { login: 'a' }, body: plain, path: 'x.ts', line: 1, created_at: at }]))
  expect([r2?.isFinding, c2?.isFinding, i2?.isFinding]).toEqual([false, false, false])
})

test('item 33: a security word under a negation raises no security finding', async () => {
  // The Independent Claude review's own words on cookbook PR 3785, rated a security P1 by 1.5.0.
  expect(severityHint('Mechanical, internally consistent, no code paths in auth/proxy/validation/CI/deps - nothing to fix.').isSecurity).toBe(false)
  expect(severityHint('No touches to security/proxy/validation, auth, Dockerfiles, CI, or dependency manifests.').isSecurity).toBe(false)
  expect(severityHint('Conclusion: no blocking correctness, security, regression, testing, or maintainability findings.').isSecurity).toBe(false)
  expect(severityHint('No application, authentication, proxy, dependency, deployment, or runtime code changes in this PR.').isSecurity).toBe(false)
  // A real claim still raises it, including one that sits beside a negated line.
  expect(severityHint('The token leaks into the logs: a credential in plain text.').isSecurity).toBe(true)
  expect(severityHint('No changes to CI.\n\nThe session secret is logged on every request.').isSecurity).toBe(true)
  expect(severityHint('**P1** SQL injection').isSecurity).toBe(true)
  // A negated mitigation is the hole itself, and a denial covers only its own sentence (PR #32 review).
  expect(severityHint('[P1] No escaping is performed, allowing SQL injection.').isSecurity).toBe(true)
  expect(severityHint('Without a CSRF token the form is open to forged posts.').isSecurity).toBe(true)
  expect(severityHint('No security issues in the UI. The API leaks a secret.')).toEqual({ severity: 'P1', isSecurity: true, isTagged: false })
  expect(severityHint('No security issues found, but the reset path leaks a credential.').isSecurity).toBe(true)
  // The negation has to govern the list the security word is in, not merely share a sentence with "changes" (PR #32 review).
  expect(severityHint('[P1] No validation of credential changes is performed.')).toEqual({ severity: 'P1', isSecurity: true, isTagged: true })
  expect(severityHint('No security check guards credential changes.').isSecurity).toBe(true)
  expect(severityHint('No style issues, the secret is logged.').isSecurity).toBe(true)
  expect(severityHint('No changes to CI, the secret is logged in plain text.').isSecurity).toBe(true)
  expect(severityHint('There are no security issues in the UI.').isSecurity).toBe(false)
  // A long sentence of list-like words reads in linear time.
  const long = `No ${Array.from({ length: 400 }, (_, i) => `w${i}`).join(' ')} secret.`
  const began = Date.now()
  expect(severityHint(long).isSecurity).toBe(true)
  expect(Date.now() - began).toBeLessThan(500)
})

test('R83: readReviews marks a positive no-action review as no finding, and keeps every other body', async () => {
  const rows = readReviews(JSON.stringify([
    { id: 1, user: { login: 'a' }, body: 'No actionable findings.', state: 'COMMENTED', commit_id: 'h', submitted_at: '1970-01-01T00:01:00Z' },
    { id: 2, user: { login: 'a' }, body: 'The cache is never cleared.', state: 'COMMENTED', commit_id: 'h', submitted_at: '1970-01-01T00:01:00Z' },
    { id: 3, user: { login: 'a' }, body: 'LGTM', state: 'APPROVED', commit_id: 'h', submitted_at: '1970-01-01T00:01:00Z' },
  ]))
  expect(rows.map(one => one.isFinding)).toEqual([false, true, false])
})

test('R84: a reviewer\'s advisory label reads as a P3 tag; an explicit P0-P2 anywhere wins', async () => {
  expect(severityHint('Advisory, non-blocking:\n- rename the flag\n- add a log line')).toEqual({ severity: 'P3', isSecurity: false, isTagged: true })
  expect(severityHint('## Advisory (non-blocking)\n1. tidy the docs')).toMatchObject({ severity: 'P3', isTagged: true })
  expect(severityHint('nit: rename this')).toMatchObject({ severity: 'P3', isTagged: true })
  expect(severityHint('Advisory, non-blocking:\n- rename the flag\n- P1: the token leaks into logs')).toMatchObject({ severity: 'P1', isTagged: true })
  // Quoted inside a sentence, the word labels nothing.
  expect(severityHint('This is not the advisory note you think it is; the loop never ends.')).toMatchObject({ severity: 'P2', isTagged: false })
  // A mention in a sentence is a hint since R94.
  expect(severityHint('supersedes the outstanding P2')).toMatchObject({ severity: 'P2', isTagged: false })
  expect(severityHint('the loop never ends')).toMatchObject({ severity: 'P2', isTagged: false })
  // A label needs a mark after it (colon, comma, bracket, dash or line end): a sentence that starts with the word is not one (Task 1 review).
  expect(severityHint('Optional chaining here crashes on null')).toMatchObject({ severity: 'P2', isTagged: false })
  expect(severityHint('Advisory locks are never released')).toMatchObject({ severity: 'P2', isTagged: false })
  expect(severityHint('Nit-picking aside, this leaks')).toMatchObject({ severity: 'P3', isTagged: false })
  expect(severityHint('Optional-chaining crashes on null')).toMatchObject({ severity: 'P2', isTagged: false })
  expect(severityHint('Advisory - rename it')).toMatchObject({ severity: 'P3', isTagged: true })
  expect(severityHint('**Nit**: rename this')).toMatchObject({ severity: 'P3', isTagged: true })
})

test('R84: an advisory label counts only at the start of the body, or on every line (final review C1)', async () => {
  // A label on a later line tags nothing: the body's real finding keeps the untagged guess.
  expect(severityHint('This migration drops the users table on rollback, losing data.\n\nNit: the comment above has a typo.')).toMatchObject({ isTagged: false })
  expect(severityHint('The reset path deletes pending findings.\n\n**Optional:** add a test.')).toMatchObject({ severity: 'P2', isTagged: false })
  expect(severityHint('Race: the lock is released before the write.\n- nit: rename x')).toMatchObject({ isTagged: false })
  expect(severityHint('This is a critical bug.\n\nNit: the comment has a typo.')).toMatchObject({ severity: 'P1', isTagged: false })
  // At the start, with its heading, list marker or bold, it still tags the body.
  expect(severityHint('Advisory, non-blocking:\n- a\n- b')).toMatchObject({ severity: 'P3', isTagged: true })
  expect(severityHint('**Nit:** x')).toMatchObject({ severity: 'P3', isTagged: true })
  expect(severityHint('  - nit: rename x')).toMatchObject({ severity: 'P3', isTagged: true })
  expect(severityHint('Nit\n- rename x')).toMatchObject({ severity: 'P3', isTagged: true })
  expect(severityHint('nit: rename x\n\noptional: add a log line')).toMatchObject({ severity: 'P3', isTagged: true })
})

test('R86: required checks come from the ruleset and classic protection; anything unreadable is undefined', async () => {
  const rules = JSON.stringify([
    { type: 'pull_request', parameters: {} },
    { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check' }, { context: 'analyze (actions)' }] } },
  ])
  expect(readRequired(rules, undefined)).toEqual(['check', 'analyze (actions)'])
  expect(readRequired(rules, JSON.stringify({ contexts: ['legacy'], checks: [{ context: 'check' }] }))).toEqual(['check', 'analyze (actions)', 'legacy'])
  expect(readRequired('[]', undefined)).toEqual([])
  expect(readRequired('<html>proxy error</html>', undefined)).toBeUndefined()
  expect(readRequired('', undefined)).toBeUndefined()
  // Classic protection that answered but can't be parsed makes the whole set unknown (PR #19 review).
  expect(readRequired(rules, '<html>proxy error</html>')).toBeUndefined()
  // A malformed payload that parses is not an empty policy (gate R1-7).
  expect(readRequired(JSON.stringify([{ type: 'required_status_checks' }]), undefined)).toBeUndefined()
  expect(readRequired(JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{}] } }]), undefined)).toBeUndefined()
  expect(readRequired(rules, JSON.stringify({ message: 'Bad Gateway' }))).toBeUndefined()
  expect(readRequired(rules, 'null')).toBeUndefined()
  // Classic entries that name no check are malformed too (gate R5-4).
  expect(readRequired(rules, JSON.stringify({ contexts: [1], checks: [] }))).toBeUndefined()
  expect(readRequired(rules, JSON.stringify({ contexts: [], checks: [{}] }))).toBeUndefined()
  // A field that is there but not a list is malformed, even beside a valid one (gate R1-7, R5-4 at 3116e17).
  expect(readRequired(rules, JSON.stringify({ contexts: 42, checks: [] }))).toBeUndefined()
  expect(readRequired(rules, JSON.stringify({ contexts: [], checks: 'bad' }))).toBeUndefined()
  expect(readRequired(rules, JSON.stringify({ contexts: ['legacy'] }))).toEqual(['check', 'analyze (actions)', 'legacy'])
  // A rules row that is not a typed object is malformed too (gate R1-7 at f9e35cb); a rule of another type is skipped.
  expect(readRequired('[null]', undefined)).toBeUndefined()
  expect(readRequired('[{}]', undefined)).toBeUndefined()
  expect(readRequired('["x"]', undefined)).toBeUndefined()
  expect(readRequired(JSON.stringify([{ type: 'pull_request', parameters: {} }]), undefined)).toEqual([])
})

test('R110: a required check keeps the app its rule names; absent, null and classic\'s -1 name none', async () => {
  const rules = JSON.stringify([
    { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check', integration_id: 15368 }, { context: 'lint' }, { context: 'docs', integration_id: null }] } },
  ])
  expect(readRequiredChecks(rules, undefined)).toEqual([{ context: 'check', app: 15368 }, { context: 'lint' }, { context: 'docs' }])
  // The names are what they were (R86): one per check, whichever app must report it.
  expect(readRequired(rules, undefined)).toEqual(['check', 'lint', 'docs'])
  // Classic protection names the app as `app_id`; -1 is its "any app". `contexts` repeats the names `checks` lists.
  const classic = JSON.stringify({ contexts: ['build', 'legacy', 'old'], checks: [{ context: 'build', app_id: 99 }, { context: 'legacy', app_id: -1 }, { context: 'any', app_id: null }] })
  expect(readRequiredChecks('[]', classic)).toEqual([{ context: 'old' }, { context: 'build', app: 99 }, { context: 'legacy' }, { context: 'any' }])
  // The same check required twice is one requirement; the same name from two apps is two.
  const twice = JSON.stringify([
    { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check', integration_id: 15368 }, { context: 'check', integration_id: 7 }] } },
  ])
  expect(readRequiredChecks(twice, JSON.stringify({ contexts: [], checks: [{ context: 'check', app_id: 15368 }] }))).toEqual([{ context: 'check', app: 15368 }, { context: 'check', app: 7 }])
  // -1 is classic protection's word alone: in a ruleset it is no app's id (PR #68 review).
  expect(readRequiredChecks(JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check', integration_id: -1 }] } }]), undefined)).toBeUndefined()
  // An app that is not a positive whole number is a malformed payload, not "any app": every check then counts as required.
  for (const bad of ['15368', 0, -2, 1.5, {}, true]) {
    const one = JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check', integration_id: bad }] } }])
    expect(readRequiredChecks(one, undefined)).toBeUndefined()
    expect(readRequired(one, undefined)).toBeUndefined()
    expect(readRequiredChecks('[]', JSON.stringify({ contexts: [], checks: [{ context: 'check', app_id: bad }] }))).toBeUndefined()
  }
})

test('R110: a check run keeps its app, and another app\'s run does not finish a check bound to an app', async () => {
  const runs = JSON.stringify({ check_runs: [{ name: 'check', status: 'completed', conclusion: 'success', app: { id: 99 } }, { name: 'old', status: 'queued', conclusion: null }] })
  expect(readCheckRuns(runs)).toEqual([{ name: 'check', status: 'completed', conclusion: 'success', app: 99 }, { name: 'old', status: 'queued', conclusion: null }])
  const at = { ...base, feedback: [], now: 60_000 }
  const from = (app: number, status = 'completed') => ({ name: 'check', status, conclusion: status === 'completed' ? 'success' : null, app })
  const bound = [{ context: 'check', app: 15368 }]
  expect(collectionDone({ ...at, required: bound, checks: [from(99)] })).toMatchObject({ isDone: false, missing: ['check'] })
  expect(collectionDone({ ...at, required: bound, checks: [from(99), from(15368, 'in_progress')] })).toMatchObject({ isDone: false, missing: ['check'] })
  expect(collectionDone({ ...at, required: bound, checks: [from(99), from(15368)] })).toMatchObject({ isDone: true, isComplete: true })
  // By name, as before, where the rule names no app.
  expect(collectionDone({ ...at, required: [{ context: 'check' }], checks: [from(99)] })).toMatchObject({ isDone: true, isComplete: true })
  // A commit status carries no app in this read: it ends the wait by name, and the standing asks who posted it.
  const status = readStatuses(JSON.stringify({ statuses: [{ context: 'check', state: 'success' }] })).map(one => ({ ...one, isStatus: true }))
  expect(collectionDone({ ...at, required: bound, checks: status })).toMatchObject({ isDone: true, isComplete: true })
  // A check run GitHub names no app for is not a commit status: it does not end the wait for the bound app (PR #68 review).
  const nameless = readCheckRuns(JSON.stringify({ check_runs: [{ name: 'check', status: 'completed', conclusion: 'success', app: null }] }))
  expect(collectionDone({ ...at, required: bound, checks: nameless })).toMatchObject({ isDone: false, missing: ['check'] })
  expect(collectionDone({ ...at, required: bound, checks: [...nameless, ...status] })).toMatchObject({ isDone: true, isComplete: true })
})

test('R110: the rollup reads each check with its source, by gh pr checks\'s buckets, the latest run of a name per workflow, event and app', async () => {
  const run = (name: string, state: string, app: number | null, more: object = {}) => ({
    __typename: 'CheckRun',
    name,
    status: ['QUEUED', 'IN_PROGRESS'].includes(state) ? state : 'COMPLETED',
    conclusion: ['QUEUED', 'IN_PROGRESS'].includes(state) ? null : state,
    startedAt: '2026-11-13T12:00:00Z',
    checkSuite: { app: app === null ? null : { databaseId: app }, workflowRun: null },
    ...more,
  })
  const head = (statusCheckRollup: unknown, oid: unknown = 'aaa') =>
    JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid, statusCheckRollup } }] } } } } })
  const page = (nodes: unknown[], oid = 'aaa') => head({ contexts: { nodes } }, oid)
  const ci = { event: 'pull_request', workflow: { name: 'CI' } }
  const text =
    page([
      run('check', 'FAILURE', 15368, { checkSuite: { app: { databaseId: 15368 }, workflowRun: ci }, startedAt: '2026-11-13T12:00:00Z' }),
      run('check', 'SUCCESS', 15368, { checkSuite: { app: { databaseId: 15368 }, workflowRun: ci }, startedAt: '2026-11-13T13:00:00Z' }),
      run('check', 'SUCCESS', 99),
      run('skip', 'SKIPPED', 1),
      run('neutral', 'NEUTRAL', 1),
      run('stop', 'CANCELLED', 1),
    ]) +
    page([
      run('late', 'TIMED_OUT', 1),
      run('ask', 'ACTION_REQUIRED', 1),
      run('wait', 'QUEUED', null),
      run('stale', 'STALE', 1),
      null,
      { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS', creator: { __typename: 'Bot', login: 'vercel' } },
      { __typename: 'StatusContext', context: 'jenkins', state: 'PENDING', creator: { __typename: 'User', login: 'adam' } },
      { __typename: 'StatusContext', context: 'bare', state: 'ERROR', creator: null },
    ])
  expect(readSources(text).heads).toEqual(['aaa'])
  expect(readSources(text).sources).toEqual([
    { name: 'check', bucket: 'pass', app: 15368 },
    { name: 'check', bucket: 'pass', app: 99 },
    { name: 'skip', bucket: 'skipping', app: 1 },
    { name: 'neutral', bucket: 'skipping', app: 1 },
    { name: 'stop', bucket: 'cancel', app: 1 },
    { name: 'late', bucket: 'fail', app: 1 },
    { name: 'ask', bucket: 'fail', app: 1 },
    { name: 'wait', bucket: 'pending' },
    { name: 'stale', bucket: 'pending', app: 1 },
    { name: 'deploy', bucket: 'pass', bot: 'vercel' },
    { name: 'jenkins', bucket: 'pending' },
    { name: 'bare', bucket: 'fail' },
  ])
  // A head with no checks has no rollup; anything that is not the rollup is unreadable.
  expect(readSources(head(null))).toEqual({ heads: ['aaa'], sources: [] })
  // A rerun still queued has no start time, so nothing says it is older than the run that passed: both rows stay (PR #68 review).
  const passed = run('check', 'SUCCESS', 15368, { checkSuite: { app: { databaseId: 15368 }, workflowRun: ci } })
  const queued = run('check', 'QUEUED', 15368, { checkSuite: { app: { databaseId: 15368 }, workflowRun: ci }, startedAt: null })
  for (const nodes of [[passed, queued], [queued, passed]]) {
    expect(readSources(page(nodes)).sources).toEqual([{ name: 'check', bucket: 'pass', app: 15368 }, { name: 'check', bucket: 'pending', app: 15368 }])
  }
  // Each page names the commit it answered for: two commits mean a push landed between pages, and a page without one is not the rollup.
  expect(readSources(page([passed]) + page([queued], 'bbb')).heads).toEqual(['aaa', 'bbb'])
  expect(() => readSources(head(null, null))).toThrow()
  // A page whose rollup is there but lists no rows is not half an answer: the rows it hid may be the failing ones (PR #68 review).
  for (const bad of [{ contexts: { nodes: {} } }, { contexts: {} }, {}, { contexts: { nodes: ['x'] } }]) {
    expect(() => readSources(page([passed]) + head(bad))).toThrow()
  }
  expect(readSources('').heads).toEqual([])
  expect(() => readSources(JSON.stringify({ data: { repository: { pullRequest: null } } }))).toThrow()
  expect(() => readSources(JSON.stringify({ message: 'Bad credentials' }))).toThrow()
  expect(() => readSources('<html>proxy error</html>')).toThrow()
})

test('R111: a workflows rule requires its workflow files, each in its repository; a rule that can\'t be read is undefined', async () => {
  const rule = (parameters: unknown) =>
    JSON.stringify([{ type: 'pull_request', parameters: {} }, { type: 'workflows', ruleset_source_type: 'Organization', ruleset_source: 'acme', ruleset_id: 42, parameters }])
  // GitHub's documented shape: the file, the ref and commit it is read at, and the repository that holds it.
  const one = { path: '.github/workflows/policy.yml', ref: 'refs/heads/main', repository_id: 1296269, sha: 'c'.repeat(40) }
  const listed = { do_not_enforce_on_create: false, workflows: [one, { path: '.github/workflows/scan.yml', repository_id: 5 }, one] }
  expect(readRequiredWorkflows(rule(listed))).toEqual([{ path: '.github/workflows/policy.yml', repositoryId: 1296269, ref: one.ref, sha: one.sha }, { path: '.github/workflows/scan.yml', repositoryId: 5 }])
  // The same file name in two repositories is two workflows (PR #70 review).
  const twice = readRequiredWorkflows(rule({ workflows: [one, { ...one, repository_id: 5 }] }))
  expect(twice).toEqual([
    { path: one.path, repositoryId: 1296269, ref: one.ref, sha: one.sha },
    { path: one.path, repositoryId: 5, ref: one.ref, sha: one.sha },
  ])
  expect(readRequiredWorkflows(JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check' }] } }]))).toEqual([])
  expect(readRequiredWorkflows('[]')).toEqual([])
  // The rule names no check context, so the names a base requires are what they were (R86).
  expect(readRequired(rule(listed), undefined)).toEqual([])
  // A workflows rule without its list, or with an entry that names no file or no repository, is a malformed payload, not an empty policy.
  const entries = [{}, { path: '', repository_id: 5 }, { path: 7, repository_id: 5 }, { path: 'x.yml' }, { path: 'x.yml', repository_id: '5' }, { path: 'x.yml', repository_id: 0 }, null, 'x.yml']
  for (const bad of [undefined, null, {}, { workflows: 'x' }, ...entries.map(entry => ({ workflows: [entry] }))]) {
    expect(readRequiredWorkflows(rule(bad))).toBeUndefined()
  }
  for (const bad of ['<html>proxy error</html>', '', '{}', '[null]', '[{}]']) expect(readRequiredWorkflows(bad)).toBeUndefined()
  // A run names its file by the rule's own path; the longer form GitHub writes elsewhere reads as that path too.
  expect(isWorkflowFile('.github/workflows/policy.yml', '.github/workflows/policy.yml')).toBe(true)
  expect(isWorkflowFile('acme/central/.github/workflows/policy.yml@refs/heads/main', '.github/workflows/policy.yml')).toBe(true)
  expect(isWorkflowFile('.github/workflows/policy.yml', '/.github/workflows/policy.yml')).toBe(true)
  expect(isWorkflowFile('.github/workflows/my-policy.yml', '.github/workflows/policy.yml')).toBe(false)
  expect(isWorkflowFile('.github/workflows/policy.yml', '.github/workflows/scan.yml')).toBe(false)
  // A file name may hold an `@`: the path is compared as it stands before a ref is cut from the longer form (PR #70 review).
  expect(isWorkflowFile('.github/workflows/policy@v2.yml', '.github/workflows/policy@v2.yml')).toBe(true)
  expect(isWorkflowFile('acme/central/.github/workflows/policy@v2.yml@refs/heads/main', '.github/workflows/policy@v2.yml')).toBe(true)
  expect(isWorkflowFile('acme/central/.github/workflows/policy.yml', '.github/workflows/policy.yml')).toBe(true)
  expect(isWorkflowFile('.github/workflows/policy.yml@v2', '.github/workflows/policy.yml')).toBe(false)
})

test('R111 (PR #70 review): where every reported row must finish, a running row is waited for beside a finished one of its name', async () => {
  const at = { ...base, feedback: [], now: 60_000 }
  const row = (name: string, status: string) => ({ name, status, conclusion: status === 'completed' ? 'success' : null })
  const both = [row('scan', 'completed'), row('scan', 'in_progress')]
  // By name, the finished row answers for the running one; row by row, it does not.
  expect(collectionDone({ ...at, required: ['scan'], checks: both })).toMatchObject({ isDone: true, isComplete: true })
  expect(collectionDone({ ...at, required: [], everyRow: true, checks: both })).toMatchObject({ isDone: false, missing: ['scan'] })
  expect(collectionDone({ ...at, required: [], everyRow: true, checks: [row('scan', 'completed'), row('scan', 'completed')] })).toMatchObject({ isDone: true, isComplete: true })
  // The checks the base requires by name or by app are still waited for beside the rows.
  expect(collectionDone({ ...at, required: [{ context: 'check', app: 15368 }], everyRow: true, checks: [row('scan', 'completed')] })).toMatchObject({ isDone: false, missing: ['check'] })
  // No rows and nothing required: the quiet window decides, as before.
  expect(collectionDone({ ...at, required: [], everyRow: true, checks: [] })).toMatchObject({ isDone: false })
})

test('R111: the rollup keeps the workflow file of each check run, and the repository that stores it, when the query asks for them', async () => {
  expect(SOURCES_WITH_FILES_QUERY).toContain('workflowRun { event workflow { name } file { path repositoryName repositoryFileUrl } }')
  expect(SOURCES_QUERY).not.toContain('file {')
  const run = (name: string, file: { path: string; repositoryName: string } | undefined, conclusion = 'SUCCESS', startedAt = '2026-11-13T12:00:00Z') => ({
    __typename: 'CheckRun',
    name,
    status: 'COMPLETED',
    conclusion,
    startedAt,
    checkSuite: { app: { databaseId: 15368 }, workflowRun: { event: 'pull_request', workflow: { name: 'CI' }, ...(file === undefined ? {} : { file }) } },
  })
  const page = (nodes: unknown[]) =>
    JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: 'aaa', statusCheckRollup: { contexts: { nodes } } } }] } } } } })
  const policy = { path: '.github/workflows/policy.yml', repositoryName: 'acme/central' }
  const nodes = [run('scan', policy), run('lint', undefined), { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS', creator: null }]
  expect(readSources(page(nodes)).sources).toEqual([
    { name: 'scan', bucket: 'pass', app: 15368, workflow: '.github/workflows/policy.yml', workflowRepo: 'acme/central', workflowEvent: 'pull_request' },
    { name: 'lint', bucket: 'pass', app: 15368 },
    { name: 'deploy', bucket: 'pass' },
  ])
  // Two files with one workflow name, event and job name are two rows, the older run included: the required file's run is not
  // dropped for the other's newer one, nor one repository's for another's at the same path (PR #70 review).
  const own = { path: '.github/workflows/ci.yml', repositoryName: 'me/repo' }
  const twin = { path: '.github/workflows/policy.yml', repositoryName: 'me/repo' }
  const rows = [
    run('scan', own, 'SUCCESS', '2026-11-13T13:00:00Z'),
    run('scan', twin, 'SUCCESS', '2026-11-13T12:30:00Z'),
    run('scan', policy, 'FAILURE', '2026-11-13T12:00:00Z'),
  ]
  expect(readSources(page(rows)).sources).toEqual([
    { name: 'scan', bucket: 'pass', app: 15368, workflow: '.github/workflows/ci.yml', workflowRepo: 'me/repo', workflowEvent: 'pull_request' },
    { name: 'scan', bucket: 'pass', app: 15368, workflow: '.github/workflows/policy.yml', workflowRepo: 'me/repo', workflowEvent: 'pull_request' },
    { name: 'scan', bucket: 'fail', app: 15368, workflow: '.github/workflows/policy.yml', workflowRepo: 'acme/central', workflowEvent: 'pull_request' },
  ])
  // A rerun of the same file still takes the earlier run's place.
  expect(readSources(page([run('scan', policy, 'FAILURE'), run('scan', policy, 'SUCCESS', '2026-11-13T13:00:00Z')])).sources).toEqual([
    { name: 'scan', bucket: 'pass', app: 15368, workflow: '.github/workflows/policy.yml', workflowRepo: 'acme/central', workflowEvent: 'pull_request' },
  ])
})

test('R87: hasOtherSteps sees steps chained with a PR command, not text inside quotes, $(…) or a heredoc body', async () => {
  expect(hasOtherSteps('gh pr create --base dev --title "a; b && c"')).toBe(false)
  expect(hasOtherSteps('gh pr create --base dev --body "$(cat body.md)"')).toBe(false)
  expect(hasOtherSteps('cd /repo && gh pr create --base dev')).toBe(false)
  expect(hasOtherSteps("gh pr create --base dev --body-file - <<'EOF'\nline one; two\nEOF")).toBe(false)
  expect(hasOtherSteps("cat > body.md <<'EOF'\nSummary\nEOF\ngh pr create --base dev --body-file body.md")).toBe(true)
  expect(hasOtherSteps('git push -u origin HEAD && gh pr create --base dev')).toBe(true)
  expect(hasOtherSteps('gh pr merge 1 --squash; git checkout dev')).toBe(true)
})

test('R94: a tag is a token standing alone; any other P0-P3 mention is a hint', async () => {
  for (const body of ['[P2] the cache is never cleared', '(P2) the cache is never cleared', '**P2** the cache', '**P2:** the cache', 'P2: the cache',
    'P2 - the cache', '  - P2: the cache', '1. P2: the cache', '![P2 Badge](https://img.shields.io/badge/P2-yellow) the cache', 'Intro line\nP2: the cache']) {
    expect(severityHint(body)).toEqual({ severity: 'P2', isSecurity: false, isTagged: true })
  }
  // The gate's own words on PR #20: a mention, not the reviewer's tag.
  expect(severityHint('Same as G7-2 [P2 thread]: fixed in abc1234')).toEqual({ severity: 'P2', isSecurity: false, isTagged: false })
  expect(severityHint('supersedes the outstanding P2')).toEqual({ severity: 'P2', isSecurity: false, isTagged: false })
  expect(severityHint('P2s are fine here')).toMatchObject({ isTagged: false })
  // The most severe tag still wins, and a tag beats a mention.
  expect(severityHint('[P3] tidy\n- P1: the token leaks into logs')).toMatchObject({ severity: 'P1', isTagged: true })
  expect(severityHint('[P3] tidy; see the earlier P1')).toMatchObject({ severity: 'P3', isTagged: true })
  // A security mention never reads below P2 unless the reviewer tagged it.
  expect(severityHint('this was a P3 but it leaks a secret')).toEqual({ severity: 'P2', isSecurity: true, isTagged: false })
  expect(severityHint('[P3] the secret name is misspelt')).toEqual({ severity: 'P3', isSecurity: true, isTagged: true })
})

test('R89: required checks need a completed run on the head; a check that is not required is not waited for', async () => {
  const running = (name: string) => ({ name, status: 'in_progress', conclusion: null })
  const completed = (name: string) => ({ name, status: 'completed', conclusion: 'success' })
  const both = [completed('ci'), running('preview')]
  const at = { ...base, feedback: [], now: 60_000 }
  expect(collectionDone({ ...at, required: ['ci'], checks: both })).toMatchObject({ isDone: true, isComplete: true })
  // A required check with no run yet is missing.
  expect(collectionDone({ ...at, required: ['ci', 'analyze'], checks: [completed('ci')] })).toMatchObject({ isDone: false, missing: ['analyze'] })
  expect(collectionDone({ ...at, required: 'unknown', checks: both })).toMatchObject({ isDone: false, missing: ['preview'] })
  // With a roster, a required check is waited for too.
  const roster = { reviewers: ['claude[bot]'], checks: [], requestReview: [], trusted: [] }
  const reviewed = { ...at, roster, feedback: [fb('claude[bot]', 'b')] }
  expect(collectionDone({ ...reviewed, required: ['ci'], checks: [running('ci')] })).toMatchObject({ isDone: false, missing: ['ci'] })
  // The cap still ends it.
  expect(collectionDone({ ...at, required: ['analyze'], checks: [], now: 1_200_000 })).toMatchObject({ isDone: true, isComplete: false, missing: ['analyze'] })
})

test('R89: a pending review request holds collection until that reviewer reviews the head; this machine\'s login is never waited for', async () => {
  const req = { ...base, required: [] as string[], checks: [], now: 60_000 }
  expect(collectionDone({ ...req, requested: ['alice'], feedback: [] })).toMatchObject({ isDone: false, missing: ['alice'] })
  // A review of an older head does not answer the request.
  expect(collectionDone({ ...req, requested: ['alice'], feedback: [fb('alice', 'a')] }).isDone).toBe(false)
  expect(collectionDone({ ...req, requested: ['alice'], feedback: [fb('alice', 'b')] })).toMatchObject({ isDone: true, isComplete: true })
  // A GitHub App's review answers the request made to its name (F3).
  expect(collectionDone({ ...req, requested: ['copilot'], feedback: [fb('copilot-pull-request-reviewer[bot]', 'b')] }).isDone).toBe(true)
  expect(readRequested(JSON.stringify({ users: [{ login: 'alice' }, { login: 'me' }], teams: [{ slug: 'core' }] }), 'me')).toEqual(['alice'])
  expect(readRequested('{}', 'me')).toEqual([])
  expect(readRequested('<html>proxy error</html>', 'me')).toEqual([])
})

test('R89: a roster reviewer the gate asked again answers its request by covering the head as the roster counts it (#24: no wait on the cap)', async () => {
  const roster = { reviewers: ['alice'], checks: [], requestReview: ['alice'], trusted: [] }
  const req = { ...base, roster, required: [] as string[], checks: [], requested: ['alice'], now: 60_000 }
  // A comment with no commit, placed on the head by the roster's rules (a reply to a re-request, or a counted guess), covers it.
  const reply = { id: 'comment:31', kind: 'comment' as const, reviewer: 'alice', body: 'done', head: 'b', at: 10, isFinding: false }
  expect(collectionDone({ ...req, feedback: [reply] })).toMatchObject({ isDone: true, isComplete: true, covered: ['alice'] })
  // A comment on an older head does not.
  expect(collectionDone({ ...req, feedback: [{ ...reply, head: 'a' }] })).toMatchObject({ isDone: false, missing: ['alice'] })
})

test('R89: without a roster, coverage never answers a request: an inline comment GitHub moved to the head is no review of it', async () => {
  const moved = { id: 'inline:9', kind: 'inline' as const, reviewer: 'alice', body: 'nit', head: 'b', at: 10, isFinding: true }
  const req = { ...base, required: [] as string[], checks: [], requested: ['alice'], now: 60_000 }
  expect(collectionDone({ ...req, feedback: [moved] })).toMatchObject({ isDone: false, missing: ['alice'] })
})

test('an inline comment\'s head is the commit it was written on: one written on A that GitHub moved to B does not cover B', async () => {
  const written = { commit_id: 'b', original_commit_id: 'a' }
  const row = { id: 9, user: { login: 'alice' }, body: 'nit', path: 'a.ts', line: 3, created_at: '1970-01-01T00:00:10Z', ...written }
  const [read] = readInlineComments(JSON.stringify([row]))
  expect(read?.head).toBe('a')
  expect(collectionDone({ ...base, required: [], feedback: [read!], checks: [], now: 600_000 }).covered).toEqual([])
  // With no original_commit_id, commit_id stands.
  expect(readInlineComments(JSON.stringify([{ ...row, original_commit_id: undefined }]))[0]?.head).toBe('b')
})

test('R89: a commit status is a check; a final state completes it, pending does not', async () => {
  const text = JSON.stringify({ state: 'pending', statuses: [{ context: 'ci', state: 'success' }, { context: 'lint', state: 'pending' }, { state: 'error' }] })
  expect(readStatuses(text)).toEqual([
    { name: 'ci', status: 'completed', conclusion: 'success' },
    { name: 'lint', status: 'pending', conclusion: null },
  ])
  expect(collectionDone({ ...base, required: ['ci', 'lint'], feedback: [], checks: readStatuses(text), now: 60_000 })).toMatchObject({ missing: ['lint'] })
  expect(() => readStatuses('<html>proxy error</html>')).toThrow()
})
