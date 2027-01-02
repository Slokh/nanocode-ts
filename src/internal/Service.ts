import * as WasmModule from './WasmModule.ts'

export type Operation = (
  request: Record<string, unknown>,
  body: Uint8Array<ArrayBuffer>,
) => Promise<[unknown, Uint8Array?]>

export type Reply<value> = { body: Uint8Array<ArrayBuffer>; value: value }

type Exports = {
  allocate(length: number): number
  answer(id: number, pointer: number, length: number): void
  command(id: number, pointer: number, length: number): void
  memory: WebAssembly.Memory
}

type Fetched = {
  pay: number
  reader?: ReadableStreamDefaultReader<Uint8Array> | undefined
  response: Response
}

const decoder = new TextDecoder()
const encoder = new TextEncoder()
const packagedModules = new Map<string, Promise<WebAssembly.Module>>()

export function packaged(file: string): () => Promise<WebAssembly.Module> {
  return () => {
    const cached = packagedModules.get(file)
    if (cached) return cached
    const loading = (async () => {
      const process = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
        .process
      const fs = process?.getBuiltinModule?.('node:fs') as
        | { promises: { readFile(path: URL): Promise<Uint8Array> } }
        | undefined
      const meta = import.meta as { resolve?: (specifier: string) => string }
      if (!fs || !meta.resolve)
        throw new Error(
          `this host can't load nanocode-ts's ${file}, so pass the module as an option`,
        )
      const bytes = await fs.promises.readFile(new URL(meta.resolve(`nanocode-ts/${file}`)))
      return (
        WebAssembly as unknown as { compile(bytes: Uint8Array): Promise<WebAssembly.Module> }
      ).compile(bytes)
    })()
    packagedModules.set(file, loading)
    loading.catch(() => packagedModules.delete(file))
    return loading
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

export async function create(options: create.Options) {
  const module = await WasmModule.resolve(options.module)
  const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const commands = new Map<
    number,
    { reject: (error: Error) => void; resolve: (value: unknown) => void }
  >()
  const responses = new Map<number, Fetched>()
  let exports: Exports | undefined
  let next = 1

  const live = () => {
    if (!exports) throw new Error(`the ${options.name} module is not instantiated`)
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
    const op = String(request.op)
    const operation = options.operations?.[op]
    if (operation) return operation(request, body)
    switch (op) {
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
        throw new Error(`the ${options.name} module asked for an unknown operation: ${op}`)
    }
  }

  const imports = {
    service: {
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
        options.onEmit?.(JSON.parse(decoder.decode(memory().subarray(pointer, pointer + length))))
      },
      panicked(pointer: number, length: number) {
        throw options.error(
          `the ${options.name} module panicked: ${decoder.decode(memory().subarray(pointer, pointer + length))}`,
        )
      },
      random(pointer: number, length: number) {
        crypto.getRandomValues(memory().subarray(pointer, pointer + length))
      },
      respond(id: number, pointer: number, length: number) {
        const reply = unpack(memory().slice(pointer, pointer + length))
        const waiter = commands.get(id)
        commands.delete(id)
        const error = reply.value.error as string | { code: string; message: string } | undefined
        if (typeof error === 'string') waiter?.reject(options.error(error))
        else if (error) waiter?.reject(options.error(error.message, error.code))
        else waiter?.resolve({ body: reply.body, value: reply.value.ok })
      },
    },
  }

  const instance = await WebAssembly.instantiate(module, imports)
  exports = instance.exports as unknown as Exports

  function exchange<value>(value: unknown, body?: Uint8Array): Promise<Reply<value>> {
    const id = next++
    const bytes = pack(value, body)
    const done = new Promise<Reply<value>>((resolve, reject) => {
      commands.set(id, { reject, resolve: resolve as (value: unknown) => void })
    })
    live().command(id, write(bytes), bytes.length)
    return done
  }

  async function command<value>(value: unknown): Promise<value> {
    return (await exchange<value>(value)).value
  }

  function release(pay: number, keep?: number) {
    for (const [handle, entry] of responses)
      if (entry.pay === pay && handle !== keep) {
        responses.delete(handle)
        void (entry.reader ?? entry.response.body)?.cancel().catch(() => undefined)
      }
  }

  function take(handle: number) {
    const entry = responses.get(handle)
    responses.delete(handle)
    return entry?.response
  }

  return { command, exchange, release, take }
}

export declare namespace create {
  type Options = {
    error: (message: string, code?: string) => Error
    fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined
    module: WasmModule.Source
    name: string
    onEmit?: ((message: unknown) => void) | undefined
    operations?: Readonly<Record<string, Operation>> | undefined
  }
}

export type Service = Awaited<ReturnType<typeof create>>
