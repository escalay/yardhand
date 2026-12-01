/**
 * Links in a result that point at the upstream's own host can't be opened with a gateway key. They are rewritten to
 * the gateway's read-only proxy for that upstream (`/u/{id}/r/<path>`), which fetches them with the stored credential.
 * A link the upstream publishes as open for writing (`openPaths`: an upload address that is its own key) is left as it
 * is: it is meant for another computer, and the read-only proxy could never take its write.
 */

/** Every string in a value, rewritten; the shape is kept. */
const mapStrings = (value: unknown, rewrite: (text: string) => string): unknown => {
  if (typeof value === 'string') return rewrite(value)
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, rewrite))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, rewrite)]))
  return value
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** An OpenAPI path template as a test of a path: each `{name}` is one segment. */
const matcherOf = (template: string) =>
  new RegExp(
    `^${template
      .split(/\{[^}/]+\}/)
      .map(literal)
      .join('[^/]+')}$`,
  )

/** The proxy path an upstream's links move to. */
export const proxyBase = (gatewayOrigin: string, upstreamId: string) => `${gatewayOrigin}/u/${upstreamId}/r/`

/** Rewrites `https://<upstream host>/…` to the gateway proxy, everywhere in the result, but for its open paths. */
export const rewriteLinks = <T>(
  result: T,
  {
    upstreamUrl,
    upstreamId,
    gatewayOrigin,
    openPaths = [],
  }: { upstreamUrl: string; upstreamId: string; gatewayOrigin: string; openPaths?: readonly string[] },
): T => {
  const origin = new URL(upstreamUrl).origin
  // The link's path runs to the first character a URL in text doesn't hold unescaped
  const pattern = new RegExp(`${literal(origin)}/([^\\s"'<>\`]*)`, 'g')
  const target = proxyBase(gatewayOrigin, upstreamId)
  const open = openPaths.map(matcherOf)
  const isOpen = (rest: string) => {
    const path = `/${rest.split(/[?#]/)[0]}`
    return open.some((matcher) => matcher.test(path))
  }
  return mapStrings(result, (text) =>
    text.includes(origin)
      ? text.replace(pattern, (link, rest: string) => (open.length && isOpen(rest) ? link : `${target}${rest}`))
      : text,
  ) as T
}
