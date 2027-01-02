import type * as WasmModule from '../internal/WasmModule.ts'
import * as Payer from './internal/Payer.ts'
import * as Mcp from './Mcp.ts'
import type * as Payment from './Payment.ts'
import * as Wallet from './Wallet.ts'

export const window = 30_000

const send = globalThis.fetch.bind(globalThis)

export type Service = {
  calls: number
  charges: readonly { amount: bigint; at: number }[]
  name: string
  spent: bigint
}

export type Ledger = {
  calls: number
  services: readonly Service[]
  total: bigint
}

function units(amount: string) {
  const [whole = '0', fraction = ''] = amount.split('.')
  return (
    BigInt(whole) * 10n ** BigInt(Wallet.mach.decimals) +
    BigInt(fraction.padEnd(Wallet.mach.decimals, '0'))
  )
}

export function create(connected: Wallet.AccessKey, options: create.Options = {}) {
  const servers = options.servers ?? Mcp.servers
  const prefix = `nanocode.machines.${connected.keyAddress.toLowerCase()}.core.`
  let ledger: Ledger = { calls: 0, services: [], total: 0n }
  const listeners = new Set<() => void>()

  function update(status: Payer.Status) {
    const now = Date.now()
    const services = status.services.map((entry): Service => {
      const host = entry.host.split('.')[0] ?? entry.host
      const name = entry.description ? `${host} · ${entry.description}` : host
      const spent = units(entry.spent)
      const previous = ledger.services.find((service) => service.name === name)
      const amount = spent - (previous?.spent ?? 0n)
      return {
        calls: entry.requests,
        charges: [
          ...(previous?.charges ?? []).filter((item) => now - item.at < window),
          ...(amount > 0n ? [{ amount, at: now }] : []),
        ],
        name,
        spent,
      }
    })
    ledger = {
      calls: services.reduce((sum, service) => sum + service.calls, 0),
      services,
      total: services.reduce((sum, service) => sum + service.spent, 0n),
    }
    for (const listener of listeners) listener()
  }

  const build = async () => {
    const entries: string[] = []
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      const value = key?.startsWith(prefix) ? localStorage.getItem(key) : null
      if (value) entries.push(value)
    }
    const payer = await Payer.create({
      channels: {
        entries,
        keep: async (key, entry) => {
          if (entry === undefined) localStorage.removeItem(prefix + key)
          else localStorage.setItem(prefix + key, entry)
        },
      },
      deposit: options.deposit?.opening,
      fetch: (input, init) =>
        send(input, Mcp.server(input, servers) ? Mcp.crossOrigin(init) : init),
      module: options.payments,
      network: 'mainnet',
      onChange: (change) => {
        if (change.status) update(change.status)
      },
    })
    await payer.install(
      Payer.credentials({
        address: connected.address,
        authorization: connected.authorization,
        chainId: Wallet.mach.chainId,
        key: connected.key,
        keyType: 'secp256k1',
      }),
    )
    return payer
  }

  let ready: ReturnType<typeof build> | undefined

  return {
    close: async () => (await (ready ??= build())).close(),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
      (await (ready ??= build())).fetch(input, init)) as typeof fetch,
    ledger: () => ledger,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export declare namespace create {
  type Options = {
    deposit?: Payment.Deposit | undefined
    payments?: WasmModule.Source | undefined
    servers?: readonly Mcp.Server[] | undefined
  }
}

export type Client = ReturnType<typeof create>
