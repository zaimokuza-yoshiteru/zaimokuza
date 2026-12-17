// 构建时共用的仓库指标采集：projects.json 与 starred.json 因此保持同一份字段结构，
// 页面上的「开源作品」卡片与「观测」详情可以共用同一个数据源。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { dirname } from 'node:path'
import type { RepoSnapshot } from '../../src/lib/repoSnapshot.ts'
import { parseRepoSnapshots } from '../../src/lib/repoSource.ts'

interface GitHubRepository {
  private: boolean
  full_name: string
  name: string
  owner?: { login: string; avatar_url?: string }
  html_url: string
  description?: string | null
  homepage?: string | null
  topics?: string[]
  license?: { spdx_id?: string } | null
  default_branch?: string
  stargazers_count: number
  forks_count: number
  open_issues_count: number
  subscribers_count?: number
  size?: number
  created_at: string
  pushed_at: string
}
interface GitHubRelease {
  tag_name?: string
  published_at?: string | null
  prerelease?: boolean
}
interface ReleasePage {
  totalCount: number
  nodes: { tagName: string; name: string | null; publishedAt: string | null; isPrerelease: boolean; isDraft: boolean }[]
}
interface GitHubContributor { login?: string; avatar_url?: string; contributions: number }
interface GitHubCommit { sha?: string; message?: string; author?: string; avatar_url?: string; name?: string; date?: string }

export const TOP_LANGUAGES = 5
export const MAX_WEEKS = 52
/** 贡献者按提交数取前 100 名作为样本，页面上会标注样本大小。 */
export const CONTRIBUTOR_SAMPLE = 100
export const RELEASE_SAMPLE = 100
export const COMMIT_SAMPLE = 12

/** 同步等待：为统计计算和短暂的上游故障留出恢复时间。 */
function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 只重试临时故障，权限、限流和其他 4xx 立即交给调用方处理。 */
function request<T>(
  args: string[],
  parse: (out: string) => T,
  { label = args[1], onNotFound }: { label?: string; onNotFound?: () => T } = {},
): T {
  const retries = 2
  for (let attempt = 0; ; attempt += 1) {
    try {
      const out = execFileSync('gh', args, {
        encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
      })
      return parse(out)
    } catch (error) {
      const details = error as { stderr?: unknown; code?: string }
      const stderr = String(details.stderr ?? '')
      const status = stderr.match(/HTTP (\d{3})/)?.[1]
      if (onNotFound && status === '404') return onNotFound()
      // 只输出接口与状态，避免错误正文或签名 URL 被带进 Actions 日志。
      const timeout = details.code === 'ETIMEDOUT' || /timeout|timed out/i.test(stderr)
      const network = /\bEOF\b|connection reset|connection refused|broken pipe|no such host/i.test(stderr)
      const invalid = error instanceof SyntaxError
      const reason = status ?? (timeout ? 'timeout' : network ? 'network' : invalid ? 'invalid JSON' : 'CLI error')
      const message = `GitHub API failed: ${label} (${reason})`
      const transient = status ? status.startsWith('5') : timeout || network || invalid
      if (!transient || attempt >= retries) throw new Error(message)
      console.warn(`${message}, retrying (${attempt + 1}/${retries})`)
      sleepSync(1000 * 2 ** attempt)
    }
  }
}

export function gh(args: string[]): string {
  return request(args, (out) => out)
}

/** 普通接口失败必须中止同步，不能把限流或断网当成合法的空数据。 */
export function readApi<T = unknown>(path: string, jq?: string, { allowNotFound = false } = {}): T | null {
  const args = ['api', path]
  if (jq) args.push('--jq', jq)
  // 列表及统计接口的 204 没有正文，代表确实无数据。
  return request<T | null>(args, (out) => out.trim() ? JSON.parse(out) : [], {
    onNotFound: allowNotFound ? () => null : undefined,
  })
}

/** 统计接口在仓库首次被访问时返回 202 + 空对象 `{}`，只有数组才算计算完成；放弃时明确告警，避免日历静默变空。 */
export function tryStatsApi<T = unknown>(path: string, attempts = 5, delayMs = 5000): T[] | null {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let data
    try {
      data = readApi(path)
    } catch (error) {
      console.warn(error instanceof Error ? error.message : String(error))
      return null
    }
    if (Array.isArray(data)) return data as T[]
    if (attempt < attempts - 1) sleepSync(delayMs)
  }
  console.warn(`stats unavailable after ${attempts} attempts: ${path}`)
  return null
}

/** 结果只有一页时 GitHub 不返回 Link 头，此时按返回条数判断总数。 */
export function totalCount(path: string): number {
  const out = gh(['api', path, '-i'])
  const last = out.match(/[?&]page=(\d+)>;\s*rel="last"/)
  if (last) return Number(last[1])
  const separator = /\r?\n\r?\n/.exec(out)
  if (!separator) throw new Error(`missing API response headers: ${path}`)
  const body = out.slice(separator.index + separator[0].length).trim()
  const list = body ? JSON.parse(body) : []
  if (!Array.isArray(list)) throw new Error(`invalid count response: ${path}`)
  return list.length
}

/** 语言按字节降序取前几名；占比不足 0.05% 的语言只会显示成 0%，直接略去。 */
export function topLanguages(languages: Record<string, number>) {
  const total = Object.values(languages).reduce((sum, bytes) => sum + bytes, 0)
  return Object.entries(languages)
    .filter(([, bytes]) => total > 0 && bytes / total >= 0.0005)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_LANGUAGES)
    .map(([name, bytes]) => ({ name, bytes }))
}

/** 优先取正式发布；只有预览版时退回最新一条并标记。 */
export function latestRelease(fullName: string): RepoSnapshot['release'] {
  const stable = readApi<GitHubRelease>(`repos/${fullName}/releases/latest`, undefined, { allowNotFound: true })
  const picked = stable ?? readApi<GitHubRelease[]>(`repos/${fullName}/releases?per_page=1`)?.[0]
  if (!picked) return null
  return {
    tag: picked.tag_name ?? '',
    publishedAt: picked.published_at ?? null,
    prerelease: Boolean(picked.prerelease),
  }
}

/**
 * 仓库刚创建时前面全是空周，按存活周数截断，曲线与贡献日历只覆盖真实存在的区间。
 * 保留每周的 `days`（周日在前），观测据此画出逐日热力图。
 */
export function activityWindow(fullName: string, createdAt: string, previous: RepoSnapshot['activity'] = []): RepoSnapshot['activity'] {
  const activity = tryStatsApi<RepoSnapshot['activity'][number]>(`repos/${fullName}/stats/commit_activity`)
  if (!Array.isArray(activity)) {
    console.warn(`keeping previous activity: ${fullName}`)
    return previous
  }
  const alive = Math.max(1, Math.ceil((Date.now() - Date.parse(createdAt)) / (7 * 24 * 3600 * 1000)))
  return activity.slice(-Math.min(MAX_WEEKS, alive)).map((week) => ({
    week: week.week,
    total: week.total,
    days: week.days,
  }))
}

/**
 * 提交节律：7×24 的提交直方图，扁平存放，下标是 星期 * 24 + 小时（星期 0 为周日）。
 * 这是 GitHub 的 punch card 统计，口径为默认分支上的提交时间（UTC）。
 */
export function punchCard(fullName: string, previous: number[] | null = null): number[] | null {
  const data = tryStatsApi<[number, number, number]>(`repos/${fullName}/stats/punch_card`)
  if (!Array.isArray(data)) {
    console.warn(`keeping previous punch card: ${fullName}`)
    return previous
  }
  const cells = new Array(7 * 24).fill(0)
  for (const [weekday, hour, count] of data) {
    if (Number.isInteger(weekday) && weekday >= 0 && weekday < 7 && Number.isInteger(hour) && hour >= 0 && hour < 24) {
      cells[weekday * 24 + hour] += Number(count) || 0
    }
  }
  return cells.some((count) => count > 0) ? cells : null
}

/** 贡献者按提交数降序取前 100 名，渲染时再决定展示多少以及一半提交落在第几人。 */
export function contributorList(fullName: string): RepoSnapshot['contributorList'] {
  const list = readApi<GitHubContributor[]>(`repos/${fullName}/contributors?per_page=${CONTRIBUTOR_SAMPLE}`)
  if (!Array.isArray(list)) throw new Error(`invalid contributors: ${fullName}`)
  const contributors = list
    .filter((entry) => entry && typeof entry.contributions === 'number')
    .map((entry) => ({
      login: entry.login ?? '',
      avatarUrl: entry.avatar_url ?? '',
      contributions: entry.contributions,
    }))
    .sort((a, b) => b.contributions - a.contributions)
  return contributors.length > 0 ? contributors : null
}

/** REST 的 --jq 在下载后才过滤。用 GraphQL 在服务端跳过发布正文与附件，同时取总数。 */
export function releaseHistory(fullName: string): Pick<RepoSnapshot, 'releases' | 'releaseCount'> {
  const [owner, name] = fullName.split('/')
  const query = `query($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      releases(first: ${RELEASE_SAMPLE}, orderBy: {field: CREATED_AT, direction: DESC}) {
        totalCount
        nodes { tagName name publishedAt isPrerelease isDraft }
      }
    }
  }`
  type ReleaseQuery = { errors?: unknown[]; data: { repository: { releases: ReleasePage } } }
  const result = request<ReleaseQuery>([
    'api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
  ], JSON.parse, { label: `releases for ${fullName}` })
  const page = result?.data?.repository?.releases
  // GraphQL 可能同时返回部分数据和错误，不能用不完整的列表覆盖快照。
  if (result?.errors?.length || !page || !Array.isArray(page.nodes)
    || !Number.isSafeInteger(page.totalCount) || page.nodes.length !== Math.min(page.totalCount, RELEASE_SAMPLE)) {
    throw new Error(`invalid releases: ${fullName}`)
  }
  const releases = []
  for (const entry of page.nodes) {
    if (typeof entry?.isDraft !== 'boolean' || typeof entry.isPrerelease !== 'boolean'
      || typeof entry.tagName !== 'string' || (entry.name !== null && typeof entry.name !== 'string')
      || (entry.publishedAt !== null && typeof entry.publishedAt !== 'string')) {
      throw new Error(`invalid release: ${fullName}`)
    }
    if (entry.isDraft || !entry.publishedAt) continue
    releases.push({
      tag: entry.tagName, name: (entry.name ?? '').trim(),
      publishedAt: entry.publishedAt, prerelease: entry.isPrerelease,
    })
  }
  releases.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
  return { releaseCount: page.totalCount, releases: releases.length > 0 ? releases : null }
}

/** 默认分支上的最近提交，作者取提交者账号，未关联账号时退回提交里的署名。 */
export function recentCommits(fullName: string): RepoSnapshot['commitList'] {
  const list = readApi<GitHubCommit[]>(
    `repos/${fullName}/commits?per_page=${COMMIT_SAMPLE}`,
    '[.[] | {sha, message: .commit.message, author: .author.login, avatar_url: .author.avatar_url, name: .commit.author.name, date: .commit.author.date}]',
  )
  if (!Array.isArray(list)) throw new Error(`invalid commits: ${fullName}`)
  const commits = list.map((entry) => ({
    sha: (entry.sha ?? '').slice(0, 7),
    message: (entry.message ?? '').split('\n')[0].trim(),
    author: entry.author ?? entry.name ?? '',
    avatarUrl: entry.avatar_url ?? '',
    date: entry.date ?? '',
  }))
  return commits.length > 0 ? commits : null
}

/** 普通接口失败中止整次写入；统计仍在计算或不可用时沿用该仓库的旧样本。 */
export function collectRepo(fullName: string, previous?: Pick<RepoSnapshot, 'activity' | 'punchCard'>): RepoSnapshot {
  const repo = readApi<GitHubRepository>(`repos/${fullName}`)
  // 公共快照不能收录凭据恰好有权访问的私有仓库。
  if (!repo || repo.private !== false) throw new Error(`repository is not public: ${fullName}`)
  const allLanguages = readApi<Record<string, number>>(`repos/${fullName}/languages`)
  if (!allLanguages || Array.isArray(allLanguages) || typeof allLanguages !== 'object') {
    throw new Error(`invalid languages: ${fullName}`)
  }
  const history = releaseHistory(fullName)
  return {
    fullName: repo.full_name,
    name: repo.name,
    owner: repo.owner?.login ?? fullName.split('/')[0],
    url: repo.html_url,
    avatarUrl: repo.owner?.avatar_url ?? '',
    description: repo.description ?? '',
    homepage: repo.homepage ?? '',
    topics: repo.topics ?? [],
    license: repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ? repo.license.spdx_id : '',
    defaultBranch: repo.default_branch ?? '',
    stars: repo.stargazers_count,
    forks: repo.forks_count,
    openIssues: repo.open_issues_count,
    // watchers_count 是历史遗留的 Stars 别名，真正的订阅数在 subscribers_count。
    watchers: repo.subscribers_count ?? 0,
    contributors: totalCount(`repos/${fullName}/contributors?per_page=1&anon=1`),
    commits: totalCount(`repos/${fullName}/commits?per_page=1`),
    sizeKb: repo.size ?? 0,
    createdAt: repo.created_at,
    pushedAt: repo.pushed_at,
    languages: topLanguages(allLanguages),
    languageTotal: Object.values(allLanguages).reduce((sum, bytes) => sum + bytes, 0),
    release: latestRelease(fullName),
    ...history,
    contributorList: contributorList(fullName),
    commitList: recentCommits(fullName),
    activity: activityWindow(fullName, repo.created_at, previous?.activity),
    punchCard: punchCard(fullName, previous?.punchCard),
  }
}

/** 统一缩进与结尾换行，保证生成的 JSON 有稳定的 diff。 */
export function writeJson(path: string, value: RepoSnapshot[]): void {
  validateSnapshot(value)
  fs.mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n')
    fs.renameSync(temporary, path)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

/** 按仓库名读取旧样本，避免统计接口暂时不可用时用空数据覆盖。 */
export function readPrevious(path: string): Map<string, RepoSnapshot> {
  if (!fs.existsSync(path)) return new Map()
  return new Map(validateSnapshot(JSON.parse(fs.readFileSync(path, 'utf8'))).map((repo) => [repo.fullName.toLowerCase(), repo]))
}

/** 采集端与浏览器共用运行时校验，外部 JSON 不能只靠类型断言。 */
export function validateSnapshot(value: unknown): RepoSnapshot[] {
  const parsed = parseRepoSnapshots(value)
  if (!parsed) throw new Error('invalid or empty repository snapshot')
  return parsed
}
