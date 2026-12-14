# PR gate for Capy

This is a **read-only directory**, not a gate verdict. It adds one sidebar
page and one thread pane. It does not install the Claude Code plugin or run a
review. The [native UI](https://docs.capy.ai/plugins/ui) requires Capy UI
plugins to be enabled for the organization.

## Using the views

- **PR gate in the sidebar:** the current project's visible, unarchived
  threads, grouped by repository. Select a PR to open GitHub, a thread code
  to open that thread, or **Linked PRs only** to hide unlinked rows. Multiple
  threads for the same GitHub PR share a row. Threads without links stay
  separate even on identically named branches.
- **PR gate in a thread:** repository, branch and visible PRs, with the
  read-only `/pr-gate status` command for each target. Run it in Claude Code
  in the matching repository. Verify the target and head before acting.
  A branch lookup is a navigation aid, not proof of a thread association.
  **Show examples** replaces that view with explicitly synthetic data.

Counts are of distinct returned thread IDs and GitHub repository/PR pairs,
**never lifecycles**. There is no workspace-wide gate total, or Captain
grouping: the UI SDK does not document Captain identity. Display pages split
the returned results, not the server's entire inventory. Both views refresh
Capy metadata every minute while visible and on request. The UTC timestamp
is when the client read that metadata, not when a review ran.

| Label | Meaning |
| --- | --- |
| Gate unavailable, `—` | No verified gate source. Unknown is not zero, passed, blocked or not started. |
| Partial visibility | The SDK may return only a subset. Links may also be missing or inaccessible. |
| Unmapped | The thread lacks a supported repository identifier. |
| Ambiguous head | The same PR has conflicting head branches or SHAs. Neither is shown as current. |
| Threads unavailable / Stale | The metadata read failed / an earlier read exists but refresh failed. |
| Not started | Example only. Would require explicit confirmation, not an empty list. |

## What the plugin reads

The manifest references only `ui.tsx`. It declares Capy `projects`, `threads`
and `pulls` reads. It uses `useProject()`, `useThread()`, `threads.get` and
the two list methods. A pull must be embedded in that thread or explicitly reference
the same project and thread. Conflicting IDs and nonmatching GitHub URLs
are rejected. Neither branch names nor equal PR numbers across repositories
join records. The UI uses thread codes rather than titles and does not render
error strings, review text, tickets, logs or user identities.

No network origins, MCP, shared or personal storage, settings, hooks, write
actions or telemetry. Only user-initiated navigation opens a thread or PR.
This is a separate package from `pr-lifecycle`; no root configuration changes
are needed.

### Why gate progress is unavailable

Claude Code's [inspection path](../pr-lifecycle/hooks/store.ts) reads a
plugin-private store and optionally a pinned, authenticated relay. Neither
is exposed through the Capy UI SDK. The [status formatter](../pr-lifecycle/hooks/register.tsx)
may include private text and only an abbreviated head. Do not paste it or
raw logs into this plugin. Checks, reviewer conclusions, thread state and PR
state cannot substitute for a lifecycle.

A future integration needs an approved, viewer-authorized **read-only**
projection with an explicit Capy thread binding, stable lifecycle identity,
full origin/repository, PR and full head, observation time, coverage, phase
and aggregate counts. A pre-PR binding needs explicit identity too. Recheck
the head before treating a snapshot as current; group repeated bindings by
lifecycle, not thread. No such integration or data format ships here.

## Verification

From the repository root, with the pinned TypeScript installed by `npm ci`:

```sh
node --test capy-pr-gate/test/*.test.mjs
capy-plugin check ./capy-pr-gate
```

The first command transpiles the actual TSX and runs both slots with
synthetic SDK responses and stub hooks. It checks scoping, links, conflicting
heads, stale/error states, example isolation, paging and tree size. It is **not**
a host SDK typecheck or a native render. The second command requires the
`@capy/plugin-sdk` CLI. For a private review package only `plugin.json` and
`ui.tsx` are needed. A saved review draft does not imply activation.

Before release, check both surfaces in a UI-enabled account. Verify actual
list and embedded PR shapes, thread navigation, switching projects, missing
permissions, refresh and paging, light/dark themes and a narrow pane.
Confirm no live counters appear without an authorized gate source.
