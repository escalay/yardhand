import type { Adapters, Credential } from '../../adapters/index.js'
import { hashApiKey, mintApiKey, ProblemError } from '../../kit/index.js'
import type { Vault } from '../vault/repo.js'
import type { UpstreamsRepo } from './repo.js'
import { secretIdOf, type UpstreamRow } from './schema.js'
import { endpointOf } from './sync.js'
import type { Watcher } from './watch.js'

type Stored = Credential & { rotation?: { hash: string; url: string; previous?: string } }

const conflict = () =>
  new ProblemError('conflict', {
    detail: 'The connection or credential changed. Check the upstream and the last rotation before retrying.',
  })

const eligible = (row: UpstreamRow | undefined): row is UpstreamRow => {
  if (!row?.enabled || row.kind !== 'mcp' || row.auth !== 'bearer') return false
  const url = new URL(row.url)
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
}

export const createRotation = (upstreams: UpstreamsRepo, vault: Vault, adapters: Adapters, watcher: Watcher) => {
  const busy = new Set<string>()
  const snapshot = (id: string) => vault.snapshot<Stored>(secretIdOf(id))

  const enroll = async (id: string) => {
    const row = await upstreams.get(id)
    if (!row) throw new ProblemError('not_found', { detail: 'Choose an existing upstream.' })
    const saved = await snapshot(id)
    if (!eligible(row) || !saved?.value.value)
      throw new ProblemError('conflict', { detail: 'Choose an enabled HTTPS MCP upstream with a stored bearer key.' })
    const { key, hash } = mintApiKey('rotate')
    if (
      !(await saved.replace(
        { value: saved.value.value, rotation: { hash, url: row.url } },
        upstreams.sameConnection(id, row.url, 'bearer'),
      ))
    )
      throw conflict()
    return key
  }

  const revoke = async (id: string) => {
    const saved = await snapshot(id)
    if (saved?.value.rotation && !(await saved.replace({ value: saved.value.value }))) throw conflict()
  }

  const swap = async (id: string, token: string, expected: string, replacement: string) => {
    const saved = await snapshot(id)
    const rotation = saved?.value.rotation
    if (!saved || !rotation || rotation.hash !== hashApiKey(token))
      throw new ProblemError('unauthorized', { detail: 'Supply the rotation token for this upstream.' })
    const row = await upstreams.get(id)
    if (!eligible(row) || row.url !== rotation.url || busy.has(id)) throw conflict()
    if (saved.value.value === replacement && rotation.previous === hashApiKey(expected)) return
    if (expected !== saved.value.value || expected === replacement) throw conflict()
    busy.add(id)
    try {
      const prepared = await adapters.prepareBearer(endpointOf(row), { value: replacement }).catch(() => {
        throw new ProblemError('upstream', {
          detail: 'The replacement key could not list tools. The previous key is still in use.',
        })
      })
      try {
        const next = { value: replacement, rotation: { ...rotation, previous: hashApiKey(expected) } }
        if (!(await saved.replace(next, upstreams.sameConnection(id, row.url, 'bearer')))) throw conflict()
      } catch (error) {
        await prepared.discard()
        throw error
      }
      await Promise.all([prepared.install(), watcher.restart(id)])
    } finally {
      busy.delete(id)
    }
  }
  return { enroll, revoke, swap }
}
