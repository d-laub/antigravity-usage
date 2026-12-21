import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const tokenManager = {
  getValidAccessToken: async () => 'test-token',
  getProjectId: (): string | undefined => undefined,
  setProjectId: vi.fn(),
  getEmail: () => 'a@example.com',
  isLoggedIn: () => true
}
vi.mock('../src/google/token-manager.js', () => ({ getTokenManager: () => tokenManager }))
vi.mock('../src/local/index.js', () => ({
  detectAntigravityProcess: async () => ({ pid: 1 }),
  discoverPorts: async () => [1234],
  probeForConnectAPI: async () => ({ baseUrl: 'http://127.0.0.1:1234' }),
  ConnectClient: class {
    getUserStatus = async () => ({})
  },
  parseLocalQuotaSnapshot: () => ({ timestamp: '2026-01-01T00:00:00.000Z', method: 'local', models: [] })
}))

import { CloudCodeClient } from '../src/google/cloudcode.js'
import { fetchQuota } from '../src/quota/service.js'
import { normalizeQuotaSummary } from '../src/quota/summary.js'

const AGY_UA =
  'antigravity/cli/1.6.1 (aidev_client; os_type=darwin; arch=arm64; auth_method=consumer)'

const raw = {
  groups: [
    {
      displayName: 'Gemini Models',
      description: 'dropped',
      buckets: [
        { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', description: 'dropped', window: 'weekly', resetTime: '2026-12-26T23:15:01Z', remainingFraction: 0.462255 },
        { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', resetTime: '2026-12-21T21:29:38Z', remainingFraction: 0.9585951 }
      ]
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-12-26T23:23:17Z', remainingFraction: 0 },
        { bucketId: '3p-5h', window: '5h', disabled: true, remainingFraction: 1 }
      ]
    }
  ]
}

// Google's group and bucket order is preserved.
const normalized = {
  groups: [
    {
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.462255, reset_time: '2026-12-26T23:15:01Z' },
        { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9585951, reset_time: '2026-12-21T21:29:38Z' }
      ]
    },
    {
      name: 'Claude and GPT models',
      buckets: [
        { id: '3p-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-26T23:23:17Z' },
        { id: '3p-5h', window: '5h', remaining_fraction: 1, disabled: true }
      ]
    }
  ]
}

describe('normalizeQuotaSummary', () => {
  it('maps the raw response to the contract shape', () => {
    expect(normalizeQuotaSummary(raw)).toStrictEqual(normalized)
  })

  it.each([undefined, null, 'nope', {}, { groups: [] }, { groups: 'x' }, { groups: [null] }])(
    'gives null for %j',
    input => {
      expect(normalizeQuotaSummary(input)).toBeNull()
    }
  )

  it('drops groups with no valid bucket', () => {
    const empty = { displayName: 'Empty', buckets: [] }
    const invalid = { displayName: 'Invalid', buckets: [null, { bucketId: 'x' }] }
    expect(normalizeQuotaSummary({ groups: [empty, invalid] })).toBeNull()
    expect(normalizeQuotaSummary({ groups: [invalid, ...raw.groups] })).toStrictEqual(normalized)
  })

  it('skips garbage groups and buckets', () => {
    const good = { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1 }
    expect(
      normalizeQuotaSummary({
        groups: [
          null,
          7,
          { buckets: [good] },
          { displayName: 'No buckets' },
          {
            displayName: 'Gemini Models',
            buckets: [null, 'x', {}, { bucketId: 'no-fraction', window: '5h' }, { window: '5h', remainingFraction: 1 }, good]
          }
        ]
      })
    ).toStrictEqual({
      groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 1 }] }]
    })
  })
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function stubApi(summary: () => Response, codeAssist: object = { cloudaicompanionProject: 'proj-1' }) {
  const fetchMock = vi.fn(async (url: string, _init: RequestInit) => {
    if (url.endsWith(':loadCodeAssist')) return json(codeAssist)
    if (url.endsWith(':fetchAvailableModels')) {
      return json({ models: { 'gemini-3-pro': { displayName: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.5 } } } })
    }
    return summary()
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const headersOf = (init: RequestInit) => init.headers as Record<string, string>

describe('quota summary request', () => {
  const platform = process.platform
  const arch = process.arch
  const setHost = (p: string, a: string) => {
    Object.defineProperty(process, 'platform', { value: p, configurable: true })
    Object.defineProperty(process, 'arch', { value: a, configurable: true })
  }

  beforeEach(() => setHost('darwin', 'arm64'))
  afterEach(() => {
    setHost(platform, arch)
    vi.unstubAllGlobals()
  })

  it('sends the agy consumer User-Agent and the project', async () => {
    const fetchMock = stubApi(() => json(raw))
    await new CloudCodeClient(tokenManager as never).retrieveUserQuotaSummary('proj-1')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary')
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{"project":"proj-1"}')
    expect(headersOf(init)['User-Agent']).toBe(AGY_UA)
    expect(headersOf(init).Authorization).toBe('Bearer test-token')
  })

  it('uses Go-style platform and arch names', async () => {
    setHost('win32', 'x64')
    const fetchMock = stubApi(() => json(raw))
    await new CloudCodeClient(tokenManager as never).retrieveUserQuotaSummary('proj-1')
    expect(headersOf(fetchMock.mock.calls[0][1])['User-Agent']).toContain('os_type=windows; arch=amd64;')
  })

  it('attaches the summary and keeps the plain User-Agent elsewhere', async () => {
    const fetchMock = stubApi(() => json(raw))
    const snapshot = await fetchQuota('google')
    expect(snapshot.quotaSummary).toStrictEqual(normalized)
    const agents = fetchMock.mock.calls.map(([url, init]) => [url.split(':').pop(), headersOf(init)['User-Agent']])
    expect(agents).toStrictEqual([
      ['loadCodeAssist', 'antigravity'],
      ['fetchAvailableModels', 'antigravity'],
      ['retrieveUserQuotaSummary', AGY_UA]
    ])
  })

  it('time-limits only the summary request', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = stubApi(() => json(raw))
    await fetchQuota('google')
    expect(timeout.mock.calls).toStrictEqual([[8000]])
    expect(fetchMock.mock.calls.map(([, init]) => init.signal)).toStrictEqual([
      undefined,
      undefined,
      timeout.mock.results[0].value
    ])
    timeout.mockRestore()
  })

  it.each([
    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    new DOMException('This operation was aborted', 'AbortError'),
    new TypeError('fetch failed')
  ])('keeps the snapshot when the summary fetch rejects: $name $message', async error => {
    stubApi(() => {
      throw error
    })
    const snapshot = await fetchQuota('google')
    expect(snapshot.quotaSummary).toBeNull()
    expect(snapshot.models.map(m => m.modelId)).toStrictEqual(['gemini-3-pro'])
  })

  it('gives null without requesting a summary when there is no project ID', async () => {
    const fetchMock = stubApi(() => json(raw), {})
    const snapshot = await fetchQuota('google')
    expect(snapshot.quotaSummary).toBeNull()
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith(':retrieveUserQuotaSummary'))).toHaveLength(0)
  })

  it('gives an explicit null for the local method', async () => {
    const fetchMock = stubApi(() => json(raw))
    const snapshot = await fetchQuota('local')
    expect(snapshot).toHaveProperty('quotaSummary', null)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([403, 429, 500])('keeps the snapshot when the summary fails with %i', async status => {
    stubApi(() => json({}, status))
    const snapshot = await fetchQuota('google')
    expect(snapshot.quotaSummary).toBeNull()
    expect(snapshot.method).toBe('google')
    expect(snapshot.models.map(m => m.modelId)).toStrictEqual(['gemini-3-pro'])
  })
})
