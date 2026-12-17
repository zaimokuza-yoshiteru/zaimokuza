import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { activityWindow, collectRepo, latestRelease, punchCard, readApi, releaseHistory, totalCount, tryStatsApi } from './lib/repo-metrics.ts'

let responses: Map<string, unknown>
let calls: string[]
const fullName = 'owner/repo'
const path = `repos/${fullName}`
const previous = {
  activity: [{ week: 1786233600, total: 3, days: [0, 1, 2, 0, 0, 0, 0] }],
  punchCard: Array.from({ length: 168 }, (_, i) => i === 0 ? 3 : 0),
}

function httpError(status: number) {
  return Object.assign(new Error('request failed'), { stderr: `gh: error (HTTP ${status})` })
}

function releasePage(nodes: unknown[], totalCount = nodes.length) {
  return { data: { repository: { releases: { totalCount, nodes } } } }
}

beforeEach(() => {
  mock.method(Atomics, 'wait', () => 'timed-out')
  calls = []
  responses = new Map<string, unknown>([
    [path, {
      private: false, full_name: fullName, name: 'repo', owner: { login: 'owner' },
      html_url: 'https://github.com/owner/repo', stargazers_count: 7, forks_count: 2,
      open_issues_count: 1, created_at: '2026-01-01T00:00:00Z', pushed_at: '2026-09-01T00:00:00Z',
    }],
    [`${path}/languages`, { TypeScript: 10 }],
    ['graphql', releasePage([])],
    [`${path}/releases/latest`, httpError(404)],
    [`${path}/releases?per_page=1`, []],
    [`${path}/contributors?per_page=1&anon=1`, []],
    [`${path}/commits?per_page=1`, []],
    [`${path}/contributors?per_page=100`, []],
    [`${path}/commits?per_page=12`, []],
    [`${path}/stats/commit_activity`, []],
    [`${path}/stats/punch_card`, []],
  ])
  mock.method(childProcess, 'execFileSync', (command: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => {
    assert.equal(command, 'gh')
    assert.equal(options.timeout, 30_000)
    assert.equal(options.maxBuffer, 64 * 1024 * 1024)
    const endpoint = args[1]
    calls.push(endpoint)
    if (endpoint === 'graphql') {
      assert.ok(args.includes('owner=owner') && args.includes('name=repo'))
      const query = args.find((arg) => arg.startsWith('query=')) ?? ''
      assert.match(query, /releases\(first: 100/)
      assert.doesNotMatch(query, /description|releaseAssets/)
    }
    assert.ok(responses.has(endpoint), `unexpected endpoint: ${endpoint}`)
    const response = responses.get(endpoint)
    const value = typeof response === 'function' ? response() : response
    if (value instanceof Error) throw value
    const body = typeof value === 'string' ? value : JSON.stringify(value)
    return args.includes('-i') ? `HTTP/2.0 200 OK\r\n\r\n${body}` : body
  })
  syncBuiltinESMExports()
})

afterEach(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
})

test('普通接口失败会中止整仓采集，不生成空语言或空发布数据', () => {
  for (const endpoint of [`${path}/languages`, 'graphql', `${path}/contributors?per_page=100`, `${path}/commits?per_page=12`]) {
    const original = responses.get(endpoint)
    responses.set(endpoint, httpError(503))
    assert.throws(() => collectRepo(fullName, previous), /GitHub API failed/)
    responses.set(endpoint, original)
  }
})

test('发布样本按发布时间倒序，保留预览版，跳过未发布的草稿', () => {
  const stable = { tagName: 'v1', name: ' 初版 ', publishedAt: '2026-12-01T00:00:00Z', isPrerelease: false, isDraft: false }
  const beta = { ...stable, tagName: 'v2-beta', name: null, publishedAt: '2026-12-03T00:00:00Z', isPrerelease: true }
  responses.set('graphql', releasePage([stable, { ...stable, isDraft: true, publishedAt: null }, beta]))
  assert.deepEqual(releaseHistory(fullName).releases, [
    { tag: 'v2-beta', name: '', publishedAt: beta.publishedAt, prerelease: true },
    { tag: 'v1', name: '初版', publishedAt: stable.publishedAt, prerelease: false },
  ])
  assert.deepEqual(calls, ['graphql'])
})

test('发布总数独立于 100 条样本，无发布时允许空结果', () => {
  assert.deepEqual(releaseHistory(fullName), { releaseCount: 0, releases: null })
  const nodes = Array.from({ length: 100 }, (_, i) => ({
    tagName: `v${i}`, name: null, publishedAt: '2026-12-01T00:00:00Z', isPrerelease: false, isDraft: false,
  }))
  responses.set('graphql', releasePage(nodes, 1442))
  const repo = collectRepo(fullName)
  assert.equal(repo.releaseCount, 1442)
  assert.equal(repo.releases?.length, 100)
  assert.ok(!calls.includes(`${path}/releases?per_page=100`))
})

test('GraphQL 报错、节点缺失和残缺列表不能冒充空发布', () => {
  for (const result of [
    { ...releasePage([]), errors: [{ message: 'partial response' }] },
    { data: { repository: null } }, releasePage([], 5), releasePage([null]), releasePage([{}]),
  ]) {
    responses.set('graphql', result)
    assert.throws(() => releaseHistory(fullName), /invalid release/)
  }
})

test('网关错误只重试失败的请求，短暂故障恢复后继续采集', () => {
  const attempts = [httpError(502), httpError(504), releasePage([])]
  responses.set('graphql', () => attempts.shift())
  assert.deepEqual(releaseHistory(fullName), { releaseCount: 0, releases: null })
  assert.deepEqual(calls, ['graphql', 'graphql', 'graphql'])
})

test('读取分页头时连接中断后可以恢复，日志不含原始错误', () => {
  const endpoint = `${path}/commits?per_page=1`
  const warnings = mock.method(console, 'warn', () => {})
  const interrupted = Object.assign(new Error('request failed'), { stderr: 'unexpected EOF: sensitive URL' })
  const attempts = [interrupted, [{ sha: 'abc' }]]
  responses.set(endpoint, () => attempts.shift())
  assert.equal(totalCount(endpoint), 1)
  assert.deepEqual(calls, [endpoint, endpoint])
  assert.equal(warnings.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls), /sensitive/)
})

test('持续故障最多请求三次，限流和无权限不重试', () => {
  for (const status of [504, 403, 429]) {
    calls = []
    responses.set('graphql', httpError(status))
    assert.throws(() => releaseHistory(fullName), { message: `GitHub API failed: releases for owner/repo (${status})` })
    assert.equal(calls.length, status === 504 ? 3 : 1)
  }
})

test('统计接口失败保留旧样本，其余最新计数照常同步', () => {
  responses.set(`${path}/stats/commit_activity`, httpError(503))
  responses.set(`${path}/stats/punch_card`, httpError(403))
  const repo = collectRepo(fullName, previous)
  assert.deepEqual(repo.activity, previous.activity)
  assert.deepEqual(repo.punchCard, previous.punchCard)
  assert.equal(repo.stars, 7)
  assert.deepEqual(repo.languages, [{ name: 'TypeScript', bytes: 10 }])
})

test('成功返回空统计时使用空结果，不能永久黏住过时样本', () => {
  const repo = collectRepo(fullName, previous)
  assert.deepEqual(repo.activity, [])
  assert.equal(repo.punchCard, null)
})

test('首次采集没有旧样本时，统计失败使用约定的空状态', () => {
  responses.set(`${path}/stats/commit_activity`, httpError(503))
  responses.set(`${path}/stats/punch_card`, httpError(503))
  assert.deepEqual(activityWindow(fullName, '2026-01-01'), [])
  assert.equal(punchCard(fullName), null)
})

test('统计接口 202 的空对象重试后可恢复，不能当成零活动', () => {
  let attempts = 0
  responses.set(`${path}/stats/commit_activity`, () => ++attempts < 3 ? {} : previous.activity)
  assert.deepEqual(tryStatsApi(`${path}/stats/commit_activity`, 3, 0), previous.activity)
  assert.equal(attempts, 3)
})

test('统计重试次数有界，耗尽时明确返回不可用', () => {
  responses.set(`${path}/stats/commit_activity`, {})
  assert.equal(tryStatsApi(`${path}/stats/commit_activity`, 3, 0), null)
  assert.equal(calls.length, 3)
})

test('204 无正文是合法空列表', () => {
  responses.set(`${path}/stats/commit_activity`, '')
  assert.deepEqual(tryStatsApi(`${path}/stats/commit_activity`, 3, 0), [])
  assert.equal(calls.length, 1)
})

test('仅 latest release 的 404 允许回退，403 不能伪装成无发布', () => {
  responses.set(`${path}/releases?per_page=1`, [{ tag_name: 'v2-beta', published_at: null, prerelease: true }])
  assert.deepEqual(latestRelease(fullName), { tag: 'v2-beta', publishedAt: null, prerelease: true })
  responses.set(`${path}/releases/latest`, httpError(403))
  assert.throws(() => latestRelease(fullName), /403/)
  responses.set(`${path}/languages`, httpError(404))
  assert.throws(() => readApi(`${path}/languages`), /404/)
})

test('无分页 Link 的空列表按 JSON 解析，不受换行格式影响', () => {
  responses.set(`${path}/commits?per_page=1`, '[\n\n]')
  assert.equal(totalCount(`${path}/commits?per_page=1`), 0)
  responses.set(`${path}/commits?per_page=1`, [{ sha: 'abc' }])
  assert.equal(totalCount(`${path}/commits?per_page=1`), 1)
})

test('分页总数读取最后一页，兼容单行多个 Link', () => {
  mock.method(childProcess, 'execFileSync', () => 'HTTP/2.0 200 OK\r\nLink: <https://api.github.com/x?per_page=1&page=2>; rel="next", <https://api.github.com/x?per_page=1&page=42>; rel="last"\r\n\r\n[{}]')
  syncBuiltinESMExports()
  assert.equal(totalCount(`${path}/commits?per_page=1`), 42)
})

test('超时或无效 JSON 的日志不会包含响应正文', () => {
  const warnings = mock.method(console, 'warn', () => {})
  responses.set(path, Object.assign(new Error('sensitive response'), { code: 'ETIMEDOUT' }))
  assert.throws(() => readApi(path), /\(timeout\)/)
  responses.set(path, '<html>upstream error</html>')
  assert.throws(() => readApi(path), /\(invalid JSON\)/)
  assert.equal(warnings.mock.callCount(), 4)
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls), /sensitive|upstream/)
})

test('私有仓库不会被写进公开快照', () => {
  responses.set(path, { private: true })
  assert.throws(() => collectRepo(fullName), /repository is not public/)
  assert.deepEqual(calls, [path])
})
