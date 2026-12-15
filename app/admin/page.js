'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import { useConfirm } from '../../lib/ConfirmDialog'
import { SHIFTS, ROLES, getRoleCapacity, SCHOOLS, MAJORS, ACTION_LABELS, ACTION_COLORS, AFFILIATION_LABELS, MAX_FILE_SIZE } from '../../lib/constants'
import { getMountainNow, getMountainLabel, asUTC, formatMountain, formatDateMountain, formatDateTime, toMountainInputValue, fromMountainInputValue } from '../../lib/timeUtils'
import { getInboxMessages, parseGroupMemberIds, countUnreadThreads } from '../../lib/messageUtils'
import { squareImage } from '../../lib/imageUtils'
import { createUnreadBadgeLoader } from '../../lib/messageSync'
import DataDashboard from '../../components/DataDashboard'
import ClinicOpenings from '../../components/ClinicOpenings'
import Pipeline from '../../components/Pipeline'
import Waitlist from '../../components/Waitlist'
import LunchScheduler from '../../components/LunchScheduler'
import Providers from '../../components/Providers'
import Live, { computeExpectedNotClockedIn, isActiveThisWeek } from '../../components/Live'
import AdminTasks from '../../components/AdminTasks'
import WeeklyTraining from '../../components/WeeklyTraining'
import LanguageCoverage from '../../components/LanguageCoverage'
import { MessageTab } from '../../components/MessageTab'
import Newsletter from '../../components/Newsletter'

export const dynamic = 'force-dynamic'

// Signed avatar URLs keyed by storage path. Reusing the same URL across loads
// lets the browser serve the image from its cache and avoids re-signing every
// time the volunteer list refreshes. Entries are refreshed after the TTL so a
// replaced avatar (same path, new contents) still appears reasonably soon.
const AVATAR_URL_TTL_MS = 10 * 60 * 1000
const avatarUrlCache = new Map() // path -> { url, signedAt }

const DAYS = ['monday','tuesday','wednesday','thursday','friday']

// Circular profile picture used in the schedule and shifts views. Falls back to
// the volunteer's initial when they have no avatar (or it fails to load).
function VolunteerAvatar({ name, photoUrl, onClick, size = 36 }) {
  const [failed, setFailed] = useState(false)
  const showImage = photoUrl && !failed
  return (
    <button
      type="button"
      onClick={onClick}
      title={onClick ? `View ${name || 'volunteer'} profile` : undefined}
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        padding: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontWeight: 600,
        fontSize: size * 0.38,
        fontFamily: 'DM Sans, sans-serif',
        color: 'var(--accent)',
        overflow: 'hidden',
        flexShrink: 0,
        cursor: onClick ? 'pointer' : 'default',
      }}
    >
      {showImage
        ? <img src={photoUrl} alt={name || 'Volunteer'} onError={() => setFailed(true)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        : (name?.charAt(0) || '?')}
    </button>
  )
}

// ── Pagination page sizes ────────────────────────────────────────────────────
const SHIFTS_PAGE    = 25
const HOURS_PAGE     = 20
const AUDIT_PAGE     = 30
const CALLOUTS_LIMIT = 60

// ── Desktop header groupings ──────────────────────────────────────────────────
// Which tab keys live under each top-level desktop menu, in display order.
// 'volunteers' intentionally appears in both VOLUNTEER and PROVIDER groups —
// it's a shared shortcut, not evidence of provider access on its own (see
// PROVIDER_GROUP_CORE_KEYS below).
const VOLUNTEER_GROUP_KEYS = ['dashboard', 'pipeline', 'schedule', 'waitlist', 'volunteers', 'shifts', 'callouts']
const PROVIDER_GROUP_KEYS  = ['providers', 'volunteers', 'hours', 'create']
// Keys that must be present (beyond the shared 'volunteers') for the
// Providers menu to be worth showing at all.
const PROVIDER_GROUP_CORE_KEYS = ['providers', 'hours', 'create']

// ── RBAC: who may access the admin dashboard's content ───────────────────────
// A user with role === 'admin' still needs affiliation === 'provider' (Clinical
// Care Volunteer) OR one of these default_role values to see anything here.
const ADMIN_ACCESS_DEFAULT_ROLES = [
  'Lab Director', 'Director', 'Information Systems', 'Provider',
  'Administrative Assistant', 'Executive Assistant',
  'OSSM', 'Human Resources', 'Credentialing',
]

// These are the roles that the Director has to assign. Standard admin don't get to touch this.
const ADMIN_ROLES = [
  'Director', 'Executive Assistant', 'Administrative Assistant',
  'Human Resources', 'Credentialing'
]

// If a volunteer is scheduled to these roles, their default role will be updated to match. (not including admins)
const VOLUNTEER_UPDATE_DEFAULT_ROLES = [
  'Clinical Supervisor'
]

function hasAdminAccess(p) {
  return p?.affiliation === 'provider' || ADMIN_ACCESS_DEFAULT_ROLES.includes(p?.default_role)
}

// ── Lab Director restricted view ──────────────────────────────────────────────
// Lab Director sees Live/Scheduling/Volunteers, but only for lab-affiliated
// people: anyone whose default_role is Lab or Lab Director, OR anyone
// scheduled for a Lab shift (schedule.role === LAB_SCHEDULE_ROLE).
const LAB_DEFAULT_ROLES = [
  'Lab',
  'Lab Director',
  'Float',
  'Clinical Supervisor'
]

const LAB_SCHEDULE_ROLES = [
  'Lab',
  'Lab Director',
  'Float',
  'Clinical Supervisor'
]

function getLabVolunteerIds(volunteers, schedule) {
  const ids = new Set(
    volunteers
      .filter(v => LAB_DEFAULT_ROLES.includes(v?.default_role))
      .map(v => v.id)
  )

  schedule.forEach(s => {
    if (LAB_SCHEDULE_ROLES.includes(s.role)) {
      ids.add(s.volunteer_id)
    }
  })

  return ids
}

// ── Shared column lists (define once, reuse everywhere) ──────────────────────
// Full profile — used when we need to display/edit all volunteer fields
const PROFILE_COLS = 'id,full_name,email,phone,role,affiliation,status,status_reason,credentials,languages,default_role,school,major,sma_name,sma_contact,advisor_name,advisor_contact,intern_school,intern_department,license_exp,bls_exp,dea_exp,ftca_exp,tb_exp,end_date,avatar_url'

// Slim profile — list views only need identity + filter fields
const PROFILE_LIST_COLS = 'id,full_name,email,phone,role,affiliation,status,status_reason,credentials,languages,default_role,school,major,sma_name,sma_contact,advisor_name,advisor_contact,intern_school,intern_department,license_exp,bls_exp,dea_exp,ftca_exp,tb_exp,end_date,avatar_url,admin_notes'

const PROVIDER_CRED_FIELDS = [
  { key: 'license_exp', label: 'License' },
  { key: 'bls_exp',     label: 'BLS' },
  { key: 'dea_exp',     label: 'DEA' },
  { key: 'ftca_exp',    label: 'FTCA' },
  { key: 'tb_exp',      label: 'TB' },
]

// ── Credential helpers ────────────────────────────────────────────────────────
function credentialStatus(dateStr) {
  if (!dateStr) return 'missing'
  if (dateStr === 'N/A') return 'na'
  if (dateStr === 'expired') return 'expired'
  const exp = new Date(dateStr + 'T12:00:00')
  const now = new Date()
  const oneMonthOut = new Date()
  oneMonthOut.setMonth(oneMonthOut.getMonth() + 1)
  if (exp < now) return 'expired'
  if (exp <= oneMonthOut) return 'expiring'
  return 'ok'
}

function formatExpDate(dateStr) {
  if (!dateStr) return null
  if (dateStr === 'N/A') return 'N/A'
  if (dateStr === 'expired') return 'Expired'
  const [y, m, d] = dateStr.split('-')
  return `${m}/${d}/${y}`
}

// ── Shared sub-components ─────────────────────────────────────────────────────
function CredentialInput({ fieldKey, label, value, onChange, allowNA = false, inputStyle, labelStyle }) {
  const mode = value === 'N/A' ? 'na' : value === 'expired' ? 'expired' : 'date'
  return (
    <div>
      <label style={labelStyle}>{label}</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
        <select
          value={mode}
          onChange={e => {
            const m = e.target.value
            if (m === 'na') onChange('N/A')
            else if (m === 'expired') onChange('expired')
            else onChange('')
          }}
          style={{ ...inputStyle, fontSize: '0.85rem', padding: '0.5rem 0.75rem' }}
        >
          <option value="date">Set date</option>
          {allowNA && <option value="na">N/A</option>}
          <option value="expired">Mark as expired</option>
        </select>
        {mode === 'date' && (
          <input
            type="date"
            value={value && value !== 'N/A' && value !== 'expired' ? value : ''}
            onChange={e => onChange(e.target.value)}
            style={{ ...inputStyle, fontSize: '0.85rem', padding: '0.5rem 0.75rem' }}
          />
        )}
      </div>
    </div>
  )
}

function ExpandableSection({ label, isOpen, onToggle, loading: isLoading, children, count }) {
  return (
    <div style={{ borderRadius: '10px', border: `1px solid ${isOpen ? 'var(--accent)' : 'var(--border)'}`, overflow: 'hidden', transition: 'border-color 0.15s' }}>
      <button onClick={onToggle} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.85rem 1rem', background: isOpen ? 'rgba(2,65,107,0.05)' : 'var(--bg)', border: 'none', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', color: isOpen ? 'var(--accent)' : 'var(--text)', transition: 'background 0.15s' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
          <span style={{ display: 'inline-block', transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.2s', fontSize: '0.85rem', color: 'var(--muted)' }}>›</span>
          <span style={{ fontWeight: 600, fontSize: '0.9rem' }}>{label}</span>
          {count !== undefined && count !== null && (
            <span style={{ fontSize: '0.72rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: isOpen ? 'rgba(2,65,107,0.15)' : 'var(--surface)', color: isOpen ? 'var(--accent)' : 'var(--muted)', border: '1px solid var(--border)', fontFamily: 'DM Mono, monospace' }}>{count}</span>
          )}
        </div>
        {isLoading && <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>Loading...</span>}
      </button>
      {isOpen && (
        <div style={{ padding: '0 1rem 1rem', background: 'var(--bg)', borderTop: '1px solid var(--border)' }}>
          <div style={{ paddingTop: '0.75rem' }}>{children}</div>
        </div>
      )}
    </div>
  )
}

function ProviderCredentialsView({ vol }) {
  const fields = PROVIDER_CRED_FIELDS.map(f => ({ ...f, value: vol[f.key] || null, status: credentialStatus(vol[f.key]) }))
  return (
    <div style={{ padding: '1rem 1.25rem', borderRadius: '10px', border: '1px solid rgba(125,211,252,0.35)', background: 'rgba(125,211,252,0.04)', gridColumn: '1 / -1' }}>
      <p style={{ fontSize: '0.75rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.75rem' }}>Clinical Care Volunteer Credentials</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: '0.6rem' }}>
        {fields.map(f => {
          const isNA = f.status === 'na'; const isMissing = f.status === 'missing'
          const isExpired = f.status === 'expired'; const isExpiring = f.status === 'expiring'
          const borderColor = (isMissing || isExpired) ? 'rgba(239,68,68,0.4)' : isExpiring ? 'rgba(251,146,60,0.45)' : isNA ? 'rgba(156,163,175,0.35)' : 'rgba(2,65,107,0.3)'
          const bgColor = (isMissing || isExpired) ? 'rgba(239,68,68,0.06)' : isExpiring ? 'rgba(251,146,60,0.06)' : isNA ? 'rgba(156,163,175,0.06)' : 'rgba(2,65,107,0.05)'
          const textColor = (isMissing || isExpired) ? '#ef4444' : isExpiring ? '#f97316' : isNA ? 'var(--muted)' : 'var(--text)'
          return (
            <div key={f.key} style={{ padding: '0.6rem 0.75rem', borderRadius: '8px', border: `1px solid ${borderColor}`, background: bgColor }}>
              <p style={{ fontSize: '0.7rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.25rem' }}>{f.label}</p>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.35rem' }}>
                <p style={{ fontFamily: (isMissing || isNA) ? 'DM Sans, sans-serif' : 'DM Mono, monospace', fontSize: '0.82rem', fontWeight: (isMissing || isNA) ? 400 : 600, color: textColor, fontStyle: (isMissing || isNA) ? 'italic' : 'normal' }}>
                  {isMissing ? 'Not set' : formatExpDate(f.value)}
                </p>
                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: (isMissing || isExpired) ? '#ef4444' : isExpiring ? '#f97316' : isNA ? 'var(--muted)' : '#22c55e', flexShrink: 0 }}>
                  {(isMissing || isExpired) ? '✗' : isExpiring ? '!' : isNA ? '—' : '✓'}
                </span>
              </div>
              {isExpired  && <p style={{ fontSize: '0.65rem', color: '#ef4444', fontWeight: 700, marginTop: '0.15rem' }}>EXPIRED</p>}
              {isExpiring && <p style={{ fontSize: '0.65rem', color: '#f97316', fontWeight: 700, marginTop: '0.15rem' }}>EXP. SOON</p>}
              {isNA       && <p style={{ fontSize: '0.65rem', color: 'var(--muted)', fontWeight: 600, marginTop: '0.15rem' }}>NOT APPLICABLE</p>}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function ProviderCredentialsSummaryBanner({ volunteers, onSelect }) {
  const [collapsed, setCollapsed] = useState(true)
  const providers = volunteers.filter(v => v.affiliation === 'provider' && (v.status ?? 'active') === 'active')
  if (providers.length === 0) return null
  const flagged = providers.flatMap(v =>
    PROVIDER_CRED_FIELDS.map(f => ({ ...f, vol: v, status: credentialStatus(v[f.key]) }))
      .filter(f => f.status === 'expired' || f.status === 'missing')
  )
  const expiring = providers.flatMap(v =>
    PROVIDER_CRED_FIELDS.map(f => ({ ...f, vol: v, status: credentialStatus(v[f.key]) }))
      .filter(f => f.status === 'expiring')
  )
  const allOk = flagged.length === 0 && expiring.length === 0
  const borderColor = flagged.length > 0 ? 'rgba(239,68,68,0.4)' : expiring.length > 0 ? 'rgba(251,146,60,0.4)' : 'rgba(2,65,107,0.35)'
  const bgColor = flagged.length > 0 ? 'rgba(239,68,68,0.04)' : expiring.length > 0 ? 'rgba(251,146,60,0.04)' : 'rgba(2,65,107,0.03)'
  const headerColor = flagged.length > 0 ? '#ef4444' : expiring.length > 0 ? '#f97316' : 'var(--accent)'
  return (
    <div style={{ borderRadius: '12px', border: `1px solid ${borderColor}`, background: bgColor, overflow: 'hidden' }}>
      <button onClick={() => setCollapsed(c => !c)} style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.85rem 1.25rem', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '0.7rem', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '0.2rem 0.6rem', borderRadius: '100px', background: `${headerColor}18`, color: headerColor, border: `1px solid ${headerColor}44` }}>Clinical Care Volunteer Credentials</span>
          <span style={{ fontSize: '0.82rem', color: headerColor, fontWeight: 500 }}>
            {allOk ? `All ${providers.length} provider${providers.length !== 1 ? 's' : ''} up to date` : flagged.length > 0 ? `${flagged.length} credential${flagged.length !== 1 ? 's' : ''} expired or missing` : `${expiring.length} credential${expiring.length !== 1 ? 's' : ''} expiring soon`}
          </span>
        </div>
        <span style={{ color: 'var(--muted)', fontSize: '0.85rem', transform: collapsed ? 'rotate(0deg)' : 'rotate(180deg)', transition: 'transform 0.2s', flexShrink: 0 }}>▾</span>
      </button>
      {!collapsed && (
        <div style={{ padding: '0 1.25rem 1.25rem', borderTop: '1px solid var(--border)' }}>
          {allOk ? (
            <p style={{ paddingTop: '0.75rem', fontSize: '0.85rem', color: 'var(--muted)' }}>All credentials are current.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', paddingTop: '0.75rem' }}>
              {[...flagged, ...expiring].map((item, i) => {
                const isExpiring = item.status === 'expiring'
                const rowColor = isExpiring ? '#f97316' : '#ef4444'
                const rowBg = isExpiring ? 'rgba(251,146,60,0.07)' : 'rgba(239,68,68,0.07)'
                const rowBorder = isExpiring ? 'rgba(251,146,60,0.35)' : 'rgba(239,68,68,0.3)'
                return (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.45rem 0.75rem', borderRadius: '8px', background: rowBg, border: `1px solid ${rowBorder}`, flexWrap: 'wrap', gap: '0.4rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <span onClick={() => onSelect(item.vol)} style={{ fontWeight: 600, fontSize: '0.88rem', cursor: 'pointer', textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: '2px' }}>{item.vol.full_name}</span>
                      <span style={{ fontSize: '0.75rem', padding: '0.1rem 0.45rem', borderRadius: '6px', background: `${rowColor}18`, color: rowColor, border: `1px solid ${rowColor}44`, fontWeight: 600 }}>{item.label}</span>
                    </div>
                    <span style={{ fontSize: '0.78rem', fontFamily: 'DM Mono, monospace', color: rowColor, fontWeight: 600 }}>
                      {item.status === 'missing' ? 'Not on file' : item.status === 'expired' ? `Expired ${formatExpDate(item.vol[item.key])}` : `Exp. ${formatExpDate(item.vol[item.key])}`}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── Load-more button ──────────────────────────────────────────────────────────
function LoadMoreButton({ onClick, loading, hasMore, label = 'Load more' }) {
  if (!hasMore) return null
  return (
    <button
      onClick={onClick}
      disabled={loading}
      style={{ marginTop: '0.75rem', width: '100%', padding: '0.6rem', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--muted)', cursor: loading ? 'not-allowed' : 'pointer', fontSize: '0.85rem', fontFamily: 'DM Sans, sans-serif' }}
    >
      {loading ? 'Loading…' : label}
    </button>
  )
}

// ── Mobile sidebar (mirrors the volunteer page's MobileSidebar) ──────────────
// ── Desktop header (logo left; Volunteers / Providers / Other menus right) ──
// Each top-level button opens a dropdown of the tabs that role has access to
// within that group. A group's button is only rendered if the current user
// has at least one tab that belongs to it.
function dropdownItemStyle(active) {
  return {
    width: '100%',
    textAlign: 'left',
    padding: '0.6rem 0.75rem',
    borderRadius: '8px',
    border: 'none',
    background: active ? 'var(--accent)' : 'transparent',
    color: active ? '#fff' : 'var(--text)',
    fontSize: '0.9rem',
    fontWeight: 500,
    cursor: 'pointer',
    fontFamily: 'DM Sans, sans-serif',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.5rem',
  }
}

function AdminHeaderMenu({ label, items, activeTab, open, onToggle, onClose, onSelectTab }) {
  const isActive = items.some(([key]) => key === activeTab)
  return (
    <div style={{ position: 'relative' }}>
      <button
        onClick={onToggle}
        style={{
          background: 'none',
          border: 'none',
          padding: 0,
          cursor: 'pointer',
          fontFamily: 'DM Sans, sans-serif',
          fontSize: '0.95rem',
          fontWeight: isActive || open ? 600 : 500,
          color: isActive || open ? 'var(--text)' : 'var(--muted)',
        }}
      >
        {label}
      </button>

      {open && (
        <>
          <div onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 1000 }} />
          <div style={{
            position: 'absolute', top: 'calc(100% + 0.9rem)', right: 0,
            background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '10px',
            minWidth: '200px', padding: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.15rem',
            boxShadow: '0 8px 24px rgba(0,0,0,0.15)', zIndex: 1001,
          }}>
            {items.map(([key, itemLabel]) => (
              <button
                key={key}
                onClick={() => { onClose(); onSelectTab(key) }}
                style={dropdownItemStyle(activeTab === key)}
              >
                {itemLabel}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function AdminDesktopHeader({
  activeTab, onSelectTab,
  volunteerItems, providerItems, otherItems,
  showVolunteers, showProviders,
  openMenu, onToggleMenu, onCloseMenu,
  onSwitchView, onSignOut,
  messagesBadge,
}) {
  const otherMenuActive = otherItems.some(([key]) => key === activeTab)

  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.5rem', padding: '0.5rem 0' }}>
      <img src="/logos/logo2-96.webp" alt="Logo" style={{ width: '42px', height: '42px', objectFit: 'contain' }} />

      <nav style={{ display: 'flex', alignItems: 'center', gap: '2.25rem' }}>
        {showVolunteers && (
          <AdminHeaderMenu
            label="Volunteers"
            items={volunteerItems}
            activeTab={activeTab}
            open={openMenu === 'volunteers'}
            onToggle={() => onToggleMenu('volunteers')}
            onClose={onCloseMenu}
            onSelectTab={onSelectTab}
          />
        )}

        {showProviders && (
          <AdminHeaderMenu
            label="Providers"
            items={providerItems}
            activeTab={activeTab}
            open={openMenu === 'providers'}
            onToggle={() => onToggleMenu('providers')}
            onClose={onCloseMenu}
            onSelectTab={onSelectTab}
          />
        )}

        {/* "Other" always renders — it's also home to Messages, Volunteer View / Sign out */}
        <div style={{ position: 'relative' }}>
          <button
            onClick={() => onToggleMenu('other')}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              cursor: 'pointer',
              fontFamily: 'DM Sans, sans-serif',
              fontSize: '0.95rem',
              fontWeight: otherMenuActive || openMenu === 'other' ? 600 : 500,
              color: otherMenuActive || openMenu === 'other' ? 'var(--text)' : 'var(--muted)',
              position: 'relative',
            }}
          >
            Other
            {messagesBadge > 0 && (
              <span style={{
                position: 'absolute', top: '-8px', right: '-14px',
                background: '#ef4444', color: '#fff', borderRadius: '50%',
                width: '16px', height: '16px', fontSize: '0.6rem', fontWeight: 700,
                display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
              }}>
                {messagesBadge > 9 ? '9+' : messagesBadge}
              </span>
            )}
          </button>

          {openMenu === 'other' && (
            <>
              <div onClick={onCloseMenu} style={{ position: 'fixed', inset: 0, zIndex: 1000 }} />
              <div style={{
                position: 'absolute', top: 'calc(100% + 0.9rem)', right: 0,
                background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '10px',
                minWidth: '210px', padding: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.15rem',
                boxShadow: '0 8px 24px rgba(0,0,0,0.15)', zIndex: 1001,
              }}>
                <button onClick={() => { onCloseMenu(); onSwitchView() }} style={dropdownItemStyle(false)}>
                  Volunteer View
                </button>

                {otherItems.map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => { onCloseMenu(); onSelectTab(key) }}
                    style={dropdownItemStyle(activeTab === key)}
                  >
                    {label}
                    {key === 'messages' && messagesBadge > 0 && (
                      <span style={{
                        background: '#ef4444', color: '#fff', borderRadius: '50%',
                        minWidth: '18px', height: '18px', fontSize: '0.65rem', fontWeight: 700,
                        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
                        padding: '0 4px',
                      }}>
                        {messagesBadge > 9 ? '9+' : messagesBadge}
                      </span>
                    )}
                  </button>
                ))}

                <button
                  onClick={() => { onCloseMenu(); onSignOut() }}
                  style={{ ...dropdownItemStyle(false), color: 'var(--muted)', marginTop: '0.3rem', borderTop: '1px solid var(--border)', paddingTop: '0.65rem', borderRadius: 0 }}
                >
                  Sign out
                </button>
              </div>
            </>
          )}
        </div>
      </nav>
    </div>
  )
}

function AdminSidebar({ open, onClose, navItems, activeTab, onSelectTab, onSwitchView, onSignOut, messagesBadge = 0 }) {
  function handleItemClick(action) {
    action()
    onClose()
  }
  return (
    <>
      {/* Backdrop */}
      <div
        onClick={onClose}
        style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(0,0,0,0.5)',
          opacity: open ? 1 : 0,
          pointerEvents: open ? 'auto' : 'none',
          transition: 'opacity 0.25s ease',
          zIndex: 1000,
        }}
      />
      {/* Panel */}
      <div
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          bottom: 0,
          width: '78%',
          maxWidth: '300px',
          background: 'var(--surface)',
          borderRight: '1px solid var(--border)',
          transform: open ? 'translateX(0)' : 'translateX(-100%)',
          transition: 'transform 0.25s ease',
          zIndex: 1001,
          display: 'flex',
          flexDirection: 'column',
          padding: '1.25rem 1rem',
          overflowY: 'auto',
        }}
      >
        <button
          onClick={onClose}
          style={{
            alignSelf: 'flex-end',
            background: 'none',
            border: 'none',
            color: 'var(--muted)',
            fontSize: '1.3rem',
            cursor: 'pointer',
            padding: '0.25rem 0.5rem',
            marginBottom: '0.5rem',
          }}
        >
          ✕
        </button>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          <button
            onClick={() => handleItemClick(onSwitchView)}
            style={{
              width: '100%',
              textAlign: 'left',
              padding: '0.9rem 1rem',
              borderRadius: '10px',
              border: '1px solid var(--border)',
              background: 'var(--bg)',
              color: 'var(--text)',
              fontSize: '0.95rem',
              fontWeight: 500,
              cursor: 'pointer',
              fontFamily: 'DM Sans, sans-serif',
            }}
          >
            Volunteer View
          </button>

          {navItems.map(([key, label]) => (
            <button
              key={key}
              onClick={() => handleItemClick(() => onSelectTab(key))}
              style={{
                width: '100%',
                textAlign: 'left',
                padding: '0.9rem 1rem',
                borderRadius: '10px',
                border: activeTab === key ? 'none' : '1px solid var(--border)',
                background: activeTab === key ? 'var(--accent)' : 'var(--bg)',
                color: activeTab === key ? '#fff' : 'var(--text)',
                fontSize: '0.95rem',
                fontWeight: 500,
                cursor: 'pointer',
                fontFamily: 'DM Sans, sans-serif',
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                <span>{label}</span>
                {key === 'messages' && messagesBadge > 0 && (
                  <span style={{
                    background: '#ef4444', color: '#fff', borderRadius: '50%',
                    minWidth: '20px', height: '20px', fontSize: '0.7rem', fontWeight: 700,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
                    padding: '0 5px',
                  }}>
                    {messagesBadge > 9 ? '9+' : messagesBadge}
                  </span>
                )}
              </span>
            </button>
          ))}

          <button
            onClick={() => handleItemClick(onSignOut)}
            style={{
              width: '100%',
              textAlign: 'left',
              padding: '0.9rem 1rem',
              borderRadius: '10px',
              border: '1px solid var(--border)',
              background: 'var(--bg)',
              color: 'var(--muted)',
              fontSize: '0.95rem',
              fontWeight: 500,
              cursor: 'pointer',
              fontFamily: 'DM Sans, sans-serif',
              marginTop: '0.5rem',
            }}
          >
            Sign out
          </button>
        </div>
      </div>
    </>
  )
}

// ── Main Page ─────────────────────────────────────────────────────────────────
export default function AdminPage() {
  const confirmAction = useConfirm()
  const [profile, setProfile] = useState(null)
  const profileRef = useRef(null)
  profileRef.current = profile
  const [user, setUser] = useState(null)
  const [accessDenied, setAccessDenied] = useState(false)

  const [lastLiveRefresh, setLastLiveRefresh] = useState(null)

  const [volunteers, setVolunteers]     = useState([])
  const [activeShifts, setActiveShifts] = useState([])
  const [callouts, setCallouts]         = useState([])
  const [schedule, setSchedule]         = useState([])
  const [tab, setTab]                   = useState('dashboard')
  const [loading, setLoading]           = useState(true)
  const [toast, setToast]               = useState(null)
  const [currentTime, setCurrentTime]   = useState(getMountainNow())
  const [unreadCount, setUnreadCount]   = useState(0)

  const loadedTabs = useRef(new Set(['dashboard']))
  // Once the Pipeline has been visited, keep it mounted (hidden when another
  // tab is active) so its internal state — sub-tab, stage filter, expanded
  // applicant — survives opening a volunteer profile and coming back.
  const pipelineMounted = useRef(false)

  // ── Schedule tab state ──────────────────────────────────────────────────────
  const [showReadCallouts, setShowReadCallouts]     = useState(false)
  const [scheduleDay, setScheduleDay]               = useState('monday')
  const [scheduleShift, setScheduleShift]           = useState('10-2')
  const [addingRole, setAddingRole]                 = useState(null)
  const [addVolId, setAddVolId]                     = useState('')
  const scheduleCardRefs = useRef({})
  const [addingEntry, setAddingEntry]               = useState(false)
  const [addStartDate, setAddStartDate]             = useState('')
  const [addEndDate, setAddEndDate]                 = useState('')
  const [addWeekPattern, setAddWeekPattern]         = useState('every')
  const [addNotes, setAddNotes]                     = useState('')
  const [showClinicOpenings, setShowClinicOpenings] = useState(false)
  const [editingEntryId, setEditingEntryId]         = useState(null)
  const [scheduleDate, setScheduleDate]             = useState('')
  const [dateCoverShifts, setDateCoverShifts]       = useState([])
  const [trainingMenuOpenId, setTrainingMenuOpenId] = useState(null)
  const trainingMenuRef = useRef(null)
  useEffect(() => {
    if (!trainingMenuOpenId) return
    const onDown = (e) => {
      if (trainingMenuRef.current && !trainingMenuRef.current.contains(e.target)) setTrainingMenuOpenId(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [trainingMenuOpenId])

  // ── Volunteer tab state ─────────────────────────────────────────────────────
  const [selectedVolunteer, setSelectedVolunteer]       = useState(null)
  // Remembers which tab a volunteer profile was opened from, so the detail
  // view's Back button can return there instead of always the Volunteers list.
  const volunteerReturnTab = useRef('volunteers')
  const [editing, setEditing]                           = useState(false)
  const [showInactive, setShowInactive]                 = useState(false)
  const [statusForm, setStatusForm]                     = useState({ status: 'active', status_reason: '' })
  const [changingStatus, setChangingStatus]             = useState(false)
  const [editForm, setEditForm]                         = useState({})
  const [saving, setSaving]                             = useState(false)
  // Admin notes — free text on the volunteer's application/needs/wants,
  // carried over from the onboarding pipeline. Always editable by anyone
  // who can view this volunteer's profile, independent of the Edit toggle.
  const [notesDraft, setNotesDraft]                     = useState('')
  const [savingNotes, setSavingNotes]                   = useState(false)
  const [filterAffiliation, setFilterAffiliation]       = useState('all')
  const [filterSchool, setFilterSchool]                 = useState('all')
  const [filterRole, setFilterRole]                     = useState('all')
  const [filterDefaultRole, setFilterDefaultRole]       = useState('all')
  const [filterSearch, setFilterSearch]                 = useState('')
  const [filtersOpen, setFiltersOpen]                   = useState(true)
  const [volunteersOpen, setVolunteersOpen]             = useState(true)
  const [showRecentShifts, setShowRecentShifts]         = useState(false)
  const [showScheduledShifts, setShowScheduledShifts]   = useState(false)
  const [recentShifts, setRecentShifts]                 = useState([])
  const [scheduledShifts, setScheduledShifts]           = useState([])
  const [loadingRecentShifts, setLoadingRecentShifts]   = useState(false)
  const [loadingScheduledShifts, setLoadingScheduledShifts] = useState(false)
  const [volunteerTotalHours, setVolunteerTotalHours]   = useState(null)
  const [loadingVolHours, setLoadingVolHours]           = useState(false)
  const [firstShiftDate, setFirstShiftDate]             = useState(null)
  const [loadingFirstShift, setLoadingFirstShift]       = useState(false)

  // ── Guest organizations (one-time volunteers) ─────────────────────────────
  // Visible to every admin on the Volunteers tab — intentionally NOT filtered
  // by isDirector / isCredentialing / lab scope. Fully self-contained: totals
  // and detail come from guest_hours_submissions; no profiles linkage.
  const [guestOrgs, setGuestOrgs]                 = useState([])
  const [guestHoursRecent, setGuestHoursRecent]   = useState([])
  const [guestOrgsLoading, setGuestOrgsLoading]   = useState(false)
  const [guestOrgsOpen, setGuestOrgsOpen]         = useState(false)
  const [guestShiftsOpen, setGuestShiftsOpen]     = useState(false)
  const [expandedGuestOrgId, setExpandedGuestOrgId] = useState(null)
  const [togglingGuestOrgId, setTogglingGuestOrgId] = useState(null)
  const [newGuestOrgName, setNewGuestOrgName] = useState('')
  const [creatingGuestOrg, setCreatingGuestOrg] = useState(false)

  // ── Create volunteer state ──────────────────────────────────────────────────
  const [newName, setNewName]               = useState(''); const [newEmail, setNewEmail]             = useState(''); const [newPassword, setNewPassword]         = useState('')
  const [newRole, setNewRole]               = useState('volunteer'); const [newAffiliation, setNewAffiliation] = useState(''); const [newCredentials, setNewCredentials]   = useState('')
  const [newPhone, setNewPhone]             = useState(''); const [newLanguages, setNewLanguages]     = useState(''); const [newSmaName, setNewSmaName]           = useState('')
  const [newSmaContact, setNewSmaContact]   = useState(''); const [newSchool, setNewSchool]           = useState(''); const [newMajor, setNewMajor]               = useState('')
  const [newDefaultRole, setNewDefaultRole] = useState(''); const [creating, setCreating]               = useState(false)
  const [newAdvisorName, setNewAdvisorName] = useState(''); const [newAdvisorContact, setNewAdvisorContact] = useState('')
  const [newInternSchool, setNewInternSchool]   = useState(''); const [newInternDepartment, setNewInternDepartment] = useState('')
  const [newProviderCreds, setNewProviderCreds] = useState({ license_exp: '', bls_exp: '', dea_exp: '', ftca_exp: '', tb_exp: '' })
  const [endDateInput, setEndDateInput]     = useState('')
  const [newEndDate, setNewEndDate]         = useState('')

  // ── Cover requests state ────────────────────────────────────────────────────
  const [coverRequests, setCoverRequests]       = useState([])
  const [approvingCoverId, setApprovingCoverId] = useState(null)
  const [pendingCalloutsOpen, setPendingCalloutsOpen] = useState(true)
  const [openShiftsOpen, setOpenShiftsOpen]     = useState(true)

  // ── Shifts tab ──────────────────────────────────────────────────────────────
  const [allShifts, setAllShifts]               = useState([])
  const [shiftsLoading, setShiftsLoading]       = useState(false)
  const [shiftsLoadingMore, setShiftsLoadingMore] = useState(false)
  const [shiftsHasMore, setShiftsHasMore]       = useState(false)
  const [shiftsCursor, setShiftsCursor]         = useState(null)
  const [editingShiftId, setEditingShiftId]     = useState(null)
  const [shiftEditForm, setShiftEditForm]       = useState({ clock_in: '', clock_out: '', role: '', clock_in_utc: '', clock_out_utc: '' })
  const [savingShift, setSavingShift]           = useState(false)
  const [showNewShiftForm, setShowNewShiftForm] = useState(false)
  const [newShiftForm, setNewShiftForm]         = useState({ volunteer_id: '', clock_in: '', clock_out: '', role: '' })
  const [creatingShift, setCreatingShift]       = useState(false)
  const [shiftFilterVolId, setShiftFilterVolId] = useState('')

  // ── Hours tab ───────────────────────────────────────────────────────────────
  const [pendingHours, setPendingHours]                   = useState([])
  const [reviewedHours, setReviewedHours]                 = useState([])
  const [hoursLoading, setHoursLoading]                   = useState(false)
  const [reviewedHoursLoading, setReviewedHoursLoading]   = useState(false)
  const [reviewedHoursHasMore, setReviewedHoursHasMore]   = useState(false)
  const [reviewedHoursCursor, setReviewedHoursCursor]     = useState(null)
  const [approvingHoursId, setApprovingHoursId]           = useState(null)

  // ── Audit tab ───────────────────────────────────────────────────────────────
  const [auditLogs, setAuditLogs]               = useState([])
  const [auditLoading, setAuditLoading]         = useState(false)
  const [auditLoadingMore, setAuditLoadingMore] = useState(false)
  const [auditHasMore, setAuditHasMore]         = useState(false)
  const [auditCursor, setAuditCursor]           = useState(null)
  const [auditFilterAdmin, setAuditFilterAdmin] = useState('')
  const [auditFilterAction, setAuditFilterAction] = useState('')
  const [auditFilterFrom, setAuditFilterFrom]   = useState('')
  const [auditFilterTo, setAuditFilterTo]       = useState('')

  const [lightboxUrl, setLightboxUrl] = useState(null)

  // ── Mobile detection (mirrors the volunteer page) ─────────────────────────
  // Primary signal: device-based detection via the user-agent string.
  // Secondary signal: a narrow viewport (<428px) also counts as mobile, so a
  // desktop browser window can't get stuck rendering the mobile layout at a
  // wide width, but a squeezed-down window still gets it.
  const [isMobile, setIsMobile] = useState(true)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [openMenu, setOpenMenu] = useState(null) // 'volunteers' | 'providers' | 'other' | null — desktop header only
  useEffect(() => {
    const ua = navigator.userAgent || navigator.vendor || ''
    const isMobileUA = /android|iphone|ipad|ipod|iemobile|blackberry|opera mini|mobile/i.test(ua)
    const check = () => {
      const isNarrow = window.innerWidth < 428
      setIsMobile(isMobileUA || isNarrow)
    }
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [])

    // Unread message badge from volunteer page
    useEffect(() => {
        const links = [...document.querySelectorAll('link[rel="icon"]')]
        if (!links.length || unreadCount === 0) return

        const originals = links.map(link => ({
            link,
            href: link.href,
            type: link.getAttribute('type'),
            sizes: link.getAttribute('sizes'),
        }))

        let cancelled = false
        const image = new Image()
        image.onload = () => {
            if (cancelled) return

            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = 192
            const ctx = canvas.getContext('2d')
            ctx.drawImage(image, 0, 0, 192, 192)

            // White outline makes the red dot visible against the logo.
            ctx.beginPath()
            ctx.arc(153, 39, 31, 0, Math.PI * 2)
            ctx.fillStyle = 'white'
            ctx.fill()
            ctx.beginPath()
            ctx.arc(153, 39, 24, 0, Math.PI * 2)
            ctx.fillStyle = '#e53935'
            ctx.fill()

            for (const { link } of originals) {
                link.href = canvas.toDataURL('image/png')
                link.setAttribute('type', 'image/png')
                link.setAttribute('sizes', 'any')
            }
        }
        image.src = originals[0].href

        return () => {
            cancelled = true
            for (const { link, href, type, sizes } of originals) {
                link.href = href
                if (type === null) link.removeAttribute('type')
                else link.setAttribute('type', type)
                if (sizes === null) link.removeAttribute('sizes')
                else link.setAttribute('sizes', sizes)
            }
        }
    }, [unreadCount])

  // The admin Tasks page (all teams' tasks) is only for the Director and
  // Administrative Assistants. Everyone else on a task team uses the Tasks tab
  // on the volunteer page, which shows just their own team's tasks.
  const hasTasksTab = ['Director', 'Administrative Assistant'].includes(profile?.default_role)
  const tasksTabItem = hasTasksTab ? [['tasks', 'Tasks']] : []

  const canOverrideRoleLimits = ['Director', 'Administrative Assistant', 'Executive Assistant']
    .includes(profile?.default_role)

  const isCredentialing = profile?.default_role === 'Credentialing'
  const isHR = profile?.default_role === 'Human Resources'
  const isOSSM = profile?.default_role === 'OSSM'
  const isLabDirector = profile?.default_role === 'Lab Director'
  const isAdminAssistant = profile?.default_role === 'Administrative Assistant'
  const isDirector = ['Director', 'Administrative Assistant'].includes(profile?.default_role)
  const isProvider = profile?.default_role === 'Provider'

  // Language Coverage tab is scoped to exactly these roles, regardless
  // of which tabItems branch they fall into below.
  const canSeeLanguageCoverage = isDirector || isAdminAssistant

  // Newsletter email list is scoped to exactly these two roles.
  const canSeeNewsletter = isDirector || isAdminAssistant

  // Lab Director's data scope — everyone else gets null (no restriction).
  const labVolunteerIds = isLabDirector ? getLabVolunteerIds(volunteers, schedule) : null
  const visibleVolunteers   = labVolunteerIds ? volunteers.filter(v => labVolunteerIds.has(v.id))      : volunteers
  const visibleSchedule     = labVolunteerIds ? schedule.filter(s => labVolunteerIds.has(s.volunteer_id))    : schedule
  const visibleActiveShifts = labVolunteerIds ? activeShifts.filter(s => labVolunteerIds.has(s.volunteer_id)) : activeShifts
  const visibleCallouts     = labVolunteerIds ? callouts.filter(c => labVolunteerIds.has(c.volunteer_id))   : callouts

  // ── Profile photo state ──────────────────────────────────────────────────────
  const [profilePhotoUrl, setProfilePhotoUrl]         = useState(null)
  const [profilePhotoLoading, setProfilePhotoLoading] = useState(false)
  const [uploadingPhoto, setUploadingPhoto]           = useState(false)
  const [profilePhotoHover, setProfilePhotoHover]     = useState(false)
  const photoInputRef = useRef(null)

  // Avatars for the Volunteers list: { [profileId]: signedUrl }, plus the ids
  // whose image failed to load so their card falls back to the name initial.
  const [volunteerPhotoUrls, setVolunteerPhotoUrls]   = useState({})
  const [failedPhotoIds, setFailedPhotoIds]           = useState({})

  // ── Stable style objects ────────────────────────────────────────────────────
  const card        = { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', padding: '1.5rem' }
  const inputStyle  = { width: '100%', padding: '0.75rem 1rem', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--text)', fontSize: '0.95rem', outline: 'none', fontFamily: 'DM Sans, sans-serif' }
  const labelStyle  = { display: 'block', fontSize: '0.8rem', color: 'var(--muted)', marginBottom: '0.4rem', textTransform: 'uppercase', letterSpacing: '0.05em' }
  const affiliationColor = { missionary: '#818cf8', intern: '#150d5a', student: '#38bdf8', volunteer: '#02416B', provider: '#7dd3fc' }
  const badgeStyle  = (color) => ({ display: 'inline-block', padding: '0.2rem 0.6rem', borderRadius: '100px', fontSize: '0.75rem', fontWeight: 500, background: color + '22', color: color, border: `1px solid ${color}55` })
  const pillBtn     = (active, mono) => ({ padding: '0.45rem 0.85rem', borderRadius: '8px', fontSize: '0.8rem', fontWeight: 500, cursor: 'pointer', fontFamily: mono ? 'DM Mono, monospace' : 'DM Sans, sans-serif', background: active ? (mono ? '#1e40af' : 'var(--accent)') : 'var(--surface)', color: active ? (mono ? '#bfdbfe' : '#fff') : 'var(--muted)', border: active ? 'none' : '1px solid var(--border)' })
  const biweeklyBadge = { fontWeight: 600, background: '#dbeafe', color: '#1e3a8a', border: '1px solid #2563eb' }
  const tzLabel     = getMountainLabel()

  // ── Tab list (shared between the desktop pill row and the mobile sidebar) ──
  const tabItems = isLabDirector
    ? [
        ['dashboard', 'Live'], ['schedule', 'Scheduling'], ['waitlist', 'Waitlist'], ['volunteers', 'Volunteers'],
      ]
    : isCredentialing
    ? [
        ['providers', 'Providers'], ['volunteers', 'Volunteers'],
        ['create', 'Add Volunteer'], ['shifts', 'Shifts'],  ['hours', 'Hours'],
      ]
    : isOSSM
    ? [
        ['dashboard', 'Live'], ['schedule', 'Scheduling'], ['waitlist', 'Waitlist'], ['volunteers', 'Volunteers'],
        ['pipeline', 'Pipeline'], ['shifts', 'Shifts'], ['data', 'Data'], ['callouts', 'Substitution Requests'],
      ]
    : isHR
    ? [
        ['dashboard', 'Live'], ['schedule', 'Scheduling'], ['waitlist', 'Waitlist'], ['volunteers', 'Volunteers'],
        ['pipeline', 'Pipeline'], ['shifts', 'Shifts'], ['data', 'Data'], ['callouts', 'Substitution Requests'],
      ]
    : [
        ['dashboard', 'Live'], ['schedule', 'Scheduling'], ['waitlist', 'Waitlist'], ['volunteers', 'Volunteers'], ['providers', 'Providers'],
        ['pipeline', 'Pipeline'], ['shifts', 'Shifts'], ['callouts', 'Substitution Requests'],
        ['hours', 'Hours'], ['audit', 'Recent Activity'], ['create', 'Add Volunteer'], ['data', 'Data'], ['training', 'Weekly Training'], ...tasksTabItem,
      ]

  // Insert Messages as the 3rd tab (just like the volunteer page)
  const schedIdx = tabItems.findIndex(([key]) => key === 'waitlist') !== -1
    ? tabItems.findIndex(([key]) => key === 'waitlist')
    : tabItems.findIndex(([key]) => key === 'schedule')
  if (schedIdx !== -1) {
    tabItems.splice(schedIdx + 1, 0, ['messages', 'Messages'])
  } else if (tabItems.length >= 2) {
    tabItems.splice(2, 0, ['messages', 'Messages'])
  }

  const messagesTabEntry = tabItems.find(([key]) => key === 'messages')
  const messagesBadge = messagesTabEntry ? unreadCount : 0

  // Insert Language Coverage right after Volunteers, but only for the three
  // roles allowed to see it. Works regardless of which branch above produced
  // tabItems, since every branch that could match these roles includes 'volunteers'.
  if (canSeeLanguageCoverage) {
    const volIdx = tabItems.findIndex(([key]) => key === 'volunteers')
    tabItems.splice(volIdx === -1 ? tabItems.length : volIdx + 1, 0, ['languages', 'Languages'])
  }

  // Newsletter email list: only the Director and Administrative Assistant.
  if (canSeeNewsletter) {
    const volIdx = tabItems.findIndex(([key]) => key === 'volunteers')
    if (volIdx !== -1) tabItems.splice(volIdx + 1, 0, ['newsletter', 'Newsletter'])
  }

  // ── Desktop header groupings — derived from tabItems, so they automatically
  // respect whatever this role does/doesn't have access to. ──────────────────
  const volunteerMenuItems = VOLUNTEER_GROUP_KEYS
    .map(k => tabItems.find(([key]) => key === k))
    .filter(Boolean)
  const providerMenuItems = PROVIDER_GROUP_KEYS
    .map(k => tabItems.find(([key]) => key === k))
    .filter(Boolean)
  const groupedKeySet = new Set([...VOLUNTEER_GROUP_KEYS, ...PROVIDER_GROUP_KEYS])
  const otherMenuItems = tabItems.filter(([key]) => !groupedKeySet.has(key))

  const showVolunteersMenu = volunteerMenuItems.length > 0
  const showProvidersMenu  = providerMenuItems.some(([key]) => PROVIDER_GROUP_CORE_KEYS.includes(key))

  function toggleHeaderMenu(name) {
    setOpenMenu(m => (m === name ? null : name))
  }
  function closeHeaderMenu() {
    setOpenMenu(null)
  }

  const DAY_ORDER   = { monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4, saturday: 5, sunday: 6 }

  // ── Data loaders ────────────────────────────────────────────────────────────

  // Volunteers: fetch all profile fields once; subsequent mutations patch local state
  async function loadVolunteers() {
    const { data } = await supabase
      .from('profiles')
      .select(PROFILE_LIST_COLS)
      .order('full_name')
    const list = data || []
    setVolunteers(list)
    loadVolunteerPhotoUrls(list)
  }

  // Sign avatar URLs for the Volunteers list in one batched request, reusing
  // any still-fresh URL from the cache. Rows without an avatar are skipped so
  // those cards keep showing the name initial.
  async function loadVolunteerPhotoUrls(list) {
    const now = Date.now()
    const paths = [...new Set((list || []).map(v => v.avatar_url).filter(Boolean))]
    const stale = paths.filter(path => {
      const hit = avatarUrlCache.get(path)
      return !hit || now - hit.signedAt > AVATAR_URL_TTL_MS
    })
    if (stale.length) {
      const { data: signed } = await supabase.storage.from('avatars').createSignedUrls(stale, 3600)
      ;(signed || []).forEach(row => {
        if (row?.path && row.signedUrl) avatarUrlCache.set(row.path, { url: row.signedUrl, signedAt: now })
      })
    }
    const map = {}
    ;(list || []).forEach(v => {
      const hit = v.avatar_url ? avatarUrlCache.get(v.avatar_url) : null
      if (hit?.url) map[v.id] = hit.url
    })
    setVolunteerPhotoUrls(prev => ({ ...prev, ...map }))
  }

  // Guest organizations + recent guest submissions. Tables may not exist yet
  // (migrations run separately), so failures resolve to empty lists instead
  // of breaking the Volunteers tab. Self-contained: no profiles linkage.
  async function loadGuestOrgs() {
    setGuestOrgsLoading(true)
    try {
      const [{ data: orgs }, { data: recent }] = await Promise.all([
        supabase.from('guest_organizations').select('id,name,is_active').order('name'),
        supabase.from('guest_hours_submissions')
          .select('id,guest_name,organization_id,work_date,arrival_time,exit_time,duration_hours,submitted_at')
          .order('submitted_at', { ascending: false })
          .limit(60),
      ])
      setGuestOrgs(orgs || [])
      setGuestHoursRecent(recent || [])
    } catch (e) {
      console.error('loadGuestOrgs failed (migrations may not be applied yet):', e)
      setGuestOrgs([])
      setGuestHoursRecent([])
    } finally {
      setGuestOrgsLoading(false)
    }
  }

  // Totals per org across ALL guest submissions (not just the recent 60).
  // Paginates in 1000-row chunks; fine for expected kiosk volume.
  const [guestHoursTotals, setGuestHoursTotals] = useState({})
  async function loadGuestHoursTotals() {
    try {
      let from = 0
      const totals = {}
      for (;;) {
        const { data, error } = await supabase
          .from('guest_hours_submissions')
          .select('organization_id,duration_hours')
          .range(from, from + 999)
        if (error || !data || data.length === 0) break
        data.forEach(r => {
          if (!totals[r.organization_id]) totals[r.organization_id] = { hours: 0, count: 0 }
          totals[r.organization_id].hours += Number(r.duration_hours) || 0
          totals[r.organization_id].count += 1
        })
        if (data.length < 1000) break
        from += 1000
      }
      setGuestHoursTotals(totals)
    } catch (e) {
      console.error('loadGuestHoursTotals failed:', e)
    }
  }

  async function handleToggleGuestOrg(org) {
    setTogglingGuestOrgId(org.id)
    const next = !org.is_active
    const { error } = await supabase
      .from('guest_organizations')
      .update({ is_active: next })
      .eq('id', org.id)
    if (error) {
      showMessage(error.message, 'error')
    } else {
      setGuestOrgs(prev => prev.map(o => (o.id === org.id ? { ...o, is_active: next } : o)))
      await audit(next ? 'reactivated_guest_org' : 'deactivated_guest_org', 'guest_organization', org.id, org.name)
      showMessage(`${org.name} ${next ? 'reactivated' : 'deactivated'}`, 'success')
    }
    setTogglingGuestOrgId(null)
  }

  async function handleCreateGuestOrg(e) {
    e.preventDefault()
    const name = (newGuestOrgName || '').trim().replace(/<[^>]*>/g, '')
    if (name.length < 2 || name.length > 60) {
      showMessage('Organization name must be 2–60 characters.', 'error')
      return
    }
    setCreatingGuestOrg(true)
    const { data, error } = await supabase
      .from('guest_organizations')
      .insert({ name })
      .select('id,name,is_active')
      .single()
    if (error) {
      showMessage(
        error.code === '23505' ? `"${name}" already exists.` : error.message,
        'error'
      )
    } else {
      setGuestOrgs(prev => [...prev, data].sort((a, b) => a.name.localeCompare(b.name)))
      setNewGuestOrgName('')
      await audit('created_guest_org', 'guest_organization', data.id, data.name)
      showMessage(`"${data.name}" added!`, 'success')
    }
    setCreatingGuestOrg(false)
  }

  // Active shifts: only the columns Live/stats actually need
  async function loadActiveShifts() {
    const { data } = await supabase
      .from('shifts')
      .select('id,volunteer_id,clock_in,profiles(id,full_name)')
      .is('clock_out', null)
    setActiveShifts(data || [])
  }

  async function loadCallouts() {
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
    const cols = 'id,volunteer_id,callout_date,day_of_week,shift_time,role,reason,status,is_read,covered_by,submitted_at,volunteer:profiles!callouts_volunteer_id_fkey(full_name)'

    // Fetch pending first (priority), then fill remaining slots with approved
    // (covered or not — Live.js and the callouts tab need covered ones too,
    // both to render the "covered" badge and so computeExpectedNotClockedIn
    // correctly excludes volunteers who called out and got covered).
    const [{ data: pendingData }, { data: approvedData }] = await Promise.all([
      supabase.from('callouts').select(cols)
        .gte('callout_date', todayStr)
        .or('status.eq.pending,status.is.null')
        .order('callout_date', { ascending: true })
        .limit(CALLOUTS_LIMIT),
      supabase.from('callouts').select(cols)
        .gte('callout_date', todayStr)
        .eq('status', 'approved')
        .order('callout_date', { ascending: true })
        .limit(CALLOUTS_LIMIT),
    ])

    const pending  = (pendingData  || [])
    const approved = (approvedData || []).filter(a => !pending.some(p => p.id === a.id))
    const merged   = [...pending, ...approved].slice(0, CALLOUTS_LIMIT)

    setCallouts(merged.map(c => ({ ...c, profiles: c.volunteer, status: c.status ?? (c.is_read ? 'approved' : 'pending') })))
  }

  async function loadSchedule() {
    const { data } = await supabase
       .from('schedule')
       .select('id,volunteer_id,day_of_week,shift_time,role,start_date,end_date,week_pattern,notes,profiles(id,full_name,trained_roles)')
       .order('role')
     setSchedule(data || [])
   }

  async function loadCoverRequests() {
    // Fetch pending cover requests first, then reviewed ones to fill remaining slots
    const cols = 'id,callout_id,volunteer_id,status,requested_at,shift_date,shift_time,role,reviewed_at,profiles(full_name)'
    const COVER_LIMIT = 100
    const [{ data: pendingData }, { data: reviewedData }] = await Promise.all([
      supabase.from('shift_cover_requests').select(cols)
        .eq('status', 'pending')
        .order('requested_at', { ascending: false }),
      supabase.from('shift_cover_requests').select(cols)
        .neq('status', 'pending')
        .order('requested_at', { ascending: false })
        .limit(COVER_LIMIT),
    ])
    const pending  = (pendingData  || [])
    const reviewed = (reviewedData || []).filter(r => !pending.some(p => p.id === r.id))
    setCoverRequests([...pending, ...reviewed])
  }

  // ── Shifts pagination ───────────────────────────────────────────────────────
  async function loadShiftsFirstPage(volId = '') {
    setShiftsLoading(true)
    let q = supabase
      .from('shifts')
      .select('id,volunteer_id,clock_in,clock_out,role,profiles(id,full_name)')
      .order('clock_in', { ascending: false })
      .limit(SHIFTS_PAGE)
    if (volId) q = q.eq('volunteer_id', volId)
    const { data } = await q
    const rows = data || []
    setAllShifts(rows)
    setShiftsHasMore(rows.length === SHIFTS_PAGE)
    setShiftsCursor(rows.length > 0 ? rows[rows.length - 1].clock_in : null)
    setShiftsLoading(false)
  }

  async function loadMoreShifts() {
    if (!shiftsCursor || shiftsLoadingMore) return
    setShiftsLoadingMore(true)
    let q = supabase
      .from('shifts')
      .select('id,volunteer_id,clock_in,clock_out,role,profiles(id,full_name)')
      .order('clock_in', { ascending: false })
      .lt('clock_in', shiftsCursor)
      .limit(SHIFTS_PAGE)
    if (shiftFilterVolId) q = q.eq('volunteer_id', shiftFilterVolId)
    const { data } = await q
    const rows = data || []
    setAllShifts(prev => [...prev, ...rows])
    setShiftsHasMore(rows.length === SHIFTS_PAGE)
    setShiftsCursor(rows.length > 0 ? rows[rows.length - 1].clock_in : null)
    setShiftsLoadingMore(false)
  }

  // ── Hours pagination ────────────────────────────────────────────────────────
  // Narrow hours columns — only what the UI renders
  const HOURS_COLS = 'id,volunteer_id,work_date,hours,role,notes,status,submitted_at,reviewed_at,profiles(full_name,role)'

  // You can't review your own request
  async function loadPendingHours() {
    setHoursLoading(true)
    const { data } = await supabase
      .from('hours_submissions')
      .select(HOURS_COLS)
      .eq('status', 'pending')
      .order('submitted_at', { ascending: false })
    setPendingHours((data || []).filter(h => h.volunteer_id !== user?.id))
    setHoursLoading(false)
  }

  async function loadReviewedHoursFirstPage() {
    setReviewedHoursLoading(true)
    const { data } = await supabase
      .from('hours_submissions')
      .select(HOURS_COLS)
      .neq('status', 'pending')
      .order('submitted_at', { ascending: false })
      .limit(HOURS_PAGE)
    const rows = (data || []).filter(h => h.volunteer_id !== user?.id)
    setReviewedHours(rows)
    setReviewedHoursHasMore(rows.length === HOURS_PAGE)
    setReviewedHoursCursor(rows.length > 0 ? rows[rows.length - 1].submitted_at : null)
    setReviewedHoursLoading(false)
  }

  async function loadMoreReviewedHours() {
    if (!reviewedHoursCursor || reviewedHoursLoading) return
    setReviewedHoursLoading(true)
    const { data } = await supabase
      .from('hours_submissions')
      .select(HOURS_COLS)
      .neq('status', 'pending')
      .lt('submitted_at', reviewedHoursCursor)
      .order('submitted_at', { ascending: false })
      .limit(HOURS_PAGE)
    const rows = (data || []).filter(h => h.volunteer_id !== user?.id)
    setReviewedHours(prev => [...prev, ...rows])
    setReviewedHoursHasMore(rows.length === HOURS_PAGE)
    setReviewedHoursCursor(rows.length > 0 ? rows[rows.length - 1].submitted_at : null)
    setReviewedHoursLoading(false)
  }

  // ── Audit pagination ────────────────────────────────────────────────────────
  // Narrow audit columns to what's rendered
  const AUDIT_COLS = 'id,admin_id,action,target_type,target_id,target_name,details,created_at,admin:profiles!audit_logs_admin_id_fkey(full_name)'

  function buildAuditQuery() {
    let q = supabase
      .from('audit_logs')
      .select(AUDIT_COLS)
      .order('created_at', { ascending: false })
    if (auditFilterAdmin)  q = q.eq('admin_id', auditFilterAdmin)
    if (auditFilterAction) q = q.eq('action', auditFilterAction)
    if (auditFilterFrom)   q = q.gte('created_at', auditFilterFrom + 'T00:00:00Z')
    if (auditFilterTo)     q = q.lte('created_at', auditFilterTo + 'T23:59:59Z')
    return q
  }

  async function loadAuditFirstPage() {
    setAuditLoading(true)
    setAuditLogs([])
    setAuditCursor(null)
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()
    const { data } = await buildAuditQuery()
      .gte('created_at', twoWeeksAgo)
      .limit(AUDIT_PAGE)
    const rows = (data || []).filter(log => log.action !== 'sent_message')
    setAuditLogs(rows)
    setAuditHasMore(rows.length === AUDIT_PAGE)
    setAuditCursor(rows.length > 0 ? rows[rows.length - 1].created_at : null)
    setAuditLoading(false)
  }

  async function loadMoreAudit() {
    if (!auditCursor || auditLoadingMore) return
    setAuditLoadingMore(true)
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()
    const { data } = await buildAuditQuery()
      .gte('created_at', twoWeeksAgo)
      .lt('created_at', auditCursor)
      .limit(AUDIT_PAGE)
    const rows = (data || []).filter(log => log.action !== 'sent_message')
    setAuditLogs(prev => [...prev, ...rows])
    setAuditHasMore(rows.length === AUDIT_PAGE)
    setAuditCursor(rows.length > 0 ? rows[rows.length - 1].created_at : null)
    setAuditLoadingMore(false)
  }

  // ── Per-volunteer lazy loaders ──────────────────────────────────────────────
  async function loadRecentShiftsForVolunteer(volunteerId) {
    setLoadingRecentShifts(true)
    const { data } = await supabase
      .from('shifts')
      .select('id,clock_in,clock_out,role')
      .eq('volunteer_id', volunteerId)
      .not('clock_out', 'is', null)
      .order('clock_in', { ascending: false })
      .limit(10)
    setRecentShifts(data || [])
    setLoadingRecentShifts(false)
  }

  async function loadScheduledShiftsForVolunteer(volunteerId) {
    setLoadingScheduledShifts(true)
    const { data } = await supabase
      .from('schedule')
      .select('id,day_of_week,shift_time,role,week_pattern,start_date,end_date,notes')
      .eq('volunteer_id', volunteerId)
      .order('day_of_week')
    setScheduledShifts(data || [])
    setLoadingScheduledShifts(false)
  }

  // Volunteer total hours: fetch only the two timestamp columns needed for math
  async function loadVolunteerTotalHours(volunteerId) {
    setLoadingVolHours(true)
    const { data } = await supabase
      .from('shifts')
      .select('clock_in,clock_out')
      .eq('volunteer_id', volunteerId)
      .not('clock_out', 'is', null)
    const total = (data || []).reduce((acc, s) => acc + (asUTC(s.clock_out) - asUTC(s.clock_in)) / 3600000, 0).toFixed(1)
    setVolunteerTotalHours(total)
    setLoadingVolHours(false)
  }

  // First shift on record: earliest row in the shifts table for this volunteer
  async function loadFirstShiftForVolunteer(volunteerId) {
    setLoadingFirstShift(true)
    const { data } = await supabase
      .from('shifts')
      .select('clock_in')
      .eq('volunteer_id', volunteerId)
      .order('clock_in', { ascending: true })
      .limit(1)
      .maybeSingle()
    setFirstShiftDate(data?.clock_in || null)
    setLoadingFirstShift(false)
  }

  // ── Profile photo helpers ───────────────────────────────────────────────────

  // Fetch a short-lived signed URL for a volunteer's avatar (called lazily on
  // profile open). Reuses the cached URL from the Volunteers list when fresh so
  // the browser can serve the image from its cache.
  async function loadProfilePhoto(avatarPath) {
    if (!avatarPath) { setProfilePhotoUrl(null); return }
    const hit = avatarUrlCache.get(avatarPath)
    if (hit && Date.now() - hit.signedAt <= AVATAR_URL_TTL_MS) {
      setProfilePhotoUrl(hit.url)
      return
    }
    setProfilePhotoLoading(true)
    const { data } = await supabase.storage.from('avatars').createSignedUrl(avatarPath, 3600)
    if (data?.signedUrl) avatarUrlCache.set(avatarPath, { url: data.signedUrl, signedAt: Date.now() })
    setProfilePhotoUrl(data?.signedUrl || null)
    setProfilePhotoLoading(false)
  }

  async function handleProfilePhotoUpload(file) {
    if (!file || !selectedVolunteer) return
    setUploadingPhoto(true)
    try {
      const compressed = await squareImage(file)
      const path = `${selectedVolunteer.id}/avatar.jpg`
      const { error: uploadErr } = await supabase.storage
        .from('avatars')
        .upload(path, compressed, { contentType: 'image/jpeg', upsert: true })
      if (uploadErr) { showMessage(uploadErr.message, 'error'); return }

      // Store the path in the profile row
      const { error: dbErr } = await supabase.from('profiles').update({ avatar_url: path }).eq('id', selectedVolunteer.id)
      if (dbErr) { showMessage(dbErr.message, 'error'); return }

      // Refresh signed URL
      const { data } = await supabase.storage.from('avatars').createSignedUrl(path, 3600)
      const freshUrl = data?.signedUrl || null
      setProfilePhotoUrl(freshUrl)
      if (freshUrl) avatarUrlCache.set(path, { url: freshUrl, signedAt: Date.now() })
      // Keep the Volunteers list in sync and clear any prior load failure.
      setVolunteerPhotoUrls(prev => ({ ...prev, [selectedVolunteer.id]: freshUrl }))
      setFailedPhotoIds(prev => {
        if (!prev[selectedVolunteer.id]) return prev
        const next = { ...prev }
        delete next[selectedVolunteer.id]
        return next
      })

      // Patch local state
      const fresh = { ...selectedVolunteer, avatar_url: path }
      setSelectedVolunteer(fresh)
      setVolunteers(prev => prev.map(v => v.id === selectedVolunteer.id ? fresh : v))
      await audit('uploaded_avatar', 'volunteer', selectedVolunteer.id, selectedVolunteer.full_name)
      showMessage('Photo updated!', 'success')
    } catch (e) {
      showMessage('Failed to upload photo: ' + e.message, 'error')
    } finally {
      setUploadingPhoto(false)
    }
  }

  // Date-cover shifts: only id, volunteer_id, clock_in, and the name join
  async function loadDateCoverShifts(date) {
    const { data } = await supabase
      .from('shifts')
      .select('id,volunteer_id,clock_in,profiles(id,full_name)')
      .gte('clock_in', date + 'T00:00:00Z')
      .lt('clock_in', date + 'T23:59:59Z')
    setDateCoverShifts(data || [])
  }

  // ── Tab switcher ────────────────────────────────────────────────────────────
  function switchTab(key) {
    if (key === 'pipeline') pipelineMounted.current = true
    setTab(key)
    setSelectedVolunteer(null)
    setAddingRole(null)
    setEditingEntryId(null)
    if (!loadedTabs.current.has(key)) {
      loadedTabs.current.add(key)
    if (key === 'shifts') { loadShiftsFirstPage(); loadGuestOrgs(); loadGuestHoursTotals() }
    if (key === 'hours')  loadPendingHours()
    if (key === 'audit')  loadAuditFirstPage()
    if (key === 'volunteers') { loadGuestOrgs(); loadGuestHoursTotals() }
    if (key === 'messages') fetchMessages(user?.id)
  }
  }

  // ── Init ────────────────────────────────────────────────────────────────────
  useEffect(() => {
    async function init() {
      const { data: { session } } = await supabase.auth.getSession()
      const user = session?.user
      setUser(user)
      if (!user) { window.location.href = '/'; return }
      // Fetch only the admin profile fields we actually use
      const { data: p } = await supabase
        .from('profiles')
        .select('id,full_name,email,role,default_role,affiliation')
        .eq('id', user.id).single()
      // Office Managers no longer use the admin page — they get a view-only
      // layout on the Clinical Supervisor page instead.
      if (p?.default_role === 'Office Manager') { window.location.href = '/clinical-supervisor'; return }
      if (p?.role !== 'admin') { window.location.href = '/volunteer'; return }
      if (!hasAdminAccess(p)) {
        setProfile(p)
        setAccessDenied(true)
        setLoading(false)
        return
      }
       setProfile(p)
       if (p?.default_role === 'Credentialing') setTab('providers')
       await Promise.all([loadVolunteers(), loadActiveShifts(), loadCallouts(), loadSchedule(), loadCoverRequests()])
       fetchMessages(user.id, p)
       // Guest orgs load best-effort (tables may not exist until migrations run).
      loadGuestOrgs()
      loadGuestHoursTotals()
      setLoading(false)
    }
    init()
    const interval = setInterval(() => setCurrentTime(getMountainNow()), 60000)
    return () => clearInterval(interval)
  }, [])

  // ── Messages badge ──────────────────────────────────────────────────
  // Old: every INSERT re-downloaded 50 full messages (+ sender join), every read
  // receipt, and the entire profiles table (which the badge never used).
  // New: a light delta loader (shared with the volunteer page) — first call
  // fetches the window, later calls only fetch rows newer than the watermark,
  // and realtime INSERT payloads are folded in with no query at all.
  const badgeLoaderRef = useRef(null)
  if (!badgeLoaderRef.current) badgeLoaderRef.current = createUnreadBadgeLoader(supabase, countUnreadThreads)
  const tabRef = useRef('dashboard')
  tabRef.current = tab

  async function fetchMessages(userId, prof = profileRef.current, opts) {
    if (!userId) return
    // Same visibility rules as MessageTab, so the badge matches the tab.
    const count = await badgeLoaderRef.current.load({ id: userId }, prof, opts)
    if (count != null) setUnreadCount(count)
  }

  // Leaving the Messages tab: reads were just made there, so re-verify them once.
  const prevTabRef = useRef(tab)
  useEffect(() => {
    const was = prevTabRef.current
    prevTabRef.current = tab
    if (was === 'messages' && tab !== 'messages' && user?.id) {
      fetchMessages(user.id, profileRef.current, { forceReads: true })
    }
  }, [tab])

  // ── Real-time subscription: update badge immediately when new messages arrive ──
  useEffect(() => {
    if (!user) return
    const channel = supabase
      .channel('messages-unread')
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'messages',
      }, (payload) => {
        if (tabRef.current === 'messages') return // MessageTab handles it
        const count = badgeLoaderRef.current.ingest(payload?.new, { id: user.id }, profileRef.current)
        if (count != null) setUnreadCount(count)
      })
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'message_reads',
        filter: `user_id=eq.${user.id}`,
      }, (payload) => {
        if (tabRef.current === 'messages') return
        const count = badgeLoaderRef.current.ingestRead(payload?.new?.message_id, { id: user.id }, profileRef.current)
        if (count != null) setUnreadCount(count)
      })
    channel.subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [user])
  // -- Live Refresh ------------------------------------------------------------

    useEffect(() => {
        if (loading || tab !== 'dashboard') return

        let refreshing = false

        async function refreshLiveData() {
            if (refreshing) return
            refreshing = true

            try {
                await Promise.all([
                    loadActiveShifts(),
                    loadCallouts(),
                    loadSchedule(),
                ])

                setLastLiveRefresh(new Date())
            } catch (err) {
                console.error('Live refresh failed:', err)
            } finally {
                refreshing = false
            }
        }

        void refreshLiveData()

        // Refresh every 5 min, but skip ticks while the tab is hidden
        // (saves egress); refresh on return to visibility.
        const interval = setInterval(() => {
            if (document.visibilityState !== 'visible') return
            void refreshLiveData()
        }, 5 * 60 * 1000)

        function handleVisibilityChange() {
            if (document.visibilityState === 'visible') {
                void refreshLiveData()
            }
        }

        document.addEventListener('visibilitychange', handleVisibilityChange)

        return () => {
            clearInterval(interval)
            document.removeEventListener('visibilitychange', handleVisibilityChange)
        }
    }, [tab, loading])

  // ── Audit helper ────────────────────────────────────────────────────────────
  async function audit(action, target_type, target_id, target_name, details) {
    try {
      await supabase.from('audit_logs').insert({
        admin_id: profile.id, action, target_type,
        target_id: target_id ? String(target_id) : null,
        target_name: target_name || null,
        details: details || null,
      })
    } catch (e) { console.error('audit log failed:', e) }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────
  function totalHours(shifts) {
    return (shifts || []).reduce((acc, s) => {
      if (!s.clock_out) return acc
      return acc + (asUTC(s.clock_out) - asUTC(s.clock_in)) / 3600000
    }, 0).toFixed(1)
  }
  function calcShiftHours(clock_in, clock_out) {
    if (!clock_out) return null
    return ((asUTC(clock_out) - asUTC(clock_in)) / 3600000).toFixed(1)
  }
  function showMessage(text, type) { setToast({ text, type }); setTimeout(() => setToast(null), 3500) }

  function getEntries(day, shift, role) {
    if (!scheduleDate) return visibleSchedule.filter(s => s.day_of_week === day && s.shift_time === shift && s.role === role)
    const d = new Date(scheduleDate + 'T12:00:00'); let count = 0; const target = d.getDay()
    const check = new Date(d.getFullYear(), d.getMonth(), 1)
    while (check <= d) { if (check.getDay() === target) count++; check.setDate(check.getDate() + 1) }
    return visibleSchedule.filter(s => {
      if (s.day_of_week !== day || s.shift_time !== shift || s.role !== role) return false
      if (s.start_date && s.start_date > scheduleDate) return false
      if (s.end_date   && s.end_date   < scheduleDate) return false
      if (s.week_pattern === 'odd'  && count % 2 !== 1) return false
      if (s.week_pattern === 'even' && count % 2 !== 0) return false
      return true
    })
  }

  const { list: expectedVolunteers } = computeExpectedNotClockedIn({ schedule: visibleSchedule, callouts: visibleCallouts, activeShifts: visibleActiveShifts, volunteers: visibleVolunteers })
  const visiblePendingHours = labVolunteerIds ? pendingHours.filter(h => labVolunteerIds.has(h.volunteer_id)) : pendingHours

  // Resolve the full profile row for a volunteer id so avatars opened from the
  // schedule/shift views land on the same detail panel as the Volunteers list.
  function openVolunteerById(id) {
    if (!id) return
    const v = volunteers.find(x => x.id === id)
    if (v) openVolunteer(v)
  }

  function openVolunteer(v) {
    volunteerReturnTab.current = tab
    setTab('volunteers')
    setSelectedVolunteer(v)
    setEditForm({
      full_name: v.full_name||'', email: v.email||'', phone: v.phone||'',
      affiliation: v.affiliation||'', credentials: v.credentials||'',
      languages: v.languages||'', role: v.role||'volunteer',
      sma_name: v.sma_name||'', sma_contact: v.sma_contact||'',
      school: v.school||'', default_role: v.default_role||'',
      advisor_name: v.advisor_name||'', advisor_contact: v.advisor_contact||'',
      intern_school: v.intern_school||'', intern_department: v.intern_department||'',
      license_exp: v.license_exp||'', bls_exp: v.bls_exp||'',
      dea_exp: v.dea_exp||'', ftca_exp: v.ftca_exp||'', tb_exp: v.tb_exp||'',
      end_date: v.end_date || '', status_reason: v.status_reason || '',
    })
    setNotesDraft(v.admin_notes || '')
    setStatusForm({ status: v.status || 'active', status_reason: v.status_reason || '' })
    setEditing(false)
    setShowRecentShifts(false); setShowScheduledShifts(false)
    setRecentShifts([]); setScheduledShifts([])
    setVolunteerTotalHours(null)
    loadVolunteerTotalHours(v.id)
    setFirstShiftDate(null)
    loadFirstShiftForVolunteer(v.id)
    setEndDateInput(v.end_date || '')
    // Lazy-load photo only when a profile is selected
    setProfilePhotoUrl(null)
    loadProfilePhoto(v.avatar_url || null)
  }

  function handleToggleRecentShifts(volunteerId) {
    if (!showRecentShifts) { setShowRecentShifts(true); loadRecentShiftsForVolunteer(volunteerId) }
    else setShowRecentShifts(false)
  }
  function handleToggleScheduledShifts(volunteerId) {
    if (!showScheduledShifts) { setShowScheduledShifts(true); loadScheduledShiftsForVolunteer(volunteerId) }
    else setShowScheduledShifts(false)
  }

  // ── Mutations ───────────────────────────────────────────────────────────────

  // Patch a single callout in local state instead of re-fetching the whole list
  function patchCallout(id, patch) {
    setCallouts(prev => prev.map(c => c.id === id ? { ...c, ...patch } : c))
  }

  async function approveCallout(callout) {
    const { error } = await supabase.from('callouts').update({ status: 'approved', is_read: true }).eq('id', callout.id)
    if (error) { showMessage(error.message, 'error'); return }
    showMessage('Substitution request approved — shift is now open for coverage', 'success')
    await audit('approved_callout', 'callout', callout.id, callout.profiles?.full_name, `${callout.callout_date} ${callout.shift_time}`)
    patchCallout(callout.id, { status: 'approved', is_read: true })
  }

  async function denyCallout(id) {
    const callout = callouts.find(c => c.id === id)
    const { error } = await supabase.from('callouts').update({ status: 'denied', is_read: true }).eq('id', id)
    if (error) { showMessage(error.message, 'error'); return }
    showMessage('Substitution request denied.', 'success')
    await audit('denied_callout', 'callout', id, callout?.profiles?.full_name, `${callout?.callout_date} ${callout?.shift_time}`)
    patchCallout(id, { status: 'denied', is_read: true })
  }

  async function approveCover(req) {
    setApprovingCoverId(req.id)

    if (req.callout_id === null) {

        if (!req.shift_date || !req.shift_time || !req.role) {
            showMessage('Broken opening request, missing data', 'error')
            setApprovingCoverId(null)
            return
        }

        const [year, month, day] = req.shift_date.split('-').map(Number)
        const weekdayIndex = new Date(
            Date.UTC(year, month - 1, day)
        ).getUTCDay()

        const dayName = [
            'sunday',
            'monday',
            'tuesday',
            'wednesday',
            'thursday',
            'friday',
            'saturday',
        ][weekdayIndex]

        const roleCapacity = getRoleCapacity(dayName, req.shift_time, req.role)

        // refresh to make sure we don't double schedule
        const [
            { data: slotSchedule, error: scheduleError },
            { count: approvedCount, error: approvedError },
        ] = await Promise.all([
            supabase
                .from('schedule')
                .select('volunteer_id,start_date,end_date,week_pattern')
                .eq('day_of_week', dayName)
                .eq('shift_time', req.shift_time)
                .eq('role', req.role),

            supabase
                .from('shift_cover_requests')
                .select('id', { count: 'exact', head: true })
                .is('callout_id', null)
                .eq('shift_date', req.shift_date)
                .eq('shift_time', req.shift_time)
                .eq('role', req.role)
                .eq('status', 'approved'),
        ])

        if (scheduleError || approvedError) {
            showMessage(
                scheduleError?.message || approvedError?.message,
                'error'
            )
            setApprovingCoverId(null)
            return
        }

        const scheduledCount = (slotSchedule || []).filter(row =>
            (!row.start_date || row.start_date <= req.shift_date) &&
            (!row.end_date || row.end_date >= req.shift_date) &&
            isActiveThisWeek(req.shift_date, row.week_pattern)
        ).length

        const openingsBeforeApproval = Math.max(
            (roleCapacity || 0) - scheduledCount - (approvedCount || 0),
            0
        )

        if (openingsBeforeApproval <= 0) {
            showMessage("The shift this request is asking for is full.", "warning")
            setApprovingCoverId(null)
            return
        }

        const now = new Date().toISOString()

        const { error: approvalError } = await supabase
            .from('shift_cover_requests')
            .update({
                status: 'approved',
                reviewed_at: now,
            })
            .eq('id', req.id)
            .eq('status', 'pending')

        if (approvalError) {
            showMessage(approvalError.message, 'error')
        } else {
            showMessage("Shift successfully approved!", 'success')
            setCoverRequests(previous =>
                previous.map(request =>
                    request.id === req.id
                        ? {
                            ...request,
                            status: 'approved',
                            reviewed_at: now,
                        }
                        : request
                )
            )

            await audit(
                'approved_cover',
                'clinic_opening',
                req.id,
                req.profiles?.full_name,
                `${req.shift_date} ${req.shift_time} ${req.role}`
            )
        }

        setApprovingCoverId(null)
        return
    }

    const callout = callouts.find(c => c.id === req.callout_id)
    if (!callout) { showMessage('Substitution request not found', 'error'); setApprovingCoverId(null); return }

    const { error: coverErr } = await supabase.from('callouts').update({ covered_by: req.volunteer_id }).eq('id', req.callout_id)
    if (coverErr) { showMessage(`Approval not saved: ${coverErr.message}`, 'error'); setApprovingCoverId(null); return }
    const { error: reviewErr } = await supabase.from('shift_cover_requests').update({ status: 'approved', reviewed_at: new Date().toISOString() }).eq('id', req.id)
    if (reviewErr) { showMessage(`Approval not saved: ${reviewErr.message}`, 'error'); setApprovingCoverId(null); return }
    const { error: denyErr } = await supabase.from('shift_cover_requests').update({ status: 'denied', reviewed_at: new Date().toISOString() }).eq('callout_id', req.callout_id).neq('id', req.id)
    if (denyErr) { showMessage(`Approval not saved: ${denyErr.message}`, 'error'); setApprovingCoverId(null); return }

    showMessage(`${req.profiles?.full_name} approved to cover shift!`, 'success')
    await audit('approved_cover', 'callout', req.callout_id, req.profiles?.full_name, `covering ${callout.callout_date} ${callout.shift_time}`)

    // Patch local state — no full re-fetch
    patchCallout(req.callout_id, { covered_by: req.volunteer_id })
    setCoverRequests(prev => prev.map(r => {
      if (r.callout_id !== req.callout_id) return r
      return { ...r, status: r.id === req.id ? 'approved' : 'denied', reviewed_at: new Date().toISOString() }
    }))
    setApprovingCoverId(null)
  }

  async function denyCover(id) {
    setApprovingCoverId(id)
    const req = coverRequests.find(r => r.id === id)
    const { error } = await supabase.from('shift_cover_requests').update({ status: 'denied', reviewed_at: new Date().toISOString() }).eq('id', id)
    if (error) { showMessage(error.message, 'error'); setApprovingCoverId(null); return }
    showMessage('Cover request denied.', 'success')

    const isClinicRequest = req?.callout_id === null

    await audit(
      'denied_cover',
      isClinicRequest ? 'clinic_opening' : 'callout',
      isClinicRequest ? req?.id : req?.callout_id,
      req?.profiles?.full_name,
      isClinicRequest
          ? `${req?.shift_date} ${req?.shift_time} ${req?.role}`
          : null
    )

    // Patch local state
    setCoverRequests(prev => prev.map(r => r.id === id ? { ...r, status: 'denied', reviewed_at: new Date().toISOString() } : r))
    setApprovingCoverId(null)
  }

  async function handleShiftEditSave(shiftId) {
    setSavingShift(true)
    const clockIn  = fromMountainInputValue(shiftEditForm.clock_in)
    const clockOut = shiftEditForm.clock_out ? fromMountainInputValue(shiftEditForm.clock_out) : null
    if (clockOut) {
      const hours = (new Date(clockOut) - new Date(clockIn)) / 3600000
      if (hours <= 0) { showMessage('Clock-out must be after clock-in.', 'error'); setSavingShift(false); return }
      if (hours > 15) { showMessage('Shifts cannot be longer than 15 hours.', 'error'); setSavingShift(false); return }
    }
    const shift = allShifts.find(s => s.id === shiftId)
    const { error } = await supabase.from('shifts').update({ clock_in: clockIn, clock_out: clockOut, role: shiftEditForm.role || null }).eq('id', shiftId)
    if (error) { showMessage(error.message, 'error'); setSavingShift(false); return }
    showMessage('Shift updated!', 'success')
    await audit('edited_shift', 'shift', shiftId, shift?.profiles?.full_name, `${formatDateTime(clockIn)} → ${clockOut ? formatDateTime(clockOut) : 'active'}`)
    setEditingShiftId(null)
    // Patch local shift list — avoid full re-fetch
    setAllShifts(prev => prev.map(s => s.id === shiftId ? { ...s, clock_in: clockIn, clock_out: clockOut, role: shiftEditForm.role || null } : s))
    // If the shift was active (no clock_out) it may have changed active status
    if (!clockOut) {
      // Still active: keep in activeShifts as-is (clock_in may have changed)
      setActiveShifts(prev => prev.map(s => s.id === shiftId ? { ...s, clock_in: clockIn } : s))
    } else {
      // Now closed: remove from activeShifts
      setActiveShifts(prev => prev.filter(s => s.id !== shiftId))
    }
    setSavingShift(false)
  }

  async function handleShiftDelete(shiftId) {
    if (!confirm('Delete this shift entry? This cannot be undone.')) return
    const shift = allShifts.find(s => s.id === shiftId)
    const { error } = await supabase.from('shifts').delete().eq('id', shiftId)
    if (error) { showMessage(error.message, 'error'); return }
    showMessage('Shift deleted.', 'success')
    await audit('deleted_shift', 'shift', shiftId, shift?.profiles?.full_name, `${formatDateTime(shift?.clock_in)}`)
    // Patch local state — no re-fetch
    setAllShifts(prev => prev.filter(s => s.id !== shiftId))
    setActiveShifts(prev => prev.filter(s => s.id !== shiftId))
  }

  async function approveHours(sub) {
    setApprovingHoursId(sub.id)
    const clockInUTC  = fromMountainInputValue(`${sub.work_date}T09:00`)
    const clockOutUTC = new Date(new Date(clockInUTC).getTime() + sub.hours * 3600000).toISOString()
    const { data: insertedShift, error: shiftErr } = await supabase.from('shifts').insert({ volunteer_id: sub.volunteer_id, clock_in: clockInUTC, clock_out: clockOutUTC, role: sub.role, affiliation: volunteers.find(v => v.id === sub.volunteer_id)?.affiliation || null }).select('id').single()
    if (shiftErr) { showMessage(shiftErr.message, 'error'); setApprovingHoursId(null); return }
    const reviewedAt = new Date().toISOString()
    const { error: statusErr } = await supabase.from('hours_submissions').update({ status: 'approved', reviewed_at: reviewedAt }).eq('id', sub.id)
    if (statusErr) {
      // Roll back the shift so a retry doesn't create a duplicate
      if (insertedShift?.id) await supabase.from('shifts').delete().eq('id', insertedShift.id)
      showMessage(`Approval not saved: ${statusErr.message}`, 'error')
      setApprovingHoursId(null)
      return
    }
    showMessage('Hours approved and shift created!', 'success')
    await audit('approved_hours', 'hours', sub.id, sub.profiles?.full_name, `${sub.hours}h on ${sub.work_date} (${sub.role})`)
    const reviewed = { ...sub, status: 'approved', reviewed_at: reviewedAt }
    setPendingHours(prev => prev.filter(h => h.id !== sub.id))
    setReviewedHours(prev => [reviewed, ...prev])
    setApprovingHoursId(null)
  }

  async function rejectHours(id) {
    setApprovingHoursId(id)
    const sub = pendingHours.find(h => h.id === id)
    const { error } = await supabase.from('hours_submissions').update({ status: 'rejected', reviewed_at: new Date().toISOString() }).eq('id', id)
    if (error) { showMessage(`Rejection not saved: ${error.message}`, 'error'); setApprovingHoursId(null); return }
    showMessage('Submission rejected.', 'success')
    await audit('rejected_hours', 'hours', id, sub?.profiles?.full_name, `${sub?.hours}h on ${sub?.work_date}`)
    const reviewed = { ...sub, status: 'rejected', reviewed_at: new Date().toISOString() }
    setPendingHours(prev => prev.filter(h => h.id !== id))
    setReviewedHours(prev => [reviewed, ...prev])
    setApprovingHoursId(null)
  }

  async function handleCreateShift(e) {
    e.preventDefault()
    if (!newShiftForm.volunteer_id || !newShiftForm.clock_in) return
    setCreatingShift(true)
    const clockIn  = fromMountainInputValue(newShiftForm.clock_in)
    const clockOut = newShiftForm.clock_out ? fromMountainInputValue(newShiftForm.clock_out) : null
    if (clockOut) {
      const hours = (new Date(clockOut) - new Date(clockIn)) / 3600000
      if (hours < 0) { showMessage('Clock-out must be after clock-in.', 'error'); setCreatingShift(false); return }
      if (hours > 15) { showMessage('Shifts cannot be longer than 15 hours. If this is intentional, please break up into multiple shifts.', 'error'); setCreatingShift(false); return }
    }
    const vol = volunteers.find(v => v.id === newShiftForm.volunteer_id)
    const { data: inserted, error } = await supabase
      .from('shifts')
      .insert({ volunteer_id: newShiftForm.volunteer_id, clock_in: clockIn, clock_out: clockOut, role: newShiftForm.role || null, affiliation: vol?.affiliation || null })
      .select('id,volunteer_id,clock_in,clock_out,role,affiliation,profiles(id,full_name)')
      .single()
    if (error) { showMessage(error.message, 'error'); setCreatingShift(false); return }
    showMessage('Shift entry created!', 'success')
    await audit('created_shift', 'shift', inserted?.id, vol?.full_name, `${formatDateTime(clockIn)}`)
    setNewShiftForm({ volunteer_id: '', clock_in: '', clock_out: '', role: '' })
    setShowNewShiftForm(false)
    // Prepend to local list — no full re-fetch
    setAllShifts(prev => [inserted, ...prev])
    if (!clockOut) setActiveShifts(prev => [{ id: inserted.id, volunteer_id: inserted.volunteer_id, clock_in: clockIn, profiles: inserted.profiles }, ...prev])
    setCreatingShift(false)
  }
  function resetEntryFormFields() {
    setAddVolId(''); setAddStartDate(''); setAddEndDate(''); setAddWeekPattern('every'); setAddNotes('')
  }
  function cancelEntryForm() {
    setAddingRole(null); setEditingEntryId(null); resetEntryFormFields()
  }
  // Clicking a schedule bubble opens the same form used for assigning, pre-filled.
  function startEditEntry(entry) {
    setShowClinicOpenings(false)
    setEditingEntryId(entry.id)
    setAddingRole(entry.role)
    setAddVolId(entry.volunteer_id || '')
    setAddStartDate(entry.start_date || '')
    setAddEndDate(entry.end_date || '')
    setAddWeekPattern(entry.week_pattern || 'every')
    setAddNotes(entry.notes || '')
  }
  async function handleAddEntry() {
    if (!addVolId) return;
    setAddingEntry(true);

    const vol = volunteers.find(v => v.id === addVolId);

    // --- DIRECTOR RBAC CHECK ---
    let needsProfileUpdate = false;

    const editingOriginal = editingEntryId ? schedule.find(x => x.id === editingEntryId) : null;
    const sameVolunteerEdit = editingOriginal && editingOriginal.volunteer_id === addVolId;

    if (!sameVolunteerEdit && (ADMIN_ROLES.includes(addingRole) || VOLUNTEER_UPDATE_DEFAULT_ROLES.includes(addingRole))) {
      if (vol?.default_role !== addingRole) {
        if (!isDirector) {
          showMessage(
            `Only Directors can assign volunteers without default_role = ${addingRole} to ${addingRole}.`,
            'error'
          );
          setAddingEntry(false);
          return;
        }

        needsProfileUpdate = true;
      }
    }

    const currentEntries = getEntries(scheduleDay, scheduleShift, addingRole)
      .filter(e => e.id !== editingEntryId);

    const effectiveCount = currentEntries.reduce((sum, entry) => {
      if (addStartDate && entry.end_date && entry.end_date < addStartDate)
        return sum;
      if (addEndDate && entry.start_date && entry.start_date > addEndDate)
        return sum;

      return sum + (entry.week_pattern === 'every' ? 1 : 0.5);
    }, 0);

    const limit = getRoleCapacity(scheduleDay, scheduleShift, addingRole);

    if (limit && effectiveCount >= limit && !canOverrideRoleLimits) {
      showMessage(`Limit reached for ${addingRole} (${limit})`, 'error');
      setAddingEntry(false);
      return;
    }

    if (limit && effectiveCount >= limit && canOverrideRoleLimits) {
      showMessage(
        `Limit for ${addingRole} (${limit}) exceeded — adding anyway`,
        'success'
      );
    }

    const exists = schedule.find(s => {
      if (
        s.id === editingEntryId ||
        s.volunteer_id !== addVolId ||
        s.day_of_week !== scheduleDay ||
        s.shift_time !== scheduleShift ||
        s.role !== addingRole
      ) {
        return false;
      }

      const aStart = s.start_date || '0000-01-01';
      const aEnd = s.end_date || '9999-12-31';
      const bStart = addStartDate || '0000-01-01';
      const bEnd = addEndDate || '9999-12-31';

      return aStart <= bEnd && bStart <= aEnd;
    });

    if (exists) {
      showMessage('Volunteer already assigned to this slot', 'error');
      setAddingEntry(false);
      return;
    }

    if (editingEntryId) {
      const { data: updated, error: updErr } = await supabase
        .from('schedule')
        .update({
          volunteer_id: addVolId,
          start_date: addStartDate || null,
          end_date: addEndDate || null,
          week_pattern: addWeekPattern || 'every',
          notes: addNotes || null,
        })
        .eq('id', editingEntryId)
        .select(
          'id, volunteer_id, day_of_week, shift_time, role, start_date, end_date, week_pattern, notes, profiles(id, full_name)'
        )
        .single();

      if (updErr) {
        showMessage(updErr.message, 'error');
        setAddingEntry(false);
        return;
      }

      showMessage('Schedule entry updated!', 'success');
      await audit(
        'updated_schedule',
        'schedule',
        editingEntryId,
        vol?.full_name,
        `${scheduleDay} ${scheduleShift} — ${addingRole} (${addStartDate || '...'} → ${addEndDate || '...'}, ${addWeekPattern || 'every'})`
      );
      setSchedule(prev => prev.map(x => (x.id === editingEntryId ? updated : x)));
      cancelEntryForm();
      setAddingEntry(false);
      return;
    }

    const { data: inserted, error } = await supabase
      .from('schedule')
      .insert({
        volunteer_id: addVolId,
        day_of_week: scheduleDay,
        shift_time: scheduleShift,
        role: addingRole,
        start_date: addStartDate || null,
        end_date: addEndDate || null,
        week_pattern: addWeekPattern || 'every',
        notes: addNotes || null,
      })
      .select(
        'id, volunteer_id, day_of_week, shift_time, role, start_date, end_date, week_pattern, notes, profiles(id, full_name, trained_roles)'
      )
      .single();

    if (error) {
      showMessage(error.message, 'error');
      setAddingEntry(false);
      return;
    }

    // --- AUTOMATIC PROFILE UPDATE FOR ADMIN ROLES AND VOLUNTEER ROLES THAT CHANGE DEFAULT ROLE ---
    if (needsProfileUpdate) {
      if (ADMIN_ROLES.includes(addingRole)) {
        const { error: profileErr } = await supabase
          .from('profiles')
          .update({
            default_role: addingRole,
            role: 'admin',
          })
          .eq('id', addVolId);

        if (profileErr) {
          console.error(profileErr);
          showMessage(
            `Volunteer was scheduled, but their profile could not be updated: ${profileErr.message}`,
            'error'
          );
        } else {
          setVolunteers(prev =>
            prev.map(v =>
              v.id === addVolId
                ? {
                    ...v,
                    default_role: addingRole,
                    role: 'admin',
                  }
                : v
            )
          );
        }
      } else if (VOLUNTEER_UPDATE_DEFAULT_ROLES.includes(addingRole)) {
        const { error: profileErr } = await supabase
          .from('profiles')
          .update({
            default_role: addingRole,
            role: 'volunteer',
          })
          .eq('id', addVolId);

        if (profileErr) {
          console.error(profileErr);
          showMessage(
            `Volunteer was scheduled, but their profile could not be updated: ${profileErr.message}`,
            'error'
          );
        } else {
          setVolunteers(prev =>
            prev.map(v =>
              v.id === addVolId
                ? {
                    ...v,
                    default_role: addingRole,
                    role: 'volunteer',
                  }
                : v
            )
          );
        }
      }
    }

    showMessage('Volunteer assigned!', 'success');

    const overrodeLimit =
      limit && effectiveCount >= limit && canOverrideRoleLimits;

    await audit(
      'assigned_schedule',
      'schedule',
      inserted?.id,
      vol?.full_name,
      `${scheduleDay} ${scheduleShift} — ${addingRole}${
        overrodeLimit ? ` (limit of ${limit} overridden)` : ''
      }`
    );

    setAddingRole(null);
    setEditingEntryId(null);
    setAddVolId('');
    setAddStartDate('');
    setAddEndDate('');
    setAddWeekPattern('every');
    setAddNotes('');

    // Append to local schedule — no full re-fetch
    setSchedule(prev =>
      [...prev, inserted].sort((a, b) =>
        (a.role || '').localeCompare(b.role || '')
      )
    );

    setAddingEntry(false);
  }

  async function handleRemoveEntry(id) {
    const entry = schedule.find(s => s.id === id)
    const { error } = await supabase.from('schedule').delete().eq('id', id)
    if (error) { showMessage(error.message, 'error'); return }
    showMessage('Removed from schedule', 'success')
    await audit('removed_schedule', 'schedule', id, entry?.profiles?.full_name, `${entry?.day_of_week} ${entry?.shift_time} — ${entry?.role}`)
    // Patch local state — no re-fetch
    setSchedule(prev => prev.filter(s => s.id !== id))
  }

  async function handleStatusChange(newStatus, reason) {
    setChangingStatus(true)
    const volunteerId = selectedVolunteer.id
    const isDeactivating = newStatus === 'inactive'
    const updates = {
        status: newStatus,
        status_reason: isDeactivating ? (reason || null) : null,
        status_changed_at: new Date().toISOString(),
    }

    if (isDeactivating) {
        updates.role = 'volunteer'
    }

    const { error } = await supabase
        .from('profiles')
        .update(updates)
        .eq('id', volunteerId)

    if (error) { showMessage(error.message, 'error'); setChangingStatus(false); return }
    if (isDeactivating) {
      const { error: se } = await supabase.from('schedule').delete().eq('volunteer_id', volunteerId)
      if (se) { showMessage(se.message, 'error'); setChangingStatus(false); return }
      // Remove from local schedule
      setSchedule(prev => prev.filter(s => s.volunteer_id !== volunteerId))
    }
    await audit(isDeactivating ? 'deactivated_volunteer' : 'reactivated_volunteer', 'volunteer', volunteerId, selectedVolunteer.full_name, reason || null)
    showMessage(isDeactivating ? 'Volunteer deactivated and removed from schedule.' : 'Volunteer reactivated!', 'success')
    // Patch volunteer in local state — avoid full re-fetch
    const patch = {
        status: newStatus,
        status_reason: isDeactivating ? (reason || null) : null,
        ...(isDeactivating ? { role: 'volunteer' } : {}),
    }
    const fresh = { ...selectedVolunteer, ...patch }
    setSelectedVolunteer(fresh)
    setVolunteers(prev => prev.map(v => v.id === volunteerId ? { ...v, ...patch } : v))
    setChangingStatus(false)
  }
  // Admin notes are saved independently of the full profile Edit form, so
  // anyone who can open a volunteer's profile can jot down or update notes
  // without needing to enter Edit mode.
  async function handleSaveNotes() {
    if (!selectedVolunteer) return
    setSavingNotes(true)

    const { error } = await supabase
      .from('profiles')
      .update({ admin_notes: notesDraft || null })
      .eq('id', selectedVolunteer.id)

    if (error) {
      showMessage(error.message, 'error')
      setSavingNotes(false)
      return
    }

    const fresh = { ...selectedVolunteer, admin_notes: notesDraft || null }
    setSelectedVolunteer(fresh)
    setVolunteers(prev => prev.map(v => (v.id === selectedVolunteer.id ? fresh : v)))
    showMessage('Notes saved!', 'success')
    setSavingNotes(false)
  }

  async function handleSaveEdit() {
    setSaving(true)

    if (editForm.end_date && !editForm.status_reason) {
      showMessage('Please select a deactivation reason when setting an end date.', 'error')
      setSaving(false)
      return
    }

    // --- ADMIN PERMISSION LOGIC ---
    let finalRole = editForm.role

    const isNewAdminRole =
      ADMIN_ROLES.includes(editForm.default_role) &&
      editForm.default_role !== selectedVolunteer.default_role

    if (isNewAdminRole) {
      if (!isDirector) {
        showMessage('Only Directors can assign administrative default roles.', 'error')
        setSaving(false)
        return
      }

      // Automatically update role when assigning an admin default role
      finalRole = 'admin'
    }
    // -------------------------------

    const isMission  = editForm.affiliation === 'missionary'
    const isProvider = editForm.affiliation === 'provider'
    const isIntern   = editForm.affiliation === 'intern'
    const isStudent  = editForm.affiliation === 'student'

    if (isMission && !(editForm.sma_name?.trim() && editForm.sma_contact?.trim())) {
      showMessage('SMA name and contact are required for missionary volunteers.', 'error')
      setSaving(false)
      return
    }

    const updates = {
      full_name: editForm.full_name,
      phone: editForm.phone,
      affiliation: editForm.affiliation || null,
      credentials: editForm.credentials || null,
      languages: editForm.languages,
      role: finalRole,

      sma_name: isMission ? (editForm.sma_name || null) : null,
      sma_contact: isMission ? (editForm.sma_contact || null) : null,

      school: isStudent ? (editForm.school || null) : null,
      major: isStudent ? (editForm.major || null) : null,

      advisor_name: isIntern ? (editForm.advisor_name || null) : null,
      advisor_contact: isIntern ? (editForm.advisor_contact || null) : null,
      intern_school: isIntern ? (editForm.intern_school || null) : null,
      intern_department: isIntern ? (editForm.intern_department || null) : null,

      license_exp: isProvider ? (editForm.license_exp || null) : null,
      bls_exp: isProvider ? (editForm.bls_exp || null) : null,
      dea_exp: isProvider ? (editForm.dea_exp || null) : null,
      ftca_exp: isProvider ? (editForm.ftca_exp || null) : null,
      tb_exp: editForm.tb_exp || null,

      default_role: editForm.default_role || null,
      end_date: editForm.end_date || null,
      status_reason: editForm.end_date
        ? (editForm.status_reason || null)
        : null,
    }

    const { error } = await supabase
      .from('profiles')
      .update(updates)
      .eq('id', selectedVolunteer.id)

    if (error) {
      showMessage(error.message, 'error')
      setSaving(false)
      return
    }

    showMessage('Profile updated!', 'success')

    await audit(
      'edited_volunteer',
      'volunteer',
      selectedVolunteer.id,
      selectedVolunteer.full_name
    )

    // Patch local volunteer list — no round-trip SELECT
    const fresh = {
      ...selectedVolunteer,
      ...updates,
    }

    setEditing(false)
    setSelectedVolunteer(fresh)
    setVolunteers(prev =>
      prev.map(v => (v.id === selectedVolunteer.id ? fresh : v))
    )

    setSaving(false)
  }

  async function handleCreateVolunteer(e) {
    e.preventDefault()
    setCreating(true)

    let finalAffiliation = newAffiliation;
    if (ADMIN_ROLES.includes(newDefaultRole)) {
      if (!isDirector) {
        showMessage('Only Directors can create volunteers with administrative default roles.', 'error');
        setCreating(false);
        return;
      }
      finalAffiliation = 'admin'; // Automatically update affiliation
    }

    const isProvider = finalAffiliation === 'provider'
    const isIntern   = finalAffiliation === 'intern'
    const isMission  = finalAffiliation === 'missionary'
    const isStudent  = finalAffiliation === 'student'

    if (isMission && !(newSmaName?.trim() && newSmaContact?.trim())) {
      showMessage('SMA name and contact are required for missionary volunteers.', 'error')
      setCreating(false)
      return
    }

    const { data, error } = await supabase.auth.signUp({ email: newEmail, password: newPassword })
    if (error) { showMessage(error.message, 'error'); setCreating(false); return }
    const profileData = {
      id: data.user.id, full_name: newName, email: newEmail, role: 'volunteer',
      affiliation: newAffiliation||null, credentials: newCredentials || null,
      phone: newPhone||null, languages: newLanguages||null,
      sma_name: isMission ? (newSmaName||null) : null, sma_contact: isMission ? (newSmaContact||null) : null,
      school: isStudent ? (newSchool||null) : null, major: isStudent ? (newMajor||null) : null,
      advisor_name: isIntern ? (newAdvisorName||null) : null, advisor_contact: isIntern ? (newAdvisorContact||null) : null,
      intern_school: isIntern ? (newInternSchool||null) : null, intern_department: isIntern ? (newInternDepartment||null) : null,
      license_exp: isProvider ? (newProviderCreds.license_exp||null) : null, bls_exp: isProvider ? (newProviderCreds.bls_exp||null) : null,
      dea_exp: isProvider ? (newProviderCreds.dea_exp||null) : null, ftca_exp: isProvider ? (newProviderCreds.ftca_exp||null) : null,
      tb_exp: isProvider ? (newProviderCreds.tb_exp||null) : null,
      default_role: newDefaultRole || null, end_date: newEndDate || null,
      status: 'active', status_reason: null,
    }
    const { error: pe } = await supabase.from('profiles').insert(profileData)
    if (pe) { showMessage(pe.message, 'error') } else {
      showMessage(`Account created for ${newName}!`, 'success')
      await audit('created_volunteer', 'volunteer', data.user.id, newName, newRole)
      // Append to local volunteers — no full re-fetch
      setVolunteers(prev => [...prev, profileData].sort((a, b) => (a.full_name || '').localeCompare(b.full_name || '')))
      setNewName(''); setNewEmail(''); setNewPassword(''); setNewRole('volunteer')
      setNewAffiliation(''); setNewCredentials(''); setNewPhone(''); setNewLanguages('')
      setNewSmaName(''); setNewSmaContact(''); setNewSchool(''); setNewMajor('')
      setNewDefaultRole(''); setNewEndDate('')
      setNewAdvisorName(''); setNewAdvisorContact('')
      setNewInternSchool(''); setNewInternDepartment('')
      setNewProviderCreds({ license_exp: '', bls_exp: '', dea_exp: '', ftca_exp: '', tb_exp: '' })
    }
    setCreating(false)
  }

  // ── Derived lists ───────────────────────────────────────────────────────────
  const adminList = volunteers.filter(v => v.role === 'admin')
  const filteredShifts = shiftFilterVolId ? allShifts.filter(s => s.volunteer_id === shiftFilterVolId) : allShifts
  const userList = visibleVolunteers
    .filter(v => showInactive || (v.status || 'active') === 'active')
    .filter(v => {
      if (filterSearch) { const q = filterSearch.toLowerCase(); if (!(v.full_name || '').toLowerCase().includes(q) && !(v.email || '').toLowerCase().includes(q)) return false }
      if (filterRole !== 'all' && v.role !== filterRole) return false
      if (filterAffiliation !== 'all') {
        if (['missionary','student','volunteer','intern','provider'].includes(filterAffiliation) && v.affiliation !== filterAffiliation) return false
        if (filterAffiliation === 'BYU' && v.school !== 'BYU') return false
        if (filterAffiliation === 'UVU' && v.school !== 'UVU') return false
      }
      if (filterDefaultRole !== 'all' && v.default_role !== filterDefaultRole) return false
      return true
    })
    .sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''))

  // Volunteers tab display only — hides Providers from the browsable list without
  // affecting the volunteer/shift-assignment dropdowns elsewhere, which still use userList.
  // Credentialing gets a restricted view: only clinical care volunteers (affiliation
  // === 'provider') and Pharmacy staff (default_role === 'Pharmacy').
  // Director and Provider are the only roles that can see both Providers and
  // non-Providers together on this tab — everyone else keeps the existing filtered views.
  const volunteersTabList = isDirector || isProvider
    ? userList
    : isCredentialing
    ? userList.filter(v => v.affiliation === 'provider' || v.default_role === 'Pharmacy')
    : userList.filter(v => v.default_role !== 'Provider')

  if (loading) return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', background: 'var(--bg)', gap: '1rem' }}>
      <div style={{ display: 'flex', gap: '6px' }}>
        {[0, 1, 2].map(i => (
          <span key={i} style={{ width: 10, height: 10, borderRadius: '50%', background: 'var(--muted)', animation: `bounce 1s infinite ${i * 0.15}s` }} />
        ))}
      </div>
      <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>Loading your page</p>
      <style>{`@keyframes bounce { 0%, 100% { transform: translateY(0); opacity: 0.4; } 50% { transform: translateY(-6px); opacity: 1; } }`}</style>
    </div>
  )

  if (accessDenied) return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg)', padding: '1.5rem' }}>
      <p style={{ color: 'var(--muted)', fontSize: '0.95rem', textAlign: 'center', maxWidth: '420px' }}>
        Please meet with the Volunteer Committee to change your default role to a role that has administrative privileges.
      </p>
    </div>
  )

  // ── Render ──────────────────────────────────────────────────────────────────
  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', padding: '1.5rem' }}>
      <div style={{ maxWidth: '960px', margin: '0 auto' }}>

        {/* Header */}
        {isMobile ? (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
            <button
              onClick={() => setSidebarOpen(true)}
              aria-label="Open menu"
              style={{
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                gap: '6px',
                background: 'none',
                border: 'none',
                width: '48px',
                height: '48px',
                cursor: 'pointer',
                padding: '0',
                alignItems: 'center',
              }}
            >
              <span style={{ width: '26px', height: '3px', background: 'var(--text)', borderRadius: '2px' }} />
              <span style={{ width: '26px', height: '3px', background: 'var(--text)', borderRadius: '2px' }} />
              <span style={{ width: '26px', height: '3px', background: 'var(--text)', borderRadius: '2px' }} />
            </button>
            <img
              src="/logos/logo2-96.webp"
              alt="Logo"
              style={{ width: '48px', height: '48px', objectFit: 'contain', borderRadius: '10px' }}
            />
          </div>
        ) : (
          <AdminDesktopHeader
            activeTab={tab}
            onSelectTab={switchTab}
            volunteerItems={volunteerMenuItems}
            providerItems={providerMenuItems}
            otherItems={otherMenuItems}
            showVolunteers={showVolunteersMenu}
            showProviders={showProvidersMenu}
            openMenu={openMenu}
            onToggleMenu={toggleHeaderMenu}
            onCloseMenu={closeHeaderMenu}
            onSwitchView={() => { window.location.href = '/volunteer' }}
            onSignOut={async () => { await supabase.auth.signOut(); window.location.href = '/' }}
            messagesBadge={messagesBadge}
          />
        )}

        {/* Stats — only shown on the Live tab */}
        {tab === 'dashboard' && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '1rem', marginBottom: '1.5rem' }}>
            {[
              { label: 'Not Clocked In',    value: expectedVolunteers.length, warn: expectedVolunteers.length > 0 },
              { label: 'Pending Substitution Requests', value: visibleCallouts.filter(c => !c.status || c.status === 'pending').length, warn: visibleCallouts.filter(c => !c.status || c.status === 'pending').length > 0 },
              { label: 'Pending Hours',     value: visiblePendingHours.filter(h => !h.status || h.status === 'pending').length, warn: visiblePendingHours.some(h => !h.status || h.status === 'pending') },
            ].map(s => (
              <div key={s.label} style={{ ...card, textAlign: 'center', borderColor: s.warn ? 'var(--warn)' : 'var(--border)' }}>
                <p style={{ fontSize: '2rem', fontWeight: 700, fontFamily: 'DM Mono, monospace', color: s.warn ? 'var(--warn)' : 'var(--text)' }}>{s.value}</p>
                <p style={{ color: 'var(--muted)', fontSize: '0.8rem', marginTop: '0.25rem' }}>{s.label}</p>
              </div>
            ))}
          </div>
        )}

        {/* Tabs — desktop tabs now live in the header's Volunteers/Providers/Other menus; mobile uses the sidebar */}

        {/* ── LIVE TAB ──────────────────────────────────────────────────────── */}

        {tab === 'dashboard' && lastLiveRefresh && (
            <p
              style={{
                  textAlign: 'right',
                  color: 'var(--muted)',
                  fontSize: '0.78rem',
                  marginBottom: '0.75rem',
                  fontFamily: 'DM Mono, monospace',
              }}
            >
              Last Refreshed:{' '}
              {lastLiveRefresh.toLocaleTimeString('en-US', {
                  timeZone: 'America/Denver',
                  hour: 'numeric',
                  minute: '2-digit',
                  second: '2-digit',
              })}{' '}
              {tzLabel}
            </p>
        )}

        {tab === 'dashboard' && (
          <Live
            schedule={visibleSchedule}
            callouts={visibleCallouts}
            activeShifts={visibleActiveShifts}
            volunteers={visibleVolunteers}
            onOpenVolunteer={openVolunteer}
          />
        )}

        {/* ── SCHEDULE TAB ──────────────────────────────────────────────────── */}
        {tab === 'schedule' && (
          <div>
            <div style={{ display: 'flex', gap: '1rem', marginBottom: '1.25rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                {DAYS.map(d => (
                  <button key={d} onClick={() => { setScheduleDay(d); setAddingRole(null); setEditingEntryId(null); setScheduleDate(''); setDateCoverShifts([]) }} style={{ ...pillBtn(scheduleDay === d, false), textTransform: 'capitalize' }}>{d.slice(0,3)}</button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                {SHIFTS.map(sh => (
                  <button key={sh} onClick={() => { setScheduleShift(sh); setAddingRole(null); setEditingEntryId(null); setScheduleDate(''); setDateCoverShifts([]) }} style={pillBtn(scheduleShift === sh, true)}>{sh}</button>
                ))}
              </div>
              <button onClick={() => { setShowClinicOpenings(o => !o); setAddingRole(null); setEditingEntryId(null) }} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.45rem 0.9rem', borderRadius: '8px', fontSize: '0.8rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: showClinicOpenings ? 'rgba(251,191,36,0.15)' : 'var(--surface)', color: showClinicOpenings ? '#eab308' : 'var(--muted)', border: showClinicOpenings ? '1px solid rgba(251,191,36,0.45)' : '1px solid var(--border)', transition: 'all 0.15s' }}>Clinic Openings</button>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginLeft: 'auto' }}>
                <label style={{ ...labelStyle, margin: 0, whiteSpace: 'nowrap' }}>View date:</label>
                <input type="date" value={scheduleDate} onChange={e => { const val = e.target.value; setScheduleDate(val); if (val) { loadDateCoverShifts(val); const d = new Date(val + 'T12:00:00'); const dayName = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][d.getDay()]; if (dayName !== 'sunday' && dayName !== 'saturday') setScheduleDay(dayName) } else { setDateCoverShifts([]) } }} style={{ ...inputStyle, width: 'auto', padding: '0.4rem 0.75rem', fontSize: '0.85rem' }} />
              </div>
            </div>
            {showClinicOpenings && <div style={{ marginBottom: '1.25rem' }}><ClinicOpenings onClose={() => setShowClinicOpenings(false)} /></div>}
            {!showClinicOpenings && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                {ROLES.filter(role => role !== 'Provider' && role !== 'Director').map(role => {
                  const entries = getEntries(scheduleDay, scheduleShift, role)
                  const isOpen = addingRole === role
                  return (
                    <div key={role} ref={el => { if (el) scheduleCardRefs.current[role] = el }} style={{ ...card, padding: '1rem 1.25rem', transition: 'all 0.25s ease' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: entries.length > 0 || isOpen ? '0.75rem' : 0 }}>
                        <span style={{ fontWeight: 600, fontSize: '0.9rem' }}>{role}{getRoleCapacity(scheduleDay, scheduleShift, role) ? ` — ${getRoleCapacity(scheduleDay, scheduleShift, role)}` : ''}</span>
                        <button onClick={() => {
                          if (isOpen) {
                            cancelEntryForm()
                          } else {
                            setEditingEntryId(null)
                            resetEntryFormFields()
                            setAddingRole(role)
                            setTimeout(() => {
                              const el = scheduleCardRefs.current[role]
                              if (el) {
                                const rect = el.getBoundingClientRect()
                                const viewportHeight = window.innerHeight
                                if (rect.bottom > viewportHeight) {
                                  const targetTop = window.scrollY + rect.bottom - viewportHeight
                                  window.scrollTo({ top: targetTop, behavior: 'smooth' })
                                }
                              }
                            }, 50)
                          }
                        }} style={{ padding: '0.3rem 0.75rem', borderRadius: '6px', fontSize: '0.8rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: isOpen ? 'var(--surface)' : 'rgba(2,65,107,0.12)', color: isOpen ? 'var(--muted)' : 'var(--accent)', border: `1px solid ${isOpen ? 'var(--border)' : 'var(--accent)'}`, transition: 'all 0.2s ease' }}>{isOpen ? 'Cancel' : 'Edit'}</button>
                      </div>
                      {entries.length > 0 && !isOpen && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginBottom: isOpen ? '0.75rem' : 0 }}>
                          {entries.map(entry => {
                            const approvedCallout = callouts.find(c => c.volunteer_id === entry.volunteer_id && c.callout_date === scheduleDate && c.shift_time === scheduleShift && c.status === 'approved')
                            const coverShift = approvedCallout && dateCoverShifts.find(s => s.volunteer_id === approvedCallout.covered_by)
                            const coverName = coverShift ? coverShift.profiles?.full_name : null
                            const trainedRolesCollapsed = entry.profiles?.trained_roles || []
                            const inTrainingCollapsed = !trainedRolesCollapsed.includes(entry.role)
                            return (
                              <div key={entry.id} style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.3rem 0.6rem 0.3rem 0.75rem', borderRadius: '100px', fontSize: '0.85rem', background: approvedCallout ? 'rgba(96,165,250,0.08)' : (inTrainingCollapsed ? 'rgba(239,68,68,0.12)' : 'rgba(2,65,107,0.08)'), border: `1px solid ${editingEntryId === entry.id ? 'var(--accent)' : approvedCallout ? 'rgba(96,165,250,0.4)' : (inTrainingCollapsed ? 'rgba(239,68,68,0.5)' : 'rgba(2,65,107,0.35)')}`, boxShadow: editingEntryId === entry.id ? '0 0 0 2px rgba(2,65,107,0.25)' : 'none', color: approvedCallout ? 'var(--warn)' : (inTrainingCollapsed ? '#ef4444' : 'var(--text)') }}>
                                  {approvedCallout && <span style={{ fontSize: '0.7rem' }}>Substitution request</span>}
                                  <span style={{ textDecoration: approvedCallout ? 'line-through' : 'none', opacity: approvedCallout ? 0.6 : 1 }}>{entry.profiles?.full_name}</span>
                                  {entry.notes && <span style={{ fontSize: '0.65rem', color: 'var(--muted)', fontStyle: 'italic' }}>+ Note</span>}
                                  {entry.week_pattern && entry.week_pattern !== 'every' && <span style={{ ...biweeklyBadge, fontSize: '0.65rem', borderRadius: '4px', padding: '0.1rem 0.35rem' }}>{entry.week_pattern === 'odd' ? '1st&3rd' : '2nd&4th'}</span>}
                                </div>
                                {coverName && <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.25rem 0.6rem 0.25rem 0.75rem', borderRadius: '100px', fontSize: '0.82rem', background: 'rgba(96,165,250,0.1)', border: '1px solid rgba(96,165,250,0.35)', color: '#60a5fa', marginLeft: '0.5rem' }}><span style={{ fontSize: '0.7rem' }}>cover</span><span>{coverName}</span></div>}
                              </div>
                            )
                          })}
                        </div>
                      )}
                      {isOpen && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem', animation: 'fadeSlideDown 0.25s ease', transition: 'all 0.25s ease' }}>
                          {entries.length === 0 ? (
                            <p style={{ color: 'var(--muted)', fontSize: '0.85rem', fontStyle: 'italic' }}>No one assigned yet.</p>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                              {[...entries].sort((a, b) => {
                                const getInTraining = (entry) => {
                                  const trainedRoles = entry.profiles?.trained_roles || []
                                  return !trainedRoles.includes(entry.role)
                                }
                                return (getInTraining(b) ? 1 : 0) - (getInTraining(a) ? 1 : 0)
                              }).map(entry => {
                                const approvedCallout = callouts.find(c => c.volunteer_id === entry.volunteer_id && c.callout_date === scheduleDate && c.shift_time === scheduleShift && c.status === 'approved')
                                const coverShift = approvedCallout && dateCoverShifts.find(s => s.volunteer_id === approvedCallout.covered_by)
                                const coverName = coverShift ? coverShift.profiles?.full_name : null
                                const trainedRoles = entry.profiles?.trained_roles || []
                                const inTraining = !trainedRoles.includes(entry.role)
                                const photoUrl = volunteerPhotoUrls[entry.volunteer_id] || null
                                return (
                                  <div key={entry.id} style={{ width: '100%', padding: '0.9rem 1rem', borderRadius: '10px', border: '1px solid var(--border)', background: 'var(--bg)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', flexWrap: 'wrap' }}>
                                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem', minWidth: 0 }}>
                                      <VolunteerAvatar
                                        name={entry.profiles?.full_name}
                                        photoUrl={photoUrl}
                                        size={44}
                                        onClick={() => openVolunteerById(entry.volunteer_id)}
                                      />
                                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', minWidth: 0 }}>
                                        <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', flexWrap: 'wrap' }}>
                                          <span style={{ fontWeight: 700, fontSize: '1.05rem' }}>{entry.profiles?.full_name}</span>
                                          {approvedCallout && <span style={{ fontSize: '0.7rem', color: 'var(--warn)' }}>Substitution request</span>}
                                        </div>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', color: 'var(--muted)', fontSize: '0.88rem' }}>
                                          {entry.week_pattern && entry.week_pattern !== 'every' && <span style={{ ...biweeklyBadge, fontSize: '0.65rem', borderRadius: '4px', padding: '0.1rem 0.35rem', color: '#1e3a8a' }}>{entry.week_pattern === 'odd' ? '1st & 3rd' : '2nd & 4th'}</span>}
                                          <span>{entry.day_of_week ? entry.day_of_week.charAt(0).toUpperCase() + entry.day_of_week.slice(1) : scheduleDay.charAt(0).toUpperCase() + scheduleDay.slice(1)} {entry.shift_time || scheduleShift} Shift</span>
                                          {entry.notes && <span style={{ fontStyle: 'italic' }}>({entry.notes})</span>}
                                          {(entry.start_date || entry.end_date) && <span style={{ fontStyle: 'italic' }}>({entry.start_date && entry.end_date ? `Start date: ${entry.start_date}, end date: ${entry.end_date}` : entry.start_date ? `Start date: ${entry.start_date}` : `End date: ${entry.end_date}`})</span>}
                                        </div>
                                        {coverName && <div style={{ fontSize: '0.8rem', color: '#60a5fa' }}>Cover: {coverName}</div>}
                                      </div>
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                      <div ref={trainingMenuOpenId === entry.id ? trainingMenuRef : null} style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                                        <button
                                          type="button"
                                          aria-haspopup="listbox"
                                          aria-expanded={trainingMenuOpenId === entry.id}
                                          onClick={() => setTrainingMenuOpenId(o => o === entry.id ? null : entry.id)}
                                          style={{
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            gap: '0.4rem',
                                            padding: '0.4rem 0.6rem',
                                            background: inTraining ? 'rgba(239,68,68,0.15)' : '#fff',
                                            border: inTraining ? '1px solid rgba(239,68,68,0.5)' : '1px solid var(--border)',
                                            borderRadius: '7px',
                                            color: inTraining ? '#ef4444' : 'var(--text)',
                                            fontSize: '0.85rem',
                                            fontWeight: 500,
                                            cursor: 'pointer',
                                            fontFamily: 'DM Sans, sans-serif',
                                          }}
                                        >
                                          <span>{inTraining ? 'Training' : 'Trained'}</span>
                                          <svg
                                            width="11"
                                            height="11"
                                            viewBox="0 0 16 16"
                                            fill="currentColor"
                                            stroke="currentColor"
                                            strokeWidth="1.6"
                                            strokeLinejoin="round"
                                            strokeLinecap="round"
                                            aria-hidden="true"
                                            style={{ flexShrink: 0, transform: trainingMenuOpenId === entry.id ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}
                                          >
                                            <polygon points="3.5,5.5 12.5,5.5 8,11.5" />
                                          </svg>
                                        </button>
                                        {trainingMenuOpenId === entry.id && (
                                          <div
                                            role="listbox"
                                            style={{
                                              position: 'absolute',
                                              top: 'calc(100% + 0.35rem)',
                                              left: 0,
                                              zIndex: 60,
                                              minWidth: '100%',
                                              background: 'var(--surface)',
                                              border: '1px solid var(--border)',
                                              borderRadius: '8px',
                                              boxShadow: '0 8px 24px rgba(2,65,107,0.12)',
                                              padding: '0.25rem',
                                              display: 'flex',
                                              flexDirection: 'column',
                                              gap: '0.15rem',
                                              whiteSpace: 'nowrap',
                                            }}
                                          >
                                            {[
                                              { value: 'trained', label: 'Trained' },
                                              { value: 'training', label: 'Training' },
                                            ].map(opt => {
                                              const selected = (opt.value === 'training') === inTraining
                                              return (
                                                <button
                                                  key={opt.value}
                                                  type="button"
                                                  role="option"
                                                  aria-selected={selected}
                                                      onClick={async () => {
                                                        const val = opt.value
                                                        try {
                                                          const current = entry.profiles?.trained_roles || []
                                                          if (val === 'trained') {
                                                            if (!current.includes(entry.role)) {
                                                              const newRoles = [...current, entry.role]
                                                              const { error } = await supabase.from('profiles').update({ trained_roles: newRoles }).eq('id', entry.volunteer_id)
                                                              if (error) { showMessage(error.message, 'error'); return }
                                                              setSchedule(prev => prev.map(s => s.id === entry.id ? { ...s, profiles: { ...s.profiles, trained_roles: newRoles } } : s))
                                                            }
                                                          } else {
                                                            if (current.includes(entry.role)) {
                                                              const newRoles = current.filter(r => r !== entry.role)
                                                              const { error } = await supabase.from('profiles').update({ trained_roles: newRoles }).eq('id', entry.volunteer_id)
                                                              if (error) { showMessage(error.message, 'error'); return }
                                                              setSchedule(prev => prev.map(s => s.id === entry.id ? { ...s, profiles: { ...s.profiles, trained_roles: newRoles } } : s))
                                                            }
                                                          }
                                                          showMessage('Training status updated', 'success')
                                                    } catch (err) {
                                                      showMessage(err.message || 'Failed to update', 'error')
                                                    }
                                                    setTrainingMenuOpenId(null)
                                                  }}
                                                  style={{
                                                    padding: '0.3rem 0.5rem',
                                                    background: selected ? 'rgba(239,68,68,0.08)' : 'transparent',
                                                    border: 'none',
                                                    borderRadius: '6px',
                                                    color: opt.value === 'training' ? '#ef4444' : 'var(--text)',
                                                    fontSize: '0.85rem',
                                                    fontWeight: selected ? 700 : 500,
                                                    cursor: 'pointer',
                                                    textAlign: 'left',
                                                    whiteSpace: 'nowrap',
                                                    fontFamily: 'DM Sans, sans-serif',
                                                  }}
                                                >
                                                  {opt.label}
                                                </button>
                                              )
                                            })}
                                          </div>
                                        )}
                                      </div>
                                      <button
                                        onClick={() => startEditEntry(entry)}
                                        style={{ padding: '0.4rem 0.9rem', borderRadius: '6px', fontSize: '0.85rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'rgba(2,65,107,0.12)', color: 'var(--accent)', border: '1px solid var(--accent)' }}
                                      >
                                        Edit
                                      </button>
                                      <button
                                        onClick={async () => {
                                          const ok = await confirmAction({
                                            label: 'Remove volunteer from shift?',
                                            confirmText: 'Yes',
                                            cancelText: 'No',
                                            danger: true,
                                          })
                                          if (!ok) return
                                          await handleRemoveEntry(entry.id)
                                        }}
                                        style={{ padding: '0.4rem 0.9rem', borderRadius: '6px', fontSize: '0.85rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.4)' }}
                                      >
                                        Remove
                                      </button>
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          )}
                          <div style={{ borderTop: '1px solid var(--border)', paddingTop: '0.9rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                            {editingEntryId ? (
                              <div style={{ ...inputStyle, display: 'flex', alignItems: 'center', fontWeight: 600, color: 'var(--accent)', boxSizing: 'border-box' }}>
                                Editing schedule entry — {scheduleDay.charAt(0).toUpperCase() + scheduleDay.slice(1)} {scheduleShift}
                              </div>
                            ) : (
                              <select value={addVolId} onChange={e => setAddVolId(e.target.value)} style={inputStyle}><option value="">— Select volunteer —</option>{userList.map(v => <option key={v.id} value={v.id}>{v.full_name}</option>)}</select>
                            )}
                            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                              {[{ value: 'every', label: 'Every week' }, { value: 'odd', label: '1st & 3rd' }, { value: 'even', label: '2nd & 4th' }].map(opt => (<button key={opt.value} type="button" onClick={() => setAddWeekPattern(opt.value)} style={{ ...pillBtn(addWeekPattern === opt.value, false), fontSize: '0.78rem', padding: '0.3rem 0.75rem' }}>{opt.label}</button>))}
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                              <div><label style={labelStyle}>Start date <span style={{ textTransform: 'none', color: 'var(--muted)', fontSize: '0.72rem' }}>(optional)</span></label><input type="date" value={addStartDate} onChange={e => setAddStartDate(e.target.value)} style={{ ...inputStyle, fontSize: '0.85rem', padding: '0.5rem 0.75rem' }} /></div>
                              <div><label style={labelStyle}>End date <span style={{ textTransform: 'none', color: 'var(--muted)', fontSize: '0.72rem' }}>(optional)</span></label><input type="date" value={addEndDate} onChange={e => setAddEndDate(e.target.value)} style={{ ...inputStyle, fontSize: '0.85rem', padding: '0.5rem 0.75rem' }} /></div>
                            </div>
                            {profile?.default_role === 'Director' && (
                              <div><label style={labelStyle}>Schedule note <span style={{ textTransform: 'none', color: 'var(--muted)', fontSize: '0.72rem' }}>(optional)</span></label><input type="text" value={addNotes} onChange={e => setAddNotes(e.target.value)} placeholder="e.g. arriving late" style={{ ...inputStyle, fontSize: '0.85rem', padding: '0.5rem 0.75rem' }} /></div>
                            )}
                            <button onClick={handleAddEntry} disabled={!addVolId || addingEntry} style={{ padding: '0.75rem 1.25rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{addingEntry ? '...' : (editingEntryId ? 'Save Changes' : 'Assign')}</button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* ── WAITLIST TAB ──────────────────────────────────────────────────── */}
        {tab === 'waitlist' && <Waitlist supabase={supabase} profile={profile} />}

        {/* ── VOLUNTEERS LIST ────────────────────────────────────────────────── */}
        {tab === 'volunteers' && !selectedVolunteer && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
              <button onClick={() => setFiltersOpen(o => !o)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1.25rem', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>
                <span style={{ fontWeight: 600, fontSize: '0.9rem' }}>Filters</span>
                <span style={{ transform: filtersOpen ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s', color: 'var(--muted)' }}>▾</span>
              </button>
              {filtersOpen && (
                <div style={{ padding: '1rem 1.25rem', borderTop: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <input placeholder="Search name or email…" value={filterSearch} onChange={e => setFilterSearch(e.target.value)} style={{ ...inputStyle, flex: 1 }} />
                    <select value={filterAffiliation} onChange={e => setFilterAffiliation(e.target.value)} style={inputStyle}><option value="all">All affiliations</option><option value="missionary">Missionary</option><option value="student">Student</option><option value="volunteer">Volunteer</option><option value="intern">Intern</option><option value="provider">Clinical Care Volunteer</option><option value="BYU">BYU</option><option value="UVU">UVU</option></select>
                    <select value={filterRole} onChange={e => setFilterRole(e.target.value)} style={inputStyle}><option value="all">All roles</option><option value="volunteer">Volunteer</option><option value="admin">Admin</option></select>
                    <select value={filterDefaultRole} onChange={e => setFilterDefaultRole(e.target.value)} style={inputStyle}><option value="all">All positions</option>{ROLES.map(r => <option key={r} value={r}>{r}</option>)}</select>
                    <button onClick={() => setShowInactive(s => !s)} style={pillBtn(showInactive, false)}>{showInactive ? 'Hide Inactive' : 'Show Inactive'}</button>
                  </div>
                </div>
              )}
            </div>
            <ExpandableSection label="Volunteers" isOpen={volunteersOpen} onToggle={() => setVolunteersOpen(o => !o)} count={volunteersTabList.length}>
              {volunteersTabList.length === 0 ? (
                <p style={{ color: 'var(--muted)', fontStyle: 'italic' }}>No volunteers match these filters.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {volunteersTabList.map(v => {
                    const isInactive = (v.status ?? 'active') === 'inactive'
                    const photoUrl   = failedPhotoIds[v.id] ? null : (volunteerPhotoUrls[v.id] || null)
                    return (
                      <div key={v.id} onClick={() => openVolunteer(v)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem', borderRadius: '8px', border: '1px solid var(--border)', background: isInactive ? 'rgba(156,163,175,0.06)' : 'var(--bg)', cursor: 'pointer', opacity: isInactive ? 0.7 : 1 }} onMouseEnter={e => e.currentTarget.style.borderColor = 'var(--accent)'} onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}>
                        <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                          <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'var(--surface)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600, color: isInactive ? 'var(--muted)' : 'var(--accent)', overflow: 'hidden', flexShrink: 0 }}>
                            {photoUrl
                              ? <img src={photoUrl} alt={v.full_name} onError={() => setFailedPhotoIds(prev => ({ ...prev, [v.id]: true }))} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                              : v.full_name?.charAt(0)
                            }
                          </div>
                          <div><p style={{ fontWeight: 500 }}>{v.full_name}</p><p style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>{v.email}</p></div>
                        </div>
                        <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                          {isInactive && <span style={badgeStyle('#9ca3af')}>inactive</span>}
                          {v.role === 'admin' && <span style={badgeStyle('#f59e0b')}>admin</span>}
                          {v.affiliation && <span style={badgeStyle(affiliationColor[v.affiliation] ?? '#9ca3af')}>{AFFILIATION_LABELS[v.affiliation] ?? v.affiliation}</span>}
                          <span style={{ fontFamily: 'DM Mono, monospace', color: 'var(--muted)', fontSize: '0.8rem' }}>›</span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </ExpandableSection>
            {/* Guest organizations — bottom of the page, collapsed by default.
                Visible to ALL admins, not subject to the volunteer filters /
                role scoping above. Deactivate hides an org from the public
                /guest-hours form without deleting history. */}
            <ExpandableSection label="Guest Organizations" isOpen={guestOrgsOpen} onToggle={() => setGuestOrgsOpen(o => !o)} loading={guestOrgsLoading} count={guestOrgs.length || undefined}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                {guestOrgs.length === 0 && !guestOrgsLoading ? (
                  <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.85rem' }}>
                    No guest organizations yet — add the first one below (or run supabase/migration1–3.sql and migration5.sql).
                  </p>
                ) : (
                  guestOrgs.map(org => {
                    const totals = guestHoursTotals[org.id]
                    const recent = guestHoursRecent.filter(r => r.organization_id === org.id).slice(0, 10)
                    const expanded = expandedGuestOrgId === org.id
                    const inactive = !org.is_active
                    return (
                      <div key={org.id} style={{ padding: '0.75rem 1rem', borderRadius: '8px', border: '1px solid var(--border)', background: inactive ? 'rgba(156,163,175,0.06)' : 'var(--bg)', opacity: inactive ? 0.75 : 1 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                          <button onClick={() => setExpandedGuestOrgId(expanded ? null : org.id)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', textAlign: 'left', padding: 0 }}>
                            <span style={{ fontWeight: 600 }}>{org.name}</span>
                            <span style={{ color: 'var(--muted)', fontSize: '0.8rem', marginLeft: '0.6rem', fontFamily: 'DM Mono, monospace' }}>
                              {totals ? `${Number(totals.hours).toFixed(1)}h · ${totals.count} ${totals.count === 1 ? 'entry' : 'entries'}` : '—'}
                            </span>
                            <span style={{ color: 'var(--muted)', fontSize: '0.8rem', marginLeft: '0.4rem' }}>{expanded ? '▾' : '›'}</span>
                          </button>
                          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                            {inactive && <span style={badgeStyle('#9ca3af')}>inactive</span>}
                            <button
                              onClick={() => handleToggleGuestOrg(org)}
                              disabled={togglingGuestOrgId === org.id}
                              style={{ padding: '0.3rem 0.75rem', borderRadius: '6px', fontSize: '0.78rem', fontWeight: 500, cursor: togglingGuestOrgId === org.id ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', background: inactive ? 'rgba(74,222,128,0.12)' : 'rgba(156,163,175,0.12)', color: inactive ? 'var(--accent)' : 'var(--muted)', border: '1px solid var(--border)' }}
                            >
                              {togglingGuestOrgId === org.id ? '…' : inactive ? 'Reactivate' : 'Deactivate'}
                            </button>
                          </div>
                        </div>
                        {expanded && (
                          <div style={{ marginTop: '0.6rem', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                            {recent.length === 0 ? (
                              <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.82rem' }}>No submissions yet.</p>
                            ) : recent.map(r => (
                              <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.75rem', fontSize: '0.82rem', padding: '0.4rem 0.6rem', background: 'var(--surface)', borderRadius: '6px', border: '1px solid var(--border)' }}>
                                <span style={{ fontWeight: 500 }}>{r.guest_name} <span style={{ color: 'var(--muted)', fontWeight: 400 }}>· {r.work_date} · {String(r.arrival_time).slice(0, 5)}–{String(r.exit_time).slice(0, 5)}</span></span>
                                <span style={{ fontFamily: 'DM Mono, monospace', color: 'var(--muted)', flexShrink: 0 }}>{Number(r.duration_hours).toFixed(2)}h</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
                <form onSubmit={handleCreateGuestOrg} style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <input
                    value={newGuestOrgName}
                    onChange={e => setNewGuestOrgName(e.target.value)}
                    placeholder="New organization name…"
                    maxLength={60}
                    style={{ ...inputStyle, flex: 1, minWidth: '200px' }}
                  />
                  <button
                    type="submit"
                    disabled={creatingGuestOrg || newGuestOrgName.trim().length < 2}
                    style={{ padding: '0.75rem 1.25rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: creatingGuestOrg ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', opacity: creatingGuestOrg ? 0.7 : 1 }}
                  >
                    {creatingGuestOrg ? 'Adding…' : '+ Add'}
                  </button>
                </form>
                <p style={{ color: 'var(--muted)', fontSize: '0.75rem' }}>
                  Public form: <span style={{ fontFamily: 'DM Mono, monospace' }}>/guest-hours</span> · Hours auto-submit (no approval). Guest hours are also merged into the Shifts tab and Data totals.
                </p>
              </div>
            </ExpandableSection>
          </div>
        )}

        {/* ── VOLUNTEER DETAIL ───────────────────────────────────────────────── */}
        {tab === 'volunteers' && selectedVolunteer && (
          <div style={card}>
            <button onClick={() => switchTab(volunteerReturnTab.current)} style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: '0.875rem', marginBottom: '1.25rem', padding: 0, fontFamily: 'DM Sans, sans-serif' }}>← Back</button>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                {/* Profile photo: clicking always opens the file picker */}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => { if (!uploadingPhoto) photoInputRef.current?.click() }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      if (!uploadingPhoto) photoInputRef.current?.click()
                    }
                  }}
                  onMouseEnter={() => setProfilePhotoHover(true)}
                  onMouseLeave={() => setProfilePhotoHover(false)}
                  title="Change profile picture"
                  style={{ position: 'relative', width: '73px', height: '73px', borderRadius: '50%', background: 'var(--bg)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: '1.8rem', color: 'var(--accent)', border: '2px solid var(--accent)', overflow: 'hidden', cursor: uploadingPhoto ? 'default' : 'pointer', flexShrink: 0 }}>
                  {profilePhotoLoading || uploadingPhoto ? (
                    <span style={{ fontSize: '0.7rem', color: 'var(--muted)' }}>…</span>
                  ) : profilePhotoUrl ? (
                    <img src={profilePhotoUrl} alt={selectedVolunteer.full_name} onError={() => setProfilePhotoUrl(null)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  ) : (
                    <span>{selectedVolunteer.full_name?.charAt(0)}</span>
                  )}
                  <div style={{
                    position: 'absolute', inset: 0,
                    background: 'rgba(55, 65, 81, 0.6)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    opacity: uploadingPhoto || profilePhotoHover ? 1 : 0,
                    transition: 'opacity 0.15s ease',
                    pointerEvents: 'none',
                  }}>
                    {uploadingPhoto ? (
                      <span style={{ color: '#e5e7eb', fontSize: '0.7rem', fontWeight: 600 }}>Uploading…</span>
                    ) : (
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#e5e7eb" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 20h9" />
                        <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
                      </svg>
                    )}
                  </div>
                </div>
                <input ref={photoInputRef} type="file" accept="image/*" style={{ display: 'none' }}
                  onChange={e => { const f = e.target.files?.[0]; if (f) handleProfilePhotoUpload(f); e.target.value = '' }} />
                <div>
                  <h2 style={{ fontWeight: 600, fontSize: '1.2rem' }}>{selectedVolunteer.full_name}</h2>
                  <p style={{ color: 'var(--muted)', fontSize: '0.85rem' }}>{selectedVolunteer.email}</p>
                  <p style={{ fontSize: '0.8rem', color: 'var(--accent)', fontFamily: 'DM Mono, monospace', marginTop: '0.2rem' }}>
                    {loadingVolHours ? 'Loading hours…' : volunteerTotalHours !== null ? `${volunteerTotalHours}h total` : ''}
                  </p>
                </div>
              </div>
              <button onClick={() => setEditing(!editing)} style={{ padding: '0.5rem 1rem', borderRadius: '8px', fontSize: '0.875rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: editing ? 'var(--surface)' : 'var(--accent)', color: editing ? 'var(--muted)' : '#fff', border: editing ? '1px solid var(--border)' : 'none' }}>{editing ? 'Cancel' : 'Edit'}</button>
            </div>

            {!editing ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                  {[
                    { label: 'Phone', value: selectedVolunteer.phone },
                    { label: 'Affiliation', value: AFFILIATION_LABELS[selectedVolunteer.affiliation] ?? selectedVolunteer.affiliation },
                    { label: 'Credentials / Skills', value: selectedVolunteer.credentials },
                    { label: 'Languages', value: selectedVolunteer.languages },
                    { label: 'Role', value: selectedVolunteer.role },
                    { label: 'Default Position', value: selectedVolunteer.default_role },
                    { label: 'End Date', value: selectedVolunteer.end_date || null },
                    { label: 'First Shift', value: loadingFirstShift ? 'Loading…' : (firstShiftDate ? new Date(firstShiftDate).toLocaleDateString('en-US', { timeZone: 'America/Denver', year: 'numeric', month: 'short', day: 'numeric' }) : null) },
                    ...(selectedVolunteer.affiliation === 'missionary' ? [{ label: 'SMA Name', value: selectedVolunteer.sma_name }, { label: 'SMA Contact', value: selectedVolunteer.sma_contact }] : []),
                    ...(selectedVolunteer.affiliation === 'intern' ? [{ label: 'Advisor Name', value: selectedVolunteer.advisor_name }, { label: 'Advisor Contact', value: selectedVolunteer.advisor_contact }, { label: 'School', value: selectedVolunteer.intern_school }, { label: 'Dept / Company', value: selectedVolunteer.intern_department }] : []),
                    ...(selectedVolunteer.affiliation === 'student' ? [{ label: 'School', value: selectedVolunteer.school }, { label: 'Major', value: selectedVolunteer.major }] : []),
                    ...(selectedVolunteer.affiliation !== 'provider' ? [{ label: 'TB Expiration', value: selectedVolunteer.tb_exp }] : [])
                  ].map(({ label, value }) => (
                    <div key={label} style={{ padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                      <p style={{ fontSize: '0.75rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.3rem' }}>{label}</p>
                      <p style={{ fontWeight: 500, color: value ? 'var(--text)' : 'var(--muted)', fontStyle: value ? 'normal' : 'italic' }}>{value || 'Not set'}</p>
                    </div>
                  ))}
                  {selectedVolunteer.affiliation === 'provider' && <ProviderCredentialsView vol={selectedVolunteer} />}
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <button onClick={() => handleToggleRecentShifts(selectedVolunteer.id)} style={{ flex: 1, minWidth: '180px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', padding: '0.75rem 1rem', borderRadius: '10px', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: showRecentShifts ? 'rgba(2,65,107,0.08)' : 'var(--bg)', border: `1px solid ${showRecentShifts ? 'var(--accent)' : 'var(--border)'}`, color: showRecentShifts ? 'var(--accent)' : 'var(--text)', transition: 'all 0.15s' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}><span style={{ fontWeight: 600, fontSize: '0.9rem' }}>Recent Shifts</span><span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace' }}>last 10</span></div>
                      <span style={{ display: 'inline-block', transform: showRecentShifts ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.2s', color: 'var(--muted)', fontSize: '1rem' }}>›</span>
                    </button>
                    <button onClick={() => handleToggleScheduledShifts(selectedVolunteer.id)} style={{ flex: 1, minWidth: '180px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', padding: '0.75rem 1rem', borderRadius: '10px', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: showScheduledShifts ? 'rgba(2,65,107,0.08)' : 'var(--bg)', border: `1px solid ${showScheduledShifts ? 'var(--accent)' : 'var(--border)'}`, color: showScheduledShifts ? 'var(--accent)' : 'var(--text)', transition: 'all 0.15s' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}><span style={{ fontWeight: 600, fontSize: '0.9rem' }}>Schedule</span><span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace' }}>recurring</span></div>
                      <span style={{ display: 'inline-block', transform: showScheduledShifts ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.2s', color: 'var(--muted)', fontSize: '1rem' }}>›</span>
                    </button>
                  </div>
                  {showRecentShifts && (
                    <div style={{ borderRadius: '10px', border: '1px solid var(--accent)', overflow: 'hidden', background: 'var(--bg)' }}>
                      <div style={{ padding: '0.65rem 1rem', background: 'rgba(2,65,107,0.06)', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <span style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--accent)' }}>Recent Shifts</span>
                        {!loadingRecentShifts && <span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace' }}>{recentShifts.length} shown</span>}
                        {loadingRecentShifts && <span style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>Loading…</span>}
                      </div>
                      {loadingRecentShifts ? <div style={{ padding: '1rem', color: 'var(--muted)', fontSize: '0.85rem' }}>Loading…</div> : recentShifts.length === 0 ? <div style={{ padding: '1rem', color: 'var(--muted)', fontSize: '0.85rem', fontStyle: 'italic' }}>No completed shifts on record.</div> : (
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                          {recentShifts.map((s, i) => {
                            const hours = calcShiftHours(s.clock_in, s.clock_out)
                            return (
                              <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.65rem 1rem', borderBottom: i < recentShifts.length - 1 ? '1px solid var(--border)' : 'none', gap: '0.75rem', flexWrap: 'wrap' }}>
                                <div><p style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.82rem', color: 'var(--text)' }}>{formatDateTime(s.clock_in)}</p>{s.role && <p style={{ fontSize: '0.75rem', color: 'var(--muted)', marginTop: '0.15rem' }}>{s.role}</p>}</div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>{hours && <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.88rem', fontWeight: 600, color: 'var(--accent)' }}>{hours}h</span>}</div>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                  {showScheduledShifts && (
                    <div style={{ borderRadius: '10px', border: '1px solid var(--accent)', overflow: 'hidden', background: 'var(--bg)' }}>
                      <div style={{ padding: '0.65rem 1rem', background: 'rgba(2,65,107,0.06)', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <span style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--accent)' }}>Recurring Schedule</span>
                        {!loadingScheduledShifts && <span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace' }}>{scheduledShifts.length} slot{scheduledShifts.length !== 1 ? 's' : ''}</span>}
                        {loadingScheduledShifts && <span style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>Loading…</span>}
                      </div>
                      {loadingScheduledShifts ? <div style={{ padding: '1rem', color: 'var(--muted)', fontSize: '0.85rem' }}>Loading…</div> : scheduledShifts.length === 0 ? <div style={{ padding: '1rem', color: 'var(--muted)', fontSize: '0.85rem', fontStyle: 'italic' }}>Not assigned to any recurring shifts.</div> : (
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                          {[...scheduledShifts].sort((a, b) => (DAY_ORDER[a.day_of_week] ?? 9) - (DAY_ORDER[b.day_of_week] ?? 9) || a.shift_time.localeCompare(b.shift_time)).map((s, i) => (
                            <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.65rem 1rem', borderBottom: i < scheduledShifts.length - 1 ? '1px solid var(--border)' : 'none', gap: '0.75rem', flexWrap: 'wrap' }}>
                              <div><p style={{ fontWeight: 500, fontSize: '0.88rem', textTransform: 'capitalize' }}>{s.day_of_week}</p><p style={{ fontSize: '0.75rem', color: 'var(--muted)', marginTop: '0.1rem' }}>{s.role || 'No role'}</p></div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.82rem', background: 'rgba(2,65,107,0.1)', color: 'var(--accent)', padding: '0.2rem 0.55rem', borderRadius: '6px', border: '1px solid rgba(2,65,107,0.3)' }}>{s.shift_time}</span>
                                {s.week_pattern && s.week_pattern !== 'every' && <span style={{ ...biweeklyBadge, fontSize: '0.72rem', padding: '0.15rem 0.45rem', borderRadius: '5px' }}>{s.week_pattern === 'odd' ? '1st & 3rd' : '2nd & 4th'}</span>}
                                {s.notes && <span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontStyle: 'italic' }}>({s.notes})</span>}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Status control */}
                {(() => {
                  const isInactive = (selectedVolunteer.status || 'active') === 'inactive'
                  return (
                    <div style={{ padding: '1rem 1.25rem', borderRadius: '8px', border: `1px solid ${isInactive ? 'rgba(156,163,175,0.4)' : 'rgba(2,65,107,0.35)'}`, background: isInactive ? 'rgba(156,163,175,0.06)' : 'rgba(2,65,107,0.04)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem' }}>
                        <div>
                          <p style={{ fontSize: '0.75rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.3rem' }}>Status</p>
                          <p style={{ fontWeight: 600, color: isInactive ? 'var(--muted)' : 'var(--accent)' }}>{isInactive ? 'Inactive' : 'Active'}</p>
                          {isInactive && selectedVolunteer.status_reason && <p style={{ fontSize: '0.82rem', color: 'var(--muted)', marginTop: '0.25rem', fontStyle: 'italic' }}>Reason: {selectedVolunteer.status_reason}</p>}
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', minWidth: '200px' }}>
                          {!isInactive && <select value={statusForm.status_reason} onChange={e => setStatusForm({ ...statusForm, status_reason: e.target.value })} style={{ ...inputStyle, fontSize: '0.85rem', padding: '0.5rem 0.75rem' }}><option value="">— Reason for deactivating —</option><option value="Graduated">Graduated</option><option value="Mission / Service Term Ended">Mission / Service Term Ended</option><option value="Schedule Conflict">Schedule Conflict</option><option value="Moved Away">Moved Away</option><option value="Personal / Unknown">Personal / Unknown</option></select>}
                          <button onClick={() => handleStatusChange(isInactive ? 'active' : 'inactive', statusForm.status_reason)} disabled={changingStatus || (!isInactive && !statusForm.status_reason)} style={{ padding: '0.5rem 1rem', borderRadius: '8px', fontSize: '0.85rem', fontWeight: 600, cursor: (changingStatus || (!isInactive && !statusForm.status_reason)) ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', border: 'none', background: isInactive ? 'var(--accent)' : '#dc2626', color: '#fff', opacity: (!isInactive && !statusForm.status_reason) ? 0.5 : 1 }}>{changingStatus ? 'Saving...' : isInactive ? 'Reactivate' : 'Deactivate'}</button>
                        </div>
                      </div>
                    </div>
                  )
                })()}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                  <div><label style={labelStyle}>Full Name</label><input value={editForm.full_name} onChange={e => setEditForm({...editForm, full_name: e.target.value})} style={inputStyle} /></div>
                  <div><label style={labelStyle}>Phone</label><input value={editForm.phone} onChange={e => setEditForm({...editForm, phone: e.target.value})} placeholder="xxx-xxx-xxxx" style={inputStyle} /></div>
                  <div><label style={labelStyle}>Affiliation</label><select value={editForm.affiliation} onChange={e => setEditForm({...editForm, affiliation: e.target.value})} style={inputStyle}><option value="">— Select —</option><option value="missionary">Missionary</option><option value="intern">Intern</option><option value="student">Student</option><option value="volunteer">Volunteer</option><option value="provider">Clinical Care Volunteer</option></select></div>
                  <div><label style={labelStyle}>Credentials / Skills</label><input type="text" value={editForm.credentials} onChange={e => setEditForm({...editForm, credentials: e.target.value})} placeholder="e.g. EMT, Phlebotomy" style={inputStyle} /></div>
                  <div style={{ gridColumn: '1 / -1' }}><label style={labelStyle}>Languages</label><input value={editForm.languages} onChange={e => setEditForm({...editForm, languages: e.target.value})} placeholder="e.g. Spanish, French" style={inputStyle} /></div>
                  {isDirector && (
                    <div><label style={labelStyle}>Role</label><select value={editForm.role} onChange={e => setEditForm({...editForm, role: e.target.value})} style={inputStyle}><option value="volunteer">Volunteer</option><option value="admin">Admin</option></select></div>
                  )}
                  {!isDirector && (
                    <div>
                      <label style={labelStyle}>Role</label>
                      <p style={{ padding: '0.75rem 1rem', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--muted)', fontSize: '0.95rem' }}>{editForm.role}</p>
                    </div>
                  )}
                  <div><label style={labelStyle}>Default Position</label><select value={editForm.default_role} onChange={e => setEditForm({...editForm, default_role: e.target.value})} style={inputStyle}><option value="">— None —</option>{ROLES.map(r => <option key={r} value={r}>{r}</option>)}</select></div>
                  {editForm.affiliation !== 'provider' && (
                    <div>
                      <label style={labelStyle}>TB Expiration</label>
                      <input value={editForm.tb_exp || ''} onChange={e => setEditForm({ ...editForm, tb_exp: e.target.value })} placeholder="Expiration Date" style={inputStyle} />
                    </div>
                  )}
                  <div>
                    <label style={labelStyle}>End Date <span style={{ textTransform: 'none', color: 'var(--muted)', fontSize: '0.72rem' }}>(auto-deactivates on this date)</span></label>
                    <input type="date" value={editForm.end_date || ''} onChange={e => setEditForm({ ...editForm, end_date: e.target.value })} style={inputStyle} />
                    {editForm.end_date && <p style={{ fontSize: '0.75rem', color: '#f97316', marginTop: '0.3rem' }}>⚠ A deactivation reason is required below.</p>}
                  </div>
                  {editForm.end_date && (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <label style={labelStyle}>Reason for deactivation <span style={{ color: '#ef4444' }}>*</span></label>
                      <select value={editForm.status_reason || ''} onChange={e => setEditForm({ ...editForm, status_reason: e.target.value })} style={inputStyle}>
                        <option value="">— Select reason —</option>
                        <option value="Graduated">Graduated</option>
                        <option value="Mission / Service Term Ended">Mission / Service Term Ended</option>
                        <option value="Schedule Conflict">Schedule Conflict</option>
                        <option value="Moved Away">Moved Away</option>
                        <option value="Personal / Unknown">Personal / Unknown</option>
                      </select>
                    </div>
                  )}
                  {editForm.affiliation === 'missionary' && (<><div><label style={labelStyle}>SMA Name <span style={{ color: 'var(--danger)' }}>*</span></label><input value={editForm.sma_name} onChange={e => setEditForm({...editForm, sma_name: e.target.value})} placeholder="SMA full name" style={inputStyle} required /></div><div><label style={labelStyle}>SMA Contact <span style={{ color: 'var(--danger)' }}>*</span></label><input value={editForm.sma_contact} onChange={e => setEditForm({...editForm, sma_contact: e.target.value})} placeholder="Phone or email" style={inputStyle} required /></div></>)}
                  {editForm.affiliation === 'intern' && (<><div><label style={labelStyle}>Advisor Name</label><input value={editForm.advisor_name} onChange={e => setEditForm({...editForm, advisor_name: e.target.value})} placeholder="Advisor full name" style={inputStyle} /></div><div><label style={labelStyle}>Advisor Contact</label><input value={editForm.advisor_contact} onChange={e => setEditForm({...editForm, advisor_contact: e.target.value})} placeholder="Phone or email" style={inputStyle} /></div><div><label style={labelStyle}>School</label><input value={editForm.intern_school} onChange={e => setEditForm({...editForm, intern_school: e.target.value})} placeholder="University or institution" style={inputStyle} /></div><div><label style={labelStyle}>Dept / Company</label><input value={editForm.intern_department} onChange={e => setEditForm({...editForm, intern_department: e.target.value})} placeholder="Department or company name" style={inputStyle} /></div></>)}
                  {editForm.affiliation === 'student' && (<><div style={{ gridColumn: '1 / -1' }}><label style={labelStyle}>School</label><select value={editForm.school} onChange={e => setEditForm({...editForm, school: e.target.value})} style={inputStyle}><option value="">— Select school —</option>{SCHOOLS.map(s => <option key={s} value={s}>{s}</option>)}</select></div><div style={{ gridColumn: '1 / -1' }}><label style={labelStyle}>Major</label><select value={editForm.major || ''} onChange={e => setEditForm({...editForm, major: e.target.value})} style={inputStyle}><option value="">— Select major —</option>{MAJORS.map(m => <option key={m} value={m}>{m}</option>)}</select></div></>)}
                  {editForm.affiliation === 'provider' && (
                    <div style={{ gridColumn: '1 / -1', padding: '1rem 1.25rem', borderRadius: '10px', border: '1px solid rgba(125,211,252,0.4)', background: 'rgba(125,211,252,0.04)' }}>
                      <p style={{ fontSize: '0.78rem', fontWeight: 600, color: '#7dd3fc', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: '0.85rem' }}>Credential Expiration Dates</p>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: '0.75rem' }}>
                        {PROVIDER_CRED_FIELDS.map(f => (
                          <CredentialInput key={f.key} fieldKey={f.key} label={f.label} value={editForm[f.key] || ''} onChange={val => setEditForm({ ...editForm, [f.key]: val })} allowNA={f.key === 'dea_exp' || f.key === 'bls_exp'} inputStyle={inputStyle} labelStyle={labelStyle} />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                <button onClick={handleSaveEdit} disabled={saving} style={{ padding: '0.85rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: saving ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{saving ? 'Saving...' : 'Save Changes'}</button>
              </div>
            )}

            {/* Admin Notes — visible and editable by anyone who can view this
                profile, independent of the Edit toggle above. Seeded from the
                notes captured on the applicant during onboarding. */}
            <div style={{ padding: '1rem 1.25rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)', marginTop: '1.25rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                <p style={{ fontSize: '0.75rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Admin Notes</p>
                <span style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>{savingNotes ? 'Saving…' : ''}</span>
              </div>
              <textarea
                value={notesDraft}
                onChange={e => setNotesDraft(e.target.value)}
                onBlur={() => { if (notesDraft !== (selectedVolunteer.admin_notes || '')) handleSaveNotes() }}
                placeholder="Notes on this volunteer's application, needs, or wants…"
                rows={4}
                style={{ width: '100%', padding: '0.75rem 1rem', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--text)', fontSize: '0.9rem', outline: 'none', fontFamily: 'DM Sans, sans-serif', boxSizing: 'border-box', resize: 'vertical', lineHeight: 1.5 }}
              />
            </div>
          </div>
        )}

        {/* ── MESSAGES TAB ──────────────────────────────────────────── */}
        {tab === 'messages' && (
          <MessageTab
            user={user}
            profile={profile}
            supabase={supabase}
            showToast={(text, type) => { setToast({ text, type }); setTimeout(() => setToast(null), 3500) }}
            isMobile={isMobile}
            getInboxMessages={getInboxMessages}
            MAX_FILE_SIZE={MAX_FILE_SIZE}
            schedule={schedule}
            onUnreadCountChange={setUnreadCount}
            // No bottom nav on the admin page, but keep the mobile recipients
            // sheet clear of the iOS home indicator, like the volunteer view.
            sheetBottomOffset="env(safe-area-inset-bottom, 0px)"
          />
        )}

        {/* ── PIPELINE ──────────────────────────────────────────────────────── */}
        {(tab === 'pipeline' || pipelineMounted.current) && (
          <div style={{ display: tab === 'pipeline' ? 'block' : 'none' }}>
            <Pipeline supabase={supabase} profile={profile} onVolunteerCreated={() => loadVolunteers()} onOpenVolunteer={(volunteerId) => { const v = volunteers.find(x => x.id === volunteerId); if (v) openVolunteer(v) }} />
          </div>
        )}

        {/* ── SHIFTS TAB ────────────────────────────────────────────────────── */}
        {tab === 'shifts' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {showNewShiftForm && (
              <div style={{ ...card, borderColor: 'var(--accent)', background: 'rgba(2,65,107,0.04)' }}>
                <h2 style={{ fontWeight: 600, marginBottom: '1.25rem' }}>New Shift Entry</h2>
                <form onSubmit={handleCreateShift} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                  <div><label style={labelStyle}>Volunteer</label><select value={newShiftForm.volunteer_id} onChange={e => setNewShiftForm({ ...newShiftForm, volunteer_id: e.target.value })} required style={inputStyle}><option value="">— Select volunteer —</option>{userList.map(v => <option key={v.id} value={v.id}>{v.full_name}</option>)}</select></div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                    <div><label style={labelStyle}>Clock In ({tzLabel})</label><input type="datetime-local" value={newShiftForm.clock_in} onChange={e => setNewShiftForm({ ...newShiftForm, clock_in: e.target.value })} required style={inputStyle} /></div>
                    <div><label style={labelStyle}>Clock Out ({tzLabel})</label><input type="datetime-local" value={newShiftForm.clock_out} onChange={e => setNewShiftForm({ ...newShiftForm, clock_out: e.target.value })} style={inputStyle} /></div>
                  </div>
                  <div><label style={labelStyle}>Position</label><select value={newShiftForm.role} onChange={e => setNewShiftForm({ ...newShiftForm, role: e.target.value })} style={inputStyle}><option value="">— No role —</option>{ROLES.map(r => <option key={r} value={r}>{r}</option>)}</select></div>
                  <div style={{ display: 'flex', gap: '0.75rem' }}>
                    <button type="submit" disabled={creatingShift} style={{ flex: 1, padding: '0.85rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: creatingShift ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{creatingShift ? 'Creating...' : 'Create Entry'}</button>
                    <button type="button" onClick={() => { setShowNewShiftForm(false); setNewShiftForm({ volunteer_id: '', clock_in: '', clock_out: '', role: '' }) }} style={{ padding: '0.85rem 1.25rem', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', borderRadius: '8px', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>Cancel</button>
                  </div>
                </form>
              </div>
            )}
            <div style={card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.75rem' }}>
                <h2 style={{ fontWeight: 600 }}>Shift Entries <span style={{ marginLeft: '0.5rem', color: 'var(--muted)', fontWeight: 400, fontSize: '0.85rem' }}>— {SHIFTS_PAGE} at a time</span></h2>
                <button onClick={() => { setShowNewShiftForm(true); setEditingShiftId(null); window.scrollTo({ top: 0, behavior: 'smooth' }) }} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.5rem 1rem', background: 'rgba(2,65,107,0.12)', color: 'var(--accent)', border: '1px solid var(--accent)', borderRadius: '8px', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', fontSize: '0.875rem' }}>+ New Entry</button>
              </div>
              <div style={{ marginBottom: '1rem' }}>
                <label style={labelStyle}>Filter by volunteer</label>
                <select value={shiftFilterVolId} onChange={e => { setShiftFilterVolId(e.target.value); loadShiftsFirstPage(e.target.value) }} style={{ ...inputStyle, maxWidth: '320px' }}>
                  <option value="">All volunteers</option>
                  {volunteers.map(v => <option key={v.id} value={v.id}>{v.full_name}</option>)}
                </select>
              </div>
              {shiftsLoading ? <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>Loading shifts...</p> : filteredShifts.length === 0 ? <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>No shift entries found.</p> : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  {filteredShifts.map(s => {
                    const isEditing = editingShiftId === s.id
                    const hours = calcShiftHours(s.clock_in, s.clock_out)
                    const photoUrl = volunteerPhotoUrls[s.volunteer_id] || null
                    return (
                      <div key={s.id} style={{ padding: '0.85rem 1rem', background: 'var(--bg)', borderRadius: '10px', border: `1px solid ${isEditing ? 'var(--accent)' : 'var(--border)'}` }}>
                        {!isEditing ? (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                              <VolunteerAvatar
                                name={s.profiles?.full_name}
                                photoUrl={photoUrl}
                                size={32}
                                onClick={() => openVolunteerById(s.volunteer_id)}
                              />
                              <div>
                                <p style={{ fontWeight: 500, fontSize: '0.9rem' }}>{s.profiles?.full_name}</p>
                                <p style={{ color: 'var(--muted)', fontSize: '0.8rem', fontFamily: 'DM Mono, monospace' }}>{formatDateTime(s.clock_in)} → {s.clock_out ? formatDateTime(s.clock_out) : <span style={{ color: 'var(--accent)' }}>active</span>}</p>
                              </div>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                              {s.role ? <span style={{ fontSize: '0.75rem', padding: '0.2rem 0.6rem', borderRadius: '100px', background: 'rgba(2,65,107,0.1)', color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.35)', fontWeight: 500 }}>{s.role}</span> : <span style={{ fontSize: '0.75rem', padding: '0.2rem 0.6rem', borderRadius: '100px', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', fontStyle: 'italic' }}>no role</span>}
                              {hours !== null ? <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.9rem', color: 'var(--accent)', fontWeight: 600 }}>{hours}h</span> : <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: 'var(--accent)', background: 'rgba(2,65,107,0.1)', padding: '0.2rem 0.6rem', borderRadius: '6px', border: '1px solid rgba(2,65,107,0.35)' }}>active</span>}
                              <button onClick={() => { setEditingShiftId(s.id); setShiftEditForm({ clock_in: toMountainInputValue(s.clock_in), clock_out: toMountainInputValue(s.clock_out), role: s.role || '', clock_in_utc: s.clock_in, clock_out_utc: s.clock_out || '' }) }} style={{ padding: '0.3rem 0.7rem', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', borderRadius: '6px', fontSize: '0.8rem', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>Edit</button>
                              <button onClick={() => handleShiftDelete(s.id)} style={{ padding: '0.3rem 0.7rem', background: 'rgba(248,113,113,0.08)', color: 'var(--danger)', border: '1px solid rgba(248,113,113,0.3)', borderRadius: '6px', fontSize: '0.8rem', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>Delete</button>
                            </div>
                          </div>
                        ) : (
                          <div>
                            <p style={{ fontWeight: 600, fontSize: '0.9rem', marginBottom: '0.75rem', color: 'var(--accent)' }}>Editing: {s.profiles?.full_name}</p>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '0.75rem' }}>
                              <div><label style={labelStyle}>Clock In ({tzLabel})</label><input type="datetime-local" value={shiftEditForm.clock_in} onChange={e => setShiftEditForm({ ...shiftEditForm, clock_in: e.target.value })} style={inputStyle} /></div>
                              <div><label style={labelStyle}>Clock Out ({tzLabel})</label><input type="datetime-local" value={shiftEditForm.clock_out} onChange={e => setShiftEditForm({ ...shiftEditForm, clock_out: e.target.value })} style={inputStyle} /></div>
                            </div>
                            <div style={{ marginBottom: '0.75rem' }}><label style={labelStyle}>Position</label><select value={shiftEditForm.role} onChange={e => setShiftEditForm({ ...shiftEditForm, role: e.target.value })} style={inputStyle}><option value="">— No role —</option>{ROLES.map(r => <option key={r} value={r}>{r}</option>)}</select></div>
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                              <button onClick={() => handleShiftEditSave(s.id)} disabled={savingShift} style={{ padding: '0.55rem 1.1rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '7px', fontWeight: 600, cursor: savingShift ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', fontSize: '0.875rem' }}>{savingShift ? 'Saving...' : 'Save'}</button>
                              <button onClick={() => setEditingShiftId(null)} style={{ padding: '0.55rem 1rem', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', borderRadius: '7px', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', fontSize: '0.875rem' }}>Cancel</button>
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                  <LoadMoreButton onClick={loadMoreShifts} loading={shiftsLoadingMore} hasMore={shiftsHasMore} label={`Load ${SHIFTS_PAGE} more shifts`} />
                </div>
              )}
            </div>
            {/* Guest one-time entries — self-contained table, merged here so
                Shifts shows roster + guest hours together. Read-only; guest
                rows are auto-final with no edit/delete in v1. */}
            <ExpandableSection label="Guest Entries" isOpen={guestShiftsOpen} onToggle={() => setGuestShiftsOpen(o => !o)} loading={guestOrgsLoading} count={guestHoursRecent.length || undefined}>
              {guestHoursRecent.length === 0 && !guestOrgsLoading ? (
                <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.85rem' }}>No guest entries yet.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  {guestHoursRecent.map(r => {
                    const orgName = guestOrgs.find(o => o.id === r.organization_id)?.name || 'Guest'
                    return (
                      <div key={r.id} style={{ padding: '0.85rem 1rem', background: 'var(--bg)', borderRadius: '10px', border: '1px solid var(--border)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                            <div style={{ width: '32px', height: '32px', borderRadius: '50%', background: 'var(--surface)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600, fontSize: '0.85rem', color: 'var(--accent)', flexShrink: 0 }}>{r.guest_name?.charAt(0)}</div>
                            <div>
                              <p style={{ fontWeight: 500, fontSize: '0.9rem' }}>{r.guest_name}</p>
                              <p style={{ color: 'var(--muted)', fontSize: '0.8rem', fontFamily: 'DM Mono, monospace' }}>{r.work_date} · {String(r.arrival_time).slice(0, 5)}–{String(r.exit_time).slice(0, 5)}</p>
                            </div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                            <span style={{ fontSize: '0.75rem', padding: '0.2rem 0.6rem', borderRadius: '100px', background: 'rgba(2,65,107,0.1)', color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.35)', fontWeight: 500 }}>{orgName}</span>
                            <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.9rem', color: 'var(--accent)', fontWeight: 600 }}>{Number(r.duration_hours).toFixed(2)}h</span>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </ExpandableSection>
          </div>
        )}

        {/* ── CALLOUTS TAB ──────────────────────────────────────────────────── */}
        {tab === 'callouts' && (() => {
          const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
          const pendingCallouts  = callouts.filter(c => (!c.status || c.status === 'pending') && c.callout_date >= todayStr)
            const pendingClinicRequests = coverRequests
                .filter(request =>
                    request.callout_id === null &&
                    request.status === 'pending' &&
                    request.shift_date &&
                    request.shift_date >= todayStr
                )
                .sort((a, b) =>
                    a.shift_date.localeCompare(b.shift_date) ||
                    SHIFTS.indexOf(a.shift_time) - SHIFTS.indexOf(b.shift_time) ||
                    (a.role || '').localeCompare(b.role || '')
                )

          const approvedCallouts = [...callouts.filter(c => c.status === 'approved' && !c.covered_by && c.callout_date >= todayStr)]
            .sort((a, b) => {
              const aPending = coverRequests.filter(r => r.callout_id === a.id && r.status === 'pending').length
              const bPending = coverRequests.filter(r => r.callout_id === b.id && r.status === 'pending').length
              return bPending - aPending
            })

          const sortedPendingCallouts = [...pendingCallouts].sort((a, b) => {
            const aHasCover = coverRequests.some(r => r.callout_id === a.id && r.status === 'pending') ? 0 : 1
            const bHasCover = coverRequests.some(r => r.callout_id === b.id && r.status === 'pending') ? 0 : 1
            return aHasCover - bHasCover
          })
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={card}>
                <button onClick={() => setPendingCalloutsOpen(o => !o)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', padding: 0, marginBottom: pendingCalloutsOpen ? '1.25rem' : 0 }}>
                  <h2 style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>Pending Substitution Requests</h2>
                  <span style={{ color: 'var(--muted)', fontSize: '0.85rem', transform: pendingCalloutsOpen ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s', flexShrink: 0 }}>▾</span>
                </button>
                {pendingCalloutsOpen && (
                  pendingCallouts.length === 0
                    ? <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>No pending substitution requests.</p>
                    : <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                        {sortedPendingCallouts.map(c => {
                          const pendingCoverReqs = coverRequests.filter(r => r.callout_id === c.id && r.status === 'pending')
                          const hasCoverRequest  = pendingCoverReqs.length > 0
                          return (
                            <div key={c.id} style={{ padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: `1px solid ${hasCoverRequest ? 'rgba(34,197,94,0.4)' : 'rgba(96,165,250,0.35)'}` }}>
                              {hasCoverRequest && <p style={{ fontSize: '0.7rem', fontWeight: 700, color: '#22c55e', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '0.5rem' }}>✦ Volunteer ready to cover</p>}
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.5rem' }}>
                                <div>
                                  <span style={{ fontWeight: 600 }}>{c.profiles?.full_name}</span>
                                  <span style={{ marginLeft: '0.5rem', fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: 'var(--muted)', textTransform: 'capitalize' }}>{c.callout_date} · {c.day_of_week} {c.shift_time}</span>
                                  {c.role && <span style={{ marginLeft: '0.4rem', fontSize: '0.75rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: 'rgba(2,65,107,0.1)', color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.35)' }}>{c.role}</span>}
                                  {c.reason && <p style={{ color: 'var(--muted)', fontSize: '0.82rem', marginTop: '0.25rem', fontStyle: 'italic' }}>{c.reason}</p>}
                                  {hasCoverRequest && (
                                    <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                                      {pendingCoverReqs.map(r => {
                                        const name = r.profiles?.full_name || volunteers.find(v => v.id === r.volunteer_id)?.full_name
                                        return (
                                          <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                                            <span style={{ fontSize: '0.82rem', color: '#22c55e', fontWeight: 500 }}>{name} wants to cover</span>
                                            <div style={{ display: 'flex', gap: '0.35rem' }}>
                                              <button onClick={() => approveCover(r)} disabled={approvingCoverId === r.id} style={{ padding: '0.2rem 0.65rem', background: 'rgba(34,197,94,0.12)', color: '#16a34a', border: '1px solid rgba(34,197,94,0.35)', borderRadius: '6px', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{approvingCoverId === r.id ? '...' : '✓ Assign'}</button>
                                              <button onClick={() => denyCover(r.id)} disabled={approvingCoverId === r.id} style={{ padding: '0.2rem 0.65rem', background: 'rgba(239,68,68,0.08)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.25)', borderRadius: '6px', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>✕</button>
                                            </div>
                                          </div>
                                        )
                                      })}
                                    </div>
                                  )}
                                </div>
                                <div style={{ display: 'flex', gap: '0.5rem', flexShrink: 0 }}>
                                  <button onClick={() => approveCallout(c)} style={{ padding: '0.3rem 0.8rem', background: 'rgba(2,65,107,0.12)', color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.35)', borderRadius: '6px', fontSize: '0.8rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>✓ Approve</button>
                                  <button onClick={() => denyCallout(c.id)} style={{ padding: '0.3rem 0.8rem', background: 'rgba(239,68,68,0.08)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.25)', borderRadius: '6px', fontSize: '0.8rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>✕ Deny</button>
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                )}
              </div>
                <div style={card}>
                    <h2 style={{
                        fontWeight: 600,
                        marginBottom: '1.25rem',
                    }}>
                        Clinic Opening Requests
                    </h2>

                    {pendingClinicRequests.length === 0 ? (
                        <p style={{
                            color: 'var(--muted)',
                            fontSize: '0.9rem',
                        }}>
                            No pending Clinic Opening requests.
                        </p>
                    ) : (
                        <div style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '0.75rem',
                        }}>
                            {pendingClinicRequests.map(request => {
                                const volunteerName =
                                    request.profiles?.full_name ||
                                    volunteers.find(v => v.id === request.volunteer_id)?.full_name ||
                                    'Unknown volunteer'

                                return (
                                    <div
                                        key={request.id}
                                        style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            alignItems: 'center',
                                            gap: '0.75rem',
                                            flexWrap: 'wrap',
                                            padding: '0.75rem 1rem',
                                            background: 'rgba(2,65,107,0.05)',
                                            border: '1px solid rgba(2,65,107,0.35)',
                                            borderRadius: '8px',
                                        }}
                                    >
                                        <div>
                                            <p style={{
                                                fontWeight: 600,
                                                fontSize: '0.9rem',
                                            }}>
                                                {volunteerName}
                                            </p>

                                            <p style={{
                                                color: 'var(--muted)',
                                                fontSize: '0.8rem',
                                                marginTop: '0.2rem',
                                            }}>
                                                {request.shift_date}
                                                {' · '}
                                                {request.shift_time}
                                                {' · '}
                                                {request.role}
                                            </p>
                                        </div>

                                        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                                            <button
                                                onClick={() => approveCover(request)}
                                                disabled={approvingCoverId === request.id}
                                                style={{
                                                    padding: '0.3rem 0.8rem',
                                                    background: 'rgba(2,65,107,0.12)',
                                                    color: 'var(--accent)',
                                                    border: '1px solid rgba(2,65,107,0.35)',
                                                    borderRadius: '6px',
                                                    fontSize: '0.8rem',
                                                    fontWeight: 600,
                                                    fontFamily: 'DM Sans, sans-serif',
                                                    cursor: approvingCoverId === request.id ? 'not-allowed' : 'pointer',
                                                }}
                                            >
                                                {approvingCoverId === request.id ? 'Assigning…' : '✓ Assign'}
                                            </button>

                                            <button
                                                onClick={() => denyCover(request.id)}
                                                disabled={approvingCoverId === request.id}
                                                style={{
                                                    padding: '0.3rem 0.8rem',
                                                    background: 'rgba(239,68,68,0.08)',
                                                    color: '#ef4444',
                                                    border: '1px solid rgba(239,68,68,0.25)',
                                                    borderRadius: '6px',
                                                    fontSize: '0.8rem',
                                                    fontWeight: 600,
                                                    fontFamily: 'DM Sans, sans-serif',
                                                    cursor: approvingCoverId === request.id ? 'not-allowed' : 'pointer',
                                                }}
                                            >
                                                ✕ Deny
                                            </button>
                                        </div>
                                    </div>
                                )
                            })}
                        </div>
                    )}
                </div>

              {approvedCallouts.length > 0 && (
                <div style={card}>
                  <button onClick={() => setOpenShiftsOpen(o => !o)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', padding: 0, marginBottom: openShiftsOpen ? '1.25rem' : 0 }}>
                    <h2 style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>Open Shifts — Awaiting Coverage</h2>
                    <span style={{ color: 'var(--muted)', fontSize: '0.85rem', transform: openShiftsOpen ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s', flexShrink: 0 }}>▾</span>
                  </button>
                  {openShiftsOpen && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                      {approvedCallouts.map(c => {
                        const requests = coverRequests.filter(r => r.callout_id === c.id)
                        const pending  = requests.filter(r => r.status === 'pending')
                        return (
                          <div key={c.id} style={{ padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid rgba(96,165,250,0.35)' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: pending.length > 0 ? '0.75rem' : 0, flexWrap: 'wrap', gap: '0.5rem' }}>
                              <div>
                                <span style={{ fontWeight: 500, color: 'var(--muted)', fontSize: '0.85rem' }}>Substitution request: </span>
                                <span style={{ fontWeight: 600 }}>{c.profiles?.full_name}</span>
                                <span style={{ marginLeft: '0.5rem', fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: 'var(--muted)' }}>{c.callout_date} · {c.day_of_week} {c.shift_time}</span>
                                {c.role && <span style={{ marginLeft: '0.4rem', fontSize: '0.75rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: 'rgba(2,65,107,0.1)', color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.35)' }}>{c.role}</span>}
                              </div>
                              {pending.length === 0 && <span style={{ fontSize: '0.78rem', color: 'var(--muted)', fontStyle: 'italic' }}>No volunteers yet</span>}
                            </div>
                            {pending.length > 0 && (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                                {pending.map(r => (
                                  <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.5rem 0.75rem', background: 'var(--surface)', borderRadius: '6px', border: '1px solid var(--border)' }}>
                                    <span style={{ fontWeight: 500, fontSize: '0.88rem' }}>{r.profiles?.full_name}</span>
                                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                                      <button onClick={() => approveCover(r)} disabled={approvingCoverId === r.id} style={{ padding: '0.25rem 0.7rem', background: 'rgba(2,65,107,0.12)', color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.35)', borderRadius: '6px', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{approvingCoverId === r.id ? '...' : '✓ Assign'}</button>
                                      <button onClick={() => denyCover(r.id)} disabled={approvingCoverId === r.id} style={{ padding: '0.25rem 0.7rem', background: 'rgba(239,68,68,0.08)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.25)', borderRadius: '6px', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>✕</button>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })()}

        {/* ── HOURS TAB ─────────────────────────────────────────────────────── */}
        {tab === 'hours' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {hoursLoading ? (
              <p style={{ color: 'var(--muted)', padding: '1rem' }}>Loading...</p>
            ) : (
              <>
                <div style={card}>
                  <h2 style={{ fontWeight: 600, marginBottom: '1rem' }}>
                    Pending Approval
                    {pendingHours.length > 0 && <span style={{ marginLeft: '0.5rem', padding: '0.15rem 0.55rem', background: 'rgba(96,165,250,0.12)', color: '#60a5fa', borderRadius: '100px', fontSize: '0.8rem', fontWeight: 600, border: '1px solid rgba(96,165,250,0.3)' }}>{pendingHours.length}</span>}
                  </h2>
                  {pendingHours.length === 0 ? (
                    <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>No pending submissions.</p>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                      {pendingHours.map(h => (
                        <div key={h.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)', flexWrap: 'wrap', gap: '0.75rem' }}>
                          <div>
                            <p style={{ fontWeight: 600, fontSize: '0.9rem' }}>{h.profiles?.full_name}</p>
                            <p style={{ color: 'var(--muted)', fontSize: '0.82rem' }}>{h.work_date} &nbsp;·&nbsp; {h.role} &nbsp;·&nbsp; <span style={{ fontFamily: 'DM Mono, monospace' }}>{h.hours}h</span></p>
                            {h.notes && <p style={{ fontSize: '0.8rem', color: 'var(--muted)', fontStyle: 'italic', marginTop: '0.2rem' }}>{h.notes}</p>}
                          </div>
                          <div style={{ display: 'flex', gap: '0.5rem' }}>
                            <button onClick={() => approveHours(h)} disabled={approvingHoursId === h.id} style={{ padding: '0.4rem 0.9rem', background: 'rgba(2,65,107,0.12)', color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.35)', borderRadius: '6px', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{approvingHoursId === h.id ? '...' : '✓ Approve'}</button>
                            <button onClick={() => rejectHours(h.id)} disabled={approvingHoursId === h.id} style={{ padding: '0.4rem 0.9rem', background: 'rgba(239,68,68,0.08)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.25)', borderRadius: '6px', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>✕ Reject</button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div style={card}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <h2 style={{ fontWeight: 600, color: 'var(--muted)' }}>Previously Reviewed</h2>
                    {reviewedHours.length === 0 && !reviewedHoursLoading && (
                      <button onClick={loadReviewedHoursFirstPage} style={{ padding: '0.4rem 0.9rem', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--muted)', cursor: 'pointer', fontSize: '0.82rem', fontFamily: 'DM Sans, sans-serif' }}>Load history</button>
                    )}
                  </div>
                  {reviewedHoursLoading && reviewedHours.length === 0 && <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginTop: '0.75rem' }}>Loading…</p>}
                  {reviewedHours.length > 0 && (
                    <div style={{ marginTop: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                      {reviewedHours.map(h => (
                        <div key={h.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.6rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)', opacity: 0.75 }}>
                          <div><span style={{ fontWeight: 500, fontSize: '0.88rem' }}>{h.profiles?.full_name}</span><span style={{ color: 'var(--muted)', fontSize: '0.8rem', marginLeft: '0.5rem' }}>{h.work_date} · {h.role} · {h.hours}h</span></div>
                          <span style={{ fontSize: '0.75rem', padding: '0.15rem 0.5rem', borderRadius: '100px', fontWeight: 500, background: h.status === 'approved' ? 'rgba(2,65,107,0.12)' : 'rgba(239,68,68,0.1)', color: h.status === 'approved' ? 'var(--accent)' : '#ef4444', border: `1px solid ${h.status === 'approved' ? 'rgba(2,65,107,0.35)' : 'rgba(239,68,68,0.25)'}` }}>{h.status}</span>
                        </div>
                      ))}
                      <LoadMoreButton onClick={loadMoreReviewedHours} loading={reviewedHoursLoading} hasMore={reviewedHoursHasMore} label={`Load ${HOURS_PAGE} more`} />
                    </div>
                  )}
                  {reviewedHours.length === 0 && !reviewedHoursLoading && <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginTop: '0.75rem' }}>Click "Load history" to view past reviews.</p>}
                </div>
              </>
            )}
          </div>
        )}

        {/* ── AUDIT TAB ─────────────────────────────────────────────────────── */}
        {tab === 'audit' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={card}><p style={{ fontSize: '0.9rem', color: 'var(--muted)', lineHeight: 1.5, maxWidth: '600px' }}>Tracks administrative actions for the last 2 weeks. Use filters to narrow results.</p></div>
            <div style={card}>
              <h2 style={{ fontWeight: 600, marginBottom: '1.25rem' }}>Filters</h2>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                <div><label style={labelStyle}>Admin</label><select value={auditFilterAdmin} onChange={e => setAuditFilterAdmin(e.target.value)} style={inputStyle}><option value="">All admins</option>{adminList.map(a => <option key={a.id} value={a.id}>{a.full_name}</option>)}</select></div>
                <div><label style={labelStyle}>Action type</label><select value={auditFilterAction} onChange={e => setAuditFilterAction(e.target.value)} style={inputStyle}><option value="">All actions</option>{Object.entries(ACTION_LABELS).map(([value, label]) => (<option key={value} value={value}>{label}</option>))}</select></div>
                <div><label style={labelStyle}>From date</label><input type="date" value={auditFilterFrom} onChange={e => setAuditFilterFrom(e.target.value)} style={inputStyle} /></div>
                <div><label style={labelStyle}>To date</label><input type="date" value={auditFilterTo} onChange={e => setAuditFilterTo(e.target.value)} style={inputStyle} /></div>
              </div>
              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '1rem' }}>
                <button onClick={loadAuditFirstPage} disabled={auditLoading} style={{ padding: '0.75rem 1.5rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: auditLoading ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{auditLoading ? 'Loading...' : 'Apply Filters'}</button>
                <button onClick={() => { setAuditFilterAdmin(''); setAuditFilterAction(''); setAuditFilterFrom(''); setAuditFilterTo(''); setTimeout(loadAuditFirstPage, 50) }} style={{ padding: '0.75rem 1rem', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', borderRadius: '8px', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>Reset</button>
              </div>
            </div>
            <div style={card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
                <h2 style={{ fontWeight: 600 }}>Activity Log{auditLogs.length > 0 && <span style={{ marginLeft: '0.5rem', color: 'var(--muted)', fontWeight: 400, fontSize: '0.85rem' }}>— {auditLogs.length} loaded</span>}</h2>
                <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>Last 2 weeks · {AUDIT_PAGE}/page</span>
              </div>
              {auditLoading ? <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>Loading...</p> : auditLogs.length === 0 ? <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>No activity found for the selected filters.</p> : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {auditLogs.map(log => {
                    const color = ACTION_COLORS[log.action] || '#94a3b8'
                    const label = ACTION_LABELS[log.action] || log.action
                    return (
                      <div key={log.id} style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem', padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                        <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: color, flexShrink: 0, marginTop: '0.35rem' }} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.4rem' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                              <span style={{ fontSize: '0.75rem', padding: '0.15rem 0.5rem', borderRadius: '100px', fontWeight: 600, background: color + '18', color, border: `1px solid ${color}44` }}>{label}</span>
                              {log.target_name && <span style={{ fontWeight: 500, fontSize: '0.9rem' }}>{log.target_name}</span>}
                            </div>
                            <span style={{ color: 'var(--muted)', fontSize: '0.78rem', fontFamily: 'DM Mono, monospace', whiteSpace: 'nowrap' }}>{formatDateTime(log.created_at)}</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.25rem', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>by {log.admin?.full_name || 'Admin'}</span>
                            {log.details && (<><span style={{ color: 'var(--border)' }}>·</span><span style={{ fontSize: '0.8rem', color: 'var(--muted)', fontStyle: 'italic' }}>{log.details}</span></>)}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                  <LoadMoreButton onClick={loadMoreAudit} loading={auditLoadingMore} hasMore={auditHasMore} label={`Load ${AUDIT_PAGE} more`} />
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── CREATE TAB ────────────────────────────────────────────────────── */}
        {tab === 'create' && (
          <div style={card}>
            <h2 style={{ fontWeight: 600, marginBottom: '1.25rem' }}>Create Volunteer Account</h2>
            <form onSubmit={handleCreateVolunteer} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                <div><label style={labelStyle}>Full Name</label><input value={newName} onChange={e => setNewName(e.target.value)} required placeholder="Jane Smith" style={inputStyle} /></div>
                <div><label style={labelStyle}>Email</label><input type="email" value={newEmail} onChange={e => setNewEmail(e.target.value)} required placeholder="jane@example.com" style={inputStyle} /></div>
                <div><label style={labelStyle}>Temporary Password</label><input type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)} required placeholder="Min 6 characters" style={inputStyle} /></div>
                <div><label style={labelStyle}>Phone</label><input value={newPhone} onChange={e => setNewPhone(e.target.value)} placeholder="xxx-xxx-xxxx" style={inputStyle} /></div>
                <div><label style={labelStyle}>Affiliation</label><select value={newAffiliation} onChange={e => setNewAffiliation(e.target.value)} style={inputStyle}><option value="">— Select —</option><option value="missionary">Missionary</option><option value="student">Student</option><option value="intern">Intern</option><option value="volunteer">Volunteer</option><option value="provider">Clinical Care Volunteer</option></select></div>
                <div><label style={labelStyle}>Credentials / Skills</label><input type="text" value={newCredentials} onChange={e => setNewCredentials(e.target.value)} placeholder="e.g. EMT, Phlebotomy" style={inputStyle} /></div>
                <div style={{ gridColumn: '1 / -1' }}><label style={labelStyle}>Languages Spoken</label><input value={newLanguages} onChange={e => setNewLanguages(e.target.value)} placeholder="e.g. Spanish, Mandarin" style={inputStyle} /></div>
                <div><label style={labelStyle}>Default Position</label><select value={newDefaultRole} onChange={e => setNewDefaultRole(e.target.value)} style={inputStyle}><option value="">— None —</option>{ROLES.map(r => <option key={r} value={r}>{r}</option>)}</select></div>
                <div>
                  <label style={labelStyle}>End Date <span style={{ textTransform: 'none', color: 'var(--muted)', fontSize: '0.72rem' }}>(optional — auto-deactivates on this date)</span></label>
                  <input type="date" value={newEndDate} onChange={e => setNewEndDate(e.target.value)} style={inputStyle} />
                </div>
                {newAffiliation === 'missionary' && (<><div><label style={labelStyle}>SMA Name <span style={{ color: 'var(--danger)' }}>*</span></label><input value={newSmaName} onChange={e => setNewSmaName(e.target.value)} placeholder="SMA full name" style={inputStyle} required /></div><div><label style={labelStyle}>SMA Contact <span style={{ color: 'var(--danger)' }}>*</span></label><input value={newSmaContact} onChange={e => setNewSmaContact(e.target.value)} placeholder="Phone or email" style={inputStyle} required /></div></>)}
                {newAffiliation === 'student' && (<><div style={{ gridColumn: '1 / -1' }}><label style={labelStyle}>School</label><select value={newSchool} onChange={e => setNewSchool(e.target.value)} style={inputStyle}><option value="">— Select school —</option>{SCHOOLS.map(s => <option key={s} value={s}>{s}</option>)}</select></div><div style={{ gridColumn: '1 / -1' }}><label style={labelStyle}>Major</label><select value={newMajor} onChange={e => setNewMajor(e.target.value)} style={inputStyle}><option value="">— Select major —</option>{MAJORS.map(m => <option key={m} value={m}>{m}</option>)}</select></div></>)}
                {newAffiliation === 'intern' && (<><div><label style={labelStyle}>Advisor Name</label><input value={newAdvisorName} onChange={e => setNewAdvisorName(e.target.value)} placeholder="Advisor full name" style={inputStyle} /></div><div><label style={labelStyle}>Advisor Contact</label><input value={newAdvisorContact} onChange={e => setNewAdvisorContact(e.target.value)} placeholder="Phone or email" style={inputStyle} /></div><div><label style={labelStyle}>School</label><input value={newInternSchool} onChange={e => setNewInternSchool(e.target.value)} placeholder="University or institution" style={inputStyle} /></div><div><label style={labelStyle}>Dept / Company</label><input value={newInternDepartment} onChange={e => setNewInternDepartment(e.target.value)} placeholder="Department or company" style={inputStyle} /></div></>)}
                {newAffiliation === 'provider' && (
                  <div style={{ gridColumn: '1 / -1', padding: '1rem 1.25rem', borderRadius: '10px', border: '1px solid rgba(125,211,252,0.4)', background: 'rgba(125,211,252,0.04)' }}>
                    <p style={{ fontSize: '0.78rem', fontWeight: 600, color: '#7dd3fc', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: '0.85rem' }}>Credential Expiration Dates</p>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: '0.75rem' }}>
                      {PROVIDER_CRED_FIELDS.map(f => (
                        <CredentialInput key={f.key} fieldKey={f.key} label={f.label} value={newProviderCreds[f.key]} onChange={val => setNewProviderCreds(prev => ({ ...prev, [f.key]: val }))} allowNA={f.key === 'dea_exp' || f.key === 'bls_exp'} inputStyle={inputStyle} labelStyle={labelStyle} />
                      ))}
                    </div>
                  </div>
                )}
              </div>
              <button type="submit" disabled={creating} style={{ padding: '0.85rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: creating ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{creating ? 'Creating...' : 'Create Account'}</button>
            </form>
          </div>
        )}

        {tab === 'providers' && <Providers supabase={supabase} />}
        {tab === 'data'      && <DataDashboard supabase={supabase} />}
        {tab === 'training'  && <WeeklyTraining supabase={supabase} profile={profile} />}
        {tab === 'newsletter' && canSeeNewsletter && <Newsletter supabase={supabase} profile={profile} />}
        {tab === 'languages' && canSeeLanguageCoverage && (
          <LanguageCoverage volunteers={volunteers} schedule={schedule} />
        )}
        {/*
        {tab === 'lunch'     && <LunchScheduler supabase={supabase} profile={profile} />}
        */}
        {tab === 'tasks' && hasTasksTab && (
          <AdminTasks currentUserId={profile.id} />
        )}

        {/* Mobile sidebar — holds the tabs (as pills would show on desktop), plus
            Volunteer View / Sign out, which move here from the header on mobile. */}
        <AdminSidebar
          open={isMobile && sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          navItems={tabItems}
          activeTab={tab}
          onSelectTab={switchTab}
          onSwitchView={() => window.location.href = '/volunteer'}
          onSignOut={async () => { await supabase.auth.signOut(); window.location.href = '/' }}
          messagesBadge={messagesBadge}
        />

        {/* Toast */}
        {toast && (
          <div style={{ position: 'fixed', bottom: '1.5rem', left: '50%', transform: 'translateX(-50%)', background: toast.type === 'success' ? 'var(--accent)' : 'var(--danger)', color: '#fff', padding: '0.75rem 1.5rem', borderRadius: '100px', fontWeight: 500, fontSize: '0.9rem', boxShadow: '0 4px 20px rgba(0,0,0,0.3)', zIndex: 100 }}>
            {toast.text}
          </div>
        )}

        {/* Lightbox */}
        {lightboxUrl && (
          <div onClick={() => setLightboxUrl(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '1.5rem', cursor: 'zoom-out' }}>
            <img src={lightboxUrl} alt="Full size" style={{ maxWidth: '100%', maxHeight: '90vh', borderRadius: '10px', objectFit: 'contain', boxShadow: '0 8px 40px rgba(0,0,0,0.5)' }} onClick={e => e.stopPropagation()} />
            <button onClick={() => setLightboxUrl(null)} style={{ position: 'fixed', top: '1rem', right: '1rem', background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '50%', color: '#fff', width: '36px', height: '36px', cursor: 'pointer', fontSize: '1rem', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>✕</button>
          </div>
        )}

      </div>

      <footer
        style={{
          marginTop: '3rem',
          padding: '1.5rem',
          textAlign: 'center',
          borderTop: '1px solid var(--border)'
        }}
      >
      </footer>

    </div>
  )
}
