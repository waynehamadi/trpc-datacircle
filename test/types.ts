// Types only, checked by tsc: the router's inputs and outputs as an app's server and client see them.
import { initTRPC, type inferRouterInputs, type inferRouterOutputs } from '@trpc/server'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import { datacircleRouter, type Api, type BestPlans, type BestPlansInput, type PlanSearch, type Provider, type SearchPlansInput } from '@datacircle/trpc'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
function expectType<T extends true> (_: T): void {}

const t = initTRPC.context<{ user: string }>().meta<{ public: boolean }>().create()
const appRouter = t.router({
  me: t.procedure.query(({ ctx }) => ctx.user),
  datacircle: datacircleRouter(t)
})
type AppRouter = typeof appRouter
type Inputs = inferRouterInputs<AppRouter>
type Outputs = inferRouterOutputs<AppRouter>

expectType<Equal<Inputs['datacircle']['bestPlans'], BestPlansInput>>(true)
expectType<Equal<Inputs['datacircle']['searchPlans'], SearchPlansInput | undefined | void>>(true)
expectType<Equal<Outputs['datacircle']['bestPlans']['plans'][number]['score'], number | null>>(true)
expectType<Equal<Outputs['me'], string>>(true)

export async function server (): Promise<void> {
  const caller = t.createCallerFactory(appRouter)({ user: 'ada' })
  const apis: Api[] = await caller.datacircle.listApis()
  const best: BestPlans = await caller.datacircle.bestPlans({ slug: 'email-finder', limit: 3 })
  const plans: PlanSearch = await caller.datacircle.searchPlans()
  const provider: Provider = await caller.datacircle.provider({ slug: 'hunter', plans: 'best' })
  // @ts-expect-error a slug is required
  await caller.datacircle.bestPlans({ limit: 3 })
  // @ts-expect-error sort is score, provider or price
  await caller.datacircle.searchPlans({ sort: 'cheap' })
  void [apis, best, plans, provider]
}

export async function client (): Promise<void> {
  const trpc = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: 'http://localhost:3000' })] })
  const apis = await trpc.datacircle.listApis.query()
  const slug: string = apis[0].slug
  const best = await trpc.datacircle.bestPlans.query({ slug, limit: 3 })
  const page: string = best.plans[0].page
  const found = await trpc.datacircle.searchPlans.query({ api: 'email-finder', sort: 'price' })
  const total: number = found.total
  const ranks: Array<number | null> = (await trpc.datacircle.provider.query({ slug: 'hunter', plans: 'none' })).apis.map((api) => api.rank)
  // @ts-expect-error provider's plans is all, best or none
  await trpc.datacircle.provider.query({ slug: 'hunter', plans: 'some' })
  void [page, total, ranks]
}
