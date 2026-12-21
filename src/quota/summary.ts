/**
 * Normalizes `retrieveUserQuotaSummary` responses into the `quotaSummary` JSON
 * contract (the shape agy prints for `/usage`). Descriptions and bucket display
 * names are dropped; malformed groups and buckets are skipped.
 */

import type { QuotaSummary, QuotaSummaryBucket, QuotaSummaryGroup } from './types.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function normalizeBucket(raw: unknown): QuotaSummaryBucket[] {
  const { bucketId, window, remainingFraction, resetTime, disabled } = asRecord(raw)
  if (typeof bucketId !== 'string' || typeof window !== 'string' || typeof remainingFraction !== 'number') {
    return []
  }
  return [{
    id: bucketId,
    window,
    remaining_fraction: remainingFraction,
    ...(typeof resetTime === 'string' && { reset_time: resetTime }),
    ...(typeof disabled === 'boolean' && { disabled })
  }]
}

function normalizeGroup(raw: unknown): QuotaSummaryGroup[] {
  const { displayName, buckets } = asRecord(raw)
  if (typeof displayName !== 'string' || !Array.isArray(buckets)) return []
  const valid = buckets.flatMap(normalizeBucket)
  return valid.length > 0 ? [{ name: displayName, buckets: valid }] : []
}

/** Returns null when the response holds no usable groups. */
export function normalizeQuotaSummary(raw: unknown): QuotaSummary | null {
  const { groups } = asRecord(raw)
  if (!Array.isArray(groups)) return null
  const normalized = groups.flatMap(normalizeGroup)
  return normalized.length > 0 ? { groups: normalized } : null
}
