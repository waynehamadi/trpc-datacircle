// The router on the live API, https://api.datacircle.dev/v1: one real call of each query through createCaller and
// through a standalone tRPC server called by its client over HTTP, and the API's own refusals in its words.
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { it } from 'node:test'
import { initTRPC, TRPCError } from '@trpc/server'
import { createHTTPServer } from '@trpc/server/adapters/standalone'
import { createTRPCClient, httpBatchLink, TRPCClientError } from '@trpc/client'
import { DatacircleError, datacircleRouter } from '@datacircle/trpc'

const t = initTRPC.create()
const appRouter = t.router({ datacircle: datacircleRouter(t, { timeout: 60_000 }) })

it('live: the four queries and two refusals, through createCaller', async () => {
  const caller = t.createCallerFactory(appRouter)({})
  const apis = await caller.datacircle.listApis()
  assert.ok(apis.length > 50)
  assert.ok(apis.some((api) => api.slug === 'email-finder'))

  const best = await caller.datacircle.bestPlans({ slug: 'email-finder', limit: 3 })
  assert.equal(best.slug, 'email-finder')
  assert.equal(best.plans.length, 3)
  assert.equal(best.plans[0].rank, 1)
  assert.ok((best.plans[0].score ?? 0) > 0)
  assert.ok(best.plans[0].page.startsWith('https://datacircle.dev/'))

  const found = await caller.datacircle.searchPlans({ api: 'email-finder', query: 'hunter', sort: 'price', limit: 2 })
  assert.ok(found.total >= 1)
  assert.ok(found.plans.length <= 2)
  assert.ok(found.plans.every((plan) => /hunter/i.test(plan.provider + plan.plan)))
  assert.ok(found.plans.every((plan, i) => i === 0 || (plan.perThousand ?? Infinity) >= (found.plans[i - 1].perThousand ?? 0)))

  const provider = await caller.datacircle.provider({ slug: 'hunter', plans: 'best' })
  assert.equal(provider.slug, 'hunter')
  assert.ok(provider.apis.length > 0)
  assert.ok(provider.apis.every((api) => (api.plans ?? []).length <= 1 && api.planCount >= 1))

  await assert.rejects(caller.datacircle.bestPlans({ slug: 'not-an-api' }), (error) => {
    assert.ok(error instanceof TRPCError)
    assert.equal(error.code, 'NOT_FOUND')
    assert.match(error.message, /no API has the slug not-an-api/)
    assert.ok(error.cause instanceof DatacircleError)
    assert.ok((error.cause.body?.slugs as string[]).includes('email-finder'))
    return true
  })
  await assert.rejects(caller.datacircle.provider({ slug: 'not-a-provider-xyz', plans: 'none' }), (error) => {
    assert.ok(error instanceof TRPCError)
    assert.equal(error.code, 'NOT_FOUND')
    assert.match(error.message, /no provider has the slug not-a-provider-xyz/)
    return true
  })
  console.log(`live createCaller: ${apis.length} APIs; best for email-finder: ${best.plans[0].provider} ${best.plans[0].plan} ${best.plans[0].score}; hunter on ${provider.apis.length} APIs`)
})

it('live: the four queries and a refusal, through a standalone server and its client over HTTP', async () => {
  const server = createHTTPServer({ router: appRouter })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const trpc = createTRPCClient<typeof appRouter>({ links: [httpBatchLink({ url })] })
    const [apis, best, found, provider] = await Promise.all([
      trpc.datacircle.listApis.query(),
      trpc.datacircle.bestPlans.query({ slug: 'email-finder', limit: 2 }),
      trpc.datacircle.searchPlans.query({ query: 'apollo', limit: 3 }),
      trpc.datacircle.provider.query({ slug: 'hunter', plans: 'none' })
    ])
    assert.ok(apis.length > 50)
    assert.equal(best.plans.length, 2)
    assert.ok(found.plans.length >= 1 && found.plans.every((plan) => /apollo/i.test(plan.provider + plan.plan)))
    assert.ok(provider.apis.length > 0 && provider.apis.every((api) => api.plans === undefined))
    await assert.rejects(trpc.datacircle.bestPlans.query({ slug: 'email-finder', limit: 99 }), (error) => {
      assert.ok(error instanceof TRPCClientError)
      assert.deepEqual([error.message, error.data?.code, error.data?.httpStatus], ['limit must be 1 or more and 50 or less', 'BAD_REQUEST', 400])
      return true
    })
    console.log(`live over HTTP: ${apis.length} APIs; ${found.total} plans match apollo; hunter on ${provider.apis.length} APIs`)
  } finally {
    server.close()
  }
})
