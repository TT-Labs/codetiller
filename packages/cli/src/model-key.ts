// The model key from the environment, and where it came from. No environment is read on import:
// dotenv.ts runs `useSubscriptionToken` before the other modules load.

/** What doctor says of a Claude subscription token. */
export const SUBSCRIPTION_NOTE =
  'a Claude subscription token: for your own use only, a team runs on an API key'

/**
 * A Claude subscription token (`claude setup-token`) in place of an API key: the gateway sends it
 * the way it has to go. Only for one person's own use; a team runs on an API key. Records in
 * TILLER_MODEL_KEY_SOURCE that the key is a subscription token, so doctor does not have to tell
 * it by its prefix.
 */
export function useSubscriptionToken(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.ANTHROPIC_API_KEY && env.CLAUDE_CODE_OAUTH_TOKEN) {
    env.ANTHROPIC_API_KEY = env.CLAUDE_CODE_OAUTH_TOKEN
    env.TILLER_MODEL_KEY_SOURCE = 'subscription'
  }
}

/** doctor's model key check: the note on a subscription token, else whether a key is set. */
export function modelKeyStatus(env: NodeJS.ProcessEnv = process.env): boolean | string {
  const key = env.ANTHROPIC_API_KEY
  if (!key) return false
  if (env.TILLER_MODEL_KEY_SOURCE === 'subscription' || key.startsWith('sk-ant-oat'))
    return SUBSCRIPTION_NOTE
  return true
}
