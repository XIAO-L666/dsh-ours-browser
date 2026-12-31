import { BlockList, isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { dirname, isAbsolute } from 'node:path'
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

export class Fault extends Error {
  constructor(code, message, hint) {
    super(message)
    this.detail = { code, message, ...(hint && { hint }) }
  }
}
export function check(ok, message, code = 'INVALID_ARGUMENT') {
  if (!ok) throw new Fault(code, message)
}
export const string = (v) => typeof v === 'string' && !!v.trim()
export const integer = (v) => Number.isSafeInteger(v) && v > 0
export function viewport(v) {
  check(
    integer(v?.width) && integer(v?.height) && Math.max(v.width, v.height) <= 8192,
    'viewport.width/height 应为 1–8192 的整数',
  )
  return { width: v.width, height: v.height }
}
export function parseURL(value) {
  check(string(value), '缺少 url')
  const url = URL.parse(value)
  check(
    url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password,
    '仅接受不含用户信息的 HTTP(S) URL',
    'INVALID_URL',
  )
  return url
}

const blocked = new BlockList()
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/3',
  '::/96',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
  '64:ff9b::/96',
]) {
  const [ip, bits] = cidr.split('/')
  blocked.addSubnet(ip, Number(bits), isIP(ip) === 6 ? 'ipv6' : 'ipv4')
}
export async function privateHost(host) {
  host = host
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  if (/(^|\.)(localhost|local|internal|lan)$/.test(host)) return true
  const ips = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => [])
  return (
    !ips.length ||
    ips.some(({ address }) => blocked.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4'))
  )
}
export async function gate(config, url, name = config.defaultAuthProfile) {
  if (!name) return { warning: '未指定登录配置，使用空白上下文' }
  const profiles = config.authProfiles ?? {}
  const profile = Object.hasOwn(profiles, name) && profiles[name]
  if (!profile) return { warning: '登录配置不存在，使用空白上下文' }
  if (!profile.allowedDomains?.some((d) => d.toLowerCase() === url.hostname))
    return { warning: '主机不在 allowedDomains，使用空白上下文' }
  check(
    config.allowPrivateHosts === true || !(await privateHost(url.hostname)),
    '登录配置禁止用于私网或无法解析的主机',
    'PRIVATE_HOST',
  )
  check(
    string(profile.storageStatePath) && isAbsolute(profile.storageStatePath),
    'storageStatePath 必须为绝对路径',
    'AUTH_CONFIG',
  )
  return { profile, name }
}

function applies(c, host) {
  return (
    c.domain === host ||
    (typeof c.domain === 'string' &&
      c.domain.startsWith('.') &&
      (host === c.domain.slice(1) || host.endsWith(c.domain)))
  )
}
function originHost(o) {
  try {
    return parseURL(o.origin).hostname
  } catch {
    return null
  }
}
// Keep only state applicable to this host, even for a shared multi-site file.
function scoped(state, host) {
  return {
    cookies: (state.cookies ?? []).filter((c) => applies(c, host)),
    origins: (state.origins ?? []).filter((o) => originHost(o) === host),
  }
}
// Replace only this host's state on write-back; keep entries for other hosts in a shared file.
export function merge(existing, state, host) {
  const fresh = scoped(state, host)
  return {
    cookies: [...(existing.cookies ?? []).filter((c) => !applies(c, host)), ...fresh.cookies],
    origins: [...(existing.origins ?? []).filter((o) => originHost(o) !== host), ...fresh.origins],
  }
}
export async function readState(profile, host) {
  try {
    return scoped(JSON.parse(await readFile(profile.storageStatePath, 'utf8')), host)
  } catch (e) {
    if (e.code === 'ENOENT' && profile.persistState) return undefined
    throw new Fault('STATE_READ', '无法读取登录状态，请检查文件及格式')
  }
}
export async function persist(t, config) {
  if (!t.profile?.persistState) return
  const url = URL.parse(t.page.url())
  check(
    url?.hostname === t.host && ['http:', 'https:'].includes(url.protocol),
    '页面已离开初始主机，跳过保存',
    'STATE_HOST',
  )
  await gate(config, url, t.name)
  const path = t.profile.storageStatePath
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    let existing = { cookies: [], origins: [] }
    try {
      existing = JSON.parse(await readFile(path, 'utf8'))
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    const state = merge(existing, await t.context.storageState(), t.host)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
    await rename(tmp, path)
  } catch {
    await unlink(tmp).catch(() => {})
    throw new Fault('STATE_WRITE', '登录状态保存失败，请检查写入权限')
  }
}

export function redact(value, state, structured = false) {
  const secrets = new Set(
    [
      ...state.cookies.map((c) => c.value),
      ...state.origins.flatMap((o) => o.localStorage.map((s) => s.value)),
    ].filter((v) => typeof v === 'string' && v.length >= 8),
  )
  function clean(s) {
    s = s.replace(
      /((?:cookie|password|authorization|[\w-]{0,64}token)\s*[:=]\s*|Bearer\s+)[^\n]+/gi,
      '[hidden]',
    )
    for (const secret of secrets) {
      if (s.includes(secret)) s = s.replaceAll(secret, '[hidden]')
      if (s.length > 200000) return '[hidden]'
    }
    return s
  }
  function visit(v) {
    if (typeof v === 'string') return clean(v)
    if (!v || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map(visit)
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        structured ? k : clean(k),
        structured && k === 'ref'
          ? x
          : /cookie|token|password|authorization|storageState/i.test(k)
            ? '[hidden]'
            : visit(x),
      ]),
    )
  }
  return visit(value)
}
