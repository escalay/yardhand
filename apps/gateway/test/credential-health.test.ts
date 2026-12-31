import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import { connectionSecretOf, type Stored } from '../src/features/connections/provider.js'
import { hashApiKey, testDb } from '../src/kit/index.js'
import { approveSignIn } from '../src/kit/testing/index.js'
import { startOAuthUpstream } from './fixtures/oauth-upstream.js'

const OWNER = 'owner-fixture'
const admin = '/api/system/credential-monitor'
const health = '/api/credential-health'
const reportPath = `${health}/report`
const refresh = `${health}/registry/refresh`
const secret = connectionSecretOf('registry')
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const close of cleanup.splice(0)) await close()
})

const fixture = async () => {
  const server = await startOAuthUpstream()
  const app = await createApp({
    db: await testDb(),
    env: { API_KEYS: `owner:${hashApiKey(OWNER)}`, GATEWAY_MASTER_KEY: randomBytes(32).toString('base64') },
  })
  cleanup.push(async () => {
    await app.services.adapters.forget('registry')
    await server.close()
  })
  const request = async (
    key: string,
    path: string,
    method = 'GET',
    body?: unknown,
    headers?: Record<string, string>,
  ) => {
    const result = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: result.status, headers: result.headers, json: (await result.json().catch(() => null)) as any }
  }
  await request(OWNER, '/api/upstreams', 'POST', { id: 'registry', url: server.url, auth: { type: 'oauth' } })
  const { json: start } = await request(OWNER, '/api/upstreams/registry/connect?via=loopback', 'POST')
  const approved = await approveSignIn(server, new URL(start.authorizeUrl).searchParams, {
    headers: { 'x-test-owner': 'owner@example.com' },
  })
  const result = await request(OWNER, '/api/upstreams/registry/connect/complete', 'POST', {
    url: approved.headers.get('location'),
  })
  expect(result.status).toBe(200)
  const read = async () => {
    const stored = await app.services.vault.get<Stored>(secret)
    if (!stored) throw new Error('Expected the authorized fixture')
    return stored
  }
  const old = await read()
  expect(old.tokens?.issuer).toBe(new URL(server.url).origin)
  expect(old.tokens?.refresh_token).toBeTruthy()
  const enroll = async (scope = old.tokens?.scope) => {
    const issued = await request(OWNER, admin, 'POST', { upstream: 'registry', scope })
    expect(issued.status).toBe(200)
    expect(issued.headers.get('cache-control')).toContain('no-store')
    return issued.json.token as string
  }
  const token = await enroll()
  return { request, read, old, enroll, token, app }
}

const intercept = (change: (response: Response) => Promise<Response>) => {
  const real = globalThis.fetch
  let exchanges = 0
  vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit = {}) => {
    if (init.method === 'POST' && String(init.body).includes('grant_type=refresh_token')) {
      exchanges++
      return change(await real(input, init))
    }
    return real(input, init)
  })
  return () => exchanges
}

const when = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()
const observation = {
  id: 'registry',
  probe: 'ok',
  grantExpiresAt: null,
  source: null,
  renewedAt: null,
  alerts: [],
}

describe('Scheduled credential reports', () => {
  it('publishes a bounded observation and preserves the latest known renewal without changing live health', async () => {
    const { token, request } = await fixture()
    const read = () => request(OWNER, reportPath)
    const before = await request(OWNER, health)
    expect((await read()).json.report).toBeNull()
    const renewedAt = when(-120_000)
    const row = {
      ...observation,
      renewedAt,
      probe: 'failed',
      alerts: ['identity'],
      source: 'UI8',
      grantExpiresAt: when(60_000),
    }
    const first = { observedAt: when(-60_000), rows: [row] }
    const result = await request(token, reportPath, 'POST', first)
    expect(result.status).toBe(200)
    expect(result.json.accepted).toBe(true)
    expect(result.headers.get('cache-control')).toContain('no-store')
    const snapshot = await read()
    expect(snapshot.headers.get('cache-control')).toContain('no-store')
    expect(snapshot.json.report).toEqual(first)
    expect((await request(OWNER, health)).json).toEqual(before.json)
    const next = { observedAt: when().replace('Z', '123Z'), rows: [observation] }
    expect((await request(token, reportPath, 'POST', next)).status).toBe(200)
    expect((await read()).json.report).toEqual({ ...next, rows: [{ ...observation, renewedAt }] })
    for (const observedAt of [next.observedAt, when(-10_000), when(-31 * 60_000), when(3 * 60_000)]) {
      const stale = await request(token, reportPath, 'POST', { ...first, observedAt })
      expect(stale.status).toBe(409)
      expect(stale.json.reason).toBe('stale_report')
    }
    expect((await read()).json.report.observedAt).toBe(next.observedAt)
  })

  it('gives only the current monitor write access and only the owner read access, outside packs', async () => {
    const { request, token, enroll, app } = await fixture()
    const body = { observedAt: when(), rows: [observation] }
    const client = (await request(OWNER, '/api/clients', 'POST', { name: 'tester', scope: 'write', upstreams: 'all' }))
      .json.key
    for (const key of [OWNER, client]) expect((await request(key, reportPath, 'POST', body)).status).toBe(403)
    for (const key of [token, client]) expect((await request(key, reportPath)).status).toBe(403)
    expect((await request(token, `/p/other${reportPath}`, 'POST', body)).status).toBe(401)
    expect((await request(token, reportPath, 'POST', body, { 'x-gateway-pack': 'other' })).status).not.toBe(200)
    expect((await request(token, reportPath, 'POST', body)).status).toBe(200)
    const next = await enroll()
    expect((await request(OWNER, reportPath)).json.report).toBeNull()
    expect((await request(token, reportPath, 'POST', body)).status).toBe(401)
    await app.services.upstreams.update('registry', { url: 'https://new.example/mcp' })
    const changed = await request(next, reportPath, 'POST', body)
    expect(changed.status).toBe(409)
    expect(changed.json.reason).toBe('monitor_changed')
    await request(OWNER, admin, 'DELETE')
    expect((await request(next, reportPath, 'POST', body)).status).toBe(401)
  })

  it('rejects free text, unknown fields, duplicates, unpaired dates and non-UTC timestamps', async () => {
    const { token, request } = await fixture()
    const base = { observedAt: when(), rows: [observation] }
    const malformed = [
      { privateDetail: 'hidden' },
      { alerts: ['privateDetail'] },
      { probe: 'privateDetail' },
      { source: 'privateDetail' },
      { alerts: ['catalog', 'catalog'] },
      { grantExpiresAt: when() },
      { source: 'operator' },
      { renewedAt: when(10_000) },
      { renewedAt: when().replace('Z', '+03:00') },
      { id: 'privateDetail@invalid.test' },
    ]
    for (const body of [
      { ...base, privateDetail: 'hidden' },
      { ...base, rows: [observation, observation] },
      ...malformed.map((fields) => ({ ...base, rows: [{ ...observation, ...fields }] })),
    ]) {
      const result = await request(token, reportPath, 'POST', body)
      expect(result.status).toBe(400)
      expect(JSON.stringify(result.json)).not.toContain('privateDetail')
    }
    expect((await request(OWNER, reportPath)).json.report).toBeNull()
  })

  it('allows missing IDs only with a previous observation and availability alert', async () => {
    const { app, token, request } = await fixture()
    const extra = { ...observation, id: 'paused', probe: null }
    await app.services.upstreams.create({
      id: extra.id,
      url: 'https://disabled.example',
      kind: 'mcp',
      auth: 'bearer',
      authHeader: null,
      trust: 'review',
      enabled: false,
      config: null,
      title: 'Paused',
    })
    const post = (rows: unknown[], after: number) =>
      request(token, reportPath, 'POST', { rows, observedAt: when(after) })
    expect((await post([observation], -30_000)).status).toBe(400)
    expect((await post([observation, extra], -25_000)).status).toBe(200)
    await app.services.upstreams.remove(extra.id)
    expect((await post([observation, extra], -20_000)).status).toBe(409)
    const missing = { ...extra, alerts: ['availability'] }
    const unknown = await post([observation, { ...missing, id: 'unknown' }], -20_000)
    expect(unknown.status).toBe(409)
    expect(unknown.json.reason).toBe('unknown_upstream')
    for (const time of [-10_000, 0]) expect((await post([observation, missing], time)).status).toBe(200)
    expect((await request(OWNER, reportPath)).json.report.rows).toEqual([observation, missing])
  })
})

describe('Credential health', () => {
  it('audits all connections and refreshes the enrolled grant once without exposing OAuth values', async () => {
    const { app, request, read, old, token } = await fixture()
    await app.services.upstreams.create({
      id: 'paused',
      url: 'https://disabled.example',
      kind: 'mcp',
      auth: 'bearer',
      authHeader: null,
      trust: 'review',
      enabled: false,
      config: null,
      title: 'Paused',
    })
    const report = await request(token, health)
    expect(report.status).toBe(200)
    expect(report.headers.get('cache-control')).toContain('no-store')
    expect(report.json.upstreams).toMatchObject([
      { id: 'paused', enabled: false, configured: null, expiresAt: null, enrolled: false },
      {
        id: 'registry',
        enabled: true,
        configured: true,
        auth: 'oauth',
        refreshable: true,
        enrolled: true,
        expiresAt: expect.any(String),
      },
    ])
    const done = await request(token, refresh, 'POST', {})
    expect(done.status, JSON.stringify(done.json)).toBe(200)
    expect(done.json.refreshed).toBe(true)
    const next = await read()
    expect(next.tokens?.access_token !== old.tokens?.access_token).toBe(true)
    expect(next.tokens?.refresh_token !== old.tokens?.refresh_token).toBe(true)
    expect(next.tokens?.scope).toBe(old.tokens?.scope)
    expect(next.tokens?.issuer).toBe(old.tokens?.issuer)
    for (const value of [
      old.tokens?.access_token,
      old.tokens?.refresh_token,
      next.tokens?.access_token,
      next.tokens?.refresh_token,
      token,
      'owner@example.com',
      'disabled.example',
    ])
      expect(Boolean(value) && !JSON.stringify([report.json, done.json]).includes(String(value))).toBe(true)
    const call = await request(OWNER, '/api/calls', 'POST', { tool: 'registry.ping', arguments: {} })
    expect(call.json.result.structuredContent.pong).toBe(true)
    expect((await request(OWNER, refresh, 'POST')).status).toBe(429)
  })
  it('keeps monitor access separate from clients, packs, enrollment and calls', async () => {
    const { request, enroll, token } = await fixture()
    const client = (await request(OWNER, '/api/clients', 'POST', { name: 'tester', scope: 'write', upstreams: 'all' }))
      .json.key
    for (const path of [health, refresh, admin])
      expect(
        (
          await request(
            client,
            path,
            path === health ? 'GET' : 'POST',
            path === health ? undefined : { upstream: 'registry' },
          )
        ).status,
      ).toBe(403)
    expect((await request(token, '/api/upstreams')).status).toBe(401)
    expect((await request(token, admin, 'DELETE')).status).toBe(401)
    expect((await request(token, '/api/calls', 'POST', { tool: 'registry.ping' })).status).toBe(401)
    expect((await request(token, health, 'GET', undefined, { 'x-gateway-pack': 'desk' })).status).not.toBe(200)
    expect((await request(token, `/p/desk${health}`)).status).not.toBe(200)
    expect((await request(token, `${health}/other/refresh`, 'POST')).status).toBe(409)
    const later = await enroll()
    expect((await request(token, health)).status).toBe(401)
    expect((await request(OWNER, admin, 'DELETE')).status).toBe(204)
    expect((await request(later, health)).status).toBe(401)
    expect((await request(OWNER, health)).json.upstreams[0].enrolled).toBe(false)
  })
  it('reports legacy expiry as unknown, retaining the requested scope when the provider omits it', async () => {
    const { app, request, read, old, token } = await fixture()
    await app.services.vault.put(secret, { ...old, receivedAt: undefined })
    expect((await request(token, health)).json.upstreams[0].expiresAt).toBeNull()
    intercept(async (response) => {
      const data = await response.json()
      delete data.scope
      return Response.json(data)
    })
    expect((await request(token, refresh, 'POST')).status).toBe(200)
    expect((await read()).tokens?.scope?.split(' ').sort()).toEqual(old.tokens?.scope?.split(' ').sort())
  })
  it.each(['invalid_grant', 'broader', 'empty'])('rejects %s and leaves the sealed grant intact', async (variant) => {
    const { request, read, old, token } = await fixture()
    const exchanges = intercept(async (response) =>
      variant === 'invalid_grant'
        ? Response.json({ error: 'invalid_grant', error_description: 'private issuer detail' }, { status: 400 })
        : Response.json({ ...(await response.json()), scope: variant === 'broader' ? 'read write admin extra' : '' }),
    )
    const result = await request(token, refresh, 'POST')
    expect(result.status).toBe(403)
    expect(JSON.stringify(result.json)).not.toContain('private issuer detail')
    expect(exchanges()).toBe(1)
    expect((await read()).tokens?.access_token === old.tokens?.access_token).toBe(true)
  })
  it('does not contact the issuer for an unrefreshable grant or start another sign-in', async () => {
    const { app, request, old, token } = await fixture()
    await app.services.vault.put(secret, { ...old, tokens: { ...old.tokens, refresh_token: undefined } })
    const intercepted = vi.fn()
    vi.stubGlobal('fetch', intercepted)
    expect((await request(token, health)).json.upstreams[0].refreshable).toBe(false)
    expect((await request(token, refresh, 'POST')).status).toBe(403)
    expect(intercepted).not.toHaveBeenCalled()
  })
  it('keeps the renewed grant if verification is unavailable after the issuer rotated its token', async () => {
    const { app, request, read, old, token } = await fixture()
    vi.spyOn(app.services.adapters, 'prepareBearer').mockRejectedValueOnce(new Error('private probe detail'))
    const result = await request(token, refresh, 'POST')
    expect(result.status).toBe(503)
    expect(JSON.stringify(result.json)).not.toContain('private probe detail')
    expect((await read()).tokens?.refresh_token !== old.tokens?.refresh_token).toBe(true)
    expect((await request(token, refresh, 'POST')).status).toBe(429)
  })
  it('rejects overlapping refreshes and refuses to publish across an owner change', async () => {
    const { app, request, token, old, read } = await fixture()
    let start!: () => void
    let finish!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    const release = new Promise<void>((resolve) => {
      finish = resolve
    })
    const exchanges = intercept(async (response) => {
      start()
      await release
      return response
    })
    const first = request(token, refresh, 'POST')
    await started
    expect((await request(token, refresh, 'POST')).status).toBe(409)
    await app.services.upstreams.update('registry', { url: 'https://other.example/mcp' })
    finish()
    expect((await first).status).toBe(409)
    expect(exchanges()).toBe(1)
    expect((await read()).tokens?.access_token === old.tokens?.access_token).toBe(true)
    expect((await request(token, health)).json.upstreams[0].enrolled).toBe(false)
    expect((await request(token, refresh, 'POST')).status).toBe(409)
  })
})
