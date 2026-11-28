import GroupContext from './groupContextStore'
import { useState, useEffect, useCallback, useRef } from 'react'
import { brokerAPI } from '../services/api'





// Helper: serialize groups list to the API format
const toApiFilters = (groups) =>
  groups.map(g => ({
    name: g.name,
    loginIds: (g.loginIds || []).map(String),
    range: g.range || null,
    createdAt: g.createdAt || new Date().toISOString(),
    updatedAt: g.updatedAt || new Date().toISOString()
  }))

// Helper: parse API response into internal group objects
const fromApiFilters = (filters) => {
  if (!Array.isArray(filters)) return []
  return filters.map(f => ({
    name: f.name,
    loginIds: Array.isArray(f.loginIds) ? f.loginIds : [],
    range: f.range || null,
    createdAt: f.createdAt || new Date().toISOString(),
    updatedAt: f.updatedAt || new Date().toISOString()
  }))
}

// Helper: extract groups array from different API response envelopes
const extractFiltersArray = (res) => {
  if (Array.isArray(res)) return res
  const candidates = [
    res?.filters,
    res?.data?.filters,
    res?.data?.savedFilters,
    res?.savedFilters,
    res?.items,
    res?.data?.items,
    res?.data
  ]
  for (const c of candidates) {
    if (Array.isArray(c)) return c
  }
  return []
}

export const GroupProvider = ({ children }) => {
  // API is the single source of truth for groups.
  const [groups, setGroups] = useState([])
  const groupsRef = useRef([])

  // Track whether the initial API fetch has completed
  const [groupsLoaded, setGroupsLoaded] = useState(false)

  // Ref for debouncing the PUT call (avoid hammering on rapid mutations)
  const syncTimerRef = useRef(null)
  // Guard to avoid syncing immediately after first API hydration.
  const hasHydratedRef = useRef(false)
  // Guard to skip the effect-driven debounced sync right after explicit immediate mutation sync.
  const skipNextDebouncedSyncRef = useRef(false)
  // Timestamp used to avoid immediate API re-fetch overriding fresh local mutations.
  const lastLocalMutationAtRef = useRef(0)
  // True only after the initial GET succeeded with the server's real list. Mutations
  // must never PUT before this, or a failed load would overwrite server groups.
  const hydratedFromApiRef = useRef(false)

  // Track active group per module — cleared on page refresh
  const [activeGroupFilters, setActiveGroupFilters] = useState({})

  useEffect(() => {
    groupsRef.current = groups
  }, [groups])

  const refreshGroups = useCallback(async (options = {}) => {
    // If user just created/edited/deleted a group, briefly trust local state
    // to avoid a GET response overwriting pending fresh changes.
    if (Date.now() - lastLocalMutationAtRef.current < 1500) {
      return groupsRef.current
    }
    try {
      const mutationAtStart = lastLocalMutationAtRef.current
      const res = await brokerAPI.getSavedFilters()
      if (lastLocalMutationAtRef.current !== mutationAtStart) return groupsRef.current
      const raw = extractFiltersArray(res)
      const loaded = fromApiFilters(raw)
      skipNextDebouncedSyncRef.current = true
      hydratedFromApiRef.current = true
      groupsRef.current = loaded
      setGroups(loaded)
      console.log('[Groups] Refreshed from API:', loaded.length, 'groups')
      return loaded
    } catch (err) {
      console.warn('[Groups] Refresh failed:', err?.message)
      if (options.throwOnError) throw err
      return groupsRef.current
    }
  }, [])

  // ── API: load groups on mount / on login ──────────────────────────────────
  useEffect(() => {
    let cancelled = false
    let attempts = 0
    let timer = null
    const MAX_ATTEMPTS = 5

    const hasToken = () => { try { return !!localStorage.getItem('access_token') } catch { return false } }

    const load = async () => {
      // Don't fire before the auth token exists — the request would 401 and the
      // groups would look empty until a manual refresh.
      if (!hasToken()) {
        if (!cancelled && attempts < MAX_ATTEMPTS) { attempts += 1; timer = setTimeout(load, 300) }
        return
      }
      try {
        const res = await brokerAPI.getSavedFilters()
        if (cancelled) return
        const raw = extractFiltersArray(res)
        const loaded = fromApiFilters(raw)
        setGroups(loaded)
        console.log('[Groups] Loaded from API:', loaded.length, 'groups')
        // Only mark loaded (which arms the auto-sync) after a real successful read,
        // so a failed first load never lets a later mutation PUT an empty list.
        hydratedFromApiRef.current = true
        setGroupsLoaded(true)
      } catch (err) {
        attempts += 1
        console.warn(`[Groups] Failed to load from API (attempt ${attempts}/${MAX_ATTEMPTS}):`, err?.message)
        // Keep existing in-memory groups; do NOT wipe them on a failed read.
        if (!cancelled && attempts < MAX_ATTEMPTS) {
          timer = setTimeout(load, 800 * attempts)
        }
        // groupsLoaded stays false on persistent failure, so syncToApi stays disarmed.
      }
    }

    // Re-run the load whenever a fresh login completes (covers logout -> login).
    const onLogin = () => {
      attempts = 0
      hydratedFromApiRef.current = false
      setGroupsLoaded(false)
      if (timer) clearTimeout(timer)
      load()
    }
    window.addEventListener('auth:login', onLogin)

    load()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      window.removeEventListener('auth:login', onLogin)
    }
  }, [])

  // ── API: persist groups whenever they change (debounced 400 ms) ───────────
  const syncToApi = useCallback((nextGroups, options = {}) => {
    const immediate = options.immediate === true
    const doSync = async () => {
      if (!hydratedFromApiRef.current) {
        console.warn('[Groups] Skipped sync: groups not yet loaded from API, refusing to overwrite server state')
        return
      }
      try {
        await brokerAPI.putSavedFilters(toApiFilters(nextGroups))
        console.log('[Groups] Synced to API:', nextGroups.length, 'groups')
      } catch (err) {
        console.warn('[Groups] Failed to sync to API:', err?.message)
      }
    }

    if (syncTimerRef.current) clearTimeout(syncTimerRef.current)
    if (immediate) {
      void doSync()
      return
    }

    syncTimerRef.current = setTimeout(async () => {
      await doSync()
    }, 400)
  }, [])

  // Trigger API sync whenever groups state changes
  useEffect(() => {
    if (!groupsLoaded) return // Don't overwrite API data before first load
    if (!hasHydratedRef.current) {
      hasHydratedRef.current = true
      return
    }
    if (skipNextDebouncedSyncRef.current) {
      skipNextDebouncedSyncRef.current = false
      return
    }
    syncToApi(groups)
  }, [groups, groupsLoaded, syncToApi])

  // ── Mutations ─────────────────────────────────────────────────────────────

  const createGroup = (groupName, loginIds) => {
    if (!groupName.trim()) { console.error('Group name cannot be empty'); return false }
    if (!Array.isArray(loginIds) || loginIds.length === 0) { console.error('Login IDs must be a non-empty array'); return false }
    if (groups.some(g => g.name === groupName.trim())) { console.error('Group name already exists'); return false }

    const newGroup = {
      name: groupName.trim(),
      loginIds: [...new Set(loginIds)],
      range: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    const nextGroups = [...groupsRef.current, newGroup]
    lastLocalMutationAtRef.current = Date.now()
    skipNextDebouncedSyncRef.current = true
    setGroups(nextGroups)
    syncToApi(nextGroups, { immediate: true })
    console.log('Group created:', newGroup)
    return true
  }

  const createRangeGroup = (groupName, fromValue, toValue) => {
    if (!groupName.trim()) { console.error('Group name cannot be empty'); return false }
    const from = parseInt(fromValue)
    const to = parseInt(toValue)
    if (isNaN(from) || isNaN(to) || from > to) { console.error('Invalid range values'); return false }
    if (groups.some(g => g.name === groupName.trim())) { console.error('Group name already exists'); return false }

    const newGroup = {
      name: groupName.trim(),
      loginIds: [],
      range: { from, to },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    const nextGroups = [...groupsRef.current, newGroup]
    lastLocalMutationAtRef.current = Date.now()
    skipNextDebouncedSyncRef.current = true
    setGroups(nextGroups)
    syncToApi(nextGroups, { immediate: true })
    console.log('Range group created:', newGroup)
    return true
  }

  const updateGroup = (oldGroupName, newGroupName, newLoginIds = null, newRange = null) => {
    if (newGroupName !== oldGroupName && groups.some(g => g.name === newGroupName.trim())) {
      console.error('Group name already exists'); return false
    }

    const nextGroups = groupsRef.current.map(g => {
      if (g.name !== oldGroupName) return g
      const updated = { ...g, name: newGroupName.trim(), updatedAt: new Date().toISOString() }
      if (newRange) { updated.range = newRange; updated.loginIds = [] }
      else if (newLoginIds) { updated.loginIds = [...new Set(newLoginIds)]; updated.range = null }
      return updated
    })

    lastLocalMutationAtRef.current = Date.now()
    skipNextDebouncedSyncRef.current = true
    setGroups(nextGroups)
    syncToApi(nextGroups, { immediate: true })

    if (oldGroupName !== newGroupName) {
      setActiveGroupFilters(prev => {
        const next = { ...prev }
        Object.keys(next).forEach(mod => { if (next[mod] === oldGroupName) next[mod] = newGroupName })
        return next
      })
    }
    console.log('Group updated:', oldGroupName, '->', newGroupName)
    return true
  }

  const deleteGroup = (groupName) => {
    const nextGroups = groupsRef.current.filter(g => g.name !== groupName)
    lastLocalMutationAtRef.current = Date.now()
    skipNextDebouncedSyncRef.current = true
    setGroups(nextGroups)
    syncToApi(nextGroups, { immediate: true })
    setActiveGroupFilters(prev => {
      const next = { ...prev }
      Object.keys(next).forEach(mod => { if (next[mod] === groupName) next[mod] = null })
      return next
    })
    console.log('Group deleted:', groupName)
    return true
  }

  // ── Read-only helpers ─────────────────────────────────────────────────────

  const setActiveGroupFilter = (moduleName, groupName) => {
    setActiveGroupFilters(prev => ({
      ...prev,
      clients: groupName, positions: groupName, client2: groupName,
      pendingorders: groupName, 'pending-orders': groupName,
      marginlevel: groupName, 'margin-level': groupName,
      livedealing: groupName, 'live-dealing': groupName,
      clientpercentage: groupName, 'client-percentage': groupName,
      'ib-commissions': groupName,
      'deals-report': groupName,
      'credit-report': groupName,
      'agent-details-report': groupName,
      'deposit-withdrawal-report': groupName,
      'settlement-report': groupName,
      bills: groupName,
      exchange: groupName, 'reports-exchange': groupName,
      [moduleName]: groupName
    }))
  }

  const getActiveGroupFilter = useCallback((moduleName) => activeGroupFilters[moduleName] || null, [activeGroupFilters])

  // Memoised: pages key effects on these helpers, so a fresh identity on every
  // provider render used to look like a "group changed" event (resetting paging).
  const getGroupLogins = useCallback((groupName) => {
    const group = groups.find(g => g.name === groupName)
    if (!group) return []
    if (group.range) {
      const from = Number(group.range.from), to = Number(group.range.to)
      if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return []
      const logins = []
      for (let i = from; i <= to; i++) logins.push(i)
      return logins
    }
    return Array.isArray(group.loginIds) ? group.loginIds : []
  }, [groups])

  const isLoginInActiveGroup = useCallback((login, moduleName) => {
    const activeFilter = activeGroupFilters[moduleName]
    if (!activeFilter) return true
    const group = groups.find(g => g.name === activeFilter)
    if (!group) return false
    if (group.range) {
      const loginNum = Number(login), from = Number(group.range.from), to = Number(group.range.to)
      if (!Number.isFinite(loginNum) || !Number.isFinite(from) || !Number.isFinite(to)) return false
      return loginNum >= from && loginNum <= to
    }
    return group.loginIds.includes(String(login)) || group.loginIds.includes(Number(login))
  }, [activeGroupFilters, groups])

  const filterByActiveGroup = useCallback((items, loginField = 'login', moduleName) => {
    const activeFilter = activeGroupFilters[moduleName]
    if (!activeFilter) return items
    return items.filter(item => isLoginInActiveGroup(item[loginField], moduleName))
  }, [activeGroupFilters, isLoginInActiveGroup])

  const generateLoginRange = (rangeString) => {
    try {
      const parts = rangeString.split(',').map(s => s.trim())
      if (parts.length !== 2) return []
      const start = parseInt(parts[0]), count = parseInt(parts[1])
      if (isNaN(start) || isNaN(count) || count <= 0) return []
      const logins = []
      for (let i = start; i < start + count; i++) logins.push(i)
      return logins
    } catch (error) {
      console.error('Error generating login range:', error)
      return []
    }
  }

  const value = {
    groups, groupsLoaded, activeGroupFilters,
    setActiveGroupFilter, getActiveGroupFilter,
    createGroup, createRangeGroup, updateGroup, deleteGroup,
    getGroupLogins, isLoginInActiveGroup, filterByActiveGroup, generateLoginRange,
    refreshGroups
  }

  return (
    <GroupContext.Provider value={value}>
      {children}
    </GroupContext.Provider>
  )
}
