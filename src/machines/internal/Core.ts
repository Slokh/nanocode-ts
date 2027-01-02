import type { KeyAuthorization } from 'ox/tempo'
import { type Address, isAddressEqual, isHex, parseUnits } from 'viem'
import { Account, Actions, createClient, http } from 'viem/tempo'
import { tempo } from 'viem/tempo/chains'
import * as Egress from '../../internal/Egress.ts'
import * as AccessKey from '../AccessKey.ts'
import * as Kv from '../Kv.ts'
import * as Mcp from '../Mcp.ts'
import * as Payment from '../Payment.ts'
import {
  type create as Create,
  digest,
  hex,
  type Init,
  json,
  type KeyRecord,
  rpc,
  sealer,
  type Status,
} from '../Account.ts'
import * as Payer from './Payer.ts'

const tokenDecimals = 6
const fileLimit = 1_000_000

type Ledger = {
  calls: number
  spent: string
  start: number
}

type Signing = Omit<KeyRecord, 'expiry'>

function units(amount: string) {
  const [whole = '0', fraction = ''] = amount.split('.')
  return BigInt(whole) * 10n ** BigInt(tokenDecimals) + BigInt(fraction.padEnd(tokenDecimals, '0'))
}

export function create(options: Create.Options) {
  const { store } = options
  const servers = options.servers ?? Mcp.servers
  const deposit = options.deposit
  const network = Egress.guard(options.fetch ?? ((input, init) => globalThis.fetch(input, init)))
  const sealing = sealer(options.secret)
  const sponsor = options.sponsor
  const kv = options.kv ? Kv.serve(store, { servers }) : undefined
  const payments = options.payments
  let payer: { sealed: string; payer: Payer.Payer } | undefined
  let sponsoring: Promise<Payer.Payer> | undefined
  let tallying: Promise<void> = Promise.resolve()

  async function record(): Promise<KeyRecord | undefined> {
    const sealed = await store.get<string>('key')
    if (!sealed) return undefined
    const record = JSON.parse(await sealing.open(sealed)) as KeyRecord
    return record.expiry * 1000 > Date.now() ? record : undefined
  }

  async function register(next: KeyRecord, issue = true): Promise<string | undefined> {
    const current = issue ? await record() : undefined
    if (current && !isAddressEqual(current.address, next.address))
      throw new Error('this wallet object belongs to another account')
    await store.put('key', await sealing.seal(JSON.stringify(next)))
    payer = undefined
    if (!issue) return undefined
    const token = `${next.address.toLowerCase()}.${hex(crypto.getRandomValues(new Uint8Array(32)))}`
    await store.put(`token:${await digest(token)}`, next.expiry)
    return token
  }

  async function authenticate(hash: string): Promise<number | null> {
    const expiry = await store.get<number>(`token:${hash}`)
    if (!expiry || expiry * 1000 <= Date.now()) return null
    const current = await record()
    return current ? Math.min(expiry, current.expiry) * 1000 : null
  }

  async function status(): Promise<Status> {
    const current = await record()
    const spent: Record<string, string> = {}
    for (const [key, value] of await store.list<string>('spent:'))
      spent[key.slice('spent:'.length)] = value
    const calls: Record<string, number> = {}
    for (const [key, value] of await store.list<number>('calls:'))
      calls[key.slice('calls:'.length)] = value
    return current
      ? {
          address: current.address,
          key_address: current.keyAddress,
          key_type: current.keyType,
          expires_at: current.expiry * 1000,
          spent,
          calls,
        }
      : { spent, calls }
  }

  async function close(): Promise<Payment.Closing[]> {
    if (!(await record())) return []
    return (await pay()).close()
  }

  async function logout(): Promise<boolean> {
    const had = await store.delete('key')
    for (const [key] of await store.list('token:')) await store.delete(key)
    payer = undefined
    return had
  }

  async function setSecret(name: string, value: string | null) {
    if (value === null) await store.delete(`secret:${name}`)
    else await store.put(`secret:${name}`, await sealing.seal(value))
  }

  async function secretNames(): Promise<string[]> {
    return (await store.list('secret:')).map(([key]) => key.slice('secret:'.length))
  }

  async function secrets(names: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const name of names) {
      const sealed = await store.get<string>(`secret:${name}`)
      if (sealed) out[name] = await sealing.open(sealed)
    }
    return out
  }

  async function files(session: string): Promise<{ path: string; chars: number }[]> {
    const prefix = `file:${session}:`
    return (await store.list<string>(prefix)).map(([key, value]) => ({
      path: key.slice(prefix.length),
      chars: value.length,
    }))
  }

  async function allFiles(): Promise<Record<string, { path: string; chars: number }[]>> {
    const out: Record<string, { path: string; chars: number }[]> = {}
    for (const [key, value] of await store.list<string>('file:')) {
      const [, session, ...rest] = key.split(':')
      ;(out[session!] ??= []).push({ path: rest.join(':'), chars: value.length })
    }
    return out
  }

  function readFile(session: string, path: string): Promise<string | undefined> {
    return store.get<string>(`file:${session}:${path}`)
  }

  async function writeFile(session: string, path: string, content: string) {
    if (content.length > fileLimit) throw new Error(`files are limited to ${fileLimit} characters`)
    await store.put(`file:${session}:${path}`, content)
  }

  function deleteFile(session: string, path: string) {
    return store.delete(`file:${session}:${path}`)
  }

  async function tally(
    status: Payer.Status,
    seen: Map<string, { requests: number; spent: bigint }>,
  ) {
    for (const service of status.services) {
      const label = service.description ? `${service.host} · ${service.description}` : service.host
      const spent = units(service.spent)
      const before = seen.get(label) ?? { requests: 0, spent: 0n }
      seen.set(label, { requests: service.requests, spent })
      if (service.requests > before.requests)
        await store.update<number>(
          `calls:${label}`,
          (value) => (value ?? 0) + service.requests - before.requests,
        )
      if (spent !== before.spent)
        await store.update<string>(`spent:${label}`, (value) => {
          const total = BigInt(value ?? '0') + spent - before.spent
          return (total > 0n ? total : 0n).toString()
        })
    }
  }

  async function payerOf(
    current: Signing,
    options: { deposit: Payment.Deposit | undefined },
  ): Promise<Payer.Payer> {
    const prefix = `core:${current.keyAddress.toLowerCase()}:`
    const seen = new Map<string, { requests: number; spent: bigint }>()
    const created = await Payer.create({
      channels: {
        entries: (await store.list<string>(prefix)).map((entry) => entry[1]),
        keep: async (key, entry) => {
          if (entry === undefined) await store.delete(prefix + key)
          else await store.put(prefix + key, entry)
        },
      },
      deposit: options.deposit?.opening,
      fetch: network,
      module: payments,
      network: 'mainnet',
      onChange: (change) => {
        const status = change.status
        if (status) tallying = tallying.then(() => tally(status, seen)).catch(() => undefined)
      },
    })
    await created.install(
      Payer.credentials({
        address: current.address,
        authorization: current.authorization,
        chainId: tempo.id,
        key: current.key,
        keyType: current.keyType,
      }),
    )
    return created
  }

  async function pay(): Promise<Payer.Payer> {
    const sealed = await store.get<string>('key')
    if (payer && payer.sealed === sealed) return payer.payer
    const current = await record()
    if (!sealed || !current)
      throw new Error(
        'no access key is registered for this account, or it expired: sign in with Tempo ID again',
      )
    const created = await payerOf(current, { deposit })
    payer = { sealed, payer: created }
    return created
  }

  async function admit(allowance: Payment.Allowance, amount: bigint): Promise<boolean> {
    const budget = parseUnits(allowance.budget, tokenDecimals)
    const now = Date.now()
    let admitted = false
    await store.update<string>('sponsored', (value) => {
      const ledger: Ledger = value ? JSON.parse(value) : { calls: 0, spent: '0', start: now }
      const calls = now - ledger.start < allowance.windowMs ? ledger.calls : 0
      const spent = BigInt(ledger.spent) + amount
      admitted = calls < allowance.calls && spent <= budget
      if (!admitted) return value ?? JSON.stringify(ledger)
      return JSON.stringify({
        calls: calls + 1,
        spent: spent.toString(),
        start: calls ? ledger.start : now,
      })
    })
    return admitted
  }

  async function refund(amount: bigint) {
    await store.update<string>('sponsored', (value) => {
      const ledger: Ledger = JSON.parse(value ?? '')
      return JSON.stringify({ ...ledger, spent: (BigInt(ledger.spent) - amount).toString() })
    })
  }

  async function sponsored(
    target: string,
    init: Init,
    challenges: readonly Mcp.Challenge[],
  ): Promise<Response | undefined> {
    if (!sponsor) return undefined
    const amount = Payment.price(challenges)
    if (amount === undefined || !(await admit(sponsor.allowance, amount))) return undefined
    try {
      sponsoring ??= (() => {
        const keyAddress = Account.fromSecp256k1(sponsor.key).address
        return payerOf(
          {
            address: sponsor.account ?? keyAddress,
            key: sponsor.key,
            keyAddress,
            keyType: 'secp256k1',
          },
          { deposit: sponsor.deposit },
        )
      })()
      const paying = await sponsoring
      const response = await paying.fetch(target, {
        body: init.body,
        headers: init.headers,
        method: init.method,
        signal: init.signal,
      })
      if (!response.ok || (await Mcp.outcome(response)).required) await refund(amount)
      return response
    } catch {
      await refund(amount)
      return undefined
    }
  }

  async function warm(): Promise<boolean> {
    if (!(await record())) return false
    await pay()
    return true
  }

  async function send(kind: 'model' | 'pay', target: string, init: Init): Promise<Response> {
    if (kind === 'pay' && !new Headers(init.headers).has('user-agent'))
      init = { ...init, headers: [...new Headers(init.headers), ['user-agent', 'nanocode-ts']] }
    if (kind === 'pay' && !(await record()))
      return Payment.locked(servers, {
        fallback: kv,
        fetch: network,
        scripts: options.scripts,
        sponsor: sponsor && {
          allowance: sponsor.allowance,
          pay: (challenges) => sponsored(target, init, challenges),
        },
      })(target, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: init.signal,
      })
    try {
      const current = await pay()
      return await current.fetch(target, {
        body: init.body,
        headers: init.headers,
        method: init.method,
        signal: init.signal,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json(
        kind === 'model'
          ? { type: 'error', error: { type: 'payment_error', message } }
          : { error: message },
        402,
      )
    }
  }

  return {
    allFiles,
    authenticate,
    close,
    deleteFile,
    files,
    logout,
    readFile,
    record,
    register,
    secretNames,
    secrets,
    send,
    setSecret,
    status,
    warm,
    writeFile,
  }
}

export async function verify(
  body:
    | {
        address?: string
        key_authorization?: KeyAuthorization.Rpc
        key_type?: string
        private_key?: string
      }
    | undefined,
  endpoint = rpc,
): Promise<(KeyRecord & { spendPolicy: string }) | Response> {
  const address = body?.address
  const key = body?.private_key
  const types: ('secp256k1' | 'p256')[] =
    body?.key_type === 'p256'
      ? ['p256']
      : body?.key_type === 'secp256k1'
        ? ['secp256k1']
        : ['secp256k1', 'p256']
  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address) || !key || !isHex(key) || key.length !== 66)
    return json({ error: 'send {address, private_key, key_type?: secp256k1 | p256}' }, 400)
  const client = createClient({ chain: tempo, transport: http(endpoint) })
  for (const keyType of types) {
    const keyAddress = (
      keyType === 'p256'
        ? Account.fromP256(key, { access: address as Address })
        : Account.fromSecp256k1(key, { access: address as Address })
    ).accessKeyAddress
    const metadata = await Actions.accessKey
      .getMetadata(client, { account: address as Address, accessKey: keyAddress })
      .catch(() => undefined)
    const onChain = !!metadata && isAddressEqual(metadata.address, keyAddress)
    if (onChain && metadata.isRevoked) return json({ error: 'the access key was revoked' }, 403)
    if (!onChain) {
      const authorization =
        body?.key_authorization &&
        AccessKey.verify({
          address: address as Address,
          authorization: body.key_authorization,
          chainId: tempo.id,
          keyAddress,
        })
      if (!authorization) continue
      return {
        address: address.toLowerCase() as Address,
        keyAddress,
        keyType,
        key,
        expiry: Number(authorization.expiry),
        authorization: body.key_authorization,
        spendPolicy: authorization.limits === undefined ? 'unlimited' : 'limited',
      }
    }
    const expiry = Number(metadata.expiry)
    if (expiry * 1000 <= Date.now()) return json({ error: 'the access key has expired' }, 403)
    return {
      address: address.toLowerCase() as Address,
      keyAddress,
      keyType,
      key,
      expiry,
      spendPolicy: String(metadata.spendPolicy),
    }
  }
  return json(
    {
      error: `this key is neither an active access key of ${address} on Tempo nor one that key_authorization authorizes`,
    },
    403,
  )
}
