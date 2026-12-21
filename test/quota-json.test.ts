import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const fetchQuota = vi.fn()
vi.mock('../src/quota/service.js', () => ({ fetchQuota: (m: string) => fetchQuota(m) }))
vi.mock('../src/google/token-manager.js', () => ({
  getTokenManager: vi.fn(),
  getTokenManagerForAccount: vi.fn(),
  resetTokenManager: vi.fn()
}))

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
  isCacheValid: () => false,
  loadCache: () => null,
  getCacheAge: () => 0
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
})
