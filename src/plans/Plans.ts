import * as Service from '../internal/Service.ts'
import type * as WasmModule from '../internal/WasmModule.ts'
import * as Http from './internal/Http.ts'
import type * as Store from './Store.ts'

export type Provider = 'antigravity' | 'claude' | 'codex'

export type AntigravityStatus =
  | { state: 'exchange_uncertain' | 'expired' | 'signed_out' }
  | { expires_at_ms: number; project: string; state: 'authenticated' }
  | { expires_at_ms: number; state: 'pending' }

export type ClaudeStatus =
  | { state: 'account_on_hold' | 'exchange_uncertain' | 'expired' | 'signed_out' | 'validating' }
  | { account_id: string; expires_at_ms: number; state: 'authenticated' }
  | { expires_at_ms: number; state: 'pending' }

export type CodexStatus =
  | { state: 'expired' | 'signed_out' }
  | { account_id: string; expires_at_ms: number | null; state: 'authenticated' }
  | {
      expires_at_ms: number
      poll_after_ms: number
      state: 'pending'
      user_code: string
      verification_url: string
    }

export type Status = {
  antigravity: AntigravityStatus
  claude: ClaudeStatus
  codex: CodexStatus
}

export type SignIn =
  | { authorization_url: string; expires_at_ms: number; provider: 'antigravity' }
  | { authorization_url: string; expires_at_ms: number; provider: 'claude' }
  | { provider: 'codex'; status: CodexStatus }

export type Injection = {
  expires_at?: number | undefined
  generation: string
  headers: Record<string, string>
  project?: string | undefined
}

export type Account = {
  complete(options: complete.Options): Promise<AntigravityStatus | ClaudeStatus>
  inject(provider: Provider): Promise<Injection>
  rejected(provider: Provider, options: rejected.Options): Promise<void>
  signedIn(provider: Provider): Promise<boolean>
  signIn(options: signIn.Options): Promise<SignIn>
  signOut(options: signOut.Options): Promise<void>
  status(): Promise<Status>
}

export declare namespace signIn {
  type Options = {
    provider: Provider
    redirect?: string | undefined
  }
}

export declare namespace complete {
  type Options = {
    code: string
    provider?: 'antigravity' | 'claude' | undefined
  }
}

export declare namespace signOut {
  type Options = { provider: Provider }
}

export declare namespace rejected {
  type Options = { generation: string }
}

export class InvalidAccountError extends Error {
  override name = 'Plans.InvalidAccountError'
}

export class PlanError extends Error {
  override name = 'Plans.PlanError'
}

export class SignInRequiredError extends Error {
  override name = 'Plans.SignInRequiredError'
}

export const packaged = Service.packaged('nanocode_plans.wasm')

const services = new WeakMap<Store.Store, Promise<Service.Service>>()

function service(store: Store.Store, options: account.Options) {
  const cached = services.get(store)
  if (cached) return cached
  const opened = (async () => {
    const created = await Service.create({
      error: (message, code) =>
        code === 'sign_in_required' ? new SignInRequiredError(message) : new PlanError(message),
      fetch: options.fetch,
      module: options.module ?? packaged,
      name: 'plans',
      operations: {
        async compare_and_swap(request) {
          const revision = await store.compareAndSwap(String(request.key), {
            payload: String(request.payload),
            revision: Number(request.revision),
          })
          return [{ revision: revision ?? null }]
        },
        async load(request) {
          const record = await store.load(String(request.key))
          return [{ payload: record.payload ?? null, revision: record.revision }]
        },
      },
    })
    await created.command({
      configure: { claude: options.config ?? null, issuer: options.issuer ?? null },
    })
    return created
  })()
  services.set(store, opened)
  opened.catch(() => services.delete(store))
  return opened
}

export function account(store: Store.Store, options: account.Options): Account {
  const name = options.account
  if (!name || name.length > 256 || Http.hasControlChar(name))
    throw new InvalidAccountError(
      'an account name needs 1 to 256 characters without control characters',
    )

  const prefix = (options.prefix ?? 'plans:') + name

  const command = async <value>(kind: string, fields: Record<string, unknown>) =>
    (await service(store, options)).command<value>({ [kind]: { ...fields, account: prefix } })

  const state = <status>(provider: Provider) => command<status>('status', { provider })

  return {
    complete(completeOptions) {
      return command('complete', {
        code: completeOptions.code,
        provider: completeOptions.provider ?? 'claude',
      })
    },
    inject(provider) {
      return command('inject', { provider })
    },
    async rejected(provider, rejectedOptions) {
      await command('rejected', { generation: rejectedOptions.generation, provider })
    },
    async signedIn(provider) {
      return (await state<{ state: string }>(provider)).state === 'authenticated'
    },
    async signIn(signInOptions) {
      const started = await command<Record<string, unknown>>('sign_in', {
        provider: signInOptions.provider,
        redirect: signInOptions.redirect ?? null,
      })
      if (signInOptions.provider === 'codex')
        return { provider: 'codex', status: started as CodexStatus }
      return { ...started, provider: signInOptions.provider } as SignIn
    },
    async signOut(signOutOptions) {
      await command('sign_out', { provider: signOutOptions.provider })
    },
    async status() {
      const [antigravity, claude, codex] = await Promise.all([
        state<AntigravityStatus>('antigravity'),
        state<ClaudeStatus>('claude'),
        state<CodexStatus>('codex'),
      ])
      return { antigravity, claude, codex }
    },
  }
}

export declare namespace account {
  type Options = {
    account: string
    config?: ClaudeConfig | undefined
    fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined
    issuer?: string | undefined
    module?: WasmModule.Source | undefined
    prefix?: string | undefined
  }
}

export type ClaudeConfig = {
  allow_loopback_http: boolean
  authorize_url: string
  client_id: string
  login_ttl_millis: number
  manual_redirect_uri: string
  profile_url: string
  refresh_margin_millis: number
  scopes: readonly string[]
  token_url: string
}
