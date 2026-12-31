import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRuntime } from './src/runtime.js'

const nonce = randomUUID()
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(
    '<!doctype html><title>Local smoke</title>' +
      String.raw`
  <style>body{margin:50px;background:#eef4f7;color:#163244;font:22px system-ui}
  button,input,select{padding:12px;font:inherit;border:1px solid teal;border-radius:8px}
  button{background:#086965;color:white} form{margin:20px 0}</style>
  <h1>Browser · local smoke</h1>
  <button onclick="this.textContent='Clicked'">Click me</button>
  <form onsubmit="event.preventDefault();document.querySelector('output').textContent=this.q.value">
    <label>Query <input name=q placeholder="Topic"></label><output></output>
  </form>
  <select aria-label="Color"><option value="a">Blue</option><option value="b">Green</option></select>
  <p id="login"></p><div style="height:1800px"></div><button>Bottom</button>
  <script>
    const secret='` +
      nonce +
      `'
    document.querySelector('#login').textContent=document.cookie.includes(secret)&&localStorage.getItem('demo')===secret?'Signed in':'Guest'
    function signIn(){document.cookie='demo='+secret+';path=/';localStorage.setItem('demo',secret);return true}
  </script>`,
  )
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port + '/'
const dir = await mkdtemp(join(tmpdir(), 'ours-'))
const storageStatePath = join(dir, 'test.json')
const profile = { storageStatePath, allowedDomains: ['127.0.0.1'], persistState: true }
const config = {
  timeoutMs: 2200,
  maxTextChars: 32,
  allowPrivateHosts: true,
  snapshotDir: resolve('_smoke-out'),
  authProfiles: {
    save: profile,
    load: { ...profile, persistState: false },
    other: { ...profile, allowedDomains: ['localhost'] },
  },
}
const rt = createRuntime(config)
let passed = 0
function verify(title, condition) {
  assert.ok(condition, title)
  console.log(++passed, title)
}
async function run(action, args = {}, code, session = 'A') {
  const res = await rt.call({ action, args }, session)
  assert.ok(!JSON.stringify(res).includes(nonce), 'secret leaked')
  assert.equal(res.action, action)
  if (code) {
    assert.equal(res.error?.code, code)
    return res.error
  }
  assert.ok(res.ok, action + ' ' + res.error?.code)
  return res.result
}
const js = (expression) => run('script.evaluate', { expression })
const login = () => js('document.querySelector("#login").innerText')
const open = (authProfile) => run('target.open', { url, authProfile })
try {
  const status = await run('runtime.status')
  console.log(status.executablePath, status.version)
  verify('ready', status.ready)
  const tab = await open()
  verify('open', tab.title === 'Local smoke' && tab.warning)
  const s = await run('observe.snapshot')
  const ref = (name) => s.elements.find((el) => el.name === name).ref
  verify('snapshot', s.text.length === 32 && s.truncated && s.url === url)
  await run('act.click', { ref: ref('Click me') })
  verify('click', (await js('document.querySelector("button").innerText')) === 'Clicked')
  await run('act.fill', { ref: ref('Query'), value: 'Success' })
  verify('fill', (await js('document.querySelector("input").value')) === 'Success')
  await run('act.press', { key: 'Enter' })
  verify('submit', (await js('document.querySelector("output").value')) === 'Success')
  await run('act.select', { ref: ref('Color'), value: 'b' })
  verify('select', (await js('document.querySelector("select").value')) === 'b')
  const { path } = await run('observe.screenshot', { fullPage: true })
  const bytes = await readFile(path)
  console.log(path, bytes.length, bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  verify(
    'PNG',
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.readUInt32BE(16) === 1280 &&
      bytes.readUInt32BE(20) > 1800,
  )
  await run('act.scroll', { deltaY: 120 })
  verify('scroll', (await js('scrollY')) === 120)
  await run('act.scroll', { toRef: ref('Bottom') })
  verify('toRef', (await js('scrollY')) > 1000)
  verify(
    'ambiguous',
    (await run('act.click', { selector: 'button' }, 'AMBIGUOUS_ELEMENT')).hint.includes('Clicked'),
  )
  verify(
    'missing',
    (await run('act.click', { text: 'absent' }, 'ELEMENT_NOT_FOUND')).hint.includes('Bottom'),
  )
  await run('observe.snapshot')
  verify('stale', await run('act.click', { ref: ref('Bottom') }, 'STALE_REF'))
  verify('path guard', await run('observe.screenshot', { path: '../test.png' }, 'INVALID_ARGUMENT'))
  verify('script JSON', (await js('Promise.resolve({n:2})')).n === 2)
  for (const [expression, code] of [
    ['1n', 'NOT_SERIALIZABLE'],
    ['undefined', 'NOT_SERIALIZABLE'],
    ['document.cookie', 'SENSITIVE_EXPRESSION'],
    ['invalid(', 'SCRIPT_ERROR'],
    ['new Promise(()=>{})', 'TIMEOUT'],
  ])
    verify(code, await run('script.evaluate', { expression }, code))
  verify(
    'sync timeout',
    await run('script.evaluate', { expression: '(()=>{while(true){}})()' }, 'TIMEOUT'),
  )
  verify('recovery', (await js('3+4')) === 7)
  await run('act.fill', { placeholder: 'Topic', value: 'updated' })
  await run('act.click', { role: 'button', name: 'Clicked' })
  verify('role + placeholder', (await js('document.querySelector("input").value')) === 'updated')
  verify(
    'session isolation',
    await run('target.close', { targetId: tab.targetId }, 'TARGET_NOT_FOUND', 'B'),
  )
  const extra = await open()
  verify('list', (await run('target.list')).targets.length === 2)
  verify('switch', (await run('target.switch', { targetId: tab.targetId })).targetId === tab.targetId)
  verify(
    'close',
    (await run('target.close')).closed && (await run('target.list')).current === extra.targetId,
  )
  await run('target.close')
  await open('save')
  verify('login', (await login()) === 'Guest' && (await js('signIn()')))
  verify('redact', (await js('secret')) === '[hidden]')
  await run('target.close')
  verify('state saved', (await stat(storageStatePath)).size > 0)
  await open('save')
  verify('cookie + localStorage restored', (await login()) === 'Signed in')
  await run('target.close')
  verify('domain mismatch', (await open('other')).warning && (await login()) === 'Guest')
  await run('target.close')
  const before = await stat(storageStatePath)
  await open('save')
  await js('location.href="about:blank"')
  await new Promise((resolve) => setTimeout(resolve, 150))
  verify('write host gate', await run('target.close', {}, 'STATE_HOST'))
  verify('denied write unchanged', (await stat(storageStatePath)).mtimeMs === before.mtimeMs)
  await open('load')
  verify('read only load', (await login()) === 'Signed in')
  await run('target.close')
  verify('read only mtime', (await stat(storageStatePath)).mtimeMs === before.mtimeMs)
  await open('save')
  await rt.dispose()
  verify('dispose persisted', (await stat(storageStatePath)).mtimeMs > before.mtimeMs)
  console.log('PASS', passed)
} finally {
  await rt.dispose()
  server.close()
  await rm(dir, { recursive: true, force: true })
}
