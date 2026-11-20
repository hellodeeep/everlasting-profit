import { findVendorPrice, detectBuyMultiplier, detectPackMultiplier, C2P_AMOUNT, COD_DELIVERY_RATE, C2P_DELIVERY_RATE, COD_DISPATCH_RATE, LOGISTICS_COSTS, FEE_RATES } from './vendorPrices'

// Configurable family aliases, built from the Product DB (name + matchPatterns).
// Lets several distinct product titles roll up into one family — e.g. the 11
// individual hair-clip designs that are only ever sold together as a "pack of 4".
// Empty by default, so with nothing configured getProductFamily behaves exactly
// as before. Callers set this from the product DB before computing P&L.
let FAMILY_ALIASES = []

export function setFamilyAliases(products) {
  FAMILY_ALIASES = (products || [])
    .filter(p => p && p.name && p.matchPatterns)
    .map(p => ({
      family: p.name,
      patterns: String(p.matchPatterns).split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    }))
    .filter(a => a.patterns.length > 0)
}

export function getProductFamily(title) {
  const raw = title || ''
  const lower = raw.toLowerCase()
  for (const a of FAMILY_ALIASES) {
    if (a.patterns.some(p => lower.includes(p))) return a.family
  }
  let name = raw
    .replace(/\s*-\s*(Gold|Silver|Rose Gold|Maroon|Gullabi|Blue|Black|White|Red|Pink|Green|Purple|Couple).*$/i, '')
    .replace(/\s*\/\s*.+$/, '')
    .replace(/\s*\(.*?\)/g, '')
    .trim()
  if (!name) name = raw.split(' - ')[0].split(' / ')[0].trim()
  return name
}

export function calculateFullPnL(orders, metaAllocation = {}, customVendorPrices = {}, productFilter = null) {
  // Per-title memo: product titles repeat thousands of times across a month,
  // so resolve family / vendor price once per distinct title, not per line item.
  const famCache = new Map()
  const famOf = (title) => {
    let f = famCache.get(title)
    if (f === undefined) { f = getProductFamily(title); famCache.set(title, f) }
    return f
  }
  const priceCache = new Map()
  const priceOf = (title) => {
    let v = priceCache.get(title)
    if (v === undefined) { v = findVendorPrice(title, customVendorPrices); priceCache.set(title, v) }
    return v
  }

  const allOrders = orders
  // Don't filter cancelled - the 50% COD delivery rate and 70% dispatch rate already account for cancellations
  const cancelledCount = allOrders.filter(o => o.cancelled).length

  let activeOrders = allOrders
  if (productFilter) {
    activeOrders = allOrders.filter(o =>
      o.lineItems.some(i => famOf(i.title) === productFilter)
    )
  }

  const prepaidOrders = activeOrders.filter(o => o.paymentType === 'prepaid')
  const c2pOrders = activeOrders.filter(o => o.paymentType === 'c2p')
  const codOrders = activeOrders.filter(o => o.paymentType === 'cod')
  const codC2pOrders = [...c2pOrders, ...codOrders]

  // ====== REVENUE ======
  let prepaidRevenue = 0, c2pRevenue = 0, codRevenue = 0
  if (productFilter) {
    // Proportional revenue: distribute order total based on line item price share
    activeOrders.forEach(o => {
      const orderLineTotal = o.lineItems.reduce((s, i) => s + (parseFloat(i.price) * i.quantity), 0)
      const productLineTotal = o.lineItems
        .filter(i => famOf(i.title) === productFilter)
        .reduce((s, i) => s + (parseFloat(i.price) * i.quantity), 0)
      const share = orderLineTotal > 0 ? productLineTotal / orderLineTotal : 0
      const rev = o.totalPrice * share
      if (o.paymentType === 'prepaid') prepaidRevenue += rev
      else if (o.paymentType === 'c2p') c2pRevenue += rev
      else codRevenue += rev
    })
  } else {
    prepaidRevenue = prepaidOrders.reduce((s, o) => s + o.totalPrice, 0)
    c2pRevenue = c2pOrders.reduce((s, o) => s + o.totalPrice, 0)
    codRevenue = codOrders.reduce((s, o) => s + o.totalPrice, 0)
  }
  const totalRevenue = prepaidRevenue + c2pRevenue + codRevenue

  // Full order revenue for AOV (not proportional - actual order totals)
  let fullOrderRevenue = totalRevenue  // same when unfiltered
  if (productFilter) {
    fullOrderRevenue = activeOrders.reduce((s, o) => s + o.totalPrice, 0)
  }

  // Expected revenue: prepaid 100%, C2P = ₹150 upfront + remaining at C2P_DELIVERY_RATE (65%), pure COD = COD_DELIVERY_RATE (30%)
  const c2pUpfront = c2pOrders.length * C2P_AMOUNT
  const c2pExpected = productFilter
    ? (c2pRevenue > 0 ? c2pOrders.length * C2P_AMOUNT * (c2pRevenue / (c2pOrders.reduce((s,o) => s+o.totalPrice,0)||1)) + (c2pRevenue - c2pOrders.length * C2P_AMOUNT * (c2pRevenue / (c2pOrders.reduce((s,o) => s+o.totalPrice,0)||1))) * C2P_DELIVERY_RATE : 0)
    : c2pOrders.reduce((s, o) => s + C2P_AMOUNT + Math.max(0, o.totalPrice - C2P_AMOUNT) * C2P_DELIVERY_RATE, 0)
  const codExpected = codRevenue * COD_DELIVERY_RATE
  const expectedRevenue = prepaidRevenue + c2pExpected + codExpected
  const cashfreeCollection = prepaidRevenue + c2pUpfront

  // ====== META SPEND ======
  const metaTotalWithGST = metaAllocation._totalWithGST || 0
  let metaSpendForView = metaTotalWithGST
  if (productFilter) {
    const key = productFilter + '_withGST'
    metaSpendForView = metaAllocation[key] || 0
  }

  // ====== COGS ======
  let totalCOGS = 0
  const productMap = {}
  const orderDetails = []

  // Track items that resolved to Rs.0 vendor price so the UI can show how much COGS is missing
  const unpriced = {}
  let unpricedUnits = 0, unpricedRevenue = 0

  activeOrders.forEach(order => {
    let orderCOGS = 0
    const processedItems = []
    const items = productFilter
      ? order.lineItems.filter(i => famOf(i.title) === productFilter)
      : order.lineItems

    // Calculate proportional revenue share for each line item
    const orderLineTotal = order.lineItems.reduce((s, i) => s + (parseFloat(i.price) * i.quantity), 0)

    items.forEach(item => {
      const vendorPrice = priceOf(item.title)
      const buyMult = detectBuyMultiplier(item.title, item.variantTitle)
      const packMult = detectPackMultiplier(item.title, item.variantTitle)
      const totalUnits = item.quantity * buyMult
      const vendorCost = vendorPrice * packMult * buyMult * item.quantity
      orderCOGS += vendorCost

      // Proportional revenue: item's share of order total
      const itemRawTotal = parseFloat(item.price) * item.quantity
      const share = orderLineTotal > 0 ? itemRawTotal / orderLineTotal : 0
      const proportionalRevenue = order.totalPrice * share

      const family = famOf(item.title)
      if (vendorPrice === 0 && itemRawTotal > 0) {
        unpricedUnits += totalUnits
        unpricedRevenue += proportionalRevenue
        if (!unpriced[family]) unpriced[family] = { name: family, units: 0, revenue: 0 }
        unpriced[family].units += totalUnits
        unpriced[family].revenue += proportionalRevenue
      }
      const variantKey = item.variantTitle
        ? `${item.title.split(' - ')[0].trim()} [${item.variantTitle}]`
        : item.title

      if (!productMap[family]) {
        productMap[family] = {
          name: family, vendorPriceBase: vendorPrice,
          prepaidUnits: 0, codUnits: 0, c2pUnits: 0, totalUnits: 0,
          prepaidOrders: 0, codOrders: 0, c2pOrders: 0, totalOrders: 0,
          revenue: 0, vendorCost: 0,
          prepaidRevenue: 0, c2pRevenue: 0, codRevenue: 0,
          // Full order tracking (includes upsell items like gift box)
          orderIds: new Set(), prepaidOrderIds: new Set(), c2pOrderIds: new Set(), codOrderIds: new Set(),
          fullOrderRevenue: 0, fullPrepaidRevenue: 0, fullC2pRevenue: 0, fullCodRevenue: 0,
          variants: {},
        }
      }
      const pf = productMap[family]
      pf.totalUnits += totalUnits; pf.totalOrders += item.quantity
      pf.revenue += proportionalRevenue; pf.vendorCost += vendorCost

      // Track unique orders + full order totals (for AOV including upsells)
      if (!pf.orderIds.has(order.id)) {
        pf.orderIds.add(order.id)
        pf.fullOrderRevenue += order.totalPrice
        if (order.paymentType === 'prepaid') { pf.prepaidOrderIds.add(order.id); pf.fullPrepaidRevenue += order.totalPrice }
        else if (order.paymentType === 'c2p') { pf.c2pOrderIds.add(order.id); pf.fullC2pRevenue += order.totalPrice }
        else { pf.codOrderIds.add(order.id); pf.fullCodRevenue += order.totalPrice }
      }

      if (order.paymentType === 'prepaid') { pf.prepaidUnits += totalUnits; pf.prepaidOrders += item.quantity; pf.prepaidRevenue += proportionalRevenue }
      else if (order.paymentType === 'c2p') { pf.c2pUnits += totalUnits; pf.c2pOrders += item.quantity; pf.c2pRevenue += proportionalRevenue }
      else { pf.codUnits += totalUnits; pf.codOrders += item.quantity; pf.codRevenue += proportionalRevenue }

      if (!pf.variants[variantKey]) {
        pf.variants[variantKey] = { name: variantKey, vendorPrice: vendorPrice * packMult * buyMult,
          prepaidQty: 0, codQty: 0, c2pQty: 0, totalQty: 0, revenue: 0, vendorCost: 0 }
      }
      const vr = pf.variants[variantKey]
      vr.totalQty += item.quantity; vr.revenue += proportionalRevenue; vr.vendorCost += vendorCost
      if (order.paymentType === 'prepaid') vr.prepaidQty += item.quantity
      else if (order.paymentType === 'c2p') vr.c2pQty += item.quantity
      else vr.codQty += item.quantity

      processedItems.push({ title: item.title, variantTitle: item.variantTitle, family,
        quantity: item.quantity, buyMultiplier: buyMult, totalUnits,
        sellingPrice: item.price, lineTotal: proportionalRevenue, vendorPriceBase: vendorPrice, vendorCost })
    })

    totalCOGS += orderCOGS
    const logistics = calcOrderLogistics(order)
    let feeBase = order.paymentType === 'prepaid' ? order.totalPrice : order.paymentType === 'c2p' ? C2P_AMOUNT : 0
    const fees = feeBase * (FEE_RATES.cashfree + FEE_RATES.engage + FEE_RATES.checkout)

    if (processedItems.length > 0) {
      orderDetails.push({ id: order.id, name: order.name, paymentType: order.paymentType,
        totalPrice: order.totalPrice, tags: order.tags, cogs: orderCOGS, logistics, fees,
        totalExpense: orderCOGS + logistics + fees, lineItems: processedItems })
    }
  })

  // ====== UPSELL / ADD-ON ANALYSIS (single pass) ======
  // Add-ons are low-value items attached to a hero product. Each add-on family is
  // tracked separately so attach rate + AOV lift can be read per add-on (e.g. Jhumka Box on Name Necklace).
  const ADDON_PATTERNS = [
    { key: 'gift box', label: 'Gift Box / Wrap', match: ['premium gift box', 'gift wrap', '5 in 1 gift box'] },
    { key: 'jhumka box', label: '12 in 1 Jhumka Box', match: ['12 in 1 personalised jhumka box', '12 in 1 jhumka', 'jhumka box'] },
  ]
  const addonCache = new Map()
  const addonKeyOf = (title) => {
    let v = addonCache.get(title)
    if (v === undefined) {
      const l = title.toLowerCase()
      // The Black Friday Box is a hero/combo tracked separately (see bfBoxAttach) and its
      // title contains "jhumka box" etc. — never classify it as an add-on.
      v = l.includes('black friday box') ? null
        : (ADDON_PATTERNS.find(a => a.match.some(m => l.includes(m)))?.key || null)
      addonCache.set(title, v)
    }
    return v
  }
  const isAddonFamily = (f) => !!addonKeyOf(f)

  // perFamily[hero] = { orders, totalOrderValue, addons: { key: {label, revenue, count} }, totalAddonRevenue, withAnyAddon }
  const perFamily = {}
  activeOrders.forEach(order => {
    const addonLines = order.lineItems.map(i => ({ i, key: addonKeyOf(i.title) })).filter(x => x.key)
    const totalAddonRevenue = addonLines.reduce((s, x) => s + parseFloat(x.i.price) * x.i.quantity, 0)
    const hasAny = addonLines.length > 0
    const summary = {
      id: order.id, name: order.name, total: order.totalPrice,
      paymentType: order.paymentType, hasUpsell: hasAny, upsellRevenue: totalAddonRevenue,
      addonKeys: [...new Set(addonLines.map(x => x.key))],
      items: order.lineItems.map(i => ({ title: i.title, qty: i.quantity, price: parseFloat(i.price) })),
    }
    const heroFams = new Set(order.lineItems.map(i => famOf(i.title)).filter(f => f && !isAddonFamily(f)))
    heroFams.forEach(f => {
      if (!perFamily[f]) perFamily[f] = { orders: [], totalOrderValue: 0, totalAddonRevenue: 0, withAnyAddon: 0, addons: {} }
      const pf = perFamily[f]
      pf.orders.push(summary)
      pf.totalOrderValue += order.totalPrice
      pf.totalAddonRevenue += totalAddonRevenue
      if (hasAny) pf.withAnyAddon++
      addonLines.forEach(x => {
        const def = ADDON_PATTERNS.find(a => a.key === x.key)
        if (!pf.addons[x.key]) pf.addons[x.key] = { key: x.key, label: def?.label || x.key, revenue: 0, orderIds: new Set() }
        pf.addons[x.key].revenue += parseFloat(x.i.price) * x.i.quantity
        pf.addons[x.key].orderIds.add(order.id)
      })
    })
  })

  const upsellAnalysis = {}
  Object.entries(perFamily).forEach(([family, pf]) => {
    const n = pf.orders.length
    if (n === 0) return
    const aovCurrent = pf.totalOrderValue / n
    const aovWithoutBox = (pf.totalOrderValue - pf.totalAddonRevenue) / n
    const aovLiftAmount = pf.totalAddonRevenue / n
    const addons = Object.values(pf.addons).map(a => {
      const cnt = a.orderIds.size
      return { key: a.key, label: a.label, count: cnt, attachRate: cnt / n,
        revenue: a.revenue, aovLiftAmount: a.revenue / n, avgPerAttached: cnt > 0 ? a.revenue / cnt : 0 }
    }).sort((x, y) => y.revenue - x.revenue)
    upsellAnalysis[family] = {
      totalOrders: n,
      withUpsellCount: pf.withAnyAddon,
      withoutUpsellCount: n - pf.withAnyAddon,
      attachRate: pf.withAnyAddon / n,
      aovCurrent, aovWithoutBox, aovLiftAmount,
      aovLiftPct: aovWithoutBox > 0 ? aovLiftAmount / aovWithoutBox : 0,
      totalUpsellRevenue: pf.totalAddonRevenue,
      avgUpsellPerBoxOrder: pf.withAnyAddon > 0 ? pf.totalAddonRevenue / pf.withAnyAddon : 0,
      addons,
      orders: pf.orders,
    }
  })

  // ====== BLACK FRIDAY BOX upsell attach rate, by source landing page ======
  // "Of orders that bought <source> as a standalone item, how many also added the
  // Black Friday Box upsell?" Source detection excludes the Box line itself (its title
  // contains the component names). Denominator = buyers of the source product (NOT page
  // visitors — the app has no traffic data).
  const BF_BOX_MATCH = 'black friday box'
  const BF_SOURCES = [
    { key: 'name necklace', label: 'Name Necklace' },
    { key: 'snake anklet', label: 'Snake Anklet' },
    { key: 'butterfly anklet', label: 'Butterfly Anklet' },
    { key: '12 in 1 personalised jhumka box', label: 'Jhumka Box' },
  ]
  const bfBoxAttach = BF_SOURCES.map(src => {
    let sourceOrders = 0, withBox = 0, boxRevenue = 0
    activeOrders.forEach(order => {
      const hasSource = order.lineItems.some(i => { const t = (i.title || '').toLowerCase(); return t.includes(src.key) && !t.includes(BF_BOX_MATCH) })
      if (!hasSource) return
      sourceOrders++
      const boxLines = order.lineItems.filter(i => (i.title || '').toLowerCase().includes(BF_BOX_MATCH))
      if (boxLines.length) { withBox++; boxRevenue += boxLines.reduce((s, i) => s + parseFloat(i.price) * i.quantity, 0) }
    })
    return { key: src.key, label: src.label, sourceOrders, withBox, attachRate: sourceOrders > 0 ? withBox / sourceOrders : 0, boxRevenue }
  }).filter(x => x.sourceOrders > 0)

  // ====== LOGISTICS (new logic: COD/C2P at 70% dispatch rate) ======
  const nPrepaid = prepaidOrders.length
  const nCodC2p = codC2pOrders.length
  const nAllForBoxes = productFilter ? activeOrders.length : allOrders.length

  // Boxes: per order (all orders when unfiltered, filtered orders when filtered)
  const totalBoxes = nAllForBoxes * LOGISTICS_COSTS.box

  // Warranty Card: prepaid full + COD/C2P at 70%
  const totalWarranty = nPrepaid * LOGISTICS_COSTS.warrantyCard + nCodC2p * COD_DISPATCH_RATE * LOGISTICS_COSTS.warrantyCard

  // Free Ring: prepaid orders ONLY
  const totalFreeRing = nPrepaid * LOGISTICS_COSTS.freeRing

  // Packing Bags: prepaid full + COD/C2P at 70%
  const totalPackingBags = nPrepaid * LOGISTICS_COSTS.packingBag + nCodC2p * COD_DISPATCH_RATE * LOGISTICS_COSTS.packingBag

  // Shipping: prepaid at 60, COD/C2P at 100 * 70%
  const totalShipping = nPrepaid * LOGISTICS_COSTS.shippingPrepaid + nCodC2p * COD_DISPATCH_RATE * LOGISTICS_COSTS.shippingCOD

  const totalLogistics = totalBoxes + totalWarranty + totalFreeRing + totalPackingBags + totalShipping

  // ====== FEES (on Cashfree collection: prepaid full + C2P upfront) ======
  const feeBaseTotal = cashfreeCollection
  const totalFees = feeBaseTotal * (FEE_RATES.cashfree + FEE_RATES.engage + FEE_RATES.checkout)

  const totalExpense = totalCOGS + totalLogistics + totalFees + metaSpendForView
  const expectedProfit = expectedRevenue - totalExpense

  // ====== PER-PRODUCT PROFIT ======
  const totalRevForAlloc = Object.values(productMap).reduce((s, p) => s + p.revenue, 0) || 1
  const products = Object.values(productMap).map(p => {
    const share = p.revenue / totalRevForAlloc
    const pExpRev = p.prepaidRevenue
      + (p.c2pOrders > 0 ? (C2P_AMOUNT * p.c2pOrders) + Math.max(0, p.c2pRevenue - C2P_AMOUNT * p.c2pOrders) * C2P_DELIVERY_RATE : 0)
      + p.codRevenue * COD_DELIVERY_RATE

    const metaKey = p.name + '_withGST'
    const hasCampaignCode = metaAllocation.hasOwnProperty(p.name)
    const pAds = metaAllocation[metaKey] || 0
    const pAdsPreGST = (metaAllocation[p.name] || 0)
    const pMetaPurchases = (metaAllocation._metaPurchases && metaAllocation._metaPurchases[p.name]) || 0
    const pLogistics = totalLogistics * share
    const pFees = totalFees * share
    const pExpense = p.vendorCost + pLogistics + pFees + pAds
    const pProfit = pExpRev - pExpense

    // Unique order counts by payment type
    const orderCount = p.orderIds.size
    const prepaidOrderCount = p.prepaidOrderIds.size
    const c2pOrderCount = p.c2pOrderIds.size
    const codOrderCount = p.codOrderIds.size

    // Payment split %
    const prepaidPct = orderCount > 0 ? prepaidOrderCount / orderCount : 0
    const c2pPct = orderCount > 0 ? c2pOrderCount / orderCount : 0
    const codPct = orderCount > 0 ? codOrderCount / orderCount : 0

    // AOV including upsells (full order total / unique orders)
    const aovWithUpsells = orderCount > 0 ? p.fullOrderRevenue / orderCount : 0
    const aovPrepaid = prepaidOrderCount > 0 ? p.fullPrepaidRevenue / prepaidOrderCount : 0
    const aovC2p = c2pOrderCount > 0 ? p.fullC2pRevenue / c2pOrderCount : 0
    const aovCod = codOrderCount > 0 ? p.fullCodRevenue / codOrderCount : 0

    // CAC with GST (Meta spend including GST / unique orders)
    const cacWithGST = orderCount > 0 ? pAds / orderCount : 0

    // Prepaid Revenue (full order totals) + C2P upfront
    const prepaidRevenueTotal = p.fullPrepaidRevenue + (c2pOrderCount * C2P_AMOUNT)

    // Expected realized revenue from the on-delivery portion: pure COD at 30%, C2P remainder at 65%
    const codRevenueExpected = p.fullCodRevenue * COD_DELIVERY_RATE
      + Math.max(0, p.fullC2pRevenue - c2pOrderCount * C2P_AMOUNT) * C2P_DELIVERY_RATE

    // Prepaid Revenue to Meta Spend %
    const prepaidToAdSpend = pAds > 0 ? prepaidRevenueTotal / pAds : 0

    return { ...p, orderCount, prepaidOrderCount, c2pOrderCount, codOrderCount,
      expectedRevenue: pExpRev,
      allocatedLogistics: pLogistics, allocatedFees: pFees,
      metaSpend: pAds, metaSpendPreGST: pAdsPreGST, metaPurchases: pMetaPurchases,
      metaAttributedCAC: pMetaPurchases > 0 ? pAdsPreGST / pMetaPurchases : 0,
      hasCampaignCode,
      totalExpense: pExpense, profit: pProfit,
      margin: pExpRev > 0 ? pProfit / pExpRev : 0,
      // New metrics
      prepaidPct, c2pPct, codPct,
      aovWithUpsells, aovPrepaid, aovC2p, aovCod, cacWithGST,
      prepaidRevenueTotal, codRevenueExpected, prepaidToAdSpend,
      fullOrderRevenue: p.fullOrderRevenue,
      variants: Object.values(p.variants).sort((a, b) => b.revenue - a.revenue) }
  }).sort((a, b) => b.revenue - a.revenue)

  const allFamilies = [...new Set(allOrders.flatMap(o => o.lineItems.map(i => famOf(i.title))))].sort()

  return {
    overview: { totalOrders: allOrders.length, boxOrders: nAllForBoxes,
      activeOrders: activeOrders.length, cancelledOrders: cancelledCount,
      prepaidOrders: nPrepaid, c2pOrders: c2pOrders.length, codOrders: codOrders.length,
      codC2pOrders: nCodC2p,
      prepaidRate: activeOrders.length > 0 ? nPrepaid / activeOrders.length : 0,
      c2pRate: activeOrders.length > 0 ? c2pOrders.length / activeOrders.length : 0,
      codRate: activeOrders.length > 0 ? codOrders.length / activeOrders.length : 0 },
    revenue: { totalRevenue, expectedRevenue, prepaidRevenue, c2pRevenue, c2pUpfront, c2pExpected, codRevenue, codExpected, cashfreeCollection,
      // Prepaid Revenue including C2P upfront
      prepaidRevenueTotal: prepaidRevenue + c2pUpfront,
      // COD expected revenue
      codRevenueExpected: codExpected + (c2pExpected - c2pUpfront) },
    expenses: { metaAds: metaSpendForView, metaAdsPreGST: metaSpendForView / 1.18,
      cogs: totalCOGS, logistics: totalLogistics, totalFees, total: totalExpense,
      boxes: totalBoxes, warrantyCard: totalWarranty,
      freeRing: totalFreeRing, packingBags: totalPackingBags,
      shipping: totalShipping,
      cashfree: feeBaseTotal * FEE_RATES.cashfree, engage: feeBaseTotal * FEE_RATES.engage, checkout: feeBaseTotal * FEE_RATES.checkout },
    profit: { expected: expectedProfit, margin: expectedRevenue > 0 ? expectedProfit / expectedRevenue : 0,
      perOrder: activeOrders.length > 0 ? expectedProfit / activeOrders.length : 0 },
    metrics: { cpp: activeOrders.length > 0 ? metaSpendForView / activeOrders.length : 0,
      cacWithGST: activeOrders.length > 0 ? metaSpendForView / activeOrders.length : 0,
      cacPreGST: activeOrders.length > 0 ? (metaSpendForView / 1.18) / activeOrders.length : 0,
      aov: activeOrders.length > 0 ? fullOrderRevenue / activeOrders.length : 0,
      aovPrepaid: prepaidOrders.length > 0 ? prepaidOrders.reduce((s, o) => s + o.totalPrice, 0) / prepaidOrders.length : 0,
      aovC2p: c2pOrders.length > 0 ? c2pOrders.reduce((s, o) => s + o.totalPrice, 0) / c2pOrders.length : 0,
      aovCod: codOrders.length > 0 ? codOrders.reduce((s, o) => s + o.totalPrice, 0) / codOrders.length : 0,
      adSpendRatio: expectedRevenue > 0 ? metaSpendForView / expectedRevenue : 0,
      prepaidToAdSpend: metaSpendForView > 0 ? (prepaidRevenue + c2pUpfront) / metaSpendForView : 0 },
    products, orderDetails, allFamilies,
    metaAllocation, upsellAnalysis, bfBoxAttach,
    unpriced: { units: unpricedUnits, revenue: unpricedRevenue,
      families: Object.values(unpriced).sort((a, b) => b.revenue - a.revenue) },
  }
}

function calcOrderLogistics(order) {
  const isCOD = order.paymentType === 'cod' || order.paymentType === 'c2p'
  const dispatchMult = isCOD ? COD_DISPATCH_RATE : 1
  const shippingRate = isCOD ? LOGISTICS_COSTS.shippingCOD : LOGISTICS_COSTS.shippingPrepaid
  return LOGISTICS_COSTS.box
    + LOGISTICS_COSTS.warrantyCard * dispatchMult
    + (order.paymentType === 'prepaid' ? LOGISTICS_COSTS.freeRing : 0)
    + LOGISTICS_COSTS.packingBag * dispatchMult
    + shippingRate * dispatchMult
}

export function formatINR(n) { if (n == null || isNaN(n)) return '--'; const a = Math.abs(n), s = n < 0 ? '-' : ''; if (a >= 1e7) return `${s}${(a/1e7).toFixed(2)} Cr`; if (a >= 1e5) return `${s}${(a/1e5).toFixed(2)} L`; if (a >= 1e3) return `${s}${(a/1e3).toFixed(1)}K`; return `${s}${Math.round(a)}` }
export function formatPercent(v) { return v == null || isNaN(v) ? '--' : `${(v*100).toFixed(1)}%` }
export function formatExact(n) { return n == null || isNaN(n) ? '--' : new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(n)) }
