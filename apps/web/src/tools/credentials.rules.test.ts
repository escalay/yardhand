import { describe, expect, it } from 'vitest'
import type { Schemas } from '@/api/client'
import { credentialRows, renewalOf, staleReport } from './credentials.rules'

const observedAt = '2027-03-01T00:00:00Z'
const now = Date.parse(observedAt)
const upstream: Schemas['CredentialHealth']['upstreams'][number] = {
  id: 'assets',
  enabled: true,
  status: 'live',
  auth: 'oauth',
  syncedAt: observedAt,
  configured: true,
  enrolled: true,
  refreshable: true,
  expiresAt: null,
}
const observation: Schemas['CredentialReportRow'] = {
  id: 'assets',
  probe: 'ok',
  grantExpiresAt: null,
  source: null,
  renewedAt: null,
  alerts: [],
}

describe('connection credentials', () => {
  it('keeps new availability warnings visible on disabled connections', () => {
    const rows = credentialRows(
      [{ ...upstream, enabled: false }],
      { observedAt, rows: [{ ...observation, alerts: ['availability'] }] },
      now,
    )
    expect(rows[0]?.alerts).toEqual(['Switched off since last check'])
  })
  it('keeps access and grant expiry separate and sorts the nearer deadline first', () => {
    const access = '2027-06-02T00:00:00Z'
    const grant = '2027-03-04T00:00:00Z'
    const rows = credentialRows(
      [
        { ...upstream, id: 'later', expiresAt: access },
        { ...upstream, expiresAt: access },
      ],
      {
        observedAt,
        rows: [
          { ...observation, id: 'later' },
          { ...observation, source: 'UI8', grantExpiresAt: grant, alerts: ['expiry'] },
        ],
      },
      now,
    )
    expect(rows[0]).toMatchObject({ id: 'assets', access, grant, alerts: ['Grant expires in 3d'] })
    expect(rows.map(renewalOf)).toEqual(['Access auto-refresh', 'Access auto-refresh'])
  })
  it.each(['2027-03-01T01:00:00Z', '2027-02-28T23:59:00Z'])(
    'uses the grant deadline when access expires at %s',
    (access) => {
      const grant = '2027-03-31T20:55:34.223Z'
      const rows = credentialRows(
        [{ ...upstream, expiresAt: access }],
        {
          observedAt,
          rows: [{ ...observation, source: 'UI8', grantExpiresAt: grant, alerts: ['expiry'] }],
        },
        now,
      )
      expect(rows[0]).toMatchObject({ access, grant, earliest: Date.parse(grant), unknown: false, alerts: [] })
    },
  )
  it('keeps an unknown grant unknown even with a renewable access deadline', () => {
    const active = { ...upstream, expiresAt: observedAt }
    expect(credentialRows([active], null, now)[0]).toMatchObject({ unknown: true, alerts: [] })
    expect(credentialRows([active], { observedAt, rows: [observation] }, now)[0]).toMatchObject({
      unknown: true,
      alerts: [],
    })
  })
  it('alerts on a provider grant expiring today or already expired', () => {
    const deadline = (grantExpiresAt: string) =>
      credentialRows(
        [upstream],
        {
          observedAt,
          rows: [{ ...observation, source: 'UI8', grantExpiresAt }],
        },
        now,
      )[0]?.alerts
    expect(deadline('2027-03-01T20:55:34Z')).toEqual(['Grant expires in 1d'])
    expect(deadline(observedAt)).toEqual(['Grant expired'])
  })
  it('retains explicit failures and waits for fresh identity evidence before dismissing stale sync', () => {
    const outdated = { ...upstream, expiresAt: observedAt, syncedAt: '2027-02-27T23:00:00Z' }
    const checked: Schemas['CredentialReportRow'] = { ...observation, alerts: ['sync'] }
    expect(credentialRows([outdated], { observedAt, rows: [checked] }, now)[0]?.alerts).toEqual([])
    expect(credentialRows([outdated], { observedAt: '2027-02-26T00:00:00Z', rows: [checked] }, now)[0]?.alerts).toEqual(
      ['Sync overdue'],
    )
    const rows = credentialRows(
      [{ ...outdated, configured: false }],
      { observedAt, rows: [{ ...observation, probe: 'failed', alerts: ['renewal', 'identity'] }] },
      now,
    )
    expect(rows[0]?.alerts).toEqual([
      'Credential missing',
      'Sync overdue',
      'Identity check failed',
      'Renewal needs review',
    ])
  })
  it('labels the Reader job without asking for manual renewal and never assumes a lifetime from catalog sync', () => {
    const rows = credentialRows(
      [{ ...upstream, auth: 'bearer', enrolled: false, refreshable: false }],
      { observedAt, rows: [{ ...observation, source: 'Reader log' }] },
      now,
    )
    expect(rows.map(renewalOf)).toEqual(['Reader job'])
    expect(rows[0]).toMatchObject({ unknown: true, alerts: [] })
  })
  it('distinguishes no report, missing observations, missing connections and disabled records', () => {
    expect(credentialRows([upstream], null, now)[0]?.alerts).toEqual([])
    const rows = credentialRows(
      [upstream, { ...upstream, id: 'paused', enabled: false }],
      {
        observedAt,
        rows: [
          { ...observation, id: 'removed' },
          { ...observation, id: 'paused', alerts: ['expiry'] },
        ],
      },
      now,
    )
    expect(rows.find((row) => row.id === 'removed')?.alerts).toContain('Missing from gateway')
    expect(rows.find((row) => row.id === 'assets')?.alerts).toContain('Missing from report')
    expect(rows.find((row) => row.id === 'paused')).toMatchObject({ alerts: [], unknown: false, disabled: true })
  })
  it('flags stale reports, missing renewal support, failed probes and expired credentials', () => {
    expect(staleReport(observedAt, now + 36 * 3600000)).toBe(false)
    expect(staleReport(observedAt, now + 36 * 3600000 + 1)).toBe(true)
    const rows = credentialRows(
      [{ ...upstream, refreshable: false, expiresAt: observedAt }],
      { observedAt, rows: [{ ...observation, probe: 'failed', alerts: ['identity'] }] },
      now,
    )
    expect(rows[0]?.alerts).toEqual(['Identity check failed', 'Renewal needs review', 'Expired'])
    expect(rows.map(renewalOf)).toEqual(['Approval needed'])
  })
})
