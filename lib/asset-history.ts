import { head, BlobNotFoundError } from '@vercel/blob'
import { sql } from './db'

export const validHash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)

export function ownedPath(path: string, owner: string, hash: string) {
  const prefix = `assets/${owner}/${hash}/`
  return path.startsWith(prefix) && /^[a-f0-9-]{36}(?:\.[A-Za-z0-9]{1,20})?$/.test(path.slice(prefix.length))
}

// Query the store through its metadata API. Never issue a request to a client-supplied host.
export async function present(url: string, bytes: number) {
  try {
    if (!/^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\//i.test(url)) return false
    const file = await head(url)
    return file.url === url && file.size === bytes
  } catch (err) {
    if (err instanceof BlobNotFoundError) return false
    throw err // A service outage must not trigger a full project upload.
  }
}

export async function verifiedUrls(owner: string, hashes: string[]) {
  const urls: Record<string, string> = Object.create(null)
  if (!hashes.length) return urls
  const rows = await sql`
    SELECT DISTINCT ON (sha256) sha256, blob_url, size_bytes FROM (
      SELECT owner_id, sha256, blob_url, size_bytes, version_id FROM asset_versions
      UNION ALL
      SELECT owner_id, sha256, blob_url, size_bytes, 0 FROM legacy_asset_owners
    ) versions
    WHERE owner_id = ${owner} AND sha256 = ANY(${hashes})
    ORDER BY sha256, version_id DESC
  `
  // Bound parallel storage requests even for long simulation sequences.
  let next = 0
  await Promise.all(Array.from({length: Math.min(rows.length, 12)}, async () => {
    while (next < rows.length) {
      const row = rows[next++]
      if (await present(row.blob_url, Number(row.size_bytes))) urls[row.sha256] = row.blob_url
    }
  }))
  return urls
}
