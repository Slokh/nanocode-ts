import * as WasmModule from '../../internal/WasmModule.ts'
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

const decoder = new TextDecoder()
const encoder = new TextEncoder()
const streamEvents = /^event: ?(payment-receipt|payment-need-voucher)\r?$/m
const dataLine = /^data: ?(.*?)\r?$/m
const separator = /\r?\n\r?\n/g

let packagedModule: Promise<WebAssembly.Module> | undefined

export function packaged(): Promise<WebAssembly.Module> {
  packagedModule ??= (async () => {
    const process = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
      .process
    const fs = process?.getBuiltinModule?.('node:fs') as
      | { promises: { readFile(path: URL): Promise<Uint8Array> } }
      | undefined
    const meta = import.meta as { resolve?: (specifier: string) => string }
    if (!fs || !meta.resolve)
      throw new Error(
        "payments need nanocode-ts's nanocode_payments.wasm: this host can't load it, so pass it as the payments option",
      )
    const bytes = await fs.promises.readFile(
      new URL(meta.resolve('nanocode-ts/nanocode_payments.wasm')),
    )
    return (
      WebAssembly as unknown as { compile(bytes: Uint8Array): Promise<WebAssembly.Module> }
    ).compile(bytes)
  })()
  packagedModule.catch(() => (packagedModule = undefined))
  return packagedModule
}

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

function pack(value: unknown, body: Uint8Array = new Uint8Array()) {
  const text = encoder.encode(JSON.stringify(value))
  const bytes = new Uint8Array(4 + text.length + body.length)
  new DataView(bytes.buffer).setUint32(0, text.length, true)
  bytes.set(text, 4)
  bytes.set(body, 4 + text.length)
  return bytes
}

function unpack(bytes: Uint8Array<ArrayBuffer>) {
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true)
  return {
    body: bytes.slice(4 + length),
    value: JSON.parse(decoder.decode(bytes.subarray(4, 4 + length))) as Record<string, unknown>,
  }
}

function deposit(amount: string) {
  const [whole = '0', fraction = ''] = amount.split('.')
  return (BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0').slice(0, 6))).toString()
}

export async function create(options: create.Options) {
  const module = await WasmModule.resolve(options.module ?? packaged)
  const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const commands = new Map<
    number,
    { reject: (error: Error) => void; resolve: (value: unknown) => void }
  >()
  const responses = new Map<
    number,
    {
      pay: number
      reader?: ReadableStreamDefaultReader<Uint8Array> | undefined
      response: Response
    }
  >()
  let next = 1

  type Exports = {
    allocate(length: number): number
    answer(id: number, pointer: number, length: number): void
    command(id: number, pointer: number, length: number): void
    memory: WebAssembly.Memory
  }

  let exports: Exports | undefined

  const live = () => {
    if (!exports) throw new Error('the payments module is not instantiated')
    return exports
  }

  const memory = () => new Uint8Array(live().memory.buffer)

  const write = (bytes: Uint8Array) => {
    const pointer = live().allocate(bytes.length)
    memory().set(bytes, pointer)
    return pointer
  }

  const answer = (id: number, value: unknown, body?: Uint8Array) => {
    const bytes = pack(value, body)
    live().answer(id, write(bytes), bytes.length)
  }

  async function perform(
    request: Record<string, unknown>,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<[unknown, Uint8Array?]> {
    switch (request.op) {
      case 'fetch': {
        const response = await send(String(request.url), {
          body: body.length ? body : undefined,
          headers: request.headers as [string, string][],
          method: String(request.method),
        })
        const handle = next++
        responses.set(handle, { pay: Number(request.pay), response })
        return [{ handle, headers: [...response.headers], status: response.status }]
      }
      case 'keep':
        await options.channels?.keep(
          String(request.key),
          typeof request.entry === 'string' ? request.entry : undefined,
        )
        return [{}]
      case 'read': {
        const handle = Number(request.handle)
        const entry = responses.get(handle)
        if (!entry?.response.body) {
          responses.delete(handle)
          return [{ done: true }]
        }
        entry.reader ??= entry.response.body.getReader()
        const read = await entry.reader.read()
        if (read.done) {
          responses.delete(handle)
          return [{ done: true }]
        }
        return [{}, read.value]
      }
      case 'sleep':
        await new Promise((resolve) => setTimeout(resolve, Number(request.ms)))
        return [{}]
      default:
        throw new Error(`the payments module asked for an unknown operation: ${String(request.op)}`)
    }
  }

  const imports = {
    payments: {
      call(id: number, pointer: number, length: number) {
        const request = unpack(memory().slice(pointer, pointer + length))
        void perform(request.value, request.body).then(
          (result) => answer(id, result[0], result[1]),
          (error: unknown) =>
            answer(id, { error: error instanceof Error ? error.message : String(error) }),
        )
      },
      clock(monotonic: number) {
        return monotonic ? performance.now() : Date.now()
      },
      emit(pointer: number, length: number) {
        const message = JSON.parse(
          decoder.decode(memory().subarray(pointer, pointer + length)),
        ) as {
          payments: { notice?: string; status?: Status }
        }
        options.onChange?.(message.payments)
      },
      panicked(pointer: number, length: number) {
        throw new PaymentError(
          `the payments module panicked: ${decoder.decode(memory().subarray(pointer, pointer + length))}`,
        )
      },
      random(pointer: number, length: number) {
        crypto.getRandomValues(memory().subarray(pointer, pointer + length))
      },
      respond(id: number, pointer: number, length: number) {
        const reply = unpack(memory().slice(pointer, pointer + length))
        const waiter = commands.get(id)
        commands.delete(id)
        if (typeof reply.value.error === 'string')
          waiter?.reject(new PaymentError(reply.value.error))
        else waiter?.resolve({ body: reply.body, value: reply.value.ok })
      },
    },
  }

  const instance = await WebAssembly.instantiate(module, imports)
  exports = instance.exports as unknown as Exports

  function exchange<value>(
    value: unknown,
    body?: Uint8Array,
  ): Promise<{ body: Uint8Array<ArrayBuffer>; value: value }> {
    const id = next++
    const bytes = pack(value, body)
    const done = new Promise<{ body: Uint8Array<ArrayBuffer>; value: value }>((resolve, reject) => {
      commands.set(id, { reject, resolve: resolve as (value: unknown) => void })
    })
    live().command(id, write(bytes), bytes.length)
    return done
  }

  async function command<value>(value: unknown): Promise<value> {
    return (await exchange<value>(value)).value
  }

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
      for (const [handle, entry] of responses)
        if (entry.pay === paid.pay) {
          responses.delete(handle)
          void (entry.reader ?? entry.response.body)?.cancel().catch(() => undefined)
        }
      return new Response(reply.body, { headers: paid.headers, status: paid.status })
    }
    for (const [handle, entry] of responses)
      if (entry.pay === paid.pay && handle !== paid.handle) {
        responses.delete(handle)
        void (entry.reader ?? entry.response.body)?.cancel().catch(() => undefined)
      }
    const entry = responses.get(paid.handle)
    responses.delete(paid.handle)
    if (!entry) throw new PaymentError('the payment flow returned no response')
    const hook = paid.hook
    if (hook === null || hook === undefined) return entry.response
    if (
      !entry.response.body ||
      !entry.response.headers.get('content-type')?.startsWith('text/event-stream')
    ) {
      await command({ done: { hook } })
      return entry.response
    }
    const wrapped = new Response(forward(hook, entry.response.body), {
      headers: entry.response.headers,
      status: entry.response.status,
      statusText: entry.response.statusText,
    })
    return Object.defineProperty(wrapped, 'url', { value: entry.response.url })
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
