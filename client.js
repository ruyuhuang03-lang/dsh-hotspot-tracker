/**
 * AI PPT 雷达 —— Client 半边（Web）。
 *
 * 交互假设：用户只输入一个「主题」，关键词由 Host 调模型展开后自动写进采集器。
 * 榜单支持时间窗与最低点赞筛选；每条可让模型出一张选题拆解卡。
 */
window.__ModuleLoader__.load({
  id: '@local/hotspot-tracker',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const CHANNEL = '/hotspot-tracker'
    const PLATFORMS = [
      { id: 'all', label: '全部' },
      { id: 'xhs', label: '小红书' },
      { id: 'dy', label: '抖音' },
      { id: 'bili', label: 'B站' },
    ]
    const WINDOWS = [
      { days: 7, label: '近 7 天' },
      { days: 30, label: '近 30 天' },
      { days: 0, label: '不限' },
    ]
    const PLATFORM_TONE = {
      小红书: { bg: 'rgba(255, 36, 66, 0.10)', fg: '#e0243f' },
      抖音: { bg: 'rgba(22, 24, 35, 0.08)', fg: '#161823' },
      B站: { bg: 'rgba(0, 161, 214, 0.12)', fg: '#0087b3' },
    }

    function connectionOf(ctx) {
      try {
        const found = ctx.get('connection')
        if (found && found.rpc && typeof found.rpc.call === 'function') return found
      } catch (error) {
        /* 组合里没有浏览器载体 */
      }
      return undefined
    }

    async function call(ctx, method, payload) {
      const connection = connectionOf(ctx)
      if (!connection) throw new Error('DSH 连接不可用，刷新页面重试')
      const result = await connection.rpc.call(CHANNEL, method, payload || {}, undefined)
      if (!result || result.ok !== true) throw new Error((result && result.error && result.error.message) || '请求失败')
      return result.value
    }

    function fmtNum(n) {
      const v = Number(n) || 0
      if (v >= 10000) return (v / 10000).toFixed(v >= 100000 ? 0 : 1) + '万'
      return String(v)
    }

    const S = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        gap: 12,
        padding: '20px 24px 24px',
        color: 'var(--dsw-alias-text-primary, #1f2329)',
        boxSizing: 'border-box',
      },
      top: { display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' },
      title: { fontSize: 20, fontWeight: 600, lineHeight: '28px', margin: 0 },
      sub: { fontSize: 13, opacity: 0.6, marginTop: 2 },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      input: {
        flex: '0 1 260px',
        minWidth: 180,
        border: '1px solid var(--dsw-alias-border, rgba(0,0,0,0.12))',
        borderRadius: 8,
        padding: '6px 10px',
        fontSize: 13,
        lineHeight: '20px',
        background: 'var(--dsw-alias-bg-primary, #fff)',
        color: 'var(--dsw-alias-text-primary, #1f2329)',
        outline: 'none',
      },
      tabs: { display: 'inline-flex', padding: 3, borderRadius: 10, background: 'var(--dsw-alias-bg-secondary, rgba(0,0,0,0.04))', gap: 2 },
      tab: (active) => ({
        border: 'none',
        cursor: 'pointer',
        padding: '5px 12px',
        borderRadius: 8,
        fontSize: 13,
        lineHeight: '18px',
        background: active ? 'var(--dsw-alias-bg-primary, #fff)' : 'transparent',
        color: active ? 'var(--dsw-alias-text-primary, #1f2329)' : 'var(--dsw-alias-text-secondary, #646a73)',
        fontWeight: active ? 600 : 400,
        boxShadow: active ? '0 1px 2px rgba(0,0,0,0.08)' : 'none',
      }),
      btn: (disabled) => ({
        border: '1px solid var(--dsw-alias-border, rgba(0,0,0,0.12))',
        background: 'var(--dsw-alias-bg-primary, #fff)',
        color: 'var(--dsw-alias-text-primary, #1f2329)',
        borderRadius: 8,
        padding: '6px 14px',
        fontSize: 13,
        lineHeight: '18px',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        whiteSpace: 'nowrap',
      }),
      primary: (disabled) => ({
        border: '1px solid transparent',
        background: '#247bbf',
        color: '#fff',
        borderRadius: 8,
        padding: '6px 16px',
        fontSize: 13,
        lineHeight: '18px',
        fontWeight: 600,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.6 : 1,
        whiteSpace: 'nowrap',
      }),
      chips: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', minHeight: 28 },
      chip: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        borderRadius: 999,
        fontSize: 12,
        lineHeight: '18px',
        background: 'var(--dsw-alias-bg-secondary, rgba(0,0,0,0.05))',
        color: 'var(--dsw-alias-text-secondary, #646a73)',
      },
      meta: { fontSize: 12, opacity: 0.6, display: 'flex', gap: 12, flexWrap: 'wrap' },
      error: {
        fontSize: 13,
        color: '#c02d2d',
        background: 'rgba(192, 45, 45, 0.08)',
        border: '1px solid rgba(192, 45, 45, 0.24)',
        borderRadius: 8,
        padding: '8px 12px',
      },
      tableWrap: { flex: 1, minHeight: 0, overflow: 'auto', border: '1px solid var(--dsw-alias-border, rgba(0,0,0,0.08))', borderRadius: 12 },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
      th: {
        position: 'sticky',
        top: 0,
        zIndex: 1,
        textAlign: 'left',
        fontWeight: 600,
        fontSize: 12,
        padding: '10px 12px',
        background: 'var(--dsw-alias-bg-secondary, #f7f8fa)',
        borderBottom: '1px solid var(--dsw-alias-border, rgba(0,0,0,0.08))',
        whiteSpace: 'nowrap',
      },
      td: { padding: '10px 12px', borderBottom: '1px solid var(--dsw-alias-border, rgba(0,0,0,0.06))', verticalAlign: 'top' },
      empty: { padding: '48px 16px', textAlign: 'center', fontSize: 13, opacity: 0.6 },
      card: {
        margin: '2px 0 10px',
        padding: '12px 14px',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-secondary, #f7f8fa)',
        fontSize: 13,
        lineHeight: '22px',
      },
      cardLabel: { fontSize: 12, opacity: 0.55, marginRight: 6 },
      link: { border: 'none', background: 'transparent', color: '#247bbf', cursor: 'pointer', fontSize: 12, padding: '2px 0' },
    }

    function Badge({ text }) {
      const tone = PLATFORM_TONE[text] || { bg: 'rgba(0,0,0,0.06)', fg: 'inherit' }
      return h(
        'span',
        {
          style: {
            display: 'inline-block',
            padding: '1px 8px',
            borderRadius: 6,
            fontSize: 12,
            lineHeight: '18px',
            background: tone.bg,
            color: tone.fg,
            whiteSpace: 'nowrap',
          },
        },
        text,
      )
    }

    function InsightCard({ card, loading, error }) {
      if (loading) return h('div', { style: S.card }, 'AI 拆解中…')
      if (error) return h('div', { style: { ...S.card, color: '#c02d2d' } }, '拆解失败：' + error)
      if (!card) return null
      const line = (label, value) =>
        value
          ? h('div', { key: label }, h('span', { style: S.cardLabel }, label), h('span', null, value))
          : null
      return h(
        'div',
        { style: S.card },
        card.source ? h('div', { key: 'src', style: { fontSize: 12, opacity: 0.55, marginBottom: 4 } }, '材料：' + card.source + (card.chars ? ` · ${card.chars} 字` : '')) : null,
        line('钩子', card.hook),
        card.structure && card.structure.length ? line('结构', card.structure.join(' → ')) : null,
        card.why && card.why.length ? line('为什么起量', card.why.join('；')) : null,
        card.reuse && card.reuse.length ? line('可复用', card.reuse.join('；')) : null,
        card.angle ? line('差异化角度', card.angle) : null,
      )
    }

    function Panel(props) {
      const ctx = props && props.ctx
      const [topic, setTopic] = useState('AI PPT')
      const [state, setState] = useState({ items: [], total: 0, keywords: [], insights: {}, updatedAt: null, topics: [] })
      const [platform, setPlatform] = useState('all')
      const [topicFilter, setTopicFilter] = useState('all')
      const [diversify, setDiversify] = useState(true)
      const [days, setDays] = useState(0)
      const [minLikes, setMinLikes] = useState(0)
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [run, setRun] = useState(null)
      const [openId, setOpenId] = useState('')
      const [cards, setCards] = useState({})
      const [cardLoading, setCardLoading] = useState('')
      const [deepLoading, setDeepLoading] = useState('')
      const [cardError, setCardError] = useState({})
      const timer = useRef(null)

      const load = useCallback(async () => {
        try {
          setError('')
          const value = await call(ctx, 'state', { platform, days, minLikes, topic: topicFilter, diversify, limit: 300 })
          setState(value)
          if (value.topic) setTopic(value.topic)
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setLoading(false)
        }
      }, [ctx, platform, days, minLikes, topicFilter, diversify])

      useEffect(() => {
        load()
      }, [load])

      const poll = useCallback(async () => {
        try {
          const status = await call(ctx, 'status')
          setRun(status)
          if (!status || status.status !== 'running') {
            if (timer.current) {
              clearInterval(timer.current)
              timer.current = null
            }
            load()
          }
        } catch (e) {
          if (timer.current) {
            clearInterval(timer.current)
            timer.current = null
          }
        }
      }, [ctx, load])

      useEffect(
        () => () => {
          if (timer.current) clearInterval(timer.current)
        },
        [],
      )

      const genKeywords = useCallback(async () => {
        const t = String(topic || '').trim()
        if (!t) {
          setError('先填主题')
          return
        }
        try {
          setBusy('topic')
          setError('')
          const value = await call(ctx, 'topic', { topic: t })
          setState((prev) => ({ ...prev, topic: value.topic, keywords: value.keywords }))
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setBusy('')
        }
      }, [ctx, topic])

      const flywheel = useCallback(async () => {
        try {
          setBusy('flywheel')
          setError('')
          const out = await call(ctx, 'flywheel', {})
          if (out && out.keywords) {
            setState((prev) => ({ ...prev, keywords: out.keywords }))
            load()
          }
          if (!out || !out.applied) setError(out?.note || '没有待处理的人工建议')
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setBusy('')
        }
      }, [ctx, load])

      const scan = useCallback(async () => {
        try {
          setBusy('scan')
          setError('')
          const started = await call(ctx, 'scan', {})
          setRun(started)
          if (timer.current) clearInterval(timer.current)
          timer.current = setInterval(poll, 3000)
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setBusy('')
        }
      }, [ctx, poll])

      const openInsight = useCallback(
        async (item) => {
          if (openId === item.id) {
            setOpenId('')
            return
          }
          setOpenId(item.id)
          const cached = (state.insights || {})[item.id]
          if (cards[item.id] || cached) {
            if (!cards[item.id] && cached) setCards((prev) => ({ ...prev, [item.id]: cached }))
            return
          }
          try {
            setCardLoading(item.id)
            setCardError((prev) => ({ ...prev, [item.id]: '' }))
            const card = await call(ctx, 'insight', { id: item.id })
            setCards((prev) => ({ ...prev, [item.id]: card }))
          } catch (e) {
            setCardError((prev) => ({ ...prev, [item.id]: String((e && e.message) || e) }))
          } finally {
            setCardLoading('')
          }
        },
        [ctx, openId, cards, state.insights],
      )

      const openDeep = useCallback(
        async (item) => {
          if (openId !== item.id) setOpenId(item.id)
          try {
            setDeepLoading(item.id)
            setCardError((prev) => ({ ...prev, [item.id]: '' }))
            const card = await call(ctx, 'deep', { id: item.id })
            setCards((prev) => ({ ...prev, [item.id]: card }))
          } catch (e) {
            setCardError((prev) => ({ ...prev, [item.id]: String((e && e.message) || e) }))
          } finally {
            setDeepLoading('')
          }
        },
        [ctx, openId],
      )

      const scanning = !!(run && run.status === 'running')
      const rows = useMemo(() => state.items || [], [state])

      return h(
        'div',
        { style: S.page },
        h(
          'div',
          { style: S.top },
          h(
            'div',
            null,
            h('h1', { style: S.title }, '热点追踪器'),
            h('div', { style: S.sub }, '输入主题 → AI 生成关键词 → 抓三平台 → 去重入库 → 按热度拆解'),
          ),
          h(
            'div',
            { style: S.row },
            h('input', {
              style: S.input,
              value: topic,
              placeholder: '输入主题，例如：AI PPT',
              onChange: (e) => setTopic(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter') genKeywords()
              },
            }),
            h(
              'button',
              { style: S.btn(busy === 'topic'), disabled: busy === 'topic', onClick: genKeywords },
              busy === 'topic' ? '生成中…' : '生成关键词',
            ),
            h(
              'button',
              { style: S.btn(busy === 'flywheel'), disabled: busy === 'flywheel', onClick: flywheel },
              busy === 'flywheel' ? '采纳中…' : '采纳人工建议',
            ),
            h(
              'button',
              { style: S.primary(scanning || busy === 'scan'), disabled: scanning || busy === 'scan', onClick: scan },
              scanning ? '抓取中…' : '立即抓取',
            ),
          ),
        ),
        h(
          'div',
          { style: S.chips },
          h('span', { style: { fontSize: 12, opacity: 0.55 } }, '关键词'),
          (state.keywords || []).length
            ? state.keywords.map((k) => h('span', { key: k, style: S.chip }, k))
            : h('span', { style: { fontSize: 12, opacity: 0.55 } }, '还没有：点「生成关键词」由 AI 按主题展开'),
        ),
        h(
          'div',
          { style: S.row },
          h(
            'div',
            { style: S.tabs },
            PLATFORMS.map((p) => h('button', { key: p.id, style: S.tab(platform === p.id), onClick: () => setPlatform(p.id) }, p.label)),
          ),
          h(
            'div',
            { style: S.tabs },
            WINDOWS.map((w) => h('button', { key: w.days, style: S.tab(days === w.days), onClick: () => setDays(w.days) }, w.label)),
          ),
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: 0.75 } },
            '最低点赞',
            h('input', {
              style: { ...S.input, flex: '0 0 96px', minWidth: 0 },
              type: 'number',
              min: 0,
              value: minLikes,
              onChange: (e) => setMinLikes(Number(e.target.value) || 0),
            }),
          ),
          h(
            'select',
            {
              style: { ...S.input, flex: '0 0 140px', minWidth: 0 },
              value: topicFilter,
              onChange: (e) => setTopicFilter(e.target.value),
            },
            h('option', { value: 'all' }, '全部主题'),
            (state.topics || []).map((t) => h('option', { key: t, value: t }, t)),
          ),
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, opacity: 0.75 } },
            h('input', { type: 'checkbox', checked: diversify, onChange: (e) => setDiversify(e.target.checked) }),
            '视角轮转',
          ),
        ),
        h(
          'div',
          { style: S.meta },
          h('span', null, '上次抓取：' + (state.updatedAt ? new Date(state.updatedAt).toLocaleString() : '—')),
          h('span', null, '命中 ' + (state.total || 0) + ' 条'),
          scanning ? h('span', null, '抓取中' + (run.platform ? '（' + run.platform + '）' : '') + '…') : null,
          run && run.status === 'failed' ? h('span', { style: { color: '#c02d2d' } }, '上次失败：' + (run.message || '')) : null,
          run && run.status === 'limited' ? h('span', { style: { color: '#b26a00' } }, '⚠ ' + (run.message || '本轮 0 条')) : null,
          state.stats && state.stats.last
            ? h(
                'span',
                { style: { opacity: 0.9 } },
                '本轮模型：' +
                  Number(state.stats.last.tokens || 0).toLocaleString() +
                  ' tokens ≈ ¥' +
                  Number(state.stats.last.costCny || 0).toFixed(4) +
                  (state.stats.total
                    ? '（累计 ' + Number(state.stats.total.tokens || 0).toLocaleString() + ' tokens / ¥' + Number(state.stats.total.costCny || 0).toFixed(3) + '）'
                    : ''),
              )
            : null,
          state.base && state.base.url
            ? h('a', { href: state.base.url, target: '_blank', rel: 'noreferrer', style: { color: '#247bbf' } }, '多维表格内容库 ↗')
            : null,
          state.base && state.base.lastError
            ? h('span', { style: { color: '#c02d2d' } }, '多维表格写入失败：' + state.base.lastError)
            : null,
        ),
        error ? h('div', { style: S.error }, error) : null,
        h(
          'div',
          { style: S.tableWrap },
          loading
            ? h('div', { style: S.empty }, '加载中…')
            : rows.length === 0
              ? h('div', { style: S.empty }, '没有命中的内容：放宽时间窗/点赞门槛，或先点「立即抓取」。')
              : h(
                  'table',
                  { style: S.table },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', { style: { ...S.th, width: 44 } }, '#'),
                      h('th', { style: S.th }, '标题'),
                      h('th', { style: { ...S.th, width: 82 } }, '平台'),
                      h('th', { style: { ...S.th, width: 70 } }, '点赞'),
                      h('th', { style: { ...S.th, width: 70 } }, '收藏'),
                      h('th', { style: { ...S.th, width: 64 } }, '评论'),
                      h('th', { style: { ...S.th, width: 92 } }, '日期'),
                      h('th', { style: { ...S.th, width: 64 } }, 'AI'),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    rows.map((row, i) =>
                      h(
                        React.Fragment,
                        { key: row.id || row.title + i },
                        h(
                          'tr',
                          null,
                          h('td', { style: { ...S.td, opacity: 0.5 } }, String(row.rank || i + 1)),
                          h(
                            'td',
                            { style: S.td },
                            row.url
                              ? h('a', { href: row.url, target: '_blank', rel: 'noreferrer', style: { color: 'inherit' }, title: row.title }, row.title)
                              : row.title,
                            row.form ? h('span', { style: { marginLeft: 8, fontSize: 12, opacity: 0.5 } }, row.form) : null,
                          ),
                          h('td', { style: S.td }, h(Badge, { text: row.platform })),
                          h('td', { style: S.td }, fmtNum(row.likes)),
                          h('td', { style: S.td }, fmtNum(row.saves)),
                          h('td', { style: S.td }, fmtNum(row.comments)),
                          h('td', { style: { ...S.td, opacity: 0.7, whiteSpace: 'nowrap' } }, row.date || '—'),
                          h(
                            'td',
                            { style: { ...S.td, whiteSpace: 'nowrap' } },
                            h('button', { style: S.link, onClick: () => openInsight(row) }, openId === row.id ? '收起' : '解读'),
                            h('span', { style: { opacity: 0.3, margin: '0 4px' } }, '·'),
                            h('button', { style: S.link, onClick: () => openDeep(row) }, deepLoading === row.id ? '深读中…' : '深读'),
                          ),
                        ),
                        openId === row.id
                          ? h(
                              'tr',
                              null,
                              h(
                                'td',
                                { colSpan: 8, style: { ...S.td, paddingTop: 0 } },
                                h(InsightCard, {
                                  card: cards[row.id] || (state.insights || {})[row.id],
                                  loading: cardLoading === row.id || deepLoading === row.id,
                                  error: cardError[row.id],
                                }),
                              ),
                            )
                          : null,
                      ),
                    ),
                  ),
                ),
        ),
      )
    }

    function RadarIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 17
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 8.5, stroke: 'currentColor', strokeWidth: 1.6, opacity: 0.55 }),
        h('circle', { cx: 12, cy: 12, r: 4.5, stroke: 'currentColor', strokeWidth: 1.6, opacity: 0.8 }),
        h('path', { d: 'M12 12 L18.2 5.8', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
        h('circle', { cx: 12, cy: 12, r: 1.7, fill: 'currentColor' }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'hotspot-tracker', order: 40, label: () => '热点追踪器' }, RadarIcon),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'hotspot-tracker' }, function HotspotPage(slotProps) {
            return h(Panel, { ...slotProps, ctx })
          }),
        )
      },
    }
  },
})
