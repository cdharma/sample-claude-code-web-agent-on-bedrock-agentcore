import { useEffect, useState, useRef, useMemo } from 'react'
import { Plus, Circle, RefreshCw, ChevronDown, ChevronRight } from 'lucide-react'
import { createAPIClient } from '../api/client'
import { getAgentCoreSessionId } from '../utils/authUtils'
import { formatRelativeTime, compareDates, getDateGroup } from '../utils/dateUtils'

function SessionList({ serverUrl, currentSessionId, onSessionSelect, onNewSession, cwd, disabled, isActive, currentProject, refreshTrigger }) {
  const [sessions, setSessions] = useState([])
  const [activeSessions, setActiveSessions] = useState(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState(new Set())
  const [loading, setLoading] = useState(false)
  const apiClientRef = useRef(null)
  const previousActiveRef = useRef(false)

  // Function to fetch sessions
  const fetchSessions = async () => {
    if (!apiClientRef.current) return

    setLoading(true)
    try {
      // Fetch available sessions from disk
      const availableData = await apiClientRef.current.listAvailableSessions(cwd)

      // Filter out empty sessions (no messages or only warmup)
      // BUT keep active sessions even if they have no messages yet
      const filteredSessions = (availableData.sessions || []).filter(session => {
        // Always show active (in-memory) sessions, even if message_count is 0
        if (session.active === true) return true

        // For persisted sessions, skip if no messages
        if (session.message_count === 0) return false

        // Skip sessions with only one message that is "Warmup"
        if (session.message_count === 1 &&
            session.first_message &&
            session.first_message.trim().toLowerCase() === 'warmup') {
          return false
        }

        return true
      })

      setSessions(filteredSessions)

      // Fetch active sessions to mark them with indicator
      const activeData = await apiClientRef.current.listSessions(cwd)
      const activeIds = new Set(activeData.sessions.map(s => s.session_id))
      setActiveSessions(activeIds)

      // Sort strictly by modified time, newest first. Active sessions are NOT
      // floated to the top: doing so pushed a newer inactive session below an
      // older active one, and date grouping requires chronological order to
      // stack correctly. The dot indicator already marks active sessions.
      setSessions(prev => [...prev].sort((a, b) => compareDates(a.modified, b.modified)))
    } catch (error) {
      console.error('Failed to fetch sessions:', error)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    // Don't fetch sessions if disabled
    if (disabled) {
      setSessions([])
      setActiveSessions(new Set())
      return
    }

    if (!serverUrl) return

    // Create or update API client when serverUrl changes
    const initApiClient = async () => {
      if (!apiClientRef.current || apiClientRef.current.baseUrl !== serverUrl) {
        const agentCoreSessionId = await getAgentCoreSessionId(currentProject)
        apiClientRef.current = createAPIClient(serverUrl, agentCoreSessionId)
      }
    }
    initApiClient()

    // Initial fetch
    fetchSessions()

    // Refresh session list every 30 seconds when page is visible
    let interval = null
    const startInterval = () => {
      if (!document.hidden && !interval) {
        interval = setInterval(fetchSessions, 30000)
      }
    }

    const stopInterval = () => {
      if (interval) {
        clearInterval(interval)
        interval = null
      }
    }

    // Handle visibility change - stop polling when page is hidden
    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopInterval()
      } else {
        fetchSessions()
        startInterval()
      }
    }

    // Also refresh on window focus (when user comes back to the tab)
    const handleFocus = () => {
      fetchSessions()
    }

    startInterval()
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', handleFocus)

    return () => {
      stopInterval()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleFocus)
    }
  }, [serverUrl, cwd, disabled, currentSessionId])

  // Auto-refresh when tab becomes active
  useEffect(() => {
    if (disabled) {
      previousActiveRef.current = isActive
      return
    }

    // Check if tab just became active (transition from false to true)
    if (isActive && !previousActiveRef.current) {
      // Use a small delay to ensure apiClient is initialized
      const timer = setTimeout(() => {
        if (apiClientRef.current) {
          fetchSessions()
        }
      }, 100)

      // Update previous active state immediately
      previousActiveRef.current = isActive

      return () => clearTimeout(timer)
    }

    // Update previous active state
    previousActiveRef.current = isActive
  }, [isActive, disabled])

  // Refresh when refreshTrigger changes (messages changed)
  useEffect(() => {
    if (disabled || !refreshTrigger) return

    console.log('🔄 Refresh trigger changed - refreshing session list')
    if (apiClientRef.current) {
      fetchSessions()
    }
  }, [refreshTrigger, disabled])

  // Stack sessions into calendar-day groups. `sessions` is already sorted
  // newest-first, so groups and their contents come out in order.
  const dateGroups = useMemo(() => {
    const groups = []
    const byKey = new Map()

    for (const session of sessions) {
      const { key, label, sortValue } = getDateGroup(session.modified)
      let group = byKey.get(key)
      if (!group) {
        group = { key, label, sortValue, sessions: [] }
        byKey.set(key, group)
        groups.push(group)
      }
      group.sessions.push(session)
    }

    return groups.sort((a, b) => b.sortValue - a.sortValue)
  }, [sessions])

  // Only collapsed groups are tracked, so new days are expanded by default
  // and a group the user collapsed stays collapsed across refreshes.
  const toggleGroup = (key) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      next.has(key) ? next.delete(key) : next.add(key)
      return next
    })
  }

  return (
    <div className="session-list">
      <div className="session-list-header">
        <h2>Sessions</h2>
        <div className="session-list-header-actions">
          <button
            className="btn-icon btn-small"
            onClick={fetchSessions}
            disabled={disabled || loading}
            title="Refresh sessions"
          >
            <RefreshCw size={14} className={loading ? 'spinning' : ''} />
          </button>
          <button
            className="btn btn-primary btn-sm"
            onClick={onNewSession}
            title="Create new session"
          >
            <Plus size={16} /> New
          </button>
        </div>
      </div>

      {loading && sessions.length === 0 ? (
        <div className="session-list-loading">Loading...</div>
      ) : sessions.length === 0 ? (
        <div className="session-list-empty">No sessions found</div>
      ) : (
        <div className="session-list-items">
          {dateGroups.map((group) => {
            const isCollapsed = collapsedGroups.has(group.key)
            // Surface a hidden active/current session so a collapsed group
            // doesn't conceal the session the user is actually in.
            const hasCurrent = group.sessions.some(s => s.session_id === currentSessionId)

            return (
              <div key={group.key} className="session-date-group">
                <button
                  className="session-date-header"
                  onClick={() => toggleGroup(group.key)}
                  title={isCollapsed ? `Expand ${group.label}` : `Collapse ${group.label}`}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <span className="session-date-label">{group.label}</span>
                  <span className="session-date-count">{group.sessions.length}</span>
                  {isCollapsed && hasCurrent && (
                    <Circle size={8} className="active-indicator" fill="currentColor" title="Contains the current session" />
                  )}
                </button>

                {!isCollapsed && group.sessions.map((session) => {
                  const isActive = activeSessions.has(session.session_id)
                  const isCurrentSession = session.session_id === currentSessionId

                  return (
                    <div
                      key={session.session_id}
                      className={`session-item ${isCurrentSession ? 'current' : ''}`}
                      onClick={() => onSessionSelect(session.session_id)}
                    >
                      <div className="session-item-header">
                        <div className="session-preview-wrapper">
                          {isActive && <Circle size={8} className="active-indicator" fill="currentColor" title="Active session" />}
                          <span className="session-preview-title" title={session.preview}>
                            {session.preview}
                          </span>
                        </div>
                        <span className="session-project" title={session.project}>
                          {session.project}
                        </span>
                      </div>
                      <div className="session-item-info">
                        <span className="session-id-small" title={session.session_id}>
                          {session.session_id}
                        </span>
                        <span className="session-time" title={session.modified}>
                          {formatRelativeTime(session.modified)}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default SessionList
