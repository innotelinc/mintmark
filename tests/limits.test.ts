// The daily limits, exercised through the handler that applies them rather than
// through `deploymentLimit` or the plan alone: the per-visitor allowance and the
// deployment ceiling that `POST /api/appraisals` enforces, and the ceiling that
// `GET /api/state` reports. D1 is an in-memory stand-in that answers the count
// queries with a fixed "spent today", so a request that is refused here is
// refused by the handler the deployment actually runs. The gateway is stubbed to
// fail loudly if a refused request ever reaches it: a blocked appraisal must not
// spend a model call.

import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DAILY_APPRAISAL_LIMIT,
  DAILY_DEPLOYMENT_LIMIT,
  PRO_DAILY_APPRAISAL_LIMIT,
  PRO_MONTHLY_PRODUCT,
} from '../src/shared/config'
import type { AppContext, Env } from '../src/worker/env'
import { appraisals } from '../src/worker/routes/appraisals'
import { state } from '../src/worker/routes/state'

const PHOTO = `data:image/jpeg;base64,${btoa('a small coin photo')}`

/** The entitlement row `readEntitlement` reads back, for a Visitor who has paid. */
type Entitlement = {
  productId: string
  transactionId: string
  originalTransactionId: string
  environment: string
  expiresAt: number
}

/** What the stand-in D1 says has already been spent, and by whom. */
type Spent = {
  /** Appraisals across the whole deployment today; defaults to none. */
  deployment?: number
  /** Appraisals this visitor has already made today; defaults to none. */
  visitor?: number
  /** The visitor's entitlement; absent means no purchase, so the free allowance. */
  entitlement?: Entitlement
}

/**
 * Just enough D1 for the reads the routes make before they decide anything: how
 * many appraisals the deployment and the visitor have used, whether a gateway
 * key is stored (it is not; the key comes from `env`), and whether the visitor
 * has an entitlement. A write means the route went further than the limit, so it
 * throws.
 */
class FakeDb {
  constructor(private readonly spent: Spent = {}) {}

  prepare(sql: string) {
    const { deployment = 0, visitor = 0, entitlement } = this.spent
    return {
      bind: (..._params: unknown[]) => ({
        first: async () => {
          if (/COUNT\(\*\) AS n FROM appraisals WHERE created_at >= \?/i.test(sql)) return { n: deployment }
          if (/COUNT\(\*\) AS n FROM appraisals WHERE owner_sub = \?/i.test(sql)) return { n: visitor }
          if (/FROM app_settings WHERE key = \?/i.test(sql)) return null
          if (/FROM entitlements WHERE owner_sub = \?/i.test(sql)) {
            if (!entitlement) return null
            return {
              product_id: entitlement.productId,
              transaction_id: entitlement.transactionId,
              original_transaction_id: entitlement.originalTransactionId,
              environment: entitlement.environment,
              expires_at: entitlement.expiresAt,
            }
          }
          throw new Error(`unexpected query: ${sql}`)
        },
        run: async () => {
          throw new Error(`unexpected write: ${sql}`)
        },
      }),
    }
  }
}

const env = (overrides: Partial<Env> = {}): Env =>
  ({ MINTMARK_API_KEY: 'sk-test-0123456789abcdef', ...overrides }) as unknown as Env

/** Both routes, mounted as index.ts mounts them, with the visitor already set. */
const app = (db: FakeDb, owner = 'visitor-1') => {
  const instance = new Hono<AppContext>()
  instance.use('*', async (c, next) => {
    c.set('db', db as unknown as D1Database)
    c.set('visitor', owner)
    await next()
  })
  instance.route('/api/appraisals', appraisals)
  instance.route('/api/state', state)
  return instance
}

const post = (db: FakeDb, bindings: Env) =>
  app(db).request('/api/appraisals', { method: 'POST', body: JSON.stringify({ image: PHOTO }) }, bindings)

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('POST /api/appraisals and the visitor allowance', () => {
  it('refuses a free visitor at their daily 25, and makes no model call', async () => {
    const gateway = vi.fn()
    vi.stubGlobal('fetch', gateway)

    // The deployment is well under its ceiling: what stops this request is the
    // visitor's own allowance, which the free plan sets at DAILY_APPRAISAL_LIMIT.
    const response = await post(new FakeDb({ deployment: 500, visitor: DAILY_APPRAISAL_LIMIT }), env())

    expect(response.status).toBe(429)
    const body = (await response.json()) as { error: string; message: string; plan: string }
    expect(body.error).toBe('limit')
    expect(body.message).toBe(`You have reached today's limit of ${DAILY_APPRAISAL_LIMIT} appraisals.`)
    expect(body.plan).toBe('free')
    expect(gateway).not.toHaveBeenCalled()
  })

  it('refuses a Pro visitor at their daily 100, and makes no model call', async () => {
    const gateway = vi.fn()
    vi.stubGlobal('fetch', gateway)

    const response = await post(
      new FakeDb({
        deployment: 500,
        visitor: PRO_DAILY_APPRAISAL_LIMIT,
        entitlement: {
          productId: PRO_MONTHLY_PRODUCT,
          transactionId: '2000000000000001',
          originalTransactionId: '2000000000000000',
          environment: 'Production',
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        },
      }),
      env(),
    )

    expect(response.status).toBe(429)
    const body = (await response.json()) as { error: string; message: string; plan: string }
    expect(body.error).toBe('limit')
    expect(body.message).toBe(`You have reached today's limit of ${PRO_DAILY_APPRAISAL_LIMIT} appraisals.`)
    expect(body.plan).toBe('pro')
    expect(gateway).not.toHaveBeenCalled()
  })
})

describe('POST /api/appraisals and a lowered deployment ceiling', () => {
  it('is refused at the ceiling, and no model call is made', async () => {
    const gateway = vi.fn()
    vi.stubGlobal('fetch', gateway)

    const response = await post(new FakeDb({ deployment: 25 }), env({ MINTMARK_DAILY_DEPLOYMENT_LIMIT: '25' }))

    expect(response.status).toBe(429)
    const body = (await response.json()) as { error: string; message: string }
    expect(body.error).toBe('limit')
    expect(body.message).toContain('used up its appraisals')
    expect(gateway).not.toHaveBeenCalled()
  })

  it('is not what stops the same request one appraisal below it', async () => {
    const gateway = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'upstream down' } }), { status: 503 }))
    vi.stubGlobal('fetch', gateway)

    const response = await post(new FakeDb({ deployment: 24 }), env({ MINTMARK_DAILY_DEPLOYMENT_LIMIT: '25' }))

    // The gateway answered, so the request cleared both the visitor's allowance
    // and the deployment's: under the cap, the cap is not what refuses it.
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: 'unavailable' })
    expect(gateway).toHaveBeenCalledTimes(1)
  })
})

describe('GET /api/state and the ceiling it reports', () => {
  it('reports the lowered ceiling, leaving the visitor allowance alone', async () => {
    const response = await app(new FakeDb({ deployment: 40 })).request('/api/state', {}, env({ MINTMARK_DAILY_DEPLOYMENT_LIMIT: '25' }))

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      deployment: { used: number; limit: number }
      usage: { limit: number }
      plan: { tier: string }
    }
    expect(body.deployment).toEqual({ used: 40, limit: 25 })
    // Only the deployment's cap moves: what a visitor may spend stays the same.
    expect(body.usage.limit).toBe(DAILY_APPRAISAL_LIMIT)
    expect(body.plan.tier).toBe('free')
  })

  it('reports the shipped ceiling when the deployment sets no override', async () => {
    const response = await app(new FakeDb({ deployment: 40 })).request('/api/state', {}, env())
    expect(((await response.json()) as { deployment: { limit: number } }).deployment.limit).toBe(DAILY_DEPLOYMENT_LIMIT)
  })
})
