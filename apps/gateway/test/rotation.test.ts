import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { hashApiKey, testDb } from '../src/kit/index.js'
import { startUpstream } from './fixtures/upstream.js'

const OWNER = 'owner-key-in-fixture'
const enrollment = '/api/upstreams/desk/rotation'
const rotation = '/api/rotate-upstream/desk'
const pair = { expected: 'reader-first', replacement: 'reader-next' }
const reverse = { expected: pair.replacement, replacement: pair.expected }

const waitPoint = () => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

const fixture = async () => {
  const accepted = new Set([pair.expected, pair.replacement, 'reader-alternate'])
  const calls: string[] = []
  let pause: ((key: string, method: string) => Promise<void>) | undefined
  const upstream = await startUpstream({
    token: async (header, request) => {
      const key = header.slice(7)
      if (!accepted.has(key)) return false
      if (request.method === 'POST') {
        const { method } = (await request.clone().json()) as { method: string }
        if (method === 'tools/call') calls.push(key)
        await pause?.(key, method)
      }
      return true
    },
  })
  const app = await createApp({
    db: await testDb(),
    env: { API_KEYS: `owner:${hashApiKey(OWNER)}`, GATEWAY_MASTER_KEY: randomBytes(32).toString('base64') },
  })
  cleanup.push(async () => {
    await app.services.adapters.forget('desk')
    await upstream.close()
  })
  const send = async (
    path: string,
    key: string,
    body?: unknown,
    method = 'POST',
    headers: Record<string, string> = {},
  ) => {
    const response = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return {
      status: response.status,
      body: response.status === 204 ? null : ((await response.json()) as any),
      headers: response.headers,
    }
  }
  const added = await send('/api/upstreams', OWNER, {
    id: 'desk',
    url: upstream.url,
    auth: { type: 'bearer', value: pair.expected },
  })
  expect(added.body).toMatchObject({ status: 'live', toolCount: 2 })
  const enroll = async () => {
    const issued = await send(enrollment, OWNER)
    expect(issued.status).toBe(200)
    expect(issued.headers.get('cache-control')).toContain('no-store')
    return issued.body.token as string
  }
  const call = async () => {
    const result = await send('/api/calls', OWNER, { tool: 'desk.echo', arguments: { text: 'ready' } })
    expect(result.body).toMatchObject({ status: 'ok', result: { structuredContent: { echoed: 'ready' } } })
  }
  return {
    calls,
    call,
    accepted,
    send,
    enroll,
    app,
    delay: (block: typeof pause) => {
      pause = block
    },
  }
}

describe('MCP upstream bearer rotation', () => {
  it('switches new calls immediately, waits for current work, and can roll back', async () => {
    const { calls, call, send, enroll, app, delay, accepted } = await fixture()
    const token = await enroll()
    const entered = waitPoint()
    const finish = waitPoint()
    delay(async (key, method) => {
      if (key === pair.expected && method === 'tools/call') {
        entered.release()
        await finish.pending
      }
    })
    const inFlight = call()
    await entered.pending
    let done = false
    const swap = send(rotation, token, pair).then((response) => {
      done = true
      return response
    })
    try {
      await expect.poll(async () => (await app.services.credentialOf('desk'))?.value).toBe(pair.replacement)
      await call()
      expect(done).toBe(false)
      expect(calls).toEqual([pair.expected, pair.replacement])
      expect((await send(rotation, token, pair)).status).toBe(409)
    } finally {
      finish.release()
    }
    await inFlight
    const response = await swap
    expect(response.status).toBe(200)
    for (const secret of [token, pair.expected, pair.replacement])
      expect(JSON.stringify(response.body)).not.toContain(secret)
    expect((await send(rotation, token, pair)).status).toBe(200)
    expect((await send(rotation, token, { ...pair, replacement: 'reader-alternate' })).status).toBe(409)
    expect((await send(rotation, token, reverse)).status).toBe(200)
    accepted.delete(pair.replacement)
    await call()
    expect(calls).toEqual([pair.expected, pair.replacement, pair.expected])
  })
  it('only accepts the current delegation at its own endpoint, with both credentials', async () => {
    const { send, enroll, call, calls } = await fixture()
    const first = await enroll()
    const token = await enroll()
    expect((await send(enrollment, token)).status).toBe(401)
    expect((await send(rotation, OWNER, pair)).status).toBe(401)
    expect((await send('/api/rotate-upstream/other', token, pair)).status).toBe(401)
    expect((await send(rotation, first, pair)).status).toBe(401)
    expect((await send(rotation, token, { ...pair, expected: 'stale' })).status).toBe(409)
    expect((await send(rotation, token, { ...pair, url: 'https://example.test' })).status).toBe(400)
    const bad = await send(rotation, token, { ...pair, replacement: 'invalid-key' })
    expect(bad.status).toBe(503)
    expect(JSON.stringify(bad.body)).not.toContain('invalid-key')
    expect((await send(enrollment, OWNER, undefined, 'DELETE')).status).toBe(204)
    expect((await send(rotation, token, pair)).status).toBe(401)
    await call()
    expect(calls).toEqual([pair.expected])
  })
  it('only shows a token once and checks revoked tokens even on a retry', async () => {
    const { send } = await fixture()
    const headers = { 'idempotency-key': 'enroll-connection-1' }
    const issue = () => send(enrollment, OWNER, undefined, 'POST', headers)
    const { token } = (await issue()).body
    expect(token).toMatch(/^rotate_/)
    expect(JSON.stringify((await issue()).body)).not.toContain(token)
    const swap = () => send(rotation, token, pair, 'POST', { 'idempotency-key': 'switch-connection-1' })
    expect((await swap()).status).toBe(200)
    expect((await send(enrollment, OWNER, undefined, 'DELETE')).status).toBe(204)
    expect((await swap()).status).toBe(401)
  })
  it('discards the candidate if access is withdrawn during its tool check', async () => {
    const { delay, send, enroll, call, calls } = await fixture()
    const token = await enroll()
    const entered = waitPoint()
    const finish = waitPoint()
    delay(async (key, method) => {
      if (key === pair.replacement && method === 'tools/list') {
        entered.release()
        await finish.pending
      }
    })
    const swap = send(rotation, token, pair)
    await entered.pending
    try {
      expect((await send(enrollment, OWNER, undefined, 'DELETE')).status).toBe(204)
    } finally {
      finish.release()
    }
    expect((await swap).status).toBe(409)
    await call()
    expect(calls).toEqual([pair.expected])
  })
  it('requires fresh enrollment after disabling or changing the upstream address', async () => {
    const { send, enroll } = await fixture()
    const token = await enroll()
    for (const enabled of [false, true])
      expect((await send('/api/upstreams/desk', OWNER, { enabled }, 'PATCH')).status).toBe(200)
    expect((await send(rotation, token, pair)).status).toBe(401)
    const next = await enroll()
    const url = (await send('/api/upstreams/desk', OWNER, undefined, 'GET')).body.url
    expect((await send('/api/upstreams/desk', OWNER, { url: `${url}?v=2` }, 'PATCH')).status).toBe(200)
    expect((await send(rotation, next, pair)).status).toBe(401)
  })
})
