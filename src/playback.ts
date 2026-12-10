import Fsp from 'fs/promises'
import Path from 'path'

import { Proxy as RustProxy, startPlayback } from 'rust-http-playback-proxy'

import { Inventory, InventoryRepository } from './inventory.js'
import { DependencyInterface, DeviceType } from './types.js'

export interface PlaybackProxyOptions {
  inventoryRepository?: InventoryRepository
  port?: number
  fullThrottle?: boolean
  /**
   * Write one JSON line per request the proxy answers to this file
   * (`requests.jsonl`). An existing file is replaced, so the log holds this run only.
   */
  requestLog?: string
  /** Keep an existing request log and append to it instead of replacing it */
  appendRequestLog?: boolean
}

export type PlaybackProxyDependency = Pick<DependencyInterface, 'logger'>

export class PlaybackProxy {
  rustProxy?: RustProxy
  inventoryRepository!: InventoryRepository
  entryUrl?: string
  deviceType?: DeviceType
  requestedPort?: number
  fullThrottle?: boolean
  requestLog?: string
  appendRequestLog?: boolean
  dependency: PlaybackProxyDependency

  constructor(options?: PlaybackProxyOptions, dependency?: PlaybackProxyDependency) {
    options ||= {}
    this.dependency = dependency || {}

    // Inventory repository
    this.inventoryRepository = options.inventoryRepository ?? new InventoryRepository(undefined, this.dependency)

    // Port
    this.requestedPort = options.port

    // Full throttle
    this.fullThrottle = options.fullThrottle

    // Request log
    this.requestLog = options.requestLog ? Path.resolve(options.requestLog) : undefined
    this.appendRequestLog = !!options.appendRequestLog
  }

  async start() {
    this.dependency.logger?.info(`Starting playback proxy...`)

    // Load inventory to get entryUrl and deviceType
    const inventory: Inventory = await this.inventoryRepository.loadInventory()
    this.entryUrl = inventory.entryUrl
    this.deviceType = inventory.deviceType

    // The proxy appends to the log; start from an empty file unless asked to keep it
    if (this.requestLog) {
      await Fsp.mkdir(Path.dirname(this.requestLog), { recursive: true })
      if (!this.appendRequestLog) await Fsp.rm(this.requestLog, { force: true })
    }

    this.rustProxy = await startPlayback({
      inventoryDir: this.inventoryRepository.dirPath,
      port: this.requestedPort || 0,
      fullThrottle: this.fullThrottle,
      requestLog: this.requestLog,
    })

    this.dependency.logger?.info(`Playback proxy started on port ${this.rustProxy.port}`)
  }

  get port(): number {
    if (!this.rustProxy) throw new Error('Proxy not started')
    return this.rustProxy.port
  }

  get inventoryDirPath(): string {
    return this.inventoryRepository.dirPath
  }

  async stop() {
    if (this.rustProxy) {
      this.dependency.logger?.info(`Stopping playback proxy...`)
      await this.rustProxy.stop()
      this.dependency.logger?.info(`Playback proxy stopped`)
    }
  }
}

export async function withPlaybackProxy(
  options: PlaybackProxyOptions,
  dependency: PlaybackProxyDependency,
  cb: (proxy: PlaybackProxy) => Promise<void>,
): Promise<void> {
  const proxy = new PlaybackProxy(options, dependency)
  await proxy.start()
  try {
    await cb(proxy)
  } finally {
    await proxy.stop()
  }
}
