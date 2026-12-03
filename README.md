# @datacircle/trpc

Find the best GTM APIs. We benchmark all the GTM APIs and we put the results on our website. GTM means go-to-market. GTM APIs are the APIs sales and marketing teams use.

Our website: https://datacircle.dev

This package is a tRPC router. The router has four query procedures. Each procedure calls Datacircle's open API at https://api.datacircle.dev/v1. You need no key and no account.

| Procedure | What the procedure gives | Call |
| --- | --- | --- |
| `listApis` | Every GTM API on Datacircle, with the API's slug, number of plans, number of providers and best plan | `GET /apis` |
| `bestPlans({ slug, limit })` | One API's plans, best score out of 100 first. Each plan comes with a rank and a price per 1,000 calls | `GET /apis/{slug}/best` |
| `searchPlans({ api, query, sort, limit, offset })` | Plans that match a provider or plan name, on all APIs or on one API. You can sort them by score, provider or price | `GET /plans` |
| `provider({ slug, plans })` | The APIs a provider sells, and the provider's rank on each API | `GET /providers/{slug}` |

The router works on tRPC 11 from 11.0.0 and on Node 20 or later. The router runs in tRPC's Node adapters and in tRPC's fetch adapter.

## Install

```bash
npm install @datacircle/trpc
```

## Add the router to your app

`datacircleRouter(t)` builds the router with your own `t`. The router gets your context, your transformer and your error formatter.

```ts
import { initTRPC } from '@trpc/server'
import { datacircleRouter } from '@datacircle/trpc'

const t = initTRPC.create()

export const appRouter = t.router({
  datacircle: datacircleRouter(t)
})

export type AppRouter = typeof appRouter
```

You can also put the four Datacircle procedures at the top level of your router. Use `t.mergeRouters(yourRouter, datacircleRouter(t))`. The procedures then sit without the datacircle key.

## Call the router from your client

```ts
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from './server'

const trpc = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: 'http://localhost:3000' })] })

const best = await trpc.datacircle.bestPlans.query({ slug: 'email-finder', limit: 3 })
```

`best.plans` holds the three best plans to find a person's work email. Each plan has a rank, a provider, a score, a price per 1,000 emails and a page on datacircle.dev. You get typed inputs and outputs.

On the server, call the router with `t.createCallerFactory(appRouter)`:

```ts
const caller = t.createCallerFactory(appRouter)({})
const apis = await caller.datacircle.listApis()
```

## Inputs

The router checks each input before calling the API. The router uses the API's own rules and wording.

| Input | Rule |
| --- | --- |
| `slug` | Required. An API's slug from `listApis`, like `email-finder`, or a provider's slug, like `bright-data` |
| `limit` | A whole number from 1 to 50. 10 by default |
| `offset` | A whole number, 0 or more. 0 by default |
| `sort` | `score` (the default), `provider` or `price` |
| `plans` | `all` (the default), `best` or `none` |
| `api`, `query` | Strings. `query` finds plans with each word of `query` in the provider name or plan name |

## Errors

A call that fails throws a `TRPCError` with the API's error text as the message.

| Case | Code | Status |
| --- | --- | --- |
| A bad input or a refused call, such as a limit over 50 | `BAD_REQUEST` | 400 |
| No API or provider matches the requested slug | `NOT_FOUND` | 404 |
| More than 60 calls in a minute from your server. The router retries once after the API's wait time | `TOO_MANY_REQUESTS` | 429 |
| The API fails or your server can't reach the API | `BAD_GATEWAY` | 502 |
| No answer within `timeout` | `GATEWAY_TIMEOUT` | 504 |

The error's `cause` is a `DatacircleError`. `cause.body` is the API's answer. On an unknown API slug, `cause.body.slugs` holds the list of every API slug. On a 429, `cause.retryAfter` holds the API's wait in seconds. To send the slugs to your client, add them in your error formatter:

```ts
import { DatacircleError } from '@datacircle/trpc'

const t = initTRPC.create({
  errorFormatter ({ shape, error }) {
    const slugs = error.cause instanceof DatacircleError ? error.cause.body?.slugs : undefined
    return { ...shape, data: { ...shape.data, slugs } }
  }
})
```

Your client may close the connection before the answer. The router then stops the call to the API.

## Options

```ts
datacircleRouter(t, {
  procedure: publicProcedure, // the procedure the four are built on, with your middlewares. t.procedure when left out
  timeout: 10_000, // milliseconds per call, the wait on a 429 too
  fetch: myFetch, // your own fetch, for a proxy or a test
  baseURL: 'https://api.datacircle.dev/v1'
})
```

Use `DatacircleClient` to call the API outside tRPC. Pass the same client to the router so your code and the router share one client:

```ts
import { DatacircleClient, datacircleRouter } from '@datacircle/trpc'

const client = new DatacircleClient({ timeout: 10_000 })
const apis = await client.listApis()
const router = datacircleRouter(t, { client })
```

## Ask for less

`provider({ slug })` gives every plan of the provider on each API. For a big provider, the answer is many megabytes. Pass `plans: 'best'` to get the provider's best plan on each API. Pass `plans: 'none'` to get the provider's rank on each API, with no plans.

## Links

- Datacircle: https://datacircle.dev
- The API's spec: https://api.datacircle.dev/v1/openapi.json
- The meaning of each key in a plan: https://datacircle.dev/fields

## License

MIT
