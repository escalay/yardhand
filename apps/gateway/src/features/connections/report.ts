/** The latest scheduled observation belongs to the current enrollment and leaves live health untouched. */
import { createRoute, z } from '@hono/zod-openapi'
import { HAL_JSON, LinksSchema, ProblemError, problemResponses } from '../../kit/index.js'
import type { Services } from '../../services.js'
import { connectionSecretOf, type Stored } from './provider.js'
import { enrolled, MONITOR, type Monitor } from './refresh.js'

export const REPORT = '/api/credential-health/report'
const utc = z.iso.datetime().regex(/T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/)
const alert = z.enum(['catalog', 'sync', 'configuration', 'identity', 'renewal', 'expiry', 'availability', 'date'])
const row = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
    probe: z.enum(['ok', 'failed']).nullable(),
    grantExpiresAt: utc.nullable(),
    source: z.enum(['UI8', 'Reader log', 'operator']).nullable(),
    renewedAt: utc.nullable(),
    alerts: z.array(alert).max(alert.options.length),
  })
  .openapi('CredentialReportRow', {
    description: 'An upstream observation from the monitor. Unobserved values are null.',
  })
const report = z.strictObject({ observedAt: utc, rows: z.array(row).min(1).max(2000) }).openapi('CredentialReport', {
  description: 'A single scheduled observation in UTC, including disabled connections.',
})
export type CredentialReport = z.infer<typeof report>

export const readReport = createRoute({
  method: 'get',
  path: REPORT,
  operationId: 'getCredentialReport',
  tags: ['Connections'],
  summary: 'Read the last scheduled credential check',
  description: 'Owner only. Report data comes from the current monitor. A new enrollment starts without a report.',
  responses: {
    200: {
      content: {
        [HAL_JSON]: {
          schema: z
            .object({ report: z.union([report, z.null()]), _links: LinksSchema })
            .openapi('CredentialReportSnapshot', {
              description: 'The last accepted check, or null until one arrives.',
            }),
        },
      },
      description: 'Scheduled credential health.',
    },
    ...problemResponses(401, 403),
  },
})

export const postReport = createRoute({
  method: 'post',
  path: REPORT,
  operationId: 'publishCredentialReport',
  tags: ['Connections'],
  summary: 'Record a scheduled credential check',
  description:
    'Monitor token only. Include every configured upstream once. An availability alert can also name an upstream from the previous report. New reports replace older observations without changing gateway authentication or status.',
  request: { body: { required: true, content: { 'application/json': { schema: report } } } },
  responses: {
    200: {
      content: {
        [HAL_JSON]: {
          schema: z
            .object({ accepted: z.literal(true), _links: LinksSchema })
            .openapi('CredentialReportAccepted', { description: 'The gateway saved the observation.' }),
        },
      },
      description: 'Report accepted.',
    },
    ...problemResponses(400, 401, 403, 409, 429),
  },
})

export const invalidReport = () =>
  new ProblemError('bad_request', {
    detail: 'Check the upstream IDs, UTC times, probe results and alert codes. Send only the documented fields.',
  })
const changed = () =>
  new ProblemError('conflict', {
    detail: 'The monitor or its connection changed. Check enrollment and read the inventory again.',
    extensions: { reason: 'monitor_changed' },
  })

export const saveReport = async ({ vault, upstreams }: Services, monitor: Monitor, input: CredentialReport) => {
  const saved = await vault.snapshot<Monitor>(MONITOR)
  if (!saved || saved.value.hash !== monitor.hash) throw changed()
  const previous = saved.value.report
  const now = Date.now()
  const observed = Date.parse(input.observedAt)
  if (
    observed < now - 30 * 60_000 ||
    observed > now + 2 * 60_000 ||
    (previous && observed <= Date.parse(previous.observedAt))
  )
    throw new ProblemError('conflict', {
      detail: 'Send a fresh observation newer than the last accepted report.',
      extensions: { reason: 'stale_report' },
    })

  const current = new Map((await upstreams.list()).map((r) => [r.id, r]))
  const target = current.get(monitor.upstream)
  const connection = await vault.get<Stored>(connectionSecretOf(monitor.upstream))
  if (!target || !enrolled(monitor, target, connection)) throw changed()
  const prior = new Map(previous?.rows.map((r) => [r.id, r]))
  const seen = new Set<string>()
  const rows = input.rows.map((r) => {
    if (
      seen.has(r.id) ||
      new Set(r.alerts).size !== r.alerts.length ||
      (r.source === null) !== (r.grantExpiresAt === null) ||
      (r.renewedAt !== null && Date.parse(r.renewedAt) > observed)
    )
      throw invalidReport()
    seen.add(r.id)
    const last = prior.get(r.id)
    if (!current.has(r.id) && (!last || !r.alerts.includes('availability')))
      throw new ProblemError('conflict', {
        detail: 'Include only known upstreams or previously reported missing connections.',
        extensions: { reason: 'unknown_upstream' },
      })
    if (last?.renewedAt && (!r.renewedAt || Date.parse(last.renewedAt) > Date.parse(r.renewedAt)))
      return { ...r, renewedAt: last.renewedAt }
    return r
  })
  for (const id of current.keys()) if (!seen.has(id)) throw invalidReport()
  const next = { ...saved.value, report: { observedAt: input.observedAt, rows } }
  if (!(await saved.replace(next, upstreams.sameConnection(target.id, target.url, 'oauth')))) throw changed()
}
