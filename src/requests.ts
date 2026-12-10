/**
 * Request logs written by the playback proxy (`requests.jsonl`), and the
 * comparison behind `psq requests compare`.
 *
 * The proxy sees every request a page makes during a replay, so its log tells
 * whether an edited page still sends what the original sent. Comparing two logs
 * line by line does not work: beacons carry random numbers and timestamps, and
 * requests arrive in a different order every run. So every request is reduced
 * to a normalised key, and the keys are compared as multisets — order is
 * ignored, counts are not.
 */
import Fs from 'fs'
import Fsp from 'fs/promises'
import Path from 'path'

export const REQUEST_LOG_FILE = 'requests.jsonl'

/** One line of the proxy's request log (`--request-log`). */
export interface RequestLogEntry {
  elapsedMs: number
  method: string
  url: string
  matched: boolean
  served: 'recorded' | 'miss' | 'no-origin' | 'passthrough' | 'error'
  status: number
  contentType?: string
  requestBody?: {
    size: number
    sha256: string
    head: string
    truncated?: boolean
    contentType?: string
    contentEncoding?: string
  }
}

/** A request log of one replay. */
export interface RequestRun {
  path: string
  entries: RequestLogEntry[]
}

/**
 * How the body of a matching request contributes to its key.
 * - `none`: ignored (default)
 * - `params`: parsed as form, multipart or JSON fields and treated like query parameters
 * - `hash`: the body's SHA-256 is part of the key
 */
export type BodyMode = 'none' | 'params' | 'hash'

/** A normalisation rule. The first rule whose host, path and method all match applies. */
export interface NormalizeRule {
  /** Free text shown in `--json` output and errors */
  name?: string
  /** Regex on the host name (no port) */
  host?: string
  /** Regex on the path (without query) */
  path?: string
  /** Exact method, case-insensitive */
  method?: string
  /** Leave the request out of the comparison altogether */
  ignore?: boolean
  /** Keep only these parameters (query and, with body `params`, body fields). Overrides `drop` */
  keep?: string[]
  /** Drop these parameters in addition to the global ones */
  drop?: string[]
  body?: BodyMode
}

/** The normalisation settings (`--rules <file>` takes this as JSON). */
export interface NormalizeConfig {
  /** Include the built-in rules and parameter list. Default true */
  defaults?: boolean
  /** Parameter names dropped everywhere (case-insensitive) */
  dropParams?: string[]
  /** Regexes on the full URL. Matching requests are left out */
  ignore?: string[]
  /** Checked before the built-in rules */
  rules?: NormalizeRule[]
}

/** Query parameters that only carry a cache buster, a random number or a time. */
export const DEFAULT_DROP_PARAMS = [
  '_',
  '_ts',
  'cachebuster',
  'cb',
  'correlator',
  'eid',
  'ex_m',
  'gtm',
  'nocache',
  'ord',
  'rand',
  'random',
  'rnd',
  't',
  'tag_exp',
  'timestamp',
  'ts',
  'z',
]

/** Parameter names that carry a duration or a time (`tw_engaged_ms`, `_et`, `load_time`). */
export const DEFAULT_DROP_PARAM_PATTERN = /(^|_)(ms|ts|et|time|timestamp|elapsed)$/i

/**
 * Built-in rules for well-known beacons. They keep the parameters that say
 * *what* was measured (account, event) and drop everything that changes on
 * every load (client ids, sequence numbers, timings, page titles).
 */
export const DEFAULT_RULES: NormalizeRule[] = [
  {
    // The browser's own traffic (clock sync, component updates, sign-in state).
    // It goes through the proxy too, comes and goes between runs, and is not the page's
    name: 'Chrome background',
    host: '^(clients\\d*\\.google\\.com|update\\.googleapis\\.com|optimizationguide-pa\\.googleapis\\.com|content-autofill\\.googleapis\\.com|safebrowsing\\.googleapis\\.com|[a-z0-9-]+\\.gvt1\\.com)$',
    ignore: true,
  },
  { name: 'Chrome background', host: '^accounts\\.google\\.com$', path: '^/ListAccounts', ignore: true },
  { name: 'Chrome background', host: '^www\\.gstatic\\.com$', path: '^/ohttp_gateway/', ignore: true },
  { name: 'Chrome background', host: '^www\\.google\\.com$', path: '^/async/folae', ignore: true },
  {
    name: 'Google Analytics',
    host: '(^|\\.)google-analytics\\.com$|^analytics\\.google\\.com$',
    path: '/collect$',
    keep: ['v', 'tid', 'en', 't', 'ec', 'ea'],
    body: 'params',
  },
  {
    // GA4 through server-side Google Tag Manager, on the site's own domain
    name: 'Google Analytics (server-side GTM)',
    path: '/g/collect$',
    keep: ['v', 'tid', 'en'],
    body: 'params',
  },
  {
    name: 'Meta Pixel',
    host: '(^|\\.)facebook\\.com$',
    path: '^/tr/?$',
    keep: ['id', 'ev'],
    body: 'params',
  },
  {
    name: 'Google Ads / Floodlight',
    host: '(^|\\.)(doubleclick\\.net|googleadservices\\.com|google\\.[a-z]+(\\.[a-z]+)?)$',
    path: '^/(pagead|ccm|rmkt|activity|ddm)/',
    keep: ['en', 'label', 'type', 'cat', 'src'],
  },
  {
    name: 'Microsoft UET',
    host: '^bat\\.bing\\.com$',
    path: '^/action/',
    keep: ['ti', 'evt', 'ea', 'ec', 'el', 'gv'],
  },
  {
    name: 'TikTok Pixel',
    host: '(^|\\.)tiktok\\.com$',
    path: '/pixel',
    keep: ['event', 'sdkid', 'pixel_code'],
    body: 'params',
  },
]

interface CompiledRule {
  name: string
  host?: RegExp
  path?: RegExp
  method?: string
  ignore: boolean
  keep?: Set<string>
  drop: Set<string>
  body: BodyMode
}

export interface Normalizer {
  /** The key of a request, or undefined when it is left out of the comparison */
  key(entry: RequestLogEntry): string | undefined
}

function compileRule(rule: NormalizeRule): CompiledRule {
  const lower = (xs?: string[]) => (xs ? new Set(xs.map((x) => x.toLowerCase())) : undefined)
  return {
    name: rule.name || `${rule.host ?? '*'} ${rule.path ?? '*'}`,
    host: rule.host ? new RegExp(rule.host, 'i') : undefined,
    path: rule.path ? new RegExp(rule.path) : undefined,
    method: rule.method?.toUpperCase(),
    ignore: !!rule.ignore,
    keep: lower(rule.keep),
    drop: lower(rule.drop) ?? new Set(),
    body: rule.body ?? 'none',
  }
}

/**
 * True for values that look like a timestamp, a random number or a generated id.
 * Such values differ on every load, so the parameter is dropped.
 */
export function isVolatileValue(value: string): boolean {
  if (/\d{10,}/.test(value)) return true // epoch seconds / milliseconds, large random integers, ids built from them
  if (/^0?\.\d{5,}$/.test(value)) return true // Math.random()
  if (/^\d{5,}\.\d{5,}$/.test(value)) return true // client ids such as 123456789.1700000000
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true // UUID
  if (/^[A-Za-z0-9_-]{16,}$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value)) return true // tokens
  if (/^[a-z0-9]{8,}$/.test(value) && /\d/.test(value) && /[a-z]/.test(value)) return true // short random ids, hex
  // Hashes and tokens embedded in a longer value (JSON, nested queries)
  if ([...value.matchAll(/[A-Za-z0-9+=_-]{32,}/g)].some((m) => /\d/.test(m[0]) && /[A-Za-z]/.test(m[0]))) return true
  return false
}

/**
 * True for a whole path segment that looks generated. Stricter than
 * `isVolatileValue`: file names such as `6202c15cf9ed2053.jpg` are kept.
 */
export function isVolatileSegment(segment: string): boolean {
  if (/^\d{10,}$/.test(segment)) return true
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true
  if (/^[A-Za-z0-9_-]{16,}$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment)) return true
  return false
}

/** Path segments that look generated are replaced with `*`. */
export function maskPath(path: string): string {
  return path
    .split('/')
    .map((segment) => (segment && isVolatileSegment(decodeSafe(segment)) ? '*' : segment))
    .join('/')
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * Parameters in a request body. Handles URL-encoded forms (one or more lines,
 * as GA4 batches them), multipart forms and JSON. The proxy keeps only the first
 * 1024 bytes of the body, so fields after that are not seen.
 */
export function bodyParams(body: RequestLogEntry['requestBody']): [string, string][] {
  if (!body?.head) return []
  const head = body.head
  const type = (body.contentType || '').toLowerCase()
  const out: [string, string][] = []

  if (type.includes('multipart/') || /^--\S+\r?\ncontent-disposition/i.test(head)) {
    const re = /name="([^"]+)"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([^\r\n]*)/g
    for (const m of head.matchAll(re)) out.push([m[1], m[2]])
    return out
  }

  const trimmed = head.trimStart()
  if (type.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(head)
      const objects = Array.isArray(parsed) ? parsed : [parsed]
      for (const o of objects) {
        if (!o || typeof o !== 'object') continue
        for (const [k, v] of Object.entries(o)) {
          if (v === null || typeof v !== 'object') out.push([k, String(v)])
        }
      }
    } catch {
      // Cut off at 1024 bytes: take the top-level-looking "name": scalar pairs
      for (const m of head.matchAll(/"([^"\\]+)"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null)/g)) {
        out.push([m[1], m[2].startsWith('"') ? m[2].slice(1, -1) : m[2]])
      }
    }
    return out
  }

  for (const line of head.split(/\r?\n/)) {
    if (!line.includes('=')) continue
    for (const [k, v] of new URLSearchParams(line)) out.push([k, v])
  }
  return out
}

/** Build a normaliser from the settings. Custom rules are checked before the built-in ones. */
export function createNormalizer(config: NormalizeConfig = {}): Normalizer {
  const useDefaults = config.defaults !== false
  const dropParams = new Set(
    [...(useDefaults ? DEFAULT_DROP_PARAMS : []), ...(config.dropParams ?? [])].map((x) => x.toLowerCase()),
  )
  const ignore = (config.ignore ?? []).map((x) => new RegExp(x))
  const rules = [...(config.rules ?? []), ...(useDefaults ? DEFAULT_RULES : [])].map(compileRule)

  return {
    key(entry) {
      if (ignore.some((re) => re.test(entry.url))) return undefined

      const method = (entry.method || 'GET').toUpperCase()
      let url: URL
      try {
        url = new URL(entry.url)
      } catch {
        return `${method} ${entry.url}`
      }
      const host = url.hostname.toLowerCase()
      const rule = rules.find(
        (r) =>
          (!r.host || r.host.test(host)) &&
          (!r.path || r.path.test(url.pathname)) &&
          (!r.method || r.method === method),
      )
      if (rule?.ignore) return undefined

      const params: [string, string][] = [...url.searchParams]
      if (rule?.body === 'params') params.push(...bodyParams(entry.requestBody))

      const kept = params
        .filter(([name, value]) => {
          const n = name.toLowerCase()
          if (rule?.keep) return rule.keep.has(n)
          if (dropParams.has(n) || rule?.drop.has(n)) return false
          if (useDefaults && DEFAULT_DROP_PARAM_PATTERN.test(n)) return false
          return !isVolatileValue(value)
        })
        .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
        .sort()

      const port = url.port ? `:${url.port}` : ''
      let key = `${method} ${url.protocol}//${host}${port}${maskPath(url.pathname)}`
      if (kept.length > 0) key += `?${kept.join('&')}`
      if (rule?.body === 'hash' && entry.requestBody) key += ` body:${entry.requestBody.sha256.slice(0, 16)}`
      return key
    },
  }
}

/** Read and validate a `--rules` file. */
export async function loadNormalizeConfig(path: string): Promise<NormalizeConfig> {
  const json = JSON.parse(await Fsp.readFile(path, 'utf8'))
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`${path}: expected a JSON object`)
  for (const rule of json.rules ?? []) {
    if (rule.body && !['none', 'params', 'hash'].includes(rule.body)) {
      throw new Error(`${path}: rule body must be none, params or hash (got ${rule.body})`)
    }
  }
  // Compile once so that a broken regex fails here, with the file name
  try {
    createNormalizer(json)
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`, { cause: e })
  }
  return json
}

/** Parse a JSONL request log. Blank and unparsable lines are skipped. */
export function parseRequestLog(text: string): RequestLogEntry[] {
  const entries: RequestLogEntry[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (e && typeof e.url === 'string') entries.push(e)
    } catch {
      // A line cut short by a killed process; skip it
    }
  }
  return entries
}

/**
 * Resolve the paths given on the command line to request logs: a file is one
 * run; a directory contributes every `requests.jsonl` below it, each one run.
 */
export async function resolveRequestLogs(paths: string[]): Promise<string[]> {
  const out: string[] = []
  for (const p of paths) {
    const stat = await Fsp.stat(p).catch(() => undefined)
    if (!stat) throw new Error(`Request log not found: ${p}`)
    if (stat.isFile()) {
      out.push(p)
      continue
    }
    const found = findRequestLogs(p)
    if (found.length === 0) throw new Error(`No ${REQUEST_LOG_FILE} under ${p}`)
    out.push(...found)
  }
  return out
}

function findRequestLogs(dir: string): string[] {
  const out: string[] = []
  for (const d of Fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = Path.join(dir, d.name)
    if (d.isDirectory()) out.push(...findRequestLogs(full))
    else if (d.name === REQUEST_LOG_FILE) out.push(full)
  }
  return out
}

export async function loadRequestRuns(paths: string[]): Promise<RequestRun[]> {
  const files = await resolveRequestLogs(paths)
  return Promise.all(files.map(async (path) => ({ path, entries: parseRequestLog(await Fsp.readFile(path, 'utf8')) })))
}

/** A key whose count differs, with the count in each run. */
export interface CompareItem {
  key: string
  /** Count in each base run, in the order of `base.runs` */
  base: number[]
  /** Count in each target run, in the order of `target.runs` */
  target: number[]
  /** Up to three raw URLs seen for the key */
  examples: string[]
  /** Status codes the target runs got for the key */
  statuses?: number[]
}

export interface CompareSide {
  runs: { path: string; requests: number; compared: number }[]
  keys: number
}

export interface CompareResult {
  base: CompareSide
  target: CompareSide
  /** Keys present in base and target the same number of times */
  unchanged: number
  /** In every base run, and fewer times in every target run */
  lost: CompareItem[]
  /** More times in every target run than in any base run (and answered from the recording) */
  gained: CompareItem[]
  /** Not in the recording (404 / 502) in every target run, more often than in any base run */
  newMissing: CompareItem[]
  /** Counts disagree between base runs (or between target runs) so neither lost nor gained can be told */
  flaky: CompareItem[]
}

type Counts = Map<string, number>

function countKeys(
  entries: RequestLogEntry[],
  normalizer: Normalizer,
  presenceOnly: boolean,
  filter?: (e: RequestLogEntry) => boolean,
) {
  const counts: Counts = new Map()
  for (const e of entries) {
    if (filter && !filter(e)) continue
    const k = normalizer.key(e)
    if (k === undefined) continue
    counts.set(k, presenceOnly ? 1 : (counts.get(k) ?? 0) + 1)
  }
  return counts
}

export interface CompareOptions {
  /**
   * Compare whether a request was sent, not how many times. For pages that
   * fetch the same resource again while the browser stays (carousels, polling):
   * the number of repeats depends on how long the run lasts
   */
  ignoreCounts?: boolean
}

type Verdict = 'unchanged' | 'lost' | 'gained' | 'flaky'

/**
 * Compare the counts of one key. Base and target are each a set of runs; a
 * difference only counts when every run on one side is beyond every run on the
 * other, so a request that comes and goes between base runs is flaky, not lost.
 */
export function judge(base: number[], target: number[]): Verdict {
  const bMin = Math.min(...base)
  const bMax = Math.max(...base)
  const tMin = Math.min(...target)
  const tMax = Math.max(...target)
  if (bMin === bMax && tMin === tMax && bMin === tMin) return 'unchanged'
  if (tMax < bMin) return 'lost'
  if (tMin > bMax) return 'gained'
  return 'flaky'
}

const isMissing = (e: RequestLogEntry) => !e.matched && (e.served === 'miss' || e.served === 'no-origin')

/** Compare base runs (their union is the reference) with target runs. */
export function compareRequestRuns(
  baseRuns: RequestRun[],
  targetRuns: RequestRun[],
  normalizer: Normalizer,
  options: CompareOptions = {},
): CompareResult {
  if (baseRuns.length === 0) throw new Error('No base request log')
  if (targetRuns.length === 0) throw new Error('No target request log')

  const presenceOnly = !!options.ignoreCounts
  const all = (runs: RequestRun[]) => runs.map((r) => countKeys(r.entries, normalizer, presenceOnly))
  const missing = (runs: RequestRun[]) => runs.map((r) => countKeys(r.entries, normalizer, presenceOnly, isMissing))
  const baseAll = all(baseRuns)
  const targetAll = all(targetRuns)
  const baseMissing = missing(baseRuns)
  const targetMissing = missing(targetRuns)

  const examples = new Map<string, Set<string>>()
  const statuses = new Map<string, Set<number>>()
  for (const [side, runs] of [
    ['base', baseRuns],
    ['target', targetRuns],
  ] as const) {
    for (const r of runs) {
      for (const e of r.entries) {
        const k = normalizer.key(e)
        if (k === undefined) continue
        const ex = examples.get(k) ?? new Set()
        if (ex.size < 3) ex.add(e.url)
        examples.set(k, ex)
        if (side === 'target') statuses.set(k, (statuses.get(k) ?? new Set()).add(e.status))
      }
    }
  }

  const item = (key: string, base: Counts[], target: Counts[]): CompareItem => ({
    key,
    base: base.map((c) => c.get(key) ?? 0),
    target: target.map((c) => c.get(key) ?? 0),
    examples: [...(examples.get(key) ?? [])],
    statuses: [...(statuses.get(key) ?? [])].sort((a, b) => a - b),
  })

  const keysOf = (counts: Counts[]) => new Set(counts.flatMap((c) => [...c.keys()]))
  const allKeys = [...new Set([...keysOf(baseAll), ...keysOf(targetAll)])].sort()

  const result: CompareResult = {
    base: side(baseRuns, baseAll, normalizer),
    target: side(targetRuns, targetAll, normalizer),
    unchanged: 0,
    lost: [],
    gained: [],
    newMissing: [],
    flaky: [],
  }

  // Requests the recording did not have: judged on the 404/502 answers alone,
  // so a request that used to be served and now is not shows up as well
  const missingKeys = new Set<string>()
  for (const key of [...keysOf(targetMissing)].sort()) {
    const it = item(key, baseMissing, targetMissing)
    if (judge(it.base, it.target) === 'gained') {
      missingKeys.add(key)
      result.newMissing.push({ ...it, statuses: item(key, baseAll, targetAll).statuses })
    }
  }

  for (const key of allKeys) {
    const it = item(key, baseAll, targetAll)
    const verdict = judge(it.base, it.target)
    if (verdict === 'unchanged') result.unchanged++
    else if (verdict === 'gained' && missingKeys.has(key)) continue
    else result[verdict].push(it)
  }

  return result
}

function side(runs: RequestRun[], counts: Counts[], normalizer: Normalizer): CompareSide {
  return {
    runs: runs.map((r) => ({
      path: r.path,
      requests: r.entries.length,
      compared: r.entries.filter((e) => normalizer.key(e) !== undefined).length,
    })),
    keys: new Set(counts.flatMap((c) => [...c.keys()])).size,
  }
}

/** True when the target lost requests or made requests the recording does not have. */
export function hasRegression(result: CompareResult): boolean {
  return result.lost.length > 0 || result.newMissing.length > 0
}

function range(xs: number[]): string {
  const min = Math.min(...xs)
  const max = Math.max(...xs)
  return min === max ? String(min) : `${min}-${max}`
}

/** The human-readable report. */
export function renderCompareText(result: CompareResult): string {
  const lines: string[] = []
  const runs = (label: string, s: CompareSide) => {
    lines.push(`${label}: ${s.runs.length} run(s), ${s.keys} distinct requests`)
    for (const r of s.runs) lines.push(`  ${r.path} (${r.requests} requests, ${r.compared} compared)`)
  }
  runs('Base', result.base)
  runs('Target', result.target)
  lines.push('')
  lines.push(
    `Unchanged ${result.unchanged} / Lost ${result.lost.length} / Gained ${result.gained.length} / ` +
      `New 404 ${result.newMissing.length} / Flaky ${result.flaky.length}`,
  )

  const section = (title: string, note: string, items: CompareItem[], showStatus = false) => {
    if (items.length === 0) return
    lines.push('')
    lines.push(`${title} (${items.length}) — ${note}`)
    lines.push(`  base  target  ${showStatus ? 'status  ' : ''}request`)
    for (const it of items) {
      const status = showStatus ? (it.statuses ?? []).join(',').padEnd(8) : ''
      lines.push(`  ${range(it.base).padEnd(6)}${range(it.target).padEnd(8)}${status}${it.key}`)
    }
  }
  section('Lost', 'sent in every base run, fewer times in the target', result.lost)
  section('New 404', 'not in the recording; the target requested it, the base did not', result.newMissing, true)
  section('Gained', 'sent more times in the target than in any base run', result.gained)
  section('Flaky', 'counts vary between runs of the same side; not judged', result.flaky)
  return lines.join('\n') + '\n'
}
