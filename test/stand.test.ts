// The router on a stand-in of the API (a local server answering gzip, as the API does), called through createCaller
// and over HTTP: a standalone tRPC server called by tRPC's own client. Imports the package by its name, so the same
// file runs in this folder (on dist) and in an app that installed the package on another tRPC 11.
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { after, before, beforeEach, describe, it } from 'node:test'
import { initTRPC, TRPCError } from '@trpc/server'
import { createHTTPServer } from '@trpc/server/adapters/standalone'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { createTRPCClient, httpBatchLink, httpLink, TRPCClientError } from '@trpc/client'
import { DatacircleClient, DatacircleError, datacircleRouter } from '@datacircle/trpc'

interface Seen { url: string, headers: IncomingMessage['headers'], closed: boolean }

const seen: Seen[] = []
let replies: Array<(req: IncomingMessage, res: ServerResponse) => void> = []
let stand: Server
let base: string

function json (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const zipped = gzipSync(JSON.stringify(body))
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': zipped.length, ...headers })
  res.end(zipped)
}

/** The stand-in's default answer: the path and query it was called with. */
function echo (req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://stand')
  json(res, 200, { path: url.pathname, query: Object.fromEntries(url.searchParams) })
}

before(async () => {
  stand = createServer((req, res) => {
    const entry: Seen = { url: req.url ?? '', headers: req.headers, closed: false }
    seen.push(entry)
    res.on('close', () => { entry.closed = !res.writableFinished })
    ;(replies.shift() ?? echo)(req, res)
  })
  await new Promise<void>((resolve) => stand.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(stand.address() as AddressInfo).port}/v1`
})

after(() => {
  stand.closeAllConnections()
  stand.close()
})

beforeEach(() => {
  seen.length = 0
  replies = []
})

const t = initTRPC.create()

function appRouter (options: Parameters<typeof datacircleRouter>[1] = {}) {
  return t.router({
    hello: t.procedure.query(() => 'hi'),
    datacircle: datacircleRouter(t, { baseURL: base, ...options })
  })
}

function callerOf (options: Parameters<typeof datacircleRouter>[1] = {}) {
  return t.createCallerFactory(appRouter(options))({})
}

async function refusal (promise: Promise<unknown>): Promise<TRPCError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof TRPCError, `a TRPCError, not ${String(error)}`)
    return error
  }
  assert.fail('the call should have failed')
}

describe('createCaller', () => {
  it('makes each call of the API with its parameters, gzip asked', async () => {
    const caller = callerOf()
    assert.equal(await caller.hello(), 'hi')
    assert.deepEqual(await caller.datacircle.listApis(), { path: '/v1/apis', query: {} })
    assert.deepEqual(await caller.datacircle.bestPlans({ slug: 'email-finder', limit: 3 }), { path: '/v1/apis/email-finder/best', query: { limit: '3' } })
    assert.deepEqual(await caller.datacircle.bestPlans({ slug: 'email-finder' }), { path: '/v1/apis/email-finder/best', query: {} })
    assert.deepEqual(await caller.datacircle.searchPlans(), { path: '/v1/plans', query: {} })
    assert.deepEqual(await caller.datacircle.searchPlans({ api: 'Employee email', query: 'hunter', sort: 'price', limit: 2, offset: 4 }), {
      path: '/v1/plans',
      query: { api: 'Employee email', query: 'hunter', sort: 'price', limit: '2', offset: '4' }
    })
    assert.deepEqual(await caller.datacircle.provider({ slug: 'bright-data', plans: 'best' }), { path: '/v1/providers/bright-data', query: { plans: 'best' } })
    assert.deepEqual(await caller.datacircle.provider({ slug: 'a b/c' }), { path: '/v1/providers/a%20b%2Fc', query: {} })
    assert.equal(seen.length, 7)
    for (const call of seen) {
      assert.match(String(call.headers['accept-encoding']), /gzip/)
      assert.match(String(call.headers['user-agent']), /^datacircle-trpc\//)
    }
  })

  it('checks each input as the API does, in its words, before any call', async () => {
    const caller = callerOf()
    const cases: Array<[Promise<unknown>, string]> = [
      [caller.datacircle.bestPlans({ slug: 'email-finder', limit: 0 }), 'limit must be 1 or more and 50 or less'],
      [caller.datacircle.bestPlans({ slug: 'email-finder', limit: 51 }), 'limit must be 1 or more and 50 or less'],
      [caller.datacircle.bestPlans({ slug: 'email-finder', limit: 2.5 }), 'limit must be a whole number'],
      [caller.datacircle.bestPlans({ slug: 'email-finder', limit: '3' as unknown as number }), 'limit must be a whole number'],
      [caller.datacircle.bestPlans({ slug: '' }), "slug must be the API's slug, as listApis gives it: email-finder"],
      [caller.datacircle.bestPlans(undefined as unknown as { slug: string }), 'input must be an object, like { slug: "email-finder" }'],
      [caller.datacircle.searchPlans({ sort: 'cheap' as 'price' }), 'sort must be one of: score, provider, price'],
      [caller.datacircle.searchPlans({ offset: -1 }), 'offset must be 0 or more'],
      [caller.datacircle.searchPlans({ api: 3 as unknown as string }), 'api must be a string'],
      [caller.datacircle.provider({ slug: 'bright-data', plans: 'some' as 'best' }), 'plans must be one of: all, best, none'],
      [caller.datacircle.provider({} as { slug: string }), "slug must be the provider's slug, like bright-data"]
    ]
    for (const [promise, words] of cases) {
      const error = await refusal(promise)
      assert.equal(error.code, 'BAD_REQUEST')
      assert.equal(error.message, words)
    }
    assert.equal(seen.length, 0)
  })

  it("passes the API's refusals on in its words, the DatacircleError their cause", async () => {
    const caller = callerOf()
    replies.push((_req, res) => json(res, 404, { error: 'no API has the slug bright-data', slugs: ['email-finder', 'people-search'] }))
    const missing = await refusal(caller.datacircle.bestPlans({ slug: 'bright-data' }))
    assert.equal(missing.code, 'NOT_FOUND')
    assert.equal(missing.message, 'no API has the slug bright-data')
    assert.ok(missing.cause instanceof DatacircleError)
    assert.equal(missing.cause.status, 404)
    assert.deepEqual(missing.cause.body?.slugs, ['email-finder', 'people-search'])

    replies.push((_req, res) => json(res, 400, { error: 'limit must be 1 or more and 50 or less' }))
    const refused = await refusal(caller.datacircle.searchPlans({ limit: 50 }))
    assert.deepEqual([refused.code, refused.message], ['BAD_REQUEST', 'limit must be 1 or more and 50 or less'])

    replies.push((_req, res) => { res.writeHead(500); res.end('down') })
    const down = await refusal(caller.datacircle.listApis())
    assert.deepEqual([down.code, down.message], ['BAD_GATEWAY', 'datacircle: 500 Internal Server Error'])

    replies.push((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{oops') })
    const garbled = await refusal(caller.datacircle.listApis())
    assert.equal(garbled.code, 'BAD_GATEWAY')
  })

  it('waits once on a 429 at its Retry-After, then gives up as TOO_MANY_REQUESTS', async () => {
    const caller = callerOf()
    replies.push((_req, res) => json(res, 429, { error: 'more than 60 calls in a minute' }, { 'Retry-After': '1' }))
    const started = Date.now()
    assert.deepEqual(await caller.datacircle.listApis(), { path: '/v1/apis', query: {} })
    assert.ok(Date.now() - started >= 950, 'waited the Retry-After')
    assert.equal(seen.length, 2)

    replies.push((_req, res) => json(res, 429, { error: 'more than 60 calls in a minute' }, { 'Retry-After': '1' }))
    replies.push((_req, res) => json(res, 429, { error: 'more than 60 calls in a minute' }, { 'Retry-After': '7' }))
    const limited = await refusal(caller.datacircle.listApis())
    assert.deepEqual([limited.code, limited.message], ['TOO_MANY_REQUESTS', 'more than 60 calls in a minute'])
    assert.ok(limited.cause instanceof DatacircleError)
    assert.equal(limited.cause.retryAfter, 7)
  })

  it('fails as BAD_GATEWAY when the API cannot be reached, GATEWAY_TIMEOUT past the timeout', async () => {
    const unreachable = t.createCallerFactory(t.router({ datacircle: datacircleRouter(t, { baseURL: 'http://127.0.0.1:9/v1' }) }))({})
    const error = await refusal(unreachable.datacircle.listApis())
    assert.equal(error.code, 'BAD_GATEWAY')
    assert.ok(error.cause instanceof DatacircleError && error.cause.status === 502)

    replies.push(() => {})
    const slow = callerOf({ timeout: 300 })
    const late = await refusal(slow.datacircle.listApis())
    assert.deepEqual([late.code, late.message], ['GATEWAY_TIMEOUT', 'datacircle: no answer in 300 ms'])
  })

  it('builds on your procedure with its middleware, and shares your client', async () => {
    const used: string[] = []
    const logged = t.procedure.use(async ({ path, next }) => {
      used.push(path)
      return next()
    })
    let fetched = 0
    const client = new DatacircleClient({ baseURL: base, fetch: async (input, init) => { fetched++; return fetch(input, init) } })
    const caller = t.createCallerFactory(t.router({ dc: datacircleRouter(t, { client, procedure: logged }) }))({})
    await caller.dc.listApis()
    await caller.dc.provider({ slug: 'hunter', plans: 'none' })
    assert.deepEqual(used, ['dc.listApis', 'dc.provider'])
    assert.equal(fetched, 2)
  })

  it('merges flat into your router with t.mergeRouters', async () => {
    const merged = t.mergeRouters(t.router({ hello: t.procedure.query(() => 'hi') }), datacircleRouter(t, { baseURL: base }))
    const caller = t.createCallerFactory(merged)({})
    assert.equal(await caller.hello(), 'hi')
    assert.deepEqual(await caller.bestPlans({ slug: 'email-finder', limit: 1 }), { path: '/v1/apis/email-finder/best', query: { limit: '1' } })
  })
})

describe('a standalone tRPC server, called by its client over HTTP', () => {
  // A context, a meta, a transformer and an error formatter of the app's own, which the router takes on from its t.
  const app = initTRPC.context<{ user: string }>().meta<{ public: boolean }>().create({
    transformer: { serialize: (value: unknown) => ({ wrapped: value }), deserialize: (value: { wrapped: unknown }) => value.wrapped },
    errorFormatter ({ shape, error }) {
      return { ...shape, data: { ...shape.data, slugs: error.cause instanceof DatacircleError ? error.cause.body?.slugs : undefined } }
    }
  })
  let server: ReturnType<typeof createHTTPServer>
  let url: string
  const router = () => app.router({
    whoami: app.procedure.query(({ ctx }) => ctx.user),
    datacircle: datacircleRouter(app, { baseURL: base })
  })
  type AppRouter = ReturnType<typeof router>
  const transformer = { serialize: (value: unknown) => ({ wrapped: value }), deserialize: (value: { wrapped: unknown }) => value.wrapped }

  before(async () => {
    server = createHTTPServer({ router: router(), createContext: () => ({ user: 'ada' }) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(() => {
    server.close()
  })

  for (const [name, link] of [['httpBatchLink', httpBatchLink], ['httpLink', httpLink]] as const) {
    it(`answers each query through ${name}`, async () => {
      const client = createTRPCClient<AppRouter>({ links: [link({ url, transformer })] })
      const [whoami, apis, best, plans, provider] = await Promise.all([
        client.whoami.query(),
        client.datacircle.listApis.query(),
        client.datacircle.bestPlans.query({ slug: 'email-finder', limit: 3 }),
        client.datacircle.searchPlans.query({ query: 'hunter', sort: 'price' }),
        client.datacircle.provider.query({ slug: 'hunter', plans: 'best' })
      ])
      assert.equal(whoami, 'ada')
      assert.deepEqual(apis, { path: '/v1/apis', query: {} })
      assert.deepEqual(best, { path: '/v1/apis/email-finder/best', query: { limit: '3' } })
      assert.deepEqual(plans, { path: '/v1/plans', query: { query: 'hunter', sort: 'price' } })
      assert.deepEqual(provider, { path: '/v1/providers/hunter', query: { plans: 'best' } })
      assert.deepEqual(await client.datacircle.searchPlans.query(), { path: '/v1/plans', query: {} })
    })

    it(`passes refusals on to the client through ${name}, in the API's words and status`, async () => {
      const client = createTRPCClient<AppRouter>({ links: [link({ url, transformer })] })
      replies.push((_req, res) => json(res, 404, { error: 'no API has the slug bright-data', slugs: ['email-finder'] }))
      try {
        await client.datacircle.bestPlans.query({ slug: 'bright-data' })
        assert.fail('should refuse')
      } catch (error) {
        assert.ok(error instanceof TRPCClientError)
        assert.equal(error.message, 'no API has the slug bright-data')
        assert.equal(error.data?.code, 'NOT_FOUND')
        assert.equal(error.data?.httpStatus, 404)
        assert.deepEqual(error.data?.slugs, ['email-finder'])
      }
      try {
        await client.datacircle.searchPlans.query({ limit: 99 })
        assert.fail('should refuse')
      } catch (error) {
        assert.ok(error instanceof TRPCClientError)
        assert.deepEqual([error.message, error.data?.code, error.data?.httpStatus], ['limit must be 1 or more and 50 or less', 'BAD_REQUEST', 400])
      }
    })
  }

  it('stops the call to the API when the client leaves', async () => {
    const client = createTRPCClient<AppRouter>({ links: [httpLink({ url, transformer })] })
    let answer: (() => void) | undefined
    replies.push((_req, res) => { answer = () => json(res, 200, { late: true }) })
    const controller = new AbortController()
    const call = client.datacircle.listApis.query(undefined, { signal: controller.signal })
    while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    await assert.rejects(call)
    for (let i = 0; i < 100 && !seen[0].closed; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(seen[0].closed, true, "the API's call was stopped")
    answer?.()
  })
})

describe("tRPC's fetch adapter, as on Workers, Deno or Bun", () => {
  it('answers a query and a refusal through fetchRequestHandler', async () => {
    const router = t.router({ datacircle: datacircleRouter(t, { baseURL: base }) })
    const handle = (path: string) => fetchRequestHandler({ endpoint: '/trpc', req: new Request('http://app.test/trpc/' + path), router })
    const ok = await handle('datacircle.bestPlans?input=' + encodeURIComponent(JSON.stringify({ slug: 'email-finder', limit: 5 })))
    assert.equal(ok.status, 200)
    assert.deepEqual((await ok.json()).result.data, { path: '/v1/apis/email-finder/best', query: { limit: '5' } })
    replies.push((_req, res) => json(res, 404, { error: 'no provider has the slug nobody' }))
    const missing = await handle('datacircle.provider?input=' + encodeURIComponent(JSON.stringify({ slug: 'nobody' })))
    assert.equal(missing.status, 404)
    const body = await missing.json()
    assert.deepEqual([body.error.message, body.error.data.code], ['no provider has the slug nobody', 'NOT_FOUND'])
  })
})
