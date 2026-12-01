import { describe, expect, it } from 'vitest'
import { rewriteLinks } from '../calls/links.js'
import { openPathsOf } from './open-paths.js'

describe('open write paths', () => {
  it('takes the paths with a write that asks for no key, under the first server', () => {
    const paths = openPathsOf(
      {
        servers: [{ url: '/v2' }],
        paths: {
          '/uploads/{token}': { put: { security: [] }, get: { security: [] } },
          '/files/{name}': { get: { security: [] } },
          '/notes': { post: {} },
          '/keys': { post: { security: [{ bearer: [] }] } },
        },
      },
      'https://api.example.com/openapi.json',
    )
    expect(paths).toEqual(['/v2/uploads/{token}'])
  })

  it('leaves those links as written, by the whole path, and rewrites every other one', () => {
    const rewrite = (text: string) =>
      rewriteLinks(text, {
        upstreamUrl: 'https://api.example.com/mcp',
        upstreamId: 'api',
        gatewayOrigin: 'https://gw.example.com',
        openPaths: ['/v2/uploads/{token}'],
      })
    expect(rewrite('to https://api.example.com/v2/uploads/abc#x')).toBe('to https://api.example.com/v2/uploads/abc#x')
    expect(rewrite('"https://api.example.com/v2/uploads/abc/more"')).toBe(
      '"https://gw.example.com/u/api/r/v2/uploads/abc/more"',
    )
    expect(rewrite('https://api.example.com/v2/uploads/')).toBe('https://gw.example.com/u/api/r/v2/uploads/')
  })
})
