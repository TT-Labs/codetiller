// The calls that make and end grants, and who may make them.
import { ADMIN_TOKEN_MIN, type Admin, MB, withAdminToken } from './common.ts'
import type { Exchange } from './registry-exchange.ts'
import { type Grants, withoutGrant } from './registry-grants.ts'

const MAX_GRANT_BODY = 8 * MB

/**
 * Who may make grants, from the proxy's environment. In a pod (`KUBERNETES_SERVICE_HOST`: the
 * kubelet sets it in every one) nobody can enter the container as the factory does on a docker
 * host, so without a usable secret nobody may: "loopback is the proof" would there be the word of
 * whatever else shares the pod's network (a service mesh sidecar hands on from loopback what came
 * over the network). The factory cannot make a grant without the secret either way.
 */
export function adminFrom(env: NodeJS.ProcessEnv): Admin {
  const token = env.TILLER_ADMIN_TOKEN
  const usable = String(token ?? '').length >= ADMIN_TOKEN_MIN
  if (!usable && env.KUBERNETES_SERVICE_HOST) return () => false
  return withAdminToken(token)
}

/**
 * `POST /admin/installs` `{ token, go: [module paths] }`: what one install may read of Go.
 * `DELETE /admin/installs/<token>`: that install is over.
 */
export function adminCall(ex: Exchange, grants: Grants) {
  const { req, res, url } = ex
  const ended = /^\/admin\/installs\/(tiller-install-[0-9a-f]+)$/.exec(url)?.[1]
  if (req.method === 'DELETE' && ended) {
    req.resume()
    const { status, body } = grants.end(ended)
    return ex.json(status, body)
  }
  if (req.method !== 'POST' || url !== '/admin/installs') {
    req.resume()
    return ex.json(404, { error: 'no such call' })
  }
  const chunks: Buffer[] = []
  let size = 0
  const data = (c: Buffer) => {
    size += c.length
    if (size <= MAX_GRANT_BODY) chunks.push(c)
  }
  const end = () => {
    try {
      if (size > MAX_GRANT_BODY) throw new Error('grant too large')
      const { status, body } = grants.make(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      ex.json(status, body)
    } catch (e) {
      ex.json(400, { error: withoutGrant(e instanceof Error ? e.message : 'refused') })
    }
  }
  req.on('data', ex.guard(data))
  req.on('error', () => res.destroy())
  req.on('end', ex.guard(end))
}
