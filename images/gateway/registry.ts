// Registry proxy: the only thing a dependency-install container can reach.
// An install runs code the agent chose (install scripts, a lockfile it edited) and needs the
// package registry. Given the open network, that code could send the repository anywhere. Here
// it can only read from the configured registries: GET and HEAD, no credentials, no other host.
// The Go module proxy fetches a module it does not know from the module's own host, so a module
// path is a message to any host: Go is served only to an install the factory granted a list of
// modules, and only those modules (see `goRequest` in registry-go.ts).
// Runs in its own container, without the model key; no dependencies.
import { pathToFileURL } from 'node:url'
import { ADMIN_TOKEN_MIN, keepServing } from './common.ts'
import { adminFrom } from './registry-admin.ts'
import { thrown } from './registry-exchange.ts'
import { createRegistryProxy, DEFAULT_REGISTRIES, registriesFrom } from './registry-proxy.ts'

export { ADMIN_HEADER, ADMIN_TOKEN_MIN, fromLoopback, withAdminToken } from './common.ts'
export { adminFrom } from './registry-admin.ts'
export { thrown } from './registry-exchange.ts'
export { goRequest, goRoot, goUnescape, isGoModulePath, isGoVersion } from './registry-go.ts'
export { withoutGrant } from './registry-grants.ts'
export { createRegistryProxy, DEFAULT_REGISTRIES, registriesFrom } from './registry-proxy.ts'
export { MAX_REWRITE, replacing } from './registry-rewrite.ts'

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const registries = process.env.TILLER_REGISTRIES
    ? registriesFrom(process.env.TILLER_REGISTRIES)
    : DEFAULT_REGISTRIES
  const port = Number(process.env.PORT ?? 8081)
  const adminToken = process.env.TILLER_ADMIN_TOKEN
  const inPod = Boolean(process.env.KUBERNETES_SERVICE_HOST)
  if (String(adminToken ?? '').length < ADMIN_TOKEN_MIN && (adminToken || inPod))
    console.error(
      `registry proxy: TILLER_ADMIN_TOKEN is ${adminToken ? `shorter than ${ADMIN_TOKEN_MIN} characters and is not used` : 'not set'}: ${inPod ? 'no grant can be made, so no install is served Go modules (the key TILLER_REGISTRY_ADMIN_TOKEN of the Secret tiller-secrets)' : 'grants can be made from inside this container only'}`,
    )
  const server = createRegistryProxy({
    registries,
    admin: adminFrom(process.env),
  })
  server.listen(port, '0.0.0.0', () => {
    // every install's grant is in this memory, and a request left undone passes on nothing that
    // was not checked
    keepServing('registry proxy', thrown)
    console.log(`registry proxy: :${port} → ${Object.keys(registries).join(', ')}`)
  })
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => server.close(() => process.exit(0)))
}
