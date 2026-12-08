/**
 * 热点追踪器 —— Host 半边。
 *
 * 相对 v1 的变化：
 *  - 用户只输入「主题」，关键词由 LLM 展开后自动写进采集器；
 *  - 榜单支持时间窗（近 7/30 天）与最低点赞筛选；
 *  - 每条内容可让 LLM 出一张「选题拆解卡」（钩子/结构/可复用点）。
 *
 * 抓取仍由本机 MediaCrawler 子进程完成，插件只做编排、筛选与解读。
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

export const inject = ['tools', 'webServer']

const CHANNEL = '/hotspot-tracker'
const PLATFORM_ALIAS = { xhs: '小红书', dy: '抖音', bili: 'B站' }

const DEFAULTS = {
  // 采集器目录：留空时自动探测（config.crawlerDir > $MEDIACRAWLER_DIR > ~/MediaCrawler > ./MediaCrawler）
  crawlerDir: '',
  pythonBin: '.venv/bin/python',
  topic: '',
  keywords: [],
  platforms: ['xhs', 'dy', 'bili'],
  maxItems: 120,
  platformTimeoutMs: 15 * 60 * 1000,
  // 抖音连续搜 5-6 个词会被限流返回空，默认一轮只用 5 个词
  dyMaxKeywords: 5,
  // 抓到 0 条时自动等几分钟重试
  autoRetryMinutes: 5,
  // 本地语音识别：用 DSH 自带 speechToText（sensevoice-local），离线免费
  ffmpegPath: '',
  sttLanguage: 'zh',
  // 单条最多转写多少秒；0 表示不限。超过会明确标注截断
  sttMaxSeconds: 1800,
  // 飞书：lark-cli 留空则从 PATH 自动找；Base 留空则首次同步时自动创建
  larkCli: '',
  baseToken: '',
  baseTableId: '',
  baseUrl: '',
  // 内容深读：linkdigest 托管 API（无 key 时每天 2 次免费摘要；有 key 才拿逐字稿）
  linkdigestBase: 'https://linkdigest.dev/api/v1',
  linkdigestKey: '',
  // B站免费字幕：借用采集器已登录的 Chrome profile 取 cookie；chromePath 留空按平台自动探测
  chromePath: '',
  biliProfileDir: '',
  // 模型计价（人民币/百万 token，估算，按官方价改这里即可）
  priceInputPerM: 2,
  priceOutputPerM: 8,
}

function stateRoot() {
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  return path.join(home, 'hotspot-tracker')
}

const stateFile = () => path.join(stateRoot(), 'state.json')

async function readState() {
  try {
    const parsed = JSON.parse(await readFile(stateFile(), 'utf8'))
    if (parsed && typeof parsed === 'object') return parsed
  } catch {
    /* 首次运行没有状态文件 */
  }
  return { topic: null, keywords: [], items: [], insights: {}, run: null, updatedAt: null }
}

async function writeState(state) {
  await mkdir(stateRoot(), { recursive: true })
  await writeFile(stateFile(), JSON.stringify(state, null, 2), 'utf8')
}

function parseCsvLine(line) {
  const out = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i += 1
        } else quoted = false
      } else cur += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out
}

const toNumber = (value) => {
  const n = Number(String(value ?? '').replace(/[^\d.-]/g, ''))
  return Number.isFinite(n) ? n : 0
}

function parseReportCsv(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim())
  if (lines.length < 2) return []
  const head = parseCsvLine(lines[0])
  const ix = (name) => head.indexOf(name)
  const col = {
    rank: ix('排名'),
    platform: ix('平台'),
    form: ix('形态'),
    title: ix('标题'),
    views: ix('播放'),
    likes: ix('点赞'),
    saves: ix('收藏'),
    comments: ix('评论'),
    shares: ix('转发'),
    score: ix('互动分'),
    date: ix('日期'),
    keyword: ix('关键词'),
    url: ix('链接'),
    desc: ix('描述'),
    videoUrl: ix('视频地址'),
  }
  const rows = []
  for (const line of lines.slice(1)) {
    const c = parseCsvLine(line)
    const title = c[col.title] ?? ''
    if (!title) continue
    const url = c[col.url] ?? ''
    rows.push({
      id: url || title.slice(0, 40),
      rank: toNumber(c[col.rank]),
      platform: c[col.platform] ?? '',
      form: c[col.form] ?? '',
      title,
      views: toNumber(c[col.views]),
      likes: toNumber(c[col.likes]),
      saves: toNumber(c[col.saves]),
      comments: toNumber(c[col.comments]),
      shares: toNumber(c[col.shares]),
      score: toNumber(c[col.score]),
      date: c[col.date] ?? '',
      keyword: c[col.keyword] ?? '',
      url,
      desc: c[col.desc] ?? '',
      videoUrl: col.videoUrl >= 0 ? c[col.videoUrl] ?? '' : '',
    })
  }
  return rows
}

function runProcess(command, args, options) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: -1, output: '', error: String(error) })
      return
    }
    let output = ''
    const push = (buf) => {
      output += String(buf)
      if (output.length > 200_000) output = output.slice(-120_000)
    }
    child.stdout?.on('data', push)
    child.stderr?.on('data', push)
    const timer = options?.timeoutMs
      ? setTimeout(() => {
          try {
            child.kill('SIGTERM')
          } catch {
            /* 已退出 */
          }
        }, options.timeoutMs)
      : null
    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      resolve({ code: -1, output: output + String(error), error: String(error) })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: code ?? -1, output })
    })
  })
}

/** 从模型第一次输出的 JSON 里取出对象/数组；容忍 ```json 包裹与前后废话。 */
function extractJson(text) {
  const raw = String(text ?? '').trim()
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fenced ? fenced[1] : raw
  const start = body.search(/[[{]/)
  if (start < 0) return null
  for (let end = body.length; end > start; end -= 1) {
    const slice = body.slice(start, end)
    try {
      return JSON.parse(slice)
    } catch {
      /* 继续缩短 */
    }
  }
  return null
}

export function apply(ctx, config = {}) {
  const settings = {
    ...DEFAULTS,
    ...config,
    platforms: Array.isArray(config.platforms) && config.platforms.length ? config.platforms : DEFAULTS.platforms,
  }

  const log = {
    info: (...a) => {
      try {
        ctx.logger?.info?.(...a)
      } catch {
        /* 日志不影响主流程 */
      }
    },
    warn: (...a) => {
      try {
        ctx.logger?.warn?.(...a)
      } catch {
        /* 同上 */
      }
    },
  }

  // ---- 自动探测（让别人装完不用手改路径）----
  function detectCrawlerDir() {
    const tried = []
    const candidates = [
      process.env.MEDIACRAWLER_DIR,
      path.join(homedir(), 'MediaCrawler'),
      path.join(process.cwd(), 'MediaCrawler'),
    ].filter(Boolean)
    for (const dir of candidates) {
      tried.push(dir)
      if (existsSync(path.join(dir, 'main.py'))) return dir
    }
    return ''
  }

  function detectLarkCli() {
    const candidates = [
      process.env.LARK_CLI_PATH,
      path.join(process.env.HOME || homedir(), '.npm-global/bin/lark-cli'),
      '/usr/local/bin/lark-cli',
      '/opt/homebrew/bin/lark-cli',
    ].filter(Boolean)
    for (const bin of candidates) {
      try {
        if (existsSync(bin)) return bin
      } catch {
        /* ignore */
      }
    }
    return 'lark-cli' // 交给 PATH
  }

  function detectChrome() {
    const list =
      process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
        : process.platform === 'win32'
          ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe']
          : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
    return list.find((p) => existsSync(p)) ?? ''
  }

  function detectFfmpeg() {
    const candidates = [
      '/opt/homebrew/bin/ffmpeg',
      '/usr/local/bin/ffmpeg',
      '/usr/bin/ffmpeg',
      path.join(homedir(), '.dsh/bili-whale/bin/ffmpeg'),
    ]
    return candidates.find((p) => existsSync(p)) ?? 'ffmpeg'
  }

  settings.ffmpegPath = settings.ffmpegPath || detectFfmpeg()
  settings.crawlerDir = settings.crawlerDir || detectCrawlerDir()
  // 升级场景 / 探测失败时，认状态文件里记录过的采集器目录
  if (!settings.crawlerDir) {
    readState()
      .then((st) => {
        if (!settings.crawlerDir && st.crawlerDir) settings.crawlerDir = st.crawlerDir
      })
      .catch(() => {})
  }
  settings.larkCli = settings.larkCli || detectLarkCli()
  settings.chromePath = settings.chromePath || detectChrome()

  // 启动时把探测结果打出来，方便新机器排查"为什么没找到"
  log.info(
    `[hotspot] ready crawlerDir=${settings.crawlerDir || '(none)'} larkCli=${settings.larkCli || '(none)'} chrome=${settings.chromePath || '(none)'} base=${settings.baseToken || '(auto)'}`,
  )

  let current = null
  let backfill = null
  let retryTimer = null
  let stateCrawlerDir = ''

  const requireCrawler = () => {
    if (!settings.crawlerDir) {
      throw new Error('没有找到 MediaCrawler：请在插件 config 里设置 crawlerDir，或设置环境变量 MEDIACRAWLER_DIR')
    }
    return settings.crawlerDir
  }

  const pythonPath = () =>
    path.isAbsolute(settings.pythonBin) ? settings.pythonBin : path.join(settings.crawlerDir, settings.pythonBin)
  const crawlerReady = () => !!settings.crawlerDir && existsSync(path.join(settings.crawlerDir, 'main.py'))

  // ---- LLM 辅助 --------------------------------------------------------

  let routeCache = null

  async function pickRoute() {
    if (routeCache) return routeCache
    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : null) || ctx.llm
    if (!llm || typeof llm.stream !== 'function') throw new Error('当前组合没有可用的 LLM 服务')
    const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
    const candidates = []
    for (const info of providers) {
      const providerId = info?.id ?? info?.provider
      if (!providerId) continue
      let models = []
      try {
        models = (await llm.listModels(providerId)) ?? []
      } catch {
        models = []
      }
      for (const m of models) {
        const modelId = m?.id ?? m?.model ?? m?.name
        if (modelId) candidates.push({ provider: providerId, model: modelId })
      }
    }
    if (!candidates.length) throw new Error('没有找到可调用的模型')
    const prefer = (c) => {
      const id = String(c.model).toLowerCase()
      if (/flash|mini|lite/.test(id)) return 0
      if (/chat/.test(id)) return 1
      return 2
    }
    candidates.sort((a, b) => prefer(a) - prefer(b))
    routeCache = candidates[0]
    log.info(`[hotspot] llm route ${routeCache.provider}/${routeCache.model}`)
    return routeCache
  }

  let runUsage = { input: 0, output: 0 }

  async function generateText(prompt, { maxTokens = 1800 } = {}) {
    const route = await pickRoute()
    let text = ''
    let failure = null
    const seen = []
    const usageSamples = []
    let callIn = 0
    let callOut = 0
    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : null) || ctx.llm
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      maxTokens,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    })) {
      const kind = chunk?.kind ?? chunk?.type
      if (seen.length < 12) seen.push({ kind, keys: chunk && typeof chunk === 'object' ? Object.keys(chunk).slice(0, 12) : typeof chunk })
      if (String(kind).includes('usage') && usageSamples.length < 3) usageSamples.push(chunk)
      if (kind === 'usage' && chunk.usage) {
        const i = Number(chunk.usage.inputTokens) || 0
        const o = Number(chunk.usage.outputTokens) || 0
        runUsage.input += i
        runUsage.output += o
        callIn += i
        callOut += o
      }
      if (kind === 'text-delta') text += chunk.text ?? chunk.delta ?? ''
      else if (kind === 'finish') {
        if (chunk.failure) failure = chunk.failure
      }
    }
    try {
      await mkdir(stateRoot(), { recursive: true })
      await writeFile(
        path.join(stateRoot(), 'llm-last.json'),
        JSON.stringify({ route, seen, usageSamples, textLength: text.length, text: text.slice(0, 800), failure: failure ?? null }, null, 2),
        'utf8',
      )
    } catch {
      /* 诊断文件写不了不影响调用 */
    }
    await recordUsage(callIn, callOut)
    if (!text.trim() && failure) throw new Error(failure.message ?? failure.code ?? '模型调用失败')
    return text.trim()
  }

  /** 把所有直连模型调用的用量落到 state.stats（抓取之外的解读/深读也要记）。 */
  async function recordUsage(inputTokens, outputTokens) {
    const deltaIn = Number(inputTokens) || 0
    const deltaOut = Number(outputTokens) || 0
    if (!deltaIn && !deltaOut) return
    try {
      const st = await readState()
      const cost = costOf({ input: deltaIn, output: deltaOut })
      const prevTotal = st.stats?.total ?? { tokens: 0, costCny: 0 }
      await writeState({
        ...st,
        stats: {
          last: {
            tokens: deltaIn + deltaOut,
            inputTokens: deltaIn,
            outputTokens: deltaOut,
            costCny: Number(cost.toFixed(6)),
            at: new Date().toISOString(),
          },
          total: {
            tokens: (prevTotal.tokens ?? 0) + deltaIn + deltaOut,
            costCny: Number(((prevTotal.costCny ?? 0) + cost).toFixed(6)),
          },
        },
      })
    } catch (error) {
      log.warn(`[hotspot] 记账失败：${error?.message ?? error}`)
    }
  }

  const costOf = (usage) =>
    (usage.input / 1_000_000) * Number(settings.priceInputPerM || 0) +
    (usage.output / 1_000_000) * Number(settings.priceOutputPerM || 0)

  const BASE_FIELDS = [
    { name: '内容ID', type: 'text' },
    { name: '主题', type: 'text' },
    { name: '关键词', type: 'text' },
    { name: '标题', type: 'text' },
    { name: '内容', type: 'text' },
    { name: '平台', type: 'select', options: [{ name: '小红书' }, { name: '抖音' }, { name: 'B站' }] },
    { name: '点赞', type: 'number' },
    { name: '收藏', type: 'number' },
    { name: '评论', type: 'number' },
    { name: '日期', type: 'text' },
    { name: '形态', type: 'text' },
    { name: '链接', type: 'url' },
    { name: '批次', type: 'text' },
    { name: '抓取时间', type: 'text' },
    { name: '本轮花费', type: 'text' },
    { name: '人工建议', type: 'text' },
    { name: '建议状态', type: 'select', options: [{ name: '待处理' }, { name: '已采纳' }] },
    { name: 'AI拆解', type: 'text' },
  ]

  /** 没配 Base 时自动建一个，省掉新用户手工建表。 */
  async function ensureBase(cli) {
    if (settings.baseToken && settings.baseTableId) {
      return { token: settings.baseToken, tableId: settings.baseTableId, url: settings.baseUrl }
    }
    // 升级场景：配置清空后先认状态文件里已记录的 Base，别重复建表
    const saved = await readState()
    if (saved.base?.token && saved.base?.tableId) {
      settings.baseToken = saved.base.token
      settings.baseTableId = saved.base.tableId
      settings.baseUrl = saved.base.url ?? ''
      return { token: settings.baseToken, tableId: settings.baseTableId, url: settings.baseUrl }
    }
    const name = `${settings.topic || '热点'} · 内容库`
    const created = await runProcess(
      cli,
      ['base', '+base-create', '--as', 'user', '--name', name, '--table-name', '内容',
       '--time-zone', 'Asia/Shanghai', '--fields', JSON.stringify(BASE_FIELDS)],
      { timeoutMs: 120_000 },
    )
    const parsed = extractJson(created.output)
    if (!parsed?.ok || !parsed?.data?.base?.base_token) {
      throw new Error(`自动建多维表格失败：${String(created.output).slice(-300)}`)
    }
    const token = parsed.data.base.base_token
    const url = parsed.data.base.url ?? ''
    const listed = await runProcess(cli, ['base', '+table-list', '--as', 'user', '--base-token', token], { timeoutMs: 60_000 })
    const tables = extractJson(listed.output)?.data?.tables ?? []
    const tableId = tables[0]?.id ?? ''
    if (!tableId) throw new Error('建表成功但没拿到 table id')
    settings.baseToken = token
    settings.baseTableId = tableId
    settings.baseUrl = url
    log.info(`[hotspot] 已自动创建多维表格 ${token}/${tableId}`)
    return { token, tableId, url }
  }

  /** 读多维表格里的「人工建议」：未采纳的那些作为下一轮采集的倾向。 */
  async function readSuggestions(cli) {
    if (!(await hydrateBase())) return []
    const out = []
    let offset = 0
    for (let guard = 0; guard < 50; guard += 1) {
      const res = await runProcess(
        cli,
        ['base', '+record-list', '--as', 'user', '--base-token', settings.baseToken, '--table-id', settings.baseTableId,
         '--field-id', '人工建议', '--field-id', '建议状态', '--field-id', '标题',
         '--limit', '200', '--offset', String(offset), '--format', 'json'],
        { timeoutMs: 120_000 },
      )
      const parsed = extractJson(res.output)
      const rows = parsed?.data?.data ?? []
      const names = parsed?.data?.fields ?? []
      const ids = parsed?.data?.record_id_list ?? []
      if (!rows.length) break
      const iAdvice = names.indexOf('人工建议')
      const iState = names.indexOf('建议状态')
      const iTitle = names.indexOf('标题')
      rows.forEach((row, idx) => {
        const advice = String(row[iAdvice] ?? '').trim()
        const state = String(row[iState] ?? '').trim()
        if (advice && state !== '已采纳') out.push({ recordId: ids[idx], advice, title: String(row[iTitle] ?? '') })
      })
      if (!parsed?.data?.has_more || rows.length < 200) break
      offset += 200
    }
    return out
  }

  /** 飞轮：把人工建议并入关键词生成，然后把用过的建议标记为已采纳。 */
  async function runFlywheel() {
    const cli = settings.larkCli
    const state = await readState()
    const topic = String(state.topic || settings.topic || '').trim()
    if (!topic) throw new Error('还没有主题：先输入主题并生成关键词')
    if (!settings.baseToken) {
      const saved = state.base
      if (saved?.token) {
        settings.baseToken = saved.token
        settings.baseTableId = saved.tableId
        settings.baseUrl = saved.url ?? ''
      }
    }
    const suggestions = await readSuggestions(cli)
    if (!suggestions.length) {
      return { applied: 0, keywords: state.keywords ?? [], topic, note: '没有待处理的人工建议' }
    }
    const guidance = suggestions.map((s) => s.advice).join('；')
    const keywords = await expandKeywords(topic, `人工建议（必须体现在关键词里）：${guidance}`)
    await writeState({
      ...state,
      topic,
      keywords,
      flywheel: { at: new Date().toISOString(), guidance, count: suggestions.length },
    })
    if (crawlerReady()) await patchCrawlerKeywords(keywords)
    // 标记已采纳（同一份 patch 可批量套用）
    try {
      const ids = suggestions.map((s) => s.recordId).filter(Boolean)
      if (ids.length) {
        await runProcess(
          cli,
          ['base', '+record-batch-update', '--as', 'user', '--base-token', settings.baseToken,
           '--table-id', settings.baseTableId, '--json',
           JSON.stringify({ record_id_list: ids, patch: { 建议状态: '已采纳' } })],
          { timeoutMs: 120_000 },
        )
      }
    } catch (error) {
      log.warn(`[hotspot] 标记建议已采纳失败：${error?.message ?? error}`)
    }
    return { applied: suggestions.length, keywords, topic, guidance }
  }

  /** 把本轮结果写入共享多维表格：按「内容ID」去重，只补新内容。 */
  async function publishBase(state, run) {
    const cli = settings.larkCli
    if (!cli) return { ok: false, error: '找不到 lark-cli：请安装并在 PATH 里，或配置 larkCli' }
    let baseToken = settings.baseToken
    let tableId = settings.baseTableId
    if (!baseToken || !tableId) {
      const made = await ensureBase(cli)
      baseToken = made.token
      tableId = made.tableId
      settings.baseUrl = made.url
    }

    const listArgs = (offset) => [
      'base', '+record-list', '--as', 'user',
      '--base-token', baseToken, '--table-id', tableId,
      '--field-id', '内容ID', '--limit', '200', '--offset', String(offset), '--format', 'json',
    ]

    // 1) 读全表已有内容ID
    const existing = new Set()
    let offset = 0
    for (let guard = 0; guard < 200; guard += 1) {
      const res = await runProcess(cli, listArgs(offset), { timeoutMs: 120_000 })
      const parsed = extractJson(res.output)
      const rows = parsed?.data?.data ?? []
      const names = parsed?.data?.fields ?? []
      const keyIdx = names.indexOf('内容ID')
      if (!rows.length) break
      for (const row of rows) {
        const key = keyIdx >= 0 ? row[keyIdx] : row[0]
        const text = Array.isArray(key) ? key.map((x) => x?.text ?? x).join('') : String(key ?? '')
        if (text.trim()) existing.add(text.trim())
      }
      const more = parsed?.data?.has_more
      if (!more || rows.length < 200) break
      offset += 200
    }

    // 2) 只保留新内容
    const batch = run?.id ?? `run-${Date.now()}`
    const stamp = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
    const fields = ['内容ID', '主题', '关键词', '标题', '内容', '平台', '点赞', '收藏', '评论', '日期', '形态', '链接', '批次', '抓取时间', '本轮花费']
    const fresh = []
    for (const item of state.items ?? []) {
      const key = `${item.platform}:${item.id}`
      if (existing.has(key)) continue
      fresh.push([
        key,
        // 用每行自己的主题；只有旧数据没有 topic 时才回落到当前主题
        String(item.topic ?? state.topic ?? settings.topic ?? ''),
        String(item.keyword ?? ''),
        String(item.title ?? '').slice(0, 1000),
        String(item.desc ?? '').slice(0, 2000),
        item.platform,
        Number(item.likes) || 0,
        Number(item.saves) || 0,
        Number(item.comments) || 0,
        item.date || '',
        item.form || '',
        item.url || '',
        batch,
        stamp,
        String((state.run?.costCny ?? 0).toFixed(4)),
      ])
    }

    // 3) 分批写入（接口上限 200 行/次）
    let created = 0
    for (let i = 0; i < fresh.length; i += 200) {
      const chunk = fresh.slice(i, i + 200)
      const payload = JSON.stringify({ fields, rows: chunk })
      const res = await runProcess(
        cli,
        ['base', '+record-batch-create', '--as', 'user', '--base-token', baseToken, '--table-id', tableId, '--json', payload],
        { timeoutMs: 120_000 },
      )
      const parsed = extractJson(res.output)
      if (parsed && parsed.ok === false) {
        return { ok: false, error: String(parsed.error?.message ?? '写入失败') }
      }
      created += chunk.length
    }
    return {
      ok: true,
      baseToken,
      tableId,
      url: state.base?.url ?? `https://feishu.cn/base/${baseToken}`,
      created,
      skipped: (state.items?.length ?? 0) - fresh.length,
    }
  }

  /** 主题 -> 关键词矩阵；模型不可用时退化为规则展开。 */
  async function expandKeywords(topic, extra = '') {
    const t = String(topic || '').trim()
    if (!t) throw new Error('主题不能为空')
    const prompt = [
      '你是中文短视频选题研究员。把用户给的主题展开成一组用于平台搜索的关键词。',
      `主题：${t}`,
      extra ? `补充要求：${extra}` : '',
      '要求：',
      '1. 输出 8-10 个中文关键词，必须覆盖不同“视角”，而不是同一个意思换说法：',
      '   - 核心词（主题本身）',
      '   - 教程/方法（怎么做、入门）',
      '   - 测评/横评（哪个好、对比、参数）',
      '   - 避坑/翻车（踩坑、智商税、后悔）',
      '   - 价格/性价比',
      '   - 人群场景（新手、学生、亲子、通勤…）',
      '   - 争议/观点（值不值、是不是智商税、老玩家怎么说）',
      '   - 趋势/新品（今年流行、新出的）',
      '2. 任意两个关键词不能是同义改写；宁可少一个视角，也不要凑近义词。',
      '3. 每个关键词 2-12 个字，必须是用户会真的在搜索框里输入的词，不要造句、不要带标点。',
      '4. 只输出 JSON 数组，不要任何解释，例如 ["露营装备","露营天幕怎么选","露营装备避坑","露营值不值"]。',
    ]
      .filter(Boolean)
      .join('\n')
    // 精简版兜底：模型偶尔把预算全花在 reasoning 上，正文为空
    const compact = [
      `为主题「${t}」生成 9 个互不重复的中文搜索关键词，覆盖教程、测评、避坑、价格、人群、争议、趋势等不同视角。`,
      extra ? `补充要求：${extra}` : '',
      '只输出 JSON 数组，例如 ["关键词1","关键词2"]，不要解释。',
    ].filter(Boolean).join('\n')
    try {
      let text = await generateText(prompt, { maxTokens: 3000 })
      if (!text.trim() || !extractJson(text)) {
        text = await generateText(compact, { maxTokens: 4000 })
      }
      const parsed = extractJson(text)
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.keywords) ? parsed.keywords : null
      const cleaned = (list ?? [])
        .map((k) => String(typeof k === 'string' ? k : (k?.keyword ?? k?.name ?? '')).trim())
        .filter((k) => k.length >= 2 && k.length <= 16)
      if (cleaned.length >= 3) return dedupe(cleaned).slice(0, 10)
    } catch (error) {
      log.warn(`[hotspot] expandKeywords via llm failed: ${error?.message ?? error}`)
      throw error
    }
    throw new Error('模型没有给出可用的关键词')
  }

  const dedupe = (list) => {
    const seen = new Set()
    const out = []
    for (const item of list) {
      const key = item.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
    return out
  }

  /** 调 linkdigest 把一条内容读成文字（无 key 时是免费摘要）。 */
  async function digestLink(url) {
    const headers = { 'content-type': 'application/json' }
    if (settings.linkdigestKey) headers.authorization = `Bearer ${settings.linkdigestKey}`
    let res
    try {
      res = await fetch(`${settings.linkdigestBase}/digest`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url, depth: 'script' }),
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      return { ok: false, error: `请求失败：${error && error.message ? error.message : error}` }
    }
    const raw = await res.text()
    let data = null
    try {
      data = JSON.parse(raw)
    } catch {
      /* 非 JSON 响应 */
    }
    if (!res.ok || !data) {
      const code = data?.error_code ? String(data.error_code) : ''
      if (code === 'trial_exhausted') {
        const hours = Math.ceil((Number(data.retryAfter) || 0) / 3600)
        return {
          ok: false,
          status: res.status,
          code,
          error: `免费试看今日已用完（约 ${hours} 小时后恢复）。配置 linkdigestKey 可立即使用，或去 ${data.signup_url ?? 'linkdigest.dev'} 领 key。`,
        }
      }
      return { ok: false, status: res.status, error: String(data?.error ?? data?.message ?? raw.slice(0, 200)) }
    }
    return { ok: true, data, trial: !!data.trial, credits: data.credits }
  }

  /** 把一次 deep read 的结果交给模型，产出内容级拆解卡。 */
  function digestToMaterial(digest) {
    const transcript = Array.isArray(digest.transcript)
      ? digest.transcript.map((x) => (typeof x === 'string' ? x : x?.text ?? x?.content ?? '')).filter(Boolean).join('\n')
      : ''
    const points = Array.isArray(digest.key_points) ? digest.key_points.join('\n') : ''
    const meta = [String(digest.title ?? ''), String(digest.author ?? ''), String(digest.posted_at ?? '')].filter(Boolean).join(' · ')
    return {
      text: [transcript, points, String(digest.excerpt ?? ''), meta].filter(Boolean).join('\n'),
      source: transcript ? '逐字稿' : '摘要（无 key，仅要点）',
    }
  }

  async function buildDeepInsight(item, material) {
    const body = String(material?.text ?? '')
    if (!body.trim()) throw new Error('没有可用的文字材料')
    const source = String(material?.source ?? '未知来源')
    const prompt = [
      '你是短视频编导。下面是同一条内容读出来的文字材料，请拆解它为什么能起量。',
      `标题：${item.title}`,
      `平台：${item.platform}｜互动：赞 ${item.likes} / 藏 ${item.saves} / 评 ${item.comments}`,
      `材料来源：${source}`,
      '材料：',
      body.slice(0, 4000),
      '',
      '只输出 JSON 对象：{"hook":"钩子","structure":["3-5 步结构"],"why":["2-3 条起量原因"],"reuse":["2-3 条可照搬做法"],"angle":"差异化切入角度"}',
      '每条 40 字内，必须引用材料里的实际内容，不要复述标题。',
    ].join('\n')
    const text = await generateText(prompt, { maxTokens: 2200 })
    let parsed = extractJson(text)
    if (!parsed || typeof parsed !== 'object') {
      // 模型偶尔会带解释文字，收紧一次再要
      const strict = `${prompt}\n\n再强调：只输出那一个 JSON 对象，第一个字符必须是 {，最后一个字符必须是 }，不要代码块、不要解释。`
      const retry = await generateText(strict, { maxTokens: 2200 })
      parsed = extractJson(retry)
    }
    if (!parsed || typeof parsed !== 'object') throw new Error('模型两次都没有返回可解析的拆解')
    const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : [])
    return {
      hook: String(parsed.hook ?? ''),
      structure: arr(parsed.structure),
      why: arr(parsed.why),
      reuse: arr(parsed.reuse),
      angle: String(parsed.angle ?? ''),
      source,
      chars: body.length,
      createdAt: new Date().toISOString(),
    }
  }

  /** 配置里没填 Base 时，从状态文件里补（老安装升级用）。 */
  async function hydrateBase() {
    if (settings.baseToken && settings.baseTableId) return true
    const st = await readState()
    if (st.base?.token && st.base?.tableId) {
      settings.baseToken = st.base.token
      settings.baseTableId = st.base.tableId
      settings.baseUrl = st.base.url ?? settings.baseUrl
      return true
    }
    return false
  }

  /** 把拆解卡回写多维表格的「AI拆解」列，别人打开表就能看到。 */
  async function writeBackCard(item, card) {
    try {
      const cli = settings.larkCli
      if (!cli) return
      if (!(await hydrateBase())) return
      const text = [
        card.hook ? `钩子：${card.hook}` : '',
        card.structure?.length ? `结构：${card.structure.join(' → ')}` : '',
        card.why?.length ? `原因：${card.why.join('；')}` : '',
        card.reuse?.length ? `可复用：${card.reuse.join('；')}` : '',
        card.angle ? `角度：${card.angle}` : '',
        card.source ? `（材料：${card.source}）` : '',
      ].filter(Boolean).join('\n')
      if (!text) return
      const key = `${item.platform}:${item.id}`
      const filter = JSON.stringify({ logic: 'and', conditions: [['内容ID', '==', key]] })
      const found = await runProcess(
        cli,
        ['base', '+record-list', '--as', 'user', '--base-token', settings.baseToken, '--table-id', settings.baseTableId,
         '--filter-json', filter, '--limit', '1', '--format', 'json'],
        { timeoutMs: 60_000 },
      )
      const ids = extractJson(found.output)?.data?.record_id_list ?? []
      if (!ids.length) return
      await runProcess(
        cli,
        ['base', '+record-upsert', '--as', 'user', '--base-token', settings.baseToken, '--table-id', settings.baseTableId,
         '--record-id', ids[0], '--json', JSON.stringify({ AI拆解: text })],
        { timeoutMs: 60_000 },
      )
    } catch (error) {
      log.warn(`[hotspot] 回写 AI拆解 失败：${error?.message ?? error}`)
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  function biliProfile() {
    return settings.biliProfileDir || path.join(requireCrawler(), 'browser_data', 'cdp_bili_user_data_dir')
  }

  /** 从采集器的 Chrome profile 里取 B站 cookie（缓存 6 小时），必要时拉起一次 Chrome。 */
  async function ensureBiliCookie() {
    const cacheFile = path.join(stateRoot(), 'bili-cookie.json')
    try {
      const cached = JSON.parse(await readFile(cacheFile, 'utf8'))
      if (cached?.cookie && Date.now() - Number(cached.at) < 6 * 3600 * 1000) return cached.cookie
    } catch {
      /* 没缓存就走刷新 */
    }
    const profile = biliProfile()
    if (!existsSync(profile)) throw new Error(`找不到 B站 profile：${profile}`)
    const port = 9400 + Math.floor(Math.random() * 80)
    const child = spawn(
      settings.chromePath,
      [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-sandbox',
       '--disable-blink-features=AutomationControlled', 'about:blank'],
      { stdio: 'ignore' },
    )
    try {
      let ready = null
      for (let i = 0; i < 48 && !ready; i += 1) {
        try {
          ready = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
        } catch {
          await sleep(250)
        }
      }
      if (!ready) throw new Error('Chrome 启动超时')
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      const page = targets.find((t) => t.type === 'page')
      if (!page) throw new Error('没有可用标签页')
      const ws = new WebSocket(page.webSocketDebuggerUrl)
      let seq = 0
      const pending = new Map()
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data)
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg)
          pending.delete(msg.id)
        }
      })
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true })
        ws.addEventListener('error', reject, { once: true })
      })
      const send = (method, params = {}) => {
        const id = ++seq
        ws.send(JSON.stringify({ id, method, params }))
        return new Promise((resolve) => pending.set(id, resolve))
      }
      await send('Network.enable')
      await send('Page.navigate', { url: 'https://www.bilibili.com' })
      await sleep(3500)
      const res = await send('Network.getCookies', { urls: ['https://www.bilibili.com'] })
      const cookie = (res.result?.cookies ?? []).map((c) => `${c.name}=${c.value}`).join('; ')
      ws.close()
      if (!cookie.includes('SESSDATA')) throw new Error('B站登录态已失效，需要重新扫码')
      await mkdir(stateRoot(), { recursive: true })
      await writeFile(cacheFile, JSON.stringify({ cookie, at: Date.now() }), 'utf8')
      return cookie
    } finally {
      try {
        child.kill('SIGTERM')
      } catch {
        /* 已退出 */
      }
    }
  }

  /** B站免费字幕：video 详情取 cid → player/v2 取字幕地址 → 拉正文。 */
  async function biliTranscript(url) {
    const m = String(url).match(/(BV[0-9A-Za-z]+)|(av\d+)/)
    if (!m) throw new Error('不是可识别的 B站视频链接')
    const cookie = await ensureBiliCookie()
    const headers = { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/', cookie }
    const idParam = m[1] ? `bvid=${m[1]}` : `aid=${String(m[2]).replace('av', '')}`
    const view = await (await fetch(`https://api.bilibili.com/x/web-interface/view?${idParam}`, { headers })).json()
    if (view.code !== 0) throw new Error(`取视频信息失败：${view.message}`)
    const { aid, cid, title } = view.data
    const player = await (await fetch(`https://api.bilibili.com/x/player/wbi/v2?aid=${aid}&cid=${cid}`, { headers })).json()
    const subs = player?.data?.subtitle?.subtitles ?? []
    const pick = subs.find((x) => /zh/i.test(x.lan)) ?? subs[0]
    if (!pick?.subtitle_url) throw new Error('这条 B站视频没有 AI 字幕（player/wbi/v2 未给出字幕地址）')
    const src = pick.subtitle_url.startsWith('//') ? `https:${pick.subtitle_url}` : pick.subtitle_url
    const body = await (await fetch(src, { headers: { 'user-agent': 'Mozilla/5.0' } })).json()
    const text = (body.body ?? []).map((x) => String(x.content ?? '')).join('\n')
    if (!text.trim()) throw new Error('字幕内容为空')
    return { text, source: `B站 AI 字幕（${body.body.length} 句）`, title }
  }

  /** B站音频流地址：view 取 cid → playurl 取 dash.audio。用于没有 AI 字幕时走本地 STT。 */
  async function biliAudioUrl(url) {
    const m = String(url).match(/(BV[0-9A-Za-z]+)|(av\d+)/)
    if (!m) throw new Error('不是可识别的 B站视频链接')
    const cookie = await ensureBiliCookie()
    const headers = { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com/', cookie }
    const idParam = m[1] ? `bvid=${m[1]}` : `aid=${String(m[2]).replace('av', '')}`
    const view = await (await fetch(`https://api.bilibili.com/x/web-interface/view?${idParam}`, { headers })).json()
    if (view.code !== 0) throw new Error(`取视频信息失败：${view.message}`)
    const { bvid, cid } = view.data
    const play = await (await fetch(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=16&fourk=1`, { headers })).json()
    if (play.code !== 0) throw new Error(`取音频流失败：${play.message}`)
    const audios = play?.data?.dash?.audio ?? []
    if (!audios.length) throw new Error('这条 B站视频没有音频流')
    const best = audios.sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0]
    return best.baseUrl ?? best.base_url ?? ''
  }

  /** 解析一条内容可用的音频来源：直接用视频地址，或 B站 现场取音频流。 */
  async function audioSourceOf(item) {
    // B站：videoUrl 只是页面地址，必须现场换音频流（并带 cookie）
    if (item.platform === 'B站' && item.url) {
      const url = await biliAudioUrl(item.url)
      const cookie = await ensureBiliCookie()
      return { url, referer: 'https://www.bilibili.com/', cookie }
    }
    if (item.videoUrl) {
      return {
        url: item.videoUrl,
        referer: item.platform === '小红书' ? 'https://www.xiaohongshu.com/' : item.platform === '抖音' ? 'https://www.douyin.com/' : 'https://www.bilibili.com/',
      }
    }
    return null
  }

  const backfillKeys = new Set()

  /** 批量补「AI拆解」：已有缓存的直接回写，其余逐条生成。后台跑，进度写进 backfill。 */
  async function runBackfill(limit = 0) {
    if (backfill && backfill.status === 'running') throw new Error('回填正在跑')
    const state = await readState()
    const items = state.items ?? []
    const targets = items.filter((i) => (limit > 0 ? true : true))
    const todo = []
    for (const item of items) {
      if (!backfillKeys.has(item.id)) todo.push(item)
      if (limit > 0 && todo.length >= limit) break
    }
    backfill = { status: 'running', done: 0, total: todo.length, failed: 0, startedAt: new Date().toISOString() }
    void (async () => {
      for (const item of todo) {
        try {
          const st = await readState()
          const cached = st.insights?.[item.id]
          if (cached) {
            await writeBackCard(item, cached)
          } else {
            await performDeepRead(item)
          }
          backfillKeys.add(item.id)
          backfill.done += 1
        } catch (error) {
          backfill.failed += 1
          log.warn(`[hotspot] backfill ${item.title?.slice(0, 20)} 失败：${error?.message ?? error}`)
        }
      }
      backfill.status = 'done'
      backfill.finishedAt = new Date().toISOString()
      log.info(`[hotspot] backfill 完成：${backfill.done}/${backfill.total}，失败 ${backfill.failed}`)
    })()
    return { total: todo.length }
  }

  /** 下载视频音轨并用 DSH 自带 STT 转逐字稿（离线、免费）。 */
  async function transcribeItem(item) {
    const stt = ctx.get('speechToText')
    if (!stt) throw new Error('当前宿主没有语音识别服务（speechToText）')
    const source = await audioSourceOf(item)
    if (!source?.url) throw new Error('这条没有可用的音频来源，无法转写')
    const src = String(source.url).trim()
    const dir = path.join(tmpdir(), `hotspot-stt-${Date.now()}`)
    await mkdir(dir, { recursive: true })
    const wav = path.join(dir, 'audio.wav')
    try {
      // 直接让 ffmpeg 从远端拉流并只取音轨，避免整段视频落盘
      const referer = source.referer
      const ff = await runProcess(settings.ffmpegPath, [
        '-y',
        '-user_agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36',
        '-headers', `Referer: ${referer}\r\n${source.cookie ? `Cookie: ${source.cookie}\r\n` : ''}`,
        '-i', src,
        '-vn', '-ac', '1', '-ar', '16000',
        ...(Number(settings.sttMaxSeconds) > 0 ? ['-t', String(Number(settings.sttMaxSeconds))] : []),
        '-f', 'wav', wav,
      ], { timeoutMs: 300_000 })
      if (!existsSync(wav)) throw new Error(`拉流/转码失败：${(ff.output || '').slice(-160)}`)
      // 探测总时长（失败就算了），用于标注"只转了前 N 分钟"
      let totalSeconds = 0
      try {
        const probe = await runProcess(settings.ffmpegPath.replace(/ffmpeg$/, 'ffprobe'), [
          '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
          '-user_agent', 'Mozilla/5.0',
          '-headers', `Referer: ${source.referer}\r\n${source.cookie ? `Cookie: ${source.cookie}\r\n` : ''}`,
          src,
        ], { timeoutMs: 20_000 })
        totalSeconds = Math.round(Number(String(probe.output).trim().split(/\s+/).pop()) || 0)
      } catch {
        /* 探测失败不影响转写 */
      }
      const whole = await readFile(wav)
      // 只取 PCM 数据，重建规范 44 字节头（provider 只认 canonical WAV）
      let dataStart = -1
      for (let i = 12; i + 8 < whole.length; i += 1) {
        if (whole.toString('ascii', i, i + 4) === 'data') {
          dataStart = i + 8
          break
        }
      }
      if (dataStart < 0) throw new Error('WAV 里找不到 data 块')
      const pcm = whole.subarray(dataStart)
      const makeWav = (buf) => {
        const head = Buffer.alloc(44)
        head.write('RIFF', 0, 'ascii')
        head.writeUInt32LE(36 + buf.length, 4)
        head.write('WAVE', 8, 'ascii')
        head.write('fmt ', 12, 'ascii')
        head.writeUInt32LE(16, 16)
        head.writeUInt16LE(1, 20)
        head.writeUInt16LE(1, 22)
        head.writeUInt32LE(16000, 24)
        head.writeUInt32LE(32000, 28)
        head.writeUInt16LE(2, 32)
        head.writeUInt16LE(16, 34)
        head.write('data', 36, 'ascii')
        head.writeUInt32LE(buf.length, 40)
        return new Uint8Array(Buffer.concat([head, buf]))
      }
      const chunkBytes = 20 * 32000
      const pieces = []
      for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
        const len = Math.min(chunkBytes, pcm.length - offset) & ~1
        if (len > 0) pieces.push(makeWav(pcm.subarray(offset, offset + len)))
      }
      const texts = []
      let audioSeconds = 0
      for (const piece of pieces) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 5 * 60_000)
        try {
          const spec = stt.resolve({ audio: piece, language: String(settings.sttLanguage || 'zh') })
          const result = await stt.transcribe(spec, controller.signal)
          audioSeconds += Number(result?.audioSeconds) || 0
          const t = String(result?.text ?? '').trim()
          if (t) texts.push(t)
        } finally {
          clearTimeout(timer)
        }
      }
      return {
        text: texts.join('\n'),
        seconds: audioSeconds,
        truncated: totalSeconds > 0 && totalSeconds > audioSeconds + 5,
        totalSeconds,
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** 深读一条内容并把结果写进缓存；工具与 RPC 共用这一份实现。 */
  async function performDeepRead(item) {
    let material = null
    // 采集器已经带回正文/文案：小红书笔记正文、抖音口播文案、B站简介都算
    if (item?.desc && String(item.desc).length > 60) {
      const label = item.platform === '小红书' ? '笔记正文（免费）' : item.platform === '抖音' ? '视频文案（免费）' : '视频简介（免费）'
      material = { text: String(item.desc), source: label }
    }
    if (!material && item?.platform === 'B站' && item?.url) {
      try {
        material = await biliTranscript(item.url)
      } catch (error) {
        log.warn(`[hotspot] bili transcript failed: ${error?.message ?? error}`)
      }
    }
    if (!material && (item?.videoUrl || item?.platform === 'B站')) {
      try {
        const t = await transcribeItem(item)
        if (t.text && t.text.length > 20) {
          const label = t.truncated
            ? `口播转写（本地 STT，已转 ${Math.round(t.seconds)}s / 全长约 ${Math.round(t.totalSeconds)}s，后半段未转）`
            : `口播转写（本地 STT，${Math.round(t.seconds)}s）`
          material = { text: t.text, source: label }
        }
      } catch (error) {
        log.warn(`[hotspot] 本地转写失败：${error?.message ?? error}`)
      }
    }
    if (!material) {
      if (!item?.url) throw new Error('这条没有原始链接，无法深读')
      const d = await digestLink(item.url)
      if (!d.ok) throw new Error(`linkdigest 失败（${d.status ?? 'network'}）：${d.error}`)
      try {
        await mkdir(stateRoot(), { recursive: true })
        await writeFile(path.join(stateRoot(), 'last-digest.json'), JSON.stringify(d.data, null, 2), 'utf8')
      } catch {
        /* 诊断文件写不了不影响主流程 */
      }
      material = digestToMaterial(d.data)
    }
    const card = await buildDeepInsight(item, material)
    const state = await readState()
    {
      // 重新读一次：generateText 期间已把本次调用记进 stats，别用旧快照覆盖
      const fresh = await readState()
      await writeState({ ...fresh, insights: { ...(fresh.insights ?? {}), [item.id]: card } })
    }
    await writeBackCard(item, card)
    return card
  }

  /** 单条内容的选题拆解卡。 */
  async function buildInsight(item) {
    const metrics = `赞 ${item.likes} / 藏 ${item.saves} / 评 ${item.comments} / 播放 ${item.views || '未公开'}`
    const prompt = [
      '你是短视频编导，请拆解下面这条内容为什么能起量，并给出可复用的做法。',
      `标题：${item.title}`,
      `平台：${item.platform}｜形态：${item.form}｜互动：${metrics}｜发布日期：${item.date}`,
      '只输出 JSON 对象，字段：',
      '{"hook":"一句话说出它的钩子","structure":["3-5 个结构步骤"],"why":["2-3 条起量原因"],"reuse":["2-3 条可以直接照搬的做法"],"angle":"给同类账号的 1 个差异化切入角度"}',
      '每条控制在 40 字内，不要空话，不要复述标题。',
    ].join('\n')
    const text = await generateText(prompt, { maxTokens: 1600 })
    const parsed = extractJson(text)
    if (!parsed || typeof parsed !== 'object') throw new Error('模型没有返回可解析的拆解结果')
    const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : [])
    return {
      hook: String(parsed.hook ?? ''),
      structure: arr(parsed.structure),
      why: arr(parsed.why),
      reuse: arr(parsed.reuse),
      angle: String(parsed.angle ?? ''),
      createdAt: new Date().toISOString(),
    }
  }

  // ---- 抓取 ------------------------------------------------------------

  async function patchCrawlerKeywords(keywords) {
    const file = path.join(requireCrawler(), 'config', 'base_config.py')
    const raw = await readFile(file, 'utf8')
    const line = `KEYWORDS = "${keywords.join(',')}"`
    const next = /^KEYWORDS\s*=.*$/m.test(raw) ? raw.replace(/^KEYWORDS\s*=.*$/m, line) : `${raw}\n${line}\n`
    if (next !== raw) await writeFile(file, next, 'utf8')
  }

  async function runScan({ platforms, keywords } = {}) {
    const crawlerDir = requireCrawler()
    if (!stateCrawlerDir) {
      stateCrawlerDir = crawlerDir
      try {
        await writeState({ ...(await readState()), crawlerDir })
      } catch {
        /* 记录失败不阻塞抓取 */
      }
    }
    if (!crawlerReady()) throw new Error(`找不到采集器：${crawlerDir}/main.py`)
    if (current && current.status === 'running') throw new Error('已经有一轮抓取在跑')
    const state = await readState()
    const useKeywords = (Array.isArray(keywords) && keywords.length ? keywords : state.keywords ?? []).filter(Boolean)
    if (!useKeywords.length) throw new Error('还没有关键词：先在面板生成关键词，或先调用 hotspot_topic')
    const usePlatforms = (Array.isArray(platforms) && platforms.length ? platforms : settings.platforms).filter((p) => PLATFORM_ALIAS[p])
    if (!usePlatforms.length) throw new Error('没有可用平台')

    // 抓取前自动采纳人工建议：有未处理建议就先按倾向重生成词表
    let flywheelApplied = 0
    try {
      const suggestions = await readSuggestions(settings.larkCli)
      if (suggestions.length && state.topic) {
        const guidance = suggestions.map((x) => x.advice).join('；')
        useKeywords = await expandKeywords(state.topic, `人工建议（必须体现在关键词里）：${guidance}`)
        flywheelApplied = suggestions.length
        log.info(`[hotspot] 自动采纳 ${suggestions.length} 条人工建议`)
      }
    } catch (error) {
      log.warn(`[hotspot] 抓取前读取人工建议失败：${error?.message ?? error}`)
    }

    await patchCrawlerKeywords(useKeywords)

    const runId = `run-${Date.now()}`
    const startedAt = new Date().toISOString()
    current = { id: runId, status: 'running', startedAt, platform: usePlatforms[0], platforms: usePlatforms, log: '', flywheelApplied }
    log.info(`[hotspot] scan ${runId} ${usePlatforms.join(',')} / ${useKeywords.join(',')}`)

    void (async () => {
      try {
        for (const platform of usePlatforms) {
          current.platform = platform
          const platformKeywords = platform === 'dy' ? useKeywords.slice(0, Math.max(1, Number(settings.dyMaxKeywords) || 5)) : useKeywords
          const capped = platformKeywords.length !== useKeywords.length
          if (capped) await patchCrawlerKeywords(platformKeywords)
          const res = await runProcess(
            pythonPath(),
            ['-u', 'main.py', '--platform', platform, '--lt', 'qrcode', '--type', 'search'],
            {
              cwd: crawlerDir,
              timeoutMs: settings.platformTimeoutMs,
              env: { ...process.env, PYTHONUNBUFFERED: '1', MPLCONFIGDIR: path.join(tmpdir(), 'hotspot-mpl') },
            },
          )
          current.log = res.output.slice(-8000)
          if (res.code !== 0) log.warn(`[hotspot] ${platform} exit ${res.code}`)
        }
        const analyze = await runProcess(pythonPath(), ['tools_local/analyze.py', String(settings.maxItems), useKeywords.join(',')], {
          cwd: crawlerDir,
          timeoutMs: 120_000,
          env: { ...process.env, MPLCONFIGDIR: path.join(tmpdir(), 'hotspot-mpl') },
        })
        if (analyze.code !== 0) throw new Error(`分析脚本失败：${analyze.output.slice(-600)}`)
        const csv = await readFile(path.join(crawlerDir, 'data', 'hotspot_report.csv'), 'utf8')
        const items = parseReportCsv(csv)
        if (!items.length) {
          // 采集成功但这批关键词没有结果（常见于平台限流/冷门词）：记为 0 条并安排重试
          log.warn('[hotspot] 本轮没有新增内容（关键词无结果或平台限流）')
          const minutes = Math.max(1, Number(settings.autoRetryMinutes) || 5)
          current = {
            id: runId,
            status: 'limited',
            startedAt,
            finishedAt: new Date().toISOString(),
            platform: current?.platform ?? '',
            message: `本轮 0 条：可能是平台限流（抖音连续搜 5-6 个词后常返回空）。${minutes} 分钟后自动重试一次。`,
            count: 0,
            retryAt: new Date(Date.now() + minutes * 60_000).toISOString(),
          }
          if (!retryTimer) {
            retryTimer = setTimeout(() => {
              retryTimer = null
              if (current && current.status === 'limited') {
                runScan({ platforms: usePlatforms, keywords: useKeywords }).catch((e) =>
                  log.warn(`[hotspot] 自动重试失败：${e?.message ?? e}`),
                )
              }
            }, minutes * 60_000)
          }
          return
        }

        const prev = await readState()
        const usage = { ...runUsage }
        runUsage = { input: 0, output: 0 }
        const cost = costOf(usage)
        const totalTokens = usage.input + usage.output
        const stats = {
          tokens: totalTokens,
          inputTokens: usage.input,
          outputTokens: usage.output,
          costCny: Number(cost.toFixed(6)),
          at: new Date().toISOString(),
        }
        const merged = new Map((prev.items ?? []).map((i) => [`${i.platform}:${i.id}`, i]))
        const runTopic = String(prev.topic || '').trim()
        for (const item of items) {
          merged.set(`${item.platform}:${item.id}`, { ...item, topic: runTopic })
        }
        const allItems = [...merged.values()]
        const nextState = {
          ...prev,
          updatedAt: new Date().toISOString(),
          keywords: useKeywords,
          platforms: usePlatforms,
          items: allItems,
          stats: {
            last: stats,
            // total 由 recordUsage 按每次调用累加，这里不再重复加
            total: prev.stats?.total ?? { tokens: 0, costCny: 0 },
          },
          run: { id: runId, status: 'ok', startedAt, finishedAt: new Date().toISOString(), count: items.length, total: allItems.length, ...stats },
        }
        await writeState(nextState)
        const base = await publishBase(nextState, nextState.run)
        if (base.ok) {
          nextState.base = {
            token: base.baseToken,
            tableId: base.tableId,
            url: base.url,
            lastSyncAt: new Date().toISOString(),
            lastCreated: base.created,
            lastSkipped: base.skipped,
          }
        } else {
          nextState.base = { ...(prev.base ?? {}), url: settings.baseUrl, lastError: base.error, lastTriedAt: new Date().toISOString() }
        }
        await writeState(nextState)
        current = { ...nextState.run, platform: '', log: analyze.output.slice(-2000) }
        log.info(`[hotspot] scan ${runId} ok ${items.length}`)
      } catch (error) {
        current = {
          id: runId,
          status: 'failed',
          startedAt,
          finishedAt: new Date().toISOString(),
          platform: current?.platform ?? '',
          message: String(error?.message ?? error),
          log: current?.log ?? '',
        }
        log.warn(`[hotspot] scan ${runId} failed: ${current.message}`)
      }
    })()

    return { runId, status: 'running', platforms: usePlatforms, keywords: useKeywords }
  }

  // ---- 查询 ------------------------------------------------------------

  function snapshot(state, { limit, platform, days, minLikes, topic, diversify, topics } = {}) {
    const now = Date.now()
    const rows = (state.items || []).filter((item) => {
      if (topic && topic !== 'all') {
        const t = String(item.topic ?? '')
        if (t !== topic) return false
      }
      if (platform && platform !== 'all' && item.platform !== PLATFORM_ALIAS[platform] && item.platform !== platform) return false
      if (Number(minLikes) > 0 && item.likes < Number(minLikes)) return false
      if (Number(days) > 0 && item.date) {
        const t = Date.parse(`${item.date}T00:00:00`)
        if (Number.isFinite(t) && now - t > Number(days) * 86_400_000) return false
      }
      return true
    })
    const allTopics = Object.keys(
      (state.items || []).reduce((acc, i) => {
        const t = String(i.topic ?? '').trim()
        if (t) acc[t] = 1
        return acc
      }, {}),
    )
    let ordered = [...rows].sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
    if (diversify) {
      // 按内容形态轮转，避免同一类内容霸榜
      const buckets = new Map()
      for (const row of ordered) {
        const key = row.form || '其他'
        if (!buckets.has(key)) buckets.set(key, [])
        buckets.get(key).push(row)
      }
      const lists = [...buckets.values()]
      const mixed = []
      let idx = 0
      while (mixed.length < ordered.length) {
        let pushed = false
        for (const list of lists) {
          if (list[idx]) {
            mixed.push(list[idx])
            pushed = true
          }
        }
        if (!pushed) break
        idx += 1
      }
      ordered = mixed
    }
    return {
      updatedAt: state.updatedAt ?? null,
      topic: state.topic ?? settings.topic,
      topics: allTopics,
      keywords: state.keywords ?? [],
      total: rows.length,
      items: ordered
        .slice(0, Number(limit) > 0 ? Number(limit) : 20)
        .map((item, i) => ({ ...item, rank: i + 1 })),
      insights: state.insights ?? {},
      stats: state.stats ?? null,
      base: state.base ?? null,
      run: state.run ?? null,
    }
  }

  // ---- 工具 ------------------------------------------------------------

  const trendTool = {
    name: 'hotspot_trend',
    description: '读热点追踪器的排行榜，可按平台、时间窗和最低点赞筛选。用于选题和竞品分析。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '返回条数，默认 15，最大 50' },
        platform: { type: 'string', enum: ['all', 'xhs', 'dy', 'bili'], description: '平台，默认 all' },
        days: { type: 'number', description: '只看最近 N 天发布，0 表示不限' },
        minLikes: { type: 'number', description: '最低点赞数，0 表示不限' },
        topic: { type: 'string', description: '只看某个主题，all 表示全部' },
        diversify: { type: 'boolean', description: '按内容形态轮转，避免同类霸榜' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['total', 'items'],
        properties: {
          updatedAt: { type: 'string' },
          total: { type: 'number' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                rank: { type: 'number' },
                platform: { type: 'string' },
                form: { type: 'string' },
                title: { type: 'string' },
                likes: { type: 'number' },
                saves: { type: 'number' },
                comments: { type: 'number' },
                date: { type: 'string' },
                url: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const rows = value?.items ?? []
        if (!rows.length) return [{ type: 'text', text: '筛选后没有内容；换个时间窗/平台，或先跑一轮抓取。' }]
        const head = `热点追踪器（${value.updatedAt ?? '未知时间'}，命中 ${value.total} 条）`
        const body = rows
          .map((r) => `${r.rank}. [${r.platform}|${r.form}] ${r.title}（赞${r.likes} 藏${r.saves} 评${r.comments} ${r.date}）`)
          .join('\n')
        return [{ type: 'text', text: `${head}\n${body}` }]
      },
    },
    async execute(args) {
      const state = await readState()
      const snap = snapshot(state, {
        limit: Math.min(Number(args?.limit) > 0 ? Number(args.limit) : 15, 50),
        platform: args?.platform,
        days: Number(args?.days) || 0,
        minLikes: Number(args?.minLikes) || 0,
        topic: args?.topic,
        diversify: !!args?.diversify,
      })
      const out = {
        total: snap.total,
        items: snap.items.map((i) => ({
          rank: i.rank,
          platform: i.platform,
          form: i.form,
          title: i.title,
          likes: i.likes,
          saves: i.saves,
          comments: i.comments,
          date: i.date,
          url: i.url,
        })),
      }
      if (snap.updatedAt) out.updatedAt = snap.updatedAt
      return out
    },
  }

  const topicTool = {
    name: 'hotspot_topic',
    description: '给一个主题，生成一组平台搜索关键词并保存（同时写入采集器配置）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['topic'],
      properties: {
        topic: { type: 'string', description: '任意主题，例如“AI PPT”“露营装备”“考研英语”' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['topic', 'keywords'],
        properties: {
          topic: { type: 'string' },
          keywords: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_a, v) => [{ type: 'text', text: `主题「${v.topic}」的关键词（${v.keywords.length}）：${v.keywords.join('、')}` }],
    },
    async execute(args) {
      const topic = String(args?.topic ?? '').trim()
      const keywords = await expandKeywords(topic)
      const state = await readState()
      await writeState({ ...state, topic, keywords })
      if (crawlerReady()) await patchCrawlerKeywords(keywords)
      return { topic, keywords }
    },
  }

  const insightTool = {
    name: 'hotspot_insight',
    description: '对榜单里的一条内容生成选题拆解卡（钩子/结构/起量原因/可复用做法）。传 url 或标题片段定位。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '内容 id（就是原始链接）或标题片段' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'hook'],
        properties: {
          title: { type: 'string' },
          hook: { type: 'string' },
          structure: { type: 'array', items: { type: 'string' } },
          why: { type: 'array', items: { type: 'string' } },
          reuse: { type: 'array', items: { type: 'string' } },
          angle: { type: 'string' },
        },
      },
      render: (_a, v) => {
        const lines = [`【${v.title}】`, `钩子：${v.hook}`]
        if (v.structure?.length) lines.push('结构：' + v.structure.join(' → '))
        if (v.why?.length) lines.push('为什么起量：' + v.why.join('；'))
        if (v.reuse?.length) lines.push('可复用：' + v.reuse.join('；'))
        if (v.angle) lines.push('差异化角度：' + v.angle)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const key = String(args?.id ?? '').trim()
      if (!key) throw new Error('需要 id 或标题片段')
      const state = await readState()
      const item = (state.items || []).find((i) => i.id === key || i.url === key || i.title.includes(key))
      if (!item) throw new Error('榜单里没有匹配的内容')
      const card = await buildInsight(item)
      {
      // 重新读一次：generateText 期间已把本次调用记进 stats，别用旧快照覆盖
      const fresh = await readState()
      await writeState({ ...fresh, insights: { ...(fresh.insights ?? {}), [item.id]: card } })
    }
      await writeBackCard(item, card)
      return {
        title: item.title,
        hook: card.hook,
        structure: card.structure,
        why: card.why,
        reuse: card.reuse,
        angle: card.angle,
      }
    },
  }

  const docTool = {
    name: 'hotspot_sync',
    description: '把当前榜单同步进共享多维表格（按内容ID去重，只补新内容）。用于验收或补录。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          url: { type: 'string' },
          created: { type: 'number' },
          error: { type: 'string' },
        },
      },
      render: (_a, v) =>
        v.ok
          ? [{ type: 'text', text: `已同步多维表格：新增 ${v.created ?? 0} 行${v.url ? `，${v.url}` : ''}` }]
          : [{ type: 'text', text: `写入多维表格失败：${v.error || '未知原因'}` }],
    },
    async execute() {
      const state = await readState()
      if (!state.items?.length) return { ok: false, error: '还没有榜单数据' }
      const result = await publishBase(state, state.run ?? {})
      if (result.ok) {
        await writeState({
          ...state,
          base: {
            token: result.baseToken,
            tableId: result.tableId,
            url: result.url,
            lastSyncAt: new Date().toISOString(),
            lastCreated: result.created,
            lastSkipped: result.skipped,
          },
        })
      }
      return { ok: !!result.ok, url: result.url ?? '', created: result.created ?? 0, error: result.error ?? '' }
    },
  }

  const deepTool = {
    name: 'hotspot_deep',
    description: '对榜单里的一条内容做「内容级」深读：按可用材料自动升级——笔记正文/视频文案 → B站 AI 字幕 → 本机 SenseVoice 转写（离线免费）→ linkdigest（可选付费兜底），再用模型出拆解卡。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', description: '内容 id（原始链接）或标题片段' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'hook', 'source'],
        properties: {
          title: { type: 'string' },
          hook: { type: 'string' },
          structure: { type: 'array', items: { type: 'string' } },
          why: { type: 'array', items: { type: 'string' } },
          reuse: { type: 'array', items: { type: 'string' } },
          angle: { type: 'string' },
          source: { type: 'string' },
        },
      },
      render: (_a, v) => {
        const lines = [`【${v.title}】`, `材料：${v.source}`, `钩子：${v.hook}`]
        if (v.structure?.length) lines.push('结构：' + v.structure.join(' → '))
        if (v.why?.length) lines.push('为什么起量：' + v.why.join('；'))
        if (v.reuse?.length) lines.push('可复用：' + v.reuse.join('；'))
        if (v.angle) lines.push('差异化角度：' + v.angle)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const key = String(args?.id ?? '').trim()
      const state = await readState()
      const item = (state.items || []).find((i) => i.id === key || i.url === key || i.title.includes(key))
      if (!item) throw new Error('榜单里没有匹配的内容')
      const card = await performDeepRead(item)
      return {
        title: item.title,
        hook: card.hook,
        structure: card.structure,
        why: card.why,
        reuse: card.reuse,
        angle: card.angle,
        source: card.source,
      }
    },
  }

  const flywheelTool = {
    name: 'hotspot_flywheel',
    description: '读取多维表格里未采纳的「人工建议」，把方向并入关键词重新生成，并把这些建议标记为已采纳。用于人工纠偏后让采集跟着调整。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['applied'],
        properties: {
          applied: { type: 'number' },
          note: { type: 'string' },
          keywords: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_a, v) =>
        v.applied > 0
          ? [{ type: 'text', text: `已采纳 ${v.applied} 条人工建议，新词表（${(v.keywords || []).length}）：${(v.keywords || []).join('、')}` }]
          : [{ type: 'text', text: v.note || '没有待处理的人工建议' }],
    },
    async execute() {
      const out = await runFlywheel()
      const value = { applied: Number(out.applied) || 0, keywords: (out.keywords ?? []).map(String) }
      if (out.note) value.note = String(out.note)
      return value
    },
  }

  const transcribeTool = {
    name: 'hotspot_transcribe',
    description: '用本机语音识别（DSH 自带 sensevoice，离线免费）把一条视频口播转成文字。传入视频地址，或榜单里的内容 id/标题片段。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '榜单内容 id（原始链接）或标题片段；也可直接传视频 URL' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string' },
          seconds: { type: 'number' },
          source: { type: 'string' },
        },
      },
      render: (_a, v) =>
        v.text
          ? [{ type: 'text', text: `转写完成（${Math.round(v.seconds || 0)}s，${v.source}）：\n${v.text.slice(0, 1200)}` }]
          : [{ type: 'text', text: '没有识别到语音内容。' }],
    },
    async execute(args) {
      const raw = String(args?.id ?? '').trim()
      if (/^https?:\/\//i.test(raw) && !/bilibili|xiaohongshu|douyin/i.test(raw)) {
        throw new Error('请传榜单内容 id 或视频页面 URL')
      }
      let item
      if (/^https?:\/\//i.test(raw) && /(douyin|xhscdn|xiaohongshu|bilibili)/i.test(raw)) {
        // 直接给的是媒体/页面地址：当作视频源
        const isBili = /bilibili/i.test(raw)
        item = {
          url: raw,
          platform: isBili ? 'B站' : /douyin/i.test(raw) ? '抖音' : '小红书',
          // B站 的页面地址不能直接当媒体源，交给音频解析
          videoUrl: isBili ? '' : raw,
        }
      } else {
        const state = await readState()
        item = (state.items || []).find((i) => i.id === raw || i.url === raw || String(i.title || '').includes(raw))
      }
      if (!item) throw new Error('没找到这条内容')
      const out = await transcribeItem(item)
      const text = String(out.text ?? '')
      const value = {
        text,
        seconds: Number(out.seconds) || 0,
        source: out.truncated
          ? `本地 STT（已转 ${Math.round(out.seconds)}s / 全长约 ${Math.round(out.totalSeconds)}s，后半段未转）`
          : '本地 STT（sensevoice）',
      }
      if (!text) delete value.source
      return value
    },
  }

  const backfillTool = {
    name: 'hotspot_backfill',
    description: '批量补齐多维表格的「AI拆解」列：已有缓存的直接回写，其余逐条生成（后台跑，用 hotspot_status 看进度）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '最多处理多少条，0 表示全部' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['total'],
        properties: { total: { type: 'number' } },
      },
      render: (_a, v) => [{ type: 'text', text: `已开始回填 ${v.total} 条，用 hotspot_status 看进度。` }],
    },
    async execute(args) {
      return runBackfill(Number(args?.limit) || 0)
    },
  }

  const scanTool = {
    name: 'hotspot_scan',
    description: '启动一轮抓取（小红书/抖音/B站，走本机 MediaCrawler）。立即返回 runId，用 hotspot_status 查进度。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platforms: { type: 'array', items: { type: 'string', enum: ['xhs', 'dy', 'bili'] } },
        keywords: { type: 'array', items: { type: 'string' } },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'status'],
        properties: {
          runId: { type: 'string' },
          status: { type: 'string' },
          platforms: { type: 'array', items: { type: 'string' } },
          keywords: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_a, v) => [
        { type: 'text', text: `已启动 ${v.runId}（${(v.platforms || []).join('/')}，词表 ${(v.keywords || []).length} 个），用 hotspot_status 查进度。` },
      ],
    },
    async execute(args) {
      return runScan({ platforms: args?.platforms, keywords: args?.keywords })
    },
  }

  const statusTool = {
    name: 'hotspot_status',
    description: '查看抓取进度或最近一次结果。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string' },
          platform: { type: 'string' },
          message: { type: 'string' },
          startedAt: { type: 'string' },
          finishedAt: { type: 'string' },
          count: { type: 'number' },
          backfillStatus: { type: 'string' },
          backfillDone: { type: 'number' },
          backfillTotal: { type: 'number' },
          backfillFailed: { type: 'number' },
        },
      },
      render: (_a, v) => [
        {
          type: 'text',
          text: `状态：${v.status ?? 'idle'}${v.platform ? `（${v.platform}）` : ''}${v.count ? `，${v.count} 条` : ''}${v.backfillStatus ? `\n回填：${v.backfillStatus} ${v.backfillDone}/${v.backfillTotal}${v.backfillFailed ? `（失败 ${v.backfillFailed}）` : ''}` : ''}${v.message ? `\n${v.message}` : ''}`,
        },
      ],
    },
    async execute() {
      const source = current ?? (await readState()).run ?? { status: 'idle' }
      // 只回传 schema 声明过的字段；id/tokens/cost 属于 run 的内部记账
      const out = { status: String(source.status ?? 'idle') }
      for (const key of ['platform', 'message', 'startedAt', 'finishedAt']) {
        if (source[key]) out[key] = String(source[key])
      }
      if (Number.isFinite(Number(source.count))) out.count = Number(source.count)
      if (backfill) {
        out.backfillStatus = String(backfill.status)
        out.backfillDone = Number(backfill.done) || 0
        out.backfillTotal = Number(backfill.total) || 0
        out.backfillFailed = Number(backfill.failed) || 0
      }
      return out
    },
  }

  const diagTool = {
    name: 'hotspot_diag',
    description: '排查热点追踪器自身状态：连接服务、传输通道、采集器是否就绪。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connectionAvailable: { type: 'boolean' },
          rpcHandleAvailable: { type: 'boolean' },
          channelInstalled: { type: 'boolean' },
          crawlerReady: { type: 'boolean' },
          crawlerDir: { type: 'string' },
          platformCount: { type: 'number' },
          transport: { type: 'string' },
          transportError: { type: 'string' },
          services: { type: 'string' },
        },
      },
      render: (_a, v) => [
        {
          type: 'text',
          text: `连接=${v.connectionAvailable} 传输=${v.transport || 'none'} 采集器=${v.crawlerReady} STT=${v.services || '(none)'}${v.transportError ? ' 错误=' + v.transportError : ''}`,
        },
      ],
    },
    async execute() {
      let connectionAvailable = false
      let rpcHandleAvailable = false
      try {
        const c = typeof ctx.get === 'function' ? ctx.get('connection') : null
        connectionAvailable = !!c
        rpcHandleAvailable = !!(c && c.rpc && typeof c.rpc.handle === 'function')
      } catch {
        /* 服务不存在时会抛 */
      }
      const probe = ['speechToText', 'stt', 'asr', 'transcription']
        .filter((name) => {
          try {
            return !!ctx.get(name)
          } catch {
            return false
          }
        })
        .join(',')
      return {
        services: probe || '(none)',
        connectionAvailable,
        rpcHandleAvailable,
        channelInstalled: !!disposeRoute,
        crawlerReady: crawlerReady(),
        crawlerDir: settings.crawlerDir,
        platformCount: settings.platforms.length,
        transport,
        transportError,
      }
    },
  }

  ctx.effect(() => {
    const disposers = [trendTool, topicTool, insightTool, deepTool, transcribeTool, flywheelTool, backfillTool, scanTool, statusTool, diagTool, docTool].map((tool) => ctx.tools.register(tool))
    return () => {
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* 卸载容错 */
        }
      }
    }
  }, 'hotspot: tools')

  // ---- RPC -------------------------------------------------------------

  const endpoints = {
    async flywheel() {
      return runFlywheel()
    },
    async deep(payload) {
      const key = String(payload?.id ?? '').trim()
      const state = await readState()
      const item = (state.items || []).find((i) => i.id === key || i.url === key || i.title.includes(key))
      if (!item) throw new Error('榜单里没有匹配的内容')
      return performDeepRead(item)
    },

    async state(payload) {
      const state = await readState()
      return snapshot(state, {
        limit: Number(payload?.limit) > 0 ? Number(payload.limit) : settings.maxItems,
        platform: payload?.platform,
        days: Number(payload?.days) || 0,
        minLikes: Number(payload?.minLikes) || 0,
        topic: payload?.topic,
        diversify: !!payload?.diversify,
      })
    },
    async scan(payload) {
      return runScan({ platforms: payload?.platforms, keywords: payload?.keywords })
    },
    async status() {
      if (current) return { ...current, log: undefined }
      const state = await readState()
      return state.run ? { ...state.run } : { status: 'idle' }
    },
    async topic(payload) {
      const topic = String(payload?.topic ?? '').trim()
      const keywords = await expandKeywords(topic)
      const state = await readState()
      await writeState({ ...state, topic, keywords })
      if (crawlerReady()) await patchCrawlerKeywords(keywords)
      return { topic, keywords }
    },
    async insight(payload) {
      const key = String(payload?.id ?? '').trim()
      const state = await readState()
      const item = (state.items || []).find((i) => i.id === key || i.url === key || i.title.includes(key))
      if (!item) throw new Error('榜单里没有匹配的内容')
      const cached = state.insights?.[item.id]
      if (cached && !payload?.refresh) return cached
      const card = await buildInsight(item)
      {
      // 重新读一次：generateText 期间已把本次调用记进 stats，别用旧快照覆盖
      const fresh = await readState()
      await writeState({ ...fresh, insights: { ...(fresh.insights ?? {}), [item.id]: card } })
    }
      return card
    },
    async meta() {
      return {
        crawlerDir: settings.crawlerDir,
        ready: crawlerReady(),
        topic: settings.topic,
        platforms: settings.platforms.map((p) => ({ id: p, label: PLATFORM_ALIAS[p] })),
        baseUrl: settings.baseUrl,
      }
    },
  }

  async function handler(endpoint, payload) {
    const fn = Object.prototype.hasOwnProperty.call(endpoints, endpoint) ? endpoints[endpoint] : null
    if (!fn) return { ok: false, error: { code: 'bad-request', message: `unknown endpoint ${endpoint}`, details: {} } }
    try {
      return { ok: true, value: (await fn(payload ?? {})) ?? {} }
    } catch (error) {
      const message = String(error?.message ?? error)
      if (error?.code !== 'bad-request') log.warn(`[hotspot] rpc ${endpoint}: ${message}`)
      return { ok: false, error: { code: error?.code === 'bad-request' ? 'bad-request' : 'internal', message, details: {} } }
    }
  }

  // ---- 传输层 ---------------------------------------------------------
  // 本组合里 connection.rpc.handle 不可用（内部要 webServer 但未 inject），
  // 于是按 dsh-token-diet 的做法注册一个 webServer 前缀路由，客户端
  // 的 rpc.call 会自动回落到 `${CHANNEL}/${method}` 的 POST 信封。

  function softService(name) {
    try {
      const found = typeof ctx.get === 'function' ? ctx.get(name) : null
      if (found) return found
    } catch {
      /* 服务不存在时访问会抛 */
    }
    try {
      const viaProp = ctx[name]
      if (viaProp) return viaProp
    } catch {
      /* 同上 */
    }
    return null
  }

  function readJsonBody(request, limitBytes = 1_048_576) {
    return new Promise((resolve) => {
      const chunks = []
      let total = 0
      request.on('data', (chunk) => {
        total += chunk.length
        if (total > limitBytes) {
          resolve(null)
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      request.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          resolve(null)
        }
      })
      request.on('error', () => resolve(null))
    })
  }

  function isLoopbackHost(rawHost) {
    const host = String(rawHost || '').replace(/^\[|\]$/g, '').split(':')[0].toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0.0.0.0'
  }

  function trustedLocal(request) {
    const headers = request.headers ?? {}
    const rawHost = String(headers.host ?? '')
    if (!rawHost) return false
    if (!isLoopbackHost(rawHost)) {
      // 非回环监听时只接受监听地址本身
      try {
        const bind = softService('webServer')?.host
        if (!bind || String(bind).replace(/^\[|\]$/g, '') !== rawHost.split(':')[0]) return false
      } catch {
        return false
      }
    }
    if (String(headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false
    const origin = headers.origin
    if (typeof origin === 'string' && origin) {
      try {
        if (new URL(origin).host !== rawHost) return false
      } catch {
        return false
      }
    }
    return true
  }

  let disposeRoute = null
  let transport = 'none'
  let transportError = ''

  const installWebRoute = () => {
    const webServer = softService('webServer')
    if (!webServer || typeof webServer.register !== 'function') {
      transportError = 'webServer.register 不可用'
      return false
    }
    try {
      disposeRoute = webServer.register({
        kind: 'prefix',
        path: CHANNEL,
        handler: async (request, response) => {
          try {
            if (request.method !== 'POST') {
              response.writeHead(405, { 'content-type': 'text/plain' })
              response.end('method not allowed')
              return
            }
            if (!trustedLocal(request)) {
              response.writeHead(403, { 'content-type': 'text/plain' })
              response.end('forbidden')
              return
            }
            const body = await readJsonBody(request)
            if (!body || typeof body !== 'object') {
              response.writeHead(400, { 'content-type': 'text/plain' })
              response.end('invalid envelope')
              return
            }
            const prefix = `${CHANNEL}/`
            const pathname = String(request.url ?? '').split('?', 1)[0]
            let endpoint = ''
            if (pathname.startsWith(prefix)) {
              try {
                endpoint = decodeURIComponent(pathname.slice(prefix.length))
              } catch {
                endpoint = ''
              }
            }
            if (!endpoint) endpoint = body.method
            const result = await handler(endpoint, body.payload ?? {})
            response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            response.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result }))
          } catch (error) {
            log.warn(`[hotspot] web rpc failed: ${error && error.message ? error.message : error}`)
            if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' })
            response.end('internal error')
          }
        },
      })
      transport = 'webServer'
      transportError = ''
      log.info(`[hotspot] web rpc route installed at ${CHANNEL}`)
      return true
    } catch (error) {
      transportError = String(error && error.message ? error.message : error)
      log.warn(`[hotspot] web rpc install failed: ${transportError}`)
      return false
    }
  }

  const install = () => {
    if (disposeRoute) return
    // 优先 Connection RPC；失败的组合退回 webServer 前缀路由。
    try {
      const connection = softService('connection')
      if (connection?.rpc?.handle) {
        try {
          const disposer = connection.rpc.handle(CHANNEL, handler)
          if (typeof disposer === 'function') {
            disposeRoute = disposer
            transport = 'connection'
            log.info('[hotspot] rpc channel installed')
            return
          }
        } catch (error) {
          transportError = String(error && error.message ? error.message : error)
        }
      }
    } catch (error) {
      transportError = String(error && error.message ? error.message : error)
    }
    installWebRoute()
  }

  install()
  ctx.inject(['connection'], () => install())
  ctx.inject(['webServer'], () => install())
  ctx.effect(
    () => () => {
      if (disposeRoute) {
        try {
          disposeRoute()
        } catch {
          /* 卸载容错 */
        }
      }
      disposeRoute = null
    },
    'hotspot: rpc transport',
  )
}
