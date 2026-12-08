import { describe, expect, it } from 'vitest'
import { createTraceSender } from './traces.js'

describe('trace sender', () => {
  it('batches call metadata to Langfuse and never sends arguments or results', async () => {
    const bodies: unknown[] = []
    const sender = createTraceSender({
      baseUrl: 'https://langfuse.example.test/',
      publicKey: 'pk',
      secretKey: 'sk',
      fetchImpl: (async (url: string, init: RequestInit) => {
        expect(url).toBe('https://langfuse.example.test/api/public/otel/v1/traces')
        expect((init.headers as Record<string, string>)['x-langfuse-ingestion-version']).toBe('4')
        expect((init.headers as Record<string, string>).authorization).toBe(
          `Basic ${Buffer.from('pk:sk').toString('base64')}`,
        )
        bodies.push(JSON.parse(String(init.body)))
        return new Response('{}', { status: 200 })
      }) as never,
    })
    sender.send({
      callId: 'call_1',
      client: 'laptops',
      tool: 'cookbook.search_recipes',
      upstream: 'cookbook',
      via: 'mcp',
      status: 'ok',
      durationMs: 12,
      resultBytes: 300,
      at: '2026-11-07T00:00:00Z',
    })
    await sender.flush()
    sender.stop()
    const [body] = bodies as {
      resourceSpans: { scopeSpans: { spans: { attributes: { key: string; value: { stringValue?: string } }[] }[] }[] }[]
    }[]
    const span = body?.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    const attributes = Object.fromEntries((span?.attributes ?? []).map((a) => [a.key, a.value.stringValue]))
    expect(attributes).toMatchObject({
      'langfuse.user.id': 'laptops',
      'langfuse.environment': 'yardhand',
      'langfuse.observation.metadata.tool': 'cookbook.search_recipes',
      'langfuse.observation.metadata.status': 'ok',
    })
    expect(Object.keys(attributes).some((key) => /input|output/.test(key))).toBe(false)
    await sender.flush()
    expect(bodies).toHaveLength(1)
  })
})

describe('CSV cells', () => {
  it('quotes what needs quoting and defuses spreadsheet formulas', async () => {
    const { csvCell } = await import('./handlers.js')
    expect(csvCell('plain')).toBe('plain')
    expect(csvCell('a, b')).toBe('"a, b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`)
    expect(csvCell(42)).toBe('42')
  })
})
