import { IconAlertTriangle, IconChevronRight, IconRefresh, IconSearch } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { api, unwrap } from '@/api/client'
import { cn } from '@/ui/cn'
import { Empty } from '@/ui/Empty'
import { ago } from '@/ui/format'
import { Page, PageHeader } from '@/ui/Page'
import { Status } from '@/ui/Status'
import { Button } from '@/ui/shadcn/button'
import { Input } from '@/ui/shadcn/input'
import { Skeleton } from '@/ui/shadcn/skeleton'
import { type CredentialRow, credentialRows, expiryFilters, renewalOf, staleReport } from './credentials.rules'
import { ToolsTabs } from './ToolsTabs'
import type { ToolsSearch } from './tools.rules'

const authName = {
  bearer: 'Bearer key',
  header: 'Header key',
  basic: 'Basic auth',
  oauth: 'OAuth',
  none: 'No gateway key',
}
const sourceName = { UI8: 'UI8', 'Reader log': 'Reader job', operator: 'Operator' }
const columns =
  'md:grid md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.2fr)_1fr_1fr_1fr_1rem] md:items-center md:gap-3 md:px-4'
const utc = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

const Expiry = ({ date, source }: { date?: string | null; source?: string }) =>
  date ? (
    <time dateTime={date} title={new Date(date).toUTCString()} className="flex flex-col gap-0.5">
      {utc.format(new Date(date))}
      <span className="text-xs text-muted-foreground">
        {date.slice(11, 16)} UTC{source && `, ${source}`}
      </span>
    </time>
  ) : (
    <span className="text-muted-foreground">Unknown</span>
  )

const Credential = ({ row, now, stale }: { row: CredentialRow; now: number; stale: boolean }) => {
  const { connection, observation, alerts, disabled, id } = row
  const tested = observation?.probe === 'ok'
  const oauth = connection?.auth === 'oauth'
  const cells = (
    <>
      <div className="min-w-0">
        <span className="font-mono text-[13px] font-medium [overflow-wrap:anywhere] group-hover:text-primary">
          {id}
        </span>
        <span className="mt-0.5 block text-xs text-muted-foreground">
          {connection ? authName[connection.auth] : 'Report only'}
        </span>
      </div>
      <div className="flex min-w-0 flex-col items-end gap-0.5 md:items-start">
        {alerts.length ? (
          alerts.map((issue) => (
            <Status key={issue} tone="warn" className="text-right md:text-left">
              {issue}
            </Status>
          ))
        ) : disabled ? (
          <Status tone="neutral">Switched off</Status>
        ) : (
          <Status tone={tested && !stale ? 'ok' : 'neutral'}>
            {tested ? (stale ? 'Past check passed' : 'Identity verified') : 'Catalog live'}
          </Status>
        )}
        {connection?.enabled && (
          <span className="text-xs text-muted-foreground">Synced {ago(connection.syncedAt, now)}</span>
        )}
      </div>
      <div className={cn(disabled && 'max-md:hidden')}>
        <span className="mb-1 block text-xs text-muted-foreground md:sr-only">Grant expiry</span>
        {disabled ? (
          '—'
        ) : (
          <Expiry date={row.grant} source={observation?.source ? sourceName[observation.source] : undefined} />
        )}
      </div>
      <div className={cn((!oauth || disabled) && 'max-md:hidden')}>
        <span className="mb-1 block text-xs text-muted-foreground md:sr-only">Access token expiry</span>
        {oauth && !disabled ? <Expiry date={row.access} /> : <span className="text-muted-foreground">—</span>}
      </div>
      <div
        className={cn(
          oauth && 'max-md:col-span-2 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-2',
          disabled && 'max-md:hidden',
        )}
      >
        <span className={cn('block text-xs text-muted-foreground md:sr-only', !oauth && 'mb-1')}>Renewal</span>
        {renewalOf(row)}
        {!disabled && observation?.renewedAt && (
          <time
            dateTime={observation.renewedAt}
            title={new Date(observation.renewedAt).toUTCString()}
            className="block text-xs text-muted-foreground"
          >
            {oauth ? 'Grant renewed' : 'Renewed'} {ago(observation.renewedAt, now)}
          </time>
        )}
      </div>
      {connection && (
        <IconChevronRight
          aria-hidden="true"
          className="hidden size-4 text-faint-foreground group-hover:text-foreground md:block"
        />
      )}
    </>
  )
  const layout = cn(columns, 'grid grid-cols-2 gap-3 px-3 py-3 text-sm')
  return (
    <li className="border-b border-border">
      {connection ? (
        <Link
          to="/connections/$id"
          params={{ id }}
          className={cn(
            layout,
            'group transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary',
          )}
        >
          {cells}
        </Link>
      ) : (
        <div className={layout}>{cells}</div>
      )}
    </li>
  )
}

export const CredentialsPage = ({ search }: { search: ToolsSearch }) => {
  const [filter, setFilter] = useState<(typeof expiryFilters)[number]>(expiryFilters[0])
  const [words, setWords] = useState('')
  const health = useQuery({
    queryKey: ['credential-health'],
    queryFn: () => unwrap(api.GET('/api/credential-health')),
    gcTime: 0,
  })
  const snapshot = useQuery({
    queryKey: ['credential-report'],
    queryFn: () => unwrap(api.GET('/api/credential-health/report')),
    gcTime: 0,
  })
  const report = snapshot.error ? null : (snapshot.data?.report ?? null)
  const now = Date.now()
  const stale = Boolean(report && staleReport(report.observedAt, now))
  const rows = credentialRows(health.data?.upstreams ?? [], report, now)
  const shown = rows.filter(filter.matches).filter((row) => row.id.includes(words.trim().toLowerCase()))
  const refresh = () => {
    void health.refetch()
    void snapshot.refetch()
  }
  const busy = health.isFetching || snapshot.isFetching

  return (
    <Page className="gap-4 max-sm:pt-5 sm:gap-5 max-sm:[&_h1]:text-2xl max-sm:[&>header]:relative max-sm:[&>header]:pb-4">
      <PageHeader
        label="Tools"
        title={
          <>
            Connection <em>credentials</em>
          </>
        }
        actions={
          <Button
            variant="muted"
            size="sm"
            className="max-sm:absolute max-sm:-top-1.5 max-sm:right-0"
            onClick={refresh}
            disabled={busy}
          >
            <IconRefresh className={cn(busy && 'motion-safe:animate-spin')} />
            Refresh
          </Button>
        }
      >
        Yardhand can refresh access tokens. Only the provider can extend a grant.
      </PageHeader>
      <ToolsTabs active="credentials" search={search} />
      {health.error ? (
        <Empty
          illustration="storm"
          title="Credentials didn’t load"
          action={<Button onClick={refresh}>Try again</Button>}
        >
          Check your owner access and try again.
        </Empty>
      ) : health.isPending || snapshot.isPending ? (
        <Skeleton aria-label="Loading credentials" className="h-72 rounded-none" />
      ) : !rows.length ? (
        <Empty
          illustration="connections"
          title="No connections yet"
          action={
            <Button asChild>
              <Link to="/connections/new">Add a connection</Link>
            </Button>
          }
        >
          Connect a server to see how agents reach it.
        </Empty>
      ) : (
        <>
          <div className="flex flex-col gap-3">
            <div
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground sm:text-sm"
              aria-live="polite"
            >
              <span>Checked {ago(new Date(health.dataUpdatedAt).toISOString(), now)}</span>
              {report && (
                <time dateTime={report.observedAt} title={new Date(report.observedAt).toUTCString()}>
                  Monitor report {ago(report.observedAt, now)}
                </time>
              )}
            </div>
            {(!report || stale) && (
              <div
                role="status"
                className="flex items-start gap-2 border border-warn/40 bg-warn-soft px-3 py-2 text-sm"
              >
                <IconAlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" />
                {snapshot.error
                  ? 'The monitor report didn’t load. Only gateway data is shown.'
                  : stale
                    ? 'The report is over 36 hours old. Check the monitor before relying on its dates.'
                    : 'No monitor report yet. Only gateway data is shown.'}
              </div>
            )}
            <div className="flex flex-col-reverse justify-between gap-2 xl:flex-row xl:items-center">
              <div className="flex flex-wrap justify-between sm:justify-start sm:gap-1">
                {expiryFilters.map((option) => (
                  <Button
                    key={option.label}
                    size="sm"
                    className="gap-1 px-1 text-xs sm:gap-1.5 sm:px-2.5 sm:text-sm"
                    variant={filter === option ? 'muted' : 'ghost'}
                    aria-pressed={filter === option}
                    onClick={() => setFilter(option)}
                  >
                    <span className="max-sm:sr-only">{option.label}</span>
                    <span aria-hidden="true" className="sm:hidden">
                      {option.short}
                    </span>
                    <span className="font-mono text-xs">{rows.filter(option.matches).length}</span>
                  </Button>
                ))}
              </div>
              <div className="relative xl:w-60">
                <IconSearch className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-faint-foreground" />
                <Input
                  value={words}
                  onChange={(event) => setWords(event.target.value)}
                  placeholder="Find a connection…"
                  className="h-9 pl-9"
                  aria-label="Find a connection"
                />
              </div>
            </div>
          </div>
          {shown.length ? (
            <div>
              <div
                className={cn(
                  columns,
                  'hidden border border-border bg-muted py-2.5 text-xs font-medium text-muted-foreground',
                )}
              >
                <span>Connection</span>
                <span>Last check</span>
                <span>Grant expiry</span>
                <span>Access token expiry</span>
                <span>Renewal</span>
              </div>
              <ul aria-label="Connection credentials" className="border-x border-border bg-card max-md:border-t">
                {shown.map((row) => (
                  <Credential key={row.id} row={row} stale={stale} now={now} />
                ))}
              </ul>
              <p className="mt-3 text-xs text-muted-foreground">
                Unknown means no date was reported. Refresh reloads both reports without changing credentials.
              </p>
            </div>
          ) : (
            <Empty
              illustration="nothing-found"
              title="No matching credentials"
              action={
                <Button
                  variant="muted"
                  onClick={() => {
                    setFilter(expiryFilters[0])
                    setWords('')
                  }}
                >
                  Clear filters
                </Button>
              }
            >
              Try another connection or filter.
            </Empty>
          )}
        </>
      )}
    </Page>
  )
}
