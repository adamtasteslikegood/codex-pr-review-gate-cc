# CLAUDE.md

Working rules for this repo. Claude Code loads this file in every session
started here. [CONTRIBUTING.md](CONTRIBUTING.md) holds the same rules for
people; [QUICKSTART.md](QUICKSTART.md) covers setup.

## What this repo is

Claude Code mods for pre-PR and post-PR review, owned by Adam Schoen. See
[README.md](README.md) for the component table and [VISION.md](VISION.md) for
the project's goals and their order.

## Current state (2026-12-11, after wave 2b and 1.6.2)

- `codex-gate/` **0.3.1** is **not loaded** and **frozen**: don't change it
  unless Adam asks for a fix. Known, unfixed issues:
  - A PR can be created through the github-graphql MCP connector without
    the gate.
  - It refuses any Bash command whose *text* contains the PR-create command
    line, even inside a grep, a string or a heredoc. Write files that mention
    it with the Write tool, and build such strings from pieces in code.
- `pr-lifecycle/` **1.6.2** is the plugin in daily use, loaded through
  `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json`. Since 2026-10-28
  its `enforce` and `enforceMerge` settings are off and the Codex models and
  efforts are set per repo (ROADMAP decision M), so it holds no PR create or
  merge, this repo's included; run `/pr-gate` by hand for a review. It extends `/pr-gate` across pre-PR
  and post-PR review and implements
  [LIFECYCLE_SPEC.md](LIFECYCLE_SPEC.md). The Claude model of each sub-agent
  and the Codex model and effort per tier are settings (#10, #11; R68–R70).
  When the review can do no more, it files a GitHub issue for each finding
  still holding the merge, except security (R92), and once nothing holds the
  merge, the agent merges (R93). The GitHub issue queue is Adam's list of what
  to fix, highest severity first. A merge outside the gate files what still
  held, and security findings go to Jira where `jiraProject` is set (R95).
  Per-repo settings live in `.github/pr-gate.json`, read from the base
  branch, never the PR's HEAD:
  - Design: `docs/superpowers/specs/2026-10-16-pr-lifecycle-design.md`.
  - Every ruling made while building it, R1–R66, Adam's rulings on
    codex-gate's deferred items R1-5 to R1-10, R67–R70 after 1.0.0,
    R71–R78 after the first live run, R79–R87 in wave 2a, R88–R95 in
    wave 2b, R96 after 1.5.0 (#29, the lifecycle id in the filing mark)
    R97 in 1.5.2 (approvals settle on their verdict), R98 in 1.5.3
    (a create whose head is not checked out here is held), R99 in 1.5.4
    (a step timeout tells the agent and keeps a late fixer's answer) and
    R100–R108 for the shared store (#29 Part B, 1.6.0), R109 in 1.6.1
    (a GraphQL or fork head the create guard can't pin here is held, #39, #40)
    and R110, R111 and R114 in 1.6.2 (a required check counts only from the
    app its rule names, #22; a ruleset `workflows` rule makes its workflows'
    checks required, #21; nothing is dispatched after a stand-down, #50):
    `docs/superpowers/specs/2026-10-16-pr-lifecycle-rulings.md`.
  - Read the spec and the rulings before changing it. The goals are in
    [VISION.md](VISION.md); the waves of work are in [ROADMAP.md](ROADMAP.md).
  - `/pr-gate log` sums up how a lifecycle went (R78).
- `pr-lifecycle-relay/` is #29 Part B's shared store: a Worker and Durable Objects (a lifecycle object per PR or branch, `GrantStore`,
  `RepoIndex`, and since 2026-10-31 a `WorkBoard` per repo for work claims that agents on any runtime claim, checkpoint and take over;
  design `docs/superpowers/specs/2026-10-31-relay-work-claims-design.md`), tested under Miniflare. `npm run relay:dev` runs it locally
  behind an Access stand-in, and `npm run relay:work` is the claims client. **A development deploy is up** since 2026-11-13, by Adam's go-ahead: Worker `pr-lifecycle-relay-dev` at
  `https://pr-lifecycle-relay-dev.adamschoen3.workers.dev`, behind one Access application, with service tokens for the gate and the game
  bridge (relay README, "The development deploy"). Its credentials are only in git-ignored files in Adam's main checkout. The earlier
  deploy (R108, 2026-10-30) measured latency (spec §12) and was torn down. Any other deploy, or a change to this one's Access setup, waits
  for Adam's confirmation first. pr-lifecycle 1.6.0 calls it only for a repo that opts in with
  `sharedStore` (`{ url, aud }`) in `.github/pr-gate.json` on the base branch, with a credential in `PR_GATE_RELAY_CLIENT_ID` and
  `PR_GATE_RELAY_CLIENT_SECRET` (an Access service token) or `PR_GATE_RELAY_TOKEN` (a person's token), and only when the origin of
  `sharedStore.url` equals the origin of the machine's pin, `PR_GATE_RELAY_URL`; the credential goes nowhere else. With no credential, no
  pin or a pin of another origin, or with no answer (network, 5xx, timeout), the lifecycle runs locally. A refused credential (401, 403,
  or Access's redirect or login page) stands the session down instead. No base opts in yet.
- **Never load both folders at once.** Both register `/pr-gate` and hold PR
  creation, so two would gate the same PR twice. Switching
  `CLAUDE_CODE_PLUGIN_DIRS` is Adam's call.
- Open follow-ups, left as is on purpose:
  - a failed fetch of a submodule or of the other base stops a round;
  - in a repo with no reviewer roster, review bots without write access are
    dropped (list them under `trusted` to keep them without waiting, R76).

## Repo setup

- **Tooling:** a root `package.json` pins TypeScript 6.0.3, ESLint and
  `@stylistic`. Run `npm ci` once.
- **CI** (`.github/workflows/ci.yml`): one `check` job runs lint, test and
  validate, then typecheck. Typecheck is skipped with a warning in CI, because
  the generated plugin types exist only after a Claude Code session loads the
  mod.
- **CodeQL** (`.github/workflows/codeql.yml`) uses the advanced setup:
  JavaScript/TypeScript and Actions, on PRs and pushes to `main` and weekly.
  CodeQL's default setup must stay **off** in repo settings, or the uploads
  are rejected.
- **Dependabot** (`.github/dependabot.yml`): weekly updates for npm dev
  dependencies (grouped) and for actions. TypeScript gets patch updates only,
  because typescript-eslint caps it below 6.1.
- **Actions are pinned to commit SHAs**, with the tag in a comment.
- **Templates:** `.github/PULL_REQUEST_TEMPLATE.md` and
  `.github/ISSUE_TEMPLATE/` (bug and feature forms).
- **Ruleset `main`** (on the default branch):
  - no deletion and no force-push;
  - changes only through a pull request, with 0 approvals required and
    review threads resolved;
  - the `check`, `analyze (actions)` and `analyze (javascript-typescript)`
    checks must pass on an up-to-date branch;
  - the repo admin role can bypass only when merging a pull request.
- **Codex's GitHub connector** (`chatgpt-codex-connector`) reviews PRs when
  they open, but only while the Codex account's usage limit allows. When it
  can't, the PR goes ahead without its review if Adam says so.
- **A scheduled ChatGPT reviewer task** reviews PRs and posts its review
  and inline comments **as Adam's account** (`adamtasteslikegood`). A PR
  comment asking for a review triggers it (first used on PR #12); whether a
  new commit does is not yet confirmed. It does not depend on the Codex
  connector's usage limit. pr-lifecycle uses the same `gh` login, so it reads
  the task's findings but never counts them as review coverage of a head
  (`fetchFeedback`, `cover`): the Codex fallback still runs, and listing
  that login under `reviewers` would make every round wait for
  `waitCapMinutes`. Read its review before merging.

## Code style

- Hand style: no semicolons, single quotes, lines up to about 160 columns.
  `npm run lint` checks it on `pr-lifecycle/` and only reports problems.
- **Never run a whole-file formatter** (Prettier or similar) or
  `eslint --fix`. Prettier's defaults once rewrote `register.tsx` from 950 to
  1,460 lines. Edit surgically.

## Checks

From the repo root:

```bash
npm run lint       # eslint, pr-lifecycle only
npm run test       # claude plugin test, both components (codex-gate 22, pr-lifecycle 876)
npm run validate   # claude plugin validate, both components
npm run typecheck  # tsc -p pr-lifecycle --noEmit, with the pinned TypeScript
npm run test:relay       # the #29 Part B relay under Miniflare (97)
npm run typecheck:relay  # tsc -p pr-lifecycle-relay
npm run check      # all of the above
```

- `typecheck` needs `pr-lifecycle/.claude-plugin/types/`, which the harness
  writes when a session loads that mod. With the types present, it runs in
  about 2 s with 0 errors.
- 71 slow tests carry `{ timeoutMs: 15_000 }` because they time out at
  5 s under machine load (spec §7.3). The three-run load re-check is still
  owed: the machine ran low on memory. See
  `docs/superpowers/plans/2026-10-21-wave2b-flaky-tests.md`.
- `codex-gate` is not type-checked. Its tsconfig pulls in the generated
  `claude-code-mcp` types, about 1.6 MB, which ran tsc out of memory.
- Don't use a bare `npx tsc`: here it resolves to a fake package.
- `.claude-plugin/types/` is generated and gitignored; never commit it.

## Git

- `main` is the only long-lived branch; remote `origin` is
  `github.com/adamtasteslikegood/codex-pr-review-gate-cc`.
- Work on a branch and open a PR to `main`. The ruleset blocks direct pushes.
- `gh pr create` is held by pr-lifecycle's pre-PR gate until it passes or Adam
  waives it. Add its "Pre-PR Codex gate" line to the PR body.
- Commit after each change, end commit messages with a `Co-Authored-By:`
  line for the model, and push when Adam asks. Merge with a merge commit, so
  the commit hashes cited in the rulings doc stay on `main`.
- When a component's version changes, bump its `plugin.json`, the version
  line in its README and the table in the root README together. There is
  deliberately no `VERSION` file.
