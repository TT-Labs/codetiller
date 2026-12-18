import type { RunManifest } from './manifest.js'

type Env = Record<string, string | undefined>

/**
 * The codetiller version, as `tiller --version` prints it: `TILLER_VERSION`, which a release
 * stamps into the factory image (images/factory/Dockerfile), else `dev` for a checkout. The
 * version in package.json is not it: the workspace never bumps it.
 */
export const factoryVersion = (env: Env = process.env) => env.TILLER_VERSION || 'dev'

/**
 * What the run manifest records of the codetiller doing the work. A release image carries no
 * `.git`: its commit is `TILLER_COMMIT`, stamped at build time, and it is clean by construction.
 * A checkout says its own commit and whether it has uncommitted changes (`checkout`, null when it
 * is not a git checkout either).
 */
export async function factoryBuild(
  checkout: () => Promise<{ commit: string; dirty: boolean } | null>,
  env: Env = process.env,
): Promise<RunManifest['factory']> {
  const version = factoryVersion(env)
  if (env.TILLER_COMMIT) return { version, commit: env.TILLER_COMMIT, dirty: false }
  const git = await checkout().catch(() => null)
  return { version, commit: git?.commit ?? null, dirty: git?.dirty ?? false }
}
