/**
 * Quota command - fetch and display quota information
 */

import { fetchQuota, type QuotaMethod } from '../quota/service.js'
import type { QuotaSnapshot } from '../quota/types.js'
import { printQuotaTable, printQuotaJson } from '../quota/format.js'
import { getTokenManager, getTokenManagerForAccount, resetTokenManager } from '../google/token-manager.js'
import { getAccountManager, saveCache, isCacheValid, loadCache, getCacheAge } from '../accounts/index.js'
import { renderAllQuotaTable, type AllAccountsQuotaResult } from '../render/index.js'
import { error as logError, debug, info } from '../core/logger.js'
import {
  NotLoggedInError,
  AuthenticationError,
  NetworkError,
  RateLimitError,
  APIError,
  AntigravityNotRunningError,
  LocalConnectionError,
  PortDetectionError,
  NoAuthMethodAvailableError,
  TokenRefreshError
} from '../core/errors.js'

/** JSON contract version for `quota --all --json` rows. */
export const SCHEMA_VERSION = 1

/** Max age (seconds) of a cache entry that may stand in for a failed fetch. */
const STALE_CACHE_MAX_AGE_S = 3600

export type QuotaErrorCode = 'auth_expired' | 'no_project' | 'network' | 'unknown'

/** Concatenate an error's message with those of its cause chain. */
function errorChainText(err: unknown): string {
  const parts: string[] = []
  let cur: unknown = err
  for (let i = 0; i < 5 && cur instanceof Error; i++) {
    parts.push(cur.message)
    cur = (cur as { cause?: unknown }).cause
  }
  return parts.join(' | ').toLowerCase()
}

/** Map an arbitrary failure to a stable machine-readable error code. */
export function classifyError(err: unknown): QuotaErrorCode {
  const text = errorChainText(err)
  if (
    err instanceof NotLoggedInError ||
    err instanceof AuthenticationError ||
    (err instanceof TokenRefreshError && !err.isRetryable) ||
    /invalid_grant|invalid_token|token has been revoked|\b401\b|unauthorized/.test(text)
  ) {
    return 'auth_expired'
  }
  if (/project/.test(text)) return 'no_project'
  if (
    err instanceof NetworkError ||
    err instanceof TokenRefreshError ||
    /network|fetch failed|econn|enotfound|etimedout|timeout/.test(text)
  ) {
    return 'network'
  }
  return 'unknown'
}

interface QuotaOptions {
  json?: boolean
  method?: QuotaMethod
  all?: boolean
  account?: string
  refresh?: boolean
  allModels?: boolean
}

/**
 * Fetch quota for a single account
 */
async function fetchSingleAccountQuota(options: QuotaOptions): Promise<void> {
  // Determine which account to use
  const manager = getAccountManager()
  const accountEmail = options.account || manager.getActiveEmail()
  const originalActiveEmail = manager.getActiveEmail()

  // Force google method when --account is specified
  // (local method always uses IDE's logged-in account)
  let method = options.method || 'auto'
  if (options.account && method !== 'google') {
    debug('quota', `Account specified, forcing google method (local uses IDE account)`)
    method = 'google'
  }

  // Only check login for google method
  if (method === 'google') {
    const tokenManager = options.account
      ? getTokenManagerForAccount(options.account)
      : getTokenManager()

    if (!tokenManager.isLoggedIn()) {
      logError('Not logged in. Run: antigravity-usage login')
      process.exit(1)
    }
  }

  try {
    // Temporarily switch to the target account if needed
    let accountSwitched = false

    if (options.account && options.account !== originalActiveEmail) {
      debug('quota', `Temporarily switching to account ${options.account} for fetch`)
      manager.setActiveAccount(options.account)
      accountSwitched = true
    }

    try {
      debug('quota', `Fetching quota via ${method} method...`)
      const snapshot = await fetchQuota(method)

      // Cache the result if we have an account email
      if (accountEmail) {
        saveCache(accountEmail, snapshot)
      }

      if (options.json) {
        printQuotaJson(snapshot)
      } else {
        printQuotaTable(snapshot, { allModels: options.allModels })
      }
    } finally {
      // Always restore original active account
      if (accountSwitched && originalActiveEmail) {
        debug('quota', `Restoring active account to ${originalActiveEmail}`)
        manager.setActiveAccount(originalActiveEmail)
      }
    }
  } catch (err) {
    handleQuotaError(err)
  }
}

/**
 * Whether a fresh cache entry can stand in for a fetch in --all mode, which
 * always uses the google method. Rejects local-method snapshots and ones cached
 * before quotaSummary existed.
 */
function isCacheUsable(snapshot: QuotaSnapshot): boolean {
  return snapshot.method === 'google' && 'quotaSummary' in snapshot
}

/**
 * Fetch quota for all accounts
 */
async function fetchAllAccountsQuota(options: QuotaOptions): Promise<void> {
  const manager = getAccountManager()
  const emails = manager.getAccountEmails()
  const activeEmail = manager.getActiveEmail()

  if (emails.length === 0) {
    logError('No accounts found. Run: antigravity-usage login')
    process.exit(1)
  }

  if (options.refresh) {
    // In --json mode stdout must carry only the JSON document
    if (options.json) {
      console.error('🔄 Refreshing quota data for all accounts...\n')
    } else {
      info('🔄 Refreshing quota data for all accounts...\n')
    }
  }


  // IMPORTANT: Fetch sequentially, NOT in parallel
  // Parallel fetching causes race conditions with account switching
  const results: AllAccountsQuotaResult[] = []

  for (const email of emails) {
    const isActive = email === activeEmail

    try {
      // Check cache first (unless refresh requested)
      if (!options.refresh && isCacheValid(email)) {
        const cached = loadCache(email)
        if (cached && isCacheUsable(cached)) {
          debug('quota', `Using cached data for ${email}`)
          results.push({
            email,
            isActive,
            status: 'cached',
            snapshot: cached,
            cacheAge: getCacheAge(email) || 0
          })
          continue
        }
      }

      // Fetch fresh data
      debug('quota', `Fetching fresh data for ${email}`)

      const snapshot = await fetchQuotaForAccount(email, options.method || 'auto')

      // Cache the result
      saveCache(email, snapshot)

      results.push({
        email,
        isActive,
        status: 'success',
        snapshot
      })
    } catch (err) {
      debug('quota', `Error fetching quota for ${email}:`, err)

      // Serve stale cache only for transient failures and only when recent;
      // auth/project problems must surface so the user can fix them.
      const errorCode = classifyError(err)
      const message = err instanceof Error ? err.message : 'Unknown error'
      const transient = errorCode === 'network' || errorCode === 'unknown'
      const cacheAge = getCacheAge(email)
      const cached = transient ? loadCache(email) : null
      if (cached && cacheAge !== null && cacheAge < STALE_CACHE_MAX_AGE_S) {
        results.push({
          email,
          isActive,
          status: 'cached',
          errorCode,
          error: message,
          snapshot: cached,
          cacheAge
        })
      } else {
        results.push({ email, isActive, status: 'error', errorCode, error: message })
      }
    }
  }


  if (options.json) {
    const rows = results.map(r => ({ schemaVersion: SCHEMA_VERSION, ...r }))
    console.log(JSON.stringify(rows, null, 2))
  } else {
    renderAllQuotaTable(results, { allModels: options.allModels })
  }

  // Succeed when at least one account yielded data (success or cached)
  if (!results.some(r => r.status === 'success' || r.status === 'cached')) {
    process.exitCode = 1
  }
}

/**
 * Fetch quota for a specific account
 */
async function fetchQuotaForAccount(email: string, method: QuotaMethod): Promise<any> {
  const manager = getAccountManager()
  const originalActiveEmail = manager.getActiveEmail()

  // CRITICAL: Local method always returns IDE's logged-in account data
  // We CANNOT use local method for non-IDE accounts in multi-account mode
  // Force Google API method to ensure we get the correct account's data
  let effectiveMethod = method

  if (method === 'auto' || method === 'local') {
    // Always use Google API for multi-account to avoid cache pollution
    effectiveMethod = 'google'
    debug('quota', `Forcing Google API for multi-account fetch (email: ${email})`)
  }

  // Temporarily switch to target account
  let accountSwitched = false
  if (email !== originalActiveEmail) {
    debug('quota', `Switching to ${email} for fetch`)
    manager.setActiveAccount(email)
    // CRITICAL: Reset TokenManager singleton so it loads the new account's tokens
    resetTokenManager()
    accountSwitched = true
  }

  try {
    const snapshot = await fetchQuota(effectiveMethod)
    return snapshot
  } finally {
    // Always restore original active account
    if (accountSwitched && originalActiveEmail) {
      debug('quota', `Restoring active account to ${originalActiveEmail}`)
      manager.setActiveAccount(originalActiveEmail)
      // Reset TokenManager again to pick up original account's tokens
      resetTokenManager()
    }
  }
}

/**
 * Handle quota errors
 */
function handleQuotaError(err: unknown): never {
  // Auto mode: both methods unavailable
  if (err instanceof NoAuthMethodAvailableError) {
    logError(err.message)
    process.exit(1)
  }

  // Local method specific errors
  if (err instanceof AntigravityNotRunningError) {
    logError(err.message)
    console.log('\nTip: Make sure Antigravity is running in your IDE (VSCode, etc.)')
    process.exit(1)
  }

  if (err instanceof LocalConnectionError) {
    logError(err.message)
    console.log('\nTip: Try restarting your IDE or the Antigravity extension.')
    process.exit(1)
  }

  if (err instanceof PortDetectionError) {
    logError(err.message)
    console.log('\nTip: This may happen if the Antigravity language server is still starting up.')
    process.exit(1)
  }

  // Google method specific errors
  if (err instanceof NotLoggedInError) {
    logError(err.message)
    process.exit(1)
  }

  if (err instanceof AuthenticationError) {
    logError(err.message)
    process.exit(1)
  }

  if (err instanceof NetworkError) {
    logError(err.message)
    process.exit(1)
  }

  if (err instanceof RateLimitError) {
    logError(err.message)
    if (err.retryAfterMs) {
      const seconds = Math.ceil(err.retryAfterMs / 1000)
      console.log(`Retry after ${seconds} seconds.`)
    }
    process.exit(1)
  }

  if (err instanceof APIError) {
    logError(err.message)
    process.exit(1)
  }

  // Unknown error
  logError(`Failed to fetch quota: ${err instanceof Error ? err.message : 'Unknown error'}`)
  debug('quota', 'Error details', err)
  process.exit(1)
}

export async function quotaCommand(options: QuotaOptions): Promise<void> {
  if (options.all) {
    await fetchAllAccountsQuota(options)
  } else {
    await fetchSingleAccountQuota(options)
  }
}
