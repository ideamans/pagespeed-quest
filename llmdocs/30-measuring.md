# Measuring — scores, video, screenshots

Three measurement surfaces, all driven through the same playback proxy so they
see the same page. Choose by the question being asked.

| Question | Command | Read |
| --- | --- | --- |
| Did the score move? | `psq lighthouse playback` | `artifacts/summary.md` |
| What does the difference look like? | `psq loadshow playback` | `artifacts/loadshow.mp4` |
| Did I break the page? | `psq capture --compare <png>` | `artifacts/capture-diff.png` |

Keep the two sides in separate artifact directories. `-a` is an option of the
`lighthouse` / `loadshow` group, so it goes before the sub-subcommand.

## Lighthouse, several runs per state

```sh
for n in 1 2 3; do psq -i ./baseline lighthouse -a ./artifacts/baseline-$n playback; done
for n in 1 2 3; do psq -i ./inventory lighthouse -a ./artifacts/t01-$n playback; done
```

One directory per run — the same `-a` twice overwrites. Name them
`<label>-<n>`, the label naming the state.

Each run writes:

| File | Contents |
| --- | --- |
| `summary.md` | metrics, per-metric scores with weights, overall score, traffic and resource size by type |
| `lighthouse.report.html` | the full report (open it when a number needs explaining) |
| `lighthouse.report.json` | the same, machine-readable — the source for medians and for the diagnosis |
| `lighthouse.digest.png` | score gauge and metrics as one image — the thing to paste into a report |
| `lighthouse-0.trace.json`, `*.devtoolslog.json` | saved assets (`--save-assets`) |

A playback run takes roughly 20–30 seconds: Lighthouse measures the load as
observed (`--throttling-method=provided`) and waits for the page to go quiet.

Options on the `lighthouse` group: `-a/--artifacts` (default `./artifacts`),
`-t/--timeout` (ms, default 30000), `-l/--laud` — show the browser window and
open the report at the end. `--laud` is for watching a run, not for measuring;
a visible browser is not the same environment as the headless one.

### Medians and spread

**Never conclude from one run.** Runs of the same recording are close but not
identical, and an occasional run is an outlier. Take the median of at least three runs
per state, and call a difference real only when it is larger than the spread
(max − min) within each state:

```sh
jq -s -r '
  def median: sort | if length % 2 == 1 then .[length/2|floor] else (.[length/2-1] + .[length/2]) / 2 end;
  map({Score: (.categories.performance.score*100),
       LCP: .audits["largest-contentful-paint"].numericValue,
       FCP: .audits["first-contentful-paint"].numericValue,
       SI:  .audits["speed-index"].numericValue,
       TBT: .audits["total-blocking-time"].numericValue,
       CLS: .audits["cumulative-layout-shift"].numericValue}) as $r
  | ["Score","LCP","FCP","SI","TBT","CLS"][] as $m | [$r[][$m]] as $v
  | "\($m)\t\($v|median)\t\($v|min)\t\($v|max)"' artifacts/baseline-*/lighthouse.report.json
```

### Where the time goes

`lighthouse.report.json` holds the evidence. With
`J=artifacts/baseline-1/lighthouse.report.json`:

| Question | jq |
| --- | --- |
| which audits flag a problem | `.audits[] \| select(.score != null and .score < 1) \| [.id, .displayValue, .metricSavings]` |
| the LCP element | `.audits["lcp-breakdown-insight"].details.items[] \| select(.type=="node") \| .snippet` |
| how LCP time splits | `.audits["lcp-breakdown-insight"].details.items[] \| select(.type=="table") \| .items` |
| the request waterfall | `.audits["network-requests"].details.items` (`networkRequestTime`, `networkEndTime`, `transferSize`, `url`) |
| script cost per URL | `.audits["bootup-time"].details.items` |
| third parties | `.audits["third-parties-insight"].details.items` |

Lighthouse 13 keeps most of its diagnosis in `*-insight` audits. To act on a
URL, look up its `contentFilePath` in `index.json`. `cache-insight`, `bf-cache`,
`modern-http-insight` and interaction metrics describe things a replay cannot
model (see "Experiments").

## Video of the load, before and after

```sh
psq -i ./baseline loadshow -a ./artifacts/video-baseline playback
psq -i ./accepted loadshow -a ./artifacts/video-after    playback
```

Each writes `<artifacts>/loadshow.mp4` — a filmstrip of the load, laid out in
3 columns for mobile recordings and 2 for desktop, plus
`<artifacts>/loadshow/summary.md` and the intermediate frames in
`<artifacts>/loadshow/`.

Use `-c/--credit` to stamp a label into the video, which is what makes a pair of
videos legible side by side:

```sh
psq -i ./baseline loadshow -a ./artifacts/video-baseline -c "Before" playback
psq -i ./accepted loadshow -a ./artifacts/video-after    -c "After — deferred GTM" playback
```

To place them side by side, stack the two MP4s with ffmpeg; `psq` does not
compose videos:

```sh
ffmpeg -i artifacts/video-baseline/loadshow.mp4 -i artifacts/video-after/loadshow.mp4 \
  -filter_complex hstack -c:v libx264 before-after.mp4
```

### Recording *with* loadshow rather than Lighthouse

```sh
psq loadshow recording https://example.com/
```

Lighthouse and loadshow drive the browser slightly differently. If the goal of
the quest is the video rather than the score, record with `loadshow recording`
so that the recording and the playback are driven the same way.

## Screenshot and visual diff

```sh
psq -i ./baseline capture -a ./artifacts/baseline-capture
psq capture -a ./artifacts/t01-capture --compare ./artifacts/baseline-capture/capture.png \
    --baseline-label "Before" --current-label "After"
```

`capture` runs the proxy in **full-throttle** mode — no TTFB, no bandwidth
simulation — because the question is what the page looks like when fully
loaded, not when. Never quote a timing number from a `capture` run.

Output: `capture.png` (rendered at 400×1600, resized to 200×800),
`capture-diff.png`, and `capture-diff.txt` with a text digest of the difference.

Run this after **every** structural edit. A deleted script that also removed a
banner will make every metric better and the page wrong.

## Requests: did the edit stop anything from being sent?

A screenshot cannot show that an analytics beacon, a conversion tag or an API
call stopped firing. The request log can. Every `lighthouse playback`,
`loadshow playback` and `capture` run writes `requests.jsonl` next to its other
artifacts: one JSON line per request the playback proxy answered — `method`,
`url`, `matched` (served from the recording), `served`
(`recorded` / `miss` = host recorded but not this URL, 404 / `no-origin` = host
not recorded, 502), `status`, and for POSTs a body summary (`sha256`, first
1024 bytes). It costs nothing extra: the proxy sees every request anyway.

Compare a trial with the baseline, ignoring order:

```sh
psq requests compare -b ./artifacts/baseline-1 ./artifacts/baseline-2 \
                     -t ./artifacts/t01-defer-gtm-1 ./artifacts/t01-defer-gtm-2
psq requests compare -b ./artifacts/baseline-* -t ./artifacts/t01-* --json   # for a script
```

`-b` / `-t` take `requests.jsonl` files or directories (searched for
`requests.jsonl`, each file one run). Each request becomes a **normalised key**
(method, host, path, the parameters that identify it) and the two sides are
compared as multisets:

| Section | Meaning | Action |
| --- | --- | --- |
| **Lost** | sent in every base run, fewer times in every target run | the edit stopped something; find out whether it matters before adopting |
| **New 404** | answered 404 / 502 (not in the recording) in every target run, more often than in any base run | the edit asks for something the recording does not have — a renamed or moved file, a URL built differently. The page saw an error the live site would not give |
| **Gained** | sent more times in every target run than in any base run | usually a duplicate load or an extra beacon |
| **Flaky** | counts disagree between runs of the same side | not judged. The page itself varies; more runs shrink this list |

`--fail-on-diff` exits with 1 when Lost or New 404 is non-empty.
`--ignore-counts` compares whether each request was sent, not how many times —
use it when the page fetches the same resource again while the browser stays
(a carousel re-requesting its slides, polling): how many repeats a run sees
depends on how long Lighthouse keeps the page open, so the count drifts by one
between runs of the same recording.

**Use at least two base runs.** One run cannot tell a request that is always
sent from one that is sent now and then, and every page has some of the latter
(lazy-loaded images, retry timers, sampling beacons). With two or more, those
land in *Flaky* instead of *Lost*. Compare a few target runs too: the verdict
needs every target run to agree.

### Normalisation

Beacons carry random numbers and times, so raw URLs never match between runs.
By default psq:

- drops cache busters and clocks by name: `_ _ts cachebuster cb correlator eid
  ex_m gtm nocache ord rand random rnd t tag_exp timestamp ts z`, and any name
  ending in `_ms`, `_ts`, `_et`, `_time`, `_timestamp`, `_elapsed`
- drops values that look generated: a run of 10+ digits (epoch times, ids
  built from them), `0.12345…`, `123456789.1700000000`, UUIDs, 16+ character
  tokens of letters and digits, 8+ character lower-case letter-and-digit ids,
  and values containing a 32+ character token
- replaces generated path segments (10+ digits, UUIDs, 16+ character tokens)
  with `*`
- keeps only the identifying parameters of known beacons, from the query and
  from the POST body: Google Analytics including server-side GTM's `/g/collect`
  (`v tid en t ec ea`), Meta Pixel `/tr` (`id ev`), Google Ads / Floodlight
  (`en label type cat src`), Microsoft UET (`ti evt ea ec el gv`), TikTok
  (`event sdkid pixel_code`)
- leaves out Chrome's own background traffic (clock sync, component updates,
  `ListAccounts`), which passes through the proxy too

Add rules for a site with `--drop-param <name>` / `--ignore <regex>`
(repeatable) or a JSON file, `--rules rules.json`, checked before the built-in
ones (the first matching rule wins):

```json
{
  "dropParams": ["sessionid"],
  "ignore": ["/healthcheck$"],
  "rules": [
    { "name": "our beacon", "host": "^collect\\.example\\.com$", "path": "^/v1/event", "method": "POST",
      "keep": ["type", "name"], "body": "params" },
    { "host": "^api\\.example\\.com$", "path": "^/upload", "body": "hash" },
    { "host": "^noise\\.example$", "ignore": true }
  ]
}
```

`host` and `path` are regexes (the host without port, the path without query);
`keep` lists the only parameters that count; `drop` adds names to drop;
`body` is `none` (default), `params` (form, multipart or JSON fields count like
query parameters) or `hash` (the body's SHA-256 is part of the key);
`ignore: true` leaves matching requests out. `"defaults": false` in the file or
`--no-default-rules` turns the built-in list off.

Known limits:

- Only the first 1024 bytes of a body are kept. Fields after that are not
  seen, and a compressed body (`contentEncoding`) is not decoded.
- A parameter whose value changes every run but looks like a word (an upper-case
  random id, a page title with a counter) is not caught by default — it shows
  up as a Lost/Gained pair with the same host and path. Drop it with
  `--drop-param`.
- Repeated fetches late in a run (carousels, polling) change in number with the
  run's length. Seen as one resource Lost by 1 while a sibling is Gained by 1;
  `--ignore-counts` removes it, at the cost of not seeing a doubled beacon.
- Two different events that differ only in a dropped parameter become one key;
  losing one of them still shows as a count going down.
- The log shows what was **requested**, not whether the tag did its job. It is
  one page load: tags that fire on interaction never run.

## Reading `summary.md`

```
## Metrics
- LCP 2780 ms
- CLS 0.02
...
## Scores
- LCP 0.71 x0.25
- TBT 0.88 x0.30
- **Overall** 0.61
## Traffic: Type / Count / Size / Bytes
- script / 14 / 512.3 KB / 524595
```

*Traffic* is what the browser received in this run, as Lighthouse measured it
(after compression, headers included); *Resource* is the decoded body size.
Both come from the report's `network-requests` audit, so they count every
request the page made, including 404s. A change that moves resource size but
not traffic size means you edited something that compresses away — expect
little timing effect.
