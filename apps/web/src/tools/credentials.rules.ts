import type { Schemas } from '@/api/client'

type Connection = Schemas['CredentialHealth']['upstreams'][number]
type Report = Schemas['CredentialReport']
type Observation = Schemas['CredentialReportRow']

const hour = 3_600_000
const day = 24 * hour
const alertLabels = {
  catalog: 'Catalog unavailable',
  sync: 'Sync overdue',
  configuration: 'Credential missing',
  identity: 'Identity check failed',
  renewal: 'Renewal needs review',
  expiry: 'Check expiry',
  availability: 'Availability changed',
  date: 'Expiry date lost',
} as const

export const staleReport = (observedAt: string, now: number) => now - Date.parse(observedAt) > 36 * hour

const assess = (
  connection: Connection | undefined,
  report: Report | null,
  observation: Observation | undefined,
  now: number,
) => {
  const disabled = connection?.enabled === false
  const access = connection?.auth === 'oauth' ? connection.expiresAt : null
  const grant = observation?.grantExpiresAt
  // The SDK can refresh an expired access token on the next call without extending the grant.
  const renewable = connection?.auth === 'oauth' && connection.refreshable
  const verified = renewable && observation?.probe === 'ok' && report && !staleReport(report.observedAt, now)
  const earliest = Math.min(!renewable && access ? Date.parse(access) : Infinity, grant ? Date.parse(grant) : Infinity)
  const unknown = Boolean(connection?.enabled) && !Number.isFinite(earliest)
  const alerts = new Set<string>()
  if (disabled && observation?.alerts.includes('availability')) alerts.add('Switched off since last check')
  if (!connection) alerts.add('Missing from gateway')
  if (connection?.enabled) {
    if (connection.configured === false) alerts.add(alertLabels.configuration)
    if (connection.status !== 'live') alerts.add(alertLabels.catalog)
    else if (!verified && (!connection.syncedAt || now - Date.parse(connection.syncedAt) > 6 * hour))
      alerts.add(alertLabels.sync)
    if (report && !observation) alerts.add('Missing from report')
    if (observation?.probe === 'failed') alerts.add(alertLabels.identity)
    if (connection.enrolled && !connection.refreshable) alerts.add(alertLabels.renewal)
  }
  if (!disabled) {
    if (earliest <= now) alerts.add(renewable ? 'Grant expired' : 'Expired')
    else if (earliest <= now + 30 * day)
      alerts.add(`${renewable ? 'Grant expires' : 'Expires'} in ${Math.ceil((earliest - now) / day)}d`)
    for (const code of observation?.alerts ?? []) {
      if (code === 'expiry' && (renewable || earliest <= now + 30 * day)) continue
      if (code === 'sync' && verified) continue
      alerts.add(alertLabels[code])
    }
  }
  return { connection, observation, alerts: [...alerts], disabled, unknown, earliest, access, grant }
}

/** Live connections take precedence. Keep report-only entries visible until the next report. */
export const credentialRows = (connections: Connection[], report: Report | null, now: number) => {
  const byId = new Map(connections.map((row) => [row.id, row]))
  const observed = new Map(report?.rows.map((row) => [row.id, row]))
  const ids = new Set([...byId.keys(), ...observed.keys()])
  return [...ids]
    .map((id) => ({ id, ...assess(byId.get(id), report, observed.get(id), now) }))
    .sort(
      (a, b) =>
        Number(a.disabled) - Number(b.disabled) ||
        Number(!a.alerts.length) - Number(!b.alerts.length) ||
        a.earliest - b.earliest ||
        a.id.localeCompare(b.id),
    )
}

export type CredentialRow = ReturnType<typeof credentialRows>[number]

export const renewalOf = ({ connection, observation }: CredentialRow) => {
  if (!connection?.enabled) return '—'
  if (connection.auth === 'oauth') {
    if (!connection.enrolled) return 'Not enrolled'
    return connection.refreshable ? 'Access auto-refresh' : 'Approval needed'
  }
  return observation?.source === 'Reader log' ? 'Reader job' : 'Unverified'
}

export const expiryFilters = [
  { label: 'All', short: 'All', matches: (_row: CredentialRow) => true },
  { label: 'Needs attention', short: 'Attention', matches: (row: CredentialRow) => row.alerts.length > 0 },
  { label: 'Unknown expiry', short: 'Unknown', matches: (row: CredentialRow) => row.unknown },
  { label: 'Off', short: 'Off', matches: (row: CredentialRow) => row.disabled },
] as const
