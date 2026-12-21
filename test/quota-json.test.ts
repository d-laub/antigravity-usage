import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const fetchQuota = vi.fn()
vi.mock('../src/quota/service.js', () => ({ fetchQuota: (m: string) => fetchQuota(m) }))
vi.mock('../src/google/token-manager.js', () => ({
  getTokenManager: vi.fn(),
  getTokenManagerForAccount: vi.fn(),
  resetTokenManager: vi.fn()
}))

const cacheState: { snap: (e: string) => unknown; age: number | null; valid: boolean } = {
  snap: () => null,
  age: null,
  valid: false
}
let active = 'a@example.com'
const manager = {
  getAccountEmails: () => ['a@example.com', 'b@example.com'],
  getActiveEmail: () => active,
  setActiveAccount: (e: string) => {
    active = e
  }
}
vi.mock('../src/accounts/index.js', () => ({
  getAccountManager: () => manager,
  saveCache: vi.fn(),
  isCacheValid: () => cacheState.valid,
  loadCache: (e: string) => cacheState.snap(e),
  getCacheAge: () => cacheState.age
}))

import { quotaCommand } from '../src/commands/quota.js'
import { TokenRefreshError } from '../src/core/errors.js'

const snap = (email: string) => ({
  timestamp: '2026-01-01T00:00:00.000Z',
  method: 'google' as const,
  email,
  models: [
    {
      label: 'Gemini 3 Pro',
      modelId: 'gemini-3-pro',
      remainingPercentage: 0.5,
      isExhausted: false,
      resetTime: '2026-01-01T05:00:00.000Z',
      timeUntilResetMs: 18000000,
      isAutocompleteOnly: false
    }
  ]
})

let stdout: string[]
let stderr: string[]

async function run(opts: Record<string, unknown>) {
  await quotaCommand({ all: true, json: true, method: 'google', ...opts })
  return JSON.parse(stdout.join('\n')) as any[]
}

beforeEach(() => {
  active = 'a@example.com'
  stdout = []
  stderr = []
  process.exitCode = undefined
  vi.spyOn(console, 'log').mockImplementation((...a) => void stdout.push(a.join(' ')))
  vi.spyOn(console, 'error').mockImplementation((...a) => void stderr.push(a.join(' ')))
  cacheState.snap = () => null
  cacheState.age = null
  cacheState.valid = false
  fetchQuota.mockReset()
  fetchQuota.mockImplementation(async () => snap(active))
})

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
})

describe('quota --all --json contract', () => {
  it('every row carries schemaVersion 1', async () => {
    const rows = await run({})
    expect(rows).toHaveLength(2)
    for (const r of rows) expect(r.schemaVersion).toBe(1)
    expect(process.exitCode).toBeUndefined()
  })

  it('one bad account is isolated as auth_expired', async () => {
    fetchQuota.mockImplementation(async () => {
      if (active === 'b@example.com') {
        throw new TokenRefreshError('Refresh token invalid or expired. Please login again.', {
          cause: new Error('invalid_grant'),
          isRetryable: false
        })
      }
      return snap(active)
    })
    const rows = await run({})
    const bad = rows.find(r => r.email === 'b@example.com')
    const good = rows.find(r => r.email === 'a@example.com')
    expect(bad.status).toBe('error')
    expect(bad.errorCode).toBe('auth_expired')
    expect(typeof bad.error).toBe('string')
    expect(bad.snapshot).toBeUndefined()
    expect(good.status).toBe('success')
    expect(good.errorCode).toBeUndefined()
    expect(process.exitCode ?? 0).toBe(0)
    expect(active).toBe('a@example.com')
  })

  it('exits non-zero when every account fails', async () => {
    fetchQuota.mockRejectedValue(new Error('something odd'))
    const rows = await run({})
    expect(rows.every(r => r.status === 'error' && r.errorCode === 'unknown')).toBe(true)
    expect(process.exitCode).toBe(1)
  })

  it('snapshot shape matches the contract', async () => {
    const rows = await run({})
    const s = rows[0].snapshot
    expect(Object.keys(s).sort()).toEqual(['email', 'method', 'models', 'timestamp'])
    expect(Object.keys(s.models[0]).sort()).toEqual([
      'isAutocompleteOnly',
      'isExhausted',
      'label',
      'modelId',
      'remainingPercentage',
      'resetTime',
      'timeUntilResetMs'
    ])
    expect(Object.keys(rows[0]).sort()).toEqual(['email', 'isActive', 'schemaVersion', 'snapshot', 'status'])
  })

  it('json stdout is pure with --refresh', async () => {
    const rows = await run({ refresh: true })
    expect(rows).toHaveLength(2)
    expect(stderr.join('\n')).toContain('Refreshing quota data')
    expect(stdout.join('\n')).not.toContain('Refreshing')
  })

  it('passes quotaSummary through on success and cached rows', async () => {
    const quotaSummary = {
      groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 1 }] }]
    }
    cacheState.snap = e => ({ ...snap(e), quotaSummary })
    cacheState.age = 600
    fetchQuota.mockImplementation(async () => {
      if (active === 'b@example.com') throw new Error('fetch failed')
      return { ...snap(active), quotaSummary }
    })
    const rows = await run({})
    expect(rows.map(r => r.status)).toEqual(['success', 'cached'])
    for (const r of rows) expect(r.snapshot.quotaSummary).toEqual(quotaSummary)
  })

  describe('fresh cache', () => {
    const serve = (cached: (e: string) => object) => {
      cacheState.snap = cached
      cacheState.age = 60
      cacheState.valid = true
    }

    it.each(['google', 'auto', 'local'])('serves a google snapshot with a summary for --method %s', async method => {
      serve(e => ({ ...snap(e), quotaSummary: null }))
      const rows = await run({ method })
      expect(rows.map(r => r.status)).toEqual(['cached', 'cached'])
      expect(fetchQuota).not.toHaveBeenCalled()
    })

    it.each([
      ['cached by the local method', (e: string) => ({ ...snap(e), method: 'local', quotaSummary: null })],
      ['cached without quotaSummary', (e: string) => snap(e)]
    ])('refetches a snapshot %s', async (_, cached) => {
      serve(cached)
      const rows = await run({})
      expect(rows.map(r => r.status)).toEqual(['success', 'success'])
      expect(fetchQuota).toHaveBeenCalledTimes(2)
    })
  })

  describe('stale cache fallback', () => {
    const failB = (err: Error) =>
      fetchQuota.mockImplementation(async () => {
        if (active === 'b@example.com') throw err
        return snap(active)
      })
    const expired = () =>
      new TokenRefreshError('Refresh token invalid or expired.', {
        cause: new Error('invalid_grant'),
        isRetryable: false
      })

    it('does not mask auth_expired with a cache', async () => {
      cacheState.snap = e => snap(e)
      cacheState.age = 60
      failB(expired())
      const bad = (await run({})).find(r => r.email === 'b@example.com')
      expect(bad.status).toBe('error')
      expect(bad.errorCode).toBe('auth_expired')
      expect(bad.snapshot).toBeUndefined()
    })

    it('serves a recent cache on network error', async () => {
      cacheState.snap = e => snap(e)
      cacheState.age = 600
      failB(new Error('fetch failed'))
      const row = (await run({})).find(r => r.email === 'b@example.com')
      expect(row.status).toBe('cached')
      expect(row.errorCode).toBe('network')
      expect(typeof row.error).toBe('string')
      expect(row.cacheAge).toBe(600)
      expect(row.snapshot).toBeDefined()
    })

    it('drops a 2-hour-old cache on network error', async () => {
      cacheState.snap = e => snap(e)
      cacheState.age = 7200
      failB(new Error('fetch failed'))
      const row = (await run({})).find(r => r.email === 'b@example.com')
      expect(row.status).toBe('error')
      expect(row.errorCode).toBe('network')
      expect(row.snapshot).toBeUndefined()
    })
  })
})
