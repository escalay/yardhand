import { createFileRoute, Navigate } from '@tanstack/react-router'
import { useScope } from '@/shell/scope'
import { CredentialsPage } from '@/tools/CredentialsPage'
import { parseToolsSearch } from '@/tools/tools.rules'

const Credentials = () => {
  const { scope } = useScope()
  const search = Route.useSearch()
  if (scope.kind !== 'all' || search.as) return <Navigate to="/tools" search={search} replace />
  return <CredentialsPage search={search} />
}

export const Route = createFileRoute('/tools/credentials')({ validateSearch: parseToolsSearch, component: Credentials })
