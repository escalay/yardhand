/** The owner's tools, reviews, pins and connection credentials. */
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { overviewQuery } from '@/shell/queries'
import { useScope } from '@/shell/scope'
import { LineTabs, TabCount } from '@/ui/LineTabs'
import type { ToolsSearch } from './tools.rules'

export const ToolsTabs = ({
  active,
  search = {},
}: {
  active: 'tools' | 'reviews' | 'pins' | 'credentials'
  search?: ToolsSearch
}) => {
  const overview = useQuery(overviewQuery)
  const { scope } = useScope()
  const pending = overview.data?.totals.pendingReviews ?? 0
  return (
    <LineTabs
      label="Tools"
      active={active}
      className="-mx-1 border-b border-border max-sm:gap-0 max-sm:[&_a]:px-2 max-sm:[&_a]:text-[13px] max-sm:[&_a>span]:hidden [&_a:focus-visible]:ring-2 [&_a:focus-visible]:ring-inset [&_a:focus-visible]:ring-primary"
      tabs={[
        { id: 'tools', label: 'Tools', count: overview.data?.totals.tools || null },
        { id: 'reviews', label: 'Reviews', count: pending || null, dot: Boolean(pending) },
        { id: 'pins', label: 'Pins' },
        ...(scope.kind === 'all' && !search.as ? [{ id: 'credentials', label: 'Credentials' }] : []),
      ]}
      render={(tab, props) =>
        tab.id === 'reviews' ? (
          <Link key={tab.id} to="/tools/reviews" {...props}>
            {tab.label}
            <TabCount tab={tab} />
          </Link>
        ) : tab.id === 'credentials' ? (
          <Link key={tab.id} to="/tools/credentials" search={search} {...props}>
            {tab.label}
          </Link>
        ) : (
          <Link key={tab.id} to="/tools" search={{ ...search, pinned: tab.id === 'pins' || undefined }} {...props}>
            {tab.label}
            <TabCount tab={tab} />
          </Link>
        )
      }
    />
  )
}
