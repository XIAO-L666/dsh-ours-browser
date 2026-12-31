import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRuntime } from './src/runtime.js'
import { gate, merge, privateHost, redact } from './src/policy.js'

const config = {
  defaultAuthProfile: 'test',
  authProfiles: {
    test: {
      allowedDomains: ['example.org', '127.0.0.1'],
      storageStatePath: join(tmpdir(), 'unused.state.json'),
    },
  },
}
const rt = createRuntime(config)
for (const [title, action, args, code] of [
  ['missing action', undefined, {}, 'INVALID_ARGUMENT'],
  ['unknown', 'unknown', {}, 'UNKNOWN_ACTION'],
  ['invalid args', 'target.list', [], 'INVALID_ARGUMENT'],
  ['missing url', 'target.open', {}, 'INVALID_ARGUMENT'],
  ['bad viewport', 'target.open', { url: 'http://localhost', viewport: {} }, 'INVALID_ARGUMENT'],
  ['profile type', 'target.open', { url: 'http://localhost', authProfile: 3 }, 'INVALID_ARGUMENT'],
  ['private profile', 'target.open', { url: 'http://127.0.0.1' }, 'PRIVATE_HOST'],
  ['switch id', 'target.switch', {}, 'INVALID_ARGUMENT'],
  ['no tab', 'target.close', {}, 'TARGET_NOT_FOUND'],
  ...['file:///a', 'javascript:1', 'data:,x', 'bad', 'https://a:b@localhost'].map((url) => [
    url.split(':')[0],
    'target.open',
    { url },
    'INVALID_URL',
  ]),
])
  test(title, async () => {
    const res = await rt.call({ action, args })
    assert.deepEqual(Object.keys(res), ['ok', 'action', 'error'])
    assert.equal(res.ok, false)
    assert.equal(res.error.code, code)
    assert.ok(res.error.message)
  })
test('empty list envelope', async () =>
  assert.deepEqual(await rt.call({ action: 'target.list' }), {
    ok: true,
    action: 'target.list',
    result: { current: null, targets: [] },
  }))
for (const host of [
  'localhost',
  'x.localhost',
  '127.2.3.4',
  '10.1.2.3',
  '172.16.0.1',
  '192.168.1.2',
  '169.254.0.1',
  '[::1]',
  '[fd00::2]',
  '[::ffff:7f00:1]',
])
  test('private ' + host, async () => assert.equal(await privateHost(host), true))
test('public literal', async () => assert.equal(await privateHost('8.8.8.8'), false))
test('exact default', async () =>
  assert.equal(
    (await gate({ ...config, allowPrivateHosts: true }, new URL('https://EXAMPLE.org'))).name,
    'test',
  ))
for (const host of ['example.org.invalid', 'other.example.org', 'notexample.org'])
  test('deny ' + host, async () => assert.ok((await gate(config, new URL('https://' + host))).warning))
test('unknown profile', async () =>
  assert.ok((await gate(config, new URL('http://localhost'), 'absent')).warning))
test('redact nested state, keys and headers', () => {
  const fake = crypto.randomUUID()
  const local = 'local-secret-0123456789'
  const data = redact(
    { [fake]: [fake, 'Bearer abc', 'token=abc', 'count 3682'], password: 'abc', more: local },
    { cookies: [{ value: fake }], origins: [{ localStorage: [{ value: local }] }] },
  )
  for (const word of [fake, 'abc', local]) assert.ok(!JSON.stringify(data).includes(word))
})
test('redact keeps short non-secret values', () => {
  const data = redact(
    '播放 3682 2.3万 6 个',
    {
      cookies: [{ value: '2' }, { value: '3682' }, { value: '1' }, { value: '3682' }],
      origins: [{ localStorage: [{ value: '6' }] }],
    },
  )
  assert.equal(data, '播放 3682 2.3万 6 个')
})
test('merge replaces only the current host', () => {
  const existing = {
    cookies: [
      { name: 'shared', domain: '.example.org', path: '/', value: 'old-shared' },
      { name: 'own', domain: 'example.org', path: '/', value: 'old-own' },
      { name: 'other', domain: 'other.example.org', path: '/', value: 'keep-other' },
      { name: 'sub', domain: 'sub.example.org', path: '/', value: 'keep-sub' },
    ],
    origins: [
      { origin: 'https://example.org', localStorage: [{ name: 'a', value: 'old' }] },
      { origin: 'https://other.example.org', localStorage: [{ name: 'b', value: 'keep' }] },
    ],
  }
  const fresh = {
    cookies: [
      { name: 'shared', domain: '.example.org', path: '/', value: 'new-shared' },
      { name: 'own', domain: 'example.org', path: '/', value: 'new-own' },
    ],
    origins: [{ origin: 'https://example.org', localStorage: [{ name: 'a', value: 'new' }] }],
  }
  const out = merge(existing, fresh, 'example.org')
  assert.deepEqual(
    out.cookies.map((c) => c.name + '=' + c.value).sort(),
    ['other=keep-other', 'own=new-own', 'shared=new-shared', 'sub=keep-sub'],
  )
  assert.deepEqual(out.origins.map((o) => o.origin).sort(), [
    'https://example.org',
    'https://other.example.org',
  ])
  assert.equal(
    out.origins.find((o) => o.origin === 'https://example.org').localStorage[0].value,
    'new',
  )
  assert.deepEqual(
    merge(out, { cookies: [], origins: [] }, 'example.org')
      .cookies.map((c) => c.name)
      .sort(),
    ['other', 'sub'],
  )
})
test('dispose', async () => {
  const instance = createRuntime()
  await instance.dispose()
  assert.equal((await instance.call({ action: 'target.list' })).error.code, 'DISPOSED')
})
