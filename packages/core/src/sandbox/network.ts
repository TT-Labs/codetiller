/**
 * The docker bridge option that gives an internal network no address on the docker host
 * (docker 28.0 and later). Without it the host has an address on that bridge (`.1`), and on Linux
 * a host service listening on any address, or on 0.0.0.0, answers containers that connect to it:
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
 * network without it.
 */
export async function createInternalNetwork(
  docker: (args: string[]) => Promise<string>,
  name: string,
): Promise<boolean> {
  const version = await docker(['version', '-f', '{{.Server.Version}}']).catch(() => '')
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
      () => false,
    )
    if (made) return true
  }
  await docker(['network', 'create', '--internal', name])
  return false
}
