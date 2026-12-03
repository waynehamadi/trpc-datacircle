// A tRPC router for Datacircle's open API: find the best GTM APIs. The API needs no key: https://api.datacircle.dev/v1
// (its spec: https://api.datacircle.dev/v1/openapi.json). More at https://datacircle.dev

import { TRPCError } from '@trpc/server'
import type { AnyTRPCRootTypes, TRPCQueryProcedure } from '@trpc/server'
import type { AnyProcedureBuilder, BuiltRouter } from '@trpc/server/unstable-core-do-not-import'

/** The API's address. */
export const BASE_URL = 'https://api.datacircle.dev/v1'

/** This package's version, sent in each call's User-Agent. */
export const VERSION = '0.1.0'

const HEADERS = { Accept: 'application/json', 'Accept-Encoding': 'gzip', 'User-Agent': `datacircle-trpc/${VERSION}` }

/** Where the client calls. Left out, it calls https://api.datacircle.dev/v1 with the runtime's fetch. */
export interface ClientOptions {
  /** The API's address, https://api.datacircle.dev/v1 when left out. */
  baseURL?: string
  /** The fetch the client uses (a proxy, a test). The runtime's fetch when left out. */
  fetch?: typeof globalThis.fetch
  /** Milliseconds a call may take, its wait on a 429 too, before it fails with a 504. No limit when left out. */
  timeout?: number
}

/** What each call takes beside its own options. */
export interface CallOptions {
  /** Stops the call, as a client gone or your own timeout would. */
  signal?: AbortSignal
}

export interface BestPlansOptions extends CallOptions {
  /** How many plans to give, 1 to 50. 10 when left out. */
  limit?: number
}

export interface SearchPlansOptions extends CallOptions {
  /** The API, its name or its slug as listApis() gives them. Every API when left out. */
  api?: string
  /** Words that must all appear in the provider's or plan's name, ignoring case and accents. */
  query?: string
  sort?: PlanSort
  /** How many plans to give, 1 to 50. 10 when left out. */
  limit?: number
  /** How many found plans to skip first. */
  offset?: number
}

export interface ProviderOptions extends CallOptions {
  /** Which of its plans each API gives: all (the default), best (its best alone) or none. */
  plans?: ProviderPlans
}

/**
 * A call that failed. status is the API's own 400, 404 or 429 when it refused the call, 502 when it failed or
 * couldn't be reached, 504 when it didn't answer within the timeout. The router passes it on as a TRPCError's cause.
 */
export class DatacircleError extends Error {
  override name = 'DatacircleError'
  /** The API's 400, 404 or 429; 502 or 504. */
  readonly status: number
  /** The API's status, undefined when it didn't answer. */
  readonly apiStatus: number | undefined
  /** The API's JSON answer, like {error, slugs} for an unknown API. */
  readonly body: Record<string, unknown> | undefined
  /** The API's Retry-After on a 429, in seconds. */
  readonly retryAfter: number | undefined

  constructor (message: string, status: number, apiStatus?: number, body?: Record<string, unknown>, cause?: unknown, retryAfter?: number) {
    super(message, { cause })
    this.status = status
    this.apiStatus = apiStatus
    this.body = body
    this.retryAfter = retryAfter
  }
}

/**
 * The four calls of Datacircle's open API. No key. Each gives the API's answer as it is; a call that fails throws a
 * DatacircleError in the API's words.
 */
export class DatacircleClient {
  #base: string
  #fetch: typeof globalThis.fetch
  #timeout: number | undefined

  constructor (options: ClientOptions = {}) {
    this.#base = (options.baseURL ?? BASE_URL).replace(/\/+$/, '')
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.#timeout = options.timeout
  }

  /** GET /apis: every API on the sheet, in its order, with its slug, its counts and its best plan. */
  listApis (options: CallOptions = {}): Promise<Api[]> {
    return this.#get('/apis', {}, options.signal)
  }

  /** GET /apis/{slug}/best: the API's plans, best first by score, each with its rank. */
  bestPlans (slug: string, options: BestPlansOptions = {}): Promise<BestPlans> {
    return this.#get(`/apis/${encodeURIComponent(slug)}/best`, { limit: options.limit }, options.signal)
  }

  /** GET /plans: every plan, or an API's, or those whose provider or plan name holds every word of query. */
  searchPlans (options: SearchPlansOptions = {}): Promise<PlanSearch> {
    const { api, query, sort, limit, offset } = options
    return this.#get('/plans', { api, query, sort, limit, offset }, options.signal)
  }

  /** GET /providers/{slug}: one provider on each API it sells, with its rank there. */
  provider (slug: string, options: ProviderOptions = {}): Promise<Provider> {
    return this.#get(`/providers/${encodeURIComponent(slug)}`, { plans: options.plans }, options.signal)
  }

  /** Calls one path and gives its JSON. A 429 is waited for once, a minute at most. */
  async #get<T> (path: string, query: Record<string, string | number | undefined>, signal: AbortSignal | undefined): Promise<T> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
    }
    const search = params.toString()
    const url = this.#base + path + (search !== '' ? '?' + search : '')
    const { signal: callSignal, timedOut, done } = this.#link(signal)
    try {
      for (let attempt = 0; ; attempt++) {
        let response: Response
        let text: string
        try {
          // Gzip asked by name, as the fetch of Workers and Deno Deploy asks for nothing itself, and unpacked by every
          // runtime's fetch: some answers are over 10 MB whole.
          response = await this.#fetch(url, { headers: HEADERS, signal: callSignal })
          if (response.status === 429 && attempt === 0) {
            let wait = Number.parseInt(response.headers.get('Retry-After') ?? '', 10)
            if (!(wait >= 1 && wait <= 60)) wait = 60
            await response.body?.cancel()
            await sleep(wait * 1000, callSignal)
            continue
          }
          text = await response.text()
        } catch (error) {
          if (signal?.aborted) throw error
          if (timedOut()) throw new DatacircleError(`datacircle: no answer in ${this.#timeout} ms`, 504, undefined, undefined, error)
          throw new DatacircleError(`datacircle: ${error instanceof Error ? error.message : String(error)}`, 502, undefined, undefined, error)
        }
        let body: unknown
        try {
          body = JSON.parse(text)
        } catch {
          body = undefined
        }
        if (response.status >= 400 && response.status < 500) {
          const object = isObject(body) ? body : undefined
          const words = typeof object?.error === 'string' && object.error !== '' ? object.error : `${response.status} ${response.statusText}`.trim()
          const retryAfter = Number.parseInt(response.headers.get('Retry-After') ?? '', 10)
          throw new DatacircleError(words, response.status, response.status, object, undefined, retryAfter >= 0 ? retryAfter : undefined)
        }
        if (!response.ok || body === undefined) {
          throw new DatacircleError(`datacircle: ${response.status} ${response.statusText}`.trim(), 502, response.status)
        }
        return body as T
      }
    } finally {
      done()
    }
  }

  /** The call's signal: the caller's, and the client's timeout. */
  #link (signal: AbortSignal | undefined): { signal: AbortSignal | undefined, timedOut: () => boolean, done: () => void } {
    const timeout = this.#timeout
    if (timeout === undefined && signal === undefined) return { signal: undefined, timedOut: () => false, done: () => {} }
    const controller = new AbortController()
    let expired = false
    const onAbort = (): void => controller.abort(signal?.reason)
    if (signal?.aborted) controller.abort(signal.reason)
    else signal?.addEventListener('abort', onAbort, { once: true })
    const timer = timeout === undefined
      ? undefined
      : setTimeout(() => {
        expired = true
        controller.abort(new Error(`no answer in ${timeout} ms`))
      }, timeout)
    return {
      signal: controller.signal,
      timedOut: () => expired,
      done: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }
  }
}

function isObject (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sleep (ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** bestPlans' input. */
export interface BestPlansInput {
  /** The API's slug, as listApis gives it: email-finder. */
  slug: string
  /** How many plans to give, 1 to 50. 10 when left out. */
  limit?: number
}

/** searchPlans' input, all of it optional. */
export interface SearchPlansInput {
  /** The API, its name or its slug as listApis gives them. Every API when left out. */
  api?: string
  /** Words that must all appear in the provider's or plan's name, ignoring case and accents. */
  query?: string
  /** score, best first (the default); provider, A to Z; price, lowest $ per 1,000 first. */
  sort?: PlanSort
  /** How many plans to give, 1 to 50. 10 when left out. */
  limit?: number
  /** How many found plans to skip first. 0 when left out. */
  offset?: number
}

/** provider's input. */
export interface ProviderInput {
  /** The provider's slug: its name in lowercase letters and digits, the rest a hyphen, as Bright Data's bright-data. */
  slug: string
  /** Which of its plans each API gives: all (the default), best (its best alone) or none. */
  plans?: ProviderPlans
}

const SORTS: readonly PlanSort[] = ['score', 'provider', 'price']
const PLANS: readonly ProviderPlans[] = ['all', 'best', 'none']

/** An input's object, {} for none when every key is optional. Keys of no parameter are dropped. */
function fields (raw: unknown, required: boolean): Record<string, unknown> {
  if (raw === undefined || raw === null) {
    if (required) throw new Error('input must be an object, like { slug: "email-finder" }')
    return {}
  }
  if (!isObject(raw)) throw new Error('input must be an object')
  return raw
}

function given (value: unknown): boolean {
  return value !== undefined && value !== null
}

function slugOf (value: unknown, of: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`slug must be ${of}`)
  return value.trim()
}

function textOf (value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  return value
}

/** A whole number from min to max, in the API's words. */
function wholeOf (value: unknown, name: string, min: number, max?: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${name} must be a whole number`)
  if (max !== undefined && (value < min || value > max)) throw new Error(`${name} must be ${min} or more and ${max} or less`)
  if (value < min) throw new Error(`${name} must be ${min} or more`)
  return value
}

function oneOf<T extends string> (value: unknown, name: string, values: readonly T[]): T {
  if (!values.includes(value as T)) throw new Error(`${name} must be one of: ${values.join(', ')}`)
  return value as T
}

/** bestPlans' input checked as the API's parameters are: a slug, a whole limit from 1 to 50. */
export function bestPlansInput (raw: unknown): BestPlansInput {
  const input = fields(raw, true)
  const checked: BestPlansInput = { slug: slugOf(input.slug, "the API's slug, as listApis gives it: email-finder") }
  if (given(input.limit)) checked.limit = wholeOf(input.limit, 'limit', 1, 50)
  return checked
}

/** searchPlans' input checked as the API's parameters are. Left out, every plan, best first. */
export function searchPlansInput (raw: unknown): SearchPlansInput | undefined {
  if (raw === undefined) return undefined
  const input = fields(raw, false)
  const checked: SearchPlansInput = {}
  if (given(input.api)) checked.api = textOf(input.api, 'api')
  if (given(input.query)) checked.query = textOf(input.query, 'query')
  if (given(input.sort)) checked.sort = oneOf(input.sort, 'sort', SORTS)
  if (given(input.limit)) checked.limit = wholeOf(input.limit, 'limit', 1, 50)
  if (given(input.offset)) checked.offset = wholeOf(input.offset, 'offset', 0)
  return checked
}

/** provider's input checked as the API's parameters are: a slug, plans all, best or none. */
export function providerInput (raw: unknown): ProviderInput {
  const input = fields(raw, true)
  const checked: ProviderInput = { slug: slugOf(input.slug, "the provider's slug, like bright-data") }
  if (given(input.plans)) checked.plans = oneOf(input.plans, 'plans', PLANS)
  return checked
}

/** The tRPC code of each status a DatacircleError stands for. */
const CODES = {
  400: 'BAD_REQUEST',
  404: 'NOT_FOUND',
  429: 'TOO_MANY_REQUESTS',
  504: 'GATEWAY_TIMEOUT'
} as const

/** A failed call as a TRPCError in the API's words, the DatacircleError its cause. */
function trpcError (error: unknown, signal: AbortSignal | undefined): TRPCError {
  if (error instanceof TRPCError) return error
  if (error instanceof DatacircleError) {
    return new TRPCError({ code: CODES[error.status as keyof typeof CODES] ?? 'BAD_GATEWAY', message: error.message, cause: error })
  }
  if (signal?.aborted) return new TRPCError({ code: 'CLIENT_CLOSED_REQUEST', message: 'datacircle: the client left before the answer', cause: error })
  return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: `datacircle: ${error instanceof Error ? error.message : String(error)}`, cause: error })
}

async function answer<T> (signal: AbortSignal | undefined, call: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
  try {
    return await call(signal)
  } catch (error) {
    throw trpcError(error, signal)
  }
}

/** Your tRPC instance, initTRPC's t: datacircleRouter() builds the router with its router and procedure. */
export interface TRPCInstance {
  _config: { $types: AnyTRPCRootTypes }
  router: (record: any) => any
  procedure: AnyProcedureBuilder
}

/** datacircleRouter()'s options: a client's, or a client of your own, and the procedure the four are built on. */
export interface RouterOptions extends ClientOptions {
  client?: DatacircleClient
  /** The procedure the four queries are built on, as your t.procedure with its middlewares. t.procedure when left out. */
  procedure?: AnyProcedureBuilder
}

/** The router's four query procedures (a type, as tRPC's router record takes no interface). */
export type DatacircleProcedures<TMeta = object> = {
  /** GET /apis: every API on the sheet, with its slug, its counts and its best plan. */
  listApis: TRPCQueryProcedure<{ input: void, output: Api[], meta: TMeta }>
  /** GET /apis/{slug}/best: the API's plans, best first, each with its rank. */
  bestPlans: TRPCQueryProcedure<{ input: BestPlansInput, output: BestPlans, meta: TMeta }>
  /** GET /plans: plans by API, provider or plan name, sorted by score, provider or price. */
  searchPlans: TRPCQueryProcedure<{ input: SearchPlansInput | undefined, output: PlanSearch, meta: TMeta }>
  /** GET /providers/{slug}: one provider on each API it sells, with its rank there. */
  provider: TRPCQueryProcedure<{ input: ProviderInput, output: Provider, meta: TMeta }>
}

/** The router datacircleRouter(t) gives, typed by your t's context, meta, error shape and transformer. */
export type DatacircleRouter<TRoot extends AnyTRPCRootTypes = AnyTRPCRootTypes> = BuiltRouter<TRoot, DatacircleProcedures<TRoot['meta']>>

/**
 * The router of Datacircle's open API, built with your own t, to merge into your app's router:
 * t.router({ datacircle: datacircleRouter(t) }). Four queries, listApis, bestPlans, searchPlans and provider, each
 * one call of https://api.datacircle.dev/v1, their input checked as the API's parameters are. A call the API refuses
 * throws a TRPCError in its words: BAD_REQUEST, NOT_FOUND, TOO_MANY_REQUESTS (after one wait), BAD_GATEWAY or
 * GATEWAY_TIMEOUT, its DatacircleError the cause. A client gone before the answer stops the call.
 */
export function datacircleRouter<T extends TRPCInstance> (t: T, options: RouterOptions = {}): DatacircleRouter<T['_config']['$types']> {
  const client = options.client ?? new DatacircleClient({ baseURL: options.baseURL, fetch: options.fetch, timeout: options.timeout })
  const procedure = options.procedure ?? t.procedure
  return t.router({
    listApis: procedure.query(async ({ signal }) => answer(signal, (signal) => client.listApis({ signal }))),
    bestPlans: procedure.input(bestPlansInput).query(async ({ input, signal }) => {
      const { slug, limit } = input as BestPlansInput
      return answer(signal, (signal) => client.bestPlans(slug, { limit, signal }))
    }),
    searchPlans: procedure.input(searchPlansInput).query(async ({ input, signal }) => {
      return answer(signal, (signal) => client.searchPlans({ ...(input as SearchPlansInput | undefined), signal }))
    }),
    provider: procedure.input(providerInput).query(async ({ input, signal }) => {
      const { slug, plans } = input as ProviderInput
      return answer(signal, (signal) => client.provider(slug, { plans, signal }))
    })
  }) as DatacircleRouter<T['_config']['$types']>
}

/** An API's best plan, as GET /apis gives it. */
export interface BestPlan {
  provider: string
  plan: string
  score: number
  /** The plan's price of 1,000 items in dollars. */
  perThousand: number | null
}

/** An API on the sheet: GET /apis gives every one, in the sheet's order. */
export interface Api {
  /** The API's name, like Employee email. */
  api: string
  /** The API's slug, like email-finder: bestPlans and searchPlans take it. */
  slug: string
  /** How many plans it has. */
  plans: number
  /** How many providers sell it. */
  providers: number
  /** The API's sheet on datacircle.dev, its plans and their prices. */
  sheetPage: string | null
  /** The API's best page on datacircle.dev, which ranks its providers. Null where it has none. */
  bestPage: string | null
  best: BestPlan | null
}

/** A plan: about 90 keys, the main ones typed here. Every key: https://datacircle.dev/fields */
export interface Plan {
  /** Who sells the endpoint. */
  provider: string
  /** The API's name, like Employee email. */
  api: string
  /** The plan's name. */
  plan: string
  /** Its rank on the API's best page, best first. Null where it has none. */
  rank?: number | null
  /** Our score out of 100. Null for a plan we haven't tested. */
  score: number | null
  /** The plan's price of 1,000 items in dollars. */
  perThousand: number | null
  /** What 1,000 calls that find nothing cost, in dollars. */
  notFoundPerThousand: number | null
  /** The plan's whole price, in its currency. */
  pay: number | null
  currency: string
  billing: string
  units: number | null
  unit: string
  strengths: string[]
  /** How long a call took, in milliseconds. */
  latencyMs: number | null
  website: string
  pricingPage: string
  docs: string
  /** The plan's page on datacircle.dev. */
  page: string
  [key: string]: unknown
}

/** GET /apis/{slug}/best: an API's plans, best first. */
export interface BestPlans {
  api: string
  slug: string
  sheetPage: string | null
  bestPage: string | null
  /** How many plans the API has. */
  total: number
  plans: Plan[]
}

/** GET /plans: the plans found. */
export interface PlanSearch {
  /** How many plans were found. */
  total: number
  /** How many found plans were skipped first. */
  offset: number
  /** The API's sheet on datacircle.dev, when the search names an API. */
  sheetPage?: string | null
  /** The API's best page on datacircle.dev, when the search names an API. Null where it has none. */
  bestPage?: string | null
  plans: Plan[]
}

/** One API a provider sells, in GET /providers/{slug}. */
export interface ProviderApi {
  api: string
  slug: string
  /** The provider's rank on the API's best page. Null where it has none. */
  rank: number | null
  sheetPage: string | null
  bestPage: string | null
  /** The provider's plans on this API: all, its best alone, or none, as the call asked. */
  plans?: Plan[]
  /** How many plans the provider has on this API. */
  planCount: number
}

/** GET /providers/{slug}: one provider on every API it sells. */
export interface Provider {
  provider: string
  slug: string
  website: string
  apis: ProviderApi[]
}

/** How searchPlans sorts: score, best first (the default); provider, A to Z; price, lowest $ per 1,000 first. */
export type PlanSort = 'score' | 'provider' | 'price'

/** Which of a provider's plans provider gives on each API: all (the default), best (its best alone) or none. */
export type ProviderPlans = 'all' | 'best' | 'none'
