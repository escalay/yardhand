/**
 * The paths an upstream publishes as open for writing: in its OpenAPI document, a path with an operation other than a
 * read whose `security` is `[]` (an upload address that is its own key). Their links reach agents as the upstream
 * wrote them (`rewriteLinks`). Read at each sync from the `http` upstream's spec, or from `/openapi.json` on the
 * upstream's host (where kit servers publish theirs); an upstream without one has none.
 */
import { authHeaders, type Credential, type Endpoint } from '../../adapters/index.js'

const WRITES = ['put', 'post', 'patch', 'delete'] as const
const FETCH_MS = 5_000

type OpenApiDocument = {
  servers?: { url?: string }[]
  paths?: Record<string, Record<string, { security?: unknown[] } | undefined>>
}

/** The open write paths of a document, as templates under its first server's path (`/api/v1/uploads/{token}`). */
export const openPathsOf = (document: OpenApiDocument, documentUrl: string): string[] => {
  const server = document.servers?.[0]?.url
  const base = server ? new URL(server, documentUrl).pathname.replace(/\/$/, '') : ''
  return Object.entries(document.paths ?? {})
    .filter(([, operations]) =>
      WRITES.some((method) => {
        const security = operations?.[method]?.security
        return Array.isArray(security) && security.length === 0
      }),
    )
    .map(([path]) => `${base}${path}`)
}

/** Where an upstream's OpenAPI document is, if it can have one. */
const documentUrlOf = (endpoint: Endpoint) => {
  if (endpoint.kind === 'http') {
    const spec = (endpoint.config as { spec?: string } | null)?.spec
    return spec ? new URL(spec, endpoint.url) : undefined
  }
  return endpoint.kind === 'mcp' ? new URL('/openapi.json', endpoint.url) : undefined
}

/** The upstream's open write paths, read now; none when it publishes no document or it can't be read. */
export const readOpenPaths = async (endpoint: Endpoint, credential: Credential | undefined): Promise<string[]> => {
  const url = documentUrlOf(endpoint)
  if (!url) return []
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json', ...authHeaders(endpoint, credential) },
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_MS),
    })
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('json')) return []
    return openPathsOf((await response.json()) as OpenApiDocument, url.toString())
  } catch {
    return []
  }
}
