/**
 * Shared quota and token types.
 *
 * NOTE: this file is not in the 0.2.9 source map (type-only modules compile to
 * nothing), so it was reconstructed from how the types are used elsewhere.
 */

export interface StoredTokens {
  accessToken: string
  refreshToken: string
  /** Epoch milliseconds */
  expiresAt: number
  email?: string
  projectId?: string
}

export interface OAuthTokenResponse {
  access_token: string
  refresh_token?: string
  expires_in: number
  token_type?: string
  scope?: string
  id_token?: string
}

export interface ModelQuotaInfo {
  label: string
  modelId: string
  /** Fraction in [0, 1] */
  remainingPercentage?: number
  isExhausted: boolean
  resetTime?: string
  timeUntilResetMs?: number
  isAutocompleteOnly?: boolean
}

export interface PromptCreditsInfo {
  available: number
  monthly: number
  usedPercentage: number
  remainingPercentage: number
}

export interface QuotaSummaryBucket {
  id: string
  window: string
  /** Fraction in [0, 1] */
  remaining_fraction: number
  reset_time?: string
  disabled?: boolean
}

export interface QuotaSummaryGroup {
  name: string
  buckets: QuotaSummaryBucket[]
}

export interface QuotaSummary {
  groups: QuotaSummaryGroup[]
}

export interface QuotaSnapshot {
  timestamp: string
  method: 'google' | 'local'
  email?: string
  planType?: string
  promptCredits?: PromptCreditsInfo
  models: ModelQuotaInfo[]
  /** Null when unavailable; absent in snapshots cached by older versions. */
  quotaSummary?: QuotaSummary | null
}
