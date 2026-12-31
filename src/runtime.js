import { chromium } from 'playwright-core'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  Fault,
  check,
  string,
  integer,
  viewport,
  parseURL,
  gate,
  readState,
  persist,
  redact,
} from './policy.js'
import { pageAction } from './page.js'

export const actions = [
  'runtime.status',
  'target.open',
  'target.list',
  'target.switch',
  'target.close',
  'observe.snapshot',
  'observe.screenshot',
  'act.click',
  'act.fill',
  'act.press',
  'act.select',
  'act.scroll',
  'script.evaluate',
]

function executable(config) {
  if (config.executablePath) return config.executablePath
  const paths = {
    chromium: [chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/chromium-browser'],
    chrome: ['/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    msedge: [
      '/usr/bin/microsoft-edge',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
  }
  for (const dir of [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean)) {
    paths.chrome.push(join(dir, 'Google/Chrome/Application/chrome.exe'))
    paths.msedge.push(join(dir, 'Microsoft/Edge/Application/msedge.exe'))
    paths.chromium.push(join(dir, 'Chromium/Application/chrome.exe'))
  }
  const list =
    config.channel && config.channel !== 'auto' ? paths[config.channel] : Object.values(paths).flat()
  return Array.isArray(list) && list.find((p) => existsSync(p))
}

export function createRuntime(options = {}) {
  const config = {
    headless: true,
    timeoutMs: 15000,
    maxTextChars: 12000,
    home: process.env.DSH_HOME || join(homedir(), '.dsh'),
    ...options,
  }
  const sessions = new Map()
  let browser,
    path,
    stopped = false,
    queue = Promise.resolve()

  async function launch() {
    if (browser?.isConnected()) return
    path = executable(config)
    check(path && existsSync(path), '未找到浏览器，请设置 executablePath', 'BROWSER_UNAVAILABLE')
    browser = await chromium
      .launch({ executablePath: path, headless: config.headless, timeout: config.timeoutMs })
      .catch(() => {
        throw new Fault('BROWSER_UNAVAILABLE', '浏览器启动失败，请检查版本和路径')
      })
    browser.once('disconnected', () => sessions.clear())
  }
  async function close(s, t) {
    try {
      await persist(t, config)
    } finally {
      s.tabs.delete(t.id)
      if (s.current === t.id) s.current = [...s.tabs.keys()].at(-1)
      await t.context.close().catch(() => {})
    }
  }
  async function info(t) {
    const url = URL.parse(t.page.url())
    const safe = await sanitize(t, {
      title: await t.page.title(),
      url: url && ['http:', 'https:'].includes(url.protocol) ? url.origin + url.pathname : '',
    })
    return { targetId: t.id, ...safe, authProfile: t.name ?? null }
  }
  async function sanitize(t, data, structured = true) {
    const state = await t.context.storageState()
    return redact(t.initial ? redact(data, t.initial, structured) : data, state, structured)
  }
  async function open(s, a) {
    const url = parseURL(a.url)
    check(a.authProfile === undefined || string(a.authProfile), 'authProfile 需要非空名称')
    check(a.viewport !== null, 'viewport 需为对象')
    const size = viewport(a.viewport ?? config.viewport ?? { width: 1280, height: 800 })
    const auth = await gate(config, url, a.authProfile)
    const initial = auth.profile && (await readState(auth.profile, url.hostname))
    await launch()
    const context = await browser
      .newContext({ viewport: size, storageState: initial, acceptDownloads: false })
      .catch(() => {
        throw new Fault('CONTEXT_ERROR', '无法创建上下文，请检查登录状态格式')
      })
    try {
      context.setDefaultTimeout(config.timeoutMs)
      const page = await context.newPage()
      page.on('popup', (popup) => popup.close().catch(() => {}))
      await page.goto(url.href, { waitUntil: 'domcontentloaded' })
      const t = {
        id: randomUUID(),
        context,
        page,
        initial,
        host: url.hostname,
        ...auth,
        refs: new Map(),
        seq: 0,
      }
      const result = await info(t)
      s.tabs.set(t.id, t)
      s.current = t.id
      return { ...result, ...(auth.warning && { warning: auth.warning }) }
    } catch (e) {
      await context.close().catch(() => {})
      if (e.name === 'TimeoutError') throw e
      throw new Fault('NAVIGATION_FAILED', '打开页面失败，请检查地址和网络')
    }
  }
  async function dispatch(action, a, id) {
    check(!stopped, '运行时已关闭', 'DISPOSED')
    check(string(action), '缺少 action')
    check(actions.includes(action), '不支持该动作', 'UNKNOWN_ACTION')
    check(a && typeof a === 'object' && !Array.isArray(a), 'args 必须是对象')
    check(
      integer(config.timeoutMs) && integer(config.maxTextChars),
      '超时和文本上限须为正整数',
      'INVALID_CONFIG',
    )
    check(a.targetId === undefined || string(a.targetId), 'targetId 需要非空字符串')
    const s = sessions.get(id) ?? { tabs: new Map() }
    if (action === 'runtime.status') {
      await launch()
      return {
        ready: true,
        executablePath: path,
        version: browser.version(),
        headless: config.headless,
        authProfile: s.tabs.get(s.current)?.name ?? null,
        defaultAuthProfile: config.defaultAuthProfile || null,
        targets: s.tabs.size,
      }
    }
    if (action === 'target.open') {
      const result = await open(s, a)
      sessions.set(id, s)
      return result
    }
    if (action === 'target.list')
      return { current: s.current ?? null, targets: await Promise.all([...s.tabs.values()].map(info)) }
    if (action === 'target.switch') check(string(a.targetId), '缺少 targetId')
    const t = s.tabs.get(a.targetId ?? s.current)
    check(t, '当前会话不存在该标签页，请先 target.open 或 target.list', 'TARGET_NOT_FOUND')
    if (action === 'target.close') {
      await close(s, t)
      if (!s.tabs.size) sessions.delete(id)
      return { targetId: t.id, closed: true }
    }
    if (action === 'target.switch') {
      await t.page.bringToFront()
      s.current = t.id
      return info(t)
    }
    try {
      const before = action === 'script.evaluate' ? await t.context.storageState() : null
      const result = await pageAction(t, action, a, config)
      if (action === 'observe.snapshot') {
        const safe = await sanitize(t, result)
        safe.text = safe.text.slice(0, config.maxTextChars)
        return { ...(await info(t)), ...safe }
      }
      return action === 'script.evaluate' ? await sanitize(t, redact(result, before), false) : result
    } catch (e) {
      if (e instanceof Fault && e.detail.hint) e.detail.hint = await sanitize(t, e.detail.hint)
      throw e
    }
  }
  function enqueue(fn) {
    const next = queue.then(fn)
    queue = next.catch(() => {})
    return next
  }
  return {
    call(input, id = 'shared') {
      return enqueue(async () => {
        const action = input?.action
        try {
          const result = await dispatch(action, input?.args === undefined ? {} : input.args, id)
          return { ok: true, action, result }
        } catch (e) {
          const error =
            e instanceof Fault
              ? e.detail
              : e?.name === 'TimeoutError'
                ? { code: 'TIMEOUT', message: '操作超时，请检查元素是否可见、可操作' }
                : { code: 'ACTION_FAILED', message: '操作失败，请检查参数、页面状态和元素类型' }
          return { ok: false, action: actions.includes(action) ? action : null, error }
        }
      })
    },
    dispose() {
      stopped = true
      return enqueue(async () => {
        for (const s of sessions.values())
          for (const t of s.tabs.values()) {
            await close(s, t).catch(() => console.warn('[browser-ours] 状态保存失败，已关闭上下文'))
          }
        sessions.clear()
        await browser?.close().catch(() => {})
      })
    },
  }
}
