import {
  discoverOAuthServerInfo,
  type FetchLike,
  refreshAuthorization,
  selectResourceURL,
} from '@modelcontextprotocol/client'
import { ProblemError } from '../../kit/index.js'
import type { Services } from '../../services.js'
import type { UpstreamRow } from '../upstreams/schema.js'
import { endpointOf } from '../upstreams/sync.js'
import { connectionSecretOf, type Stored } from './provider.js'
import type { CredentialReport } from './report.js'

export const MONITOR = 'credential-monitor'
export type Monitor = {
  hash: string
  upstream: string
  createdAt: string
  url: string
  grant?: string
  clientId?: string
  issuer?: string
  scope: string
  report?: CredentialReport
}

export const scopes = (scope?: string) => [...new Set(scope?.split(/\s+/).filter(Boolean))].sort().join(' ')
export const expiry = (record?: Stored) => {
  const lifetime = record?.tokens?.expires_in
  if (record?.receivedAt === undefined || lifetime === undefined) return null
  const end = new Date(record.receivedAt + lifetime * 1000)
  return Number.isFinite(end.valueOf()) ? end.toISOString() : null
}

const permitted = (url: URL) =>
  url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))

export const issuerOf = (record: Stored) => record.tokens?.issuer ?? record.client?.issuer

export const eligible = (row: UpstreamRow) =>
  row.enabled && row.kind === 'mcp' && row.auth === 'oauth' && permitted(new URL(row.url))

export const canRefresh = (record?: Stored) =>
  Boolean(record?.tokens?.refresh_token && record.client?.client_id && issuerOf(record))

export const enrolled = (monitor: Monitor | undefined, row: UpstreamRow, record?: Stored) =>
  Boolean(
    monitor &&
      monitor.upstream === row.id &&
      eligible(row) &&
      monitor.createdAt === row.createdAt &&
      row.url === monitor.url &&
      record?.tokens &&
      !record.state &&
      record.grant === monitor.grant &&
      record.client?.client_id === monitor.clientId &&
      issuerOf(record) === monitor.issuer &&
      (!record.tokens.scope || scopes(record.tokens.scope) === monitor.scope),
  )

export const conflict = () =>
  new ProblemError('conflict', {
    detail: 'The connection or enrollment changed. Check the upstream and enroll the current grant again.',
  })
const consent = () =>
  new ProblemError('forbidden', {
    detail: 'The issuer requires approval. Ask the owner to reconnect this upstream and enroll it again.',
  })
const unavailable = () =>
  new ProblemError('upstream', {
    detail: 'Could not verify the OAuth connection. Check credential health before retrying.',
  })

/** Grant exchanges may only reach the issuer already bound to this client. */
const exchange = async (services: Services, monitor: Monitor, stored: Stored) => {
  const { client, tokens } = stored
  if (!monitor.issuer || !client || !tokens?.refresh_token) throw consent()
  const issuer = new URL(monitor.issuer)
  if (!permitted(issuer) || (client.issuer && new URL(client.issuer).href !== issuer.href)) throw conflict()
  const signal = AbortSignal.timeout(20_000)
  const resourceOrigin = new URL(monitor.url).origin
  const fetchFn: FetchLike = async (input, init) => {
    const url = new URL(input)
    if (url.origin !== issuer.origin && (url.origin !== resourceOrigin || (init?.method ?? 'GET') !== 'GET'))
      throw conflict()
    const response = await fetch(input, { ...init, redirect: 'error', signal })
    if (init?.method === 'POST' && response.ok) {
      // The SDK treats an empty scope as omitted. Refuse an explicit change even then.
      const { scope } = (await response.clone().json()) as { scope?: unknown }
      if (scope !== undefined && (typeof scope !== 'string' || scopes(scope) !== monitor.scope)) throw consent()
    }
    return response
  }
  try {
    const { authorizationServerMetadata: metadata, resourceMetadata } = await discoverOAuthServerInfo(monitor.url, {
      fetchFn,
    })
    if (
      !metadata ||
      new URL(metadata.issuer).href !== issuer.href ||
      new URL(metadata.token_endpoint).origin !== issuer.origin
    )
      throw conflict()
    const resource = await selectResourceURL(monitor.url, services.oauthProviderFor(monitor.upstream), resourceMetadata)
    if ((await services.vault.get<Monitor>(MONITOR))?.hash !== monitor.hash) throw conflict()
    const active = await services.upstreams.get(monitor.upstream)
    if (!active || !enrolled(monitor, active, stored)) throw conflict()
    const result = await refreshAuthorization(issuer, {
      metadata,
      clientInformation: client,
      refreshToken: tokens.refresh_token,
      fetchFn,
      ...(monitor.scope ? { scope: monitor.scope } : {}),
      ...(resource ? { resource: resourceMetadata?.resource ?? resource } : {}),
    })
    if (!result.access_token || scopes(result.scope) !== monitor.scope || result.token_type.toLowerCase() !== 'bearer')
      throw consent()
    return { ...result, issuer: monitor.issuer }
  } catch (error) {
    if (error instanceof ProblemError) throw error
    if (
      error instanceof Error &&
      'code' in error &&
      ['invalid_grant', 'invalid_client', 'invalid_scope', 'unauthorized_client', 'access_denied'].includes(
        String(error.code),
      )
    )
      throw consent()
    throw unavailable()
  }
}

export const createRefresh = (services: Services) => {
  const busy = new Set<string>()
  return async (id: string, monitor: Monitor) => {
    if (busy.has(id) || monitor.upstream !== id) throw conflict()
    busy.add(id)
    try {
      const { vault, upstreams, adapters, watcher } = services
      const row = await upstreams.get(id)
      const saved = await vault.snapshot<Stored>(connectionSecretOf(id))
      if (!row || !saved || !enrolled(monitor, row, saved.value)) throw conflict()
      const current = saved.value
      const retryAt = (current.refreshedAt ?? 0) + 86_400_000
      if (retryAt > Date.now())
        throw new ProblemError('too_many_requests', {
          detail: 'This grant was already refreshed within the past day.',
          headers: { 'retry-after': String(Math.ceil((retryAt - Date.now()) / 1000)) },
        })
      const tokens = await exchange(services, monitor, current)
      const receivedAt = Date.now()
      const next = { ...current, tokens, receivedAt, refreshedAt: receivedAt }
      // A rotating issuer may have retired the previous refresh token already.
      if (!(await saved.replace(next, upstreams.sameConnection(id, row.url, 'oauth')))) throw conflict()
      try {
        await adapters.forget(id)
        const probe = await adapters.prepareBearer(
          { ...endpointOf(row), auth: 'bearer' },
          { value: tokens.access_token },
        )
        await probe.discard()
        await watcher.restart(id)
      } catch {
        throw unavailable()
      }
      return expiry(next)
    } finally {
      busy.delete(id)
    }
  }
}
