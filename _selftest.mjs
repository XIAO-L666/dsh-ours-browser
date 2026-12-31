import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRuntime } from './src/runtime.js'
import { gate, privateHost, redact } from './src/policy.js'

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
  const data = redact(
    { [fake]: [fake, 'Bearer abc', 'token=abc'], password: 'abc', more: 'xyz' },
    { cookies: [{ value: fake }], origins: [{ localStorage: [{ value: 'xyz' }] }] },
  )
  for (const word of [fake, 'abc', 'xyz']) assert.ok(!JSON.stringify(data).includes(word))
})
test('dispose', async () => {
  const instance = createRuntime()
  await instance.dispose()
  assert.equal((await instance.call({ action: 'target.list' })).error.code, 'DISPOSED')
})
