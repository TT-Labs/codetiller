import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { UserError } from '../util/errors.js'
import { createInternalNetwork, openInLiveProcess } from './network.js'

/** runs one docker command: its stdout, trimmed; rejects with docker's words when it fails */
export type Docker = (args: string[], env?: Record<string, string>) => Promise<string>

/** A container the factory keeps running beside its sandboxes: the model gateway, the registry proxy. */
export interface ServiceContainer {
  /** what errors call it */
  what: string
  name: string
  /** the worker of the installation, when it is one that asks: what it runs carries the name */
  owner?: string
  /** the network it stays on; made when it is missing, refused when it has a route out */
  network: string
  /** who is on that network, for the error that refuses it */
  clients: string
  /** the label that holds `fingerprint`: a hash of everything the container was made from */
  label: string
  fingerprint: string
  /** `docker create` arguments after the name and the label */
  create: string[]
  /** for the variables `create` passes by name */
  env: Record<string, string>
  /** the directory of its script on the host, and where it is in the container */
  code: { from: string; to: string }
  port: number
}

/** where the code of a service is in its container; made by the copy */
const CODE = '/tiller'
/**
 * The code of a service: `script` (a host path) and the modules beside it, which it imports.
 * `run` = the script in the container; `text` = all of it, for the fingerprint.
 */
export async function serviceCode(script: string) {
  const from = dirname(script)
  const files = (await readdir(from)).filter((f) => f.endsWith('.ts')).sort()
  const texts = await Promise.all(files.map((f) => readFile(join(from, f), 'utf8')))
  return {
    code: { from, to: CODE },
    run: `${CODE}/${basename(script)}`,
    text: files.map((f, i) => `${f}\n${texts[i]}`).join('\n'),
  }
}

/** The container as docker showed it. */
interface Found {
  id: string
  status: string
  started: string
  fingerprint: string
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim()
const GONE = /no such (container|object)|removal of container .* is already in progress/i
/** docker's words for a container that runs again, in place of the stopped one that was seen */
const STARTED = /stop the container before|remove a running container/i
const TAKEN = /is already in use by container/i
/** the network of one run or install, which its service has joined (`openOwnNetwork`) */
const RUN_NETWORK = /^tiller-(run|install)-/
const pause = () => new Promise((r) => setTimeout(r, 250))
/** how many times a state that passes by itself is looked at: 15 s */
const LOOKS = 60
/** how many times one call makes the container, or removes one that is in its way */
const TRIES = 6

/**
 * Keeps one service container up, for as long as the process lives. Every run asks (`ensure`):
 * the container may have been removed since the last one (`tiller gateway stop`, `docker rm`).
 *
 * Several processes of one installation share the container (the worker, `tiller audit`, a
 * benchmark). So a container is only ever removed by the id it was seen with, never by its name:
 * by then the name may be of the one another process has just made. And one that runs is replaced
 * only by a process that has not used it yet, when it was made from something else (a new
 * release, another key) and no container of an open run is on its networks.
 */
export class ServiceKeeper {
  /** the look that is under way: runs that open at once share it */
  private looking: Promise<void> | undefined
  /** the container this process last had an answer from, as it was started then */
  private well: string | undefined
  private used = false

  constructor(private readonly docker: Docker) {}

  /** The container is up when this resolves. `want` is asked at each look, one at a time. */
  ensure(want: () => Promise<ServiceContainer>): Promise<void> {
    this.looking ??= want()
      .then((c) => this.look(c))
      .finally(() => {
        this.looking = undefined
      })
    return this.looking
  }

  /** Remove the container, whoever uses it: a person asked for it. */
  async stop(name: string) {
    await this.docker(['rm', '-f', name]).catch(() => {})
  }

  private async look(c: ServiceContainer) {
    if (!this.used) await this.network(c)
    let looks = 0
    for (let tries = 0; tries < TRIES; ) {
      const found = await this.find(c)
      if (!found) {
        tries++
        await this.network(c)
        if (!(await this.create(c))) continue
      } else if (/^(created|removing)$/.test(found.status) && looks++ < LOOKS) {
        // another process is making it, or it is on its way out
        await pause()
        continue
      } else if (/^(created|removing|exited|dead)$/.test(found.status)) {
        // stopped, or left half made. Without -f: docker refuses when it was started meanwhile
        tries++
        await this.remove(found.id)
        continue
      } else if (`${found.id} ${found.started}` === this.well) {
        // it answered this process before. One that is only slow now is left alone
        return
      } else if (found.fingerprint !== c.fingerprint && !this.used) {
        tries++
        await this.refuseInUse(c, found.id)
        await this.remove(found.id, '-f')
        continue
      }
      await this.answers(c)
      const now = await this.find(c)
      this.well = now && `${now.id} ${now.started}`
      this.used = true
      return
    }
    throw new Error(`${c.what}: ${c.name} does not stay: something else stops or removes it`)
  }

  private async find(c: ServiceContainer): Promise<Found | undefined> {
    const out = await this.docker([
      'inspect',
      '--type',
      'container',
      '-f',
      `{{.Id}} {{.State.Status}} {{.State.StartedAt}} {{index .Config.Labels "${c.label}"}}`,
      c.name,
    ]).catch((e) => {
      if (GONE.test(message(e))) return ''
      throw e
    })
    const [id, status = '', started = '', fingerprint = ''] = out.split(' ')
    return id ? { id, status, started, fingerprint } : undefined
  }

  /** Make and start it; false = another process has the name, or took this one away meanwhile. */
  private async create(c: ServiceContainer): Promise<boolean> {
    let id: string
    try {
      id = await this.docker(
        ['create', '--name', c.name, '--label', `${c.label}=${c.fingerprint}`, ...c.create],
        c.env,
      )
    } catch (e) {
      if (TAKEN.test(message(e))) return false
      throw e
    }
    try {
      // The code is copied in, not mounted: a mount names a path of the docker host, and the
      // factory may itself run in a container whose files the host does not have.
      await this.docker(['cp', c.code.from, `${id}:${c.code.to}`])
      await this.docker(['network', 'connect', c.network, id])
      await this.docker(['start', id])
      return true
    } catch (e) {
      if (GONE.test(message(e))) return false
      // half made it is of no use to anyone
      await this.docker(['rm', '-f', id]).catch(() => {})
      throw e
    }
  }

  /** It may stay, when it was started since: whoever calls this looks again. */
  private async remove(id: string, ...force: string[]) {
    await this.docker(['rm', ...force, id]).catch((e) => {
      if (!GONE.test(message(e)) && !STARTED.test(message(e))) throw e
    })
  }

  /**
   * An open run (or install) has this container as its only way out: then it stays. A run is seen
   * by its container, on its own network or on the one all share, and before that container is up
   * by its own network. The gateway's list of open runs is no help: those of a worker that crashed
   * stay on it for as long as they might have taken.
   */
  private async refuseInUse(c: ServiceContainer, id: string) {
    const networks = await this.docker([
      'inspect',
      '--type',
      'container',
      '-f',
      '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}',
      id,
    ]).catch((e) => {
      if (GONE.test(message(e))) return ''
      throw e
    })
    for (const network of networks.split(/\s+/)) {
      const own = RUN_NETWORK.test(network)
      if (!own && network !== c.network) continue
      const on = await this.docker([
        'ps',
        '--filter',
        `network=${network}`,
        '--format',
        '{{.Names}}\t{{.Label "tiller.gateway"}}{{.Label "tiller.registry"}}\t{{.Label "tiller.owner"}}',
      ])
      const used = on.split('\n').some((line) => {
        const [name, service, owner] = line.split('\t')
        // on the shared network: the services of all installations, and what other workers run
        return name && name !== c.name && !service && !(c.owner && owner && owner !== c.owner)
      })
      if (used || (own && (await openInLiveProcess((args) => this.docker(args), network))))
        throw new UserError(
          `${c.what} ${c.name} was started with another key, setting or release, and a run that is still open uses it. Try again when that run has ended, or end it: tiller gateway stop`,
        )
    }
  }

  /** Wait until it answers on its own loopback. */
  private async answers(c: ServiceContainer) {
    const check = `fetch('http://127.0.0.1:${c.port}/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`
    for (let i = 0; i < 40; i++) {
      const ok = await this.docker(['exec', c.name, 'node', '-e', check]).then(
        () => true,
        () => false,
      )
      if (ok) return
      await pause()
    }
    const logs = await this.docker(['logs', '--tail', '20', c.name]).catch(() => '')
    throw new Error(`${c.what} did not come up: ${logs.slice(-500)}`)
  }

  /** The network must have no route out: refuse a same-named one that has. */
  private async network(c: ServiceContainer) {
    const internal = () =>
      this.docker(['network', 'inspect', '-f', '{{.Internal}}', c.network]).catch(() => null)
    let is = await internal()
    // isolated where the daemon can: no address of the docker host on this bridge (docs: trust-boundary.md)
    if (is === null)
      is = await createInternalNetwork((args) => this.docker(args), c.network).then(
        () => 'true',
        // another process may have made it in between
        async (e) => {
          const now = await internal()
          if (now === null) throw e
          return now
        },
      )
    if (is !== 'true')
      throw new Error(
        `docker network ${c.network} exists but is not internal: ${c.clients} on it could reach the internet`,
      )
  }
}
