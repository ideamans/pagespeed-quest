import Fsp from 'fs/promises'
import Path from 'path'

import test from 'ava'
import Tmp from 'tmp-promise'

import {
  bodyParams,
  compareRequestRuns,
  createNormalizer,
  hasRegression,
  isVolatileSegment,
  isVolatileValue,
  judge,
  loadNormalizeConfig,
  loadRequestRuns,
  maskPath,
  parseRequestLog,
  renderCompareText,
  RequestLogEntry,
  RequestRun,
  resolveRequestLogs,
} from './requests.js'

function req(url: string, extra: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return { elapsedMs: 0, method: 'GET', url, matched: true, served: 'recorded', status: 200, ...extra }
}

function run(path: string, ...entries: RequestLogEntry[]): RequestRun {
  return { path, entries }
}

const missing = (status = 404): Partial<RequestLogEntry> => ({
  matched: false,
  served: status === 502 ? 'no-origin' : 'miss',
  status,
})

test('isVolatileValue - timestamps, random numbers and generated ids', (t) => {
  t.true(isVolatileValue('1796889762661'))
  t.true(isVolatileValue('1796889762'))
  t.true(isVolatileValue('0.123456789'))
  t.true(isVolatileValue('.98765'))
  t.true(isVolatileValue('815903290.1796889867'))
  t.true(isVolatileValue('fe3c3d2b-df38-44c0-8e1b-ecaacc922a99'))
  t.true(isVolatileValue('Ab3dEf7hIj9kLm1nOp'))
  t.true(isVolatileValue('y5zpzyhucu'))
  t.true(isVolatileValue('anon-1796889869668-4241908471'))
  t.true(isVolatileValue('[{"pdl_query":"Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg=="}]'))

  t.false(isVolatileValue('PageView'))
  t.false(isVolatileValue('GTM-K7X2PQ'))
  t.false(isVolatileValue('G-7ZC03B7B09'))
  t.false(isVolatileValue('123456'))
  t.false(isVolatileValue('page_view'))
  t.false(isVolatileValue('https://example.com/wp-content/uploads/2026/12/08184903/w_850/a.jpg'))
})

test('isVolatileSegment / maskPath - file names are kept', (t) => {
  t.true(isVolatileSegment('1001050424'))
  t.true(isVolatileSegment('ce9ae760-8822-453d-9917-6eee4a7db6d2'))
  t.true(isVolatileSegment('Ab3dEf7hIj9kLm1nOp'))
  t.false(isVolatileSegment('6202c15cf9ed20534f63567288734c181.jpg'))
  t.false(isVolatileSegment('pversf7q'))
  t.is(maskPath('/pagead/conversion/1001050424/'), '/pagead/conversion/*/')
  t.is(maskPath('/tags/ce9ae760-8822-453d-9917-6eee4a7db6d2/events'), '/tags/*/events')
  t.is(maskPath('/a/%E0%A4%A/b'), '/a/%E0%A4%A/b')
})

test('bodyParams - urlencoded, multi-line, multipart and JSON', (t) => {
  t.deepEqual(bodyParams(undefined), [])
  t.deepEqual(bodyParams({ size: 0, sha256: '', head: '' }), [])

  t.deepEqual(bodyParams({ size: 1, sha256: '', head: 'id=1&ev=PageView', contentType: 'text/plain' }), [
    ['id', '1'],
    ['ev', 'PageView'],
  ])

  // GA4 batches one event per line
  t.deepEqual(bodyParams({ size: 1, sha256: '', head: 'en=scroll&_et=12\r\nen=click\r\n' }), [
    ['en', 'scroll'],
    ['_et', '12'],
    ['en', 'click'],
  ])

  const multipart = [
    '------b',
    'Content-Disposition: form-data; name="id"',
    '',
    '146898883958233',
    '------b',
    'Content-Disposition: form-data; name="ev"',
    '',
    'PageView',
    '------b--',
  ].join('\r\n')
  t.deepEqual(bodyParams({ size: 1, sha256: '', head: multipart }), [
    ['id', '146898883958233'],
    ['ev', 'PageView'],
  ])
  t.deepEqual(
    bodyParams({ size: 1, sha256: '', head: multipart, contentType: 'multipart/form-data; boundary=----b' }),
    [
      ['id', '146898883958233'],
      ['ev', 'PageView'],
    ],
  )

  t.deepEqual(bodyParams({ size: 1, sha256: '', head: '{"event":"Pageview","n":1,"ok":true,"o":{"x":1},"z":null}' }), [
    ['event', 'Pageview'],
    ['n', '1'],
    ['ok', 'true'],
    ['z', 'null'],
  ])
  t.deepEqual(bodyParams({ size: 1, sha256: '', head: '[{"event":"a"},1]', contentType: 'application/json' }), [
    ['event', 'a'],
  ])
  // Cut off at 1024 bytes: fall back to scanning "name": value pairs
  t.deepEqual(bodyParams({ size: 5000, sha256: '', head: '{"event":"Pageview","n":2,"context":{"page":"htt' }), [
    ['event', 'Pageview'],
    ['n', '2'],
  ])
})

test('createNormalizer - drops cache busters and volatile values, sorts parameters', (t) => {
  const n = createNormalizer()
  t.is(
    n.key(req('https://Example.com/a.js?b=2&cb=99&a=1&_=17968897&ts=1&id=GTM-ABC&r=1796889762661')),
    'GET https://example.com/a.js?a=1&b=2&id=GTM-ABC',
  )
  t.is(n.key(req('https://example.com:8443/x?tw_engaged_ms=7&load_time=3&_et=4')), 'GET https://example.com:8443/x')
  t.is(n.key(req('not a url', { method: 'post' })), 'POST not a url')
  t.is(n.key(req('https://example.com/', { method: undefined as unknown as string })), 'GET https://example.com/')
})

test('createNormalizer - built-in beacon rules', (t) => {
  const n = createNormalizer()
  // Meta Pixel GET and POST reduce to the same key
  t.is(
    n.key(req('https://www.facebook.com/tr/?id=1468&ev=PageView&dl=x&ts=1&ec=0&fbp=fb.2.17968898.8832')),
    'GET https://www.facebook.com/tr/?ev=PageView&id=1468',
  )
  t.is(
    n.key(
      req('https://www.facebook.com/tr/', {
        method: 'POST',
        requestBody: {
          size: 30,
          sha256: 'x',
          head: 'id=1468&ev=PageView&dl=https%3A%2F%2Fexample.com&ts=1796889762661',
          contentType: 'application/x-www-form-urlencoded',
        },
      }),
    ),
    'POST https://www.facebook.com/tr/?ev=PageView&id=1468',
  )
  // GA4, including server-side GTM on the site's domain
  t.is(
    n.key(req('https://region1.google-analytics.com/g/collect?v=2&tid=G-1&en=page_view&_p=123&sid=9&cid=1.2')),
    'GET https://region1.google-analytics.com/g/collect?en=page_view&tid=G-1&v=2',
  )
  t.is(
    n.key(
      req('https://shop.example/sgtm/g/collect?v=2&tid=G-1&_s=3', {
        method: 'POST',
        requestBody: { size: 1, sha256: 'x', head: 'en=scroll&_et=1\r\nen=click' },
      }),
    ),
    'POST https://shop.example/sgtm/g/collect?en=click&en=scroll&tid=G-1&v=2',
  )
  // Google Ads: the conversion id in the path is masked, experiments dropped
  t.is(
    n.key(req('https://googleads.g.doubleclick.net/pagead/viewthroughconversion/7676470/?random=1&tag_exp=1~2&en=x')),
    'GET https://googleads.g.doubleclick.net/pagead/viewthroughconversion/7676470/?en=x',
  )
  // Chrome's own traffic is left out
  t.is(n.key(req('http://clients2.google.com/time/1/current?cup2key=x')), undefined)
  t.is(n.key(req('https://accounts.google.com/ListAccounts?gpsia=1')), undefined)
  t.not(n.key(req('https://accounts.google.com/o/oauth2/auth')), undefined)
})

test('createNormalizer - custom rules, dropped parameters, ignored URLs, no defaults', (t) => {
  const n = createNormalizer({
    dropParams: ['session'],
    ignore: ['/health$'],
    rules: [
      { host: '^api\\.example$', path: '^/beacon', method: 'post', keep: ['kind'], body: 'params' },
      { host: '^api\\.example$', path: '^/upload', body: 'hash' },
      { host: '^api\\.example$', path: '^/drop', drop: ['v'] },
      { host: '^noise\\.example$', ignore: true },
    ],
  })
  t.is(n.key(req('https://example.com/health')), undefined)
  t.is(n.key(req('https://noise.example/anything')), undefined)
  t.is(n.key(req('https://example.com/?session=abc&a=1')), 'GET https://example.com/?a=1')
  t.is(
    n.key(
      req('https://api.example/beacon?x=1', {
        method: 'POST',
        requestBody: { size: 1, sha256: 'x', head: '{"kind":"view","at":5}' },
      }),
    ),
    'POST https://api.example/beacon?kind=view',
  )
  // The method does not match: falls through to the generic handling
  t.is(n.key(req('https://api.example/beacon?x=1')), 'GET https://api.example/beacon?x=1')
  t.is(
    n.key(req('https://api.example/upload', { requestBody: { size: 1, sha256: '0123456789abcdef0123', head: '' } })),
    'GET https://api.example/upload body:0123456789abcdef',
  )
  t.is(n.key(req('https://api.example/upload')), 'GET https://api.example/upload')
  t.is(n.key(req('https://api.example/drop?v=3&w=4')), 'GET https://api.example/drop?w=4')

  const bare = createNormalizer({ defaults: false })
  t.is(bare.key(req('https://example.com/?cb=1&tw_engaged_ms=2')), 'GET https://example.com/?cb=1&tw_engaged_ms=2')
  t.is(bare.key(req('https://example.com/?r=1796889762661')), 'GET https://example.com/')
  t.not(bare.key(req('http://clients2.google.com/time')), undefined)
  t.is(createNormalizer({ rules: [{}] }).key(req('https://example.com/?cb=1')), 'GET https://example.com/')
})

test('judge - a difference counts only when every run agrees', (t) => {
  t.is(judge([1, 1], [1]), 'unchanged')
  t.is(judge([2, 2], [1, 1]), 'lost')
  t.is(judge([2, 3], [1]), 'lost')
  t.is(judge([1], [2, 3]), 'gained')
  t.is(judge([0, 1], [0]), 'flaky')
  t.is(judge([1, 1], [0, 1]), 'flaky')
  t.is(judge([1, 1], [1, 2]), 'flaky')
})

test('compareRequestRuns - lost, gained, new 404 and flaky', (t) => {
  const n = createNormalizer()
  const common = [req('https://site.example/'), req('https://site.example/app.js?v=1')]
  const base = [
    run(
      'base/1',
      ...common,
      req('https://www.facebook.com/tr/?id=1&ev=PageView&ts=1'),
      req('https://cdn.example/flaky.js'),
      req('https://site.example/missing-before.js', missing(404)),
    ),
    run(
      'base/2',
      ...common,
      req('https://www.facebook.com/tr/?id=1&ev=PageView&ts=2'),
      req('https://site.example/missing-before.js', missing(404)),
    ),
  ]
  const target = [
    run(
      'target/1',
      ...common,
      req('https://site.example/new.js'),
      req('https://connect.facebook.net/en_US/fbevents.js', missing(502)),
      req('https://site.example/missing-before.js', missing(404)),
      req('https://site.example/app.js?v=1', missing(404)),
    ),
  ]

  const result = compareRequestRuns(base, target, n)
  t.deepEqual(
    result.lost.map((i) => [i.key, i.base, i.target]),
    [['GET https://www.facebook.com/tr/?ev=PageView&id=1', [1, 1], [0]]],
  )
  t.deepEqual(result.lost[0].examples, [
    'https://www.facebook.com/tr/?id=1&ev=PageView&ts=1',
    'https://www.facebook.com/tr/?id=1&ev=PageView&ts=2',
  ])
  // app.js was requested once more, but that extra request is the new 404: not listed as gained
  t.deepEqual(
    result.gained.map((i) => i.key),
    ['GET https://site.example/new.js'],
  )
  // A request that used to be served and now 404s, and a host no longer recorded
  t.deepEqual(
    result.newMissing.map((i) => [i.key, i.statuses]),
    [
      ['GET https://connect.facebook.net/en_US/fbevents.js', [502]],
      ['GET https://site.example/app.js?v=1', [200, 404]],
    ],
  )
  t.deepEqual(
    result.flaky.map((i) => i.key),
    ['GET https://cdn.example/flaky.js'],
  )
  t.is(result.unchanged, 2)
  t.is(result.base.runs.length, 2)
  t.is(result.base.runs[0].requests, 5)
  t.is(result.target.keys, 5)
  t.true(hasRegression(result))

  const same = compareRequestRuns(base, base, n)
  t.false(hasRegression(same))
  t.is(same.lost.length + same.gained.length + same.newMissing.length, 0)

  // A request missing in the base too is not new
  const stillMissing = compareRequestRuns(base, [run('t', ...base[1].entries)], n)
  t.is(stillMissing.newMissing.length, 0)

  // Ignored requests count as requests but are not compared
  const ignored = compareRequestRuns([run('b', req('http://clients2.google.com/x'))], [run('t')], n)
  t.is(ignored.base.runs[0].requests, 1)
  t.is(ignored.base.runs[0].compared, 0)
  t.is(ignored.unchanged, 0)

  // --ignore-counts: a resource fetched again while the browser stays is not lost
  const repeats = [run('b', req('https://a.example/slide.jpg'), req('https://a.example/slide.jpg'))]
  const once = [run('t', req('https://a.example/slide.jpg'))]
  t.is(compareRequestRuns(repeats, once, n).lost.length, 1)
  const presence = compareRequestRuns(repeats, once, n, { ignoreCounts: true })
  t.is(presence.lost.length, 0)
  t.is(presence.unchanged, 1)
  t.is(presence.base.runs[0].compared, 2)

  t.throws(() => compareRequestRuns([], target, n), { message: 'No base request log' })
  t.throws(() => compareRequestRuns(base, [], n), { message: 'No target request log' })
})

test('renderCompareText - summary and sections', (t) => {
  const n = createNormalizer()
  const base = [
    run('b1', req('https://a.example/x.js'), req('https://a.example/f.js')),
    run('b2', req('https://a.example/x.js')),
  ]
  const target = [run('t1', req('https://a.example/y.js', missing(404)), req('https://a.example/z.js'))]
  const text = renderCompareText(compareRequestRuns(base, target, n))
  t.true(text.includes('Base: 2 run(s), 2 distinct requests'))
  t.true(text.includes('  b1 (2 requests, 2 compared)'))
  t.true(text.includes('Unchanged 0 / Lost 1 / Gained 1 / New 404 1 / Flaky 1'))
  t.regex(text, /Lost \(1\)[^\n]*\n {2}base {2}target {2}request\n {2}1 {5}0 {7}GET https:\/\/a\.example\/x\.js/)
  t.regex(
    text,
    /New 404 \(1\)[^\n]*\n {2}base {2}target {2}status {2}request\n {2}0 {5}1 {7}404 {5}GET https:\/\/a\.example\/y\.js/,
  )
  t.regex(text, /Flaky \(1\)[^\n]*\n[^\n]*\n {2}0-1 {3}0 {7}GET https:\/\/a\.example\/f\.js/)

  const clean = renderCompareText(compareRequestRuns(base.slice(1), base.slice(1), n))
  t.false(clean.includes('Lost ('))
})

test('parseRequestLog - skips blank and broken lines', (t) => {
  const text = [JSON.stringify(req('https://a/')), '', '{"broken', JSON.stringify({ x: 1 }), 'null'].join('\n')
  t.deepEqual(
    parseRequestLog(text).map((e) => e.url),
    ['https://a/'],
  )
})

test('loadRequestRuns / resolveRequestLogs - files and directories', async (t) => {
  await Tmp.withDir(
    async (tmp) => {
      const write = async (rel: string, entries: RequestLogEntry[]) => {
        const p = Path.join(tmp.path, rel)
        await Fsp.mkdir(Path.dirname(p), { recursive: true })
        await Fsp.writeFile(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
        return p
      }
      const single = await write('single.jsonl', [req('https://a/')])
      await write('base/run2/requests.jsonl', [req('https://a/'), req('https://b/')])
      await write('base/run1/requests.jsonl', [req('https://a/')])
      await write('base/run1/other.jsonl', [req('https://x/')])
      await Fsp.mkdir(Path.join(tmp.path, 'empty'))

      t.deepEqual(await resolveRequestLogs([single]), [single])
      t.deepEqual(
        (await resolveRequestLogs([Path.join(tmp.path, 'base')])).map((p) => Path.relative(tmp.path, p)),
        [Path.join('base', 'run1', 'requests.jsonl'), Path.join('base', 'run2', 'requests.jsonl')],
      )
      const runs = await loadRequestRuns([Path.join(tmp.path, 'base'), single])
      t.deepEqual(
        runs.map((r) => r.entries.length),
        [1, 2, 1],
      )

      await t.throwsAsync(resolveRequestLogs([Path.join(tmp.path, 'nope')]), { message: /Request log not found/ })
      await t.throwsAsync(resolveRequestLogs([Path.join(tmp.path, 'empty')]), { message: /No requests\.jsonl under/ })
    },
    { unsafeCleanup: true },
  )
})

test('loadNormalizeConfig - validates the rules file', async (t) => {
  await Tmp.withDir(
    async (tmp) => {
      const write = async (name: string, body: string) => {
        const p = Path.join(tmp.path, name)
        await Fsp.writeFile(p, body)
        return p
      }
      const ok = await write('ok.json', JSON.stringify({ dropParams: ['sid'], rules: [{ host: 'x', keep: ['a'] }] }))
      t.deepEqual((await loadNormalizeConfig(ok)).dropParams, ['sid'])
      t.deepEqual(await loadNormalizeConfig(await write('empty.json', '{}')), {})

      await t.throwsAsync(loadNormalizeConfig(await write('array.json', '[]')), { message: /expected a JSON object/ })
      await t.throwsAsync(loadNormalizeConfig(await write('null.json', 'null')), { message: /expected a JSON object/ })
      await t.throwsAsync(loadNormalizeConfig(await write('body.json', JSON.stringify({ rules: [{ body: 'all' }] }))), {
        message: /rule body must be none, params or hash/,
      })
      await t.throwsAsync(loadNormalizeConfig(await write('regex.json', JSON.stringify({ ignore: ['('] }))), {
        message: /regex\.json: Invalid regular expression/,
      })
    },
    { unsafeCleanup: true },
  )
})
