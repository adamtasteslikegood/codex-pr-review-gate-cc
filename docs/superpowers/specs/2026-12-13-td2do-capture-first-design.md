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
- **Review and challenge:** in `onAnswer`, after matching the live invocation and checking
  ownership, journal `readReview` findings for **each** accepted role answer before waiting
  for its sibling. Serialize acceptance with timeout: `retryLower` can clear `pending`
  without calling `afterReview`. Keep invocation, role and result position. `afterReview`
  reuses those IDs and decides coverage only for the complete set. Partial evidence survives
  a timeout but earns no completed-review credit.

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
ownership. Send only the reference-only `observe` below, even when connected at intake.
For the same delivery, reuse the marker and original bytes, not the latest triage. Another
principal reads `byMarker` instead. Hold on a collision or missing identity; never overwrite.
A new report or material edit gets a new observation even when proved a repeat.

Keep [R90](2026-10-16-pr-lifecycle-rulings.md)'s link verification and escalation checks, but
treat `isSame` as a candidate only. Sharing coverage requires evidence of the same failure
plus either a verified `same` reference or an attributed `attach`. A branch key, title,
nearby line or broad ticket is at most `related`. Keep an independent disposition until proved
otherwise.

**Security is tracked, not published.** `severityHint` is provisional: `applyAnswer` or
`withLinkedPeak` can later flag security. Separate private capture from the outbound journal.
For **every** observation, allow only the marker, kind, fixed placeholder title, finding ID,
severity, known security flag and opaque local reference. Never send the original title, text,
location or evidence in `observe`, even for an apparent non-security finding. If this form
cannot be represented, hold it pending. Compare evidence privately, not by placeholder title.

Recheck classification before replay, adding references or filing. On escalation keep the
current R107 reference-only status in the lifecycle; don't rewrite an immutable observation.
Stop public writes and quarantine any unsafe queued payload. If sensitive content was already
sent, hold and request private administrator remediation (section 7.4 `deleteObservation`
for leaked observations); never replay the leak. R95 forbids filing security issues on GitHub.
Private tracking never replaces the human waiver.

## 2. Reconcile before reporting ready

`fileIssues` must check **all** owed findings before `planIssues` filters out links and settled
rows. Include named and prelinked issues, recovery through `settleOwed`, and the `closeOnce`
path before archive. `processed` means answered, not covered.

1. **Recover uncertain attempts first.** Extend `markSent` to persist, before POST, the
   attempt ID, destination repo, submission marker, binding key and revision (or unbound),
   and the exact marks in the outgoing body. Keep the R96 mark alongside `td2do-sub` and,
   when bound, `td2do-key`. On restart search the original repo by the **sent** marks, not
   title or the key returned by today's `byMarker`. No unique verified result means hold
   without another POST. Record the outcome against that attempt, then reread the binding.
   A changed binding requires reconciliation: never carry over a receipt or replay an old
   edit, `addRef` or `link`. For an unchanged, unbound outage filing, verify the submission
   mark, replay `observe`, `addRef` the proven issue and resolve before adding the key mark.
2. **Resolve.** Save `observationId`; check `byMarker` and `byRef`. Only td2do mints repo
   keys. Journal the original `expect: { key, rev }` for `mint`, `attach` and marker-bound
   `link` (`key: null` if pending). This is the observation's binding revision, not the PR
   revision or a lease token. Retry unchanged: an already applied mint or attach returns the
   current binding. `observe` and observation-only `addRef` take no `expect`. Collision
   handling for `addRef` is open: never infer exclusive identity from its success. Keep
   conflicting or uncertain references pending without editing or filing issues. Carry
   Jira and Linear references without adding a synchronizer.
3. **Reuse or file.** Preserve R92's review, fix attempt and Codex check of each deferral.
   Before editing labels, verify a named or existing primary is an open GitHub Issue in scope
   that covers this defect, not a PR. For proven reuse, attach to its key or supply its `same`
   reference. For work without a key, request lookup-first `mint`. Read `get` and verify
   any existing binding via `byRef`; a named issue needs no new POST. Only the designated
   filer proceeds through `fileClaim` and `markSent` before POST.
4. **Confirm.** Use marker-bound `link` with `rel: same` and the current `expect` for a missing
   primary. Read back the binding, primary and `severity:<peak>` label. Record the receipt against
   the individual finding. `fileDone`/`fileAdopt` are immutable filing history, not the current
   binding. A split from a linked-only finding uses its first filing attempt, same marker.
   A `409 stale` writes nothing: discard the old decision, read again and hold for reconciliation.
   Never just substitute a fresher revision into an old write.

**Closed primary:** keep R92's reopen and read-back checks. Advancing the R101 filing
attempt does not retire a primary. If it cannot be reopened or is missing, **stop before
any replacement POST**, including `ledgerOf` retries and `checkIssuesAfterMerge`. Retain
the original binding and hold the handoff or archive until the contract supports guarded
replacement preserving its history. Section 7.5 rejects a second primary; neither closing
the issue nor an unguarded `retract` authorizes a replacement.

Before an effect, recheck generation, head, driver `boundary` and binding. Stand down on
refused access or lost ownership. Before `advance` reports ready and when `judgeMerge` consumes
readiness, revalidate every survivor, including inherited coverage. Hold while a disposition
or required issue receipt is missing, stale or unconfirmed. Neither `isSettledByIssue` nor
a cached key suffices. A split or detach invalidates inherited coverage, not history.
Observation replay never files. A separate continuation reads the corrected binding and reuses
the marker. No claim moves with it: only the existing relay grants and fenced `WorkBoard`
claim on the resolved key authorize WIP.

**Filing dependency (Q14, unresolved).** Two filers can both see no primary and POST before
either `link`. Neither `fileClaim` nor `expect` fences GitHub. The gate cannot designate itself:
**hold automatic creation** until the shared contract establishes who selects and durably
records one writer per repo/key across producers, how a stale writer is fenced, and how a
successor recovers the previous attempt before acting. The fixture supplies that prerequisite;
`operate`, WIP ownership or a missing issue alone never suffices. A sweep may report debt,
not race the corrector. Report any extra issue from a concurrent correction or second-primary
conflict without closing it. One primary link does not guarantee one POST.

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

**Independent fault cases:**

- High tier: accept one `review` finding, leave `challenge` silent and advance the mock
  clock through the watchdog timeout. Restart after `retryLower` clears `pending`. The
  first finding survives exactly once, with no head coverage or completed round from
  that attempt.
- Close issue 21 unfixed after step 1. Let reopen fail and the read-back confirm closure
  while K still names 21. Resume twice: zero replacement POSTs, unchanged primary and
  history, visible hold, no archive.
- Repeat step 1 but split A from K to L after GitHub accepts the POST and before restart.
  While the result is unreadable, resume twice: one POST total and no further filing.
  Restore reads. Find issue 21 by A's original marks under K and record the old attempt's
  outcome. No link to L, no stale write to K, no transferred receipt or claim. Reassess L
  separately; it remains pending, with no POST on replay.
- Interrupt each input path after offline capture. Restart: one marker and finding per item.
  Also capture online with no security hint, then flag security in triage or via a link.
  Inspect **every** outbound observation, including the first: reference-only throughout,
  no sensitive payload, no issue POST, security hold retained.
