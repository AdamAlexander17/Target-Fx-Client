import Sidebar from './Sidebar'
import BrokerCreditSummary from './BrokerCreditSummary'
import MobileBottomNav from './MobileBottomNav'
import { withExportLoading } from '../utils/exportLoading'
import { parseAccountTypePreferences } from '../utils/accountType'
import React, { useMemo, useState, useRef, useEffect, useCallback } from 'react'
import { AskAiIcon, ReportsIcon, ReportSubIcon, TutorialIcon, BrokerageCalcIcon } from './ReportIcons'
import FilterModal from './FilterModal'
import CustomizeViewModal from './CustomizeViewModal'
import GroupModal from './GroupModal'
import LoginGroupsModal from './LoginGroupsModal'
import LoginGroupModal from './LoginGroupModal'
import ClientDetailsMobileModal from './ClientDetailsMobileModal'
import ColumnChooserList from './ColumnChooserList'
import ColumnFilterTrigger from './ColumnFilterTrigger'
import ColumnFilterMenu from './ColumnFilterMenu'
import useColumnFilters from '../hooks/useColumnFilters'
import { columnFiltersForRequest, matchesColumnFilter, rowFieldValue, sortRowsByColumn } from '../utils/columnFilters'
import { useGroups } from '../contexts/groupContextStore'
import { useData } from '../contexts/dataContextStore'
import { brokerAPI } from '../services/api'
import { formatTime } from '../utils/dateFormatter'
import useLastKnownTotalPages from '../hooks/useLastKnownTotalPages'

const formatNum = (n) => {
  const v = Number(n || 0)
  if (!isFinite(v)) return '0.00'
  return v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

const formatCompactIndian = (v) => {
  const n = Number(v)
  if (!isFinite(n)) return '0.00'
  const abs = Math.abs(n)
  const sign = n < 0 ? '-' : ''
  if (abs >= 1e7) return sign + (abs / 1e7).toFixed(2) + 'Cr'
  if (abs >= 1e5) return sign + (abs / 1e5).toFixed(2) + 'L'
  if (abs >= 1e3) return sign + (abs / 1e3).toFixed(2) + 'K'
  return sign + abs.toFixed(2)
}

// Match Client2Page's API fields and types, not formatted cell strings (K/L/Cr,
// date labels, or the percentage display variants).
const CLIENT2_NUMBER_COLUMNS = new Set([
  'login', 'pnl', 'profit', 'equity', 'balance', 'credit', 'margin',
  'marginFree', 'marginLevel', 'leverage', 'applied_percentage', 'storage'
])
const CLIENT2_DATE_COLUMNS = new Set(['registration', 'lastAccess', 'accountLastUpdate', 'userLastUpdate'])
const getColumnFilterKind = key => CLIENT2_DATE_COLUMNS.has(key) ? 'date' : CLIENT2_NUMBER_COLUMNS.has(key) ? 'number' : 'text'

const buildClient2ColumnFilters = filters => {
  // The shared menu calls this condition doesNotContain; the serializer uses
  // notContains. Normalize here without changing shared files or menu state.
  const normalized = Object.fromEntries(Object.entries(filters).map(([key, filter]) => [
    key, filter.type === 'doesNotContain' ? { ...filter, type: 'notContains' } : filter
  ]))
  const requests = columnFiltersForRequest(normalized)
    .filter(filter => !['tradingEnabled', 'accountEnabled', 'applied_percentage_is_custom'].includes(filter.field))
    .map(filter => ({
      ...filter,
      // Client2's desktop search uses these inclusive comparison aliases.
      operator: filter.operator === 'greater_than_or_equal' ? 'greater_than_equal'
        : filter.operator === 'less_than_or_equal' ? 'less_than_equal' : filter.operator,
      value: String(filter.value)
    }))

  // Evaluate conditions against the labels users actually see, then send the
  // matching underlying boolean values to the server (never filter one page).
  for (const field of ['tradingEnabled', 'accountEnabled', 'applied_percentage_is_custom']) {
    const filter = normalized[`${field}_custom`]
    if (!filter) continue
    const enabledLabels = field === 'applied_percentage_is_custom' ? ['true'] : ['Enabled', 'true']
    const disabledLabels = field === 'applied_percentage_is_custom' ? ['false'] : ['Disabled', 'false']
    const labels = /^(true|false|1|0)$/i.test(String(filter.value1).trim())
      ? ['true', 'false'] : [enabledLabels[0], disabledLabels[0]]
    const condition = /^(1|0)$/.test(String(filter.value1).trim())
      ? { ...filter, value1: String(filter.value1).trim() === '1' ? 'true' : 'false' } : filter
    const values = labels.flatMap((label, index) => matchesColumnFilter(label, condition) ? [index === 0 ? 'true' : 'false'] : [])
    if (values.length) requests.push({ field, operator: 'in', value: values })
    else requests.push({ field, operator: 'equal', value: 'true' }, { field, operator: 'equal', value: 'false' })
  }
  return requests
}

const CLIENT2_BOOLEAN_COLUMNS = new Set(['tradingEnabled', 'accountEnabled', 'applied_percentage_is_custom'])
const CLIENT2_RAW_ALIASES = {
  name: ['fullName', 'clientName', 'email'], phone: ['phoneNo', 'phone_number'],
  profit: ['floating', 'floatingProfit'], marginFree: ['freeMargin'], storage: ['swap'],
  registration: ['registrationTime', 'registrationStr'], lastAccess: ['lastAccessTime', 'lastAccessStr'],
  accountLastUpdate: ['accountLastUpdateTime', 'accountLastUpdateStr'],
  userLastUpdate: ['userLastUpdateTime', 'userLastUpdateStr']
}
const client2RawValue = (row, key) => {
  const raw = rowFieldValue(row, key, CLIENT2_RAW_ALIASES[key] || [])
  if (CLIENT2_BOOLEAN_COLUMNS.has(key)) {
    const value = String(raw).trim().toLowerCase()
    return ['true', '1', 'enabled'].includes(value) ? 'true'
      : ['false', '0', 'disabled'].includes(value) ? 'false' : ''
  }
  if (!CLIENT2_DATE_COLUMNS.has(key) || raw === '') return raw
  const number = Number(raw)
  if (Number.isFinite(number)) return number >= 1e10 ? number / 1000 : number
  // API strings encode server wall time, just like the epoch sent by the menu.
  const text = String(raw).trim().replace(/^(\d{4})[./](\d{2})[./](\d{2})/, '$1-$2-$3')
    .replace(/^(\d{2})[./](\d{2})[./](\d{4})/, '$3-$2-$1').replace(' ', 'T')
    .replace(/(?:Z|[+-]\d{2}:?\d{2})$/, '')
  const parsed = Date.parse(text + (text.includes('T') ? 'Z' : 'T00:00:00Z'))
  return Number.isFinite(parsed) ? parsed / 1000 : ''
}
const client2FilterRows = (rows, filters) => {
  const booleanRequests = buildClient2ColumnFilters(filters).filter(filter => CLIENT2_BOOLEAN_COLUMNS.has(filter.field))
  return rows.filter(row => row != null && client2RawValue(row, 'login') !== ''
    && Object.entries(filters).every(([key, filter]) => {
      const column = key.replace(/_custom$/, '')
      if (CLIENT2_BOOLEAN_COLUMNS.has(column)) return true
      const value = client2RawValue(row, column)
      if (value === '' && getColumnFilterKind(column) !== 'text') return false
      const condition = { ...filter, type: filter.type === 'doesNotContain' ? 'notContains' : filter.type }
      const textEquality = getColumnFilterKind(column) === 'text' && ['equal', 'notEqual'].includes(condition.type)
      return matchesColumnFilter(textEquality ? `text:${String(value).trim().toLowerCase()}` : value,
        textEquality ? { ...condition, value1: `text:${String(condition.value1).trim().toLowerCase()}` } : condition)
    }) && booleanRequests.every(filter => filter.operator === 'in'
      ? filter.value.includes(client2RawValue(row, filter.field)) : client2RawValue(row, filter.field) === filter.value))
}
const client2SortValue = (row, key) => getColumnFilterKind(key) === 'text'
  ? `text:${client2RawValue(row, key)}` : client2RawValue(row, key)

// Column-filter queries collect every candidate page before validating locally.
// Never publish a partial collection if pagination is broken or superseded.
const fetchClient2Results = async (searchClients, params, filters, signal, isCurrent) => {
  const collectAll = Object.keys(filters).length > 0
  const rows = []
  const seen = new Set()
  let page = collectAll ? 1 : params.page
  while (isCurrent() && !signal.aborted) {
    // Client2Page's paged export already uses 1000. Leave visible pages alone.
    const response = await searchClients({ ...params, page, limit: collectAll ? 500 : params.limit }, { signal, timeout: 15000 })
    if (!isCurrent() || signal.aborted) return null
    const data = response?.data?.data ?? response?.data ?? response
    if (!Array.isArray(data?.clients) || data.clients.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
      throw new Error('Invalid Client2 response')
    }
    if (!collectAll) return data
    const rawTotal = data.total ?? data.totalClients
    const total = rawTotal == null ? null : Number(rawTotal)
    const validTotal = Number.isFinite(total) && total >= 0 ? total : null
    const pages = data.pages == null ? null : Number(data.pages)
    let added = 0
    for (const row of data.clients) {
      const id = client2RawValue(row, 'login')
      const key = id === '' ? JSON.stringify(row) : String(id)
      if (!seen.has(key)) { seen.add(key); rows.push(row); added++ }
    }
    if (data.clients.length && !added) throw new Error('Client2 pagination did not advance')
    if (!data.clients.length || (validTotal > 0 && rows.length >= validTotal)
      || (Number.isFinite(pages) && pages > 0 && page >= pages)
      || (validTotal === null && pages === null && data.clients.length < params.limit)) {
      return { clients: client2FilterRows(rows, filters) }
    }
    page++
  }
  return null
}

export default function Client2Module() {
  const { positions: cachedPositions, orders } = useData()
  const { groups, deleteGroup, getActiveGroupFilter, setActiveGroupFilter } = useGroups()
  const [currentPage, setCurrentPage] = useState(1)
  const [currencyMode, setCurrencyMode] = useState(() => { try { return localStorage.getItem('client2CurrencyMode') || 'Combined' } catch { return 'Combined' } })
  const [showCurrencyDropdown, setShowCurrencyDropdown] = useState(false)
  const currencyDropdownRef = useRef(null)
  const [isSidebarOpen, setIsSidebarOpen] = useState(false)
  const [numericMode, setNumericMode] = useState(() => { try { const s = localStorage.getItem('globalDisplayMode'); return s === 'full' ? 'full' : 'compact' } catch { return 'compact' } })
  const [isCustomizeOpen, setIsCustomizeOpen] = useState(false)
  const [showPercent, setShowPercent] = useState(false)
  const [isFilterOpen, setIsFilterOpen] = useState(false)
  const [isGroupOpen, setIsGroupOpen] = useState(false)
  const [isLoginGroupsOpen, setIsLoginGroupsOpen] = useState(false)
  const [isLoginGroupModalOpen, setIsLoginGroupModalOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState(null)
  const [selectedClient, setSelectedClient] = useState(null)
  // Ref so interval refresh can skip while the client detail modal is open
  const selectedClientRef = useRef(null)
  useEffect(() => { selectedClientRef.current = selectedClient }, [selectedClient])
  const [isColumnDropdownOpen, setIsColumnDropdownOpen] = useState(false)
  const [isColumnSelectorOpen, setIsColumnSelectorOpen] = useState(false)
  const columnDropdownRef = useRef(null)
  const columnSelectorButtonRef = useRef(null)
  const abortControllerRef = useRef(null)
  const requestIdRef = useRef(0)
  const isFetchingRef = useRef(false)
  const [filters, setFilters] = useState({ hasFloating: false, hasCredit: false, noDeposit: false, hasPnl: false })
  const [hasPendingFilterChanges, setHasPendingFilterChanges] = useState(false)
  const [hasPendingGroupChanges, setHasPendingGroupChanges] = useState(false)
  const [pendingFilterDraft, setPendingFilterDraft] = useState(null)
  const [, setPendingGroupDraft] = useState(null)
  const itemsPerPage = 15
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearchInput, setDebouncedSearchInput] = useState('')
  const [showViewAllModal, setShowViewAllModal] = useState(false)
  // Persistent card order for mobile face cards
  const [cardOrder, setCardOrder] = useState([])
  const CARD_ORDER_KEY = 'client2-module-order'
  // Sorting state
  const [sortColumn, setSortColumn] = useState(null)
  const [sortDirection, setSortDirection] = useState('asc')
  const [dragStartLabel, setDragStartLabel] = useState(null)
  const columnFilters = useColumnFilters()
  const columnFilterRefs = useRef({})
  const apiColumnFilters = useMemo(() => buildClient2ColumnFilters(columnFilters.filters), [columnFilters.filters])
  const hasColumnFilters = Object.keys(columnFilters.filters).length > 0
  const requestPage = hasColumnFilters ? 1 : currentPage
  const activeGroupName = getActiveGroupFilter('client2')
  const clientResultKey = JSON.stringify([columnFilters.filters, filters, debouncedSearchInput,
    activeGroupName, groups, sortColumn, sortDirection, showPercent, currencyMode, hasColumnFilters ? null : currentPage])
  const latestResultKeyRef = useRef(clientResultKey)
  latestResultKeyRef.current = clientResultKey
  const [serverResultKey, setServerResultKey] = useState(null)
  const hasCurrentClients = serverResultKey === clientResultKey

  const applyColumnFilter = (key, filter) => {
    setCurrentPage(1)
    columnFilters.setFilter(key, filter)
  }
  const clearColumnFilter = key => {
    setCurrentPage(1)
    columnFilters.clearFilter(key)
  }


  const [touchStartX, setTouchStartX] = useState(null)
  const [touchStartY, setTouchStartY] = useState(null)

  const [touchHoverLabel, setTouchHoverLabel] = useState(null)
  const scrollContainerRef = useRef(null)


  // Function to swap card order
  const swapOrder = (fromLabel, toLabel) => {
    if (fromLabel === toLabel) return

    const fromIndex = cardOrder.findIndex(label => label === fromLabel)
    const toIndex = cardOrder.findIndex(label => label === toLabel)

    if (fromIndex !== -1 && toIndex !== -1) {
      const newOrder = [...cardOrder]
      const [moved] = newOrder.splice(fromIndex, 1)
      newOrder.splice(toIndex, 0, moved)
      setCardOrder(newOrder)
      try {
        localStorage.setItem(CARD_ORDER_KEY, JSON.stringify(newOrder)) 
        console.log('Card order swapped:', fromLabel, '->', toLabel, newOrder)
      } catch (e) {
        console.error('Failed to save card order:', e)
      }
    }
  }

  // Clear all filters on component mount (when navigating to this module)
  useEffect(() => {
    setFilters({ hasFloating: false, hasCredit: false, noDeposit: false, hasPnl: false })
    setActiveGroupFilter('client2', null)
    setSearchInput('')
    setDebouncedSearchInput('')
  }, [])

  // Sync numericMode with global display mode events
  useEffect(() => {
    const onChange = (e) => {
      const v = (e && e.detail) || localStorage.getItem('globalDisplayMode')
      if (v === 'full' || v === 'compact') setNumericMode(v)
    }
    window.addEventListener('globalDisplayModeChanged', onChange)
    window.addEventListener('storage', onChange)
    return () => {
      window.removeEventListener('globalDisplayModeChanged', onChange)
      window.removeEventListener('storage', onChange)
    }
  }, [])

  // Close currency dropdown on outside click
  useEffect(() => {
    const handleOutside = (e) => {
      if (currencyDropdownRef.current && !currencyDropdownRef.current.contains(e.target)) {
        setShowCurrencyDropdown(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [])

  const fmtMoney = (v) => {
    const n = Number(v)
    if (!isFinite(n)) return '0.00'
    if (numericMode === 'compact') return formatCompactIndian(n)
    return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  }

  // Debounce search input to prevent API collision during typing
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchInput(searchInput)
    }, 300) // 300ms debounce delay
    return () => clearTimeout(timer)
  }, [searchInput])

  // Listen for global request to open Customize View from child modals
  useEffect(() => {
    const handler = () => {
      // Close any open child modals first
      setIsFilterOpen(false)
      setIsLoginGroupsOpen(false)
      setIsLoginGroupModalOpen(false)
      // Open Customize menu
      setIsCustomizeOpen(true)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('openCustomizeView', handler)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('openCustomizeView', handler)
      }
    }
  }, [])

  // API data state (restored)
  const [clients, setClients] = useState([])
  const [totals, setTotals] = useState({})

  const [totalClients, setTotalClients] = useState(0)
  const [serverPages, setServerPages] = useState(null)
  const [lastUpdateTime, setLastUpdateTime] = useState(Date.now())
  const [isLoading, setIsLoading] = useState(true)
  // Visible columns state (mirrors desktop's 34-column list)
  const [visibleColumns, setVisibleColumns] = useState(() => {
    const defaults = {
    login: true,
    name: false,
    equity: true,
    profit: true,
    pnl: true,
    lastName: false,
    middleName: false,
    email: false,
    phone: false,
    group: false,
    liquidateType: false,
    country: false,
    city: false,
    address: false,
    status: false,
    leadSource: false,
    leadCampaign: false,
    balance: false,
    credit: false,
    margin: false,
    marginFree: false,
    marginLevel: false,
    leverage: false,
    currency: false,
    comment: false,
    registration: false,
    lastAccess: false,
    accountLastUpdate: false,
    userLastUpdate: false,
    applied_percentage: false,
    applied_percentage_is_custom: false,
    storage: false,
    tradingEnabled: false,
    accountEnabled: false
    }
    // Restore the user's saved column selection (merged over defaults so newly added columns still appear)
    try {
      const saved = parseAccountTypePreferences(localStorage.getItem('client2MobileVisibleColumns'))
      if (saved && typeof saved === 'object') return { ...defaults, ...saved }
    } catch { /* Retain the fallback when this operation is unavailable. */ }
    return defaults
  })

  // Persist column selection so it survives page refresh / re-login
  useEffect(() => {
    try { localStorage.setItem('client2MobileVisibleColumns', JSON.stringify(visibleColumns)) } catch { /* Retain the fallback when this operation is unavailable. */ }
  }, [visibleColumns])

  // Column order (persisted) — shared keys with desktop so both views stay in sync
  const [columnOrder, setColumnOrder] = useState(() => {
    try {
      const saved = parseAccountTypePreferences(localStorage.getItem('client2ColumnOrder'))
      if (Array.isArray(saved)) return saved
    } catch { /* Retain the fallback when this operation is unavailable. */ }
    return null
  })
  useEffect(() => {
    try { if (columnOrder) localStorage.setItem('client2ColumnOrder', JSON.stringify(columnOrder)) } catch { /* Retain the fallback when this operation is unavailable. */ }
  }, [columnOrder])
  const resetColumnOrder = () => {
    setColumnOrder(null)
    try { localStorage.removeItem('client2ColumnOrder') } catch { /* Retain the fallback when this operation is unavailable. */ }
  }

  // Pinned (frozen) columns — persisted, default keeps Login frozen like desktop
  const [pinnedColumns, setPinnedColumns] = useState(() => {
    try {
      const saved = parseAccountTypePreferences(localStorage.getItem('client2PinnedColumns'))
      return Array.isArray(saved) ? saved : ['login']
    } catch { return ['login'] }
  })
  useEffect(() => {
    try { localStorage.setItem('client2PinnedColumns', JSON.stringify(pinnedColumns)) } catch { /* Retain the fallback when this operation is unavailable. */ }
  }, [pinnedColumns])
  const togglePinColumn = (key) =>
    setPinnedColumns(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])

  // Fetch clients data via API
  const fetchClients = useCallback(async (overridePercent = null, isInitialLoad = false) => {
    // Skip periodic refresh if a fetch is already in-flight
    if (!isInitialLoad && isFetchingRef.current) return
    // Generate unique request ID to track this specific request
    const currentRequestId = ++requestIdRef.current

    try {
      // Only show loading on initial load, not on periodic refreshes
      if (isInitialLoad) {
        setIsLoading(true)
      }
      isFetchingRef.current = true
      const usePercent = overridePercent !== null ? overridePercent : showPercent

      // The API narrows candidates; active column conditions are also checked locally.
      const payload = {
        page: requestPage,
        limit: itemsPerPage,
        percentage: usePercent,
        currency: currencyMode
      }

      // Add filters to payload (server-side filtering like desktop)
      const apiFilters = [...apiColumnFilters]
      if (filters.hasFloating) {
        apiFilters.push({ field: 'profit', operator: 'not_equal', value: '0' })
      }
      if (filters.hasCredit) {
        apiFilters.push({ field: 'credit', operator: 'greater_than', value: '0' })
      }
      if (filters.noDeposit) {
        apiFilters.push({ field: 'lifetimeDeposit', operator: 'equal', value: '0' })
      }
      if (filters.hasPnl) {
        // Has P&L: use pnl column value, not weekly bucket.
        apiFilters.push({ field: 'pnl', operator: 'not_equal', value: '0' })
      }
      if (apiFilters.length > 0) {
        payload.filters = apiFilters
      }

      // Add search query to payload for server-side filtering (like desktop)
      if (debouncedSearchInput && debouncedSearchInput.trim()) {
        payload.search = debouncedSearchInput.trim()
      }

      // Add group filter to payload if active
      const activeGroupName = getActiveGroupFilter('client2')
      let groupAccountsSet = null
      if (activeGroupName && groups && groups.length > 0) {
        const activeGroup = groups.find(g => g.name === activeGroupName)
        if (activeGroup) {
          console.log('[Client2] Group filter active:', activeGroupName, activeGroup)
          if (activeGroup.range) {
            // Range-based group
            payload.accountRangeMin = activeGroup.range.from
            payload.accountRangeMax = activeGroup.range.to
            console.log('[Client2] Applied range filter:', payload.accountRangeMin, '-', payload.accountRangeMax)
          } else if (activeGroup.loginIds && activeGroup.loginIds.length > 0) {
            // Manual selection group - store accounts for potential IB intersection
            groupAccountsSet = new Set(activeGroup.loginIds.map(id => String(id)))
            payload.mt5Accounts = Array.from(groupAccountsSet)
            console.log('[Client2] Applied manual group filter:', payload.mt5Accounts.length, 'accounts')
          }
        }
      }

      // Add sorting parameters to payload for server-side sorting
      if (sortColumn) {
        payload.sortBy = sortColumn
        payload.sortOrder = sortDirection
      }

      // Cancel previous pending request to prevent API collision
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
      abortControllerRef.current = new AbortController()

      const signal = abortControllerRef.current.signal
      const isCurrent = () => currentRequestId === requestIdRef.current && latestResultKeyRef.current === clientResultKey
      const data = await fetchClient2Results((query, options) => brokerAPI.searchClients(query, options), payload,
        columnFilters.filters, signal, isCurrent)

      // Ignore response if it's from an outdated request (stale data)
      // Do NOT clear isLoading here — the newer request owns the loading state
      if (!data || !isCurrent() || signal.aborted) {
        console.log('[Client2Module] Ignoring stale response from request', currentRequestId, '(current:', requestIdRef.current, ')')
        return
      }

      const t = data.totals || {}

      // Debug: Log first client to verify percentage fields
      if (data.clients && data.clients.length > 0 && usePercent) {
        console.log('[Client2] First client with percentage mode:', {
          login: data.clients[0].login,
          balance: data.clients[0].balance,
          balance_percentage: data.clients[0].balance_percentage,
          credit: data.clients[0].credit,
          credit_percentage: data.clients[0].credit_percentage,
          equity: data.clients[0].equity,
          equity_percentage: data.clients[0].equity_percentage
        })
      }

      setClients(data.clients || [])
      setServerResultKey(clientResultKey)
      setTotals(t)
      setTotalClients(data.total ?? data.totalClients ?? data.clients?.length ?? 0)
      // Update total pages from API response if available
      setServerPages(data.pages != null && Number.isFinite(Number(data.pages)) ? Math.max(1, Number(data.pages)) : null)
      setLastUpdateTime(Date.now())
      if (isInitialLoad) {
        setIsLoading(false)
      }
      isFetchingRef.current = false

      // Cards are now computed via useMemo based on filtered clients
    } catch (error) {
      // Ignore request cancellations caused by AbortController
      if (currentRequestId !== requestIdRef.current || latestResultKeyRef.current !== clientResultKey) return
      const isCanceled = error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED' || /aborted|canceled/i.test(error?.message || '')
      if (isCanceled) {
        // Do NOT clear isLoading — the replacement request that triggered this abort owns the loading state
        console.log('[Client2Module] Request canceled (expected during rapid filtering)')
        isFetchingRef.current = false
        return
      }
      console.error('Failed to fetch clients:', error)
      if (isInitialLoad) {
        setIsLoading(false)
      }
      isFetchingRef.current = false
    }
  }, [showPercent, filters, apiColumnFilters, columnFilters.filters, clientResultKey, getActiveGroupFilter, groups, requestPage, sortColumn, sortDirection, debouncedSearchInput, currencyMode])

  // Reset to page 1 when filters, search, or IB changes
  useEffect(() => {
    setCurrentPage(1)
  }, [filters, debouncedSearchInput, activeGroupName])

  // Initial fetch and periodic refresh every 1 second (matching desktop)
  useEffect(() => {
    fetchClients(null, true) // Initial load with loading state
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (!selectedClientRef.current) fetchClients(null, false)
    }, 5000) // Periodic refresh every 5s (skip if in-flight or modal open)
    return () => {
      requestIdRef.current++
      abortControllerRef.current?.abort()
      isFetchingRef.current = false
      clearInterval(interval)
    }
  }, [fetchClients])

  // Refresh immediately when app/tab becomes visible again.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      if (!selectedClientRef.current) fetchClients(null, false)
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [fetchClients])

  // Reject stale query rows before the fetch effect runs. Active filters use
  // raw base fields, independent of compact and percentage display modes.
  const filteredClients = useMemo(() => {
    if (!hasCurrentClients || !Array.isArray(clients)) return []
    const candidates = client2FilterRows(clients, columnFilters.filters)
    if (!hasColumnFilters) return candidates
    const group = groups?.find(group => group.name === activeGroupName)
    const logins = group?.loginIds?.length ? new Set(group.loginIds.map(String)) : null
    const matches = candidates.filter(client => {
      const value = key => Number(client2RawValue(client, key))
      const login = client2RawValue(client, 'login')
      return (!filters.hasFloating || value('profit') !== 0)
        && (!filters.hasCredit || value('credit') > 0)
        && (!filters.noDeposit || value('lifetimeDeposit') === 0)
        && (!filters.hasPnl || value('pnl') !== 0)
        && (!group?.range || (Number(login) >= Number(group.range.from) && Number(login) <= Number(group.range.to)))
        && (group?.range || !logins || logins.has(String(login)))
    })
    return sortRowsByColumn(matches, client2SortValue, sortColumn, sortDirection)
  }, [clients, hasCurrentClients, columnFilters.filters, hasColumnFilters, groups, activeGroupName, filters, sortColumn, sortDirection])

  const filteredTotals = useMemo(() => {
    if (!hasCurrentClients) return {}
    if (!hasColumnFilters) return totals
    return Object.fromEntries(['pnl', 'floating', 'balance', 'credit', 'equity'].map(key => [key,
      filteredClients.reduce((sum, client) => {
        const field = key === 'floating' ? 'profit' : key
        const value = showPercent ? rowFieldValue(client, `${field}_percentage`, key === 'floating' ? ['floating_percentage'] : [])
          : client2RawValue(client, field)
        return sum + (Number(value) || 0)
      }, 0)
    ]))
  }, [filteredClients, hasCurrentClients, hasColumnFilters, totals, showPercent])

  // Unfiltered queries retain API totals; filtered totals cover all local matches.
  const cards = useMemo(() => {
    const addPercent = (label) => showPercent ? `${label} %` : label
    const t = filteredTotals || {}

    const clientCount = hasCurrentClients ? (hasColumnFilters ? filteredClients.length : totalClients) : 0

    // Only show 6 face cards as requested
    return [
      { label: addPercent('P&L'), value: fmtMoney(t.pnl || 0), unit: 'USD', numericValue: t.pnl || 0, isArrow: true },
      { label: addPercent('Floating P/L'), value: fmtMoney(t.floating || 0), unit: 'USD', numericValue: t.floating || 0, isArrow: true },
      { label: addPercent('Balance'), value: fmtMoney(t.balance || 0), unit: 'USD', numericValue: t.balance || 0 },
      { label: addPercent('Credit'), value: fmtMoney(t.credit || 0), unit: 'USD', numericValue: t.credit || 0 },
      { label: addPercent('Equity'), value: fmtMoney(t.equity || 0), unit: 'USD', numericValue: t.equity || 0 },
      { label: 'Total Clients', value: Number(clientCount || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 }), unit: 'Count', numericValue: clientCount },
    ]
  }, [filteredClients, filteredTotals, totalClients, hasCurrentClients, hasColumnFilters, showPercent, numericMode])

  // Initialize and reconcile saved card order whenever cards change
  useEffect(() => {
    if (!Array.isArray(cards) || cards.length === 0) return
    const labels = Array.from(new Set(cards.map(c => c.label)))
    let saved = []
    try {
      const raw = localStorage.getItem(CARD_ORDER_KEY)
      saved = raw ? parseAccountTypePreferences(raw) : []
    } catch { /* Retain the fallback when this operation is unavailable. */ }

    let order = Array.isArray(saved) && saved.length > 0
      ? saved.map(label => labels.find(current => current.replace(' %', '') === label.replace(' %', ''))).filter(Boolean)
      : [...labels]

    // Append any new labels not in saved order
    labels.forEach(l => { if (!order.includes(l)) order.push(l) })

    // Migrate existing layouts once, including percentage-mode labels.
    try {
      if (localStorage.getItem('client2ModuleCardOrderV3') !== '1') {
        order = [...labels]
        localStorage.setItem(CARD_ORDER_KEY, JSON.stringify(order))
        localStorage.setItem('client2ModuleCardOrderV3', '1')
      }
    } catch { /* Storage may be unavailable. */ }

    // If order differs, update state and persist
    const changed = JSON.stringify(order) !== JSON.stringify(cardOrder)
    if (changed) {
      setCardOrder(order)
      try { localStorage.setItem(CARD_ORDER_KEY, JSON.stringify(order)) } catch { /* Retain the fallback when this operation is unavailable. */ }
    }
  }, [cards])

  // Order cards based on saved order
  const orderedCards = useMemo(() => {
    if (!Array.isArray(cards) || cards.length === 0) return []
    if (!Array.isArray(cardOrder) || cardOrder.length === 0) return cards
    const firstMap = new Map()
    for (const c of cards) { if (!firstMap.has(c.label)) firstMap.set(c.label, c) }
    return cardOrder.map(l => firstMap.get(l)).filter(Boolean)
  }, [cards, cardOrder])

  // Get icon path for each card
  const getCardIcon = (cardLabel) => {
    // Remove % suffix if present for matching
    const cleanLabel = cardLabel.replace(' %', '')
    const baseUrl = import.meta.env.BASE_URL || '/'
    const iconMap = {
      'Total Clients': `${baseUrl}mobile-icons/Clients.svg`,
      'Lifetime P&L': `${baseUrl}mobile-icons/LIFETIME PNL.svg`,
      'NET Lifetime DW': `${baseUrl}mobile-icons/NET WD.svg`,
      'Total Rebate': `${baseUrl}mobile-icons/AVAILABLE Commission.svg`,
      'Assets': `${baseUrl}mobile-icons/Balance.svg`,
      'Balance': `${baseUrl}mobile-icons/Balance.svg`,
      'Blocked Commission': `${baseUrl}mobile-icons/Blocked commision.svg`,
      'Blocked Profit': `${baseUrl}mobile-icons/Floating PNL.svg`,
      'Commission': `${baseUrl}mobile-icons/AVAILABLE Commission.svg`,
      'Credit': `${baseUrl}mobile-icons/Credit.svg`,
      'Daily Bonus In': `${baseUrl}mobile-icons/Daily BONUS IN.svg`,
      'Daily Bonus Out': `${baseUrl}mobile-icons/Daily BONUS OUT.svg`,
      'Daily Credit In': `${baseUrl}mobile-icons/LIFETIME CREDIT IN.svg`,
      'Daily Credit Out': `${baseUrl}mobile-icons/LIFETIME CREDIT OUT.svg`,
      'Daily Deposit': `${baseUrl}mobile-icons/Daily Deposite.svg`,
      'Daily P&L': `${baseUrl}mobile-icons/P&L.svg`,
      'Daily SO Compensation In': `${baseUrl}mobile-icons/Daily BONUS IN.svg`,
      'Daily SO Compensation Out': `${baseUrl}mobile-icons/Daily BONUS OUT.svg`,
      'Daily Withdrawal': `${baseUrl}mobile-icons/Daily WITHDRAWL.svg`,
      'Daily Net D/W': `${baseUrl}mobile-icons/NET WD.svg`,
      'NET Daily Bonus': `${baseUrl}mobile-icons/Net Daily Bonus.svg`,
      'Equity': `${baseUrl}mobile-icons/Equity.svg`,
      'Floating P/L': `${baseUrl}mobile-icons/Floating PNL.svg`,
      'Liabilities': `${baseUrl}mobile-icons/Balance.svg`,
      'Lifetime Bonus In': `${baseUrl}mobile-icons/LIFETIME BONUS IN.svg`,
      'Lifetime Bonus Out': `${baseUrl}mobile-icons/LIFETIME BONUS OUT.svg`,
      'Lifetime Credit In': `${baseUrl}mobile-icons/LIFETIME CREDIT IN.svg`,
      'Lifetime Credit Out': `${baseUrl}mobile-icons/LIFETIME CREDIT OUT.svg`,
      'Lifetime Deposit': `${baseUrl}mobile-icons/Daily Deposite.svg`,
      'Lifetime SO Compensation In': `${baseUrl}mobile-icons/LIFETIME BONUS IN.svg`,
      'Lifetime SO Compensation Out': `${baseUrl}mobile-icons/LIFETIME BONUS OUT.svg`,
      'Lifetime Withdrawal': `${baseUrl}mobile-icons/Daily WITHDRAWL.svg`,
      'Margin': `${baseUrl}mobile-icons/Balance.svg`,
      'Margin Free': `${baseUrl}mobile-icons/Balance.svg`,
      'Month Bonus In': `${baseUrl}mobile-icons/MONTHLY BONUS IN.svg`,
      'Month Bonus Out': `${baseUrl}mobile-icons/MONTHLY BONUS OUt.svg`,
      'Month Credit In': `${baseUrl}mobile-icons/MONTHLY CREDIT IN.svg`,
      'Month Credit Out': `${baseUrl}mobile-icons/MOnthly CREDIT OUT.svg`,
      'Month Deposit': `${baseUrl}mobile-icons/MONTLY DEPOSITE.svg`,
      'Month P&L': `${baseUrl}mobile-icons/THIS MONTH PNL.svg`,
      'Month SO Compensation In': `${baseUrl}mobile-icons/MONTHLY BONUS IN.svg`,
      'Month SO Compensation Out': `${baseUrl}mobile-icons/MONTHLY BONUS OUt.svg`,
      'Month Withdrawal': `${baseUrl}mobile-icons/MONTLY WITHDRAWL.svg`,
      'NET Month Bonus': `${baseUrl}mobile-icons/NET MONTHLY BONUS.svg`,
      'NET Month D/W': `${baseUrl}mobile-icons/NET MONTHLY DW.svg`,
      'Profit': `${baseUrl}mobile-icons/Floating PNL.svg`,
      'Swap': `${baseUrl}mobile-icons/Balance.svg`,
      'This Month PnL': `${baseUrl}mobile-icons/THIS MONTH PNL.svg`,
      'Week Bonus In': `${baseUrl}mobile-icons/Weekly bonus in.svg`,
      'Week Bonus Out': `${baseUrl}mobile-icons/WEEK BONUS OUT.svg`,
      'Week Credit In': `${baseUrl}mobile-icons/WEEKLY Credit IN.svg`,
      'Week Credit Out': `${baseUrl}mobile-icons/WEEKLY CREDIT OUT.svg`,
      'Week Deposit': `${baseUrl}mobile-icons/WEEK DEPOSITE.svg`,
      'Week P&L': `${baseUrl}mobile-icons/This week pnl.svg`,
      'Week SO Compensation In': `${baseUrl}mobile-icons/Weekly bonus in.svg`,
      'Week SO Compensation Out': `${baseUrl}mobile-icons/WEEK BONUS OUT.svg`,
      'Week Withdrawal': `${baseUrl}mobile-icons/WEEK WITHDRAWL.svg`,
      'NET Week Bonus': `${baseUrl}mobile-icons/NET WEEK BONUS.svg`,
      'NET Week D/W': `${baseUrl}mobile-icons/NET WEEK DAY.svg`,
      'Book PnL': `${baseUrl}mobile-icons/P&L.svg`,
      'P&L': `${baseUrl}mobile-icons/P&L.svg`,
      'PNL': `${baseUrl}mobile-icons/P&L.svg`,
      'This Week Commission': `${baseUrl}mobile-icons/AVAILABLE Commission.svg`,
      'This Month Commission': `${baseUrl}mobile-icons/AVAILABLE Commission.svg`,
      'Lifetime Commission': `${baseUrl}mobile-icons/AVAILABLE Commission.svg`,
      'This Week Correction': `${baseUrl}mobile-icons/Total Balance.svg`,
      'This Month Correction': `${baseUrl}mobile-icons/Total Balance.svg`,
      'Lifetime Correction': `${baseUrl}mobile-icons/Total Balance.svg`,
      'This Week Swap': `${baseUrl}mobile-icons/Total Balance.svg`,
      'This Month Swap': `${baseUrl}mobile-icons/Total Balance.svg`,
      'Lifetime Swap': `${baseUrl}mobile-icons/Total Balance.svg`,
    }
    return iconMap[cleanLabel] || `${baseUrl}mobile-icons/Clients.svg` // Default icon
  }

  // Table totals are calculated where they are displayed.

  // Define percentage columns
  const percentageColumns = new Set([
    'balance', 'credit', 'equity', 'profit', 'marginFree', 'margin',
    'assets', 'storage', 'pnl', 'dailyDeposit', 'dailyWithdrawal',
    'lifetimePnL', 'thisMonthPnL', 'thisWeekPnL',
    'lifetimeCommission', 'thisMonthCommission', 'thisWeekCommission',
    'lifetimeCorrection', 'thisMonthCorrection', 'thisWeekCorrection',
    'lifetimeSwap', 'thisMonthSwap', 'thisWeekSwap'
  ])

  // Map base column keys to their percentage field names from API
  const percentageFieldMap = {
    'balance': 'balance_percentage',
    'credit': 'credit_percentage',
    'equity': 'equity_percentage',
    'profit': 'profit_percentage',
    'marginFree': 'marginFree_percentage',
    'margin': 'margin_percentage',
    'assets': 'assets_percentage',
    'storage': 'storage_percentage',
    'pnl': 'pnl_percentage',
    'dailyDeposit': 'dailyDeposit_percentage',
    'dailyWithdrawal': 'dailyWithdrawal_percentage',
    'lifetimePnL': 'lifetimePnL_percentage',
    'thisMonthPnL': 'thisMonthPnL_percentage',
    'thisWeekPnL': 'thisWeekPnL_percentage',
    'lifetimeCommission': 'lifetimeCommission_percentage',
    'thisMonthCommission': 'thisMonthCommission_percentage',
    'thisWeekCommission': 'thisWeekCommission_percentage',
    'lifetimeCorrection': 'lifetimeCorrection_percentage',
    'thisMonthCorrection': 'thisMonthCorrection_percentage',
    'thisWeekCorrection': 'thisWeekCorrection_percentage',
    'lifetimeSwap': 'lifetimeSwap_percentage',
    'thisMonthSwap': 'thisMonthSwap_percentage',
    'thisWeekSwap': 'thisWeekSwap_percentage'
  }

  // Helper function to get the value from client object based on percentage mode
  const getCellValue = (key, client) => {
    // If showPercent is true and this column supports percentage, use the percentage field
    if (showPercent && percentageColumns.has(key)) {
      const percentField = percentageFieldMap[key]
      const value = client[percentField]
      // Debug log for first few items
      if (client.login === clients[0]?.login && key === 'balance') {
        console.log('[getCellValue] showPercent:', showPercent, 'key:', key, 'percentField:', percentField, 'value:', value)
      }
      return value
    }
    // Otherwise use the regular field
    return client[key]
  }

  const getProfitLossColor = (key, client) => {
    if (key !== 'pnl' && key !== 'profit') return ''
    const value = Number(getCellValue(key, client))
    if (!Number.isFinite(value) || value === 0) return ''
    return value > 0 ? 'text-green-600 font-semibold' : 'text-red-600 font-semibold'
  }

  // Only unfiltered queries use server pages. Sort all matches before slicing.
  const totalPages = useLastKnownTotalPages(
    hasColumnFilters ? Math.max(1, Math.ceil(filteredClients.length / itemsPerPage))
      : serverPages ?? Math.max(1, Math.ceil(totalClients / itemsPerPage)),
    hasColumnFilters || hasCurrentClients,
  )
  const displayPage = Math.min(currentPage, totalPages)
  const paginatedClients = hasColumnFilters
    ? filteredClients.slice((displayPage - 1) * itemsPerPage, displayPage * itemsPerPage) : filteredClients

  useEffect(() => {
    if (hasCurrentClients && currentPage > totalPages) setCurrentPage(totalPages)
  }, [hasCurrentClients, currentPage, totalPages])

  // Navigate to next page
  const goToNextPage = () => {
    if (currentPage < totalPages) {
      setCurrentPage(prev => prev + 1)
    }
  }

  // Navigate to previous page
  const goToPrevPage = () => {
    if (currentPage > 1) {
      setCurrentPage(prev => prev - 1)
    }
  }

  // Alternative names for pagination functions used in UI
  const goToPreviousPage = goToPrevPage

  // Export functions - Fetch ALL data with current filters
  const exportTableColumns = withExportLoading(async () => {
    try {
      console.log('[Client2Module] Starting table columns export...')
      setIsLoading(true)

      // Build payload with current filters to fetch ALL data
      const payload = {
        page: 1,
        limit: 100000, // Large limit to get all records
        percentage: showPercent,
        currency: currencyMode
      }

      // Add filters to payload
      const apiFilters = [...apiColumnFilters]
      if (filters.hasFloating) {
        apiFilters.push({ field: 'profit', operator: 'not_equal', value: '0' })
      }
      if (filters.hasCredit) {
        apiFilters.push({ field: 'credit', operator: 'greater_than', value: '0' })
      }
      if (filters.noDeposit) {
        apiFilters.push({ field: 'lifetimeDeposit', operator: 'equal', value: '0' })
      }
      if (filters.hasPnl) {
        apiFilters.push({ field: 'pnl', operator: 'not_equal', value: '0' })
      }
      if (apiFilters.length > 0) {
        payload.filters = apiFilters
      }

      if (debouncedSearchInput.trim()) payload.search = debouncedSearchInput.trim()

      // Add group filter
      const activeGroupName = getActiveGroupFilter('client2')
      let groupAccountsSet = null
      if (activeGroupName && groups && groups.length > 0) {
        const activeGroup = groups.find(g => g.name === activeGroupName)
        if (activeGroup) {
          if (activeGroup.range) {
            payload.accountRangeMin = activeGroup.range.from
            payload.accountRangeMax = activeGroup.range.to
          } else if (activeGroup.loginIds && activeGroup.loginIds.length > 0) {
            groupAccountsSet = new Set(activeGroup.loginIds.map(id => String(id)))
            payload.mt5Accounts = Array.from(groupAccountsSet)
          }
        }
      }

      // Fetch all data
      const response = await brokerAPI.searchClients(payload)
      const responseData = response?.data || {}
      const data = responseData?.data || responseData
      const allClients = (data.clients || []).filter(c => c != null && c.login != null)

      console.log('[Client2Module] Fetched', allClients.length, 'clients for export')

      if (allClients.length === 0) {
        alert('No data to export')
        setIsLoading(false)
        return
      }

      // Get data from visible columns only
      const headers = visibleColumnsList.map(col => col.label)
      const rows = allClients.map(client => {
        return visibleColumnsList.map(col => {
          if (col.key === 'balance' || col.key === 'credit' || col.key === 'equity' || col.key === 'profit' || col.key === 'marginFree' || col.key === 'margin') {
            return formatNum(client[col.key] || 0)
          } else if (col.key === 'name') {
            return client.name || client.fullName || client.clientName || client.email || '-'
          } else if (col.key === 'phone') {
            return client.phone || client.phoneNo || client.phone_number || '-'
          } else if (col.key === 'accountLastUpdate' || col.key === 'userLastUpdate' || col.key === 'lastAccess' || col.key === 'registration') {
            return formatCellValue(col.key, client[col.key])
          } else {
            return client[col.key] || '-'
          }
        })
      })

      // Create CSV
      let csv = headers.join(',') + '\n'
      rows.forEach(row => {
        csv += row.map(cell => `"${cell}"`).join(',') + '\n'
      })

      // Download
      const blob = new Blob([csv], { type: 'text/csv' })
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `clients-table-columns-${new Date().toISOString().split('T')[0]}.csv`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      window.URL.revokeObjectURL(url)

      setIsLoading(false)
      console.log('[Client2Module] Export completed successfully')
    } catch (error) {
      console.error('[Client2Module] Export failed:', error)
      alert('Export failed. Please try again.')
      setIsLoading(false)
    }
  })

  const exportAllColumns = withExportLoading(async () => {
    try {
      console.log('[Client2Module] Starting all columns export...')
      setIsLoading(true)

      // Build payload with current filters to fetch ALL data
      const payload = {
        page: 1,
        limit: 100000, // Large limit to get all records
        percentage: showPercent,
        currency: currencyMode
      }

      // Add filters to payload
      const apiFilters = [...apiColumnFilters]
      if (filters.hasFloating) {
        apiFilters.push({ field: 'profit', operator: 'not_equal', value: '0' })
      }
      if (filters.hasCredit) {
        apiFilters.push({ field: 'credit', operator: 'greater_than', value: '0' })
      }
      if (filters.noDeposit) {
        apiFilters.push({ field: 'lifetimeDeposit', operator: 'equal', value: '0' })
      }
      if (filters.hasPnl) {
        apiFilters.push({ field: 'pnl', operator: 'not_equal', value: '0' })
      }
      if (apiFilters.length > 0) {
        payload.filters = apiFilters
      }

      if (debouncedSearchInput.trim()) payload.search = debouncedSearchInput.trim()

      // Add group filter
      const activeGroupName = getActiveGroupFilter('client2')
      let groupAccountsSet = null
      if (activeGroupName && groups && groups.length > 0) {
        const activeGroup = groups.find(g => g.name === activeGroupName)
        if (activeGroup) {
          if (activeGroup.range) {
            payload.accountRangeMin = activeGroup.range.from
            payload.accountRangeMax = activeGroup.range.to
          } else if (activeGroup.loginIds && activeGroup.loginIds.length > 0) {
            groupAccountsSet = new Set(activeGroup.loginIds.map(id => String(id)))
            payload.mt5Accounts = Array.from(groupAccountsSet)
          }
        }
      }

      // Fetch all data
      const response = await brokerAPI.searchClients(payload)
      const responseData = response?.data || {}
      const data = responseData?.data || responseData
      const allClients = (data.clients || []).filter(c => c != null && c.login != null)

      console.log('[Client2Module] Fetched', allClients.length, 'clients for export')

      if (allClients.length === 0) {
        alert('No data to export')
        setIsLoading(false)
        return
      }

      // Export ALL columns regardless of visibility
      const allColumnKeys = columnConfig.map(col => col)
      const headers = allColumnKeys.map(col => col.label)
      const rows = allClients.map(client => {
        return allColumnKeys.map(col => {
          if (col.key === 'balance' || col.key === 'credit' || col.key === 'equity' || col.key === 'profit' || col.key === 'marginFree' || col.key === 'margin') {
            return formatNum(client[col.key] || 0)
          } else if (col.key === 'name') {
            return client.name || client.fullName || client.clientName || client.email || '-'
          } else if (col.key === 'phone') {
            return client.phone || client.phoneNo || client.phone_number || '-'
          } else if (col.key === 'accountLastUpdate' || col.key === 'userLastUpdate' || col.key === 'lastAccess' || col.key === 'registration') {
            return formatCellValue(col.key, client[col.key])
          } else {
            return client[col.key] || '-'
          }
        })
      })

      // Create CSV
      let csv = headers.join(',') + '\n'
      rows.forEach(row => {
        csv += row.map(cell => `"${cell}"`).join(',') + '\n'
      })

      // Download
      const blob = new Blob([csv], { type: 'text/csv' })
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `clients-all-columns-${new Date().toISOString().split('T')[0]}.csv`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      window.URL.revokeObjectURL(url)

      setIsLoading(false)
      console.log('[Client2Module] Export completed successfully')
    } catch (error) {
      console.error('[Client2Module] Export failed:', error)
      alert('Export failed. Please try again.')
      setIsLoading(false)
    }
  })

  // Table columns configuration
  const columnConfig = [
    { key: 'login', label: 'Login', width: '80px', sticky: true },
    { key: 'pnl', label: 'PnL', width: '100px' },
    { key: 'profit', label: 'Floating Profit', width: '110px' },
    { key: 'equity', label: 'Equity', width: '90px' },
    { key: 'name', label: 'Name', width: '120px' },
    { key: 'lastName', label: 'Last Name', width: '100px' },
    { key: 'middleName', label: 'Middle Name', width: '100px' },
    { key: 'email', label: 'Email', width: '140px' },
    { key: 'phone', label: 'Phone', width: '100px' },
    { key: 'group', label: 'Group', width: '80px' },
    { key: 'liquidateType', label: 'Liquidation Category', width: '150px' },
    { key: 'country', label: 'Country', width: '150px' },
    { key: 'city', label: 'City', width: '80px' },
    { key: 'address', label: 'Address', width: '140px' },
    { key: 'status', label: 'Status', width: '80px' },
    { key: 'leadSource', label: 'Lead Source', width: '110px' },
    { key: 'leadCampaign', label: 'Lead Campaign', width: '120px' },
    { key: 'balance', label: 'Balance', width: '90px' },
    { key: 'credit', label: 'Credit', width: '80px' },
    { key: 'margin', label: 'Margin', width: '80px' },
    { key: 'marginFree', label: 'Margin Free', width: '100px' },
    { key: 'marginLevel', label: 'Margin Level', width: '110px' },
    { key: 'leverage', label: 'Leverage', width: '80px' },
    { key: 'currency', label: 'Currency', width: '80px' },
    { key: 'comment', label: 'Comment', width: '120px' },
    { key: 'registration', label: 'Registration', width: '120px' },
    { key: 'lastAccess', label: 'Last Access', width: '120px' },
    { key: 'accountLastUpdate', label: 'Account Last Update', width: '150px' },
    { key: 'userLastUpdate', label: 'User Last Update', width: '140px' },
    { key: 'applied_percentage', label: 'Applied Percentage', width: '120px' },
    { key: 'applied_percentage_is_custom', label: 'Is Custom Percentage', width: '140px' },
    { key: 'storage', label: 'Swap', width: '80px' },
    { key: 'tradingEnabled', label: 'Trading Enabled', width: '110px' },
    { key: 'accountEnabled', label: 'Account Enabled', width: '110px' }
  ]

  // Helper function to format value based on percentage mode  
  const formatCellValue = (key, value) => {
    if (value === null || value === undefined) return '-'

    // Handle processorType boolean field
    if (key === 'processorType') {
      return value === true ? 'Connected' : 'Not Connected'
    }

    // Handle tradingEnabled / accountEnabled boolean fields
    if (key === 'tradingEnabled' || key === 'accountEnabled') {
      if (value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true') return 'Enabled'
      if (value === false || value === 0 || value === '0' || String(value).toLowerCase() === 'false') return 'Disabled'
      return String(value)
    }

    // Format dates and timestamps (auto-detect seconds vs milliseconds)
    if (key === 'registration' || key === 'lastAccess' || key === 'accountLastUpdate' || key === 'userLastUpdate') {
      if (!value) return '-'
      return formatTime(value, '-')
    }

    // If showPercent is true and this column supports percentage
    if (showPercent && percentageColumns.has(key)) {
      // The API returns the percentage value directly, format it as a number
      const num = Number(value)
      if (isNaN(num)) return '-'
      return formatNum(num)  // Display the raw percentage value from API
    }

    // Otherwise format as number (for numeric columns)
    if (percentageColumns.has(key)) {
      return fmtMoney(value || 0)
    }

    return value
  }

  // Get visible columns based on state with dynamic labels
  const visibleColumnsList = useMemo(() => {
    const visible = columnConfig.filter(col => visibleColumns[col.key]).map(col => ({
      ...col,
      label: (showPercent && percentageColumns.has(col.key)) ? `${col.label} %` : col.label
    }))

    // Apply saved order if present
    let ordered = visible
    if (Array.isArray(columnOrder) && columnOrder.length) {
      const map = new Map(visible.map(c => [c.key, c]))
      const out = []
      columnOrder.forEach(k => { if (map.has(k)) { out.push(map.get(k)); map.delete(k) } })
      map.forEach(c => out.push(c))
      ordered = out
    }

    // Pinned columns always render first so they sit at the left edge when sliding
    const isPinned = (c) => c.sticky || pinnedColumns.includes(c.key)
    const pinned = ordered.filter(isPinned)
    const rest = ordered.filter(c => !isPinned(c))
    return [...pinned, ...rest]
  }, [visibleColumns, showPercent, percentageColumns, columnOrder, pinnedColumns])

  // Sticky left offsets for pinned columns, in display order (based on each column's width)
  const pinnedOffsets = useMemo(() => {
    const map = {}
    let offset = 0
    for (const col of visibleColumnsList) {
      if (col.sticky || pinnedColumns.includes(col.key)) {
        map[col.key] = offset
        offset += parseInt(col.width, 10) || 100
      }
    }
    return map
  }, [visibleColumnsList, pinnedColumns])
  const isColPinned = (col) => col.sticky || pinnedColumns.includes(col.key)

  // Handle column sorting
  const handleSort = (columnKey) => {
    // Prevent multiple sort clicks while data is loading
    if (isLoading) {
      return
    }

    if (sortColumn === columnKey) {
      // Toggle direction if same column
      setSortDirection(prev => prev === 'asc' ? 'desc' : 'asc')
    } else {
      // New column, default to ascending
      setSortColumn(columnKey)
      setSortDirection('asc')
    }
    // Reset to page 1 when sorting changes
    setCurrentPage(1)
  }

  // Generate grid template columns string
  const gridTemplateColumns = useMemo(() => {
    return visibleColumnsList.map(col => col.width).join(' ')
  }, [visibleColumnsList])
  const filterColumn = columnConfig.find(col => col.key === columnFilters.openColumn)

  return (
    <div className="app-viewport-panel w-full min-h-0 overflow-hidden bg-white flex flex-col lg:hidden">
      {filterColumn && (
        <ColumnFilterMenu
          key={filterColumn.key}
          label={filterColumn.label}
          kind={getColumnFilterKind(filterColumn.key)}
          value={columnFilters.filters[`${filterColumn.key}_custom`] || null}
          sortDirection={sortColumn === filterColumn.key ? sortDirection : null}
          anchorRef={() => columnFilterRefs.current[filterColumn.key]}
          initialRect={columnFilters.openRect}
          onSort={direction => {
            setSortColumn(filterColumn.key)
            setSortDirection(direction)
            setCurrentPage(1)
          }}
          onApply={filter => applyColumnFilter(filterColumn.key, filter)}
          onClear={() => clearColumnFilter(filterColumn.key)}
          onClose={columnFilters.closeMenu}
        />
      )}
      {/* Header */}
      <div className="bg-transparent sticky top-0 z-30">
        <div className="px-4 pt-4 pb-2 flex items-center justify-between gap-3">
          <button
            onClick={() => setIsSidebarOpen(!isSidebarOpen)}
            className="w-12 h-12 flex-shrink-0 rounded-2xl bg-transparent border border-[#D5DEEA] flex items-center justify-center"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
              <path d="M4 6h16M4 12h16M4 18h16" stroke="#000000" strokeWidth="2" strokeLinecap="round"/>
            </svg>
          </button>
          <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
            <div className="min-w-0">
              <h1 className="text-[22px] leading-7 font-extrabold tracking-tight text-[#0F172A] truncate">Clients</h1>
              <p className="text-[12px] text-[#64748B] truncate">Manage and monitor your clients</p>
            </div>
            <BrokerCreditSummary variant="header" />
          </div>
          <div className="w-9 h-9"></div>
        </div>
      


<BrokerCreditSummary variant="desktop-header" />
</div>

      {/* Sidebar overlay */}
      {/* Shared mobile navigation drawer — one menu for every module (components/Sidebar.jsx) */}
      <Sidebar isOpen={isSidebarOpen} onClose={() => setIsSidebarOpen(false)} onToggle={() => setIsSidebarOpen(value => !value)} mobileOnly />

      {/* Main Content */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden" style={{ WebkitOverflowScrolling: 'touch', paddingBottom: 'calc(32px + var(--app-safe-bottom, 0px))' }}>
        {/* Face Cards Carousel */}
        <div className="pt-3 pb-1 pl-4 sm:pl-5">
          <div
            ref={scrollContainerRef}
            className="flex gap-[10px] overflow-x-auto scrollbar-hide snap-x snap-mandatory pr-4 pb-2"
          >
            {orderedCards.map((card) => (
                <div 
                  key={`${card.label}-${lastUpdateTime}`}
                  style={{
                    boxSizing: 'border-box',
                    minWidth: '132px',
                    width: '132px',
                    height: '72px',
                    background: 'transparent',
                    border: '1px solid #D5DEEA',
                    boxShadow: 'none',
                    borderRadius: '14px',
                    padding: '10px',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    scrollSnapAlign: 'start',
                    flexShrink: 0,
                    flex: 'none',
                    transition: 'transform 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease',
                    userSelect: 'none',
                    WebkitUserSelect: 'none',
                    touchAction: 'pan-x'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', pointerEvents: 'none' }}>
                    <div style={{ width: '26px', height: '26px', borderRadius: '50%', background: card.isArrow ? (card.numericValue > 0 ? '#DCFCE7' : card.numericValue < 0 ? '#FEE2E2' : '#DBEAFE') : '#DBEAFE', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, padding: '5px' }}>
                      <img 
                        src={getCardIcon(card.label)} 
                        alt={card.label}
                        style={{ width: '16px', height: '16px', filter: 'brightness(0) saturate(100%) invert(27%) sepia(97%) saturate(1500%) hue-rotate(213deg) brightness(100%)' }}
                        onError={(e) => {
                          // Fallback to default icon if image fails to load
                          e.target.style.display = 'none'
                        }}
                      />
                    </div>
                    <span style={{ color: '#334155', fontSize: '11px', fontWeight: 500, lineHeight: '14px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{card.label}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', minHeight: '16px', pointerEvents: 'none' }}>
                    {card.isArrow && card.numericValue !== 0 && (
                      <span style={{ fontSize: '10px', color: card.numericValue > 0 ? '#16A34A' : '#DC2626', lineHeight: 1, flexShrink: 0 }}>
                        {card.numericValue > 0 ? '▲' : '▼'}
                      </span>
                    )}
                    <span style={{
                      fontSize: '14px',
                      fontWeight: 700,
                      lineHeight: '18px',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      letterSpacing: '-0.01em',
                      color: card.isArrow
                        ? (card.numericValue > 0 ? '#16A34A' : card.numericValue < 0 ? '#DC2626' : '#000000')
                        : '#000000'
                    }}>
                      {card.value === '' || card.value === undefined ? '0.00' : card.value}
                    </span>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Action buttons and View All row */}
        <div className="pt-2 pb-3 px-2 min-[400px]:px-3">
          <div className="flex flex-nowrap items-center gap-1 min-[400px]:gap-1.5">
            {/* Left side - Filter, %, Download buttons */}
            <div className="flex flex-nowrap flex-1 min-w-0 items-center gap-1 min-[400px]:gap-1.5">
              <button
                onClick={() => setIsCustomizeOpen(true)}
                className={`h-9 px-1.5 min-[400px]:px-2 shrink-0 rounded-xl border flex items-center justify-center gap-1 transition-all relative ${
                  (filters.hasFloating || filters.hasCredit || filters.noDeposit || filters.hasPnl || getActiveGroupFilter('client2'))
                    ? 'bg-blue-50 border-blue-200' 
                    : 'bg-transparent border-[#D5DEEA] hover:bg-white/60'
                }`}
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                  <path d="M4.5 6.5H9.5M2.5 3.5H11.5M5.5 9.5H8.5" stroke="#4B4B4B" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
                <span className="text-[#1F2937] text-[11px] font-medium font-outfit">Filter</span>
                {(() => {
                  const filterCount = [
                    filters.hasFloating,
                    filters.hasCredit,
                    filters.noDeposit,
                    filters.hasPnl,
                    getActiveGroupFilter('client2')
                  ].filter(Boolean).length;
                  return filterCount > 0 ? (
                    <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] bg-blue-600 text-white text-[10px] font-bold rounded-full flex items-center justify-center px-1">
                      {filterCount}
                    </span>
                  ) : null;
                })()}
              </button>
              <button
                onClick={() => {
                  const next = !showPercent
                  setShowPercent(next)
                  // Immediately refetch with the next percentage state
                  fetchClients(next)
                }}
                className={`w-7 min-[400px]:w-8 h-9 flex-shrink-0 rounded-xl border flex items-center justify-center transition-colors ${
                  showPercent ? 'bg-blue-50 border-blue-200' : 'bg-transparent border-[#D5DEEA] hover:bg-white/60'
                }`}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M4 12L12 4M4.5 6.5C5.32843 6.5 6 5.82843 6 5C6 4.17157 5.32843 3.5 4.5 3.5C3.67157 3.5 3 4.17157 3 5C3 5.82843 3.67157 6.5 4.5 6.5ZM11.5 12.5C12.3284 12.5 13 11.8284 13 11C13 10.1716 12.3284 9.5 11.5 9.5C10.6716 9.5 10 10.1716 10 11C10 11.8284 10.6716 12.5 11.5 12.5Z" stroke="#4B4B4B" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>
              {/* Currency mode dropdown */}
              <div className="relative flex-1 min-w-0" ref={currencyDropdownRef}>
                <button
                  onClick={() => setShowCurrencyDropdown(v => !v)}
                  className={`h-9 w-full px-1.5 rounded-xl border flex items-center justify-center gap-1 transition-colors ${
                    currencyMode !== 'Combined'
                      ? 'bg-blue-50 border-blue-300'
                      : 'bg-transparent border-[#D5DEEA] hover:bg-white/60'
                  }`}
                  title="Currency"
                >
                  <svg className="hidden min-[400px]:block shrink-0" width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <circle cx="8" cy="8" r="5.5" stroke={currencyMode !== 'Combined' ? '#2563EB' : '#4B4B4B'} strokeWidth="1.5"/>
                    <circle cx="16" cy="16" r="5.5" stroke={currencyMode !== 'Combined' ? '#2563EB' : '#4B4B4B'} strokeWidth="1.5"/>
                    <path d="M6.5 7h3M6.5 9h3M8 7v4" stroke={currencyMode !== 'Combined' ? '#2563EB' : '#4B4B4B'} strokeWidth="1.2" strokeLinecap="round"/>
                    <path d="M14.5 15h3M14.5 15c0-.83.67-1.5 1.5-1.5h.5c.83 0 1.5.67 1.5 1.5s-.67 1.5-1.5 1.5H16c-.83 0-1.5.67-1.5 1.5s.67 1.5 1.5 1.5h.5c.83 0 1.5-.67 1.5-1.5" stroke={currencyMode !== 'Combined' ? '#2563EB' : '#4B4B4B'} strokeWidth="1.2" strokeLinecap="round"/>
                    <path d="M13 10.5L10.5 13M10.5 10.5L13 13" stroke={currencyMode !== 'Combined' ? '#2563EB' : '#4B4B4B'} strokeWidth="1.2" strokeLinecap="round"/>
                  </svg>
                  <span className={`min-w-0 truncate text-[11px] font-medium whitespace-nowrap ${currencyMode !== 'Combined' ? 'text-[#2563EB]' : 'text-[#4B4B4B]'}`}>
                    {currencyMode}
                  </span>
                  <svg className="shrink-0" width="10" height="10" viewBox="0 0 10 10" fill="none">
                    <path d="M2 3.5L5 6.5L8 3.5" stroke={currencyMode !== 'Combined' ? '#2563EB' : '#4B4B4B'} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </button>
                {showCurrencyDropdown && (
                  <div className="absolute left-0 top-full mt-1 w-[120px] bg-white border border-[#ECECEC] rounded-[10px] shadow-[0_4px_16px_rgba(0,0,0,0.12)] z-50 overflow-hidden">
                    {['Combined', 'INR', 'USD'].map((opt) => (
                      <button
                        key={opt}
                        onClick={() => {
                          setCurrencyMode(opt)
                          try { localStorage.setItem('client2CurrencyMode', opt) } catch { /* Retain the fallback when this operation is unavailable. */ }
                          setCurrentPage(1)
                          setShowCurrencyDropdown(false)
                        }}
                        className={`w-full px-3 py-2 text-left text-[12px] font-medium flex items-center gap-2 transition-colors ${
                          currencyMode === opt
                            ? 'bg-blue-50 text-[#2563EB]'
                            : 'text-[#374151] hover:bg-gray-50'
                        }`}
                      >
                        {currencyMode === opt && (
                          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                            <path d="M2 6L5 9L10 3" stroke="#2563EB" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                          </svg>
                        )}
                        {currencyMode !== opt && <span className="w-3" />}
                        {opt}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {/* Download button and dropdown */}
              <div className="relative shrink-0" ref={columnDropdownRef}>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsColumnDropdownOpen(true);
                  }}
                  className="w-7 min-[400px]:w-8 h-9 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center hover:bg-gray-50 transition-colors"
                  title="Download"
                >
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
                    <path d="M10 3v10m0 0l-4-4m4 4l4-4" stroke="#374151" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                    <rect x="4" y="15" width="12" height="2" rx="1" fill="#374151"/>
                  </svg>
                </button>
                {/* Dropdown menu - simple absolute positioning */}
                {isColumnDropdownOpen && (
                  <>
                    <div
                      className="fixed inset-0 z-40"
                      onClick={() => setIsColumnDropdownOpen(false)}
                    />
                    <div
                      className="absolute top-full left-0 mt-1 w-[160px] bg-white border border-[#ECECEC] rounded-[8px] shadow-[0_0_12px_rgba(75,75,75,0.15)] z-50"
                      onClick={e => e.stopPropagation()}
                    >
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          exportTableColumns();
                          setIsColumnDropdownOpen(false);
                        }}
                        className="w-full px-3 py-2 text-left text-[12px] text-[#404040] hover:bg-gray-50 flex items-center gap-2 border-b border-[#F5F5F5]"
                      >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                          <rect x="2" y="3" width="12" height="10" stroke="#404040" strokeWidth="1" rx="1" fill="none"/>
                          <line x1="2" y1="6" x2="14" y2="6" stroke="#404040" strokeWidth="1"/>
                          <line x1="6" y1="3" x2="6" y2="13" stroke="#404040" strokeWidth="1"/>
                        </svg>
                        Download Table Columns
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          exportAllColumns();
                          setIsColumnDropdownOpen(false);
                        }}
                        className="w-full px-3 py-2 text-left text-[12px] text-[#404040] hover:bg-gray-50 flex items-center gap-2"
                      >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                          <rect x="1" y="2" width="14" height="12" stroke="#404040" strokeWidth="1" rx="1" fill="none"/>
                          <line x1="1" y1="5" x2="15" y2="5" stroke="#404040" strokeWidth="1"/>
                          <line x1="5" y1="2" x2="5" y2="14" stroke="#404040" strokeWidth="1"/>
                          <line x1="10" y1="2" x2="10" y2="14" stroke="#404040" strokeWidth="1"/>
                        </svg>
                        Download All Columns
                      </button>
                    </div>
                  </>
                )}
              </div>
              {/* Refresh button */}
              <button
                type="button"
                aria-label="Refresh clients"
                title="Refresh clients"
                onClick={() => window.location.reload()}
                disabled={isLoading}
                className="w-7 min-[400px]:w-8 h-9 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center hover:bg-gray-50 transition-all flex-shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <svg
                  className="w-4 h-4"
                  fill="none"
                  stroke="#4B4B4B"
                  viewBox="0 0 24 24"
                  strokeWidth={2}
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
              </button>
            </div>

            {/* Right side - View All */}
            <button
              type="button"
              onClick={() => setShowViewAllModal(true)}
              aria-haspopup="dialog"
              className="shrink-0 h-9 px-1.5 min-[400px]:px-2 rounded-xl border border-blue-100 bg-blue-50 flex items-center justify-center gap-1 text-[#2563EB] text-[11px] font-semibold leading-4 whitespace-nowrap hover:bg-blue-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            >
              View All
              <svg width="8" height="12" viewBox="0 0 8 12" fill="none" aria-hidden="true">
                <path d="M1.5 1.5L6 6L1.5 10.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
          </div>
        </div>

        {/* Search and Controls Bar - Separate from table */}
        <div className="mx-4 mb-3">
            <div className="flex items-center gap-1.5 sm:gap-2">
              {/* Search box */}
              <div className="flex-1 min-w-0 h-10 bg-transparent border border-[#D5DEEA] rounded-xl px-3 flex items-center gap-2">
                <svg width="15" height="15" viewBox="0 0 18 18" fill="none" className="flex-shrink-0 text-[#9CA3AF]">
                  <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.5"/>
                  <path d="M13 13L16 16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
                <input
                  type="search" name="no-autofill-search" autoComplete="off" autoCorrect="off" spellCheck={false} data-lpignore="true" data-form-type="other" readOnly onPointerDown={e => e.currentTarget.removeAttribute('readonly')} onFocus={e => e.currentTarget.removeAttribute('readonly')} 
                  placeholder="Search by login, name or ID..."
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  className="flex-1 min-w-0 text-[13px] sm:text-sm text-[#1F2937] placeholder-[#9CA3AF] outline-none bg-transparent font-outfit focus:ring-0" 
                />
              </div>

              {/* Column selector button */}
              <div className="relative" ref={columnSelectorButtonRef}>
                <button 
                  onClick={(e) => {
                    e.stopPropagation()
                    setIsColumnSelectorOpen(true)
                  }}
                  className="h-10 w-10 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center hover:bg-white/60 transition-colors"
                  title="Show/Hide Columns"
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                    <rect x="2" y="3" width="4" height="10" rx="1" stroke="#4B5563" strokeWidth="1.2"/>
                    <rect x="8" y="3" width="6" height="10" rx="1" stroke="#4B5563" strokeWidth="1.2"/>
                  </svg>
                </button>
              </div>

              {/* Previous button */}
              <button 
                onClick={goToPreviousPage}
                disabled={currentPage === 1}
                className={`h-10 w-9 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center transition-colors flex-shrink-0 ${
                  currentPage === 1 ? 'opacity-40 cursor-not-allowed' : 'hover:bg-gray-50 cursor-pointer'
                }`}
              >
                <svg width="12" height="12" viewBox="0 0 20 20" fill="none">
                  <path d="M12 14L8 10L12 6" stroke="#4B5563" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>

              {/* Page indicator */}
              <div className="flex items-center gap-1 text-[13px] text-[#475569] font-medium">
                <input
                  type="number"
                  min={1}
                  max={totalPages}
                  value={currentPage}
                  onChange={(e) => {
                    const n = Number(e.target.value)
                    if (!isNaN(n) && n >= 1 && n <= totalPages) {
                      setCurrentPage(n)
                    }
                  }}
                  className="w-10 h-10 bg-[#2563EB] text-white font-semibold border border-[#2563EB] rounded-xl text-center text-[13px] shadow-[0_4px_10px_rgba(37,99,235,0.3)] focus:outline-none focus:ring-2 focus:ring-blue-300 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                  aria-label="Current page"
                />
                <span className="text-[#9CA3AF]">/</span>
                <span>{totalPages}</span>
              </div>

              {/* Next button */}
              <button 
                onClick={goToNextPage}
                disabled={currentPage === totalPages}
                className={`h-10 w-9 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center transition-colors flex-shrink-0 ${
                  currentPage === totalPages ? 'opacity-40 cursor-not-allowed' : 'hover:bg-gray-50 cursor-pointer'
                }`}
              >
                <svg width="12" height="12" viewBox="0 0 20 20" fill="none">
                  <path d="M8 6L12 10L8 14" stroke="#4B5563" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>
            </div>
        </div>

        {/* Table Container - Separate from search */}
        <div className="bg-transparent border border-blue-100 max-md:border-b-0 overflow-hidden mx-1 sm:mx-4">

          {/* Table area */}
          <div className="relative">
            <div className="w-full overflow-auto scrollbar-hide" style={{
            WebkitOverflowScrolling: 'touch',
            scrollbarWidth: 'none',
            paddingRight: '8px',
            maxHeight: 'max(152px, calc(var(--app-viewport-height, 100dvh) - 300px))',
          }}>
            <div className="relative" style={{ minWidth: 'max-content' }}>
              {/* Header row */}
              <div data-mobile-data-row="header" className="grid bg-blue-500 text-white text-[10px] font-semibold font-outfit sticky top-0 z-20 shadow-[0_2px_4px_rgba(0,0,0,0.1)]" style={{gap: '0px', gridGap: '0px', columnGap: '0px', gridTemplateColumns}}>
                {visibleColumnsList.map((col) => (
                  <div 
                    key={col.key}
                    onClick={() => handleSort(col.key)}
                    className={`h-[28px] flex items-center justify-start px-1 gap-1 ${isLoading ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'} ${isColPinned(col) ? 'sticky bg-blue-500 z-30' : ''}`}
                    style={{
                      border: 'none', 
                      outline: 'none', 
                      boxShadow: isColPinned(col) ? '2px 0 4px rgba(0,0,0,0.08)' : 'none',
                      WebkitTapHighlightColor: 'transparent',
                      userSelect: 'none',
                      touchAction: 'manipulation',
                      ...(isColPinned(col) ? { left: `${pinnedOffsets[col.key] || 0}px` } : {})
                    }}
                  >
                    <span className="min-w-0 truncate" title={col.label}>{col.label}</span>
                    {sortColumn === col.key && (
                      <svg className={`w-3 h-3 transition-transform ${sortDirection === 'desc' ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />
                      </svg>
                    )}
                    <ColumnFilterTrigger
                      columnKey={col.key}
                      label={col.label}
                      active={Boolean(columnFilters.filters[`${col.key}_custom`])}
                      filterRef={node => { columnFilterRefs.current[col.key] = node }}
                      onClick={columnFilters.openMenu}
                      className="ml-auto"
                    />
                  </div>
                ))}
              </div>

              {/* Rows */}
              <div className="mobile-table-scroll relative scrollbar-hide" style={{
                paddingBottom: '24px',
                WebkitOverflowScrolling: 'touch',
                scrollbarWidth: 'none',
              }}>
              {isLoading ? (
                // Skeleton loading rows — same shimmer as MarginLevelModule
                <>
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((i) => (
                    <div data-mobile-data-row="body" key={`skeleton-row-${i}`} className="grid text-[10px] text-[#4B4B4B] font-outfit bg-transparent border-b border-[#E1E1E1]" style={{gap: '0px', gridGap: '0px', columnGap: '0px', gridTemplateColumns}}>
                      {visibleColumnsList.map((col) => (
                        <div 
                          key={col.key}
                          className={`h-[38px] flex items-center justify-start px-2 ${isColPinned(col) ? 'sticky bg-white z-10' : ''}`}
                          style={{border: 'none', outline: 'none', boxShadow: isColPinned(col) ? '2px 0 4px rgba(0,0,0,0.05)' : 'none', ...(isColPinned(col) ? { left: `${pinnedOffsets[col.key] || 0}px` } : {})}}
                        >
                          <div 
                            className="h-3 w-full max-w-[80%] bg-gradient-to-r from-gray-200 via-gray-100 to-gray-200 rounded"
                            style={{ backgroundSize: '200% 100%', animation: 'shimmer 1.5s infinite' }}
                          />
                        </div>
                      ))}
                    </div>
                  ))}
                </>
              ) : (
                paginatedClients.length === 0 ? (
                  <div className="py-8 text-center text-gray-500 bg-transparent border-b border-[#E1E1E1]">
                    <svg className="w-12 h-12 mx-auto mb-3 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4" />
                    </svg>
                    <p className="font-medium text-gray-700">
                      {(hasColumnFilters || filters.hasFloating || filters.hasCredit || filters.noDeposit || filters.hasPnl || getActiveGroupFilter('client2') || searchInput.trim())
                        ? 'No clients match the applied filters'
                        : 'No clients found'}
                    </p>
                    {(hasColumnFilters || filters.hasFloating || filters.hasCredit || filters.noDeposit || filters.hasPnl || getActiveGroupFilter('client2') || searchInput.trim()) && (
                      <p className="text-sm text-gray-500 mt-1">Try adjusting your filters or search criteria</p>
                    )}
                  </div>
                ) : 
                  <div>
                  {paginatedClients.map((client, idx) => {
                    const rowData = {};
                    visibleColumnsList.forEach(col => {
                      if (col.key === 'name') {
                        rowData[col.key] = client.name || client.fullName || client.clientName || client.email || '-';
                      } else if (col.key === 'lastName') {
                        rowData[col.key] = client.lastName || client.last_name || '-';
                      } else if (col.key === 'middleName') {
                        rowData[col.key] = client.middleName || client.middle_name || '-';
                      } else if (col.key === 'phone') {
                        rowData[col.key] = client.phone || client.phoneNo || client.phone_number || '-';
                      } else if (col.key === 'zipCode') {
                        rowData[col.key] = client.zipCode || client.zip_code || '-';
                      } else if (col.key === 'clientID') {
                        rowData[col.key] = client.clientID || client.client_id || '-';
                      } else if (col.key === 'processorType') {
                        // Handle processorType boolean value
                        rowData[col.key] = formatCellValue('processorType', client.processorType);
                      } else if (percentageColumns.has(col.key)) {
                        // Use getCellValue to get the correct field, then format it
                        const value = getCellValue(col.key, client);
                        rowData[col.key] = formatCellValue(col.key, value);
                        // Debug first non-zero balance
                        if (col.key === 'balance' && value !== 0 && !window._loggedBalance) {
                          window._loggedBalance = true;
                          console.log('[Table Cell] balance column:', {
                            showPercent,
                            clientLogin: client.login,
                            balance: client.balance,
                            balance_percentage: client.balance_percentage,
                            valueFromGetCellValue: value,
                            formatted: rowData[col.key]
                          });
                        }
                      } else if (col.key === 'accountLastUpdate' || col.key === 'userLastUpdate' || col.key === 'lastAccess' || col.key === 'registration') {
                        rowData[col.key] = formatCellValue(col.key, client[col.key]);
                      } else if (col.key === 'tradingEnabled' || col.key === 'accountEnabled') {
                        rowData[col.key] = formatCellValue(col.key, client[col.key]);
                      } else if (col.key === 'applied_percentage_is_custom') {
                        rowData[col.key] = client[col.key] == null ? '-' : String(client[col.key]);
                      } else {
                        rowData[col.key] = client[col.key] || '-';
                      }
                    });

                    return (
                      <div data-mobile-data-row="body" key={client.login || idx} className="grid text-[10px] text-[#4B4B4B] font-outfit bg-transparent border-b border-[#E1E1E1] hover:bg-white/50 transition-colors" style={{gap: '0px', gridGap: '0px', columnGap: '0px', gridTemplateColumns}}>
                        {visibleColumnsList.map((col) => (
                          <div 
                            key={col.key}
                            onClick={() => col.key === 'login' && setSelectedClient(client)}
                            className={`h-[38px] flex items-center justify-start px-2 overflow-hidden text-ellipsis whitespace-nowrap ${
                              col.key === 'login' ? 'text-[#1A63BC] font-semibold cursor-pointer hover:underline' : getProfitLossColor(col.key, client)
                            } ${isColPinned(col) ? 'sticky bg-white z-10' : ''}`}
                            style={{border: 'none', outline: 'none', boxShadow: isColPinned(col) ? '2px 0 4px rgba(0,0,0,0.05)' : 'none', ...(isColPinned(col) ? { left: `${pinnedOffsets[col.key] || 0}px` } : {})}}
                          >
                            {col.key === 'processorType' ? (
                              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[9px] font-medium ${
                                client.processorType === true 
                                  ? 'bg-green-100 text-green-800' 
                                  : 'bg-red-100 text-red-800'
                              }`}>
                                {client.processorType === true ? 'Connected' : 'Not Connected'}
                              </span>
                            ) : col.key === 'tradingEnabled' || col.key === 'accountEnabled' ? (() => {
                              const val = client[col.key]
                              const isEnabled = val === true || val === 1 || val === '1' || String(val).toLowerCase() === 'true'
                              return (
                                <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[9px] font-medium ${
                                  isEnabled ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'
                                }`}>
                                  {isEnabled ? 'Enabled' : 'Disabled'}
                                </span>
                              )
                            })() : col.key === 'accountType' ? (
                              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[9px] font-medium uppercase ${
                                (client.accountType || '').toLowerCase() === 'gold' 
                                  ? 'bg-yellow-100 text-yellow-800' 
                                  : (client.accountType || '').toLowerCase() === 'silver'
                                  ? 'bg-gray-200 text-gray-700'
                                  : 'bg-blue-100 text-blue-800'
                              }`}>
                                {client.accountType || '-'}
                              </span>
                            ) : (
                              rowData[col.key]
                            )}
                          </div>
                        ))}
                      </div>
                    );
                  })}

                  <div aria-hidden="true" className="mobile-table-end" />
                </div>
              )}
              </div>
            </div>
          </div>
        </div>
      </div>
      {/* End of Search Bar and Table Container */}
      </div>
      {/* End of Main Content */}

      {/* Bottom Navigation */}
      <MobileBottomNav onMore={() => setIsSidebarOpen(true)} />

      {/* CustomizeView Modal (shared) */}
      <CustomizeViewModal
        isOpen={isCustomizeOpen}
        onClose={() => setIsCustomizeOpen(false)}
        onFilterClick={() => {
          setIsCustomizeOpen(false)
          setIsFilterOpen(true)
        }}
        onGroupsClick={() => {
          setIsCustomizeOpen(false)
          setIsLoginGroupsOpen(true)
        }}
        onReset={() => {
          // Invalidate any in-flight requests from previous filter state
          requestIdRef.current++
          setFilters({ hasFloating: false, hasCredit: false, noDeposit: false, hasPnl: false })
          setActiveGroupFilter('client2', null)
          setHasPendingFilterChanges(false)
          setPendingFilterDraft(null)
          setHasPendingGroupChanges(false)
          setPendingGroupDraft(null)
        }}
        onApply={() => {
          // Apply any pending changes made in sub-modals
          if (hasPendingFilterChanges && pendingFilterDraft) {
            setFilters(pendingFilterDraft)
          }
          setIsCustomizeOpen(false)
          setHasPendingFilterChanges(false)
          setHasPendingGroupChanges(false)
          setPendingFilterDraft(null)
          setPendingGroupDraft(null)
        }}
        hasPendingChanges={hasPendingFilterChanges || hasPendingGroupChanges}
      />

      {/* Filter Modal */}
      <FilterModal
        isOpen={isFilterOpen}
        onClose={() => setIsFilterOpen(false)}
        onApply={(newFilters) => {
          // Invalidate any in-flight requests from previous filter state
          requestIdRef.current++
          setFilters(newFilters)
          setIsFilterOpen(false)
          setHasPendingFilterChanges(false)
          setPendingFilterDraft(null)
        }}
        filters={filters}
        onPendingChange={(hasPending, draft) => {
          setHasPendingFilterChanges(prev => (prev !== hasPending ? hasPending : prev))
          setPendingFilterDraft(prev => {
            if (!prev && !draft) return prev
            if (prev && draft) {
              try {
                if (JSON.stringify(prev) === JSON.stringify(draft)) return prev
              } catch { /* Retain the fallback when this operation is unavailable. */ }
            }
            return draft || null
          })
        }}
      />

      {/* Login Groups Modal with pending tracking */}
      <LoginGroupsModal
        isOpen={isLoginGroupsOpen}
        onClose={() => setIsLoginGroupsOpen(false)}
        groups={groups.map(g => ({
          ...g,
          loginCount: g.range 
            ? (g.range.to - g.range.from + 1) 
            : g.loginIds.length
        }))}
        activeGroupName={getActiveGroupFilter('client2')}
        onSelectGroup={(group) => {
          // Invalidate any in-flight requests from previous filter state
          requestIdRef.current++
          if (group === null) {
            setActiveGroupFilter('client2', null)
          } else {
            setActiveGroupFilter('client2', group.name)
          }
          setIsLoginGroupsOpen(false)
          setHasPendingGroupChanges(false)
          setPendingGroupDraft(null)
        }}
        onCreateGroup={() => {
          setIsLoginGroupsOpen(false)
          setEditingGroup(null)
          setIsLoginGroupModalOpen(true)
        }}
        onEditGroup={(group) => {
          setIsLoginGroupsOpen(false)
          setEditingGroup(group)
          setIsLoginGroupModalOpen(true)
        }}
        onDeleteGroup={(group) => {
          deleteGroup(group.name)
        }}
        onPendingChange={useCallback((hasPending, draftName) => {
          setHasPendingGroupChanges(prev => (prev !== hasPending ? hasPending : prev))
          setPendingGroupDraft(prev => {
            const next = draftName ? { name: draftName } : null
            if (!prev && !next) return prev
            if (prev && next && prev.name === next.name) return prev
            return next
          })
        }, [])}
      />

      {/* Group Modal */}
      <GroupModal
        isOpen={isGroupOpen}
        onClose={() => setIsGroupOpen(false)}
        availableItems={clients}
        loginField="login"
        displayField="name"
      />



      {/* Login Group Modal (Create/Edit) */}
      <LoginGroupModal
        isOpen={isLoginGroupModalOpen}
        onClose={() => {
          setIsLoginGroupModalOpen(false)
          setEditingGroup(null)
        }}
        onSave={() => {
          setIsLoginGroupModalOpen(false)
          setEditingGroup(null)
          setIsLoginGroupsOpen(true)
        }}
        onBack={() => {
          setIsLoginGroupsOpen(true)
        }}
        editGroup={editingGroup}
      />

      {/* Column Selector Modal — show/hide + pin + up/down reorder (same saved settings as desktop) */}
      {isColumnSelectorOpen && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end" onClick={() => setIsColumnSelectorOpen(false)}>
          {/* Scoped restyle of the shared ColumnChooserList to match the mobile Clients theme */}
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
              <button onClick={() => setIsColumnSelectorOpen(false)} aria-label="Close" className="w-10 h-10 flex-shrink-0 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-center">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                  <path d="M18 6L6 18M6 6l12 12" stroke="#0F172A" strokeWidth="2" strokeLinecap="round"/>
                </svg>
              </button>
            </div>

            <div className="c2-col-chooser flex-1 min-h-0 flex flex-col">
              <ColumnChooserList
                columns={columnConfig.map(({ key, label }) => ({ key, label }))}
                visibleColumns={visibleColumns}
                onToggle={(key) => setVisibleColumns(prev => ({ ...prev, [key]: !prev[key] }))}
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

      {/* View All Modal */}
      {showViewAllModal && (
        <div className="fixed inset-0 bg-white z-50 overflow-y-auto">
          <div className="sticky top-0 bg-white/90 backdrop-blur z-10">
            <div className="px-4 pt-4 pb-3 flex items-center justify-between gap-3">
              <button onClick={() => setShowViewAllModal(false)} className="w-12 h-12 flex-shrink-0 rounded-2xl bg-transparent border border-[#D5DEEA] flex items-center justify-center">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                  <path d="M15 18L9 12L15 6" stroke="#000" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>
              <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
                <div className="min-w-0">
                  <h1 className="text-[22px] leading-7 font-extrabold tracking-tight text-[#0F172A] truncate">Client Metrics</h1>
                  <p className="text-[12px] text-[#64748B] truncate">Overview of all your key figures</p>
                </div>
                <BrokerCreditSummary variant="header" />
              </div>
            </div>
          


<BrokerCreditSummary variant="desktop-header" />
</div>

          <div className="mx-4 mt-1 px-3 h-10 rounded-xl bg-transparent border border-[#D5DEEA] flex items-center justify-between">
            <div className="flex items-center gap-2 text-[12px] text-[#64748B]">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                <path d="M7 16V4M7 4L3 8M7 4L11 8M17 8V20M17 20L21 16M17 20L13 16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
              <span>Drag cards to reorder</span>
            </div>
            <button 
              onClick={() => {
                localStorage.removeItem(CARD_ORDER_KEY);
                setCardOrder([]);
              }}
              className="text-[#2563EB] text-[12px] font-bold"
            >
              Reset order
            </button>
          </div>

          <div className="px-4 pt-3 pb-6 space-y-2.5">
            {orderedCards.map((card, index) => {
              const isBeingDragged = dragStartLabel === card.label
              const isHoveredOver = touchHoverLabel === card.label

              return (
              <div
                key={card.label}
                draggable="true"
                data-card-label={card.label}
                data-card-index={index}
                className={`bg-transparent rounded-2xl px-3.5 py-3 border-[1.5px] cursor-move select-none ${
                  isBeingDragged 
                    ? 'opacity-60 scale-95 border-blue-400 shadow-xl' 
                    : isHoveredOver 
                      ? 'bg-blue-50 border-blue-500 scale-[1.03] shadow-lg ring-2 ring-blue-200' 
                      : 'border-white/90 shadow-[0_0_0_1px_rgba(148,163,184,0.28),0_4px_14px_rgba(37,99,235,0.06),inset_0_0_0_1px_rgba(255,255,255,0.35)]'
                }`}
                style={{ 
                  userSelect: 'none',
                  WebkitUserSelect: 'none',
                  WebkitTouchCallout: 'none',
                  touchAction: 'pan-y',
                  WebkitTapHighlightColor: 'transparent',
                  transition: 'all 0.2s cubic-bezier(0.4, 0, 0.2, 1)'
                }}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/plain', card.label)
                  setDragStartLabel(card.label)
                  e.currentTarget.classList.add('opacity-60')
                }}
                onDragEnd={(e) => {
                  e.currentTarget.classList.remove('opacity-60')
                  setDragStartLabel(null)
                  setTouchHoverLabel(null)
                }}
                onDragOver={(e) => {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                }}
                onDragEnter={(e) => {
                  e.preventDefault()
                  if (dragStartLabel && dragStartLabel !== card.label) {
                    setTouchHoverLabel(card.label)
                  }
                }}
                onDragLeave={(e) => {
                  if (e.currentTarget === e.target) {
                    setTouchHoverLabel(null)
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  const fromLabel = e.dataTransfer.getData('text/plain')
                  if (fromLabel && fromLabel !== card.label) {
                    swapOrder(fromLabel, card.label)
                  }
                  setTouchHoverLabel(null)
                  setDragStartLabel(null)
                }}
                onTouchStart={(e) => {
                  const touch = e.touches[0]
                  setTouchStartX(touch.clientX)
                  setTouchStartY(touch.clientY)
                  setDragStartLabel(null)
                  setTouchHoverLabel(null)
                }}
                onTouchMove={(e) => {
                  if (touchStartX === null || touchStartY === null) return

                  const touch = e.touches[0]
                  const deltaX = Math.abs(touch.clientX - touchStartX)
                  const deltaY = touch.clientY - touchStartY
                  const absDeltaY = Math.abs(deltaY)

                  // Allow vertical scrolling if moving primarily vertically
                  if (absDeltaY > deltaX && dragStartLabel === null) {
                    return
                  }

                  // Start drag on significant horizontal movement
                  if (deltaX > 8 && absDeltaY < 20 && dragStartLabel === null) {
                    e.preventDefault()
                    setDragStartLabel(card.label)
                    if (window.navigator.vibrate) {
                      window.navigator.vibrate(40)
                    }
                    return
                  }

                  // Continue drag
                  if (dragStartLabel) {
                    e.preventDefault()

                    // Find element at touch position
                    const element = document.elementFromPoint(touch.clientX, touch.clientY)
                    if (!element) return

                    const targetCard = element.closest('[data-card-label]')
                    if (targetCard) {
                      const targetLabel = targetCard.getAttribute('data-card-label')
                      if (targetLabel && targetLabel !== dragStartLabel) {
                        setTouchHoverLabel(targetLabel)
                      } else if (targetLabel === dragStartLabel) {
                        setTouchHoverLabel(null)
                      }
                    } else {
                      setTouchHoverLabel(null)
                    }
                  }
                }}
                onTouchEnd={() => {
                  if (dragStartLabel && touchHoverLabel && dragStartLabel !== touchHoverLabel) {
                    swapOrder(dragStartLabel, touchHoverLabel)
                    if (window.navigator.vibrate) {
                      window.navigator.vibrate([25, 15, 25])
                    }
                  }

                  setDragStartLabel(null)
                  setTouchHoverLabel(null)
                  setTouchStartX(null)
                  setTouchStartY(null)
                }}
                onTouchCancel={() => {
                  setDragStartLabel(null)
                  setTouchHoverLabel(null)
                  setTouchStartX(null)
                  setTouchStartY(null)
                }}
              >
                <div className="flex items-start justify-between">
                  <div className="flex-1">
                    <div className="text-[12px] font-medium text-[#334155] mb-1">{card.label}</div>
                    <div className="flex items-baseline gap-1.5">
                      {card.isArrow && card.numericValue > 0 && (
                        <svg width="12" height="12" viewBox="0 0 8 8" className="flex-shrink-0">
                          <polygon points="4,0 8,8 0,8" fill="#16A34A"/>
                        </svg>
                      )}
                      {card.isArrow && card.numericValue < 0 && (
                        <svg width="12" height="12" viewBox="0 0 8 8" className="flex-shrink-0">
                          <polygon points="4,8 0,0 8,0" fill="#DC2626"/>
                        </svg>
                      )}
                      {card.isArrow && card.numericValue === 0 && (
                        <svg width="12" height="12" viewBox="0 0 8 8" className="flex-shrink-0">
                          <polygon points="4,0 8,8 0,8" fill="#000000"/>
                        </svg>
                      )}
                      <span className={`text-xl font-bold ${card.isArrow && card.numericValue > 0 ? 'text-[#16A34A]' : card.isArrow && card.numericValue < 0 ? 'text-[#DC2626]' : 'text-black'}`}>
                        {card.value === '' || card.value === undefined ? '0.00' : card.value}
                      </span>
                    </div>
                  </div>
                  <div className={`w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 p-2 ${card.isArrow && card.numericValue > 0 ? 'bg-[#DCFCE7]' : card.isArrow && card.numericValue < 0 ? 'bg-[#FEE2E2]' : 'bg-[#DBEAFE]'}`}>
                    <img 
                      src={getCardIcon(card.label)} 
                      alt={card.label}
                      className="w-8 h-8"
                      style={{ filter: 'brightness(0) saturate(100%) invert(27%) sepia(97%) saturate(1500%) hue-rotate(213deg) brightness(100%)' }}
                      onError={(e) => {
                        // Fallback to default icon if image fails to load
                        e.target.style.display = 'none'
                      }}
                    />
                  </div>
                </div>
              </div>
            )})}
          </div>
        </div>
      )}

      {/* Client Details Mobile Modal */}
      {selectedClient && (
        <ClientDetailsMobileModal
          client={selectedClient}
          onClose={() => setSelectedClient(null)}
          allPositionsCache={cachedPositions}
          allOrdersCache={orders}
        />
      )}
    </div>
  )
}
