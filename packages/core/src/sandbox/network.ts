/**
 * The docker bridge option that gives an internal network no address on the docker host
 * (docker 28.0 and later). Without it the host has an address on that bridge (`.1`), and on Linux
 * a host service listening on 0.0.0.0, or on that address, answers containers that connect to it:
 * a local model server's own API, with no run token in the way.
 */
export const ISOLATED_GATEWAY = 'com.docker.network.bridge.gateway_mode_ipv4=isolated'

/** Does a docker daemon of this version (`docker version -f {{.Server.Version}}`) know `isolated`? */
export function supportsIsolatedGateway(serverVersion: string): boolean {
  const major = /^v?(\d+)\./.exec(serverVersion.trim())?.[1]
  return major !== undefined && Number(major) >= 28
}

/**
 * Create an internal network (no route out), with the docker host out of its reach where the
 * daemon supports that; returns whether it does. A daemon that refuses the option gets the
 * network without it, and since that network stays, a daemon of 28 or later that refuses is
 * logged: one line, with docker's reason.
 */
export async function createInternalNetwork(
  docker: (args: string[]) => Promise<string>,
  name: string,
  log: (message: string) => void = (m) => console.warn(m),
): Promise<boolean> {
  const version = await docker(['version', '-f', '{{.Server.Version}}']).catch(() => '')
  // docker's reason when a daemon that knows the option refused it
  let refused: string | undefined
  if (supportsIsolatedGateway(version)) {
    const made = await docker([
      'network',
      'create',
      '--internal',
      '-o',
      ISOLATED_GATEWAY,
      name,
    ]).then(
      () => true,
      (e: unknown) => {
        refused = (e instanceof Error ? e.message : String(e)).trim().split('\n')[0]
        return false
      },
    )
    if (made) return true
  }
  await docker(['network', 'create', '--internal', name])
  // said once the network without the option exists: it stays until removed
  if (refused !== undefined)
    log(
      `docker ${version.trim()} refused an isolated network ${name} (${refused}): created it without ${ISOLATED_GATEWAY}, the docker host has an address on it; it stays until removed (docs: configuration.md)`,
    )
  return false
}
