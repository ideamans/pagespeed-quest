import Fsp from 'fs/promises'
import Http from 'http'
import Path from 'path'

import test from 'ava'
import Tmp from 'tmp-promise'

import { InventoryRepository } from './inventory.js'
import { PlaybackProxy, withPlaybackProxy } from './playback.js'

test('PlaybackProxy - port throws error when not started', (t) => {
  const proxy = new PlaybackProxy()
  const error = t.throws(() => proxy.port)
  t.is(error?.message, 'Proxy not started')
})

test('PlaybackProxy - inventoryDirPath returns default path', (t) => {
  const proxy = new PlaybackProxy()
  t.true(proxy.inventoryDirPath.endsWith('inventory'))
})

test('PlaybackProxy', async (t) => {
  await Tmp.withDir(
    async (tmp) => {
      const inventoryDir = Path.join(tmp.path, 'inventory')
      await Fsp.mkdir(inventoryDir, { recursive: true })

      // Test inventory - Rust proxy expects inventory.json not index.json
      const inventoryRepository = new InventoryRepository(inventoryDir)
      const entryUrl = 'http://localhost:8099/'
      const resources = await inventoryRepository.saveTransactions([
        {
          method: 'GET',
          url: entryUrl,
          ttfbMs: 0,
          statusCode: 200,
          rawHeaders: {
            'content-type': 'text/plain',
          },
          content: Buffer.from('ok'),
        },
      ])
      await inventoryRepository.saveInventory({ resources, entryUrl })

      // Playback proxy. A request log left by an earlier run is replaced
      const requestLog = Path.join(tmp.path, 'artifacts', 'requests.jsonl')
      await Fsp.mkdir(Path.dirname(requestLog), { recursive: true })
      await Fsp.writeFile(requestLog, '{"url":"stale"}\n')
      await withPlaybackProxy(
        {
          inventoryRepository,
          requestLog,
        },
        {},
        async (proxy) => {
          // Use Node.js HTTP module directly with proxy
          const response = await new Promise<{ statusCode: number; data: string }>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Request timeout')), 5000)

            const req = Http.request(
              {
                host: 'localhost',
                port: proxy.port,
                path: entryUrl,
                method: 'GET',
                headers: {
                  Host: 'localhost:8099',
                },
              },
              (res) => {
                clearTimeout(timeout)
                let data = ''
                res.on('data', (chunk) => {
                  data += chunk
                })
                res.on('end', () => {
                  resolve({
                    statusCode: res.statusCode || 0,
                    data,
                  })
                })
              },
            )

            req.on('error', (err) => {
              clearTimeout(timeout)
              reject(err)
            })

            req.end()
          })

          t.is(response.statusCode, 200)
          t.is(response.data, 'ok')
        },
      )

      const lines = (await Fsp.readFile(requestLog, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      t.is(lines.length, 1)
      t.is(lines[0].url, entryUrl)
      t.is(lines[0].method, 'GET')
      t.true(lines[0].matched)
      t.is(lines[0].served, 'recorded')
      t.is(lines[0].status, 200)

      // appendRequestLog keeps what is there
      await withPlaybackProxy({ inventoryRepository, requestLog, appendRequestLog: true }, {}, async () => {})
      t.is((await Fsp.readFile(requestLog, 'utf8')).trim().split('\n').length, 1)
      const proxy = new PlaybackProxy({ inventoryRepository, requestLog: 'relative/requests.jsonl' })
      t.true(Path.isAbsolute(proxy.requestLog))
    },
    { unsafeCleanup: true },
  )
})
