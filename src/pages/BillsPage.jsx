import BrokerCreditSummary from '../components/BrokerCreditSummary'
import MobileBottomNav from '../components/MobileBottomNav'
import { useState, useEffect, useMemo, useRef, useCallback, Fragment, cloneElement } from 'react'
import { ReportsIcon, ReportSubIcon, TutorialIcon, BrokerageCalcIcon } from '../components/ReportIcons'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import JSZip from 'jszip'
import { brokerAPI } from '../services/api'
import Sidebar from '../components/Sidebar'
import LoadingSpinner from '../components/LoadingSpinner'
import PageSizeSelect from '../components/PageSizeSelect'
import GroupSelector from '../components/GroupSelector'
import GroupModal from '../components/GroupModal'
import ColumnChooserList from '../components/ColumnChooserList'
import useColumnResize from '../hooks/useColumnResize'
import { ColumnResizeHandle } from '../components/ColumnResizeHandle'
import CustomizeViewModal from '../components/CustomizeViewModal'
import LoginGroupsModal from '../components/LoginGroupsModal'
import LoginGroupModal from '../components/LoginGroupModal'
import ClientPositionsModal from '../components/ClientPositionsModal'
import ClientDetailsMobileModal from '../components/ClientDetailsMobileModal'
import { useGroups } from '../contexts/groupContextStore'
import { formatDate } from '../utils/dateFormatter'
import { createBillDownloadBatch, pickBillDirectory, supportsDirectorySave, isMobileBrowser, needsManualSave } from '../utils/billDownloads'
import BillDownloadDialog from '../components/BillDownloadDialog'

const fmtMoney = (n) => {
  const num = Number(n)
  if (!Number.isFinite(num)) return '0.00'
  return num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// Format a number for PDF table cells (Indian grouping, 2 decimals)
const pdfNum = (n) => {
  const v = Number(n)
  if (!Number.isFinite(v)) return ''
  return v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// Compute the Net Amount for a bill object.
// Prefers the API-provided TotalNetAmount; falls back to Gross − Brokerage if missing.
const computeBillNet = (bill) => {
  if (bill && bill.TotalNetAmount != null) return Number(bill.TotalNetAmount) || 0
  const gross = Number(bill?.TotalGrossAmount) || 0
  const brokerage = Number(bill?.TotalBrokerage) || 0
  return gross - brokerage
}

// "2026-05-19 17:02:51" -> "19/05/2026\n17:02:51"
const formatDealDate = (dt) => {
  if (!dt) return ''
  const m = String(dt).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2}:\d{2})/)
  if (!m) return String(dt)
  return `${m[3]}/${m[2]}/${m[1]}\n${m[4]}`
}

// Current timestamp in "DD-Mon-YYYY HH:MM:SS" format
const formatNowStamp = () => {
  const d = new Date()
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getDate())}-${months[d.getMonth()]}-${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

// Navy blue palette for PDF (matches a darker, formal bill style)
const HEADER_FILL = [15, 42, 96]    // navy blue
// Buy = #15803D @ 25% opacity over white  ->  blended RGB
const BUY_FILL    = [197, 223, 207]
const BUY_TEXT    = [21, 128, 61]   // #15803D solid green for text
// Sell = #B91C1C @ 25% opacity over white  ->  blended RGB
const SELL_FILL   = [238, 198, 198]
const SELL_TEXT   = [185, 28, 28]   // #B91C1C solid red for text
const RED_TEXT    = [192, 0, 0]     // loss text color
const GREEN_TEXT  = [21, 128, 61]   // profit text color
const BORDER      = [15, 42, 96]    // table border navy

// Render a single login's bill onto the current PDF page
const renderBill = (doc, bill) => {
  const pageW = doc.internal.pageSize.getWidth()
  const margin = 36
  let y = 30

  // Top horizontal rules + centered title "BILL OF <Login>"
  doc.setDrawColor(170)
  doc.setLineWidth(0.5)
  doc.line(margin, y, pageW - margin, y)
  y += 18
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(16)
  doc.setTextColor(0, 0, 0)
  doc.text(`BILL OF ${bill.Login}`, pageW / 2, y, { align: 'center' })
  y += 8
  doc.line(margin, y, pageW - margin, y)
  y += 22

  // Top-right timestamp
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(11)
  doc.text(formatNowStamp(), pageW - margin, y, { align: 'right' })
  y += 18

  const symbols = bill.Symbols || []

  // Per-symbol stats: deal arrays + buy/sell tallies for the table body.
  // Gross / Brokerage / Net come straight from the API response.
  const symStats = symbols.map((sym) => {
    const buy = Array.isArray(sym.BUY) ? sym.BUY : []
    const sell = Array.isArray(sym.SELL) ? sym.SELL : []
    let buyVol = 0, buyComm = 0, buyPnl = 0
    let sellVol = 0, sellComm = 0, sellPnl = 0
    buy.forEach(e => {
      buyVol += Number(e.Quantity) || 0
      buyComm += Number(e.Brokerage) || 0
      buyPnl += Number(e.PnL) || 0
    })
    sell.forEach(e => {
      sellVol += Number(e.Quantity) || 0
      sellComm += Number(e.Brokerage) || 0
      sellPnl += Number(e.PnL) || 0
    })
    const grossSym  = Number(sym.TotalGrossAmount) || 0
    const brokerSym = Number(sym.TotalBrokerage)   || 0
    const netSym    = sym.TotalNetAmount != null ? (Number(sym.TotalNetAmount) || 0) : (grossSym - brokerSym)
    return { buy, sell, buyVol, buyComm, buyPnl, sellVol, sellComm, sellPnl, grossSym, brokerSym, netSym }
  })

  // SUMMARY table at the top (centered) — use API-provided totals directly
  const summaryWidth = 300
  const summaryLeft = (pageW - summaryWidth) / 2
  const totalGross     = Number(bill.TotalGrossAmount) || 0
  const totalBrokerage = Number(bill.TotalBrokerage)   || 0
  const netTotal       = bill.TotalNetAmount != null ? (Number(bill.TotalNetAmount) || 0) : (totalGross - totalBrokerage)
  autoTable(doc, {
    startY: y,
    theme: 'grid',
    head: [
      [{ content: 'SUMMARY', colSpan: 3, styles: { halign: 'center', fillColor: HEADER_FILL, textColor: 255, fontStyle: 'bold' } }],
      [
        { content: 'Gross Amount', styles: { halign: 'center', fillColor: [255, 255, 255], textColor: [0, 0, 0], fontStyle: 'bold' } },
        { content: 'Brokrage',     styles: { halign: 'center', fillColor: [255, 255, 255], textColor: [0, 0, 0], fontStyle: 'bold' } },
        { content: 'Net Amount',   styles: { halign: 'center', fillColor: [255, 255, 255], textColor: [0, 0, 0], fontStyle: 'bold' } },
      ],
    ],
    body: [[
      { content: pdfNum(totalGross),     styles: { halign: 'center', fontStyle: 'bold', textColor: totalGross     > 0 ? GREEN_TEXT : totalGross     < 0 ? RED_TEXT : [0, 0, 0] } },
      { content: pdfNum(totalBrokerage), styles: { halign: 'center', fontStyle: 'bold', textColor: totalBrokerage > 0 ? GREEN_TEXT : totalBrokerage < 0 ? RED_TEXT : [0, 0, 0] } },
      { content: pdfNum(netTotal),       styles: { halign: 'center', fontStyle: 'bold', textColor: netTotal       > 0 ? GREEN_TEXT : netTotal       < 0 ? RED_TEXT : [0, 0, 0] } },
    ]],
    styles: { fontSize: 9, cellPadding: 6, lineColor: BORDER, lineWidth: 0.3 },
    tableWidth: summaryWidth,
    margin: { left: summaryLeft, right: summaryLeft },
  })
  y = (doc.lastAutoTable?.finalY || y) + 18

  for (let si = 0; si < symbols.length; si++) {
    const sym = symbols[si]
    const { buy, sell, buyVol, buyComm, buyPnl, sellVol, sellComm, sellPnl, grossSym, brokerSym, netSym } = symStats[si]
    const symbolName = sym.Symbol || sym.symbol || sym.Name || ''

    // Buy/Sell paired rows
    const maxRows = Math.max(buy.length, sell.length)
    const body = []
    for (let i = 0; i < maxRows; i++) {
      const b = buy[i]
      const s = sell[i]
      body.push([
        b ? formatDealDate(b.Datetime) : '',
        b ? pdfNum(b.Price) : '',
        b ? pdfNum(b.Quantity) : '',
        b ? pdfNum(b.Brokerage) : '',
        b ? pdfNum(b.PnL) : '',
        s ? formatDealDate(s.Datetime) : '',
        s ? pdfNum(s.Price) : '',
        s ? pdfNum(s.Quantity) : '',
        s ? pdfNum(s.Brokerage) : '',
        s ? pdfNum(s.PnL) : '',
      ])
    }

    // "Total" row for each side
    const boldCell = (c) => ({ content: c, styles: { fontStyle: 'bold' } })
    body.push([
      { content: 'Total', colSpan: 2, styles: { halign: 'center', fontStyle: 'bold' } },
      boldCell(pdfNum(buyVol)),
      boldCell(pdfNum(buyComm)),
      boldCell(pdfNum(buyPnl)),
      { content: 'Total', colSpan: 2, styles: { halign: 'center', fontStyle: 'bold' } },
      boldCell(pdfNum(sellVol)),
      boldCell(pdfNum(sellComm)),
      boldCell(pdfNum(sellPnl)),
    ])

    // 3 footer rows (Gross / Brokerage / Net) — green for profit, red for loss
    const grossColor = grossSym > 0 ? GREEN_TEXT : grossSym < 0 ? RED_TEXT : [0, 0, 0]
    const netColor   = netSym   > 0 ? GREEN_TEXT : netSym   < 0 ? RED_TEXT : [0, 0, 0]
    const grossLabel = grossSym < 0 ? 'Loss' : grossSym > 0 ? 'Profit' : '-'
    const netLabel   = netSym   < 0 ? 'Loss' : netSym   > 0 ? 'Profit' : '-'
    const tintCenter = (c, color) => ({ content: c, styles: { textColor: color, fontStyle: 'bold', halign: 'center' } })
    const tintRight  = (c, color) => ({ content: c, styles: { textColor: color, fontStyle: 'bold', halign: 'right' } })
    body.push([
      { content: 'Total Gross Amount', colSpan: 8, styles: { halign: 'center', textColor: grossColor, fontStyle: 'bold' } },
      tintCenter(grossLabel, grossColor),
      tintRight(pdfNum(grossSym), grossColor),
    ])
    const brokerColor = brokerSym > 0 ? GREEN_TEXT : brokerSym < 0 ? RED_TEXT : [0, 0, 0]
    body.push([
      { content: 'Total Brokrage', colSpan: 8, styles: { halign: 'center', textColor: brokerColor, fontStyle: 'bold' } },
      tintCenter('-', brokerColor),
      tintRight(pdfNum(brokerSym), brokerColor),
    ])
    body.push([
      { content: 'Total Net Amount', colSpan: 8, styles: { halign: 'center', textColor: netColor, fontStyle: 'bold' } },
      tintCenter(netLabel, netColor),
      tintRight(pdfNum(netSym), netColor),
    ])

    autoTable(doc, {
      startY: y,
      theme: 'grid',
      head: [
        [{ content: symbolName, colSpan: 10, styles: { halign: 'center', fillColor: HEADER_FILL, textColor: 255, fontStyle: 'bold' } }],
        [
          { content: 'Buy',  colSpan: 5, styles: { halign: 'center', fillColor: BUY_FILL,  textColor: BUY_TEXT,  fontStyle: 'bold' } },
          { content: 'Sell', colSpan: 5, styles: { halign: 'center', fillColor: SELL_FILL, textColor: SELL_TEXT, fontStyle: 'bold' } },
        ],
        [
          'Date', 'Price', 'Volume', 'Commission', 'P&L',
          'Date', 'Price', 'Volume', 'Commission', 'P&L',
        ],
      ],
      body,
      styles: {
        fontSize: 8,
        cellPadding: 4,
        halign: 'center',
        valign: 'middle',
        lineColor: BORDER,
        lineWidth: 0.3,
        textColor: [20, 20, 20],
      },
      headStyles: { fillColor: [255, 255, 255], textColor: [20, 20, 20], fontStyle: 'bold', halign: 'center' },
      margin: { left: margin, right: margin },
    })

    y = (doc.lastAutoTable?.finalY || y) + 18
  }
}

// Build a PDF document for a SINGLE bill (used by per-login downloads)
const buildBillPdf = (bill) => {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' })
  if (!bill) {
    doc.setFontSize(12)
    doc.text('No bill data', 40, 60)
    return doc
  }
  renderBill(doc, bill)
  return doc
}

// Build a PDF document for one or more bills (single combined PDF)
const buildBillsPdf = (bills = []) => {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' })
  const list = Array.isArray(bills) ? bills : []
  if (list.length === 0) {
    doc.setFontSize(12)
    doc.text('No bill data', 40, 60)
    return doc
  }
  list.forEach((bill, i) => {
    if (i > 0) doc.addPage()
    renderBill(doc, bill)
  })
  return doc
}

// Flatten Bills API response into rows: { Login, Name, Symbol, Side, Datetime, Price, Quantity, PnL, Brokerage }




const BILL_COLUMNS = [
  { key: 'Login', label: 'Login' },
  { key: 'Name', label: 'Name' },
  { key: 'Symbol', label: 'Symbol' },
  { key: 'Side', label: 'Side' },
  { key: 'Datetime', label: 'Datetime' },
  { key: 'Price', label: 'Price' },
  { key: 'Quantity', label: 'Quantity' },
  { key: 'PnL', label: 'PnL' },
  { key: 'Brokerage', label: 'Brokerage' },
]

const TABLE_COLS = [
  { key: 'name',      label: 'Name' },
  { key: 'brokerage', label: 'Total Brokerage' },
  { key: 'gross',     label: 'Total Gross' },
  { key: 'net',       label: 'Total Net' },
]

// Columns for the desktop column-chooser (toggle / reorder / pin)
const ALL_BILL_COLUMNS = [
  { key: 'login',     label: 'Login',           sticky: true },
  { key: 'name',      label: 'Name' },
  { key: 'brokerage', label: 'Total Brokerage' },
  { key: 'gross',     label: 'Total Gross' },
  { key: 'net',       label: 'Total Net' },
  { key: 'actions',   label: 'Actions' },
]

const BillsPage = () => {
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    try {
      // On mobile, always start closed to match other mobile modules and avoid
      // fresh-login initial-open state that swallowed the first close tap.
      if (typeof window !== 'undefined' && window.innerWidth < 640) return false
      const v = localStorage.getItem('sidebarOpen')
      return v !== null ? JSON.parse(v) : true
    } catch { return true }
  })
  const closeMobileSidebar = useCallback(() => {
    setSidebarOpen(false)
    try { localStorage.setItem('sidebarOpen', JSON.stringify(false)) } catch { /* Retain the fallback when this operation is unavailable. */ }
  }, [])

  const [weeks, setWeeks] = useState([])
  const [selectedWeekId, setSelectedWeekId] = useState(null)
  const [isWeekMenuOpen, setIsWeekMenuOpen] = useState(false)
  const [weeksLoading, setWeeksLoading] = useState(true)

  const [rows, setRows] = useState([])
  const [totals, setTotals] = useState({ TotalBrokerage: 0, TotalGrossAmount: 0, TotalNetAmount: 0 })
  const [pagination, setPagination] = useState({ page: 1, limit: 100, total: 0, total_pages: 1 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [page, setPage] = useState(1)
  // Mobile defaults to 15 rows/page (sm = 640px); desktop keeps 100
  const [limit, setLimit] = useState(() => (typeof window !== 'undefined' && window.innerWidth < 640 ? 15 : 100))
  const [isMobile, setIsMobile] = useState(() => (typeof window !== 'undefined' && window.innerWidth < 640))
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 640)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  // Apply search as you type on desktop and mobile.
  // Clearing either input removes the applied search immediately.
  useEffect(() => {
    const next = searchInput.trim()
    if (!next) {
      if (search) {
        setSearch('')
        setPage(1)
      }
      return undefined
    }
    if (next === search) return undefined
    const timer = setTimeout(() => {
      setSearch(next)
      setPage(1)
    }, 350)
    return () => clearTimeout(timer)
  }, [searchInput, search])
  // A new search term means a different result set — drop stale selections
  useEffect(() => { setSelected(new Set()) }, [search])
  const [sortBy, setSortBy] = useState('login')
  const [sortOrder, setSortOrder] = useState('asc')
  const [hideZeroNet, setHideZeroNet] = useState(true)

  // Groups
  const { getActiveGroupFilter, getGroupLogins, activeGroupFilters, setActiveGroupFilter, groups, deleteGroup } = useGroups()
  const [showGroupModal, setShowGroupModal] = useState(false)
  const [editingGroup, setEditingGroup] = useState(null)
  const [isCustomizeOpen, setIsCustomizeOpen] = useState(false)
  const [isLoginGroupsOpen, setIsLoginGroupsOpen] = useState(false)
  const [isLoginGroupModalOpen, setIsLoginGroupModalOpen] = useState(false)
  const [editingLoginGroup, setEditingLoginGroup] = useState(null)

  const groupMt5Accounts = useMemo(() => {
    const activeGroup = getActiveGroupFilter('bills')
    if (!activeGroup) return []
    const logins = getGroupLogins(activeGroup).map(l => Number(l)).filter(n => !Number.isNaN(n))
    return logins
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGroupFilters, getActiveGroupFilter, getGroupLogins])
  // Content key: effects below react only when the *logins* change, never to a
  // new array identity produced by a context re-render.
  const groupKey = groupMt5Accounts.join(',')

  const [selected, setSelected] = useState(() => new Set())
  const [busyLogin, setBusyLogin] = useState(null)
  const [selectedClient, setSelectedClient] = useState(null)
  const [bulkDownloading, setBulkDownloading] = useState(false)
  const [exportingAll, setExportingAll] = useState(false)
  const [downloadFiles, setDownloadFiles] = useState(null)
  // Download status shown to the user: { kind: 'info' | 'success' | 'error', text }
  // 'info' stays until replaced; success / error auto-dismiss.
  const [downloadNotice, setDownloadNotice] = useState(null)
  const notify = useCallback((kind, title, text = '') => setDownloadNotice({ kind, title, text, at: Date.now() }), [])
  useEffect(() => {
    if (!downloadNotice || downloadNotice.kind === 'info') return undefined
    const t = setTimeout(() => setDownloadNotice(null), downloadNotice.kind === 'error' ? 8000 : 5000)
    return () => clearTimeout(t)
  }, [downloadNotice])
  const [bulkProgress, setBulkProgress] = useState(null) // { done, total }
  const [selectedMenuOpen, setSelectedMenuOpen] = useState(false)
  const [allMenuOpen, setAllMenuOpen] = useState(false)
  const [visibleColumns, setVisibleColumns] = useState({ login: true, name: true, brokerage: true, gross: true, net: true, actions: true })
  const [showColumnChooser, setShowColumnChooser] = useState(false)
  const [showColumnSelector, setShowColumnSelector] = useState(false)
  const columnSelectorRef = useRef(null)
  // Column reorder (persisted)
  const [columnOrder, setColumnOrder] = useState(() => {
    try {
      const saved = localStorage.getItem('billsPageColumnOrder')
      if (saved) {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) return parsed
      }
    } catch { /* Retain the fallback when this operation is unavailable. */ }
    return null
  })
  useEffect(() => {
    try { if (columnOrder) localStorage.setItem('billsPageColumnOrder', JSON.stringify(columnOrder)) } catch { /* Retain the fallback when this operation is unavailable. */ }
  }, [columnOrder])
  const resetColumnOrder = () => {
    setColumnOrder(null)
    try { localStorage.removeItem('billsPageColumnOrder') } catch { /* Retain the fallback when this operation is unavailable. */ }
  }
  // Pinned columns (persisted) — must be declared BEFORE orderedColumns uses it
  const [pinnedColumns, setPinnedColumns] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('billsPagePinnedColumns'))
      return Array.isArray(saved) ? saved : []
    } catch { return [] }
  })
  useEffect(() => {
    try { localStorage.setItem('billsPagePinnedColumns', JSON.stringify(pinnedColumns)) } catch { /* Retain the fallback when this operation is unavailable. */ }
  }, [pinnedColumns])
  const togglePinColumn = (key) =>
    setPinnedColumns(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
  const orderedColumns = (() => {
    let base
    if (!Array.isArray(columnOrder) || columnOrder.length === 0) {
      base = ALL_BILL_COLUMNS
    } else {
      const map = new Map(ALL_BILL_COLUMNS.map(c => [c.key, c]))
      const out = []
      columnOrder.forEach(k => { if (map.has(k)) { out.push(map.get(k)); map.delete(k) } })
      map.forEach(c => out.push(c))
      base = out
    }
    // Ensure sticky / pinned columns always render first so they visually sit at the
    // left edge regardless of the user's reordering (prevents other column data from
    // showing in the gap between the checkbox cell and the pinned Login cell).
    const isPinned = (c) => c.sticky || pinnedColumns.includes(c.key)
    const pinned = base.filter(isPinned)
    const rest = base.filter(c => !isPinned(c))
    return [...pinned, ...rest]
  })()
  const toggleColumn = (key) => setVisibleColumns(prev => ({ ...prev, [key]: !prev[key] }))

  // Mobile pinned offsets — 32px selection column sits at the left edge, pinned columns stack after it
  const MOBILE_COL_WIDTHS = { login: 80, name: 90, actions: 92 }
  const mobileColWidth = (key) => MOBILE_COL_WIDTHS[key] || 110
  const mobilePinnedOffsets = (() => {
    const map = {}
    let offset = 32
    for (const col of orderedColumns) {
      if (!visibleColumns[col.key]) continue
      if (col.sticky || pinnedColumns.includes(col.key)) {
        map[col.key] = offset
        offset += mobileColWidth(col.key)
      }
    }
    return map
  })()
  const isMobilePinned = (col) => col.sticky || pinnedColumns.includes(col.key)
  // Column resize (desktop)
  const { setHeaderRef, getHeaderStyle, handleResizeStart } = useColumnResize('billsPageColumnWidths')
  const PINNED_DEFAULT_WIDTH = 150
  const PINNED_LEADING_OFFSET = 40 // checkbox column width
  const pinnedOffsets = useMemo(() => {
    const map = {}
    let offset = PINNED_LEADING_OFFSET
    for (const col of orderedColumns) {
      if (!visibleColumns[col.key]) continue
      if (col.sticky || pinnedColumns.includes(col.key)) {
        map[col.key] = offset
        offset += PINNED_DEFAULT_WIDTH
      }
    }
    return map

  }, [orderedColumns, visibleColumns, pinnedColumns])
  const applyPin = (cell, colKey, isHeader) => {
    if (!cell) return cell
    const col = ALL_BILL_COLUMNS.find(c => c.key === colKey)
    const isPinned = col?.sticky || pinnedColumns.includes(colKey)
    if (!isPinned) return cell
    const stickyStyle = {
      position: 'sticky',
      left: `${pinnedOffsets[colKey] || 0}px`,
      zIndex: isHeader ? 25 : 15,
      boxShadow: '2px 0 4px -2px rgba(0,0,0,0.1)'
    }
    // Use Tailwind classes for the sticky background so the header matches the
    // surrounding thead at every breakpoint (blue-500 on mobile, blue-600 on sm+).
    // Body sticky cells use a fully opaque white that matches the row hover state
    // so content in non-sticky cells doesn't bleed through during horizontal scroll.
    const stickyBgClass = isHeader
      ? 'bg-blue-500 sm:bg-blue-600'
      : 'bg-white group-hover:bg-[#F8FAFC]'
    const existingClass = cell.props?.className || ''
    return cloneElement(cell, {
      className: `${existingClass} ${stickyBgClass}`.trim(),
      style: { ...(cell.props?.style || {}), ...stickyStyle }
    })
  }
  const selectedMenuRef = useRef(null)
  const allMenuRef = useRef(null)
  const selectedMenuRefMobile = useRef(null)
  const allMenuRefMobile = useRef(null)
  useEffect(() => {
    const onDocClick = (e) => {
      const inSelected = (selectedMenuRef.current && selectedMenuRef.current.contains(e.target)) ||
                         (selectedMenuRefMobile.current && selectedMenuRefMobile.current.contains(e.target))
      if (!inSelected) setSelectedMenuOpen(false)
      const inAll = (allMenuRef.current && allMenuRef.current.contains(e.target)) ||
                    (allMenuRefMobile.current && allMenuRefMobile.current.contains(e.target))
      if (!inAll) setAllMenuOpen(false)
      if (columnSelectorRef.current && !columnSelectorRef.current.contains(e.target)) setShowColumnSelector(false)
    }
    document.addEventListener('click', onDocClick)
    return () => document.removeEventListener('click', onDocClick)
  }, [])

  // Load settlement weeks; select the highest-id week by default
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        setWeeksLoading(true)
        const res = await brokerAPI.getSettlementWeeks({ page: 1, limit: 100 })
        const list = res?.data?.weeks ?? res?.weeks ?? []
        if (cancelled) return
        setWeeks(list)
        if (list.length) {
          const highest = list.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a))
          setSelectedWeekId(highest.id)
        }
      } catch {
        if (!cancelled) setError('Failed to load settlement weeks')
      } finally {
        if (!cancelled) setWeeksLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [])

  // Reset to page 1 when the active group filter really changes (not on mount)
  const groupKeyRef = useRef(groupKey)
  useEffect(() => {
    if (groupKeyRef.current === groupKey) return
    groupKeyRef.current = groupKey
    setPage(1)
    setSelected(new Set())
  }, [groupKey])

  // Fetch summary when selection / paging / search changes
  useEffect(() => {
    if (!selectedWeekId) {
      // If weeks finished loading but none are available, clear the loading state
      if (!weeksLoading) setLoading(false)
      return
    }
    let cancelled = false
    const load = async () => {
      try {
        setLoading(true)
        setError('')
        const res = await brokerAPI.getBillsSummary({
          week_id: selectedWeekId,
          page,
          limit,
          search,
          mt5Accounts: groupMt5Accounts,
          sortBy,
          sortOrder,
          hideZeroNet,
        })
        if (cancelled) return
        const data = res?.data ?? res
        // The API response in the spec puts the rows under data.Bills/data.bills/data.summary;
        // looking at the sample, the array of {Login,Name,...} appears alongside totals/pagination.
        // Try common keys.
        const list =
          data?.bills ?? data?.Bills ?? data?.summary ?? data?.Summary ??
          data?.data ?? data?.rows ?? (Array.isArray(data) ? data : [])
        const finalList = Array.isArray(list) ? list : []
        setRows(finalList)
        // Normalise paging info. If the API omits total_pages, derive it from the
        // total count; if even that is missing, keep the last known value so the
        // "x / N" indicator never flashes "/ 1" while moving between pages.
        setPagination(prev => {
          const pg = data?.pagination ?? data?.meta ?? {}
          const totalCount = Number(pg.total ?? pg.totalCount ?? pg.count ?? data?.total ?? NaN)
          const usedLimit = Number(pg.limit ?? pg.per_page ?? pg.perPage ?? limit) || limit
          let totalPages = Number(pg.total_pages ?? pg.totalPages ?? pg.pages ?? NaN)
          if (!Number.isFinite(totalPages) || totalPages < 1) {
            if (Number.isFinite(totalCount)) totalPages = Math.max(1, Math.ceil(totalCount / usedLimit))
            else if (finalList.length < usedLimit && page === 1) totalPages = 1
            else totalPages = Math.max(prev?.total_pages || 1, page)
          }
          return {
            page: Number(pg.page ?? pg.current_page ?? page) || page,
            limit: usedLimit,
            total: Number.isFinite(totalCount) ? totalCount : (prev?.total || finalList.length),
            total_pages: totalPages,
          }
        })
        setTotals(data?.totals ?? { TotalBrokerage: 0, TotalGrossAmount: 0, TotalNetAmount: 0 })
        // Selections are kept across pages; they are reset explicitly when the
        // week, search, group filter or hide-zero toggle changes.
      } catch (err) {
        if (!cancelled) {
          console.error('[Bills] summary failed:', err)
          setError(err?.response?.data?.message || 'Failed to load bills')
          setRows([])
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWeekId, page, limit, search, sortBy, sortOrder, groupKey, hideZeroNet, weeksLoading])

  const selectedWeek = useMemo(
    () => weeks.find(w => Number(w.id) === Number(selectedWeekId)) || null,
    [weeks, selectedWeekId]
  )

  const allSelected = rows.length > 0 && rows.filter(r => Number(r.TotalNetAmount) !== 0).every(r => selected.has(r.Login))
  const someSelected = selected.size > 0 && !allSelected

  const [selectingAll, setSelectingAll] = useState(false)

  // Header checkbox: unticks everything, or ticks every login across ALL pages
  // (fetches the full list when the table is paginated).
  const toggleAll = async () => {
    if (allSelected) { setSelected(new Set()); return }
    const total = pagination?.total ?? 0
    let list = rows
    if (total > rows.length && selectedWeekId) {
      try {
        setSelectingAll(true)
        const full = await brokerAPI.getBillsSummary({
          week_id: selectedWeekId,
          page: 1,
          limit: Math.max(total, rows.length, 1),
          search,
          mt5Accounts: groupMt5Accounts,
          sortBy,
          sortOrder,
          hideZeroNet,
        })
        const fullData = full?.data ?? full
        const fetched =
          fullData?.bills ?? fullData?.Bills ?? fullData?.summary ?? fullData?.Summary ??
          fullData?.data ?? fullData?.rows ?? (Array.isArray(fullData) ? fullData : [])
        if (Array.isArray(fetched) && fetched.length) list = fetched
      } catch (err) {
        console.error('[Bills] select-all fetch failed:', err)
        notify('error', 'Could not select all logins', err?.response?.data?.message || 'Only the logins on this page were selected.')
      } finally {
        setSelectingAll(false)
      }
    }
    setSelected(prev => {
      const next = new Set(prev)
      list.forEach(r => {
        if (r?.Login != null && Number(r.TotalNetAmount) !== 0) next.add(r.Login)
      })
      return next
    })
  }

  const toggleOne = (login) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(login)) next.delete(login)
      else next.add(login)
      return next
    })
  }

  const handleSort = (key) => {
    if (sortBy === key) {
      setSortOrder(o => (o === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortBy(key)
      setSortOrder('asc')
    }
    setPage(1)
  }

  const setZeroValueVisibility = (hide) => {
    setHideZeroNet(hide)
    setPage(1)
    setSelected(new Set())
  }

  // Download bill (PDF) for a single login
  const downloadOne = async (login) => {
    if (!selectedWeekId) return
    const row = rows.find(r => r.Login === login)
    const who = row?.Name ? `${login} (${row.Name})` : String(login)
    try {
      setBusyLogin(login)
      notify('info', 'Preparing bill…', who)
      const downloads = createBillDownloadBatch(setDownloadFiles)
      const res = await brokerAPI.getBillsDetails(selectedWeekId, [login])
      const data = res?.data ?? res
      const bills = data?.Bills ?? data?.bills ?? []
      if (!bills.length) throw new Error('No bill data was returned for this login')
      const safeName = String(row?.Name || login).replace(/[^a-z0-9\-_ ]/gi, '_').trim()
      const wk = selectedWeek?.name?.replace(/[^a-z0-9\-_ ]/gi, '_').trim() || `week-${selectedWeekId}`
      const doc = buildBillsPdf(bills, selectedWeek)
      await downloads.add(doc.output('blob'), `bill_${login}_${safeName}_${wk}.pdf`)
      downloads.finish()
      if (needsManualSave()) notify('success', 'Bill ready', `${who}. Tap Save file to keep it.`)
      else notify('success', 'Download complete', `Bill for ${who} saved to your Downloads folder.`)
    } catch (err) {
      notify('error', 'Download failed', `Bill for ${who}: ${err?.response?.data?.message || err.message || 'unknown error'}`)
    } finally {
      setBusyLogin(null)
    }
  }

  // ── Bulk download core ──────────────────────────────────────────────────────
  // mode: 'individual' → one PDF per login
  //       'zip'        → one .zip containing one PDF per login
  //       'combined'   → ONE PDF with every bill (each login on its own page)
  //
  // Browsers block every automatic download after the first one per click
  // (Chrome / Edge / all mobile browsers), which is why "individual" used to
  // deliver only a single file. Now:
  //   • Chrome / Edge desktop → ask for a folder once, write every PDF into it
  //   • Mobile browsers       → bundle the PDFs into a single ZIP (one tap = one file)
  //   • Telegram mini-app     → queue the files in the save dialog (one tap each)
  //   • Firefox / Safari      → sequential downloads with a short gap (they allow it)
  const resolveBulkMode = (mode) => {
    if (mode === 'folder') return supportsDirectorySave() ? 'folder' : 'individual'
    if (mode !== 'individual') return mode
    if (needsManualSave()) return 'individual' // files are listed in the Save dialog
    if (isMobileBrowser()) return 'zip'
    return 'individual'
  }

  // Picks the save folder on Chrome/Edge desktop. Call it as the FIRST await of a click.
  // Returns the handle, null when the user cancelled, or undefined when not applicable.
  const pickFolderFor = async (mode) => {
    if (resolveBulkMode(mode) !== 'folder') return undefined
    return pickBillDirectory()
  }

  const runBulkDownload = async ({ logins, nameByLogin, mode, zipName, combinedName, directory: presetDirectory }) => {
    let effectiveMode = resolveBulkMode(mode)
    let directory = presetDirectory || null
    if (presetDirectory === undefined && effectiveMode === 'folder') {
      // Must be the first await after the click so the browser still has user activation
      const picked = await pickBillDirectory()
      if (picked === null) { setDownloadNotice(null); return { status: 'cancelled', count: 0 } }
      directory = picked || null
    }
    if (effectiveMode === 'folder') effectiveMode = 'individual'
    const downloads = createBillDownloadBatch(setDownloadFiles, { directory })
    const wk = selectedWeek?.name?.replace(/[^a-z0-9\-_ ]/gi, '_').trim() || `week-${selectedWeekId}`
    setBulkProgress({ done: 0, total: logins.length })
    const CHUNK = 300
    const zip = effectiveMode === 'zip' ? new JSZip() : null
    const combined = effectiveMode === 'combined' ? [] : null
    let savedCount = 0
    for (let c = 0; c < logins.length; c += CHUNK) {
      const chunk = logins.slice(c, c + CHUNK)
      const res = await brokerAPI.getBillsDetails(selectedWeekId, chunk)
      const data = res?.data ?? res
      const bills = data?.Bills ?? data?.bills ?? []
      for (let i = 0; i < bills.length; i++) {
        const b = bills[i]
        setBulkProgress({ done: c + i + 1, total: logins.length })
        // Skip bills whose Net Amount is zero — nothing to settle
        if (computeBillNet(b) === 0) continue
        if (combined) { combined.push(b); savedCount++; continue }
        const nm = b.Name || nameByLogin.get(String(b.Login)) || b.Login
        const safeName = String(nm).replace(/[^a-z0-9\-_ ]/gi, '_').trim()
        const filename = `bill_${b.Login}_${safeName}_${wk}.pdf`
        const doc = buildBillPdf(b, selectedWeek)
        if (zip) zip.file(filename, doc.output('blob'))
        else await downloads.add(doc.output('blob'), filename)
        savedCount++
      }
    }
    if (savedCount === 0) {
      notify('info', 'Nothing to download', 'Every selected bill has a zero Net Amount.')
      setTimeout(() => setDownloadNotice(n => (n?.kind === 'info' ? null : n)), 5000)
      return { status: 'empty', count: 0 }
    }
    if (zip) {
      const blob = await zip.generateAsync({ type: 'blob' })
      await downloads.add(blob, `${zipName}_${wk}.zip`)
    }
    if (combined) {
      const doc = buildBillsPdf(combined, selectedWeek)
      await downloads.add(doc.output('blob'), `${combinedName}_${wk}.pdf`)
    }
    downloads.finish()
    return { status: directory ? 'folder' : effectiveMode, count: savedCount }
  }

  const announceBulkResult = ({ status, count }) => {
    const n = `${count} bill${count === 1 ? '' : 's'}`
    if (status === 'cancelled' || status === 'empty') return
    if (needsManualSave() && status !== 'folder') {
      notify('success', count === 1 ? 'Bill ready' : 'Bills ready', `${n} prepared. Tap Save file in the dialog to keep ${count === 1 ? 'it' : 'them'}.`)
      return
    }
    if (status === 'folder') notify('success', 'Download complete', `${n} saved as PDF files in the selected folder.`)
    else if (status === 'zip') notify('success', 'Download complete', `ZIP with ${n} saved to your Downloads folder.`)
    else if (status === 'combined') notify('success', 'Download complete', `One PDF with ${n} saved to your Downloads folder.`)
    else if (status === 'individual') {
      const chromium = typeof navigator !== 'undefined' && /Chrome|Chromium|Edg/i.test(navigator.userAgent)
      notify('success', 'Download complete', count > 1 && chromium
        ? `${n} sent to your Downloads folder. If the browser asks to allow multiple downloads, click Allow once.`
        : `${n} saved to your Downloads folder.`)
    }
  }

  // Download bills for the SELECTED logins
  const downloadSelected = async (mode = 'individual') => {
    if (!selectedWeekId || selected.size === 0) return
    try {
      setBulkDownloading(true)
      notify('info', 'Download started', `Preparing ${selected.size} selected bill${selected.size === 1 ? '' : 's'}…`)
      const result = await runBulkDownload({
        logins: Array.from(selected),
        nameByLogin: new Map(rows.map(r => [String(r.Login), r.Name])),
        mode,
        zipName: 'bills',
        combinedName: 'bills_selected',
      })
      announceBulkResult(result)
    } catch (err) {
      notify('error', 'Download failed', err?.response?.data?.message || err.message || 'The selected bills could not be downloaded.')
    } finally {
      setBulkDownloading(false)
      setBulkProgress(null)
    }
  }

  // Download ALL filtered bills
  const exportAll = async (mode = 'individual') => {
    if (!selectedWeekId) return
    try {
      setExportingAll(true)
      notify('info', 'Download started', 'Preparing all bills…')
      // Folder picker first (Chrome/Edge) — it needs the click's user activation,
      // which the summary refetch below could otherwise consume.
      const directory = await pickFolderFor(mode)
      if (directory === null) { setDownloadNotice(null); return }
      const total = pagination?.total ?? 0
      let list
      if (total > 0 && rows.length >= total) {
        list = rows
      } else {
        const full = await brokerAPI.getBillsSummary({
          week_id: selectedWeekId,
          page: 1,
          limit: Math.max(total, rows.length, 1),
          search,
          mt5Accounts: groupMt5Accounts,
        })
        const fullData = full?.data ?? full
        list =
          fullData?.bills ?? fullData?.Bills ?? fullData?.summary ?? fullData?.Summary ??
          fullData?.rows ?? (Array.isArray(fullData) ? fullData : [])
      }
      // Skip rows whose Net Amount is already zero in the summary — saves a fetch + a PDF render
      const safeList = Array.isArray(list) ? list : []
      const logins = safeList
        .filter(r => Number(r.TotalNetAmount) !== 0)
        .map(r => r.Login)
        .filter(v => v != null)
      if (!logins.length) {
        notify('info', 'Nothing to download', 'Every bill has a zero Net Amount.')
        setTimeout(() => setDownloadNotice(n => (n?.kind === 'info' ? null : n)), 5000)
        return
      }
      const result = await runBulkDownload({
        logins,
        nameByLogin: new Map(safeList.map(r => [String(r.Login), r.Name])),
        mode,
        zipName: 'bills_all',
        combinedName: 'bills_all',
        directory,
      })
      announceBulkResult(result)
    } catch (err) {
      notify('error', 'Download failed', err?.response?.data?.message || err.message || 'The bills could not be downloaded.')
    } finally {
      setExportingAll(false)
      setBulkProgress(null)
    }
  }

  const SortIcon = ({ active, order }) => (
    <svg className={`inline w-3 h-3 ml-1 ${active ? 'text-white' : 'text-blue-200'}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
      {order === 'desc'
        ? <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        : <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />}
    </svg>
  )

  return (
    <div className="report-viewport flex bg-gray-50 max-sm:bg-white">
      {downloadFiles && <BillDownloadDialog files={downloadFiles} onClose={() => setDownloadFiles(null)} />}
      {downloadNotice && (
        <div
          role={downloadNotice.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className="bill-toast fixed z-[120] left-3 right-3 bottom-[calc(76px+var(--app-safe-bottom,0px))] sm:left-auto sm:right-6 sm:bottom-6 sm:w-[380px]"
        >
          <div className={`flex items-start gap-3 rounded-2xl border bg-white px-4 py-3.5 shadow-[0_12px_32px_rgba(15,23,42,0.16)] font-outfit ${
            downloadNotice.kind === 'error' ? 'border-red-200' : downloadNotice.kind === 'success' ? 'border-emerald-200' : 'border-[#D5DEEA]'
          }`}>
            <span className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
              downloadNotice.kind === 'error' ? 'bg-red-50 text-red-600' : downloadNotice.kind === 'success' ? 'bg-emerald-50 text-emerald-600' : 'bg-blue-50 text-[#2563EB]'
            }`}>
              {downloadNotice.kind === 'info' && (
                <svg className="h-5 w-5 animate-spin" fill="none" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" className="opacity-20" /><path d="M21 12a9 9 0 00-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" /></svg>
              )}
              {downloadNotice.kind === 'success' && (
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M5 13l4 4L19 7" /></svg>
              )}
              {downloadNotice.kind === 'error' && (
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M12 9v4m0 4h.01M10.3 3.9L2.6 17.2A2 2 0 004.3 20h15.4a2 2 0 001.7-2.8L13.7 3.9a2 2 0 00-3.4 0z" /></svg>
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-semibold leading-5 text-[#1F2937]">{downloadNotice.title}</p>
              {downloadNotice.text && <p className="mt-0.5 text-[12.5px] leading-[18px] text-[#64748B] break-words">{downloadNotice.text}</p>}
            </div>
            {downloadNotice.kind !== 'info' && (
              <button type="button" onClick={() => setDownloadNotice(null)} aria-label="Dismiss" className="-mr-1 -mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#94A3B8] hover:bg-slate-100 hover:text-[#475569]">
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            )}
          </div>
        </div>
      )}
      {(bulkDownloading || exportingAll) && (
        <LoadingSpinner
          message={bulkProgress && bulkProgress.total > 0
            ? `Preparing bills… ${Math.min(bulkProgress.done, bulkProgress.total)} of ${bulkProgress.total}`
            : exportingAll ? 'Preparing all bills…' : 'Preparing selected bills…'}
          subtitle="Please keep this page open until the download finishes"
        />
      )}
      <div className="hidden lg:block">
        <Sidebar
          isOpen={sidebarOpen}
          onClose={() => { setSidebarOpen(false); try { localStorage.setItem('sidebarOpen', JSON.stringify(false)) } catch { /* Retain the fallback when this operation is unavailable. */ } }}
          onToggle={() => setSidebarOpen(v => { const n = !v; try { localStorage.setItem('sidebarOpen', JSON.stringify(n)) } catch { /* Retain the fallback when this operation is unavailable. */ } ; return n })}
        />
      </div>

      <main className={`min-w-0 min-h-0 flex-1 px-3 pt-0 pb-3 sm:p-4 lg:p-6 transition-all duration-300 ${sidebarOpen ? 'lg:ml-60' : 'lg:ml-16'} flex flex-col overflow-hidden`}>
        <div className="max-w-full min-w-0 min-h-0 mx-auto w-full flex flex-col flex-1 overflow-hidden">
          {/* Header Card */}
          <div className="-mx-3 sm:mx-0 bg-white rounded-none sm:rounded-2xl shadow-sm px-0 sm:px-6 py-0 sm:py-3 mb-2 sm:mb-4 max-sm:bg-transparent max-sm:shadow-none max-sm:mb-0">
            {/* Mobile-only header (centered title, large rounded hamburger) — matches other modules */}
            <div className="flex-wrap sm:hidden flex items-center gap-3 px-4 pt-4 pb-2 bg-transparent relative">
              <button
                onClick={() => setSidebarOpen(v => { const n = !v; try { localStorage.setItem('sidebarOpen', JSON.stringify(n)) } catch { /* Retain the fallback when this operation is unavailable. */ } ; return n })}
                className="w-12 h-12 flex-shrink-0 rounded-2xl bg-transparent border border-[#D5DEEA] flex items-center justify-center"
                aria-label="Open menu"
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                  <path d="M4 6h16M4 12h16M4 18h16" stroke="#000000" strokeWidth="2" strokeLinecap="round"/>
                </svg>
              </button>
              <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
                <div className="min-w-0">
                  <h1 className="text-[22px] leading-7 font-extrabold tracking-tight text-[#0F172A] truncate">Bills</h1>
                  <p className="text-[12px] text-[#64748B] truncate">Weekly settlement bills</p>
                </div>
                <BrokerCreditSummary variant="header" />
              </div>
            


<BrokerCreditSummary variant="desktop-header" />
</div>

            {/* Desktop title row */}
            <div className="hidden sm:flex items-center gap-3 mb-0">
              <button
                onClick={() => setSidebarOpen(v => { const n = !v; try { localStorage.setItem('sidebarOpen', JSON.stringify(n)) } catch { /* Retain the fallback when this operation is unavailable. */ } ; return n })}
                className="lg:hidden text-gray-700 hover:text-gray-900 p-2.5 rounded-lg hover:bg-gray-100 border border-gray-300 transition-all flex-shrink-0"
                aria-label="Open menu"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              </button>
              <div className="flex-1 min-w-0">
                <div className="flex min-w-0 items-center justify-between gap-3"><h1 className="text-base sm:text-xl font-bold text-[#1A1A1A] leading-tight">Bills</h1><BrokerCreditSummary variant="header" /></div>
                <p className="hidden sm:block text-xs text-[#6B7280] mt-0.5"></p>
              </div>

              {/* Desktop-only actions inline with title */}
              <div className="hidden sm:flex flex-nowrap items-center gap-2 flex-shrink-0">
                <div className="flex items-center gap-2">
                  {weeksLoading ? (
                    <div className="h-10 rounded-md bg-gray-200 animate-pulse min-w-[260px]" aria-label="Loading weeks" />
                  ) : (
                    <select
                      value={selectedWeekId ?? ''}
                      onChange={(e) => { setSelectedWeekId(Number(e.target.value)); setPage(1); setSelected(new Set()) }}
                      disabled={weeks.length === 0}
                      className="h-10 px-3 rounded-md border border-[#E5E7EB] bg-white text-sm text-gray-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60 min-w-[260px]"
                    >
                      {weeks.length === 0 && <option>No weeks available</option>}
                      {weeks.map(w => (
                        <option key={w.id} value={w.id}>
                          {w.name}{w.description ? ` — ${w.description}` : ''} ({formatDate(w.start_date, '')} → {formatDate(w.end_date, '')})
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <GroupSelector
                  moduleName="bills"
                  onCreateClick={() => { setEditingGroup(null); setShowGroupModal(true) }}
                  onEditClick={(group) => { setEditingGroup(group); setShowGroupModal(true) }}
                />
                <button
                  type="button"
                  role="switch"
                  aria-checked={hideZeroNet}
                  aria-label="Hide zero net values"
                  onClick={() => setZeroValueVisibility(!hideZeroNet)}
                  className="group flex h-10 w-28 shrink-0 items-center justify-center gap-2 rounded-md border border-[#E5E7EB] bg-white px-3 text-xs font-medium text-gray-700 shadow-sm transition-all hover:border-blue-200 hover:bg-blue-50/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1"
                >
                  <span className="whitespace-nowrap">Hide zero</span>
                  <span className={`relative h-5 w-9 shrink-0 rounded-full p-0.5 transition-colors ${hideZeroNet ? 'bg-blue-600' : 'bg-slate-300 group-hover:bg-slate-400'}`}>
                    <span className={`block h-4 w-4 rounded-full bg-white shadow-[0_1px_3px_rgba(15,23,42,0.28)] transition-transform duration-200 ease-out ${hideZeroNet ? 'translate-x-4' : 'translate-x-0'}`} />
                  </span>
                </button>
                <div ref={selectedMenuRef} className="relative">
                  <div className="flex h-10 rounded-md bg-white border border-[#E5E7EB] shadow-sm text-gray-700 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => { setSelectedMenuOpen(false); downloadSelected('individual') }}
                      disabled={selected.size === 0 || bulkDownloading || exportingAll}
                      title="Download a PDF for every selected login"
                      className="px-3 text-sm font-medium hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1M12 12V4m0 8l-3-3m3 3l3-3" />
                      </svg>
                      Download Selected{selected.size > 0 ? ` (${selected.size})` : ''}
                    </button>
                    <button
                      onClick={() => setSelectedMenuOpen(o => !o)}
                      disabled={selected.size === 0 || bulkDownloading || exportingAll}
                      className="px-2 border-l border-[#E5E7EB] hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed flex items-center"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                      </svg>
                    </button>
                  </div>
                  {selectedMenuOpen && (
                    <div className="absolute right-0 mt-1 w-56 rounded-md bg-white shadow-lg border border-gray-200 z-30 py-1 text-sm">
                      <button type="button" onClick={() => { setSelectedMenuOpen(false); downloadSelected('individual') }} className="w-full text-left px-3 py-2 hover:bg-gray-50 text-gray-700 flex items-center gap-2">
                        <svg className="w-4 h-4 text-black-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1M12 12V4m0 8l-3-3m3 3l3-3" /></svg>
                        Download individual files
                      </button>
                      {supportsDirectorySave() && (
                        <button type="button" onClick={() => { setSelectedMenuOpen(false); downloadSelected('folder') }} className="w-full text-left px-3 py-2 hover:bg-gray-50 text-gray-700 flex items-center gap-2">
                          <svg className="w-4 h-4 text-black-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" /></svg>
                          <span className="flex flex-col leading-tight"><span>Save all to a folder…</span><span className="text-[11px] text-gray-400">Pick a folder once, no browser prompts</span></span>
                        </button>
                      )}
                      <button type="button" onClick={() => { setSelectedMenuOpen(false); downloadSelected('combined') }} className="w-full text-left px-3 py-2 hover:bg-gray-50 text-gray-700 flex items-center gap-2">
                        <svg className="w-4 h-4 text-black-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
                        Download as single PDF
                      </button>
                      <button onClick={() => { setSelectedMenuOpen(false); downloadSelected('zip') }} className="w-full text-left px-3 py-2 hover:bg-gray-50 text-gray-700 flex items-center gap-2">
                        <svg className="w-4 h-4 text-black-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 8h14M5 12h14M5 16h14M9 4v16" /></svg>
                        Download as ZIP
                      </button>
                    </div>
                  )}
                </div>
                <div ref={allMenuRef} className="relative">
                  <div className="flex h-10 rounded-md bg-white border border-[#E5E7EB] shadow-sm text-gray-700 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => { setAllMenuOpen(false); exportAll('individual') }}
                      disabled={exportingAll || bulkDownloading || !selectedWeekId}
                      title="Download a PDF for every login in the list"
                      className="px-3 text-sm font-medium hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v12m0 0l-3-3m3 3l3-3M4 20h16" />
                      </svg>
                      Download All
                    </button>
                    <button
                      onClick={() => setAllMenuOpen(o => !o)}
                      disabled={exportingAll || bulkDownloading || !selectedWeekId}
                      className="px-2 border-l border-[#E5E7EB] hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed flex items-center"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                      </svg>
                    </button>
                  </div>
                  {allMenuOpen && (
                    <div className="absolute right-0 mt-1 w-56 rounded-md bg-white shadow-lg border border-gray-200 z-30 py-1 text-sm">
                      <button type="button" onClick={() => { setAllMenuOpen(false); exportAll('individual') }} className="w-full text-left px-3 py-2 hover:bg-gray-50 text-gray-700 flex items-center gap-2">
                        <svg className="w-4 h-4 text-black-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1M12 12V4m0 8l-3-3m3 3l3-3" /></svg>
                        Download individual files
                      </button>
                      {supportsDirectorySave() && (
                        <button type="button" onClick={() => { setAllMenuOpen(false); exportAll('folder') }} className="w-full text-left px-3 py-2 hover:bg-gray-50 text-gray-700 flex items-center gap-2">
                          <svg className="w-4 h-4 text-black-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" /></svg>
                          <span className="flex flex-col leading-tight"><span>Save all to a folder…</span><span className="text-[11px] text-gray-400">Pick a folder once, no browser prompts</span></span>
                        </button>
                      )}
                      <button type="button" onClick={() => { setAllMenuOpen(false); exportAll('combined') }} className="w-full text-left px-3 py-2 hover:bg-gray-50 text-gray-700 flex items-center gap-2">
                        <svg className="w-4 h-4 text-black-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
                        Download as single PDF
                      </button>
                      <button type="button" onClick={() => { setAllMenuOpen(false); exportAll('zip') }} className="w-full text-left px-3 py-2 hover:bg-gray-50 text-gray-700 flex items-center gap-2">
                        <svg className="w-4 h-4 text-black-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 8h14M5 12h14M5 16h14M9 4v16" /></svg>
                        Download as ZIP
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          


<BrokerCreditSummary variant="desktop-header" />
</div>

          {/* Summary Cards — mobile: horizontal carousel; desktop: 3-col grid */}
          <div className="sm:hidden mb-1 pt-2">
            <div className="flex gap-[10px] overflow-x-auto overscroll-x-none scrollbar-hide snap-x snap-mandatory pb-2 px-1">
              {[
                { label: 'Total Brokerage', value: totals.TotalBrokerage, iconPath: 'M12 8c-3.866 0-7 1.79-7 4s3.134 4 7 4 7-1.79 7-4-3.134-4-7-4zm0 0V5m0 11v3m-5-6h10' },
                { label: 'Total Gross', value: totals.TotalGrossAmount, iconPath: 'M9 7h6m-6 4h6m-6 4h4M5 5a2 2 0 012-2h10a2 2 0 012 2v14a2 2 0 01-2 2H7a2 2 0 01-2-2V5z' },
                { label: 'Total Net', value: totals.TotalNetAmount, iconPath: 'M3 10h18M3 6h18M3 14h18M3 18h18' },
              ].map((c) => (
                <div
                  key={c.label}
                  className="bg-transparent border border-[#D5DEEA] rounded-[14px] p-2.5 flex-shrink-0 snap-start flex flex-col justify-between"
                  style={{ minWidth: '140px', width: '140px', height: '72px' }}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <div className={`w-[26px] h-[26px] rounded-full flex items-center justify-center flex-shrink-0 ${Number(c.value) < 0 ? 'bg-[#FEE2E2]' : 'bg-[#DBEAFE]'}`}>
                      <svg className="w-3.5 h-3.5 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={c.iconPath} />
                      </svg>
                    </div>
                    <span className="text-[11px] font-medium text-[#334155] leading-tight truncate">{c.label}</span>
                  </div>
                  <div className={`text-[14px] font-bold leading-[18px] truncate ${Number(c.value) < 0 ? 'text-red-600' : 'text-[#0F172A]'}`}>
                    {fmtMoney(c.value)}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Mobile-only: all controls in one row — week picker takes the free space, the rest are compact */}
          <div className="sm:hidden flex flex-nowrap items-center gap-1 mb-3 px-1">
            {weeksLoading ? (
              <div className="h-9 flex-1 min-w-0 rounded-xl bg-gray-200 animate-pulse" aria-label="Loading weeks" />
            ) : (
              <div className="relative flex-1 min-w-0">
                <button
                  type="button"
                  aria-label="Select week"
                  aria-expanded={isWeekMenuOpen}
                  disabled={weeks.length === 0}
                  onClick={() => setIsWeekMenuOpen(v => !v)}
                  className="h-9 w-full px-2 rounded-xl border border-[#D5DEEA] bg-transparent flex items-center gap-1.5 text-left disabled:opacity-60"
                >
                  <svg className="w-3.5 h-3.5 flex-shrink-0 text-[#2563EB]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 11h18" /></svg>
                  <span className="flex-1 min-w-0 truncate text-[12px] font-semibold text-[#0F172A]">
                    {(() => {
                      // Short label for the button ("WEEK 24 OCTOBER" -> "24 Oct"); the list shows full names
                      const name = weeks.find(w => Number(w.id) === Number(selectedWeekId))?.name
                      if (!name) return weeks.length === 0 ? 'No weeks' : 'Select week'
                      return name.replace(/^week\s*/i, '').toLowerCase().replace(/\b\w/g, ch => ch.toUpperCase()).replace(/\b([A-Z][a-z]{2})[a-z]+\b/, '$1')
                    })()}
                  </span>
                  <svg className={`w-3 h-3 flex-shrink-0 transition-transform ${isWeekMenuOpen ? 'rotate-180' : ''}`} viewBox="0 0 10 10" fill="none"><path d="M2 3.5L5 6.5L8 3.5" stroke="#475569" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                </button>
                {isWeekMenuOpen && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setIsWeekMenuOpen(false)} />
                    <div className="absolute left-0 top-full mt-1.5 z-50 w-[220px] max-h-[50vh] overflow-y-auto rounded-2xl border border-[#D5DEEA] bg-white backdrop-blur shadow-[0_10px_30px_rgba(15,23,42,0.14)] p-1.5">
                      <p className="px-2.5 pt-1 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#94A3B8]">Settlement Week</p>
                      {weeks.map(w => (
                        <button
                          key={w.id}
                          type="button"
                          onClick={() => { setSelectedWeekId(Number(w.id)); setPage(1); setSelected(new Set()); setIsWeekMenuOpen(false) }}
                          className={`w-full h-10 px-3 rounded-xl flex items-center justify-between text-left text-[13px] ${Number(w.id) === Number(selectedWeekId) ? 'bg-[#2563EB] text-white font-semibold' : 'text-[#1F2937] active:bg-white/70'}`}
                        >
                          <span className="truncate">{w.name}</span>
                          {Number(w.id) === Number(selectedWeekId) && <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 6L5 9L10 3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
            <button
              type="button"
              onClick={() => setIsCustomizeOpen(true)}
              aria-label="Filter"
              title="Filter"
              className={`relative h-9 px-2 rounded-xl border flex items-center justify-center gap-1 flex-shrink-0 ${
                getActiveGroupFilter('bills')
                  ? 'bg-blue-50 border-blue-200'
                  : 'bg-transparent border-[#D5DEEA] hover:bg-white/60'
              }`}
            >
              <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                <path d="M4.5 6.5H9.5M2.5 3.5H11.5M5.5 9.5H8.5" stroke="#1F2937" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
              <span className="text-[11px] font-medium text-[#1F2937]">Filter</span>
              {getActiveGroupFilter('bills') && (
                <span className="absolute -top-1 -right-1 min-w-[16px] h-[16px] bg-[#2563EB] text-white text-[9px] font-bold rounded-full flex items-center justify-center">1</span>
              )}
            </button>
            <div ref={selectedMenuRefMobile} className="relative flex-shrink-0">
              <button
                onClick={() => setSelectedMenuOpen(o => !o)}
                disabled={selected.size === 0 || bulkDownloading || exportingAll}
                aria-label="Download selected bills"
                title="Download selected"
                className="relative h-9 px-2 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span className="text-[11px] font-medium text-[#1F2937]">Selected</span>
                {selected.size > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[16px] h-[16px] px-1 bg-[#2563EB] text-white text-[9px] font-bold rounded-full flex items-center justify-center">{selected.size}</span>
                )}
              </button>
              {selectedMenuOpen && (
                <div className="absolute right-0 mt-1.5 w-52 rounded-2xl bg-white shadow-[0_10px_30px_rgba(15,23,42,0.14)] border border-[#D5DEEA] z-30 p-1.5 text-[13px]">
                  <p className="px-2.5 pt-1 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#94A3B8]">Selected ({selected.size})</p>
                  <button type="button" onClick={() => { setSelectedMenuOpen(false); downloadSelected('combined') }} className="w-full text-left px-2.5 h-9 rounded-xl hover:bg-white/70 text-[#1F2937]">Download as single PDF</button>
                  <button type="button" onClick={() => { setSelectedMenuOpen(false); downloadSelected('zip') }} className="w-full text-left px-2.5 h-9 rounded-xl hover:bg-white/70 text-[#1F2937]">Download as ZIP <span className="text-[11px] text-[#94A3B8]">(one PDF per login)</span></button>
                </div>
              )}
            </div>
            <div ref={allMenuRefMobile} className="relative flex-shrink-0">
              <button
                onClick={() => setAllMenuOpen(o => !o)}
                disabled={exportingAll || bulkDownloading || !selectedWeekId}
                aria-label="Download all bills"
                title="Download all"
                className="h-9 px-2 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <svg className="w-3 h-3 text-[#1F2937]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v12m0 0l-3-3m3 3l3-3M4 20h16" />
                </svg>
                <span className="text-[11px] font-medium text-[#1F2937]">All</span>
              </button>
              {allMenuOpen && (
                <div className="absolute right-0 mt-1.5 w-52 rounded-2xl bg-white shadow-[0_10px_30px_rgba(15,23,42,0.14)] border border-[#D5DEEA] z-30 p-1.5 text-[13px]">
                  <p className="px-2.5 pt-1 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#94A3B8]">All bills</p>
                  <button type="button" onClick={() => { setAllMenuOpen(false); exportAll('combined') }} className="w-full text-left px-2.5 h-9 rounded-xl hover:bg-white/70 text-[#1F2937]">Download as single PDF</button>
                  <button type="button" onClick={() => { setAllMenuOpen(false); exportAll('zip') }} className="w-full text-left px-2.5 h-9 rounded-xl hover:bg-white/70 text-[#1F2937]">Download as ZIP <span className="text-[11px] text-[#94A3B8]">(one PDF per login)</span></button>
                </div>
              )}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={hideZeroNet}
              aria-label="Hide zero net values"
              onClick={() => setZeroValueVisibility(!hideZeroNet)}
              className="flex h-9 shrink-0 items-center justify-center gap-1 rounded-xl border border-[#D5DEEA] bg-transparent px-2 text-[11px] font-medium text-[#1F2937] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
            >
              <span className="whitespace-nowrap">Hide 0</span>
              <span aria-hidden="true" className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${hideZeroNet ? 'bg-[#2563EB]' : 'bg-gray-300'}`}>
                <span className={`h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${hideZeroNet ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
              </span>
            </button>
          </div>

          {error && (
            <div className="mb-4 bg-red-50 border-l-4 border-red-500 rounded-r p-4 shadow-sm">
              <p className="text-red-700">{error}</p>
            </div>
          )}

          <div className="hidden sm:grid grid-cols-3 gap-3 mb-4">
            {[
              { label: 'Total Brokerage', value: totals.TotalBrokerage, iconPath: 'M12 8c-3.866 0-7 1.79-7 4s3.134 4 7 4 7-1.79 7-4-3.134-4-7-4zm0 0V5m0 11v3m-5-6h10' },
              { label: 'Total Gross', value: totals.TotalGrossAmount, iconPath: 'M9 7h6m-6 4h6m-6 4h4M5 5a2 2 0 012-2h10a2 2 0 012 2v14a2 2 0 01-2 2H7a2 2 0 01-2-2V5z' },
              { label: 'Total Net', value: totals.TotalNetAmount, iconPath: 'M3 10h18M3 6h18M3 14h18M3 18h18' },
            ].map((c) => (
              <div key={c.label} className="bg-white rounded-xl shadow-sm border border-[#F2F2F7] px-4 py-3 hover:md:shadow-md transition-shadow">
                <div className="flex items-start justify-between mb-1.5">
                  <span className="text-[10px] font-semibold text-[#6B7280] uppercase tracking-wider leading-none">{c.label}</span>
                  <div className="w-7 h-7 rounded-full bg-[#DBEAFE] flex items-center justify-center flex-shrink-0">
                    <svg className="w-4 h-4 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={c.iconPath} />
                    </svg>
                  </div>
                </div>
                <div className={`text-base font-bold leading-none ${Number(c.value) < 0 ? 'text-red-600' : 'text-[#000000]'}`}>
                  {fmtMoney(c.value)}
                </div>
              </div>
            ))}
          </div>

          {/* Search bar (own card) */}
          <div className="sm:bg-white sm:rounded-2xl sm:shadow-sm mb-2 sm:mb-3">
            <div className="px-3 sm:px-4 py-2 sm:py-3">

              {/* ── Mobile search row ── */}
              <div className="sm:hidden flex items-center gap-1.5">
                {/* Search input with left magnifier */}
                <div className="flex-1 min-w-0 h-10 bg-transparent border border-[#D5DEEA] rounded-xl px-3 flex items-center gap-2">
                  <svg width="15" height="15" viewBox="0 0 18 18" fill="none" className="flex-shrink-0 text-[#9CA3AF]">
                    <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.5"/>
                    <path d="M13 13L16 16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { setSearch(searchInput.trim()); setPage(1) } }}
                    placeholder="Search by login, name..."
                    className="flex-1 min-w-0 text-[13px] text-[#1F2937] placeholder-[#9CA3AF] outline-none bg-transparent focus:ring-0"
                  />
                </div>

                {/* Column chooser */}
                <div className="relative flex-shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowColumnChooser(true)}
                    className="h-10 w-10 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center hover:bg-white/60 transition-colors"
                    title="Show/Hide Columns"
                  >
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                      <rect x="2" y="3" width="4" height="10" rx="1" stroke="#4B5563" strokeWidth="1.2"/>
                      <rect x="8" y="3" width="6" height="10" rx="1" stroke="#4B5563" strokeWidth="1.2"/>
                    </svg>
                  </button>
                </div>

                {/* Prev */}
                <button
                  type="button"
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                  disabled={page <= 1 || loading}
                  className="flex-shrink-0 h-10 w-9 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center hover:bg-white/60 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Previous"
                >
                  <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                    <path d="M12 14L8 10L12 6" stroke="#4B5563" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </button>

                {/* Page indicator */}
                <div className="flex-shrink-0 text-[13px] font-medium text-[#475569] flex items-center gap-1">
                  <input
                    type="number"
                    min={1}
                    max={pagination.total_pages || 1}
                    value={page}
                    onChange={(e) => {
                      const n = Number(e.target.value)
                      const tp = pagination.total_pages || 1
                      if (!isNaN(n)) setPage(Math.min(Math.max(1, n), tp))
                    }}
                    className="w-10 h-10 bg-[#2563EB] text-white font-semibold border border-[#2563EB] rounded-xl text-center text-[13px] shadow-[0_4px_10px_rgba(37,99,235,0.3)] focus:outline-none focus:ring-2 focus:ring-blue-300 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                    aria-label="Current page"
                  />
                  <span className="text-[#9CA3AF]">/</span>
                  <span className="text-[#6B7280]">{pagination.total_pages || 1}</span>
                </div>

                {/* Next */}
                <button
                  type="button"
                  onClick={() => setPage(p => (pagination.total_pages ? Math.min(pagination.total_pages, p + 1) : p + 1))}
                  disabled={loading || (pagination.total_pages && page >= pagination.total_pages)}
                  className="flex-shrink-0 h-10 w-9 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center hover:bg-white/60 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Next"
                >
                  <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                    <path d="M8 6L12 10L8 14" stroke="#4B5563" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </button>
              </div>

              {/* ── Desktop search row ── */}
              <form
                onSubmit={(e) => { e.preventDefault(); setSearch(searchInput.trim()); setPage(1) }}
                className="hidden sm:flex items-center gap-2"
              >
                <div className="relative flex-1 min-w-0 sm:max-w-md">
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Search by Login or Name"
                    className="w-full h-10 pl-3 pr-16 text-sm border border-[#E5E7EB] rounded-md bg-[#F9FAFB] text-[#1F2937] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 focus:bg-white transition-all"
                  />
                  <div className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                    {searchInput && (
                      <button
                        type="button"
                        onClick={() => { setSearchInput(''); setSearch(''); setPage(1) }}
                        title="Clear search"
                        aria-label="Clear search"
                        className="h-6 w-6 flex items-center justify-center text-[#9CA3AF] hover:text-[#4B5563] transition-colors"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    )}
                    <button
                      type="submit"
                      title="Search"
                      aria-label="Search"
                      className="p-1 rounded bg-blue-500 hover:bg-blue-600 text-white transition-colors"
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 18 18">
                        <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.5"/>
                        <path d="M13 13L16 16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                      </svg>
                    </button>
                  </div>
                </div>
                {/* Column Chooser (icon only) */}
                <div ref={columnSelectorRef} className="relative flex-shrink-0 mr-auto">
                  <button
                    type="button"
                    onClick={() => setShowColumnSelector(v => !v)}
                    className="h-10 w-10 rounded-md bg-white border border-[#E5E7EB] shadow-sm flex items-center justify-center hover:bg-gray-50 transition-colors"
                    title="Show/Hide Columns"
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                      <line x1="2" y1="4" x2="14" y2="4" stroke="#4B5563" strokeWidth="1.5" strokeLinecap="round"/>
                      <circle cx="6" cy="4" r="1.5" fill="white" stroke="#4B5563" strokeWidth="1.5"/>
                      <line x1="2" y1="8" x2="14" y2="8" stroke="#4B5563" strokeWidth="1.5" strokeLinecap="round"/>
                      <circle cx="11" cy="8" r="1.5" fill="white" stroke="#4B5563" strokeWidth="1.5"/>
                      <line x1="2" y1="12" x2="14" y2="12" stroke="#4B5563" strokeWidth="1.5" strokeLinecap="round"/>
                      <circle cx="7" cy="12" r="1.5" fill="white" stroke="#4B5563" strokeWidth="1.5"/>
                    </svg>
                  </button>
                  {showColumnSelector && (
                    <div
                      className="absolute left-0 top-full mt-2 bg-white rounded-lg shadow-lg border border-[#E5E7EB] py-0 z-50 flex flex-col"
                      style={{ width: 280, maxHeight: '60vh' }}
                    >
                      <div className="px-3 py-2 border-b border-[#F3F4F6] flex items-center justify-between">
                        <p className="text-xs font-semibold text-[#1F2937] uppercase">Show/Hide & Reorder</p>
                        <div className="relative group">
                          <button onClick={resetColumnOrder} className="p-1 rounded text-gray-500 hover:text-blue-600 hover:bg-blue-50 transition-colors" aria-label="Reset column order">
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v6h6" />
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 20v-6h-6" />
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 10a8 8 0 0114-3m2 7a8 8 0 01-14 3" />
                            </svg>
                          </button>
                          <span className="absolute right-0 top-full mt-1 hidden group-hover:block bg-gray-900 text-white text-[10px] font-medium px-2 py-1 rounded whitespace-nowrap z-50 pointer-events-none shadow">
                            Reset Order
                          </span>
                        </div>
                      </div>
                      <div className="flex-1 min-h-0 flex flex-col">
                        <ColumnChooserList
                          columns={ALL_BILL_COLUMNS}
                          visibleColumns={visibleColumns}
                          onToggle={toggleColumn}
                          columnOrder={columnOrder}
                          onReorder={(newOrder) => setColumnOrder(newOrder)}
                          accent="blue"
                          title={null}
                          pinnedColumns={pinnedColumns}
                          onPinToggle={togglePinColumn}
                        />
                      </div>
                    </div>
                  )}
                </div>
                <div className="flex-shrink-0">
                  <PageSizeSelect
                    value={limit}
                    onChange={(v) => { setLimit(v); setPage(1) }}
                    options={[50, 100, 200, 500]}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                  disabled={page <= 1 || loading}
                  className="flex-shrink-0 h-10 w-10 rounded-md bg-white border border-[#E5E7EB] shadow-sm flex items-center justify-center hover:bg-gray-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Previous"
                >
                  <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                    <path d="M12 14L8 10L12 6" stroke="#4B5563" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </button>
                <div className="flex-shrink-0 px-1 text-[11px] font-medium text-[#374151] flex items-center gap-1">
                  <input
                    type="number"
                    min={1}
                    max={pagination.total_pages || 1}
                    value={page}
                    onChange={(e) => {
                      const n = Number(e.target.value)
                      const tp = pagination.total_pages || 1
                      if (!isNaN(n)) setPage(Math.min(Math.max(1, n), tp))
                    }}
                    className="w-10 h-8 border border-[#E5E7EB] rounded-lg text-center text-[11px] font-semibold text-[#1F2937] focus:outline-none focus:ring-2 focus:ring-blue-500"
                    aria-label="Current page"
                  />
                  <span className="text-[#9CA3AF]">/</span>
                  <span className="text-[#6B7280]">{pagination.total_pages || 1}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setPage(p => (pagination.total_pages ? Math.min(pagination.total_pages, p + 1) : p + 1))}
                  disabled={loading || (pagination.total_pages && page >= pagination.total_pages)}
                  className="flex-shrink-0 h-10 w-10 rounded-md bg-white border border-[#E5E7EB] shadow-sm flex items-center justify-center hover:bg-gray-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Next"
                >
                  <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                    <path d="M8 6L12 10L8 14" stroke="#4B5563" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </button>
              </form>

            </div>
          </div>

          {/* Table (own card, edge-to-edge content) */}
          <div className="bg-white rounded-none shadow-sm min-w-0 min-h-0 flex-1 flex flex-col overflow-hidden max-sm:bg-transparent max-sm:shadow-none max-sm:border max-sm:border-blue-100 max-sm:border-b-0">

            {/* ═══ MOBILE Table (CSS Grid — matches Client Percentage pattern) ═══ */}
            <div className="sm:hidden flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden">
              <div className="mobile-table-scroll report-table-scroll w-full min-h-0 flex-1 overflow-auto scrollbar-hide">
                <div className="relative" style={{ minWidth: 'max-content' }}>
                  {/* Grid Header */}
                  <div data-mobile-data-row="header"
                    className="grid bg-blue-500 text-white text-[10px] font-semibold font-outfit sticky top-0 z-20 shadow-[0_2px_4px_rgba(0,0,0,0.1)]"
                    style={{ gridTemplateColumns: '32px ' + orderedColumns.filter(c => visibleColumns[c.key]).map(c => c.key === 'login' ? '80px' : c.key === 'name' ? '90px' : c.key === 'actions' ? '92px' : '110px').join(' ') }}
                  >
                    <div className="h-[32px] flex items-center justify-center sticky left-0 z-30" style={{ backgroundColor: '#3B82F6' }}>
                      <input
                        type="checkbox"
                        checked={allSelected}
                        disabled={selectingAll}
                        ref={el => { if (el) el.indeterminate = someSelected }}
                        onChange={toggleAll}
                        className="w-3 h-3 rounded cursor-pointer"
                      />
                    </div>
                    {orderedColumns.filter(c => visibleColumns[c.key]).map(col => (
                      <div
                        key={col.key}
                        onClick={col.key !== 'actions' ? () => handleSort(col.key) : undefined}
                        className={`h-[32px] flex items-center justify-start px-1 ${col.key !== 'actions' ? 'cursor-pointer' : ''} select-none ${
                          isMobilePinned(col) ? 'sticky z-30' : ''
                        }`}
                        style={{
                          backgroundColor: '#3B82F6',
                          boxShadow: isMobilePinned(col) ? '2px 0 4px rgba(0,0,0,0.1)' : 'none',
                          ...(isMobilePinned(col) ? { left: `${mobilePinnedOffsets[col.key] || 32}px` } : {})
                        }}
                      >
                        <span className="truncate">{col.label}</span>
                        {sortBy === col.key && (
                          <span className="ml-1">{sortOrder === 'asc' ? '↑' : '↓'}</span>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* Grid Body */}
                  {loading ? (
                    <div className="space-y-0">
                      {[...Array(8)].map((_, idx) => (
                        <div data-mobile-data-row="body"
                          key={idx}
                          className="grid text-[10px] bg-transparent border-b border-[#E1E1E1]"
                          style={{ gridTemplateColumns: '32px ' + orderedColumns.filter(c => visibleColumns[c.key]).map(c => c.key === 'login' ? '80px' : c.key === 'name' ? '90px' : c.key === 'actions' ? '92px' : '110px').join(' ') }}
                        >
                          <div className="h-[38px] flex items-center justify-center sticky left-0 bg-white z-10" />
                          {orderedColumns.filter(c => visibleColumns[c.key]).map(col => (
                            <div
                              key={col.key}
                              className={`h-[38px] flex items-center px-2 ${isMobilePinned(col) ? 'sticky bg-white z-10' : ''}`}
                              style={{ boxShadow: isMobilePinned(col) ? '2px 0 4px rgba(0,0,0,0.05)' : 'none', ...(isMobilePinned(col) ? { left: `${mobilePinnedOffsets[col.key] || 32}px` } : {}) }}
                            >
                              <div className="h-3 rounded bg-gray-200 animate-pulse" style={{ width: '80%' }} />
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  ) : error ? (
                    <div className="text-center py-8 text-red-600 text-sm">{error}</div>
                  ) : rows.length === 0 ? (
                    <div className="text-center py-8 text-[#9CA3AF] text-sm">No bills found for this week</div>
                  ) : (
                    rows.map((r) => {
                      const isChecked = selected.has(r.Login)
                      return (
                        <div data-mobile-data-row="header"
                          key={r.Login}
                          className={`grid text-[10px] text-[#4B4B4B] font-outfit border-b border-[#E1E1E1] transition-colors ${isChecked ? 'bg-blue-50' : 'bg-transparent hover:bg-white/50'}`}
                          style={{ gridTemplateColumns: '32px ' + orderedColumns.filter(c => visibleColumns[c.key]).map(c => c.key === 'login' ? '80px' : c.key === 'name' ? '90px' : c.key === 'actions' ? '92px' : '110px').join(' ') }}
                        >
                          <div className="h-[38px] flex items-center justify-center sticky left-0 z-10" style={{ background: isChecked ? '#EFF6FF' : '#FFFFFF' }}>
                            <input
                              type="checkbox"
                              checked={isChecked}
                              disabled={Number(r.TotalNetAmount) === 0}
                              onChange={() => toggleOne(r.Login)}
                              className="w-3 h-3 rounded cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
                            />
                          </div>
                          {orderedColumns.filter(c => visibleColumns[c.key]).map(col => {
                            const stickyClass = isMobilePinned(col) ? 'sticky z-10' : ''
                            const stickyStyle = isMobilePinned(col) ? { boxShadow: '2px 0 4px rgba(0,0,0,0.05)', background: isChecked ? '#EFF6FF' : '#FFFFFF', left: `${mobilePinnedOffsets[col.key] || 32}px` } : {}
                            switch (col.key) {
                              case 'login':
                                return (
                                  <div
                                    key={col.key}
                                    role="button"
                                    tabIndex={0}
                                    onClick={() => setSelectedClient({ login: r.Login, name: r.Name, ...r })}
                                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedClient({ login: r.Login, name: r.Name, ...r }) } }}
                                    className={`h-[38px] flex items-center px-2 text-[#1A63BC] font-semibold cursor-pointer ${stickyClass}`}
                                    style={stickyStyle}
                                  >
                                    {r.Login}
                                  </div>
                                )
                              case 'name':
                                return <div key={col.key} className={`h-[38px] flex items-center px-2 truncate ${stickyClass}`} style={stickyStyle}>{r.Name || '-'}</div>
                              case 'brokerage':
                                return <div key={col.key} className="h-[38px] flex items-center px-2 tabular-nums">{fmtMoney(r.TotalBrokerage)}</div>
                              case 'gross':
                                return <div key={col.key} className={`h-[38px] flex items-center px-2 tabular-nums ${Number(r.TotalGrossAmount) < 0 ? 'text-red-600' : ''}`}>{fmtMoney(r.TotalGrossAmount)}</div>
                              case 'net':
                                return <div key={col.key} className={`h-[38px] flex items-center px-2 tabular-nums ${Number(r.TotalNetAmount) < 0 ? 'text-red-600' : ''}`}>{fmtMoney(r.TotalNetAmount)}</div>
                              case 'actions':
                                return (
                                  <div key={col.key} className="h-[38px] flex items-center px-1">
                                    {Number(r.TotalNetAmount) !== 0 ? (
                                      <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); downloadOne(r.Login) }}
                                        disabled={busyLogin === r.Login}
                                        className="inline-flex items-center gap-1 h-6 px-2 rounded-lg bg-[#2563EB] text-white text-[10px] font-semibold shadow-[0_2px_6px_rgba(37,99,235,0.3)] active:bg-blue-700 disabled:opacity-50"
                                      >
                                        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1M12 12V4m0 8l-3-3m3 3l3-3" />
                                        </svg>
                                        {busyLogin === r.Login ? '…' : 'Download'}
                                      </button>
                                    ) : (
                                      <span className="text-[9px] text-gray-400">—</span>
                                    )}
                                  </div>
                                )
                              default:
                                return <div key={col.key} className="h-[38px] flex items-center px-2">-</div>
                            }
                          })}
                        </div>
                      )
                    })
                  )}
                  <div aria-hidden="true" className="mobile-table-end" />
                </div>
              </div>

              {/* Mobile Footer: only when rows are selected (an empty strip would add a second line above the nav) */}
              {selected.size > 0 && (
                <div className="flex items-center justify-end px-3 py-2 border-t border-blue-100 bg-transparent">
                  <div className="text-[10px] text-blue-700 font-medium">{selected.size} selected</div>
                </div>
              )}
            </div>

            {/* ═══ DESKTOP Table (original <table> — hidden on mobile) ═══ */}
            <div className="hidden sm:flex sm:flex-1 sm:flex-col sm:overflow-hidden">
            {/* Table */}
            <div className="flex-1 overflow-auto">
              <table className="min-w-full text-[10px] sm:text-sm" style={{ borderCollapse: 'collapse', borderSpacing: 0 }}>
                <colgroup>
                  <col style={{ width: '40px', minWidth: '40px' }} />
                </colgroup>
                <thead className="bg-blue-500 sm:bg-blue-600 text-white sticky top-0 z-20">
                  <tr>
                    <th
                      className="p-0 text-left border-r border-blue-400/60 sm:border-blue-500/60 sticky left-0 z-30 bg-blue-500 sm:bg-blue-600"
                      style={{ width: '40px', minWidth: '40px', maxWidth: '40px', boxShadow: '2px 0 0 0 rgb(59 130 246)' }}
                    >
                      <div style={{ width: '40px', minWidth: '40px' }} className="flex items-center justify-center py-1 sm:py-3">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          disabled={selectingAll}
                          ref={el => { if (el) el.indeterminate = someSelected }}
                          onChange={toggleAll}
                          className="w-4 h-4 accent-white cursor-pointer"
                        />
                      </div>
                    </th>
                    {orderedColumns.map(c => {
                      if (!visibleColumns[c.key]) return null
                      const sortable = c.key !== 'actions'
                      const resizeStyle = getHeaderStyle(c.key)
                      const headerCell = (
                        <th
                          key={c.key}
                          ref={setHeaderRef(c.key)}
                          onClick={sortable ? () => handleSort(c.key) : undefined}
                          style={resizeStyle}
                          className={`px-2 sm:px-3 py-1 sm:py-3 text-left font-semibold sm:uppercase text-[10px] sm:text-xs sm:tracking-wide ${sortable ? 'cursor-pointer' : ''} select-none whitespace-nowrap border-r border-blue-400/60 sm:border-blue-500/60 ${c.key === 'actions' ? 'w-32' : ''}`}
                        >
                          {c.label}
                          {sortable && <SortIcon active={sortBy === c.key} order={sortBy === c.key ? sortOrder : 'asc'} />}
                          <span className="hidden sm:block">
                            <ColumnResizeHandle columnKey={c.key} onResizeStart={handleResizeStart} />
                          </span>
                        </th>
                      )
                      return <Fragment key={c.key}>{applyPin(headerCell, c.key, true)}</Fragment>
                    })}
                  </tr>
                </thead>
                <tbody>
                  {loading && (
                    Array.from({ length: 8 }).map((_, i) => {
                      const rowBg = i % 2 === 0 ? 'bg-white' : 'bg-gray-50'
                      return (
                      <tr key={`bills-skeleton-${i}`} className={`group ${rowBg} border-b border-[#E1E1E1] sm:border-b-0`}>
                        <td
                          className={`p-0 border-r border-[#E1E1E1] sticky left-0 ${rowBg}`}
                          style={{ zIndex: 15, width: '40px', minWidth: '40px', maxWidth: '40px', boxShadow: '2px 0 0 0 white' }}
                        >
                          <div style={{ width: '40px', minWidth: '40px' }} className="flex items-center justify-center py-2">
                            <div className="h-3 w-3 bg-gray-200 rounded animate-pulse" />
                          </div>
                        </td>
                        {orderedColumns.map(c => {
                          if (!visibleColumns[c.key]) return null
                          const cell = (
                            <td key={c.key} className="px-2 sm:px-3 py-2 border-r border-[#E1E1E1]">
                              <div className="h-2.5 w-20 bg-gray-200 rounded animate-pulse" />
                            </td>
                          )
                          return <Fragment key={c.key}>{applyPin(cell, c.key, false)}</Fragment>
                        })}
                      </tr>
                      )
                    })
                  )}
                  {!loading && error && (
                    <tr>
                      <td colSpan={Object.values(visibleColumns).filter(Boolean).length + 1} className="px-3 py-8 text-center text-red-600">{error}</td>
                    </tr>
                  )}
                  {!loading && !error && rows.length === 0 && (
                    <tr>
                      <td colSpan={Object.values(visibleColumns).filter(Boolean).length + 1} className="px-3 py-8 text-center text-gray-500">No bills found for this week</td>
                    </tr>
                  )}
                  {!loading && !error && rows.map((r) => {
                    const isChecked = selected.has(r.Login)
                    return (
                      <tr key={r.Login} className={`group bg-white hover:bg-[#F8FAFC] border-b border-[#E1E1E1] sm:border-b-0`}>
                        <td
                          className="p-0 border-r border-[#E1E1E1] sticky left-0 bg-white group-hover:bg-[#F8FAFC]"
                          style={{ zIndex: 15, width: '40px', minWidth: '40px', maxWidth: '40px', boxShadow: '2px 0 0 0 white' }}
                        >
                          <div style={{ width: '40px', minWidth: '40px' }} className="flex items-center justify-center py-2">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              disabled={Number(r.TotalNetAmount) === 0}
                              onChange={() => toggleOne(r.Login)}
                              title={Number(r.TotalNetAmount) === 0 ? 'Net Amount is 0 — nothing to download' : ''}
                              className="w-3 h-3 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
                            />
                          </div>
                        </td>
                        {orderedColumns.map(c => {
                          if (!visibleColumns[c.key]) return null
                          let cell = null
                          switch (c.key) {
                            case 'login': cell = (
                              <td
                                className="px-2 sm:px-3 py-2 font-medium text-blue-600 hover:text-blue-700 hover:underline cursor-pointer whitespace-nowrap border-r-2 border-gray-300"
                                onClick={(e) => { e.stopPropagation(); setSelectedClient({ login: r.Login, name: r.Name, ...r }) }}
                                title="Click to view client details"
                              >{r.Login}</td>
                            ); break
                            case 'name': cell = (
                              <td className="px-2 sm:px-3 py-2 text-[#4B4B4B] whitespace-nowrap border-r border-[#E1E1E1]">{r.Name}</td>
                            ); break
                            case 'brokerage': cell = (
                              <td className="px-2 sm:px-3 py-2 text-[#4B4B4B] text-left tabular-nums whitespace-nowrap border-r border-[#E1E1E1]">{fmtMoney(r.TotalBrokerage)}</td>
                            ); break
                            case 'gross': cell = (
                              <td className={`px-2 sm:px-3 py-2 text-left tabular-nums whitespace-nowrap border-r border-[#E1E1E1] ${Number(r.TotalGrossAmount) < 0 ? 'text-red-600' : 'text-[#4B4B4B]'}`}>{fmtMoney(r.TotalGrossAmount)}</td>
                            ); break
                            case 'net': cell = (
                              <td className={`px-2 sm:px-3 py-2 text-left tabular-nums whitespace-nowrap border-r border-[#E1E1E1] ${Number(r.TotalNetAmount) < 0 ? 'text-red-600' : 'text-[#4B4B4B]'}`}>{fmtMoney(r.TotalNetAmount)}</td>
                            ); break
                            case 'actions': cell = (
                              <td className="px-3 py-2">
                                {Number(r.TotalNetAmount) !== 0 ? (
                                  <button
                                    type="button"
                                    onClick={(e) => { e.stopPropagation(); downloadOne(r.Login) }}
                                    disabled={busyLogin === r.Login}
                                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md disabled:opacity-50 disabled:cursor-not-allowed"
                                    title="Download bill"
                                  >
                                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1M12 12V4m0 8l-3-3m3 3l3-3" />
                                    </svg>
                                    {busyLogin === r.Login ? '…' : 'Download'}
                                  </button>
                                ) : (
                                  <span className="text-xs text-gray-400">—</span>
                                )}
                              </td>
                            ); break
                            default: cell = null
                          }
                          return <Fragment key={c.key}>{applyPin(cell, c.key, false)}</Fragment>
                        })}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between px-4 py-2 border-t border-gray-100 bg-white">
              <div className="text-xs text-gray-600">
                {pagination.total > 0
                  ? `Showing page ${pagination.page} of ${pagination.total_pages} — ${pagination.total} total`
                  : '—'}
              </div>
              {selected.size > 0 && (
                <div className="text-xs text-blue-700 font-medium">{selected.size} selected</div>
              )}
            </div>
            </div>
          </div>
        </div>
        {/* Bottom Navigation (mobile only) */}
        <div className="sm:hidden -mx-3 -mb-3">
          <MobileBottomNav onMore={() => setSidebarOpen(true)} />
        </div>
      </main>

      {/* Mobile Sidebar Drawer (same pattern as other mobile modules) */}
      {/* Shared mobile navigation drawer — one menu for every module (components/Sidebar.jsx) */}
      {isMobile && <Sidebar isOpen={sidebarOpen} onClose={closeMobileSidebar} mobileOnly />}

      {/* Group Modal */}
      <GroupModal
        isOpen={showGroupModal}
        onClose={() => { setShowGroupModal(false); setEditingGroup(null) }}
        availableItems={rows}
        loginField="Login"
        displayField="Name"
        secondaryField="Login"
        editGroup={editingGroup}
      />

      {/* Client Details Modal */}
      {selectedClient && (
        isMobile ? (
          <ClientDetailsMobileModal
            client={selectedClient}
            onClose={() => setSelectedClient(null)}
            allPositionsCache={[]}
            allOrdersCache={[]}
          />
        ) : (
          <ClientPositionsModal
            client={selectedClient}
            onClose={() => setSelectedClient(null)}
            onClientUpdate={() => {}}
            allPositionsCache={[]}
            allOrdersCache={[]}
            onCacheUpdate={() => {}}
          />
        )
      )}

      {/* Customize View (mobile bottom-sheet) */}
      <CustomizeViewModal
        isOpen={isCustomizeOpen}
        onClose={() => setIsCustomizeOpen(false)}
        onGroupsClick={() => { setIsCustomizeOpen(false); setIsLoginGroupsOpen(true) }}
        onReset={() => { setActiveGroupFilter('bills', null) }}
        onApply={() => { setIsCustomizeOpen(false) }}
        hasPendingChanges={false}
      />

      {/* Login Groups picker */}
      <LoginGroupsModal
        isOpen={isLoginGroupsOpen}
        onClose={() => setIsLoginGroupsOpen(false)}
        groups={groups.map(g => ({
          ...g,
          loginCount: g.range ? (g.range.to - g.range.from + 1) : g.loginIds.length
        }))}
        activeGroupName={getActiveGroupFilter('bills')}
        onSelectGroup={(group) => {
          setActiveGroupFilter('bills', group ? group.name : null)
          setIsLoginGroupsOpen(false)
        }}
        onCreateGroup={() => {
          setIsLoginGroupsOpen(false)
          setEditingLoginGroup(null)
          setIsLoginGroupModalOpen(true)
        }}
        onEditGroup={(group) => {
          setIsLoginGroupsOpen(false)
          setEditingLoginGroup(group)
          setIsLoginGroupModalOpen(true)
        }}
        onDeleteGroup={(group) => {
          if (window.confirm(`Delete group "${group.name}"?`)) {
            deleteGroup(group.name)
          }
        }}
      />

      {/* Create / Edit Login Group */}
      <LoginGroupModal
        isOpen={isLoginGroupModalOpen}
        onClose={() => { setIsLoginGroupModalOpen(false); setEditingLoginGroup(null) }}
        onSave={() => { setIsLoginGroupModalOpen(false); setEditingLoginGroup(null); setIsLoginGroupsOpen(true) }}
        onBack={() => { setIsLoginGroupModalOpen(false); setIsLoginGroupsOpen(true) }}
        editGroup={editingLoginGroup}
      />

      {/* Mobile Column Selector Modal — show/hide + pin + drag reorder (same saved settings as desktop) */}
      {showColumnChooser && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end sm:hidden" onClick={() => setShowColumnChooser(false)}>
          {/* Scoped restyle of the shared ColumnChooserList to match the mobile theme */}
          <style>{`
            .c2-col-chooser > div > div { border-color: #D5DEEA !important; }
            .c2-col-chooser input[type="text"] { background: transparent !important; border-color: #D5DEEA !important; border-radius: 12px !important; height: 40px; font-size: 13px !important; }
            .c2-col-chooser input[type="checkbox"] { width: 16px !important; height: 16px !important; accent-color: #2563EB; border-radius: 4px; }
            .c2-col-chooser .overscroll-contain > [data-col-key] { padding-top: 10px; padding-bottom: 10px; margin-left: 12px; margin-right: 12px; border-radius: 0; border-bottom: 1px solid rgba(213, 222, 234, 0.6); }
            .c2-col-chooser .overscroll-contain > [data-col-key] label span { font-size: 13px !important; color: #1F2937 !important; }
          `}</style>
          <div
            className="bg-white w-full rounded-t-[28px] flex flex-col overflow-hidden shadow-[0_-8px_30px_rgba(15,23,42,0.12)]"
            style={{ maxHeight: '85dvh' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="pt-2.5 flex justify-center flex-shrink-0"><span className="w-10 h-1 rounded-full bg-[#CBD5E1]" /></div>
            <div className="px-5 pt-3 pb-3 border-b border-[#D5DEEA] flex items-center justify-between gap-3 flex-shrink-0">
              <div className="min-w-0">
                <h3 className="text-[18px] leading-6 font-extrabold tracking-tight text-[#0F172A] truncate">Columns</h3>
                <p className="text-[12px] text-[#64748B] truncate">Show, hide, pin & reorder columns</p>
              </div>
              <button onClick={() => setShowColumnChooser(false)} aria-label="Close" className="w-10 h-10 flex-shrink-0 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                  <path d="M18 6L6 18M6 6l12 12" stroke="#0F172A" strokeWidth="2" strokeLinecap="round"/>
                </svg>
              </button>
            </div>

            <div className="c2-col-chooser flex-1 min-h-0 flex flex-col">
              <ColumnChooserList
                columns={ALL_BILL_COLUMNS.map(({ key, label }) => ({ key, label }))}
                visibleColumns={visibleColumns}
                onToggle={toggleColumn}
                columnOrder={columnOrder}
                onReorder={setColumnOrder}
                onResetOrder={resetColumnOrder}
                accent="blue"
                title={null}
                pinnedColumns={pinnedColumns}
                onPinToggle={togglePinColumn}
                reorderMode="touch"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default BillsPage
