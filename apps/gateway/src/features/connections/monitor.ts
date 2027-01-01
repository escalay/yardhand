import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import {
  type AccessOptions,
  authenticate,
  HAL_JSON,
  hashApiKey,
  LinksSchema,
  linksOf,
  mintApiKey,
  originOf,
  ProblemError,
  problemResponses,
  showOnce,
} from '../../kit/index.js'
import type { Services } from '../../services.js'
import { callerOf, requireOwner } from '../clients/principals.js'
import type { Vault } from '../vault/repo.js'
import { connectionSecretOf, type Stored } from './provider.js'
import {
  canRefresh,
  conflict,
  createRefresh,
  eligible,
  enrolled,
  expiry,
  issuerOf,
  MONITOR,
  type Monitor,
  scopes,
} from './refresh.js'
import { invalidReport, postReport, REPORT, readReport, saveReport } from './report.js'

const ADMIN = '/api/system/credential-monitor'
const HEALTH = '/api/credential-health'
export const monitorPaths = [HEALTH, REPORT, `${HEALTH}/*/refresh`]

export const monitorAuth = (vault: Vault, keys: Map<string, string>, access?: AccessOptions) =>
  authenticate({
    realm: 'credential-monitor',
    keys,
    access,
    storedKeys: async (hash) => {
      const current = await vault.get<Monitor>(MONITOR)
      if (current?.hash === hash)
        return { name: 'client:credential-monitor', keyId: MONITOR, scopes: ['read', 'write'] }
    },
  })

const authorized = async (c: Context, vault: Vault) => {
  c.header('cache-control', 'private, no-store')
  const caller = callerOf(c)
  const monitor = await vault.get<Monitor>(MONITOR)
  if (caller?.kind === 'key' && caller.keyId === MONITOR) {
    const key = /^Bearer (monitor_[\w-]{32})$/i.exec(c.req.header('authorization') ?? '')?.[1]
    if (!key || caller.pack || monitor?.hash !== hashApiKey(key))
      throw new ProblemError('unauthorized', {
        detail: 'Use the current monitor token at the gateway root.',
      })
  } else requireOwner(c)
  return monitor
}

const healthRow = z.object({
  id: z.string(),
  enabled: z.boolean(),
  status: z.enum(['new', 'live', 'failing']),
  auth: z.enum(['none', 'header', 'bearer', 'basic', 'oauth']),
  syncedAt: z.iso.datetime().nullable(),
  configured: z.boolean().nullable().openapi({
    description: 'A credential is present. Null for disabled connections and those without gateway credentials.',
  }),
  expiresAt: z.iso
    .datetime()
    .nullable()
    .openapi({ description: 'Known OAuth access expiry in UTC. Null means unknown.' }),
  refreshable: z
    .boolean()
    .openapi({ description: 'The connection has a stored refresh token, client registration and issuer.' }),
  enrolled: z.boolean().openapi({ description: 'The owner enrolled this connection and its grant still matches.' }),
})
const ok = (schema: z.ZodType, description: string) => ({ content: { [HAL_JSON]: { schema } }, description })
const tags = ['Connections']
const enroll = createRoute({
  method: 'post',
  path: ADMIN,
  operationId: 'enrollCredentialMonitor',
  tags,
  summary: 'Issue a credential monitor token',
  description:
    'Owner only. Replaces the previous monitor and its report. Its bearer token reads credential health, submits scheduled observations and refreshes access for one OAuth connection. The token is shown once.',
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z
            .strictObject({
              upstream: z.string().min(1).max(40),
              scope: z
                .string()
                .trim()
                .min(1)
                .max(512)
                .optional()
                .openapi({ description: 'Expected space-separated scope. Must match any recorded scope.' }),
            })
            .openapi('CredentialMonitorInput', { description: 'The connection to authorize.' }),
        },
      },
    },
  },
  responses: {
    200: ok(
      z
        .object({ token: z.string(), _links: LinksSchema })
        .openapi('CredentialMonitor', { description: 'One monitor token.' }),
      'Monitor issued.',
    ),
    ...problemResponses(400, 401, 403, 409),
  },
})
const revoke = createRoute({
  method: 'delete',
  path: ADMIN,
  operationId: 'revokeCredentialMonitor',
  tags,
  summary: 'Revoke the credential monitor',
  description: 'Owner only. Removes the monitor token without disconnecting an upstream.',
  responses: { 204: { description: 'Monitor revoked.' }, ...problemResponses(401, 403) },
})
const inventory = createRoute({
  method: 'get',
  path: HEALTH,
  operationId: 'credentialHealth',
  tags,
  summary: 'Check upstream credential health',
  description:
    'Lists every upstream by ID, including disabled ones. For the owner or the credential monitor. Does not contact providers.',
  responses: {
    200: ok(
      z
        .object({ upstreams: z.array(healthRow), _links: LinksSchema })
        .openapi('CredentialHealth', { description: 'Gateway observations. No credentials or provider responses.' }),
      'Credential health.',
    ),
    ...problemResponses(401, 403),
  },
})
const renew = createRoute({
  method: 'post',
  path: `${HEALTH}/{id}/refresh`,
  operationId: 'refreshUpstreamGrant',
  tags,
  summary: 'Refresh the enrolled OAuth access token',
  description:
    'The owner or credential monitor can refresh access once per day. Check the provider separately for grant expiry. Requires an existing refresh token. Never starts an interactive sign-in.',
  request: {
    params: z.object({ id: z.string().min(1).max(40).openapi({ description: 'The enrolled upstream ID.' }) }),
  },
  responses: {
    200: ok(
      z
        .object({ refreshed: z.literal(true), expiresAt: z.iso.datetime().nullable(), _links: LinksSchema })
        .openapi('RefreshedGrant', { description: 'The refresh result and the new access token expiry, when known.' }),
      'Access token refreshed.',
    ),
    ...problemResponses(400, 401, 403, 409, 429, 503),
  },
})

export const registerMonitor = (app: OpenAPIHono, services: Services) => {
  const { vault, upstreams } = services
  const refresh = createRefresh(services)
  app.openapi(enroll, async (c) => {
    requireOwner(c)
    const { upstream, scope } = c.req.valid('json')
    const row = await upstreams.get(upstream)
    if (!row || !eligible(row)) throw conflict()
    const saved = await vault.get<Stored>(connectionSecretOf(upstream))
    if (!saved?.tokens?.access_token || !saved.client?.client_id || saved.state) throw conflict()
    const granted = scopes(saved.tokens.scope)
    if (scope && granted && scopes(scope) !== granted) throw conflict()
    const { key, hash } = mintApiKey('monitor')
    await vault.put(MONITOR, {
      hash,
      upstream,
      url: row.url,
      createdAt: row.createdAt,
      clientId: saved.client.client_id,
      issuer: issuerOf(saved),
      grant: saved.grant,
      scope: granted || scopes(scope),
    } satisfies Monitor)
    showOnce(c, 'The monitor was issued. Enroll it again if you lost its token.')
    c.header('cache-control', 'private, no-store')
    return c.json({ token: key, _links: linksOf(originOf(c), { self: ADMIN }) }, 200)
  })
  app.openapi(revoke, async (c) => {
    requireOwner(c)
    await vault.remove(MONITOR)
    return c.body(null, 204)
  })
  app.openapi(readReport, async (c) => {
    requireOwner(c)
    c.header('cache-control', 'private, no-store')
    const report = (await vault.get<Monitor>(MONITOR))?.report ?? null
    return c.json({ report, _links: linksOf(originOf(c), { self: REPORT }) }, 200)
  })
  app.openapi(
    postReport,
    async (c) => {
      const caller = callerOf(c)
      if (caller?.kind !== 'key' || caller.keyId !== MONITOR)
        throw new ProblemError('forbidden', { detail: 'Only the enrolled monitor can publish a report.' })
      const monitor = await authorized(c, vault)
      if (!monitor) throw conflict()
      await saveReport(services, monitor, c.req.valid('json'))
      return c.json({ accepted: true as const, _links: linksOf(originOf(c), { self: REPORT }) }, 200)
    },
    (result) => {
      if (!result.success) throw invalidReport()
    },
  )
  app.openapi(inventory, async (c) => {
    const monitor = await authorized(c, vault)
    const rows = await Promise.all(
      (await upstreams.list()).map(async (row) => {
        const { id, auth, status, enabled, syncedAt } = row
        const saved = enabled && auth === 'oauth' ? await vault.get<Stored>(connectionSecretOf(id)) : undefined
        const configured =
          !enabled || auth === 'none'
            ? null
            : auth === 'oauth'
              ? Boolean(saved?.tokens?.access_token)
              : Boolean((await services.credentialOf(id))?.value)
        return {
          id,
          enabled,
          status,
          auth,
          syncedAt,
          configured,
          expiresAt: expiry(saved),
          refreshable: canRefresh(saved),
          enrolled: enrolled(monitor, row, saved),
        }
      }),
    )
    return c.json({ upstreams: rows, _links: linksOf(originOf(c), { self: HEALTH }) }, 200)
  })
  app.openapi(renew, async (c) => {
    const monitor = await authorized(c, vault)
    if (!monitor) throw conflict()
    const expiresAt = await refresh(c.req.valid('param').id, monitor)
    return c.json({ refreshed: true as const, expiresAt, _links: linksOf(originOf(c), { self: HEALTH }) }, 200)
  })
}
