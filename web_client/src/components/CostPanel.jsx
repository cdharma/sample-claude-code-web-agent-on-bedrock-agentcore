import { useState, useEffect, useRef } from 'react'
import {
  DollarSign,
  RefreshCw,
  ChevronRight,
  ChevronDown,
  FolderOpen,
  MessageSquare,
  Cpu
} from 'lucide-react'
import { createAPIClient } from '../api/client'
import { getAgentCoreSessionId } from '../utils/authUtils'
import { formatRelativeTime } from '../utils/dateUtils'
import './CostPanel.css'

const DEFAULT_WORKSPACE_LABEL = 'Default Workspace'

/**
 * Format a USD amount to 4 decimal places.
 *
 * Per-message costs are often fractions of a cent, so 2 decimals would round
 * distinct values to the same figure (or to $0.00) and the levels of the tree
 * would visibly fail to add up.
 */
function formatCost(value) {
  return `$${(Number(value) || 0).toFixed(4)}`
}

/** Strip the provider/inference-profile prefix so the model reads cleanly in a narrow panel. */
function shortModelName(model) {
  if (!model) return 'unknown'
  return model.replace(/^(global|us|eu|apac)\./, '').replace(/^anthropic\./, '')
}

/**
 * Group flat usage records into project -> session -> message -> turns.
 *
 * Records are one item per assistant turn; cost is carried on the final turn of
 * each message (see backend/core/usage_tracker.py), so summing cost_usd at any
 * level is correct and never double counts.
 */
function groupUsage(items) {
  const projects = new Map()

  for (const item of items) {
    const projectName = item.project || DEFAULT_WORKSPACE_LABEL
    const sessionId = item.session_id || 'unknown'
    const messageSeq = Number(item.message_seq) || 0
    const cost = Number(item.cost_usd) || 0

    if (!projects.has(projectName)) {
      projects.set(projectName, { name: projectName, cost: 0, turns: 0, sessions: new Map() })
    }
    const project = projects.get(projectName)
    project.cost += cost
    project.turns += 1

    if (!project.sessions.has(sessionId)) {
      project.sessions.set(sessionId, {
        sessionId,
        cost: 0,
        turns: 0,
        lastActivity: item.created_at,
        messages: new Map()
      })
    }
    const session = project.sessions.get(sessionId)
    session.cost += cost
    session.turns += 1
    if (item.created_at > (session.lastActivity || '')) {
      session.lastActivity = item.created_at
    }

    if (!session.messages.has(messageSeq)) {
      session.messages.set(messageSeq, { messageSeq, cost: 0, turns: [] })
    }
    const message = session.messages.get(messageSeq)
    message.cost += cost
    message.turns.push(item)
  }

  // Materialise the maps into sorted arrays: costliest project first, newest session
  // first, and message turns in chronological order.
  return Array.from(projects.values())
    .map(project => ({
      ...project,
      sessions: Array.from(project.sessions.values())
        .map(session => ({
          ...session,
          messages: Array.from(session.messages.values())
            .sort((a, b) => a.messageSeq - b.messageSeq)
            .map(message => ({
              ...message,
              turns: message.turns.sort(
                (a, b) => (Number(a.turn_seq) || 0) - (Number(b.turn_seq) || 0)
              )
            }))
        }))
        .sort((a, b) => (b.lastActivity || '').localeCompare(a.lastActivity || ''))
    }))
    .sort((a, b) => b.cost - a.cost)
}

function CostPanel({ serverUrl, userId, disabled, isActive, currentProject }) {
  const [projects, setProjects] = useState([])
  const [totals, setTotals] = useState({ cost: 0, turns: 0, sessions: 0 })
  const [modelTotals, setModelTotals] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [expandedProjects, setExpandedProjects] = useState(new Set())
  const [expandedSessions, setExpandedSessions] = useState(new Set())
  const apiClientRef = useRef(null)
  const previousActiveRef = useRef(false)

  useEffect(() => {
    if (disabled) return

    const initApiClient = async () => {
      if (serverUrl && (!apiClientRef.current || apiClientRef.current.baseUrl !== serverUrl)) {
        const agentCoreSessionId = await getAgentCoreSessionId(currentProject)
        apiClientRef.current = createAPIClient(serverUrl, agentCoreSessionId)
      }
    }
    initApiClient()
  }, [serverUrl, disabled, currentProject])

  // Load when the tab becomes active
  useEffect(() => {
    if (disabled) {
      previousActiveRef.current = isActive
      return
    }

    if (isActive && !previousActiveRef.current) {
      const timer = setTimeout(() => loadUsage(), 100)
      previousActiveRef.current = isActive
      return () => clearTimeout(timer)
    }

    previousActiveRef.current = isActive
  }, [isActive, disabled, userId])

  const loadUsage = async () => {
    if (!userId) {
      setError('Not signed in')
      return
    }

    // The API client is created by an effect that may not have resolved yet.
    if (!apiClientRef.current) {
      const agentCoreSessionId = await getAgentCoreSessionId(currentProject)
      apiClientRef.current = createAPIClient(serverUrl, agentCoreSessionId)
    }

    setLoading(true)
    setError(null)

    try {
      const data = await apiClientRef.current.getUsageRecords(userId)
      const items = data.items || []
      const grouped = groupUsage(items)

      setProjects(grouped)
      setTotals({
        cost: Number(data.total_cost_usd) || 0,
        turns: items.length,
        sessions: data.session_count || 0
      })

      const byModel = new Map()
      for (const item of items) {
        const model = shortModelName(item.model)
        byModel.set(model, (byModel.get(model) || 0) + (Number(item.cost_usd) || 0))
      }
      setModelTotals(
        Array.from(byModel.entries())
          .map(([model, cost]) => ({ model, cost }))
          .sort((a, b) => b.cost - a.cost)
      )

      // Expand the project being worked on so the view is useful immediately.
      if (grouped.length > 0) {
        const preferred =
          grouped.find(p => p.name === (currentProject || DEFAULT_WORKSPACE_LABEL)) || grouped[0]
        setExpandedProjects(new Set([preferred.name]))
      }
    } catch (err) {
      console.error('Failed to load usage:', err)
      setError(err.message)
      setProjects([])
    } finally {
      setLoading(false)
    }
  }

  const toggle = (set, key) => {
    const next = new Set(set)
    next.has(key) ? next.delete(key) : next.add(key)
    return next
  }

  return (
    <div className="cost-panel">
      <div className="cost-panel-header">
        <h2>
          <DollarSign size={16} /> Cost
        </h2>
        <button
          className="btn-icon btn-small"
          onClick={loadUsage}
          disabled={disabled || loading}
          title="Refresh cost data"
        >
          <RefreshCw size={14} className={loading ? 'spinning' : ''} />
        </button>
      </div>

      {error && <div className="cost-error">{error}</div>}

      <div className="cost-total-card">
        <span className="cost-total-label">Total spend</span>
        <span className="cost-total-value">{formatCost(totals.cost)}</span>
        <span className="cost-total-meta">
          {totals.sessions} session{totals.sessions === 1 ? '' : 's'} · {totals.turns} turn
          {totals.turns === 1 ? '' : 's'}
        </span>
      </div>

      {modelTotals.length > 0 && (
        <div className="cost-model-list">
          {modelTotals.map(({ model, cost }) => (
            <div key={model} className="cost-model-row" title={model}>
              <Cpu size={12} />
              <span className="cost-model-name">{model}</span>
              <span className="cost-model-value">{formatCost(cost)}</span>
            </div>
          ))}
        </div>
      )}

      <div className="cost-tree">
        {loading && projects.length === 0 ? (
          <div className="cost-empty">
            <RefreshCw size={20} className="spinning" />
            <p>Loading cost data...</p>
          </div>
        ) : projects.length === 0 ? (
          <div className="cost-empty">
            <DollarSign size={40} style={{ opacity: 0.3 }} />
            <p>No cost data yet</p>
            <small>Send a message to start tracking spend</small>
          </div>
        ) : (
          projects.map(project => {
            const projectOpen = expandedProjects.has(project.name)

            return (
              <div key={project.name} className="cost-project">
                <button
                  className="cost-row cost-row-project"
                  onClick={() => setExpandedProjects(prev => toggle(prev, project.name))}
                >
                  {projectOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <FolderOpen size={14} />
                  <span className="cost-row-label" title={project.name}>
                    {project.name}
                  </span>
                  <span className="cost-row-value">{formatCost(project.cost)}</span>
                </button>

                {projectOpen &&
                  project.sessions.map(session => {
                    const sessionKey = `${project.name}/${session.sessionId}`
                    const sessionOpen = expandedSessions.has(sessionKey)

                    return (
                      <div key={sessionKey} className="cost-session">
                        <button
                          className="cost-row cost-row-session"
                          onClick={() => setExpandedSessions(prev => toggle(prev, sessionKey))}
                        >
                          {sessionOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          <MessageSquare size={12} />
                          <span className="cost-row-label cost-session-id" title={session.sessionId}>
                            {session.sessionId.slice(0, 8)}
                          </span>
                          <span className="cost-row-value">{formatCost(session.cost)}</span>
                        </button>

                        {sessionOpen && (
                          <>
                            {session.lastActivity && (
                              <div className="cost-session-meta">
                                {session.messages.length} message
                                {session.messages.length === 1 ? '' : 's'} ·{' '}
                                {formatRelativeTime(session.lastActivity)}
                              </div>
                            )}
                            {session.messages.map(message => (
                              <div key={message.messageSeq} className="cost-message">
                                <div className="cost-row cost-row-message">
                                  <span className="cost-row-label">
                                    Message {message.messageSeq}
                                  </span>
                                  <span className="cost-row-value">
                                    {formatCost(message.cost)}
                                  </span>
                                </div>
                                {message.turns.map(turn => (
                                  <div key={turn.sk} className="cost-turn">
                                    <span className="cost-turn-label">
                                      turn {turn.turn_seq}
                                    </span>
                                    <span className="cost-turn-model" title={turn.model}>
                                      {shortModelName(turn.model)}
                                    </span>
                                    <span className="cost-turn-tokens">
                                      {turn.output_tokens != null
                                        ? `${turn.output_tokens} out`
                                        : ''}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            ))}
                          </>
                        )}
                      </div>
                    )
                  })}
              </div>
            )
          })
        )}
      </div>

      <p className="cost-footnote">
        Cost is reported once per message by the agent SDK and attributed to that
        message's final turn.
      </p>
    </div>
  )
}

export default CostPanel
