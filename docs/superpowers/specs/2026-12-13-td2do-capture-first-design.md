# Capture each finding before deciding what its issue covers

Status: proposed for review, not implemented. Applies only to repositories enrolled in the
[proposed td2do contract](https://github.com/adamtasteslikegood/td2do/blob/fdde4246fa1ac318f94019315ec56699feab9906/docs/specs/2026-12-13-td2do-ledger-design.md)
(sections 4–9, especially 7.5 and 8.4). No change to enforcement, merge authority, the Rust CLI
or unenrolled repositories.

In `pr-lifecycle` 1.6.2 a nearby comment with similar words can inherit another finding's issue.
`mergeHolds` skips linked findings, and a named `followUp` bypasses the filing claim. Watching
`fileDone` alone would miss both. Make two changes: record every sighting before linking, then
verify what covers each surviving finding before reporting ready. **A missing receipt calls for
reconciliation, not another review.**

## 1. Capture before linking

In [round.ts](../../../pr-lifecycle/hooks/round.ts), capture findings from both paths:

- **GitHub:** at the output of `fetchFeedback`, after trust and own-reply checks but before
  `processed` or `untriagedFeedback` can hide a new report. Keep the source ID, content revision,
  thread, URL, original commit and reviewed head. `beginTriage` must account for each distinct
  defect in a comment before linking or marking the comment answered.
- **Review and challenge:** in `afterReview`, capture each finding returned by `readReview`
  before an early error/retry or clearing `pending`. Keep the invocation, role and result
  position. A partial result is evidence, not proof the head was reviewed.

Persist the lifecycle ID, allocated finding ID and initial `pr-gate:<lifecycleId>:<findingId>:1`
marker together in a durable local journal before acknowledging the input or sending anything
about it. Index by repo, lifecycle and source occurrence (including item within the result or
comment). Store the immutable `finding` observation, reviewer, location, head, severity and
bounded evidence. Append each answer, reason, reply, verification, waiver or link decision with
actor and time. Keep the corresponding `Finding.history` and journal pointer on the lifecycle.
Write intent first, then apply it idempotently; no network calls inside retried `updateRecord`
callbacks. If storage fails, hold without marking processed.

On restart recover unfinished entries, including those outside the current PR snapshot. Never
discard them on reset, archive or fallback conflict; never apply them to a replacement lifecycle.
Journal placement across worktrees is open. If a worktree cannot establish the original
entry or its owner, show it as pending, not a fresh submission. Offline capture grants no
ownership. Send `observe` for publishable findings when connected. For the same delivery,
reuse the marker and original bytes, not a reconstruction from the latest triage. Another
principal reads `byMarker` instead. Hold on a collision or missing identity; never overwrite.
A new report or material edit gets a new observation even when proved a repeat.

Keep [R90](2026-10-16-pr-lifecycle-rulings.md)'s link verification and escalation checks, but
treat `isSame` as a candidate only. Sharing coverage requires evidence of the same failure
plus either a verified `same` reference or an attributed `attach`. A branch key, title,
nearby line or broad ticket is at most `related`. Keep an independent disposition until proved
otherwise. Apply R95/R107 before export: private evidence stays local or in the existing private
path. Never publish security findings or treat a ticket as a waiver.

## 2. Reconcile before reporting ready

`fileIssues` must check **all** owed findings before `planIssues` filters out links and settled
rows. Include named and prelinked issues, recovery through `settleOwed`, and the `closeOnce`
path before archive. `processed` means answered, not covered.

1. **Resolve.** Save `observationId`; check `byMarker` and `byRef`. Only td2do mints repo
   keys. Journal the original `expect: { key, rev }` for `mint`, `attach` and marker-bound
   `link` (`key: null` if pending). This is the observation's binding revision, not the PR
   revision or a lease token. Retry unchanged: an already applied mint or attach returns the
   current binding. `observe` and observation-only `addRef` take no `expect`. Collision
   handling for `addRef` is open: never infer exclusive identity from its success. Keep
   conflicting or uncertain references pending without editing or filing issues. Carry
   Jira and Linear references without adding a synchronizer.
2. **Reuse or file.** Preserve R92's review, fix attempt and Codex check of each deferral.
   Before editing labels, verify a named or existing primary is an open GitHub Issue in scope
   that covers this defect, not a PR. For proven reuse, attach to its key or supply its `same`
   reference. For work without a key, request lookup-first `mint`. Read `get` and verify
   any existing binding via `byRef`; a named issue needs no new POST. Only the designated
   filer proceeds through `fileClaim` and `markSent` before POST.
   Keep the R96 mark alongside `td2do-sub` and `td2do-key`. Recover a lost reply by both
   td2do marks, never title. For an outage filing with only a submission mark, verify it,
   replay `observe`, `addRef` the proven issue and resolve before adding the key mark. No
   match or ambiguous reads after an uncertain POST mean hold, not another POST.
3. **Confirm.** Use marker-bound `link` with `rel: same` and the current `expect` for a missing
   primary. Read back the binding, primary and `severity:<peak>` label. Record the receipt against
   the individual finding. `fileDone`/`fileAdopt` are immutable filing history, not the current
   binding. A split from a linked-only finding uses its first filing attempt. Advance only
   for R101 replacement of a closed, unfixed issue, never to bypass a conflict; keep the marker.
   A `409 stale` writes nothing: discard the old decision, read again and hold for reconciliation.
   Never just substitute a fresher revision into an old write.

Before an effect, recheck generation, head, driver `boundary` and binding. Stand down on
refused access or lost ownership. Before `advance` reports ready and when `judgeMerge` consumes
readiness, revalidate every survivor, including inherited coverage. Hold while a disposition
or required issue receipt is missing, stale or unconfirmed. Neither `isSettledByIssue` nor
a cached key suffices. A split or detach invalidates inherited coverage, not history.
Observation replay never files. A separate continuation reads the corrected binding and reuses
the marker. No claim moves with it: only the existing relay grants and fenced `WorkBoard`
claim on the resolved key authorize WIP.

**Filing limit (open question Q14).** Two filers can both see no primary, search, then POST
before either `link`. One primary does not imply one POST. Neither a per-lifecycle claim nor
`expect` fences GitHub. Without a single designated writer across producers and a known
outcome for any prior attempt, **do not POST**. A sweep may report debt, not race the
corrector. If a correction lands during a POST, retain its result, reject the stale link and
report the extra issue; never close it automatically. The same applies to a second-primary
conflict. These rules limit retries; they cannot guarantee exactly-once GitHub writes.

### Stop conditions

- Persist the current head, round charges and evidence with the outstanding work. While only
  reconciliation is owed, show the finding, reason and next check; resume that check without
  `askAgain`, a new review or a new charge. The configured allowance (for example 2, 3 or 4)
  is not a provider cap: baselines, verification, final-head checks and late grants differ.
  Keep `decideNext` and required verification; no provider scheduling here.
- A file change alone does not unsettle an issue-backed finding (R92). A new head needs
  coverage; new evidence, escalation or a distinct finding gets its own triage. R92 can
  settle even an open non-security finding by issue. A ledger receipt is not a new waiver:
  any actual blocker, security or human hold still prevents automatic progression.
- `collectionDone` ending is not CI success. Keep `gatherStanding` and branch protections.
  Confirmed empty requirements and no checks need no wait. An absent optional roster signal
  ends at the collection cap. Bound waits for running checks; surface missing required checks
  as configuration holds and failures as failures. Unknown requirements are not confirmed
  empty: preserve required treatment of reported checks and don't infer permission to merge.

## Offline acceptance case (proposed)

Use [flow.test.ts](../../../pr-lifecycle/tests/flow.test.ts) (`world`, `toTriage`, `triaged`,
`accept`) and [filing-ledger.test.ts](../../../pr-lifecycle/tests/filing-ledger.test.ts)
(`fakeRelay`, restart fixtures) with td2do's contract fixture, not a second ledger. One covered
head, two charged rounds of two, one designated filer, no live services. Count issue creates,
not label edits. From here expect **zero** fresh review dispatches or reviewer requests, not
zero checks of new answers.

1. Defer a non-security P2 logout-cache finding A. Codex agrees. Set `w.gh.issueAnswer` to
   `lost`: GitHub creates issue 21, response lost. Stop with sent intent, no confirmed receipt.
   Restart and resume twice. Find both marks, finish the claim, verify label and link.
   **One observation, one key K, one POST, one issue, one confirmed disposition.** A missing
   label or pending ledger link must still prevent a ready report.
2. A second comment B proves the identical failure. Record its own reply and attach to K.
   C reports a second cache nearby in almost identical words and cites issue 21 as context.
   C stays pending at revision 1 and independently held. **Three observations, one key,
   still one POST.** Neither a matching title nor a named issue may settle C.
3. Inject a mistaken explicit attach of C to K, then a guarded split to L. Send a delayed
   `link` for C with `expect: { key: K, rev: 2 }`: **409 stale**, no write. Replay C:
   same observation, L at revision 3, no new history entry, issue or claim. A and B still
   resolve to K; issue 21 is untouched. C owes an issue, not a review restart.
4. After C's own eligible deferral is verified, the designated continuation checks L and
   files with C's original marker, links under `{ key: L, rev: 3 }` and confirms on resume.
   **Three observations, three traceable outcomes, two keys, two POSTs total, one primary
   each, zero claim transfers.** A missing required check still blocks merge. With no agreed
   filer, step 4 must instead stop at one POST and visible debt.

As a capture check, interrupt each input path just after journalling, with the ledger offline.
Replay the same delivery after restart: one marker and one finding per item, no lost evidence,
no new external action until reconciliation is possible.
