'use client'

import { useState, useEffect, Fragment } from 'react'
import { supabase } from '../lib/supabase'
import { TRAINING_ROLES, NO_ROLE_TRAINING_TEXT, formatWeekRange } from '../lib/trainingUtils'

// ── Shared styles (matching BiannualSurvey / page.js conventions) ────────────
const S = {
  card: {
    background: 'var(--surface)',
    border: '1px solid var(--border)',
    borderRadius: '12px',
    padding: '1.5rem',
  },
  label: {
    display: 'block',
    fontSize: '0.8rem',
    color: 'var(--muted)',
    marginBottom: '0.4rem',
    textTransform: 'uppercase',
    letterSpacing: '0.05em',
  },
}

// ── Linkify ──────────────────────────────────────────────────────────────────
// Turns plain text into text with clickable links. Used by the volunteer-facing
// weekly training so admins can paste links into the editor and volunteers can
// tap them.
//
// Supported (all opened in a new tab):
//   • Markdown-style links:  [Sign-in sheet](https://example.com/sheet)
//   • Bare URLs:             https://example.com/page   or   www.example.com
//   • Email addresses:       volunteers@example.org  (opens a mailto: link)
//
// Only http(s) and mailto links are ever rendered as anchors, so text like
// "javascript:..." can never become a clickable link. Line breaks and spacing
// are preserved by the parent's `whiteSpace: 'pre-wrap'`.

const TOKEN_RE = new RegExp(
  [
    '\\[([^\\]\\n]+)\\]\\(((?:https?:\\/\\/|mailto:)[^\\s)]+)\\)', // 1,2: [label](url)
    '((?:https?:\\/\\/|www\\.)[^\\s<]+)',                          // 3: bare URL
    '([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})',           // 4: email
  ].join('|'),
  'g'
)

const linkStyle = {
  color: 'var(--accent)',
  textDecoration: 'underline',
  textUnderlineOffset: '2px',
  wordBreak: 'break-word',
  overflowWrap: 'anywhere',
}

// Bare URLs often swallow sentence punctuation, e.g. "see https://x.com/a)."
// Peel off trailing punctuation (and unbalanced closing parens) back to text.
function splitTrailingPunctuation(url) {
  let trailing = ''
  while (url.length) {
    const last = url[url.length - 1]
    if (/[.,;:!?'"”’]/.test(last)) {
      trailing = last + trailing
      url = url.slice(0, -1)
    } else if (last === ')' && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
      trailing = last + trailing
      url = url.slice(0, -1)
    } else {
      break
    }
  }
  return [url, trailing]
}

function Anchor({ href, children }) {
  const external = /^https?:/i.test(href)
  return (
    <a
      href={href}
      {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      style={linkStyle}
    >
      {children}
    </a>
  )
}

function Linkify({ text }) {
  if (!text) return null
  const str = String(text)
  const out = []
  let lastIndex = 0
  let key = 0
  TOKEN_RE.lastIndex = 0

  let m
  while ((m = TOKEN_RE.exec(str)) !== null) {
    if (m.index > lastIndex) out.push(str.slice(lastIndex, m.index))

    if (m[1] && m[2]) {
      out.push(<Anchor key={key++} href={m[2]}>{m[1]}</Anchor>)
    } else if (m[3]) {
      const [url, trailing] = splitTrailingPunctuation(m[3])
      const href = /^www\./i.test(url) ? `https://${url}` : url
      out.push(<Anchor key={key++} href={href}>{url}</Anchor>)
      if (trailing) out.push(trailing)
    } else if (m[4]) {
      out.push(<Anchor key={key++} href={`mailto:${m[4]}`}>{m[4]}</Anchor>)
    }
    lastIndex = m.index + m[0].length
  }
  if (lastIndex < str.length) out.push(str.slice(lastIndex))

  return out.map((part, i) => <Fragment key={i}>{part}</Fragment>)
}

// ── Main component ────────────────────────────────────────────────────────────
// Displays this week's training and lets the volunteer acknowledge it.
// `weekStart` should be passed down from the page so the parent (which uses
// it to decide whether to show the tab/badge) and this component always
// agree on which week they're talking about.
export default function WeeklyTrainingBanner({ userId, roles = [], weekStart, onAcknowledged }) {
  const [training, setTraining]   = useState(null)
  const [checking, setChecking]   = useState(true)
  const [acknowledged, setAcknowledged] = useState(false)
  const [acking, setAcking]       = useState(false)
  const [error, setError]         = useState(null)
  const [openRoles, setOpenRoles] = useState(() => new Set(roles))

  useEffect(() => {
    if (!userId || !weekStart) return
    let cancelled = false
    async function load() {
      setChecking(true)
      const { data: row } = await supabase
        .from('weekly_trainings')
        .select('*')
        .eq('week_start', weekStart)
        .maybeSingle()
      if (cancelled) return
      setTraining(row || null)

      if (row) {
        const { data: ack } = await supabase
          .from('weekly_training_acknowledgments')
          .select('id')
          .eq('user_id', userId)
          .eq('week_start', weekStart)
          .maybeSingle()
        if (!cancelled && ack) setAcknowledged(true)
      }
      if (!cancelled) setChecking(false)
    }
    load()
    return () => { cancelled = true }
  }, [userId, weekStart])

  function toggleRole(r) {
    setOpenRoles(prev => {
      const next = new Set(prev)
      next.has(r) ? next.delete(r) : next.add(r)
      return next
    })
  }

  async function handleAcknowledge() {
    if (acknowledged) {
      setError('Training already marked completed')
      return
    }
    setAcking(true)
    setError(null)
    const { error: err } = await supabase
      .from('weekly_training_acknowledgments')
      .insert({ user_id: userId, week_start: weekStart })
    if (err) {
      // Unique constraint violation (user_id + week_start already exists)
      if (err.code === '23505') {
        setError('Training already marked completed')
      } else {
        setError('Something went wrong. Please try again.')
      }
      setAcking(false)
      return
    }
    setAcknowledged(true)
    setAcking(false)
    if (onAcknowledged) onAcknowledged()
  }

  if (checking) return null
  if (!training) {
    return (
      <div style={{ ...S.card, textAlign: 'center', color: 'var(--muted)', fontSize: '0.9rem' }}>
        No training has been posted for this week yet.
      </div>
    )
  }
  // ── Training content ──────────────────────────────────────────────────────
  const announcements = training.announcements || []
  const roleEntries = TRAINING_ROLES.map(r => [r, training.role_trainings?.[r]?.trim() || ''])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>

      {/* Header */}
      <div>
        <h2 style={{ fontWeight: 600, fontSize: '1.05rem', marginBottom: '0.2rem' }}>Bingham Family Clinic Training</h2>
        <p style={{ color: 'var(--muted)', fontSize: '0.85rem' }}>{formatWeekRange(weekStart)}</p>
      </div>

      {/* Preamble */}
      <div style={{ ...S.card, background: 'rgba(2,65,107,0.03)', borderColor: 'rgba(2,65,107,0.15)' }}>
        <p style={{ fontSize: '0.88rem', color: 'var(--muted)', lineHeight: 1.65 }}>
          If you have any questions about this week's training, please contact your immediate supervisor — unless otherwise designated, the Office Manager or Clinical Supervisor.
        </p>
      </div>

      {/* Announcements */}
      {announcements.length > 0 && (
        <div style={S.card}>
          <p style={{ ...S.label, marginBottom: '0.75rem' }}>Announcements</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {announcements.map((a, idx) => (
              <div key={idx} style={{ display: 'flex', gap: '0.6rem', alignItems: 'flex-start' }}>
                <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.9rem', color: 'var(--accent)', lineHeight: 1.5, flexShrink: 0 }}>–</span>
                <p style={{ fontSize: '0.92rem', color: 'var(--text)', lineHeight: 1.5, margin: 0 }}><Linkify text={a} /></p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* General training */}
      {training.general_training && (
        <div style={S.card}>
          <p style={{ ...S.label, marginBottom: '0.75rem' }}>General Training</p>
          <p style={{ fontSize: '0.92rem', color: 'var(--text)', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
            <Linkify text={training.general_training} />
          </p>
        </div>
      )}

      {/* Weekly goal */}
      {training.weekly_goal && (
        <div style={S.card}>
          <p style={{ ...S.label, marginBottom: '0.5rem' }}>Weekly Goal</p>
          <p style={{ fontSize: '0.92rem', color: 'var(--text)', lineHeight: 1.55 }}><Linkify text={training.weekly_goal} /></p>
        </div>
      )}

      {/* Last week's result */}
      {training.last_week_goal_result && (
        <div style={S.card}>
          <p style={{ ...S.label, marginBottom: '0.5rem' }}>Result of Last Week's Goal</p>
          <p style={{ fontSize: '0.92rem', color: 'var(--text)', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
            <Linkify text={training.last_week_goal_result} />
          </p>
        </div>
      )}

      {/* Role-specific trainings */}
      <div style={S.card}>
        <p style={{ ...S.label, marginBottom: '1rem' }}>Specific Role Trainings</p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          {roleEntries.map(([r, text]) => {
            const open = openRoles.has(r)
            const isMyRole = roles.includes(r)
            return (
              <div
                key={r}
                style={{
                  border: isMyRole ? '1px solid rgba(2,65,107,0.35)' : '1px solid var(--border)',
                  borderRadius: '8px',
                  overflow: 'hidden',
                  background: isMyRole ? 'rgba(2,65,107,0.03)' : 'transparent',
                }}
              >
                <button
                  onClick={() => toggleRole(r)}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '0.7rem 0.9rem', background: 'transparent', border: 'none', cursor: 'pointer',
                    fontFamily: 'DM Sans, sans-serif', textAlign: 'left',
                  }}
                >
                  <span style={{ fontSize: '0.9rem', fontWeight: isMyRole ? 600 : 500, color: 'var(--text)' }}>
                    {r}{isMyRole && <span style={{ color: 'var(--accent)', fontWeight: 500 }}> · your role</span>}
                  </span>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--muted)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s', flexShrink: 0 }}>
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </button>
                {open && (
                  <div style={{ padding: '0 0.9rem 0.9rem' }}>
                    <p style={{ fontSize: '0.88rem', color: text ? 'var(--text)' : 'var(--muted)', lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>
                      {text ? <Linkify text={text} /> : NO_ROLE_TRAINING_TEXT}
                    </p>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* Error */}
      {error && <p style={{ fontSize: '0.85rem', color: 'var(--danger)', textAlign: 'center' }}>{error}</p>}

      {/* Acknowledge */}
      {!acknowledged && (
        <button
          onClick={handleAcknowledge}
          disabled={acking}
          style={{
            padding: '0.95rem',
            background: 'var(--accent)',
            color: '#fff',
            border: 'none',
            borderRadius: '10px',
            fontWeight: 600,
            fontSize: '1rem',
            cursor: acking ? 'not-allowed' : 'pointer',
            fontFamily: 'DM Sans, sans-serif',
            opacity: acking ? 0.7 : 1,
          }}
        >
          {acking ? 'Submitting…' : "I've Completed This Week's Training"}
        </button>
      )}

    </div>
  )
}
