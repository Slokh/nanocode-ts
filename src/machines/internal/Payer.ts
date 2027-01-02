import * as Service from '../../internal/Service.ts'
import type * as WasmModule from '../../internal/WasmModule.ts'
import type * as Payment from '../Payment.ts'

export type Channels = {
  entries: readonly string[]
  keep(key: string, entry: string | undefined): Promise<void>
}

export type Credentials = {
  account: string
  chain_id: number
  key_authorization?: unknown
  key_type: 'p256' | 'secp256k1'
  private_key: string
}

export type Network = 'mainnet' | 'testnet'

export type Status = {
  network: Network
  services: readonly {
    description: string | null
    host: string
    last: string
    model: boolean
    requests: number
    spent: string
    symbol: string
  }[]
  total: string
  wallet: { account: string; key: string; source: string } | null
}

export class PaymentError extends Error {
  override name = 'Payer.PaymentError'
}

const encoder = new TextEncoder()
const streamEvents = /^event: ?(payment-receipt|payment-need-voucher)\r?$/m
const dataLine = /^data: ?(.*?)\r?$/m
const separator = /\r?\n\r?\n/g

export const packaged = Service.packaged('nanocode_payments.wasm')

export function credentials(key: credentials.Key): Credentials {
  return {
    account: key.address,
    chain_id: key.chainId,
    ...(key.authorization ? { key_authorization: key.authorization } : {}),
    key_type: key.keyType ?? 'secp256k1',
    private_key: key.key,
  }
}

export declare namespace credentials {
  type Key = {
    address: string
    authorization?: unknown
    chainId: number
    key: string
    keyType?: 'p256' | 'secp256k1' | undefined
  }
}

function deposit(amount: string) {
  const [whole = '0', fraction = ''] = amount.split('.')
  return (BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0').slice(0, 6))).toString()
}

export async function create(options: create.Options) {
  const service = await Service.create({
    error: (message) => new PaymentError(message),
    fetch: options.fetch,
    module: options.module ?? packaged,
    name: 'payments',
    onEmit: (message) =>
      options.onChange?.((message as { payments: { notice?: string; status?: Status } }).payments),
    operations: {
      async keep(request) {
        await options.channels?.keep(
          String(request.key),
          typeof request.entry === 'string' ? request.entry : undefined,
        )
        return [{}]
      },
    },
  })
  const command = service.command
  const exchange = service.exchange

  function forward(hook: number, body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reader = body.getReader()
    const streamDecoder = new TextDecoder()
    let buffer = ''
    let pending: Promise<unknown> = Promise.resolve()

    const take = (event: string) => {
      const name = streamEvents.exec(event)?.[1]
      if (!name) return false
      const data = dataLine.exec(event)?.[1] ?? ''
      pending = pending.then(() => command({ event: { data, hook, name } }))
      return true
    }

    const scan = (chunk: Uint8Array | undefined) => {
      buffer += chunk ? streamDecoder.decode(chunk, { stream: true }) : streamDecoder.decode()
      let out = ''
      let start = 0
      for (const match of buffer.matchAll(separator)) {
        const end = match.index + match[0].length
        if (!take(buffer.slice(start, match.index))) out += buffer.slice(start, end)
        start = end
      }
      buffer = buffer.slice(start)
      if (!chunk && buffer && !take(buffer)) out += buffer
      if (!chunk) buffer = ''
      return out
    }

    const finish = async () => {
      await pending.catch(() => undefined)
      await command({ done: { hook } })
    }

    return new ReadableStream<Uint8Array>({
      async cancel(reason) {
        await reader.cancel(reason)
        await finish()
      },
      async pull(controller) {
        for (;;) {
          const read = await reader.read()
          if (read.done) {
            const rest = scan(undefined)
            if (rest) controller.enqueue(encoder.encode(rest))
            await pending
            await finish()
            controller.close()
            return
          }
          const out = scan(read.value)
          if (out) {
            controller.enqueue(encoder.encode(out))
            return
          }
        }
      },
    })
  }

  async function fetch(
    input: RequestInfo | URL,
    init: RequestInit = {},
    paying: fetch.Options = {},
  ): Promise<Response> {
    const request = new Request(input, init)
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined
    const reply = await exchange<{
      handle?: number
      headers?: [string, string][]
      hook?: number | null
      pay: number
      status: number
    }>(
      {
        pay: {
          deposit: (() => {
            const opening = paying.deposit ?? options.deposit
            return opening === undefined ? null : deposit(opening)
          })(),
          headers: [...request.headers],
          method: request.method,
          url: request.url,
        },
      },
      body,
    )
    const paid = reply.value
    if (paid.handle === undefined) {
      service.release(paid.pay)
      return new Response(reply.body, { headers: paid.headers, status: paid.status })
    }
    service.release(paid.pay, paid.handle)
    const response = service.take(paid.handle)
    if (!response) throw new PaymentError('the payment flow returned no response')
    const hook = paid.hook
    if (hook === null || hook === undefined) return response
    if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await command({ done: { hook } })
      return response
    }
    const wrapped = new Response(forward(hook, response.body), {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    })
    return Object.defineProperty(wrapped, 'url', { value: response.url })
  }

  await command({
    open: {
      channels: options.channels ? [...options.channels.entries] : null,
      network: options.network ?? 'mainnet',
    },
  })

  return {
    close: () => command<Payment.Closing[]>({ close: null }),
    fetch,
    forget: () => command<null>({ forget: null }),
    fundingUrl: () => command<string | null>({ funding_url: null }),
    install: (credentials: Credentials) => command<Status>({ install: credentials }),
    status: () => command<Status>({ status: null }),
  }
}

export declare namespace create {
  type Options = {
    channels?: Channels | undefined
    deposit?: string | undefined
    fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined
    module?: WasmModule.Source | undefined
    network?: Network | undefined
    onChange?: ((change: { notice?: string; status?: Status }) => void) | undefined
  }
}

export declare namespace fetch {
  type Options = {
    deposit?: Payment.Deposit['opening'] | undefined
  }
}

export type Payer = Awaited<ReturnType<typeof create>>
