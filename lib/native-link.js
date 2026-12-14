import { randomBytes, timingSafeEqual } from 'node:crypto'

// Per suite instance, not a DSH login. DSH still performs the connection/source
// checks. Only a verified native request may use the non-browser admission path.
const hudRead = /^\/(?:x-radar\/(?:radar|seen|clear-done|approval-decide|question-answer|jump|jump-status|open-agent|retry|hide-run|hide-session)|agent-bridge\/runs\/[\w-]+|dsh-judge\/verdict|office-artifacts\/open)$/u
const internalRead = /^\/agent-bridge\/(?:approvals|runs\/[\w-]+)$/u
const internalWrite = /^\/agent-bridge\/(?:approvals\/[^/]+|runs)$/u
const key = () => randomBytes(32).toString('hex')
function matches(actual, expected) {
  return !!expected && typeof actual === 'string' && /^[a-f0-9]{64}$/u.test(actual) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

export function createNativeLink(portNow) {
  let internal = key(), hud
  function auth({ headers, method, url, transport, socket }) {
    const value = headers['x-radar-native']
    if (value === undefined) return 'required'
    const port = portNow()
    if (!internal || !port || transport !== 'http' || socket?.remoteAddress !== '127.0.0.1' ||
        socket.localPort !== port || headers.host !== `127.0.0.1:${port}` || headers.origin ||
        headers['sec-fetch-site'] || headers.cookie || headers.authorization) return 'deny'
    if (method === 'GET' && hudRead.test(url.pathname) && matches(value, hud)) return 'anonymous'
    if (((method === 'GET' && internalRead.test(url.pathname)) ||
        (method === 'POST' && internalWrite.test(url.pathname))) && matches(value, internal)) return 'anonymous'
    return 'deny'
  }
  function attach(child) {
    const pipe = child.stdin
    const proof = key()
    hud = proof
    function revoke() { if (hud === proof) hud = undefined }
    child.once('exit', revoke)
    child.once('error', revoke)
    pipe.once('error', revoke)
    pipe.end(`${portNow()}:${proof}\n`)
  }
  function bridgeFetch(input, options = {}) {
    const url = new URL(input), method = options.method ?? 'GET'
    if (!internal || url.origin !== `http://127.0.0.1:${portNow()}` || url.username || url.password ||
        !((method === 'GET' && internalRead.test(url.pathname)) || (method === 'POST' && internalWrite.test(url.pathname)))) {
      throw new Error('Invalid suite bridge destination')
    }
    return fetch(url, { ...options, headers: { ...options.headers, 'x-radar-native': internal }, redirect: 'error' })
  }
  return { auth, attach, bridgeFetch, dispose() { internal = undefined; hud = undefined } }
}
