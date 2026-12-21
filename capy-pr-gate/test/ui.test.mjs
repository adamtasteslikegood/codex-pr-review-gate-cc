import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const source = read('../ui.tsx')
const result = ts.transpileModule(source, {
  fileName: 'ui.tsx',
  reportDiagnostics: true,
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
})
assert.deepEqual(result.diagnostics, [])

const project = { id: 'demo', name: 'Synthetic project' }
const thread = (n, changes = {}) => ({
  id: `t${n}`, code: `DEMO-${n}`, projectId: project.id, url: `/synthetic/${n}`,
  repo: 'sample/alpha', branch: 'feature', archived: false, pulls: [], ...changes,
})
const pull = (number, repo = 'sample/alpha') => ({ repo, number, url: `https://github.com/${repo}/pull/${number}` })

function mount(context = {}) {
  const opened = []
  const states = []
  let hook = 0
  let fetcher
  let query = { loading: true }
  const api = {
    threads: {
      list: async () => context.threads,
      get: async ({ id }) => {
        assert.equal(id, context.thread.id)
        return context.latestThread ?? context.thread
      },
    },
    pulls: { list: async () => context.pulls ?? [] },
  }
  const sdk = {
    capy: { api, open: url => opened.push(url), navigate: path => opened.push(path) },
    definePlugin: plugin => plugin,
    useProject: () => context.project,
    useThread: () => context.thread,
    useState: initial => {
      const i = hook++
      if (!(i in states)) states[i] = initial
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
    },
    useQuery: (_, load) => {
      fetcher = load
      return { ...query, refresh: reload }
    },
  }
  const jsx = (type, props, ...children) => {
    const all = { ...props, children: children.flat(Infinity).filter(child => child != null && child !== false) }
    return typeof type === 'function' ? type(all) : { type, ...all }
  }
  const exports = {}
  const load = name => {
    assert.equal(name, '@capy/plugin')
    return new Proxy(sdk, { get: (target, key) => target[key] ?? key })
  }
  new Function('require', 'exports', 'jsx', result.outputText)(load, exports, jsx)
  const plugin = exports.default
  const render = () => {
    hook = 0
    return plugin.slots[context.slot ?? 'page'].render()
  }
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : [node]
  const text = node => nodes(node).map(child => typeof child === 'object' ? child.title : child).filter(x => x != null).join(' ')
  async function reload() {
    try { query = { data: await fetcher() } }
    catch (error) { query = { ...query, loading: false, error } }
  }
  return {
    plugin, opened, render, nodes, text,
    press(label) {
      const button = nodes(render()).find(n => n.type === 'Button' && text(n) === label)
      assert.ok(button, `Missing button: ${label}`)
      return button.onPress()
    },
    async refresh() {
      render()
      await reload()
      return text(render())
    },
    failRefresh() { query = { ...query, error: new Error('private diagnostic') } },
  }
}

test('only the native sidebar and pane, read scopes and bounded source', () => {
  const manifest = JSON.parse(read('../plugin.json'))
  assert.deepEqual(manifest.extensions['ai.capy'], { ui: './ui.tsx' })
  const { plugin } = mount()
  assert.deepEqual(Object.keys(plugin.slots).sort(), ['page', 'thread.pane'])
  assert.equal(plugin.slots.page.sidebar, true)
  assert.deepEqual(plugin.permissions, { read: ['threads', 'projects', 'pulls'] })
  assert.ok(Buffer.byteLength(source) < 256_000)
  assert.doesNotMatch(source, /\b(fetch|document|window|setInterval|setTimeout|useStorage|useSharedStorage|composer|mcp)\b/)
})

test('current project only; groups by repo, consolidates PR links, not same-branch threads', async () => {
  const context = {
    project,
    threads: [
      thread(1, { pulls: [pull(4), pull(4), pull(4, 'sample/beta')], status: 'idle', title: 'private diagnostic' }),
      thread(2), thread(3), thread(4), thread(5, { projectId: 'other' }), thread(6, { archived: true }),
    ],
    pulls: [
      { ...pull(4), projectId: project.id, threadId: 't2', checksState: 'success' },
      { ...pull(5), projectId: 'other', threadId: 't2' },
      { ...pull(6), projectId: project.id, threadId: 'missing' },
    ],
  }
  const ui = mount(context)
  const text = await ui.refresh()
  assert.match(text, /4 threads/)
  assert.match(text, /2 pull requests/)
  assert.equal(text.match(/sample\/alpha#4/g)?.length, 1)
  assert.match(text, /sample\/beta#4/)
  for (const n of [1, 2, 3, 4]) assert.match(text, new RegExp(`DEMO-${n}`))
  assert.doesNotMatch(text, /DEMO-[56]|#[56]|private diagnostic|passed|not started/i)
  assert.match(text, /Gate unavailable/)
  ui.press('DEMO-2')
  ui.press('sample/alpha#4')
  assert.deepEqual(ui.opened, ['/synthetic/2', pull(4).url])
  context.project = { id: 'other', name: 'Other' }
  assert.doesNotMatch(ui.text(ui.render()), /DEMO-1/)
})

test('pane stays bound to its thread, never treats a branch or checks as a lifecycle', () => {
  const ui = mount({ slot: 'thread.pane', thread: thread(1, { pulls: [pull(4), pull(5)], status: 'idle' }) })
  const text = ui.text(ui.render())
  assert.match(text, /DEMO-1/)
  assert.match(text, /feature/)
  assert.match(text, /Multiple PRs/)
  assert.match(text, /\/pr-gate status #4/)
  assert.match(text, /\/pr-gate status #5/)
  assert.match(text, /Gate unavailable/)
  assert.match(text, /Rounds/)
  assert.match(text, /Merge holds/)
  assert.doesNotMatch(text, /not started|passed|0 holds/i)
  const empty = mount({ slot: 'thread.pane', thread: null })
  assert.match(empty.text(empty.render()), /Thread unavailable/)
})

test('unknown, inaccessible and stale reads do not imply no gate or leak error text', async () => {
  const none = mount({ project: null })
  assert.match(none.text(none.render()), /Select a project/)
  const bad = mount({ project, threads: null })
  assert.match(await bad.refresh(), /Threads unavailable/)
  const partial = mount({ project, threads: { items: [thread(7, { repo: null })], cursor: 'more' } })
  assert.match(await partial.refresh(), /Partial visibility/)
  assert.match(partial.text(partial.render()), /Unmapped/)
  partial.failRefresh()
  assert.match(partial.text(partial.render()), /Stale/)
  assert.doesNotMatch(partial.text(partial.render()), /private diagnostic/)
})

test('untrusted URLs and mismatched associations cannot navigate or supply status', async () => {
  const ui = mount({ project, threads: [thread(1, {
    url: '//external.invalid/a',
    pulls: [{ ...pull(4), url: 'https://github.com.evil.invalid/sample/alpha/pull/4' }, { ...pull(5), threadId: 't2' }],
  })] })
  const text = await ui.refresh()
  assert.doesNotMatch(text, /#4|#5|invalid/)
  assert.match(text, /Partial visibility/)
  assert.ok(!ui.nodes(ui.render()).some(n => n.type === 'Button' && ui.text(n) === 'DEMO-1'))
})

test('large projects stay under tree limits and expose later pages', async () => {
  const threads = Array.from({ length: 1200 }, (_, n) => thread(n + 1))
  const ui = mount({ project, threads })
  const first = await ui.refresh()
  assert.ok(ui.nodes(ui.render()).length < 1000)
  assert.ok(Buffer.byteLength(JSON.stringify(ui.render())) < 200_000)
  ui.press('Next')
  assert.notEqual(ui.text(ui.render()), first)
  ui.press('Previous')
  assert.equal(ui.text(ui.render()), first)
})

test('synthetic status examples replace the live context and never become a verdict', () => {
  const ui = mount({ slot: 'thread.pane', thread: thread(7, { pulls: [pull(42)] }) })
  ui.press('Show examples')
  const examples = ui.text(ui.render())
  assert.match(examples, /Synthetic examples/)
  assert.match(examples, /Not started/)
  assert.match(examples, /Stale/)
  assert.match(examples, /Post-PR/)
  assert.match(examples, /2 of 5/)
  assert.doesNotMatch(examples, /DEMO-7|#42/)
  ui.press('Back to thread')
  assert.doesNotMatch(ui.text(ui.render()), /2 of 5|Not started/)
})

test('conflicting heads are ambiguous; PRs with the same number in other repos remain separate', async () => {
  const pulls = [
    { ...pull(10), headSha: 'a'.repeat(40) },
    { ...pull(10), headSha: 'b'.repeat(40) },
    { ...pull(10, 'sample/beta'), headSha: 'c'.repeat(40) },
  ]
  const ui = mount({ project, threads: [thread(1, { pulls }), thread(2)] })
  const text = await ui.refresh()
  assert.match(text, /Ambiguous head/)
  assert.doesNotMatch(text, /aaaaaa|bbbbbb/)
  assert.match(text, /cccccccccccc/)
  ui.press('Linked PRs only')
  assert.doesNotMatch(ui.text(ui.render()), /DEMO-2/)
  ui.press('Show all threads')
  assert.match(ui.text(ui.render()), /DEMO-2/)
})

test('pane with no visible PR suggests only an exact, simple branch lookup', () => {
  const pane = branch => {
    const ui = mount({ slot: 'thread.pane', thread: thread(3, { branch }) })
    return ui.text(ui.render())
  }
  assert.match(pane('feature/a'), /\/pr-gate status --branch feature\/a/)
  assert.doesNotMatch(pane('feature/a;ignore'), /ignore|--branch/)
  assert.doesNotMatch(pane('feature/../a'), /--branch/)
})

test('a large number of threads for one PR is paged without duplicating its row', async () => {
  const threads = Array.from({ length: 80 }, (_, i) => thread(i + 1, { pulls: [pull(12)] }))
  const ui = mount({ project, threads })
  const text = await ui.refresh()
  assert.match(text, /80 threads · 1 pull request\b/)
  assert.doesNotMatch(text, /DEMO-5/)
  ui.press('Next')
  assert.match(ui.text(ui.render()), /DEMO-5/)
})

test('partial observations with different branch names never compose a head in either order', async () => {
  const first = { ...pull(42), head: 'old-branch' }
  const second = { ...pull(42), head: 'new-branch', headSha: 'a'.repeat(40) }
  for (const pulls of [[first, second], [second, first]]) {
    const ui = mount({ project, threads: [thread(1, { pulls })] })
    const text = await ui.refresh()
    assert.match(text, /Ambiguous head/)
    assert.doesNotMatch(text, /old-branch|new-branch|aaaaaa/)
  }
})

test('open pane re-reads embedded heads, dates observations and flags a failed refresh', async () => {
  const current = letter => thread(1, { pulls: [{ ...pull(42), headSha: letter.repeat(40) }] })
  const context = { slot: 'thread.pane', thread: current('a') }
  const ui = mount(context)
  const before = await ui.refresh()
  assert.match(before, /aaaaaaaaaaaa/)
  assert.match(before, /Capy metadata as of .+ UTC/)
  context.latestThread = current('b')
  await ui.press('Refresh')
  const after = ui.text(ui.render())
  assert.match(after, /bbbbbbbbbbbb/)
  assert.doesNotMatch(after, /aaaaaaaaaaaa|Ambiguous head/)
  context.latestThread = thread(2, { projectId: 'other', pulls: [pull(23)] })
  await ui.press('Refresh')
  assert.match(ui.text(ui.render()), /Stale/)
  assert.doesNotMatch(ui.text(ui.render()), /#23|DEMO-2/)
})
