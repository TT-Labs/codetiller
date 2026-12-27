import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { parseAllDocuments } from 'yaml'
import { KubernetesSandbox } from './kubernetes.js'
import { REGISTRY_ADMIN_FIX, registryAdminSecret, ServiceRegistryProxy } from './registry.js'

// What deploy/kubernetes says about who may reach what and who holds which secret, read from the
// files as they ship. Nothing here asks a cluster: that the cluster enforces them is `tiller
// audit` on that cluster.
type Doc = {
  kind: string
  metadata: { name: string }
  spec: Record<string, unknown>
}
const manifest = async (file: string) =>
  parseAllDocuments(
    await readFile(new URL(`../../../../deploy/kubernetes/${file}`, import.meta.url), 'utf8'),
  ).map((d) => d.toJS() as Doc)
const NAME = 'app.kubernetes.io/name'

interface Env {
  name: string
  value?: string
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } }
}
const envOf = async (file: string) => {
  const deployment = (await manifest(file)).find((d) => d.kind === 'Deployment')
  const spec = deployment?.spec as { template: { spec: { containers: { env: Env[] }[] } } }
  return spec.template.spec.containers[0]?.env ?? []
}
const secretKeys = (env: Env[]) => env.flatMap((e) => e.valueFrom?.secretKeyRef?.key ?? [])

it('every pod of the namespace is closed unless a policy opens it, the factory included', async () => {
  const policies = (await manifest('network.yaml')).filter((d) => d.kind === 'NetworkPolicy')
  const by = (name: string) =>
    policies.find((p) => p.metadata.name === name)?.spec as
      | {
          podSelector: { matchLabels?: Record<string, string> }
          policyTypes: string[]
          ingress?: { from?: { podSelector?: { matchLabels: Record<string, string> } }[] }[]
          egress?: unknown[]
        }
      | undefined
  // all pods, both directions, no rule that allows anything
  const deny = by('default-deny')
  expect(deny?.podSelector).toEqual({})
  expect(deny?.policyTypes).toEqual(['Ingress', 'Egress'])
  expect(deny?.ingress).toBeUndefined()
  expect(deny?.egress).toBeUndefined()
  // the factory: no pod is let in (a port-forward is not a pod); out as it needs
  const factory = by('factory')
  expect(factory?.podSelector.matchLabels).toEqual({ [NAME]: 'tiller' })
  expect(factory?.policyTypes).toEqual(['Ingress'])
  expect(factory?.ingress).toBeUndefined()
  // its way out is a policy of one name in two files: open (applied), or only what it needs
  const egress = async (file: string) => {
    const [policy, ...more] = await manifest(file)
    expect([file, more.length, policy?.kind, policy?.metadata.name]).toEqual([
      file,
      0,
      'NetworkPolicy',
      'factory-egress',
    ])
    return policy?.spec as {
      podSelector: unknown
      policyTypes: string[]
      egress: {
        to?: {
          podSelector?: { matchLabels: Record<string, string> }
          ipBlock?: { cidr: string; except?: string[] }
        }[]
        ports?: { port: number }[]
      }[]
    }
  }
  const open = await egress('factory-egress-open.yaml')
  const strict = await egress('factory-egress.yaml')
  for (const p of [open, strict]) {
    expect(p.podSelector).toEqual({ matchLabels: { [NAME]: 'tiller' } })
    expect(p.policyTypes).toEqual(['Egress'])
  }
  expect(open.egress).toEqual([{}])
  // closed: no rule without a destination, and the internet without the private ranges
  expect(strict.egress.every((r) => r.to?.length && r.ports?.length)).toBe(true)
  const pods = strict.egress.flatMap((r) =>
    (r.to ?? []).flatMap((t) =>
      t.podSelector ? [[t.podSelector.matchLabels[NAME] ?? 'dns', r.ports?.[0]?.port]] : [],
    ),
  )
  expect(pods).toEqual([
    ['tiller-gateway', 8080],
    ['tiller-registry', 8081],
    ['dns', 53],
  ])
  const blocks = strict.egress.flatMap((r) => (r.to ?? []).flatMap((t) => t.ipBlock ?? []))
  expect(blocks[0]).toEqual({
    cidr: '0.0.0.0/0',
    except: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
  })
  // the API server's address is the operator's to give: as shipped it is no address, so a
  // cluster refuses the file instead of closing the factory off from its API
  expect(blocks[1]).toEqual({ cidr: 'API_SERVER_ADDRESS/32' })
  const kustomization = await readFile(
    new URL('../../../../deploy/kubernetes/kustomization.yaml', import.meta.url),
    'utf8',
  )
  expect(kustomization).toMatch(/^ {2}- factory-egress-open\.yaml$/m)
  expect(kustomization).not.toMatch(/^ {2}- factory-egress\.yaml$/m)
  // what was there still is, and still names who it lets in: agents and the factory at the
  // gateway, installs and the factory at the registry proxy
  const lets = (name: string) =>
    by(name)?.ingress?.flatMap((r) => r.from?.map((f) => f.podSelector?.matchLabels) ?? [])
  expect(lets('gateway')).toEqual([
    { [NAME]: 'tiller-sandbox', 'tiller-network': 'tiller-agents' },
    { [NAME]: 'tiller' },
  ])
  expect(lets('registry')).toEqual([
    { [NAME]: 'tiller-sandbox', 'tiller-network': 'tiller-install' },
    { [NAME]: 'tiller' },
  ])
  // a sandbox pod lets nobody in: another run's pod cannot reach a port it opens
  expect(by('sandbox-closed')?.policyTypes).toEqual(['Ingress', 'Egress'])
  expect(by('sandbox-closed')?.ingress).toBeUndefined()
  for (const name of ['sandbox-agents', 'sandbox-install'])
    expect([name, by(name)?.policyTypes]).toEqual([name, ['Egress']])
})

it("the registry proxy is given a secret of its own, never the gateway's", async () => {
  const registry = await envOf('registry.yaml')
  expect(secretKeys(registry)).toEqual(['TILLER_REGISTRY_ADMIN_TOKEN'])
  // a Secret without the key does not keep the pod from starting
  expect(registry.find((e) => e.name === 'TILLER_ADMIN_TOKEN')?.valueFrom?.secretKeyRef).toEqual({
    name: 'tiller-secrets',
    key: 'TILLER_REGISTRY_ADMIN_TOKEN',
    optional: true,
  })
  const gateway = await envOf('gateway.yaml')
  expect(secretKeys(gateway).sort()).toEqual([
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'TILLER_GATEWAY_ADMIN_TOKEN',
  ])
  // a gateway of local models alone starts without a key, one without a local server too
  const optional = (name: string) =>
    gateway.find((e) => e.name === name)?.valueFrom as Record<string, { optional?: boolean }>
  expect(optional('ANTHROPIC_API_KEY').secretKeyRef?.optional).toBe(true)
  expect(optional('OPENAI_API_KEY').secretKeyRef?.optional).toBe(true)
  expect(optional('TILLER_LOCAL_UPSTREAM').configMapKeyRef).toEqual({
    name: 'tiller-local-models',
    key: 'url',
    optional: true,
  })
  // the factory holds both admin secrets, and not the model key
  const factory = secretKeys(await envOf('tiller.yaml'))
  expect(factory).toContain('TILLER_GATEWAY_ADMIN_TOKEN')
  expect(factory).toContain('TILLER_REGISTRY_ADMIN_TOKEN')
  expect(factory).not.toContain('ANTHROPIC_API_KEY')
  expect(factory).not.toContain('OPENAI_API_KEY')
})

it("tells a registry secret that is missing, too short or the gateway's from one of its own", async () => {
  const gateway = 'g'.repeat(64)
  expect(registryAdminSecret('r'.repeat(64), gateway)).toEqual({ token: 'r'.repeat(64) })
  // not there (an installation from before the key): no token, so no grant is tried with another
  for (const none of [undefined, '', 'short']) {
    const found = registryAdminSecret(none, gateway)
    expect(found.token).toBeUndefined()
    expect(found.problem).toContain('TILLER_REGISTRY_ADMIN_TOKEN is')
  }
  // the gateway's secret copied into the new key: it works, and it is said
  const shared = registryAdminSecret(gateway, gateway)
  expect(shared.token).toBe(gateway)
  expect(shared.problem).toContain("is the model gateway's secret")
  // one command adds the key under the name the manifests read
  expect(REGISTRY_ADMIN_FIX).toContain('kubectl -n tiller patch secret tiller-secrets')
  expect(REGISTRY_ADMIN_FIX).toContain(
    '\\"TILLER_REGISTRY_ADMIN_TOKEN\\":\\"$(openssl rand -hex 32)\\"',
  )
  // the factory without that secret grants nothing, and says which key is missing and how to add it
  const without = new ServiceRegistryProxy(async () => '10.0.0.9')
  await expect(without.ensure({ go: ['golang.org/x/text'] })).rejects.toThrow(
    /no admin secret \(TILLER_REGISTRY_ADMIN_TOKEN of the Secret tiller-secrets\).*kubectl -n tiller patch secret/,
  )
  // a proxy that does not know the factory's secret: the error names the operator's key, not the
  // variable inside the proxy's container
  const refused = new ServiceRegistryProxy(async () => '10.0.0.9', {
    url: 'http://10.0.0.9:8081',
    token: 'r'.repeat(64),
    fetcher: (async () => new Response('grants are not made from here', { status: 403 })) as never,
  })
  const why = await refused.ensure({ go: ['golang.org/x/text'] }).catch((e: Error) => e.message)
  expect(why).toContain('did not take the grant of Go modules: 403')
  expect(why).toContain('TILLER_REGISTRY_ADMIN_TOKEN of the Secret tiller-secrets')
  expect(why).not.toMatch(/\bTILLER_ADMIN_TOKEN\b/)
})

it('the admission policy admits the pod the factory builds, and is applied apart from the rest', async () => {
  const [policy, binding] = await manifest('admission.yaml')
  expect(policy?.kind).toBe('ValidatingAdmissionPolicy')
  expect(binding?.kind).toBe('ValidatingAdmissionPolicyBinding')
  const spec = policy?.spec as {
    failurePolicy: string
    matchConditions: { expression: string }[]
    validations: { expression: string; message: string }[]
  }
  // a policy that cannot be evaluated refuses the pod
  expect(spec.failurePolicy).toBe('Fail')
  expect(spec.matchConditions[0]?.expression).toBe(
    'request.userInfo.username == "system:serviceaccount:tiller:tiller"',
  )
  expect(binding?.spec).toMatchObject({
    policyName: policy?.metadata.name,
    validationActions: ['Deny'],
    matchResources: {
      namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'tiller' } },
    },
  })
  // cluster-scoped and for a cluster admin: not in what `kubectl apply -k` applies
  const kustomization = await readFile(
    new URL('../../../../deploy/kubernetes/kustomization.yaml', import.meta.url),
    'utf8',
  )
  expect(kustomization).not.toContain('admission.yaml')

  // The policy's rules, said again here for the pod `podFor` builds (the policy itself is CEL,
  // which only a cluster evaluates): a change to the pod that breaks one of them must change
  // admission.yaml in the same commit.
  const home = '/var/lib/tiller'
  const sandbox = new KubernetesSandbox({
    api: { call: async () => ({ status: 200, body: {} }) },
    namespace: 'tiller',
    home,
    claim: 'tiller-home',
    owner: 'w1',
    colocate: { [NAME]: 'tiller' },
  })
  const pod = sandbox.podFor(
    {
      image: 'codetiller/base:dev',
      cmd: ['true'],
      mounts: [{ host: `${home}/.cache/work/task-1`, container: '/workspace' }],
      volumes: [{ name: 'tiller-deps-x', container: '/workspace/node_modules', readonly: true }],
      tmpfs: ['/workspace/node_modules/.vite'],
      network: 'tiller-agents',
      env: { ANTHROPIC_API_KEY: 'tiller-run-x' },
      limits: { timeout_s: 60 },
    },
    'tiller-pod',
  ) as {
    metadata: { labels: Record<string, string> }
    spec: {
      automountServiceAccountToken?: boolean
      serviceAccountName?: string
      initContainers?: unknown[]
      ephemeralContainers?: unknown[]
      volumes: Record<string, unknown>[]
      containers: { env?: { valueFrom?: unknown }[]; envFrom?: unknown[] }[]
    }
  }
  expect(spec.validations).toHaveLength(6)
  expect(pod.metadata.labels[NAME]).toBe('tiller-sandbox')
  expect(pod.spec.automountServiceAccountToken).toBe(false)
  expect(pod.spec.serviceAccountName).toBeUndefined()
  expect(pod.spec.volumes.every((v) => 'persistentVolumeClaim' in v || 'emptyDir' in v)).toBe(true)
  expect(pod.spec.initContainers).toBeUndefined()
  expect(pod.spec.ephemeralContainers).toBeUndefined()
  expect(
    pod.spec.containers.every((c) => !c.envFrom && (c.env ?? []).every((e) => !e.valueFrom)),
  ).toBe(true)
})

it('the gateway writes its runs down where they outlive a restart of its container', async () => {
  const deployment = (await manifest('gateway.yaml')).find((d) => d.kind === 'Deployment')
  const pod = deployment?.spec as { template: { spec: Record<string, unknown> } }
  const { spec } = pod.template
  const [container] = spec.containers as { volumeMounts: { name: string; mountPath: string }[] }[]
  const dir = (await envOf('gateway.yaml')).find((e) => e.name === 'TILLER_STATE_DIR')?.value
  const mount = container?.volumeMounts.find((m) => dir?.startsWith(`${m.mountPath}/`))
  const volumes = spec.volumes as { name: string; emptyDir?: object }[]
  expect(volumes.find((v) => v.name === mount?.name)?.emptyDir).toBeDefined()
})
