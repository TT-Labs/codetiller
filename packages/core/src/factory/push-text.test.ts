import { expect, it } from 'vitest'
import { PushRefused, pushReason, pushRefusedText, workflowRefusal } from './push-text.js'

// what git prints when GitHub refuses a workflow change from an app (T-13)
const GITHUB_APP = [
  'To https://github.com/acme/infra.git',
  ' ! [remote rejected] tiller/t-13-kubernetes -> tiller/t-13-kubernetes (refusing to allow a GitHub App to create or update workflow `.github/workflows/release.yml` without `workflows` permission)',
  "error: failed to push some refs to 'https://github.com/acme/infra.git'",
  '',
].join('\n')

it('keeps what the remote said and drops progress lines', () => {
  const reason = pushReason(`${GITHUB_APP}hint: Updates were rejected\n`)
  expect(reason).toContain('(refusing to allow a GitHub App')
  expect(reason).toContain('error: failed to push some refs')
  expect(reason).not.toContain('To https://')
  expect(reason).not.toContain('hint:')
  expect(pushReason('')).toBe('')
})

it('cuts a very long reason at its end, never the start where the reason is', () => {
  const reason = pushReason(`remote: first\n${'remote: x\n'.repeat(500)}`)
  expect(reason.startsWith('remote: first')).toBe(true)
  expect(reason.length).toBeLessThan(2100)
})

it('recognises the workflow refusal and the files it names', () => {
  expect(workflowRefusal(GITHUB_APP)).toEqual({
    pusher: 'a GitHub App',
    files: ['.github/workflows/release.yml'],
  })
  const token =
    ' ! [remote rejected] b -> b (refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)'
  expect(workflowRefusal(token)?.pusher).toBe('a Personal Access Token')
  expect(workflowRefusal(' ! [remote rejected] b -> b (pre-receive hook declined)')).toBeUndefined()
})

it('says a workflow refusal in words with what to do next', () => {
  const text = pushRefusedText(new PushRefused(pushReason(GITHUB_APP)), 'T-13')
  expect(text).toContain('the change touches `.github/workflows/release.yml`')
  expect(text).toContain("the factory's GitHub App")
  expect(text).toContain('`tiller task diff T-13`')
  expect(text).toContain('Workflows permission')
  expect(text).toContain('secrets')
  // GitHub's own words stay
  expect(text).toContain('without `workflows` permission')
})

it('a token gets the scope, not the app permission', () => {
  const e = new PushRefused(
    '! [remote rejected] b -> b (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)',
  )
  const text = pushRefusedText(e, 'T-2')
  expect(text).toContain("the factory's GitHub token")
  expect(text).toContain('`workflow` scope')
})

it('any other refusal is the remote reason as given', () => {
  const e = new PushRefused('remote: no\n ! [remote rejected] b -> b (pre-receive hook declined)')
  expect(pushRefusedText(e, 'T-1')).toBe(
    'push refused by the remote:\nremote: no\n ! [remote rejected] b -> b (pre-receive hook declined)',
  )
})
