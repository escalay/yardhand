/**
 * Every call in Langfuse, metadata only: who, which tool and upstream, which door, how it ended, how long and
 * how big. Never arguments or results (those stay sealed in the gateway). Batched in the background; a Langfuse outage
 * drops traces, never calls.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

/** The caller's W3C trace context: its trace and the span the call happened in. */
export type TraceParent = { traceId: string; parentId: string }

const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/

/** A `traceparent` (`00-<trace id>-<span id>-<flags>`), or null when absent, malformed or all zeros. */
export const parseTraceparent = (value: string | null | undefined): TraceParent | null => {
  const match = value ? TRACEPARENT.exec(value.trim().toLowerCase()) : null
  if (!match?.[1] || !match[2] || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return null
  return { traceId: match[1], parentId: match[2] }
}

/** A call's OpenTelemetry ids, derived from its call id: its own trace id and its span id. */
export const otelIdsOf = (callId: string) => {
  const hash = createHash('sha256').update(callId).digest('hex')
  return { traceId: hash.slice(0, 32), spanId: hash.slice(32, 48) }
}

/** Where a call's trace opens: the caller's trace at the call's span, or the call's own trace. */
export const traceUrlOf = (tracesUrl: string | null, call: { id: string; traceId: string | null }) => {
  if (!tracesUrl) return null
  const ids = otelIdsOf(call.id)
  return `${tracesUrl}/${call.traceId ?? ids.traceId}?observation=${ids.spanId}`
}

/** The trace context of the request being served: set once per `/api` request, read where calls are recorded. */
export const traceContext = new AsyncLocalStorage<TraceParent | null>()

export type CallTrace = {
  callId: string
  client: string
  tool: string
  upstream: string | null
  via: string
  status: string
  durationMs: number
  resultBytes: number
  at: string
  /** The caller's trace: the call becomes a span in it. Without one, it is a trace of its own. */
  parent?: TraceParent | null
}

const metadataOf = (trace: CallTrace) => ({
  tool: trace.tool,
  upstream: trace.upstream,
  via: trace.via,
  status: trace.status,
  durationMs: trace.durationMs,
  resultBytes: trace.resultBytes,
  client: trace.client,
})

type OtelValue = { stringValue: string } | { intValue: string } | { arrayValue: { values: { stringValue: string }[] } }

const otelValue = (value: string | number | string[]): OtelValue =>
  Array.isArray(value)
    ? { arrayValue: { values: value.map((stringValue) => ({ stringValue })) } }
    : typeof value === 'number'
      ? { intValue: String(Math.round(value)) }
      : { stringValue: value }

const nanos = (ms: number) => `${BigInt(Math.round(ms)) * 1_000_000n}`

/**
 * A call as one OTLP span. With the caller's trace context it is a child span in the caller's trace and leaves the
 * trace's name, user and tags to the caller; without one it is the root of its own trace.
 */
export const spanOf = (trace: CallTrace) => {
  const ids = otelIdsOf(trace.callId)
  const endMs = Date.parse(trace.at)
  const attributes: Record<string, string | number | string[]> = {
    'langfuse.environment': 'yardhand',
    'langfuse.observation.level':
      trace.status === 'ok' ? 'DEFAULT' : trace.status === 'tool_error' ? 'WARNING' : 'ERROR',
    ...(trace.status === 'ok' ? {} : { 'langfuse.observation.status_message': trace.status }),
    ...Object.fromEntries(
      Object.entries(metadataOf(trace))
        .filter(([, value]) => value !== null)
        .map(([key, value]) => [`langfuse.observation.metadata.${key}`, value as string | number]),
    ),
    ...(trace.parent
      ? {}
      : {
          'langfuse.trace.name': `call ${trace.tool}`,
          'langfuse.user.id': trace.client,
          'langfuse.trace.tags': [trace.upstream ?? 'none', trace.status, trace.via],
        }),
  }
  return {
    traceId: trace.parent?.traceId ?? ids.traceId,
    spanId: ids.spanId,
    ...(trace.parent ? { parentSpanId: trace.parent.parentId } : {}),
    name: trace.parent ? `gateway ${trace.tool}` : `call ${trace.tool}`,
    kind: 2,
    startTimeUnixNano: nanos(endMs - trace.durationMs),
    endTimeUnixNano: nanos(endMs),
    attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: otelValue(value) })),
    status: { code: trace.status === 'ok' ? 1 : 2 },
  }
}

const FLUSH_MS = 5000
const MAX_QUEUE = 1000

export const createTraceSender = ({
  baseUrl,
  publicKey,
  secretKey,
  fetchImpl = fetch,
  log = (message: string) => console.warn(message),
}: {
  baseUrl: string
  publicKey: string
  secretKey: string
  fetchImpl?: typeof fetch
  log?: (message: string) => void
}) => {
  let queue: CallTrace[] = []
  const flush = async () => {
    if (!queue.length) return
    const batch = queue
    queue = []
    const body = {
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'yardhand' } }] },
          scopeSpans: [{ scope: { name: 'yardhand.calls' }, spans: batch.map(spanOf) }],
        },
      ],
    }
    const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/api/public/otel/v1/traces`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-langfuse-ingestion-version': '4',
        authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString('base64')}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    }).catch((error: unknown) => {
      log(`traces: ${batch.length} dropped (${error instanceof Error ? error.message : String(error)})`)
      return null
    })
    if (response && !response.ok) log(`traces: Langfuse answered ${response.status}`)
  }
  const auth = `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString('base64')}`
  let project: Promise<string | null> | null = null
  /** The Langfuse project these keys write to (asked once; null when Langfuse doesn't say). */
  const projectId = () => {
    project ??= fetchImpl(`${baseUrl.replace(/\/$/, '')}/api/public/projects`, {
      headers: { authorization: auth },
      signal: AbortSignal.timeout(5000),
    })
      .then(async (response) =>
        response.ok ? (((await response.json()) as { data?: { id: string }[] }).data?.[0]?.id ?? null) : null,
      )
      .catch(() => null)
      .then((id) => {
        if (!id) project = null
        return id
      })
    return project
  }
  const timer = setInterval(() => void flush(), FLUSH_MS)
  timer.unref()
  return {
    send: (trace: CallTrace) => {
      if (queue.length < MAX_QUEUE) queue.push(trace)
    },
    flush,
    /** Where this project's traces open in Langfuse, or null when Langfuse doesn't say which project. */
    tracesUrl: async () => {
      const id = await projectId()
      return id ? `${baseUrl.replace(/\/$/, '')}/project/${id}/traces` : null
    },
    stop: () => clearInterval(timer),
  }
}

export type TraceSender = ReturnType<typeof createTraceSender>
