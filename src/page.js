import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve, basename, isAbsolute } from 'node:path'
import { check, string, Fault } from './policy.js'

const interactive =
  'a[href],button,input:not([type=hidden]),textarea,select,summary,[contenteditable=true],[role],[tabindex]'
function describe(el) {
  const name =
    el.getAttribute('aria-label') ||
    el
      .getAttribute('aria-labelledby')
      ?.split(/\s+/)
      .map((id) => document.getElementById(id)?.innerText)
      .join(' ') ||
    el.labels?.[0]?.innerText ||
    el.innerText ||
    el.alt ||
    el.placeholder ||
    el.title ||
    (['button', 'submit'].includes(el.type) && el.value) ||
    ''
  const role =
    el.getAttribute('role') ||
    {
      A: 'link',
      BUTTON: 'button',
      SELECT: 'combobox',
      TEXTAREA: 'textbox',
      INPUT:
        {
          checkbox: 'checkbox',
          radio: 'radio',
          submit: 'button',
          button: 'button',
          range: 'slider',
          number: 'spinbutton',
        }[el.type] || 'textbox',
    }[el.tagName] ||
    el.tagName.toLowerCase()
  return { role, name: name.trim().slice(0, 160) }
}
async function snapshot(t, limit) {
  await Promise.all([...t.refs.values()].map((h) => h.dispose().catch(() => {})))
  t.refs.clear()
  const elements = []
  const nodes = await t.page.locator(':is(' + interactive + '):visible').elementHandles()
  for (const h of nodes.slice(0, 200)) {
    const ref = 'e' + ++t.seq + '-' + t.id.slice(0, 8)
    t.refs.set(ref, h)
    elements.push({ ref, ...(await h.evaluate(describe)) })
  }
  for (const h of nodes.slice(200)) await h.dispose()
  const text = await t.page.evaluate((n) => (document.body?.innerText || '').slice(0, n + 1), limit)
  return { text: text.slice(0, limit), elements, truncated: text.length > limit || nodes.length > 200 }
}
async function locate(t, a) {
  const keys = ['ref', 'selector', 'text', 'label', 'placeholder', 'role'].filter(
    (k) => a[k] !== undefined,
  )
  check(
    keys.length === 1 && string(a[keys[0]]),
    '请提供一种定位方式 ref/selector/text/label/placeholder/role+name',
  )
  const p = t.page
  if (a.ref) {
    const h = t.refs.get(a.ref)
    check(
      h && (await h.evaluate((el) => el.isConnected).catch(() => false)),
      'ref 不存在或已过期，请重新 observe.snapshot',
      'STALE_REF',
    )
    return h
  }
  if (a.role) check(string(a.name), 'role 需要 name')
  const exact = { exact: true }
  const loc = a.selector
    ? p.locator(a.selector)
    : a.text
      ? p.getByText(a.text, exact)
      : a.label
        ? p.getByLabel(a.label, exact)
        : a.placeholder
          ? p.getByPlaceholder(a.placeholder, exact)
          : p.getByRole(a.role, { name: a.name, ...exact })
  const count = await loc.count().catch(() => {
    throw new Fault('INVALID_SELECTOR', '定位表达式无效')
  })
  if (count !== 1) {
    const sample = count ? loc : p.locator(':is(' + interactive + '):visible')
    const names = []
    for (let i = 0; i < Math.min(5, await sample.count()); i++) {
      const item = await sample
        .nth(i)
        .evaluate(describe, undefined, { timeout: 500 })
        .catch(() => null)
      if (item) names.push(item.role + ' ' + item.name)
    }
    throw new Fault(
      count ? 'AMBIGUOUS_ELEMENT' : 'ELEMENT_NOT_FOUND',
      count ? '匹配到多个元素' : '未找到元素',
      '请使用最新快照的 ref。候选：' + (names.join(' / ') || '无'),
    )
  }
  return loc
}

async function evaluate(t, source, ms) {
  check(string(source), '缺少 expression')
  check(
    !/cookie|(?:local|session)Storage|indexedDB|authorization|password|token/i.test(source),
    '禁止读取凭据或浏览器存储',
    'SENSITIVE_EXPRESSION',
  )
  const cdp = await t.context.newCDPSession(t.page)
  let timer
  try {
    // Validate inside the renderer before CDP can silently drop unsupported values.
    const expression =
      '(async()=>{const x=await (\n' +
      source +
      '\n);' +
      'try{return JSON.stringify(x,(_,v)=>{if(["undefined","symbol","bigint","function"].includes(typeof v)||' +
      '(typeof v==="number"&&!Number.isFinite(v))||(v&&typeof v==="object"&&!Array.isArray(v)&&' +
      'Object.getPrototypeOf(v)!==Object.prototype&&Object.getPrototypeOf(v)!==null))throw Error();return v})}catch{return null}})()'
    const response = await Promise.race([
      cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: ms + 500,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Fault('TIMEOUT', '脚本超时')), ms)
      }),
    ])
    check(!response.exceptionDetails, '脚本语法或执行错误', 'SCRIPT_ERROR')
    const json = response.result.value
    check(
      typeof json === 'string' && json.length <= 100000,
      '结果必须是 10 万字符以内的 JSON 数据',
      'NOT_SERIALIZABLE',
    )
    return JSON.parse(json)
  } catch (e) {
    if (e.detail?.code === 'TIMEOUT') await cdp.send('Runtime.terminateExecution').catch(() => {})
    if (e instanceof Fault) throw e
    throw /timed out|terminated/i.test(e.message)
      ? new Fault('TIMEOUT', '脚本超时')
      : new Fault('SCRIPT_ERROR', '脚本执行失败')
  } finally {
    clearTimeout(timer)
    await cdp.detach().catch(() => {})
  }
}
export async function pageAction(t, action, a, config) {
  const p = t.page
  switch (action) {
    case 'observe.snapshot':
      return snapshot(t, config.maxTextChars)
    case 'observe.screenshot': {
      const dir = resolve(config.snapshotDir || join(config.home, 'data/browser/snapshots'))
      const path = a.path ?? randomUUID() + '.png'
      check(
        string(path) &&
          /^[\p{L}\p{N}_. -]+\.png$/iu.test(basename(path)) &&
          (basename(path) === path || (isAbsolute(path) && resolve(path) === join(dir, basename(path)))),
        'path 须为 snapshotDir 内的 PNG 文件名',
      )
      check(a.fullPage === undefined || typeof a.fullPage === 'boolean', 'fullPage 须为布尔值')
      const png = await p.screenshot({
        type: 'png',
        fullPage: a.fullPage,
        mask: [p.locator('input[type=password]')],
      })
      await mkdir(dir, { recursive: true })
      const dest = join(dir, basename(path))
      await writeFile(dest, png, { flag: 'wx' }).catch(() => {
        throw new Fault('SCREENSHOT_WRITE', '文件已存在或无法写入')
      })
      return { path: dest }
    }
    case 'act.click':
      await (await locate(t, a)).click()
      break
    case 'act.fill':
    case 'act.select': {
      check(typeof a.value === 'string', '需要字符串 value')
      const el = await locate(t, a)
      if (action === 'act.fill') await el.fill(a.value)
      else await el.selectOption({ value: a.value })
      break
    }
    case 'act.press':
      check(string(a.key), '缺少 key')
      await p.keyboard.press(a.key)
      break
    case 'act.scroll':
      if (a.toRef !== undefined) {
        check(a.deltaY === undefined, 'deltaY 和 toRef 只能选一个')
        await (await locate(t, { ref: a.toRef })).scrollIntoViewIfNeeded()
      } else {
        check(a.deltaY === undefined || Number.isFinite(a.deltaY), 'deltaY 需要数字')
        await p.evaluate((y) => window.scrollBy(0, y ?? innerHeight), a.deltaY)
      }
      break
    case 'script.evaluate':
      return evaluate(t, a.expression, config.timeoutMs)
  }
  return { done: true }
}
