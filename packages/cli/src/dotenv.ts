// Secrets (ANTHROPIC_API_KEY) and settings from the gitignored .env of the working dir; the real
// environment wins. Imported first: modules read the environment when they load.
try {
  process.loadEnvFile('.env')
} catch {}
// A Claude subscription token (`claude setup-token`) in place of an API key: the gateway sends it
// the way it has to go. Only for one person's own use; a team runs on an API key.
if (!process.env.ANTHROPIC_API_KEY && process.env.CLAUDE_CODE_OAUTH_TOKEN)
  process.env.ANTHROPIC_API_KEY = process.env.CLAUDE_CODE_OAUTH_TOKEN
