const KEY = 'tiller-token'
const HEADER = 'x-tiller-token'

/**
 * The API token arrives once in the link `tiller ui` prints, in the fragment (`/#token=…`): a
 * browser never sends the fragment, so the token is in no access log of a proxy on the way. It is
 * kept in this origin's storage (the port is part of the origin, so no other local app sees it)
 * and taken out of the address so it does not end up in history or a shared screenshot. A token
 * in the query (`?token=`) is not read, only removed.
 */
function fromLocation(): string | null {
  const url = new URL(location.href)
  const token = /^#token=([^&#]+)$/.exec(url.hash)?.[1]
  // a link of the old form: the token is not taken, and does not stay in the address either
  const old = url.searchParams.has('token')
  url.searchParams.delete('token')
  if (!token && !old) return null
  history.replaceState(history.state, '', url.pathname + url.search + (token ? '' : url.hash))
  if (!token) return null
  try {
    return decodeURIComponent(token)
  } catch {
    // not a token `tiller ui` printed: the page asks for one
    return null
  }
}

const read = () => {
  try {
    return localStorage.getItem(KEY)
  } catch {
    return null
  }
}

let token = fromLocation() ?? read()
if (token) setToken(token)

export function setToken(value: string) {
  token = value.trim()
  try {
    localStorage.setItem(KEY, token)
  } catch {
    // private mode: the token lives as long as the page
  }
}

/** sent with every API call */
export const authHeaders = (): Record<string, string> => (token ? { [HEADER]: token } : {})
