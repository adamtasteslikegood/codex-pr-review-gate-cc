import {
  Badge, Button, Card, Divider, Heading, Loading, Stack, Text, capy, definePlugin, useProject, useQuery, useState, useThread,
} from '@capy/plugin'

type Fields = Record<string, unknown>
type Thread = { id: string, code: string, url?: string, branch?: string }
type Pull = { number: number, url: string, head?: string, sha?: string }
type Row = { repo: string, pull?: Pull, threads: Thread[], ambiguous: boolean }

function fields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function items(value: unknown) {
  if (Array.isArray(value)) return value
  if (fields(value) && Array.isArray(value.items)) return value.items
  return null
}

function repository(value: unknown) {
  return typeof value === 'string' && /^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/i.test(value) ? value.toLowerCase() : undefined
}

function branch(value: unknown) {
  if (typeof value !== 'string' || !/^[a-z0-9_][a-z0-9_./-]{0,119}$/i.test(value)) return
  if (!value.includes('..') && !value.endsWith('.') && !value.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) return value
}

function threadLink(value: unknown) {
  if (typeof value !== 'string' || value.length > 512 || !/^(?:https:\/\/capy\.ai)?\/[a-z0-9_/-]+$/i.test(value)) return
  if (!value.startsWith('//')) return value
}

function directory(projectId: string, threads: unknown[], pulls: unknown[]) {
  const groups = new Map<string, Row>()
  const visible = new Map<string, { thread: Thread, repo?: string, linked: boolean }>()
  let partial = false

  function link(id: string, value: unknown) {
    const entry = visible.get(id)
    if (!entry) return
    if (!fields(value) || (value.threadId != null && value.threadId !== id) || (value.projectId != null && value.projectId !== projectId)) {
      partial = true
      return
    }
    const repo = repository(value.repo)
    const number = value.number
    const url = value.url
    if (!repo || typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 ||
        typeof url !== 'string' || url.toLowerCase() !== `https://github.com/${repo}/pull/${number}`) {
      partial = true
      return
    }
    const sha = typeof value.headSha === 'string' && /^[a-f0-9]{40}$/i.test(value.headSha) ? value.headSha.toLowerCase() : undefined
    const head = branch(value.head)
    const key = `${repo}#${number}`
    const row: Row = groups.get(key) ?? { repo, pull: { number, url }, threads: [], ambiguous: false }
    if (row.pull) {
      if ((sha && row.pull.sha && row.pull.sha !== sha) || (head && row.pull.head && row.pull.head !== head)) row.ambiguous = true
      row.pull.sha ??= sha
      row.pull.head ??= head
    }
    if (!row.threads.some(t => t.id === id)) row.threads.push(entry.thread)
    groups.set(key, row)
    entry.linked = true
  }

  for (const raw of threads) {
    if (!fields(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.projectId !== 'string') {
      partial = true
      continue
    }
    if (raw.projectId !== projectId || raw.archived === true) continue
    const code = typeof raw.code === 'string' && /^[a-z0-9_-]{1,48}$/i.test(raw.code) ? raw.code : 'Thread'
    const thread = { id: raw.id, code, url: threadLink(raw.url), branch: branch(raw.branch) }
    if (!visible.has(raw.id)) visible.set(raw.id, { thread, repo: repository(raw.repo), linked: false })
    if (!Array.isArray(raw.pulls)) partial = true
    else for (const value of raw.pulls) link(raw.id, value)
  }
  for (const value of pulls) {
    if (fields(value) && value.projectId === projectId && typeof value.threadId === 'string') link(value.threadId, value)
  }
  const rows = Array.from(groups.values())
  for (const { thread, repo, linked } of visible.values()) {
    if (!linked) rows.push({ repo: repo ?? 'Unmapped', threads: [thread], ambiguous: false })
  }
  rows.sort((a, b) => a.repo.localeCompare(b.repo) || (b.pull?.number ?? 0) - (a.pull?.number ?? 0))
  return { rows, threads: visible.size, pulls: groups.size, partial }
}

async function listPulls() {
  try {
    return items(await capy.api.pulls.list())
  } catch {
    return null
  }
}

async function loadProject(id: string) {
  const [threads, pulls] = await Promise.all([capy.api.threads.list(), listPulls()])
  const list = items(threads)
  if (!list) throw new Error('Threads unavailable')
  return { id, ...directory(id, list, pulls ?? []), pullsUnavailable: !pulls, at: new Date().toISOString() }
}

function paneData(projectId: string, thread: Fields, pulls: unknown[]) {
  return {
    ...directory(projectId, [{ ...thread, archived: false }], pulls),
    repo: repository(thread.repo),
    ref: branch(thread.branch),
  }
}

async function loadThread(id: string, projectId: string) {
  const [thread, pulls] = await Promise.all([capy.api.threads.get({ id }), listPulls()])
  if (!fields(thread) || thread.id !== id || thread.projectId !== projectId) throw new Error('Thread unavailable')
  const data = paneData(projectId, thread, pulls ?? [])
  return { id, projectId, data, pullsUnavailable: !pulls, at: new Date().toISOString() }
}

function observed(at: string, stale: boolean) {
  return (
    <Text size="sm" tone={stale ? 'warning' : 'muted'}>
      {`${stale ? 'Stale · refresh failed' : 'Partial visibility'} · Capy metadata as of ${at.slice(0, 19).replace('T', ' ')} UTC`}
    </Text>
  )
}

function pageOf<T>(all: T[], index: number, size: number, change: (next: number) => void) {
  const pages = Math.ceil(all.length / size)
  const current = Math.max(0, Math.min(index, pages - 1))
  const controls = pages > 1 ? (
    <Stack direction="row" align="center" gap={8} wrap>
      {current > 0 && <Button variant="secondary" onPress={() => change(current - 1)}>Previous</Button>}
      <Text size="sm" tone="muted">{`${current + 1} / ${pages}`}</Text>
      {current + 1 < pages && <Button variant="secondary" onPress={() => change(current + 1)}>Next</Button>}
    </Stack>
  ) : null
  return { slice: all.slice(current * size, (current + 1) * size), controls }
}

function threadButton(thread: Thread) {
  const { code, url } = thread
  if (!url) return <Text key={thread.id} mono>{code}</Text>
  return <Button key={thread.id} variant="ghost" onPress={() => url.startsWith('/') ? capy.navigate(url) : capy.open(url)}>{code}</Button>
}

function target(row: Row, pane: boolean) {
  const { pull, repo, ambiguous } = row
  if (!pull) return (
    <Stack gap={4}>
      <Text tone="muted" size="sm">No linked PR visible</Text>
      {row.threads[0].branch && <Text mono>{row.threads[0].branch}</Text>}
    </Stack>
  )
  return (
    <Stack gap={4}>
      <Stack direction="row" align="center" wrap gap={8}>
        <Button variant="secondary" onPress={() => capy.open(pull.url)}>{`${repo}#${pull.number}`}</Button>
        {ambiguous ? <Badge tone="warning">Ambiguous head</Badge> : (
          <Text size="sm" mono tone="muted">{[pull.head, pull.sha?.slice(0, 12)].filter(Boolean).join(' · ') || 'Head unavailable'}</Text>
        )}
      </Stack>
      {pane && <Text mono size="sm">{`/pr-gate status #${pull.number}`}</Text>}
    </Stack>
  )
}

function Board() {
  const project = useProject()
  const id = project?.id
  const query = useQuery([id], () => id ? loadProject(id) : Promise.resolve(null), { refreshEvery: 60_000 })
  const [index, setIndex] = useState(0)
  const [linked, setLinked] = useState(false)
  const [offsets, setOffsets] = useState<Record<string, number>>({})
  if (!id) return <Text>Select a project to see its threads.</Text>
  const data: Awaited<ReturnType<typeof loadProject>> | null = query.data?.id === id ? query.data : null
  if (!data && query.loading) return <Loading />
  if (!data) return (
    <Stack gap={8}>
      <Text>Threads unavailable. Check project access and try again.</Text>
      <Button variant="secondary" onPress={() => query.refresh()}>Retry</Button>
    </Stack>
  )
  const rows = linked ? data.rows.filter(row => row.pull) : data.rows
  const page = pageOf(rows, index, 8, setIndex)
  return (
    <Stack gap={16} padding={12}>
      <Stack gap={6}>
        <Heading level={2}>{project.name}</Heading>
        <Stack direction="row" align="center" gap={8} wrap>
          <Badge tone="warning">Gate unavailable</Badge>
          <Text weight="medium">{`${data.threads} thread${data.threads === 1 ? '' : 's'} · ${data.pulls} pull request${data.pulls === 1 ? '' : 's'}`}</Text>
        </Stack>
        <Text>These are Capy links, not gate results. Open a thread’s PR gate pane for inspection steps.</Text>
      </Stack>
      <Stack gap={6}>
        {observed(data.at, !!query.error)}
        <Text tone="muted" size="sm">Only returned, unarchived threads in this project. A missing link does not mean the gate hasn’t started.</Text>
        {(data.pullsUnavailable || data.partial) && <Text tone="warning" size="sm">Some thread or PR links are unavailable.</Text>}
        <Stack direction="row" gap={8} wrap>
          <Button variant="secondary" onPress={() => { setLinked(!linked); setIndex(0) }}>{linked ? 'Show all threads' : 'Linked PRs only'}</Button>
          <Button variant="ghost" onPress={() => query.refresh()}>{query.refreshing ? 'Refreshing…' : 'Refresh'}</Button>
        </Stack>
      </Stack>
      {rows.length === 0 && <Text>{linked ? 'No linked PRs visible.' : 'No threads visible in this project.'}</Text>}
      {page.slice.map((row, i) => {
        const key = `${id}:${row.repo}:${row.pull?.number ?? row.threads[0].id}`
        const links = pageOf(row.threads, offsets[key] ?? 0, 4, n => setOffsets({ ...offsets, [key]: n }))
        return (
          <Stack key={key} gap={8}>
            {page.slice[i - 1]?.repo !== row.repo && <Heading level={3}>{row.repo}</Heading>}
            <Card>
              <Stack gap={6}>
                {target(row, false)}
                <Stack direction="row" gap={6} wrap align="center">
                  <Text tone="muted" size="sm">{row.threads.length === 1 ? 'Thread' : `${row.threads.length} threads`}</Text>
                  {links.slice.map(threadButton)}
                </Stack>
                {links.controls}
              </Stack>
            </Card>
          </Stack>
        )
      })}
      {page.controls}
    </Stack>
  )
}

function metrics(example = false) {
  const values = example ? ['2 of 5', '1 of 2', '1', '2', '1'] : []
  return (
    <Stack gap={8}>
      {['Rounds', 'Baseline', 'Blocking open', 'Verification owed', 'Merge holds'].map((label, i) => (
        <Stack key={label} direction="row" gap={8} wrap>
          <Text size="sm">{label}</Text>
          <Text mono weight="medium">{values[i] ?? '—'}</Text>
        </Stack>
      ))}
    </Stack>
  )
}

function Pane() {
  const thread = useThread()
  const [exampleId, showExample] = useState<string | null>(null)
  const [index, setIndex] = useState(0)
  const id = thread?.id
  const projectId = thread?.projectId
  const query = useQuery([id, projectId], () => id && projectId ? loadThread(id, projectId) : Promise.resolve(null), { refreshEvery: 60_000 })
  if (!thread || !id || !projectId) return <Text>Thread unavailable. Open a project thread to inspect its links.</Text>
  if (exampleId === id) return (
    <Stack padding={12} gap={12}>
      <Badge tone="warning">Synthetic examples</Badge>
      <Text>Illustrations only. Not linked to any thread or pull request.</Text>
      <Card title="Post-PR · Blocked">{metrics(true)}</Card>
      <Text>Stale · The reviewed head no longer matches the PR.</Text>
      <Text>Not started · Requires explicit confirmation from the gate.</Text>
      <Button variant="secondary" onPress={() => showExample(null)}>Back to thread</Button>
    </Stack>
  )
  const latest: Awaited<ReturnType<typeof loadThread>> | null = query.data?.id === id && query.data.projectId === projectId ? query.data : null
  const data = latest?.data ?? paneData(projectId, { ...thread }, [])
  const page = pageOf(data.rows.filter(row => row.pull), index, 4, setIndex)
  const { repo, ref } = data
  return (
    <Stack padding={12} gap={12}>
      <Stack gap={6}>
        <Text weight="semibold">{data.rows[0]?.threads[0].code}</Text>
        <Text size="sm" mono>{[repo ?? 'Unmapped', ref].filter(Boolean).join(' · ')}</Text>
        <Badge tone="warning">Gate unavailable</Badge>
        <Text>Capy has no verified gate record for this thread. Phase and last review time are unknown.</Text>
      </Stack>
      <Card title="Review progress">{metrics()}</Card>
      <Divider />
      <Heading level={3}>Inspect in Claude Code</Heading>
      <Text size="sm">Run the status command in the matching repository, then compare the head. The gate may only see local records.</Text>
      {latest ? observed(latest.at, !!query.error) : <Text size="sm" tone="muted">{query.error ? 'Refresh failed · Head unverified' : 'Checking head…'}</Text>}
      <Button variant="secondary" onPress={() => query.refresh()}>{query.refreshing ? 'Refreshing…' : 'Refresh'}</Button>
      {data.pulls > 1 && <Text tone="warning">Multiple PRs · Inspect each separately.</Text>}
      {page.slice.map(row => <Card key={row.pull?.url}>{target(row, true)}</Card>)}
      {page.controls}
      {!data.pulls && <Text mono>{ref && repo ? `/pr-gate status --branch ${ref}` : '/pr-gate status'}</Text>}
      {(data.partial || latest?.pullsUnavailable) && <Text tone="muted" size="sm">Some thread or PR links are unavailable.</Text>}
      <Button variant="ghost" onPress={() => showExample(id)}>Show examples</Button>
    </Stack>
  )
}

export default definePlugin({
  name: 'PR gate',
  description: 'Browse project PRs and threads. Gate status requires a separate verified source.',
  permissions: { read: ['threads', 'projects', 'pulls'] },
  slots: {
    page: { title: 'PR gate', sidebar: true, icon: 'pull-request', render: Board },
    'thread.pane': { title: 'PR gate', icon: 'pull-request', render: Pane },
  },
})
