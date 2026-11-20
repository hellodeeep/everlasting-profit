import React, { useState, useCallback, useMemo, useEffect } from 'react'
import { RefreshCw, Calendar, AlertCircle, BarChart, ChevronDown, ChevronRight, ChevronLeft, X, Filter, AlertTriangle, Download, Clock, Check, Truck } from 'lucide-react'
import { fetchShopifyOrders, fetchMetaSpend, trackAwbs } from '../lib/api'
import { calculateFullPnL, formatINR, formatPercent, formatExact, setFamilyAliases } from '../lib/profitEngine'
import { calculateActualPnL } from '../lib/actualEngine'
import { getProducts, buildCampaignMap, buildVendorPriceMap, allocateMetaSpend } from '../lib/productDB'
import { useDataStore } from '../lib/dataStore'

function getDateRange(preset) {
  const today = new Date()
  const fmt = (d) => d.toISOString().split('T')[0]
  switch (preset) {
    case 'today': return { since: fmt(today), until: fmt(today) }
    case 'yesterday': { const y = new Date(today); y.setDate(y.getDate() - 1); return { since: fmt(y), until: fmt(y) } }
    case '7d': { const d = new Date(today); d.setDate(d.getDate() - 6); return { since: fmt(d), until: fmt(today) } }
    case '30d': { const d = new Date(today); d.setDate(d.getDate() - 29); return { since: fmt(d), until: fmt(today) } }
    case 'mtd': { const d = new Date(today.getFullYear(), today.getMonth(), 1); return { since: fmt(d), until: fmt(today) } }
    default: return null
  }
}

function shiftDate(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00')
  d.setDate(d.getDate() + days)
  return d.toISOString().split('T')[0]
}

// ---- Monthly tabs ----
const MONTH_START = { year: 2025, month: 4 } // month is 0-indexed, so 4 = May 2025
const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

function pad(n) { return String(n).padStart(2, '0') }

// Build list of months from MONTH_START through the current month, newest first
function buildMonths() {
  const out = []
  const now = new Date()
  let y = MONTH_START.year
  let m = MONTH_START.month
  while (y < now.getFullYear() || (y === now.getFullYear() && m <= now.getMonth())) {
    const since = `${y}-${pad(m + 1)}-01`
    const lastDay = new Date(y, m + 1, 0).getDate()
    const until = `${y}-${pad(m + 1)}-${pad(lastDay)}`
    const isCurrent = y === now.getFullYear() && m === now.getMonth()
    out.push({
      key: `m_${y}_${m}`,
      label: `${MONTH_NAMES[m]} ${String(y).slice(2)}`,
      since,
      until,
      isCurrent,
    })
    m++
    if (m > 11) { m = 0; y++ }
  }
  return out.reverse() // newest first
}

function Stat({ label, value, sub, color = 'text-txt-primary' }) {
  return (
    <div className="glass-card glass-card-hover p-4 fade-in">
      <p className="metric-label mb-2">{label}</p>
      <p className={`metric-value ${color}`}>{value}</p>
      {sub && <p className="metric-sub">{sub}</p>}
    </div>
  )
}

function PnLLine({ label, value, indent, bold }) {
  return (
    <div className={`flex justify-between py-1.5 ${indent ? 'pl-6' : ''} ${bold ? 'border-t border-brand-300/50 pt-2.5 mt-1.5' : ''}`}>
      <span className={`text-sm ${bold ? 'text-txt-primary font-semibold' : 'text-txt-muted'}`}>{label}</span>
      <span className={`font-mono text-sm ${bold ? 'font-bold text-txt-primary' : 'text-txt-secondary'}`}>{value}</span>
    </div>
  )
}

function exportCSV(pnl, dateLabel) {
  if (!pnl) return
  const rows = [
    ['Everlasting Profit Report', dateLabel],
    [],
    ['Metric', 'Value'],
    ['Orders', pnl.overview.activeOrders],
    ['Prepaid', pnl.overview.prepaidOrders],
    ['C2P', pnl.overview.c2pOrders],
    ['COD', pnl.overview.codOrders],
    ['Cancelled', pnl.overview.cancelledOrders],
    [],
    ['Revenue', ''],
    ['Prepaid Revenue', Math.round(pnl.revenue.prepaidRevenue)],
    ['C2P Expected', Math.round(pnl.revenue.c2pExpected)],
    ['COD Expected', Math.round(pnl.revenue.codExpected)],
    ['Expected Revenue', Math.round(pnl.revenue.expectedRevenue)],
    [],
    ['Expenses', ''],
    ['Meta Ads (incl GST)', Math.round(pnl.expenses.metaAds)],
    ['COGS', Math.round(pnl.expenses.cogs)],
    ['Boxes', Math.round(pnl.expenses.boxes)],
    ['Warranty Card', Math.round(pnl.expenses.warrantyCard)],
    ['Free Ring', Math.round(pnl.expenses.freeRing)],
    ['Packing Bags', Math.round(pnl.expenses.packingBags)],
    ['Shipping', Math.round(pnl.expenses.shipping)],
    ['Cashfree Fee', Math.round(pnl.expenses.cashfree)],
    ['Engage', Math.round(pnl.expenses.engage)],
    ['Checkout', Math.round(pnl.expenses.checkout)],
    ['Total Expenses', Math.round(pnl.expenses.total)],
    [],
    ['Expected Profit', Math.round(pnl.profit.expected)],
    ['Margin %', (pnl.profit.margin * 100).toFixed(1) + '%'],
    ['Per Order', Math.round(pnl.profit.perOrder)],
    [],
    ['Product', 'Units', 'Revenue', 'COGS', 'Meta', 'Profit', 'Margin'],
    ...pnl.products.map(p => [
      p.name, p.totalUnits, Math.round(p.revenue),
      Math.round(p.vendorCost), Math.round(p.metaSpend),
      Math.round(p.profit), (p.margin * 100).toFixed(1) + '%'
    ])
  ]
  const csv = rows.map(r => r.map(c => `"${c}"`).join(',')).join('\n')
  const blob = new Blob([csv], { type: 'text/csv' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `everlasting-profit-${dateLabel.replace(/\s/g, '-')}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

export default function Dashboard() {
  const { getCachedData, getAssembledRange, setCachedData, getCacheByKey, setCacheByKey, ready, syncing } = useDataStore()
  const [mode, setMode] = useState('expected')
  const [trackProgress, setTrackProgress] = useState(null)
  const [preset, setPreset] = useState('today')
  const [customRange, setCustomRange] = useState({ since: '', until: '' })
  const [selectedMonth, setSelectedMonth] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [productFilter, setProductFilter] = useState(null)
  const [showPnL, setShowPnL] = useState(false)
  const [showVariants, setShowVariants] = useState(true)
  const [monthProgress, setMonthProgress] = useState(null)

  const months = useMemo(() => buildMonths(), [])

  const dateRange = preset === 'month' && selectedMonth
    ? { since: selectedMonth.since, until: selectedMonth.until }
    : preset === 'custom' ? customRange : (getDateRange(preset) || customRange)
  const dateLabel = dateRange.since === dateRange.until ? dateRange.since : `${dateRange.since} to ${dateRange.until}`
  const cacheKey = `${dateRange.since}_${dateRange.until}`

  // Get cached data for current date range.
  // For a selected month, assemble from individual daily entries (small, reliable rows)
  // instead of one oversized month blob.
  const rawData = dateRange.since
    ? (preset === 'month'
        ? getAssembledRange(dateRange.since, dateRange.until)
        : getCachedData(dateRange.since, dateRange.until))
    : null
  const lastFetch = rawData?.fetchedAt ? new Date(rawData.fetchedAt) : null
  const isCached = !!rawData

  // Product database
  const dbProducts = useMemo(() => getProducts(), [rawData])
  const campaignMap = useMemo(() => buildCampaignMap(dbProducts), [dbProducts])
  const vendorPriceMap = useMemo(() => { setFamilyAliases(dbProducts); return buildVendorPriceMap(dbProducts) }, [dbProducts])

  const metaAllocation = useMemo(() => {
    if (!rawData?.metaCampaigns) return {}
    return allocateMetaSpend(rawData.metaCampaigns, campaignMap)
  }, [rawData, campaignMap])

  // Tracking keys mirror the order cache keys (per-day for months, single key otherwise)
  const trackingKeys = useMemo(() => {
    if (!dateRange.since) return []
    if (preset !== 'month') return [`tracking_${dateRange.since}_${dateRange.until}`]
    const keys = []
    const d = new Date(dateRange.since + 'T00:00:00'), end = new Date(dateRange.until + 'T00:00:00')
    while (d <= end) { const ds = d.toISOString().split('T')[0]; keys.push(`tracking_${ds}_${ds}`); d.setDate(d.getDate() + 1) }
    return keys
  }, [dateRange.since, dateRange.until, preset])

  const trackingMap = useMemo(() => {
    const m = {}
    trackingKeys.forEach(k => { const e = getCacheByKey(k); if (e?.map) Object.assign(m, e.map) })
    return m
  }, [trackingKeys, getCacheByKey])

  const pnl = useMemo(() => {
    if (!rawData?.orders) return null
    return mode === 'actual'
      ? calculateActualPnL(rawData.orders, trackingMap, metaAllocation, vendorPriceMap, productFilter)
      : calculateFullPnL(rawData.orders, metaAllocation, vendorPriceMap, productFilter)
  }, [rawData, metaAllocation, vendorPriceMap, productFilter, mode, trackingMap])

  const allPnl = useMemo(() => {
    if (!rawData?.orders) return null
    return mode === 'actual'
      ? calculateActualPnL(rawData.orders, trackingMap, metaAllocation, vendorPriceMap)
      : calculateFullPnL(rawData.orders, metaAllocation, vendorPriceMap)
  }, [rawData, metaAllocation, vendorPriceMap, mode, trackingMap])

  // Pull delivery status for every AWB in the current range (chunked, resumable, persisted per day)
  const syncTracking = useCallback(async () => {
    if (!rawData?.orders) return
    setError(null)
    // group orders by their cache key so each day's tracking map is stored alongside its orders
    const groups = {}
    if (preset === 'month') {
      rawData.orders.forEach(o => { const ds = (o.createdAt || '').slice(0, 10); if (ds) (groups[`tracking_${ds}_${ds}`] ||= []).push(o) })
    } else groups[`tracking_${dateRange.since}_${dateRange.until}`] = rawData.orders
    const keys = Object.keys(groups)
    const totalAwbs = rawData.orders.reduce((s, o) => s + (o.awbs?.length || 0), 0)
    let done = 0, warning = null
    setTrackProgress({ done: 0, total: totalAwbs, key: '' })
    try {
      for (const k of keys) {
        const existing = getCacheByKey(k)?.map || {}
        const map = { ...existing }
        const awbs = [...new Set(groups[k].flatMap(o => o.awbs || []))]
        const pending = awbs.filter(a => !map[a]?.terminal)
        done += awbs.length - pending.length
        for (let i = 0; i < pending.length; i += 250) {
          const chunk = pending.slice(i, i + 250)
          setTrackProgress({ done, total: totalAwbs, key: k.replace('tracking_', '').split('_')[0] })
          const r = await trackAwbs(chunk)
          Object.assign(map, r.results || {})
          if (r.warning) warning = r.warning
          done += chunk.length
        }
        setCacheByKey(k, { map })
      }
      if (warning) setError(warning)
    } catch (e) { setError(e.message) }
    finally { setTrackProgress(null) }
  }, [rawData, preset, dateRange.since, dateRange.until, getCacheByKey, setCacheByKey])

  const fetchData = useCallback(async () => {
    if (!dateRange.since || !dateRange.until) return
    setLoading(true)
    setError(null)
    setProductFilter(null)

    // Month preset: fetch day-by-day into small per-day cache entries.
    // Skip past days already cached (they never change). Always refetch today.
    if (preset === 'month') {
      try {
        const start = new Date(dateRange.since + 'T00:00:00')
        const end = new Date(dateRange.until + 'T00:00:00')
        const today = new Date(); today.setHours(0, 0, 0, 0)
        const days = []
        for (let d = new Date(start); d <= end && d <= today; d.setDate(d.getDate() + 1)) {
          days.push(d.toISOString().split('T')[0])
        }
        let done = 0
        const todayStr = today.toISOString().split('T')[0]
        const fetchDay = async (ds) => {
          const isToday = ds === todayStr
          const existing = getCachedData(ds, ds)
          // Skip only if the day is fully cached: has orders AND has Meta data.
          // Days synced during a Meta outage have orders but no campaigns — re-fetch those.
          const hasMeta = existing && Array.isArray(existing.metaCampaigns) && existing.metaCampaigns.length > 0
          // Days cached before v81 have no AWB/refund fields; reload them once so Actual mode works
          const hasShipFields = existing?.orders && (existing.orders.length === 0 || 'awbs' in existing.orders[0])
          const fullyCached = existing?.orders && hasMeta && hasShipFields
          if (fullyCached && !isToday) { done++; setMonthProgress({ done, total: days.length, day: ds }); return }
          // Reuse existing Meta data when only shipment fields are missing (saves a Meta call per day)
          const needMeta = !hasMeta || isToday
          const [sr, mr] = await Promise.allSettled([
            fetchShopifyOrders(ds, ds),
            needMeta ? fetchMetaSpend(ds, ds) : Promise.resolve(null),
          ])
          if (sr.status === 'rejected') throw new Error(`${ds}: ${sr.reason?.message || 'Shopify fetch failed'}`)
          const shopify = sr.value
          let metaCampaigns = existing?.metaCampaigns || [], metaRawSpend = existing?.metaRawSpend || 0
          if (needMeta && mr.status === 'fulfilled' && mr.value) {
            metaCampaigns = mr.value.campaigns || []
            metaRawSpend = mr.value.summary?.totalSpend || 0
          }
          setCachedData(ds, ds, { orders: shopify.orders, metaCampaigns, metaRawSpend, apiMeta: shopify.meta })
          done++
          setMonthProgress({ done, total: days.length, day: ds })
        }
        // 3 days in flight at a time
        for (let i = 0; i < days.length; i += 3) {
          await Promise.all(days.slice(i, i + 3).map(fetchDay))
        }
        setMonthProgress(null)
      } catch (err) {
        setError(err.message)
        setMonthProgress(null)
      } finally {
        setLoading(false)
      }
      return
    }

    try {
      // Fetch Shopify and Meta in parallel for speed
      const [shopifyResult, metaResult] = await Promise.allSettled([
        fetchShopifyOrders(dateRange.since, dateRange.until),
        fetchMetaSpend(dateRange.since, dateRange.until),
      ])

      if (shopifyResult.status === 'rejected') throw new Error(shopifyResult.reason?.message || 'Shopify fetch failed')
      const shopify = shopifyResult.value

      let metaCampaigns = []
      let metaRawSpend = 0
      if (metaResult.status === 'fulfilled' && metaResult.value) {
        metaCampaigns = metaResult.value.campaigns || []
        metaRawSpend = metaResult.value.summary?.totalSpend || 0
      }

      setCachedData(dateRange.since, dateRange.until, {
        orders: shopify.orders,
        metaCampaigns,
        metaRawSpend,
        apiMeta: shopify.meta,
      })
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [dateRange.since, dateRange.until, preset, setCachedData, getCachedData])

  // Auto-fetch if no cache exists for this range (only on preset change, not custom)
  useEffect(() => {
    if (preset !== 'custom' && dateRange.since && !getCachedData(dateRange.since, dateRange.until) && !loading) {
      // Don't auto-fetch, just clear product filter
      setProductFilter(null)
    }
  }, [preset])

  // Navigate single day forward/backward
  const canNavigateDay = dateRange.since === dateRange.until
  const goDay = (dir) => {
    const newDate = shiftDate(dateRange.since, dir)
    const today = new Date().toISOString().split('T')[0]
    if (newDate > today) return
    setCustomRange({ since: newDate, until: newDate })
    setPreset('custom')
    setProductFilter(null)
  }

  const p = pnl
  const ap = allPnl
  const missingCodes = ap?.products.filter(pr => !pr.hasCampaignCode) || []

  // Sort product families by order count (descending)
  const sortedFamilies = ap?.products.map(p => p.name).filter(Boolean) || []

  const presets = [
    { key: 'today', label: 'Today' }, { key: 'yesterday', label: 'Yesterday' },
    { key: '7d', label: '7 Days' }, { key: '30d', label: '30 Days' },
    { key: 'mtd', label: 'MTD' }, { key: 'custom', label: 'Custom' },
  ]

  return (
    <div className="space-y-4 fade-in">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold text-txt-primary">{productFilter || 'Profit Dashboard'}</h2>
          <p className="text-sm text-txt-muted mt-0.5">
            {dateLabel || 'Select a date range'}
            {rawData?.apiMeta && <span className="text-txt-muted ml-2">({rawData.apiMeta.rawOrderCount} orders)</span>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {isCached && <div className="flex items-center gap-1.5 text-xs text-cash-green bg-green-50 px-2.5 py-1 rounded-lg">
            <Check size={10} /> Cached {lastFetch && <span className="text-txt-muted">{lastFetch.toLocaleTimeString('en-IN', {hour:'2-digit',minute:'2-digit'})}</span>}
          </div>}
          {ap && <button onClick={() => exportCSV(ap, dateLabel)} className="btn-ghost flex items-center gap-1.5 text-xs">
            <Download size={12} /> CSV
          </button>}
          <button onClick={fetchData} disabled={loading || !dateRange.since} className="btn-primary flex items-center gap-2">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            {loading
              ? (monthProgress ? `Day ${monthProgress.done}/${monthProgress.total}...` : 'Fetching...')
              : isCached ? 'Refresh' : 'Fetch Data'}
          </button>
        </div>
      </div>

      {/* Monthly tabs */}
      <div className="glass-card p-3">
        <div className="flex items-center gap-2 mb-2">
          <Calendar size={14} className="text-txt-muted" />
          <span className="text-xs font-semibold text-accent uppercase tracking-wider">Monthly</span>
          {syncing && <span className="flex items-center gap-1 text-[10px] text-txt-muted"><RefreshCw size={9} className="animate-spin" /> syncing shared cache</span>}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {months.map(mo => {
            const asm = getAssembledRange(mo.since, mo.until)
            const hasCached = !!asm
            const fullyCached = asm && asm._missingDays === 0
            const isActive = preset === 'month' && selectedMonth?.key === mo.key
            return (
              <button key={mo.key}
                onClick={() => { setPreset('month'); setSelectedMonth(mo); setProductFilter(null) }}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all relative ${isActive ? 'bg-accent text-white' : 'text-txt-muted hover:text-accent hover:bg-ev-light border border-brand-300/50'}`}>
                {mo.label}{mo.isCurrent ? ' •' : ''}
                {hasCached && !isActive && <span className={`absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full ${fullyCached ? 'bg-cash-green' : 'bg-yellow-500'}`} />}
              </button>
            )
          })}
        </div>
      </div>

      {/* Date Range */}
      <div className="glass-card p-3 flex items-center gap-2 flex-wrap">
        {canNavigateDay && (
          <button onClick={() => goDay(-1)} className="p-1.5 rounded-lg text-txt-muted hover:text-accent hover:bg-ev-light">
            <ChevronLeft size={16} />
          </button>
        )}
        <Calendar size={16} className="text-txt-muted" />
        {presets.map(pr => {
          const range = pr.key !== 'custom' ? getDateRange(pr.key) : null
          const hasCached = range ? !!getCachedData(range.since, range.until) : false
          return (
            <button key={pr.key} onClick={() => { setPreset(pr.key); setSelectedMonth(null); setProductFilter(null) }}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all relative ${preset === pr.key ? 'bg-accent text-white' : 'text-txt-muted hover:text-accent hover:bg-ev-light'}`}>
              {pr.label}
              {hasCached && preset !== pr.key && <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-cash-green" />}
            </button>
          )
        })}
        {canNavigateDay && (
          <button onClick={() => goDay(1)} disabled={dateRange.since >= new Date().toISOString().split('T')[0]}
            className="p-1.5 rounded-lg text-txt-muted hover:text-accent hover:bg-ev-light disabled:opacity-30 disabled:cursor-not-allowed">
            <ChevronRight size={16} />
          </button>
        )}
        {preset === 'custom' && (
          <div className="flex gap-2 ml-2">
            <input type="date" value={customRange.since} onChange={e => setCustomRange(c => ({ ...c, since: e.target.value }))} className="input-field !w-40 !py-1.5 !text-xs" />
            <input type="date" value={customRange.until} onChange={e => setCustomRange(c => ({ ...c, until: e.target.value }))} className="input-field !w-40 !py-1.5 !text-xs" />
          </div>
        )}
      </div>

      {/* Expected / Actual toggle */}
      {rawData && (
        <div className="glass-card p-3 flex items-center gap-2 flex-wrap">
          <Truck size={16} className="text-txt-muted" />
          {[['expected', 'Expected'], ['actual', 'Actual']].map(([k, label]) => (
            <button key={k} onClick={() => setMode(k)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${mode === k ? 'bg-accent text-white' : 'text-txt-muted hover:text-accent hover:bg-ev-light border border-brand-300/50'}`}>
              {label}
            </button>
          ))}
          <span className="text-[11px] text-txt-muted ml-1">
            {mode === 'actual'
              ? 'Real outcomes: refunds deducted, COD/C2P counted only when delivered, freight only on shipped orders'
              : 'Model: COD 30% / C2P 65% delivery, freight at 70% dispatch'}
          </span>
          {mode === 'actual' && (
            <button onClick={syncTracking} disabled={!!trackProgress || loading} className="btn-primary flex items-center gap-2 ml-auto text-xs">
              <RefreshCw size={12} className={trackProgress ? 'animate-spin' : ''} />
              {trackProgress ? `Tracking ${trackProgress.done}/${trackProgress.total}${trackProgress.key ? ' · ' + trackProgress.key : ''}` : 'Sync delivery status'}
            </button>
          )}
        </div>
      )}

      {/* Actual-mode status */}
      {mode === 'actual' && ap && (() => {
        const a = ap.actual
        const sc = a.statusCounts
        const pct = Math.round(a.maturity * 100)
        const final = a.maturity >= 0.95
        return (
          <div className={`glass-card p-4 ${final ? 'border-green-200' : 'border-yellow-200'}`}>
            {!ap.hasAwbField && (
              <div className="mb-3 px-3 py-2 rounded-lg bg-yellow-50 border border-yellow-200 text-xs text-yellow-700">
                This period was cached before shipment data was added. Click <strong>Refresh</strong> to reload orders with AWBs and refunds, then Sync delivery status.
              </div>
            )}
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-semibold text-accent">Delivery maturity</span>
              <span className={`text-sm font-mono font-bold ${final ? 'text-cash-green' : 'text-yellow-600'}`}>
                {pct}% of shipped COD/C2P resolved {final ? '· final' : '· still settling'}
              </span>
            </div>
            <div className="w-full h-2.5 rounded-full bg-brand-200 overflow-hidden mb-3">
              <div className={`h-2.5 rounded-full ${final ? 'bg-cash-green' : 'bg-yellow-500'}`} style={{ width: `${Math.min(100, pct)}%` }} />
            </div>
            <div className="grid grid-cols-3 md:grid-cols-7 gap-3 text-center">
              {[
                ['Shipped', a.shippedOrders, 'text-txt-primary'],
                ['Delivered', sc.delivered, 'text-cash-green'],
                ['RTO', sc.rto, 'text-cash-red'],
                ['In transit', sc.in_transit, 'text-yellow-600'],
                ['Unshipped', sc.unshipped, 'text-txt-muted'],
                ['Untracked', sc.untracked, sc.untracked ? 'text-cash-red' : 'text-txt-muted'],
                ['Refunded', `₹${formatExact(ap.revenue.refunded)}`, 'text-cash-red'],
              ].map(([l, v, c]) => (
                <div key={l}><p className="text-[10px] text-txt-muted uppercase">{l}</p><p className={`text-base font-bold font-mono ${c}`}>{typeof v === 'number' ? formatExact(v) : v}</p></div>
              ))}
            </div>
            <div className="mt-3 flex flex-wrap gap-4 text-[11px] text-txt-muted">
              <span>COD delivery rate: <strong className="text-txt-primary">{ap.metrics.codDeliveryRate != null ? (ap.metrics.codDeliveryRate * 100).toFixed(0) + '%' : '--'}</strong> (model assumes 30%)</span>
              <span>C2P delivery rate: <strong className="text-txt-primary">{ap.metrics.c2pDeliveryRate != null ? (ap.metrics.c2pDeliveryRate * 100).toFixed(0) + '%' : '--'}</strong></span>
              <span>Revenue still in transit: <strong className="text-txt-primary">₹{formatExact(a.atStake)}</strong></span>
              <span>Freight is modelled (₹60 / ₹100 + ₹{a.cfg.rtoCharge} RTO) until the NimbusPost API key is added.</span>
              {sc.untracked > 0 && <span className="text-cash-red">{formatExact(sc.untracked)} shipped orders not yet checked with NimbusPost. Click Sync delivery status.</span>}
              {sc.fulfilledNoAwb > 0 && <span className="text-cash-red">{formatExact(sc.fulfilledNoAwb)} orders are marked fulfilled in Shopify but have no AWB (shipped outside NimbusPost sync?).</span>}
            </div>
          </div>
        )
      })()}

      {/* Not cached notice */}
      {!isCached && dateRange.since && !loading && (
        <div className="glass-card p-3 bg-ev-light text-sm text-txt-muted flex items-center gap-2">
          <Clock size={14} /> No data for {dateLabel}. Click {isCached ? 'Refresh' : 'Fetch Data'} to load.
        </div>
      )}

      {/* Product Filter - top 6 as pills, rest as dropdown */}
      {ap && (
        <div className="glass-card p-3 flex items-center gap-2 flex-wrap">
          <Filter size={14} className="text-txt-muted" />
          <button onClick={() => setProductFilter(null)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${!productFilter ? 'bg-accent text-white' : 'text-txt-muted hover:text-accent hover:bg-ev-light border border-brand-300/50'}`}>
            All Products
          </button>
          {sortedFamilies.slice(0, 6).map(f => {
            const prod = ap.products.find(p => p.name === f)
            return (
              <button key={f} onClick={() => setProductFilter(productFilter === f ? null : f)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${productFilter === f ? 'bg-accent text-white' : 'text-txt-muted hover:text-accent hover:bg-ev-light border border-brand-300/50'}`}>
                {f}
                <span className={`text-[10px] font-mono ${productFilter === f ? 'text-brand-200' : 'text-txt-muted'}`}>
                  {prod?.totalUnits || 0}
                </span>
              </button>
            )
          })}
          {sortedFamilies.length > 6 && (
            <select
              value={productFilter && !sortedFamilies.slice(0, 6).includes(productFilter) ? productFilter : ''}
              onChange={e => setProductFilter(e.target.value || null)}
              className="input-field !w-auto !py-1.5 !px-2 !text-xs !rounded-lg"
            >
              <option value="">+{sortedFamilies.length - 6} more</option>
              {sortedFamilies.slice(6).map(f => {
                const prod = ap.products.find(p => p.name === f)
                return <option key={f} value={f}>{f} ({prod?.totalUnits || 0})</option>
              })}
            </select>
          )}
        </div>
      )}

      {productFilter && <div className="glass-card p-2.5 flex items-center justify-between bg-ev-light">
        <span className="text-sm text-accent font-medium">Filtered: {productFilter}</span>
        <button onClick={() => setProductFilter(null)} className="flex items-center gap-1 text-xs text-txt-muted hover:text-accent"><X size={12} /> Clear</button>
      </div>}

      {error && <div className="glass-card p-4 border-red-200 bg-red-50 flex items-start gap-3">
        <AlertCircle size={18} className="text-cash-red mt-0.5" />
        <div><p className="text-sm text-cash-red font-medium">Error</p><p className="text-xs text-txt-muted mt-1">{error}</p></div>
      </div>}

      {/* Missing campaign codes - compact */}
      {!productFilter && missingCodes.length > 0 && rawData?.metaCampaigns?.length > 0 && (
        <div className="glass-card p-2.5 bg-yellow-50 border-yellow-200 text-xs text-yellow-700 flex items-center gap-2">
          <AlertTriangle size={12} className="shrink-0" />
          <span>{missingCodes.length} products missing campaign codes. </span>
          <button onClick={() => window.location.href = '/products'} className="underline font-medium">Fix in Products</button>
          {metaAllocation._unallocated_withGST > 0 && (
            <span className="ml-auto font-mono">₹{formatExact(metaAllocation._unallocated_withGST)} unallocated</span>
          )}
        </div>
      )}

      {p && (
        <>
          {/* Row 1: Orders & Payment Split */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Stat label="Total Orders" value={p.overview.activeOrders} sub={`Cancelled: ${p.overview.cancelledOrders}`} />
            <Stat label="Prepaid %" value={formatPercent(p.overview.prepaidRate)} sub={`${p.overview.prepaidOrders} orders`} color="text-cash-green" />
            <Stat label="C2P %" value={formatPercent(p.overview.c2pRate)} sub={`${p.overview.c2pOrders} orders (₹150 ea)`} color="text-yellow-600" />
            <Stat label="COD %" value={formatPercent(p.overview.codRate)} sub={`${p.overview.codOrders} orders (30% del)`} color="text-txt-muted" />
            <Stat label="Prepaid AOV" value={`₹${formatExact(p.metrics.aovPrepaid)}`} sub={`${p.overview.prepaidOrders} orders`} />
            <Stat label="C2P AOV" value={`₹${formatExact(p.metrics.aovC2p)}`} sub={`${p.overview.c2pOrders} orders`} />
            <Stat label="COD AOV" value={`₹${formatExact(p.metrics.aovCod)}`} sub={`${p.overview.codOrders} orders`} />
            <Stat label="CAC (incl. GST)" value={`₹${formatExact(p.metrics.cacWithGST)}`}
              sub={`Pre-GST: ₹${formatExact(p.metrics.cacPreGST)}`}
              color={p.metrics.cacPreGST > 0 && p.metrics.cacPreGST <= 500 ? 'text-cash-green' : p.metrics.cacPreGST > 500 ? 'text-cash-red' : 'text-txt-muted'} />
          </div>

          {/* Row 2: Revenue & Profit */}
          <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
            <Stat label={mode === 'actual' ? 'Prepaid Collected (net refunds)' : 'Prepaid Revenue (incl. C2P)'} value={`₹${formatExact(p.revenue.prepaidRevenueTotal)}`}
              sub={mode === 'actual' ? `Refunded: ₹${formatExact(p.revenue.refunded || 0)}` : `Prepaid: ₹${formatExact(p.revenue.prepaidRevenue)} + C2P: ₹${formatExact(p.revenue.c2pUpfront)}`} color="text-cash-green" />
            <Stat label={mode === 'actual' ? 'COD Delivered Revenue' : 'COD Expected Revenue'} value={`₹${formatExact(p.revenue.codRevenueExpected)}`}
              sub={mode === 'actual' ? `In transit: ₹${formatExact(p.actual?.atStake || 0)}` : 'COD at 30%, C2P remaining at 65%'} color="text-txt-muted" />
            <Stat label="Meta Spend (incl. GST)" value={`₹${formatExact(p.expenses.metaAds)}`}
              sub={`Pre-GST: ₹${formatExact(p.expenses.metaAdsPreGST)}`}
              color="text-txt-muted" />
            <Stat label="Spend → Prepaid Multiple" value={`${p.metrics.prepaidToAdSpend > 0 ? p.metrics.prepaidToAdSpend.toFixed(2) + 'x' : '--'}`}
              sub={`₹${formatExact(p.revenue.cashfreeCollection)} Cashfree ÷ ₹${formatExact(p.expenses.metaAds)} Meta+GST`}
              color={p.metrics.prepaidToAdSpend >= 2 ? 'text-cash-green' : p.metrics.prepaidToAdSpend >= 1 ? 'text-yellow-600' : 'text-cash-red'} />
            <Stat label={mode === 'actual' ? 'Actual Profit' : 'Expected Profit'} value={`₹${formatExact(p.profit.expected)}`}
              sub={`${formatPercent(p.profit.margin)} margin | ₹${Math.round(p.profit.perOrder)}/order`}
              color={p.profit.expected >= 0 ? 'text-cash-green' : 'text-cash-red'} />
            <Stat label={mode === 'actual' ? 'Actual Revenue' : 'Expected Revenue'} value={`₹${formatExact(p.revenue.expectedRevenue)}`}
              sub={`COGS+Logistics: ₹${formatExact(p.expenses.cogs + p.expenses.logistics + p.expenses.totalFees)}`} />
          </div>

          {/* Profit by Product (coded products only) */}
          {!productFilter && ap && (() => {
            const coded = ap.products.filter(pr => pr.hasCampaignCode)
            if (coded.length === 0) return null
            const ranked = [...coded].sort((a, b) => b.profit - a.profit)
            const totalProfit = ranked.reduce((s, x) => s + x.profit, 0)
            const maxAbs = Math.max(1, ...ranked.map(x => Math.abs(x.profit)))
            const codedProfit = totalProfit
            const codedRevenue = ranked.reduce((s, x) => s + x.revenue, 0)
            const codedMeta = ranked.reduce((s, x) => s + x.metaSpend, 0)
            return (
              <div className="glass-card overflow-hidden">
                <div className="px-5 py-3 border-b border-brand-300/50 flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-accent">Profit by Product</h3>
                  <span className="text-[11px] text-txt-muted">{ranked.length} coded products · total {mode === 'actual' ? 'actual' : 'expected'} profit ₹{formatExact(codedProfit)}</span>
                </div>
                <div className="p-3 space-y-1.5">
                  {ranked.map(pr => {
                    const share = codedProfit > 0 ? pr.profit / codedProfit : 0
                    const pos = pr.profit >= 0
                    return (
                      <button key={pr.name} onClick={() => setProductFilter(pr.name)}
                        className="w-full flex items-center gap-3 px-2 py-1.5 rounded-lg hover:bg-ev-light transition-colors text-left">
                        <span className="text-xs font-medium text-txt-primary w-44 shrink-0 truncate">{pr.name}</span>
                        <span className="text-[10px] font-mono text-txt-muted w-10 shrink-0">{pr.orderCount}</span>
                        <div className="flex-1 h-4 rounded bg-brand-100 overflow-hidden relative">
                          <div className={`h-4 ${pos ? 'bg-cash-green/70' : 'bg-cash-red/70'}`} style={{ width: `${Math.max(2, Math.abs(pr.profit) / maxAbs * 100)}%` }} />
                        </div>
                        <span className={`text-xs font-mono font-bold w-24 text-right shrink-0 ${pos ? 'text-cash-green' : 'text-cash-red'}`}>₹{formatExact(pr.profit)}</span>
                        <span className="text-[10px] font-mono text-txt-muted w-12 text-right shrink-0">{(share * 100).toFixed(0)}%</span>
                        <span className={`text-[10px] font-mono w-14 text-right shrink-0 ${pr.margin >= 0.2 ? 'text-cash-green' : pr.margin >= 0 ? 'text-yellow-600' : 'text-cash-red'}`}>{formatPercent(pr.margin)}</span>
                      </button>
                    )
                  })}
                </div>
                <div className="px-5 py-2.5 border-t border-brand-300/50 bg-ev-light flex items-center gap-6 text-[11px] text-txt-muted">
                  <span>Coded revenue: <strong className="text-txt-primary font-mono">₹{formatExact(codedRevenue)}</strong></span>
                  <span>Coded Meta spend: <strong className="text-txt-primary font-mono">₹{formatExact(codedMeta)}</strong></span>
                  <span>Coded profit: <strong className={`font-mono ${codedProfit >= 0 ? 'text-cash-green' : 'text-cash-red'}`}>₹{formatExact(codedProfit)}</strong></span>
                  <span className="ml-auto">Bars = profit size · click a row to drill in</span>
                </div>
              </div>
            )
          })()}

          {/* P&L */}
          <div className="glass-card overflow-hidden">
            <button onClick={() => setShowPnL(!showPnL)} className="w-full px-5 py-3 flex items-center justify-between hover:bg-ev-light">
              <h3 className="text-sm font-semibold text-accent">P&L Statement</h3>
              <ChevronDown size={16} className={`text-txt-muted transition-transform ${showPnL ? 'rotate-180' : ''}`} />
            </button>
            {showPnL && (
              <div className="px-5 py-3 border-t border-brand-300/50">
                {mode === 'actual' ? (<>
                <div className="text-[10px] text-txt-muted uppercase tracking-wider mb-1">Income (collected)</div>
                <PnLLine label={`Prepaid collected (${p.overview.prepaidOrders} orders)`} value={`₹${formatExact(p.actual.byType.prepaid.collected + p.actual.byType.prepaid.refunded)}`} indent />
                <PnLLine label={`C2P upfront (${p.overview.c2pOrders} x ₹150)`} value={`₹${formatExact(p.overview.c2pOrders * 150)}`} indent />
                <PnLLine label={`C2P remainder on delivery (${p.actual.byType.c2p.delivered} delivered)`} value={`₹${formatExact(Math.max(0, p.actual.byType.c2p.collected + p.actual.byType.c2p.refunded - p.overview.c2pOrders * 150))}`} indent />
                <PnLLine label={`COD on delivery (${p.actual.byType.cod.delivered} of ${p.overview.codOrders} delivered)`} value={`₹${formatExact(p.actual.byType.cod.collected)}`} indent />
                <PnLLine label="Refunds" value={`-₹${formatExact(p.revenue.refunded)}`} indent />
                <PnLLine label="Actual Revenue" value={`₹${formatExact(p.revenue.actualRevenue)}`} bold />
                {p.actual.atStake > 0 && <p className="ml-6 text-[11px] text-yellow-600 mt-1">₹{formatExact(p.actual.atStake)} more is still in transit ({p.actual.byType.cod.pending + p.actual.byType.c2p.pending} COD/C2P orders not yet delivered or returned)</p>}
                <div className="text-[10px] text-txt-muted uppercase tracking-wider mt-3 mb-1">Expenses</div>
                <PnLLine label="Meta Ads (incl. 18% GST)" value={`-₹${formatExact(p.expenses.metaAds)}`} indent />
                <PnLLine label={`COGS (shipped units)`} value={`-₹${formatExact(p.expenses.cogs)}`} indent />
                <p className="ml-6 text-[11px] text-txt-muted">of which ₹{formatExact(p.expenses.cogsRto)} went out on orders that returned (RTO). Unshipped orders excluded: ₹{formatExact(p.expenses.cogsUnshipped)}.</p>
                {p.unpriced?.units > 0 && (
                  <div className="ml-6 my-1.5 px-3 py-2 rounded-lg bg-yellow-50 border border-yellow-200 text-xs text-yellow-700">
                    COGS missing: {formatExact(p.unpriced.units)} units had no vendor price. Top: {p.unpriced.families.slice(0, 5).map(f => f.name).join(', ')}
                  </div>
                )}
                <PnLLine label={`Boxes (${p.overview.shippedOrders} shipped x ₹34.3)`} value={`-₹${formatExact(p.expenses.boxes)}`} indent />
                <PnLLine label="Warranty Card (shipped)" value={`-₹${formatExact(p.expenses.warrantyCard)}`} indent />
                <PnLLine label="Free Ring (prepaid shipped x ₹17.51)" value={`-₹${formatExact(p.expenses.freeRing)}`} indent />
                <PnLLine label="Packing Bags (shipped)" value={`-₹${formatExact(p.expenses.packingBags)}`} indent />
                <PnLLine label={`Forward shipping (${p.overview.shippedOrders} shipped: ₹60 prepaid / ₹100 COD)`} value={`-₹${formatExact(p.expenses.shipping)}`} indent />
                <PnLLine label={`RTO charges (${p.overview.rtoOrders} returns x ₹${p.actual.cfg.rtoCharge})`} value={`-₹${formatExact(p.expenses.rtoCharges)}`} indent />
                <PnLLine label="Cashfree (1.34% of net collection)" value={`-₹${formatExact(p.expenses.cashfree)}`} indent />
                <PnLLine label="Engage" value={`-₹${formatExact(p.expenses.engage)}`} indent />
                <PnLLine label="Checkout (Fastrr)" value={`-₹${formatExact(p.expenses.checkout)}`} indent />
                </>) : (<>
                <div className="text-[10px] text-txt-muted uppercase tracking-wider mb-1">Income</div>
                <PnLLine label="Prepaid (Cashfree)" value={`₹${formatExact(p.revenue.prepaidRevenue)}`} indent />
                <PnLLine label={`C2P upfront (${p.overview.c2pOrders} x ₹150)`} value={`₹${formatExact(p.revenue.c2pUpfront)}`} indent />
                <PnLLine label="C2P COD portion (65%)" value={`₹${formatExact(Math.max(0, p.revenue.c2pExpected - (p.revenue.c2pUpfront || p.overview.c2pOrders * 150)))}`} indent />
                <PnLLine label="COD revenue (30%)" value={`₹${formatExact(p.revenue.codExpected)}`} indent />
                <PnLLine label="Expected Revenue" value={`₹${formatExact(p.revenue.expectedRevenue)}`} bold />
                <div className="text-[10px] text-txt-muted uppercase tracking-wider mt-3 mb-1">Expenses</div>
                <PnLLine label="Meta Ads (incl. 18% GST)" value={`-₹${formatExact(p.expenses.metaAds)}`} indent />
                <PnLLine label="COGS (Vendor)" value={`-₹${formatExact(p.expenses.cogs)}`} indent />
                {p.unpriced?.units > 0 && (
                  <div className="ml-6 my-1.5 px-3 py-2 rounded-lg bg-yellow-50 border border-yellow-200 text-xs">
                    <div className="flex justify-between text-yellow-700">
                      <span className="font-medium">COGS missing: {formatExact(p.unpriced.units)} units had no vendor price (₹{formatExact(p.unpriced.revenue)} revenue)</span>
                      <span className="text-yellow-600">profit is overstated by their real cost</span>
                    </div>
                    <div className="mt-1 text-yellow-600">
                      Top unpriced: {p.unpriced.families.slice(0, 6).map(f => `${f.name} (${formatExact(f.units)})`).join(', ')}
                      {p.unpriced.families.length > 6 && ` +${p.unpriced.families.length - 6} more`}
                    </div>
                  </div>
                )}
                <PnLLine label={`Boxes (${p.overview.boxOrders || p.overview.totalOrders} orders x ₹34.3)`} value={`-₹${formatExact(p.expenses.boxes)}`} indent />
                <PnLLine label="Warranty Card (prepaid + COD@70%)" value={`-₹${formatExact(p.expenses.warrantyCard)}`} indent />
                <PnLLine label={`Free Ring (${p.overview.prepaidOrders} prepaid x ₹17.51)`} value={`-₹${formatExact(p.expenses.freeRing)}`} indent />
                <PnLLine label="Packing Bags (prepaid + COD@70%)" value={`-₹${formatExact(p.expenses.packingBags)}`} indent />
                <PnLLine label={`Shipping (${p.overview.prepaidOrders}x₹60 + ${p.overview.codC2pOrders || 0}x₹100@70%)`} value={`-₹${formatExact(p.expenses.shipping)}`} indent />
                <PnLLine label="Cashfree (1.34%)" value={`-₹${formatExact(p.expenses.cashfree)}`} indent />
                <PnLLine label="Engage" value={`-₹${formatExact(p.expenses.engage)}`} indent />
                <PnLLine label="Checkout (Fastrr)" value={`-₹${formatExact(p.expenses.checkout)}`} indent />
                </>)}
                <PnLLine label="Total Expenses" value={`-₹${formatExact(p.expenses.total)}`} bold />
                <div className="mt-2" />
                <PnLLine label={mode === 'actual' ? 'ACTUAL PROFIT' : 'EXPECTED PROFIT'} value={`${p.profit.expected < 0 ? '-' : ''}₹${formatExact(Math.abs(p.profit.expected))}`} bold />
                <PnLLine label="Margin %" value={formatPercent(p.profit.margin)} />
                <PnLLine label="Per Order" value={`₹${Math.round(p.profit.perOrder)}`} />
              </div>
            )}
          </div>

          {/* Product Table */}
          {!productFilter && ap && (
            <div className="glass-card overflow-hidden">
              <div className="px-5 py-3 border-b border-brand-300/50">
                <h3 className="text-sm font-semibold text-accent">Product Breakdown -- click to drill in</h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left whitespace-nowrap">
                  <thead>
                    <tr className="border-b border-brand-300/50 text-[10px] text-txt-muted uppercase tracking-wider">
                      <th className="py-2.5 px-3">Product</th>
                      <th className="py-2.5 px-2 text-right">Orders</th>
                      <th className="py-2.5 px-2 text-right">Prepaid%</th>
                      <th className="py-2.5 px-2 text-right">C2P%</th>
                      <th className="py-2.5 px-2 text-right">COD%</th>
                      <th className="py-2.5 px-2 text-right">{mode === 'actual' ? 'Deliv.' : 'P.AOV'}</th>
                      <th className="py-2.5 px-2 text-right">{mode === 'actual' ? 'RTO' : 'C2P.AOV'}</th>
                      <th className="py-2.5 px-2 text-right">{mode === 'actual' ? 'Del %' : 'COD.AOV'}</th>
                      <th className="py-2.5 px-2 text-right">Prepaid Rev</th>
                      <th className="py-2.5 px-2 text-right">COD Rev</th>
                      <th className="py-2.5 px-2 text-right">Meta ₹</th>
                      <th className="py-2.5 px-2 text-right">CAC+GST</th>
                      <th className="py-2.5 px-2 text-right">Prep/Ad%</th>
                      <th className="py-2.5 px-2 text-right">Profit</th>
                      <th className="py-2.5 px-2 text-right">Margin</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ap.products.map(prod => (
                      <tr key={prod.name} onClick={() => setProductFilter(prod.name)}
                        className="border-b border-brand-300/50/50 hover:bg-ev-light cursor-pointer group">
                        <td className="py-2.5 px-3 text-sm font-medium group-hover:text-txt-primary">
                          <div className="flex items-center gap-1.5">
                            <ChevronRight size={12} className="text-txt-muted group-hover:text-accent" />
                            <span className="text-accent">{prod.name}</span>
                            {!prod.hasCampaignCode && rawData?.metaCampaigns?.length > 0 && <AlertTriangle size={10} className="text-yellow-600" />}
                          </div>
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs font-bold text-txt-primary">{prod.orderCount}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-cash-green">{(prod.prepaidPct*100).toFixed(0)}%</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-yellow-600">{(prod.c2pPct*100).toFixed(0)}%</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-muted">{(prod.codPct*100).toFixed(0)}%</td>
                        {mode === 'actual' ? (<>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-cash-green">{prod.deliveredCount ?? '--'}</td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs ${prod.rtoCount > 0 ? 'text-cash-red' : 'text-txt-muted'}`}>{prod.rtoCount ?? '--'}</td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs ${prod.deliveryRate == null ? 'text-txt-muted' : prod.deliveryRate >= 0.5 ? 'text-cash-green' : 'text-cash-red'}`}>{prod.deliveryRate == null ? '--' : `${Math.round(prod.deliveryRate * 100)}%`}</td>
                        </>) : (<>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-secondary">{prod.aovPrepaid > 0 ? `₹${formatExact(prod.aovPrepaid)}` : '--'}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-secondary">{prod.aovC2p > 0 ? `₹${formatExact(prod.aovC2p)}` : '--'}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-secondary">{prod.aovCod > 0 ? `₹${formatExact(prod.aovCod)}` : '--'}</td>
                        </>)}
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-cash-green">₹{formatExact(prod.prepaidRevenueTotal)}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-muted">₹{formatExact(prod.codRevenueExpected)}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-muted">
                          {prod.hasCampaignCode ? `₹${formatExact(prod.metaSpend)}` : <span className="text-yellow-600">--</span>}
                        </td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs ${prod.hasCampaignCode ? (prod.cacWithGST > 0 ? 'text-txt-secondary' : 'text-txt-muted') : 'text-yellow-600'}`}>
                          {prod.hasCampaignCode ? (prod.cacWithGST > 0 ? `₹${formatExact(prod.cacWithGST)}` : '--') : '--'}
                        </td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs ${prod.prepaidToAdSpend >= 1.5 ? 'text-cash-green' : prod.prepaidToAdSpend > 0 ? 'text-cash-red' : 'text-txt-muted'}`}>
                          {prod.hasCampaignCode && prod.prepaidToAdSpend > 0 ? `${(prod.prepaidToAdSpend*100).toFixed(0)}%` : '--'}
                        </td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs font-bold ${prod.hasCampaignCode ? (prod.profit >= 0 ? 'text-cash-green' : 'text-cash-red') : 'text-yellow-600'}`}>
                          {prod.hasCampaignCode ? `₹${formatExact(prod.profit)}` : '--'}
                        </td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs ${prod.hasCampaignCode ? (prod.margin >= 0.2 ? 'text-cash-green' : prod.margin >= 0 ? 'text-yellow-600' : 'text-cash-red') : 'text-yellow-600'}`}>
                          {prod.hasCampaignCode ? formatPercent(prod.margin) : '--'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-brand-300 bg-ev-light">
                      <td className="py-2.5 px-3 font-bold text-accent text-sm">TOTAL</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold text-txt-primary">{ap.overview.activeOrders}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold text-cash-green">{(ap.overview.prepaidRate*100).toFixed(0)}%</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold text-yellow-600">{(ap.overview.c2pRate*100).toFixed(0)}%</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">{(ap.overview.codRate*100).toFixed(0)}%</td>
                      {mode === 'actual' ? (<>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold text-cash-green">{ap.overview.deliveredOrders}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold text-cash-red">{ap.overview.rtoOrders}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">{ap.metrics.codDeliveryRate != null ? Math.round(ap.metrics.codDeliveryRate * 100) + '%' : '--'}</td>
                      </>) : (<>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">₹{formatExact(ap.metrics.aovPrepaid)}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">₹{formatExact(ap.metrics.aovC2p)}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">₹{formatExact(ap.metrics.aovCod)}</td>
                      </>)}
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold text-cash-green">₹{formatExact(ap.revenue.prepaidRevenueTotal)}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">₹{formatExact(ap.revenue.codRevenueExpected)}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">₹{formatExact(ap.expenses.metaAds)}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">₹{formatExact(ap.metrics.cacWithGST)}</td>
                      <td className={`py-2.5 px-2 text-right font-mono text-xs font-bold ${ap.metrics.prepaidToAdSpend >= 1.5 ? 'text-cash-green' : 'text-cash-red'}`}>
                        {ap.metrics.prepaidToAdSpend > 0 ? `${(ap.metrics.prepaidToAdSpend*100).toFixed(0)}%` : '--'}
                      </td>
                      <td className={`py-2.5 px-2 text-right font-mono text-xs font-bold ${ap.profit.expected>=0?'text-cash-green':'text-cash-red'}`}>₹{formatExact(ap.profit.expected)}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-xs font-bold">{formatPercent(ap.profit.margin)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}

          {/* Upsell Analysis */}
          {ap && ap.upsellAnalysis && Object.keys(ap.upsellAnalysis).length > 0 && !productFilter && (
            <div className="glass-card overflow-hidden">
              <div className="px-5 py-3 border-b border-brand-300/50">
                <h3 className="text-sm font-semibold text-accent">Add-on Performance</h3>
                <p className="text-[10px] text-txt-muted mt-0.5">Attach rate = orders that added any add-on (gift box, jhumka box...) / total orders of that product. Lift = extra AOV those add-ons create per order. Click a product to see each add-on separately.</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left whitespace-nowrap">
                  <thead><tr className="border-b border-brand-300/50 text-[10px] text-txt-muted uppercase tracking-wider">
                    <th className="py-2.5 px-3">Product</th>
                    <th className="py-2.5 px-2 text-right">Orders</th>
                    <th className="py-2.5 px-2 text-right">Bought Add-on</th>
                    <th className="py-2.5 px-2 text-right">Attach Rate</th>
                    <th className="py-2.5 px-2 text-right">AOV (current)</th>
                    <th className="py-2.5 px-2 text-right">AOV (w/o add-on)</th>
                    <th className="py-2.5 px-2 text-right">Lift / Order</th>
                    <th className="py-2.5 px-2 text-right">Lift %</th>
                    <th className="py-2.5 px-2 text-right">Add-on Revenue</th>
                  </tr></thead>
                  <tbody>
                    {Object.entries(ap.upsellAnalysis).map(([family, u]) => (
                      <tr key={family} className="border-b border-brand-300/50/50 hover:bg-ev-light cursor-pointer" onClick={() => setProductFilter(family)}>
                        <td className="py-2.5 px-3 text-sm text-accent font-medium">{family}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-secondary">{u.totalOrders}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-cash-green">{u.withUpsellCount}</td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs font-bold ${u.attachRate >= 0.2 ? 'text-cash-green' : u.attachRate >= 0.1 ? 'text-yellow-600' : 'text-cash-red'}`}>
                          {(u.attachRate * 100).toFixed(1)}%
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-primary font-bold">₹{formatExact(u.aovCurrent)}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-muted">₹{formatExact(u.aovWithoutBox)}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-cash-green font-bold">+₹{formatExact(u.aovLiftAmount)}</td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs ${u.aovLiftPct > 0 ? 'text-cash-green' : 'text-txt-muted'}`}>
                          +{(u.aovLiftPct * 100).toFixed(1)}%
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-primary">₹{formatExact(u.totalUpsellRevenue)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="px-5 py-2 border-t border-brand-300/50/50 text-[10px] text-txt-muted">Click a product to see order-level breakdown</div>
            </div>
          )}

          {/* Black Friday Box upsell attach rate by source page */}
          {ap && Array.isArray(ap.bfBoxAttach) && ap.bfBoxAttach.length > 0 && !productFilter && (
            <div className="glass-card overflow-hidden">
              <div className="px-5 py-3 border-b border-brand-300/50">
                <h3 className="text-sm font-semibold text-accent">Black Friday Box — Upsell Attach Rate</h3>
                <p className="text-[10px] text-txt-muted mt-0.5">Of buyers of each source product, the % whose order also added the Black Friday Box. Denominator = buyers of that product (the app has no page-visitor/traffic data).</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left whitespace-nowrap">
                  <thead><tr className="border-b border-brand-300/50 text-[10px] text-txt-muted uppercase tracking-wider">
                    <th className="py-2.5 px-3">Source page</th>
                    <th className="py-2.5 px-2 text-right">Buyers</th>
                    <th className="py-2.5 px-2 text-right">Also bought BF Box</th>
                    <th className="py-2.5 px-2 text-right">Attach Rate</th>
                    <th className="py-2.5 px-2 text-right">BF Box Revenue</th>
                  </tr></thead>
                  <tbody>
                    {ap.bfBoxAttach.map(b => (
                      <tr key={b.key} className="border-b border-brand-300/50/50">
                        <td className="py-2.5 px-3 text-sm text-accent font-medium">{b.label}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-secondary">{b.sourceOrders}</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-cash-green">{b.withBox}</td>
                        <td className={`py-2.5 px-2 text-right font-mono text-xs font-bold ${b.attachRate >= 0.15 ? 'text-cash-green' : b.attachRate >= 0.05 ? 'text-yellow-600' : 'text-cash-red'}`}>{(b.attachRate * 100).toFixed(1)}%</td>
                        <td className="py-2.5 px-2 text-right font-mono text-xs text-txt-primary">₹{formatExact(b.boxRevenue)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Upsell drill-down for filtered product */}
          {productFilter && ap?.upsellAnalysis?.[productFilter] && (() => {
            const u = ap.upsellAnalysis[productFilter]
            return (
              <div className="glass-card overflow-hidden">
                <div className="px-5 py-3 border-b border-brand-300/50">
                  <h3 className="text-sm font-semibold text-accent">Gift Box Upsell: {productFilter}</h3>
                  <p className="text-[10px] text-txt-muted mt-0.5">
                    AOV Current = total value of all {u.totalOrders} orders with {productFilter} / {u.totalOrders} = ₹{formatExact(u.aovCurrent)}.{' '}
                    AOV Without Box = (total value - ₹{formatExact(u.totalUpsellRevenue)} gift box revenue) / {u.totalOrders} = ₹{formatExact(u.aovWithoutBox)}.{' '}
                    Gift box adds ₹{formatExact(u.aovLiftAmount)} per order on average.
                  </p>
                </div>

                {/* Summary cards */}
                <div className="p-4 grid grid-cols-2 md:grid-cols-5 gap-4 border-b border-brand-300/50">
                  <div>
                    <p className="text-[10px] text-txt-muted mb-1">Attach Rate</p>
                    <p className={`text-xl font-bold font-mono ${u.attachRate >= 0.2 ? 'text-cash-green' : u.attachRate >= 0.1 ? 'text-yellow-600' : 'text-cash-red'}`}>
                      {(u.attachRate * 100).toFixed(1)}%
                    </p>
                    <p className="text-[10px] text-txt-muted mt-1">{u.withUpsellCount} of {u.totalOrders} orders</p>
                  </div>
                  <div>
                    <p className="text-[10px] text-txt-muted mb-1">AOV (current)</p>
                    <p className="text-xl font-bold font-mono text-txt-primary">₹{formatExact(u.aovCurrent)}</p>
                  </div>
                  <div>
                    <p className="text-[10px] text-txt-muted mb-1">AOV (without box)</p>
                    <p className="text-xl font-bold font-mono text-txt-muted">₹{formatExact(u.aovWithoutBox)}</p>
                  </div>
                  <div>
                    <p className="text-[10px] text-txt-muted mb-1">Lift per Order</p>
                    <p className="text-xl font-bold font-mono text-cash-green">+₹{formatExact(u.aovLiftAmount)}</p>
                    <p className="text-[10px] text-txt-muted mt-1">+{(u.aovLiftPct * 100).toFixed(1)}%</p>
                  </div>
                  <div>
                    <p className="text-[10px] text-txt-muted mb-1">Total Box Revenue</p>
                    <p className="text-xl font-bold font-mono text-txt-primary">₹{formatExact(u.totalUpsellRevenue)}</p>
                    <p className="text-[10px] text-txt-muted mt-1">Avg ₹{formatExact(u.avgUpsellPerBoxOrder)}/box order</p>
                  </div>
                </div>

                {/* Per add-on breakdown */}
                {u.addons && u.addons.length > 0 && (
                  <div className="px-5 py-3 border-t border-brand-300/50">
                    <p className="text-[11px] text-txt-muted uppercase tracking-wider mb-2">Each add-on on {productFilter} orders</p>
                    <table className="w-full text-left">
                      <thead><tr className="text-[10px] text-txt-muted uppercase">
                        <th className="py-1.5 pr-3">Add-on</th>
                        <th className="py-1.5 px-2 text-right">Orders added</th>
                        <th className="py-1.5 px-2 text-right">Attach rate</th>
                        <th className="py-1.5 px-2 text-right">Add-on revenue</th>
                        <th className="py-1.5 px-2 text-right">AOV lift / order</th>
                        <th className="py-1.5 px-2 text-right">Avg per attached</th>
                      </tr></thead>
                      <tbody>
                        {u.addons.map(a => (
                          <tr key={a.key} className="border-t border-brand-300/30">
                            <td className="py-2 pr-3 text-sm text-txt-primary font-medium">{a.label}</td>
                            <td className="py-2 px-2 text-right font-mono text-xs text-cash-green font-bold">{formatExact(a.count)}</td>
                            <td className={`py-2 px-2 text-right font-mono text-xs font-bold ${a.attachRate >= 0.2 ? 'text-cash-green' : a.attachRate >= 0.1 ? 'text-yellow-600' : 'text-txt-muted'}`}>{(a.attachRate * 100).toFixed(1)}%</td>
                            <td className="py-2 px-2 text-right font-mono text-xs text-txt-primary">₹{formatExact(a.revenue)}</td>
                            <td className="py-2 px-2 text-right font-mono text-xs text-cash-green font-bold">+₹{formatExact(a.aovLiftAmount)}</td>
                            <td className="py-2 px-2 text-right font-mono text-xs text-txt-muted">₹{formatExact(a.avgPerAttached)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Order-level drill-down */}
                <div className="overflow-x-auto max-h-[400px] overflow-y-auto">
                  <table className="w-full text-left">
                    <thead className="sticky top-0 bg-white/95 backdrop-blur">
                      <tr className="border-b border-brand-300/50 text-[10px] text-txt-muted uppercase tracking-wider">
                        <th className="py-2 px-3">Order #</th>
                        <th className="py-2 px-3">Payment</th>
                        <th className="py-2 px-3 text-right">Order Total</th>
                        <th className="py-2 px-3">Gift Box?</th>
                        <th className="py-2 px-3 text-right">Box Value</th>
                        <th className="py-2 px-3">Line Items</th>
                      </tr>
                    </thead>
                    <tbody>
                      {u.orders.sort((a, b) => (b.hasUpsell ? 1 : 0) - (a.hasUpsell ? 1 : 0) || b.total - a.total).map(o => (
                        <tr key={o.id} className={`border-b border-brand-300/50/5 hover:bg-ev-light ${o.hasUpsell ? '' : 'opacity-60'}`}>
                          <td className="py-2 px-3 font-mono text-xs text-txt-primary">#{o.id}</td>
                          <td className="py-2 px-3">
                            <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${o.paymentType === 'prepaid' ? 'bg-green-50 text-cash-green' : o.paymentType === 'c2p' ? 'bg-yellow-900/30 text-yellow-600' : 'bg-ev-light text-txt-muted'}`}>
                              {o.paymentType.toUpperCase()}
                            </span>
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-xs text-txt-secondary">₹{formatExact(o.total)}</td>
                          <td className="py-2 px-3">
                            {o.hasUpsell
                              ? <span className="text-[10px] px-1.5 py-0.5 rounded bg-green-50 text-cash-green font-medium">Yes</span>
                              : <span className="text-[10px] px-1.5 py-0.5 rounded bg-ev-light text-txt-muted">No</span>
                            }
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-xs text-cash-green">
                            {o.upsellRevenue > 0 ? `₹${formatExact(o.upsellRevenue)}` : '--'}
                          </td>
                          <td className="py-2 px-3 text-xs text-txt-muted">
                            {o.items.map((li, i) => (
                              <span key={i} className={`${li.title.toLowerCase().includes('gift') ? 'text-cash-green' : 'text-txt-muted'}`}>
                                {i > 0 ? ' + ' : ''}{li.title.split(' - ')[0]}{li.qty > 1 ? ` x${li.qty}` : ''}
                              </span>
                            ))}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="px-5 py-2 border-t border-brand-300/50/50 text-[10px] text-txt-muted">
                  {u.totalOrders} orders | {u.withUpsellCount} with gift box (shown first) | {u.withoutUpsellCount} without (faded)
                </div>
              </div>
            )
          })()}

          {/* Variant + Order detail when filtered */}
          {productFilter && p.products.length > 0 && (
            <>
              {!p.products[0].hasCampaignCode && rawData?.metaCampaigns?.length > 0 && (
                <div className="glass-card p-3 bg-yellow-50 border-yellow-200 text-sm text-yellow-600 flex items-center gap-2">
                  <AlertTriangle size={14} /> Campaign code missing for {productFilter}. Add it in Product Database.
                </div>
              )}
              <div className="glass-card overflow-hidden">
                <button onClick={() => setShowVariants(!showVariants)} className="w-full px-5 py-3 flex items-center justify-between hover:bg-ev-light border-b border-brand-300/50">
                  <h3 className="text-sm font-semibold text-accent">Variants: {productFilter} ({p.products[0]?.variants.length || 0})</h3>
                  <ChevronDown size={16} className={`text-txt-muted transition-transform ${showVariants ? 'rotate-180' : ''}`} />
                </button>
                {showVariants && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left">
                      <thead><tr className="border-b border-brand-300/50 text-[10px] text-txt-muted uppercase tracking-wider">
                        <th className="py-2.5 px-4">Variant</th><th className="py-2.5 px-3 text-right">Vendor ₹</th>
                        <th className="py-2.5 px-3 text-right">Prepaid</th><th className="py-2.5 px-3 text-right">C2P</th>
                        <th className="py-2.5 px-3 text-right">COD</th><th className="py-2.5 px-3 text-right">Total</th>
                        <th className="py-2.5 px-3 text-right">Revenue</th><th className="py-2.5 px-3 text-right">Vendor Cost</th>
                      </tr></thead>
                      <tbody>
                        {p.products[0]?.variants.map(v => (
                          <tr key={v.name} className="border-b border-brand-300/50/50 hover:bg-ev-light">
                            <td className="py-2.5 px-4 text-sm text-txt-secondary">{v.name}</td>
                            <td className="py-2.5 px-3 text-right font-mono text-xs text-txt-muted">₹{v.vendorPrice}</td>
                            <td className="py-2.5 px-3 text-right font-mono text-xs text-txt-secondary">{v.prepaidQty}</td>
                            <td className="py-2.5 px-3 text-right font-mono text-xs text-yellow-600">{v.c2pQty}</td>
                            <td className="py-2.5 px-3 text-right font-mono text-xs text-txt-muted">{v.codQty}</td>
                            <td className="py-2.5 px-3 text-right font-mono text-xs font-bold text-txt-primary">{v.totalQty}</td>
                            <td className="py-2.5 px-3 text-right font-mono text-xs text-txt-secondary">₹{formatExact(v.revenue)}</td>
                            <td className="py-2.5 px-3 text-right font-mono text-xs text-txt-muted">₹{formatExact(v.vendorCost)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
              <div className="glass-card overflow-hidden">
                <div className="px-5 py-3 border-b border-brand-300/50">
                  <h3 className="text-sm font-semibold text-accent">Orders ({p.orderDetails.length})</h3>
                </div>
                <div className="overflow-x-auto max-h-[400px] overflow-y-auto">
                  <table className="w-full text-left">
                    <thead className="sticky top-0 bg-white/95 backdrop-blur">
                      <tr className="border-b border-brand-300/50 text-[10px] text-txt-muted uppercase tracking-wider">
                        <th className="py-2 px-3">Order #</th><th className="py-2 px-3">Payment</th>
                        <th className="py-2 px-3 text-right">Total</th><th className="py-2 px-3">Items</th>
                        <th className="py-2 px-3 text-right">COGS</th>
                      </tr>
                    </thead>
                    <tbody>
                      {p.orderDetails.map(o => (
                        <tr key={o.id} className="border-b border-brand-300/50/5 hover:bg-ev-light">
                          <td className="py-2 px-3 font-mono text-xs text-txt-primary">#{o.id}</td>
                          <td className="py-2 px-3"><span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${o.paymentType==='prepaid'?'bg-green-50 text-cash-green':o.paymentType==='c2p'?'bg-yellow-900/30 text-yellow-600':'bg-ev-light text-txt-muted'}`}>{o.paymentType.toUpperCase()}</span></td>
                          <td className="py-2 px-3 text-right font-mono text-xs text-txt-secondary">₹{formatExact(o.totalPrice)}</td>
                          <td className="py-2 px-3 text-xs text-txt-muted">{o.lineItems.map((li,i) => <div key={i}>{li.title.split(' - ')[0]} x{li.quantity}</div>)}</td>
                          <td className="py-2 px-3 text-right font-mono text-xs text-txt-muted">₹{formatExact(o.cogs)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </>
      )}

      {!ready && <div className="glass-card p-8 text-center"><RefreshCw size={24} className="text-txt-muted mx-auto mb-3 animate-spin" /><p className="text-sm text-txt-muted">Loading cached data...</p></div>}

      {ready && !pnl && !loading && <div className="glass-card p-12 text-center">
        <BarChart size={48} className="text-txt-muted mx-auto mb-4" />
        <h3 className="text-lg font-semibold text-accent mb-2">No data yet</h3>
        <p className="text-sm text-txt-muted">Select a date range and hit Fetch Data.</p>
      </div>}
    </div>
  )
}
