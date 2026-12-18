'use client'

import { useState, useEffect, useRef, useCallback, lazy, Suspense, Component } from 'react'
import JSZip from 'jszip'
import { supabase } from '../../lib/supabase'
import { DAYS, SHIFTS, ROLES, MAX_FILE_SIZE, SCHOOLS, MAJORS, AFFILIATION_OPTIONS, TASK_TEAMS, ROLE_SUGGESTIONS, getRoleCapacity } from '../../lib/constants'
import { ONBOARDING_DOCS, ONBOARDING_UPLOAD_DOCS, ONBOARDING_FORM_DOCS, getRequiredDocKeys, hasSavedOnboardingPrefs, isDocNotNeeded, isDocOptional } from '../../lib/onboardingDocs'
import { formatDate, formatTime, asUTC } from '../../lib/timeUtils'
import { getInboxMessages, parseGroupMemberIds, countUnreadThreads, getDirectThreads } from '../../lib/messageUtils'
import { squareImage } from '../../lib/imageUtils'
import { createUnreadBadgeLoader, fetchMessageRows, fetchReadIds, loadProfiles } from '../../lib/messageSync'
import { MessageCard } from '../../components/MessageCard'
import { subscribeToPush, unsubscribeFromPush } from '../../lib/pushNotifications.js'
import { SubmitHoursPanel } from '../../components/SubmitHoursPanel'
import { MessageTab } from '../../components/MessageTab'
import VolunteerTasks from '../../components/VolunteerTasks'
import BiannualSurvey, { isSurveyWeek, isSurveyWeekKey } from '../../components/BiannualSurvey'
import WeeklyTrainingBanner from '../../components/WeeklyTrainingBanner'
import { currentTrainingWeekStart, computeTrainingProgress, TRACKING_START_DATE, TRACKING_START_WEEK } from '../../lib/trainingUtils'
import { useConfirm } from '../../lib/ConfirmDialog'
import VolunteerTrainingView from '../../components/VolunteerTrainingView.jsx'
import Trainees from '../../components/Trainees'
import { isActiveThisWeek } from '../../components/Live'
import { isClinicClosed } from '../../lib/scheduleUtils'

export const dynamic = 'force-dynamic'

const BROADCAST_TYPES = ['everyone', 'role', 'shift']
const MSG_PAGE_SIZE = 10

const PROVIDER_CRED_FIELDS = [
  { key: 'license_exp', label: 'License Expiration' },
  { key: 'bls_exp',     label: 'BLS Expiration' },
  { key: 'dea_exp',     label: 'DEA Expiration' },
  { key: 'tb_exp',      label: 'TB Expiration' },
]

// ── Shared style objects (defined once, not recreated per render) ────────────
const S = {
  card: {
    background: 'var(--surface)',
    border: '1px solid var(--border)',
    borderRadius: '12px',
    padding: '1.5rem',
  },
  input: {
    width: '100%',
    padding: '0.75rem 1rem',
    background: 'var(--bg)',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    color: 'var(--text)',
    fontSize: '0.95rem',
    outline: 'none',
    fontFamily: 'DM Sans, sans-serif',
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

const EMPTY_ONBOARDING_AFFILIATION_FORM = {
  affiliation: '',
  sma_name: '',
  sma_contact: '',
  school: '',
  major: '',
  intern_school: '',
  intern_department: '',
  advisor_name: '',
  advisor_contact: '',
  credentials: '',
  license_exp: '',
  bls_exp: '',
  dea_exp: '',
  ftca_exp: '',
  tb_exp: '',
}

// Builds the volunteer's controlled affiliation form from the application row.
// The saved affiliation details win, with the profile's TB date used as the
// same fallback the admin pipeline uses.
function buildOnboardingAffiliationForm(app, profile) {
  let saved = app?.onboard_affil_data
  if (typeof saved === 'string') {
    try { saved = JSON.parse(saved) } catch { saved = {} }
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {}

  const form = {}
  for (const key of Object.keys(EMPTY_ONBOARDING_AFFILIATION_FORM)) {
    const value = saved[key]
    form[key] = value == null ? '' : String(value)
  }

  return {
    ...form,
    affiliation: app?.onboard_affiliation || form.affiliation,
    school: form.school || app?.school || '',
    major: form.major || app?.program || '',
    tb_exp: profile?.tb_exp || form.tb_exp || '',
  }
}

// Same shape the pipeline saves to onboard_affil_data. Default position is
// deliberately excluded — it remains an admin-only setting.
function buildOnboardingAffiliationData(form) {
  return {
    sma_name: form.sma_name || '',
    sma_contact: form.sma_contact || '',
    school: form.school || '',
    major: form.major || '',
    intern_school: form.intern_school || '',
    intern_department: form.intern_department || '',
    advisor_name: form.advisor_name || '',
    advisor_contact: form.advisor_contact || '',
    credentials: form.credentials || '',
    license_exp: form.license_exp || '',
    bls_exp: form.bls_exp || '',
    dea_exp: form.dea_exp || '',
    ftca_exp: form.ftca_exp || '',
    tb_exp: form.tb_exp || '',
  }
}

// Mirrors the pipeline's Step 1 validation.
function isOnboardingAffiliationValid(form) {
  if (!form.affiliation) return false
  if (form.affiliation === 'missionary') {
    return !!(form.sma_name?.trim() && form.sma_contact?.trim())
  }
  if (form.affiliation === 'student') return !!form.school
  if (form.affiliation === 'intern') {
    return !!(form.intern_school && form.intern_department && form.advisor_name && form.advisor_contact)
  }
  return true
}

// ── Onboarding checklist document storage ────────────────────────────────────
// Each checklist item stores ONE path (item.urlKey) pointing at a .zip that
// acts as that item's "folder" of files — the same scheme the admin pipeline
// uses. Who uploaded each file is stamped in the zip entry's comment
// ('admin' | 'volunteer'); entries with no stamp (older uploads) fall back to
// the item's volunteer_uploads flag. A stored file that isn't a zip is
// treated as a single file.
const FILE_MIME_TYPES = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }

function mimeForFileName(name) {
  const ext = String(name).split('.').pop().toLowerCase()
  return FILE_MIME_TYPES[ext] || 'application/octet-stream'
}

// "scan.pdf" -> "scan (2).pdf" when a file with that name is already on the item.
function uniqueFileName(name, taken) {
  if (!taken.has(name)) return name
  const dot  = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext  = dot > 0 ? name.slice(dot) : ''
  let n = 2
  while (taken.has(`${base} (${n})${ext}`)) n++
  return `${base} (${n})${ext}`
}

// supabase-js can report a failed storage download as the literal string "{}"
// (it JSON-stringifies the Response it never read). Pull the real status/body
// out of the wrapped response so the UI can say why it failed.
async function describeStorageError(e, fallback = 'unknown error') {
  const res = e && e.originalError
  if (res && typeof res.status === 'number') {
    let body = ''
    try { body = String(await res.text()).trim() } catch {}
    const status = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
    return body ? `${status} — ${body.slice(0, 200)}` : status
  }
  return (e && e.message) || fallback
}

// The bytes stored at `path`. download() only works when the session can
// SELECT the object, so when that's denied fall back to a signed URL plus a
// fetch.
async function fetchStoredBlob(supabase, bucket, path) {
  const { data, error } = await supabase.storage.from(bucket).download(path)
  if (data) return data

  const { data: signed, error: signError } = await supabase.storage.from(bucket).createSignedUrl(path, 300)
  if (signed?.signedUrl) {
    const res = await fetch(signed.signedUrl)
    if (res.ok) return res.blob()
    throw new Error(`Could not fetch the file (HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''})`)
  }
  throw new Error(await describeStorageError(error || signError))
}

// Lists the files stored at `path`: [{ name, source, data? }]. `data` (a Blob)
// is only filled in when withData is true — needed when the zip is rebuilt.
async function readStoredFiles(supabase, bucket, path, volunteerFlagged, withData = false) {
  const blob = await fetchStoredBlob(supabase, bucket, path)
  const fallback = volunteerFlagged ? 'volunteer' : 'admin'

  if (!/\.zip$/i.test(path)) {
    return [{ name: path.split('/').pop() || 'file', source: fallback, data: withData ? blob : undefined }]
  }

  const zip   = await JSZip.loadAsync(blob)
  const files = []
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue
    files.push({
      name:   entry.name,
      source: entry.comment === 'admin' || entry.comment === 'volunteer' ? entry.comment : fallback,
      data:   withData ? await entry.async('blob') : undefined,
    })
  }
  return files
}

// Pulls one file out of the stored document (for opening it in a tab).
async function extractStoredFile(supabase, bucket, path, fileName) {
  const blob = await fetchStoredBlob(supabase, bucket, path)
  if (!/\.zip$/i.test(path)) return blob
  const zip   = await JSZip.loadAsync(blob)
  const entry = zip.file(fileName)
  if (!entry) throw new Error('File not found in archive')
  return entry.async('blob')
}

// Zips `files` ([{ name, data, source }]) and uploads them to a new path.
async function writeChecklistZip(supabase, bucket, applicantId, itemKey, files) {
  const zip = new JSZip()
  for (const f of files) zip.file(f.name, f.data, { comment: f.source })
  const zipBlob = await zip.generateAsync({ type: 'blob' })
  const path    = `${applicantId}/${itemKey}-${Date.now()}.zip`
  const { error } = await supabase.storage
    .from(bucket)
    .upload(path, zipBlob, { contentType: 'application/zip', upsert: true })
  if (error) throw error
  return path
}

// Deletes stored files that a save just replaced or cleared. `paths` are the
// candidates (the path the database reported it replaced, plus the path this
// page last read); `keepPath` is the file now referenced and is never deleted.
// Best-effort: a failure only warns, so cleanup can never undo a save.
async function removeReplacedFiles(supabase, bucket, label, paths, keepPath) {
  const stale = [...new Set((paths || []).filter(p => p && p !== keepPath))]
  if (stale.length === 0) return
  const { error } = await supabase.storage.from(bucket).remove(stale)
  if (error) console.warn(`Could not delete old ${label} file:`, error)
}

// ── Credential helpers (pure, no state) ─────────────────────────────────────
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

// ── Sub-components ───────────────────────────────────────────────────────────

function CredentialInput({ fieldKey, label, value, onChange, allowNA = false }) {
  const mode = value === 'N/A' ? 'na' : value === 'expired' ? 'expired' : 'date'
  return (
    <div>
      <label style={S.label}>{label}</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
        <select
          value={mode}
          onChange={e => {
            const m = e.target.value
            if (m === 'na') onChange('N/A')
            else if (m === 'expired') onChange('expired')
            else onChange('')
          }}
          style={{ ...S.input, fontSize: '0.85rem', padding: '0.5rem 0.75rem' }}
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
            style={{ ...S.input, fontSize: '0.85rem', padding: '0.5rem 0.75rem' }}
          />
        )}
      </div>
    </div>
  )
}

// Extra affiliation fields from the pipeline's onboarding Step 1: missionary
// assignment, academic info, internship details, or provider credentials.
function AffiliationExtras({ form, setForm }) {
  const update = (key, value) => setForm(prev => ({ ...prev, [key]: value }))
  const sectionStyle = {
    padding: '1rem',
    background: 'var(--surface)',
    borderRadius: '10px',
    border: '1px solid var(--border)',
  }

  if (form.affiliation === 'missionary') {
    return (
      <div style={sectionStyle}>
        <p style={{ ...S.label, marginBottom: '0.75rem' }}>SMA Contact Information</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
          <div>
            <label style={S.label}>SMA Name <span style={{ color: 'var(--danger)' }}>*</span></label>
            <input value={form.sma_name} onChange={e => update('sma_name', e.target.value)} placeholder="Full name" style={S.input} required />
          </div>
          <div>
            <label style={S.label}>SMA Contact <span style={{ color: 'var(--danger)' }}>*</span></label>
            <input value={form.sma_contact} onChange={e => update('sma_contact', e.target.value)} placeholder="Phone or email" style={S.input} required />
          </div>
        </div>
      </div>
    )
  }

  if (form.affiliation === 'student') {
    return (
      <div style={sectionStyle}>
        <p style={{ ...S.label, marginBottom: '0.75rem' }}>Academic Information</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
          <div>
            <label style={S.label}>School <span style={{ color: 'var(--danger)' }}>*</span></label>
            <select value={form.school} onChange={e => update('school', e.target.value)} style={S.input}>
              <option value="">— Select school —</option>
              {SCHOOLS.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div>
            <label style={S.label}>Major <span style={{ color: 'var(--danger)' }}>*</span></label>
            <select value={form.major} onChange={e => update('major', e.target.value)} style={S.input}>
              <option value="">— Select major —</option>
              {MAJORS.map(m => <option key={m} value={m}>{m}</option>)}
            </select>
          </div>
        </div>
      </div>
    )
  }

  if (form.affiliation === 'intern') {
    return (
      <div style={sectionStyle}>
        <p style={{ ...S.label, marginBottom: '0.75rem' }}>Internship Details</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
          <div>
            <label style={S.label}>School <span style={{ color: 'var(--danger)' }}>*</span></label>
            <input value={form.intern_school} onChange={e => update('intern_school', e.target.value)} style={S.input} />
          </div>
          <div>
            <label style={S.label}>Department <span style={{ color: 'var(--danger)' }}>*</span></label>
            <input value={form.intern_department} onChange={e => update('intern_department', e.target.value)} style={S.input} />
          </div>
          <div>
            <label style={S.label}>Advisor Name <span style={{ color: 'var(--danger)' }}>*</span></label>
            <input value={form.advisor_name} onChange={e => update('advisor_name', e.target.value)} style={S.input} />
          </div>
          <div>
            <label style={S.label}>Advisor Contact <span style={{ color: 'var(--danger)' }}>*</span></label>
            <input value={form.advisor_contact} onChange={e => update('advisor_contact', e.target.value)} style={S.input} />
          </div>
        </div>
      </div>
    )
  }

  if (form.affiliation === 'provider') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        <div style={sectionStyle}>
          <p style={{ ...S.label, marginBottom: '0.75rem' }}>
            Credentials / Licensure <span style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 400 }}>(optional)</span>
          </p>
          <input value={form.credentials} onChange={e => update('credentials', e.target.value)} placeholder="e.g. MD, NP, RN, PA" style={S.input} />
        </div>
        <div style={sectionStyle}>
          <p style={{ ...S.label, marginBottom: '0.85rem' }}>
            Credential Expiration Dates <span style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 400 }}>(optional)</span>
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '0.75rem' }}>
            {PROVIDER_CRED_FIELDS.map(field => (
              <CredentialInput
                key={field.key}
                fieldKey={field.key}
                label={field.label}
                value={form[field.key] || ''}
                onChange={value => update(field.key, value)}
                allowNA={!!field.allowNA}
              />
            ))}
          </div>
        </div>
      </div>
    )
  }

  return null
}

function ProviderCredCard({ vol }) {
  const fields = PROVIDER_CRED_FIELDS.map(f => ({
    ...f,
    value: vol[f.key] || null,
    status: credentialStatus(vol[f.key]),
  }))
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: '0.6rem' }}>
      {fields.map(f => {
        const { status } = f
        const isMissing  = status === 'missing'
        const isExpired  = status === 'expired'
        const isExpiring = status === 'expiring'
        const isNA       = status === 'na'
        const borderColor = (isMissing || isExpired) ? 'rgba(2,65,107,0.45)' : isExpiring ? 'rgba(146,166,185,0.6)' : isNA ? 'rgba(146,166,185,0.35)' : 'rgba(2,65,107,0.3)'
        const bgColor     = (isMissing || isExpired) ? 'rgba(2,65,107,0.08)' : isExpiring ? 'rgba(146,166,185,0.12)' : isNA ? 'rgba(146,166,185,0.06)' : 'rgba(2,65,107,0.05)'
        const textColor   = (isMissing || isExpired) ? '#02416B' : isExpiring ? '#5f7f99' : isNA ? 'var(--muted)' : 'var(--text)'
        return (
          <div key={f.key} style={{ padding: '0.6rem 0.75rem', borderRadius: '8px', border: `1px solid ${borderColor}`, background: bgColor }}>
            <p style={{ fontSize: '0.7rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.25rem' }}>{f.label}</p>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.35rem' }}>
              <p style={{ fontFamily: (isMissing || isNA) ? 'DM Sans, sans-serif' : 'DM Mono, monospace', fontSize: '0.82rem', fontWeight: (isMissing || isNA) ? 400 : 600, color: textColor, fontStyle: (isMissing || isNA) ? 'italic' : 'normal' }}>
                {isMissing ? 'Not set' : formatExpDate(f.value)}
              </p>
              <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#02416b', flexShrink: 0 }}>
                {(isMissing || isExpired) ? '✗' : isExpiring ? '!' : isNA ? '—' : '✓'}
              </span>
            </div>
            {isExpired  && <p style={{ fontSize: '0.65rem', color: '#02416B', fontWeight: 700, marginTop: '0.15rem' }}>EXPIRED</p>}
            {isExpiring && <p style={{ fontSize: '0.65rem', color: '#5f7f99', fontWeight: 700, marginTop: '0.15rem' }}>EXP. SOON</p>}
            {isNA       && <p style={{ fontSize: '0.65rem', color: 'var(--muted)', fontWeight: 600, marginTop: '0.15rem' }}>NOT APPLICABLE</p>}
          </div>
        )
      })}
    </div>
  )
}

function ViewCountBadge({ message, broadcastReadCounts }) {
  if (!BROADCAST_TYPES.includes(message?.recipient_type)) return null
  const count = broadcastReadCounts[message.id] ?? null
  return (
    <span
      title={count === null ? 'Loading views…' : `${count} ${count === 1 ? 'person has' : 'people have'} read this`}
      style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.72rem', fontWeight: 500, color: 'var(--muted)', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '100px', padding: '0.15rem 0.55rem', marginTop: '0.35rem', fontFamily: 'DM Mono, monospace', letterSpacing: '0.01em', userSelect: 'none', whiteSpace: 'nowrap', flexShrink: 0 }}
    >
      <svg width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7 }}>
        <path d="M1 10s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z" />
        <circle cx="10" cy="10" r="2.5" />
      </svg>
      {count === null ? '…' : count}
    </span>
  )
}

function MobileSidebar({ open, onClose, navItems, activeTab, onSelectTab, switchViewItems = [], onSignOut }) {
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
          {switchViewItems.map(({ key, label, onClick }) => (
            <button
              key={key}
              onClick={() => handleItemClick(onClick)}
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
              {label}
            </button>
          ))}

          {navItems.map(({ key, label, badge }) => (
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
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.5rem',
              }}
            >
              {label}
              {badge > 0 && (
                <span style={{
                  background: '#ef4444', color: '#fff', borderRadius: '50%',
                  width: '20px', height: '20px', fontSize: '0.7rem', fontWeight: 700,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  flexShrink: 0, lineHeight: 1,
                }}>
                  {badge > 9 ? '9+' : badge}
                </span>
              )}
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

function BottomNav({ activeTab, onSelectTab, unreadCount }) {
  const items = [
    {
      key: 'clock',
      label: 'Home',
      icon: (active) => (
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke={active ? 'var(--accent)' : 'var(--muted)'} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 11.5 12 4l9 7.5" />
          <path d="M5.5 10v9a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-9" />
        </svg>
      ),
    },
    {
      key: 'messages',
      label: 'Messages',
      icon: (active) => (
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke={active ? 'var(--accent)' : 'var(--muted)'} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 5.5h16v11H8l-4 3.5v-3.5h0V5.5z" />
        </svg>
      ),
    },
    {
      key: 'schedule',
      label: 'Schedule',
      icon: (active) => (
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke={active ? 'var(--accent)' : 'var(--muted)'} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <rect x="4" y="5.5" width="16" height="14" rx="1.5" />
          <path d="M4 9.5h16" />
          <path d="M8 3.5v3M16 3.5v3" />
        </svg>
      ),
    },
  ]

  return (
    <div
      style={{
        position: 'fixed',
        bottom: 0,
        left: 0,
        right: 0,
        background: 'var(--surface)',
        borderTop: '1px solid var(--border)',
        display: 'flex',
        justifyContent: 'space-around',
        alignItems: 'center',
        padding: '1rem 0 calc(1rem + env(safe-area-inset-bottom, 0px))',
        zIndex: 900,
        // Forces the nav onto its own stable compositor layer so iOS Safari
        // doesn't glitch-reposition it (float to mid-screen, then drift back
        // down) while the address bar collapses/expands during scroll.
        transform: 'translateZ(0)',
        WebkitTransform: 'translateZ(0)',
        willChange: 'transform',
      }}
    >
      {items.map(({ key, label, icon }) => {
        const active = activeTab === key
        return (
          <button
            key={key}
            onClick={() => onSelectTab(key)}
            aria-label={label}
            style={{
              position: 'relative',
              background: 'none',
              border: 'none',
              padding: '0.4rem 1.5rem',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {icon(active)}
            {key === 'messages' && unreadCount > 0 && (
              <span style={{
                position: 'absolute', top: '0.1rem', right: '1rem',
                background: '#ef4444', color: '#fff', borderRadius: '50%',
                width: '15px', height: '15px', fontSize: '0.62rem', fontWeight: 700,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                lineHeight: 1, border: '2px solid var(--surface)',
              }}>
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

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

function DesktopHeader({ activeTab, onSelectTab, otherItems, otherOpen, onToggleOther, onCloseOther, switchViewItems = [], onSignOut, unreadCount }) {
  const mainTabs = [
    { key: 'clock', label: 'Home' },
    { key: 'schedule', label: 'Schedule' },
    { key: 'messages', label: 'Messages', badge: unreadCount },
  ]
  const otherActive = otherItems.some(i => i.key === activeTab)

  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '2rem', padding: '0.5rem 0' }}>
      <img src="/logos/logo2-96.webp" alt="Logo" style={{ width: '42px', height: '42px', objectFit: 'contain' }} />

      <nav style={{ display: 'flex', alignItems: 'center', gap: '2.25rem' }}>
        {mainTabs.map(t => (
          <button
            key={t.key}
            onClick={() => onSelectTab(t.key)}
            style={{
              position: 'relative',
              background: 'none',
              border: 'none',
              padding: 0,
              cursor: 'pointer',
              fontFamily: 'DM Sans, sans-serif',
              fontSize: '0.95rem',
              fontWeight: activeTab === t.key ? 600 : 500,
              color: activeTab === t.key ? 'var(--text)' : 'var(--muted)',
            }}
          >
            {t.label}
            {t.badge > 0 && (
              <span style={{
                position: 'absolute', top: '-8px', right: '-14px',
                background: '#ef4444', color: '#fff', borderRadius: '50%',
                width: '16px', height: '16px', fontSize: '0.6rem', fontWeight: 700,
                display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
              }}>
                {t.badge > 9 ? '9+' : t.badge}
              </span>
            )}
          </button>
        ))}

        <div style={{ position: 'relative' }}>
          <button
            onClick={onToggleOther}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              cursor: 'pointer',
              fontFamily: 'DM Sans, sans-serif',
              fontSize: '0.95rem',
              fontWeight: otherActive || otherOpen ? 600 : 500,
              color: otherActive || otherOpen ? 'var(--text)' : 'var(--muted)',
            }}
          >
            Other
          </button>

          {otherOpen && (
            <>
              <div onClick={onCloseOther} style={{ position: 'fixed', inset: 0, zIndex: 1000 }} />
              <div style={{
                position: 'absolute', top: 'calc(100% + 0.9rem)', right: 0,
                background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '10px',
                minWidth: '210px', padding: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.15rem',
                boxShadow: '0 8px 24px rgba(0,0,0,0.15)', zIndex: 1001,
              }}>
                {switchViewItems.map(({ key, label, onClick }) => (
                  <button key={key} onClick={() => { onCloseOther(); onClick() }} style={dropdownItemStyle(false)}>
                    {label}
                  </button>
                ))}

                {otherItems.map(({ key, label, badge }) => (
                  <button
                    key={key}
                    onClick={() => { onCloseOther(); onSelectTab(key) }}
                    style={dropdownItemStyle(activeTab === key)}
                  >
                    <span>{label}</span>
                    {badge > 0 && (
                      <span style={{
                        background: '#ef4444', color: '#fff', borderRadius: '50%',
                        width: '18px', height: '18px', fontSize: '0.65rem', fontWeight: 700,
                        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, lineHeight: 1,
                      }}>
                        {badge > 9 ? '9+' : badge}
                      </span>
                    )}
                  </button>
                ))}

                <button
                  onClick={() => { onCloseOther(); onSignOut() }}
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

// ── Debug error boundary ──────────────────────────────────────────────────
// Wraps the page so that any render error shows up as visible red text +
// a console.error with the full stack, instead of silently leaving a
// blank/gray screen with nothing in the console.
class DebugErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null, info: null }
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  componentDidCatch(error, info) {
    console.error('[VolunteerPage] Render error caught by boundary:', error, info)
    this.setState({ info })
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ minHeight: '100vh', background: '#1a0000', color: '#ff8080', padding: '2rem', fontFamily: 'monospace', fontSize: '0.85rem', whiteSpace: 'pre-wrap', overflow: 'auto' }}>
          <h2 style={{ color: '#ff4d4d', marginBottom: '1rem' }}>Render error caught</h2>
          <p style={{ marginBottom: '1rem' }}>{String(this.state.error?.message || this.state.error)}</p>
          <p style={{ color: '#ffb3b3', fontSize: '0.75rem' }}>{this.state.error?.stack}</p>
          {this.state.info?.componentStack && (
            <>
              <h3 style={{ marginTop: '1.5rem', color: '#ff4d4d' }}>Component stack</h3>
              <p style={{ fontSize: '0.75rem', color: '#ffb3b3' }}>{this.state.info.componentStack}</p>
            </>
          )}
        </div>
      )
    }
    return this.props.children
  }
}

async function getVolunteerFromId(id){
  const {data, error} = await supabase
        .from('profiles')
        .select()
        .eq('id',id)
  if(data.length && !error)
    return data[0];
  return null;
}

function getDayAndWeekDetails(date = new Date()) {
  // 1. Get Day of the Week
  const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const dayName = daysOfWeek[date.getDay()]; // Returns name (e.g., "Wednesday")

  // 2. Calculate Week of the Month
  const currentDayOfMonth = date.getDate();
  const weekOfMonth = Math.ceil(currentDayOfMonth / 7);

  return {
    dayName: dayName,
    dayIndex: date.getDay(),       // 0 = Sunday, 1 = Monday, etc.
    weekOfMonth: weekOfMonth,     // 1st, 2nd, 3rd, 4th, or 5th week
    dayOfMonth: currentDayOfMonth  // Calendar date (1-31)
  };
}


// ── Main component ────────────────────────────────────────────────────────────
function VolunteerPageInner() {
  // ── Core auth/profile state (loaded immediately) ─────────────────────────
   const [user, setUser]       = useState(null)
   const [profile, setProfile] = useState(null)
   const profileRef = useRef(null)
   profileRef.current = profile
   const [loading, setLoading] = useState(true)
   const [tab, setTab]         = useState('clock')
   const [messageId, setMessageId] = useState(null)
   const [profileRoles, setProfileRoles] = useState([])

  // ── Profile picture state ─────────────────────────────────────────────────
  const [avatarUrl, setAvatarUrl] = useState(null)
  const [avatarUploading, setAvatarUploading] = useState(false)
  const [avatarHover, setAvatarHover] = useState(false)
  const avatarInputRef = useRef(null)

  // ── Clock tab state ───────────────────────────────────────────────────────
  const [activeShift, setActiveShift]   = useState(null)
  const [clockLoading, setClockLoading] = useState(false)
  const [lunchAssignment, setLunchAssignment] = useState(null)

  //  ── States for managing trainees ───────────────────────────────────────────────────────
  const [trainingSchedule, setTrainingSchedule] = useState([])
  const [todayTraining, setTodayTraining] = useState([])
  const [trainingMaterialAvailable, setTrainingMaterialAvailable] = useState(false)

  // ── Onboarding document upload state ──────────────────────────────────────
  const [onboardingApp, setOnboardingApp] = useState(null)
  const [onboardingChecklist, setOnboardingChecklist] = useState(null)
  const [onboardingUploadingKey, setOnboardingUploadingKey] = useState(null)
  const [onboardingFiles, setOnboardingFiles] = useState({})                  // { [itemKey]: { path, files: [{ name, source }], loading?, error? } }
  const [onboardingProfilePreview, setOnboardingProfilePreview] = useState(null) // object URL for the uploaded profile picture
  const [onboardingRemovingFile, setOnboardingRemovingFile] = useState(null) // { itemKey, name } | null
  const onboardingFileRefs = useRef({})

  // ── Onboarding affiliation form (volunteer-facing Step 1) ─────────────────
  const [onboardingAffilForm, setOnboardingAffilForm] = useState(EMPTY_ONBOARDING_AFFILIATION_FORM)
  const [onboardingAffilSaving, setOnboardingAffilSaving] = useState(false)

  // ── Onboarding form documents (parking pass / confidentiality agreement) ──
  // These aren't uploads: the volunteer fills out a form and the PDF it
  // generates is saved to their checklist automatically.
  const [onboardingFormModal,  setOnboardingFormModal]  = useState(null)   // { itemKey } | null
  const [onboardingFormSaving, setOnboardingFormSaving] = useState(false)
  const onboardingFormIframeRef = useRef(null)
  const onboardingFormSavingRef = useRef(false)   // guards duplicate posts before state updates

  // ── Schedule tab state (lazy) ─────────────────────────────────────────────
  const [schedule, setSchedule] = useState([])
  const [MyCallouts, setMyCallouts] = useState([])
  const [approvedCovers, setApprovedCovers]     = useState([])

  // ── Callout tab state (lazy) ──────────────────────────────────────────────
  const [calloutDate, setCalloutDate]           = useState('')
  const [calloutShift, setCalloutShift]         = useState('')
  const [calloutReason, setCalloutReason]       = useState('')
  const [calloutRole, setCalloutRole]           = useState('')
  const [calloutMode, setCalloutMode]           = useState('single')
  const [calloutStartDate, setCalloutStartDate] = useState('')
  const [calloutEndDate, setCalloutEndDate]     = useState('')
  const [calloutSubmitting, setCalloutSubmitting] = useState(false)

  const [calloutLoading, setCalloutLoading] = useState(false)
  const [openShifts, setOpenShifts]             = useState([])
  const [myCoverRequests, setMyCoverRequests]   = useState([])

  // Auto size textboxes if browser supports it
  const calloutReasonRef = useRef(null)
  const [calloutFieldSizingSupported] = useState(() =>
    typeof CSS !== 'undefined' && CSS.supports && CSS.supports('field-sizing', 'content')
  )

  useEffect(() => {
    if (tab !== 'callout') return
    const el = calloutReasonRef.current
    if (!el) return

    if (calloutFieldSizingSupported) return
    const computed = window.getComputedStyle(el)
    const lineHeight = parseFloat(computed.lineHeight) || parseFloat(computed.fontSize) * 1.2 || 20
    const paddingTop = parseFloat(computed.paddingTop) || 0
    const paddingBottom = parseFloat(computed.paddingBottom) || 0
    const minHeight = lineHeight * 3 + paddingTop + paddingBottom
    el.style.height = 'auto'
    const contentHeight = el.scrollHeight
    el.style.height = Math.max(contentHeight, minHeight) + 'px'
  }, [tab, calloutFieldSizingSupported])
  const [requestingCoverId, setRequestingCoverId] = useState(null)

  const [unreadCount, setUnreadCount] = useState(0)

  // ── Account tab state (lazy) ──────────────────────────────────────────────
  const [accountSummary, setAccountSummary]     = useState({ totalHours: 0, completedShifts: 0 })
  const [shifts, setShifts]                     = useState([])
  const [showShiftHistory, setShowShiftHistory] = useState(false)
  const [newPassword, setNewPassword]           = useState('')
  const [confirmPassword, setConfirmPassword]   = useState('')
  const [changingPassword, setChangingPassword] = useState(false)
  const [pushEnabled, setPushEnabled]           = useState(false)
  const [pushLoading, setPushLoading]           = useState(false)

  // ── Notification opt-in banner (mobile only) ──────────────────────────────
  const [showNotifBanner, setShowNotifBanner]   = useState(false)
  const [notifBannerLoading, setNotifBannerLoading] = useState(false)
  const [editingCreds, setEditingCreds]         = useState(false)
  const [credForm, setCredForm]                 = useState({})
  const [savingCreds, setSavingCreds]           = useState(false)
  const [tbExpDraft, setTbExpDraft]             = useState('')

  // ── UI state ──────────────────────────────────────────────────────────────
  const [toast, setToast]         = useState(null)
  const [lightboxUrl, setLightboxUrl] = useState(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [otherMenuOpen, setOtherMenuOpen] = useState(false)

  // ── Survey state ──────────────────────────────────────────────────────────
  const [surveyOpen]      = useState(() => isSurveyWeek())
  const [surveySubmitted, setSurveySubmitted] = useState(false)

  // ── Weekly training state ─────────────────────────────────────────────────
  const [trainingWeekStart]      = useState(() => currentTrainingWeekStart())
  const [trainingAvailable, setTrainingAvailable]     = useState(false)
  const [trainingAcknowledged, setTrainingAcknowledged] = useState(false)
  // Proportion of required weekly trainings this volunteer has completed.
  // Same formula as the Office Manager completion report (see trainingUtils).
  const [trainingProgress, setTrainingProgress] = useState(null) // { required, completed, percent }

  // ── Home (clock tab) state ────────────────────────────────────────────────
  const [scheduleLoaded, setScheduleLoaded] = useState(false)
  // Which inbox filter the Messages tab opens with. The Direct Messages card
  // on the home page sets this to 'direct'; every other route uses 'all'.
  const [messagesFilter, setMessagesFilter] = useState('all')
  const [homeDirect, setHomeDirect] = useState({ threads: [], names: {} })

  // ── Confirmation modal hook ─────────────────────────────────────────────
    const confirmAction = useConfirm()

  // Check If the person is training anyone
  useEffect(() => {
    // Only pull when the user switches to a tab that needs it
    if (tab !== 'schedule' && tab !== 'clock' && tab !== 'trainees') return;
    if (!profile || !profile.id) return;
    (async () => {
      const {data, error} = await supabase
            .from('schedule')
            .select('id,volunteer_id,day_of_week,shift_time,role,week_pattern,being_trained_by')
            .eq('being_trained_by', profile.id)
      if(error){
        showToast('error fetching trainee schedule: ' + error.message, 'error')
        return;
      }
      const dateinfo = getDayAndWeekDetails();
      for(const trainAssignment of data){
        const volTrainee = await getVolunteerFromId(trainAssignment.volunteer_id);
        if(!volTrainee) continue
        trainAssignment.trainee = volTrainee;
      }
      const trainingInfo = data.filter(row => (row.day_of_week == dateinfo.dayName.toLowerCase() && (row.week_pattern == 'every'
                                                                                                     || (row.week_pattern == 'even' && dateinfo.weekOfMonth % 2 == 0)
                                                                                                     || (row.week_pattern == 'odd' && dateInfo.weekOfMonth % 2 == 1))))
      setTrainingSchedule(data)
      setTodayTraining(trainingInfo.filter(r => r.trainee))
    })()
  }, [user, profile, tab])

  // Check Supabase for this week's training and whether this volunteer has
  // already acknowledged it, so the banner/badge stay correct on refresh.
  useEffect(() => {
    if (!user) return
    let cancelled = false
    async function checkTraining() {
      if (isSurveyWeekKey(trainingWeekStart)) { setTrainingAvailable(false); return }
      const { data: trainingRow } = await supabase
        .from('weekly_trainings')
        .select('id')
        .eq('week_start', trainingWeekStart)
        .maybeSingle()
      if (cancelled) return
      if (!trainingRow) { setTrainingAvailable(false); return }
      // Weekly training is not offered during the survey week, even if an
      // admin already saved content for it.
      if (isSurveyWeekKey(trainingWeekStart)) { setTrainingAvailable(false); return }
      setTrainingAvailable(true)
      const { data: ack } = await supabase
        .from('weekly_training_acknowledgments')
        .select('id')
        .eq('user_id', user.id)
        .eq('week_start', trainingWeekStart)
        .maybeSingle()
      if (!cancelled && ack) setTrainingAcknowledged(true)
    }
    checkTraining()
    return () => { cancelled = true }
  }, [user, trainingWeekStart])

  // Fetching the roles of the user
  useEffect(() => {
    if(!profile || !profile.id) return;
    (async () => {
      const {data, error} = await supabase
            .from('person_role_qualifications')
            .select('')
            .eq('person_id', profile.id);
      if(error){
        showToast('error fetching volunteer roles: ' + error.message, 'error')
        return
      }
      setProfileRoles(data)
      setTrainingMaterialAvailable(data.some(row => row.qualification == 'Trainer' || row.qualification == 'Trainee'));
    })()
  },[profile])

  // Load a short-lived signed URL for the volunteer's profile picture.
  useEffect(() => {
    let cancelled = false
    const path = profile?.avatar_url
    if (!path) { setAvatarUrl(null); return }
    supabase.storage.from('avatars').createSignedUrl(path, 3600).then(({ data }) => {
      if (!cancelled) setAvatarUrl(data?.signedUrl || null)
    })
    return () => { cancelled = true }
  }, [profile?.avatar_url])

  // Completed / required weekly trainings for the home page. A "required"
  // week is any training week (Mon–Sun) with a non-excused attendance record;
  // survey weeks never count. Mirrors WeeklyTrainingCompletion exactly.
  const loadTrainingProgress = useCallback(async () => {
    if (!user) return
    const [{ data: att, error: attErr }, { data: acks, error: ackErr }] = await Promise.all([
      supabase
        .from('attendance_records')
        .select('shift_date')
        .eq('volunteer_id', user.id)
        .is('excuse_reason', null)
        .gte('shift_date', TRACKING_START_DATE),
      supabase
        .from('weekly_training_acknowledgments')
        .select('week_start')
        .eq('user_id', user.id)
        .gte('week_start', TRACKING_START_WEEK),
    ])
    if (attErr || ackErr) { console.error('Training progress load failed', attErr || ackErr); return }
    setTrainingProgress(computeTrainingProgress(att, acks, isSurveyWeekKey))
  }, [user])

  useEffect(() => { loadTrainingProgress() }, [loadTrainingProgress])

  // Direct-message preview for the home page. Re-runs whenever the volunteer
  // lands back on Home or the unread badge changes (new message / read).
  useEffect(() => {
    if (tab !== 'clock' || !user) return
    let cancelled = false
    ;(async () => {
      const { rows } = await fetchMessageRows(supabase, user.id)
      if (cancelled || !rows) return
      const [reads, people] = await Promise.all([
        fetchReadIds(supabase, user.id, rows.map(m => m.id)),
        loadProfiles(supabase),
      ])
      if (cancelled || !reads) return
      const names = {}
      ;(people || []).forEach(u => { names[u.id] = u.full_name })
      setHomeDirect({ threads: getDirectThreads(rows, reads, user), names })
    })()
    return () => { cancelled = true }
  }, [tab, user?.id, unreadCount])

  // Note: the survey is now fully anonymous — no user_id is ever recorded,
  // so there is no way (and no need) to check the backend for a prior
  // submission. `surveySubmitted` is purely local, in-session UI state that
  // resets on refresh; it only affects the tab badge, never the banner
  // (see below), and the survey tab/banner never disappear once completed.

  // ── Tab fetch dedup guard ─────────────────────────────────────────────────
  // Tracks which tabs have already had their data fetched so we never
  // re-fetch on every re-render or tab revisit.
  const fetchedTabs = useRef(new Set())

  const [isMobile, setIsMobile] = useState(true)
  useEffect(() => {
    // Primary signal: device-based detection via the user-agent string.
    // Secondary signal: a narrow viewport (<428px) also counts as mobile,
    // so a desktop browser window can't get stuck rendering the mobile
    // layout at a wide width, but a squeezed-down window still gets it.
    const ua = navigator.userAgent || navigator.vendor || ''
    const isMobileUA = /android|iphone|ipad|ipod|iemobile|blackberry|opera mini|mobile/i.test(ua)
    const check = () => {
      const isNarrow = window.innerWidth < 428
      const next = isMobileUA || isNarrow
      setIsMobile(prev => {
        if (prev !== next) {
          return next
        }
        return prev
      })
    }
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [])


    // Unread message badge to make it clearer when you have unread messages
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

  // Decide whether to show the "enable notifications" banner. It shows only
  // on mobile, only once the user is logged in, and it hides itself once the
  // user has picked EITHER option — persisted in localStorage so it stays
  // hidden across refreshes. (A native browser permission denial can't be
  // re-prompted programmatically, so re-showing our banner after "Yes"
  // wouldn't accomplish anything; the user has to flip it back on manually
  // in their browser's site settings.) It also hides itself if the browser
  // already reports Notification.permission === 'granted'.
  useEffect(() => {
    if (!isMobile || !user) { setShowNotifBanner(false); return }
    if (typeof window === 'undefined' || !('Notification' in window)) { setShowNotifBanner(false); return }
    let dismissed = false
    try { dismissed = localStorage.getItem('notifBannerDismissed') === 'true' } catch (e) { /* localStorage unavailable */ }
    if (dismissed || Notification.permission === 'granted') { setShowNotifBanner(false); return }
    setShowNotifBanner(true)
  }, [isMobile, user])

  const handleNotifBannerEnable = useCallback(async () => {
    setNotifBannerLoading(true)
    const sub = await subscribeToPush(supabase, user.id)
    setNotifBannerLoading(false)
    setPushEnabled(!!sub)
    try { localStorage.setItem('notifBannerDismissed', 'true') } catch (e) { /* localStorage unavailable */ }
    setShowNotifBanner(false)
  }, [user])

  const handleNotifBannerDecline = useCallback(() => {
    try { localStorage.setItem('notifBannerDismissed', 'true') } catch (e) { /* localStorage unavailable */ }
    setShowNotifBanner(false)
  }, [])

  // ── Hidden dev-credits view ───────────────────────────────────────────────
  // Triple-tap the header logo (mobile only) to reveal a small "made by"
  // screen. Purely cosmetic — no data, no auth, just a thank-you note.
  const [showCredits, setShowCredits] = useState(false)
  const logoTapCount = useRef(0)
  const logoTapTimer = useRef(null)
  const handleLogoTap = useCallback(() => {
    if (!isMobile) return
    logoTapCount.current += 1
    if (logoTapTimer.current) clearTimeout(logoTapTimer.current)
    if (logoTapCount.current >= 3) {
      logoTapCount.current = 0
      setShowCredits(true)
      return
    }
    logoTapTimer.current = setTimeout(() => { logoTapCount.current = 0 }, 600)
  }, [isMobile])

  // Catch anything that wouldn't otherwise show up in the console: async
  // errors, errors in event handlers, etc. Logged loudly so a blank/gray
  // page always leaves a trace.
  useEffect(() => {
    const onError = (event) => {
      console.error('[VolunteerPage] window error:', event.error || event.message, event)
    }
    const onRejection = (event) => {
      console.error('[VolunteerPage] unhandled promise rejection:', event.reason, event)
    }
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    return () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
    }
  }, [])

  const isIntern   = profile?.affiliation === 'intern'
  const isProvider = profile?.affiliation === 'provider'

  // Volunteers still in onboarding only see the clock-in button and their
  // onboarding info/documents — the regular home shortcuts are hidden.
  const isOnboardingStage = onboardingApp?.stage === 'onboarding'

  const onboardingAffiliation = onboardingApp?.onboard_affiliation || null
  const onboardingRole        = onboardingApp?.onboard_default_role || null
  const onboardingPrefsSaved  = hasSavedOnboardingPrefs(onboardingAffiliation, onboardingRole)
  const onboardingRequiredKeys = onboardingPrefsSaved
    ? getRequiredDocKeys(onboardingAffiliation, onboardingRole)
    : []
  const onboardingApprovedRequired = onboardingRequiredKeys.filter(key => {
    const doc = ONBOARDING_DOCS.find(d => d.key === key)
    return onboardingChecklist?.[key] === true && !!onboardingChecklist?.[doc?.urlKey]
  }).length

  // ── CRITICAL PATH INIT — only profile + active shift ─────────────────────
  useEffect(() => {
    initCriticalPath()
  }, [])

  // ── Unread count (badge) ────────────────────────────────────────────────────
  // Uses countUnreadThreads so the badge follows exactly the same visibility
  // rules as MessageTab (which overwrites this count once it mounts).
  // The loader keeps a light copy of recent messages and only asks the database
  // for rows newer than what it already has, so each 30s poll is ~free.
  const badgeLoaderRef = useRef(null)
  if (!badgeLoaderRef.current) badgeLoaderRef.current = createUnreadBadgeLoader(supabase, countUnreadThreads)
  const tabRef = useRef('clock')
  tabRef.current = tab

  async function loadUnreadCount(u, p, opts) {
    if (!u) return
    const count = await badgeLoaderRef.current.load(u, p, opts)
    if (count != null) setUnreadCount(count)
  }
  // Timers/subscriptions outlive renders, so read the latest profile via ref.
  // While the Messages tab is open, MessageTab does its own syncing and reports
  // the count, so the page stays out of the way (no duplicate queries).
  function pollUnread() {
    if (tabRef.current === 'messages') return Promise.resolve()
    return loadUnreadCount(user, profileRef.current)
  }

  // Recount once the profile arrives (visibility rules depend on its role).
  useEffect(() => {
    if (user && profile) loadUnreadCount(user, profile)
  }, [user, profile?.default_role, profile?.affiliation])

  // Leaving the Messages tab: reads were just made there, so re-verify them
  // once and recount.
  const prevTabRef = useRef(tab)
  useEffect(() => {
    const was = prevTabRef.current
    prevTabRef.current = tab
    if (was === 'messages' && tab !== 'messages' && user) {
      loadUnreadCount(user, profileRef.current, { forceReads: true })
    }
  }, [tab])

  // ── Poll unread count every 30s so the badge stays current ──
  // Skip polling while the tab is hidden (saves egress); catch up on return.
  useEffect(() => {
    pollUnread()
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') pollUnread()
    }, 30000)
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') pollUnread()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [user])

  // ── Real-time subscription: update badge immediately when new messages arrive ──
  // The INSERT payload already contains the row, so it is folded into the loader
  // directly (no query). Read receipts for this user (e.g. read on another
  // device) are applied the same way.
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
        const count = badgeLoaderRef.current.ingest(payload?.new, user, profileRef.current)
        if (count != null) setUnreadCount(count)
      })
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'message_reads',
        filter: `user_id=eq.${user.id}`,
      }, (payload) => {
        if (tabRef.current === 'messages') return
        const count = badgeLoaderRef.current.ingestRead(payload?.new?.message_id, user, profileRef.current)
        if (count != null) setUnreadCount(count)
      })
    channel.subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [user])

  async function loadOnboardingDocs(user, profileData = null) {
    if (!user?.email) return

    const { data: app } = await supabase
      .from('volunteer_applications')
      .select('id, stage, onboard_affiliation, onboard_default_role, onboard_affil_data, school, program')
      .ilike('email', user.email)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (!app || app.stage !== 'onboarding') {
      setOnboardingApp(null)
      setOnboardingChecklist(null)
      setOnboardingAffilForm(EMPTY_ONBOARDING_AFFILIATION_FORM)
      return
    }

    setOnboardingApp(app)
    setOnboardingAffilForm(buildOnboardingAffiliationForm(app, profileData))

    const { data: rows } = await supabase
      .from('onboarding_checklists')
      .select('*')
      .eq('applicant_id', app.id)
      .maybeSingle()

    setOnboardingChecklist(rows || null)
  }

  // Saves only the volunteer-facing affiliation step. The default position is
  // intentionally not part of this form or RPC — it remains admin-only.
  async function saveOnboardingAffiliation() {
    if (!onboardingApp?.id || onboardingAffilSaving) return

    const form = onboardingAffilForm
    if (!isOnboardingAffiliationValid(form)) {
      showToast('Complete the required affiliation fields first.', 'error')
      return
    }

    setOnboardingAffilSaving(true)
    const affilData = buildOnboardingAffiliationData(form)
    const { error } = await supabase.rpc('volunteer_save_onboarding_affiliation', {
      p_applicant_id: onboardingApp.id,
      p_affiliation: form.affiliation,
      p_affil_data: affilData,
    })

    if (error) {
      showToast(error.message || 'Could not save your affiliation.', 'error')
    } else {
      const savedApp = {
        ...onboardingApp,
        onboard_affiliation: form.affiliation,
        onboard_affil_data: affilData,
      }
      setOnboardingApp(savedApp)
      setOnboardingAffilForm(buildOnboardingAffiliationForm(savedApp, profile))
      showToast('Affiliation saved!', 'success')
    }
    setOnboardingAffilSaving(false)
  }

  async function initCriticalPath() {
    const { data: { session } } = await supabase.auth.getSession()
    const user = session?.user
    if (!user) { window.location.href = '/'; return }
    setUser(user)

    const { data: profileData } = await supabase
      .from('profiles')
      .select('id, full_name, role, default_role, affiliation, team, license_exp, bls_exp, dea_exp, tb_exp, avatar_url')
      .eq('id', user.id)
      .single()
    setProfile(profileData)
    setTbExpDraft(profileData?.tb_exp || '')

    if (profileData?.affiliation === 'provider') {
      setCredForm({
        license_exp: profileData.license_exp || '',
        bls_exp:     profileData.bls_exp     || '',
        dea_exp:     profileData.dea_exp     || '',
        tb_exp:      profileData.tb_exp      || '',
      })
    }

       const { data: open } = await supabase
           .from('shifts')
           .select('id, clock_in, role')
           .eq('volunteer_id', user.id)
           .is('clock_out', null)
           .maybeSingle()
       setActiveShift(open || null)

      const params = new URLSearchParams(window.location.search)
      const msgId = params.get('messageId')
      if (msgId) {
        setMessageId(msgId)
        setTab('messages')
        params.delete('messageId')
        const cleanUrl = window.location.pathname + (params.toString() ? '?' + params.toString() : '')
        window.history.replaceState({}, '', cleanUrl)
      }

     setLoading(false)

    loadOnboardingDocs(user, profileData)

    // Seed the unread message count badge immediately on load
    loadUnreadCount(user, profileData)

    /*const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
    const { data: lunch } = await supabase
      .from('lunch_assignments')
      .select('lunch_shift')
      .eq('volunteer_id', user.id)
      .eq('assignment_date', today)
      .maybeSingle()
    setLunchAssignment(lunch || null)
    */

    await fetchScheduleTab(user.id)
  }

  // ── Per-tab lazy fetchers ─────────────────────────────────────────────────

  const fetchScheduleTab = useCallback(async (uid) => {
    const userId = uid || user?.id
    if (!userId || fetchedTabs.current.has('schedule')) return
    fetchedTabs.current.add('schedule')

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })

    const [{ data: sched }, { data: callouts }, { data: myCoverReqs }] = await Promise.all([
      supabase
        .from('schedule')
        .select('id, day_of_week, shift_time, role, start_date, end_date, week_pattern, notes, volunteer_id')
        .eq('volunteer_id', userId)
        .order('day_of_week'),
      supabase
        .from('callouts')
        .select('id, callout_date, day_of_week, shift_time, role, reason, status')
        .eq('volunteer_id', userId)
        .neq('status', 'denied')
        .gte('callout_date', today)
        .order('callout_date', { ascending: true }),
        supabase
            .from('shift_cover_requests')
            .select(`
                    id,
                    callout_id,
                    status,
                    shift_date,
                    shift_time,
                    role,
                    callout:callouts!shift_cover_requests_callout_id_fkey(
                      callout_date,
                      day_of_week,
                      shift_time,
                      role,
                      volunteer_id
                    )
                  `)
            .eq('volunteer_id', userId)
            .eq('status', 'approved'),
    ])
    
    setSchedule(sched || [])
    setMyCallouts(callouts || [])
    
    const volunteerIds = [...new Set((myCoverReqs || []).map(r => r.callout?.volunteer_id).filter(Boolean))]
    let volunteerNames = {}
    if (volunteerIds.length > 0) {
      const { data: profiles } = await supabase
        .from('profiles')
        .select('id, full_name')
        .in('id', volunteerIds)
      ;(profiles || []).forEach(p => { volunteerNames[p.id] = p.full_name })
    }

      const coversWithNames = (myCoverReqs || []).map(request => {
          const shift = request.callout !== null
              ? {
                  ...request.callout,
                  source: 'callout',
                  volunteer: {
                      full_name:
                          volunteerNames[request.callout.volunteer_id] || null,
                  },
              }
              : {
                  source: 'clinic_opening',
                  callout_date: request.shift_date,
                  shift_time: request.shift_time,
                  role: request.role,
                  volunteer: null,
              }

          return {
              ...request,
              callout: shift,
          }
      })
    
    setApprovedCovers(
      coversWithNames.filter(r => r.callout?.callout_date >= today)
    )
    setScheduleLoaded(true)
  }, [user?.id])

  const fetchCalloutTab = useCallback(async () => {
    // if (!user || fetchedTabs.current.has('callout')) return
    // fetchedTabs.current.add('callout')

    setCalloutLoading(true)

    setOpenShifts([])
    setMyCoverRequests([])

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
      const [
          { data: openSubs },
          { data: myCoverReqs },
          { data: allSchedule },
          { data: approvedClinicCovers },
          { data: closedDates },
      ] = await Promise.all([
          // Existing approved call-outs
          supabase
              .from('callouts')
              .select('id, callout_date, day_of_week, shift_time, role, volunteer:profiles!callouts_volunteer_id_fkey(full_name)')
              .eq('status', 'approved')
              .is('covered_by', null)
              .gte('callout_date', today)
              .order('callout_date', { ascending: true }),

          // Current volunteer's requests
          supabase
              .from('shift_cover_requests')
              .select('callout_id, shift_date, shift_time, role, status')
              .eq('volunteer_id', user.id),

          // Recurring staffing used to calculate openings
          supabase
              .from('schedule')
              .select('volunteer_id, day_of_week, shift_time, role, start_date, end_date, week_pattern'),

          // One-time Clinic Openings already approved
          supabase
              .from('shift_cover_requests')
              .select('volunteer_id, shift_date, shift_time, role')
              .is('callout_id', null)
              .eq('status', 'approved'),

          // Dates the clinic is closed — no shifts can be picked up on these
          supabase
              .from('closed_dates')
              .select('start_date, end_date, name')
              .or(`end_date.gte.${today},and(end_date.is.null,start_date.gte.${today})`),
      ])

      const [year, month, day] = today.split('-').map(Number)
      const todayUtc = new Date(Date.UTC(year, month - 1, day))
      const possibleOpenings = []

      for (let offset = 0; offset <= 7; offset++) {
          const date = new Date(todayUtc)
          date.setUTCDate(todayUtc.getUTCDate() + offset)

          const weekday = date.getUTCDay()
          if (weekday < 1 || weekday > 5) continue

          const dateStr = date.toISOString().slice(0, 10)
          if (isClinicClosed(dateStr, closedDates)) continue // clinic closed — nothing to staff

          possibleOpenings.push({
              date: dateStr,
              day: DAYS[weekday - 1].toLowerCase(),
          })
      }

      const clinicOpenings = []

      for (const { date, day } of possibleOpenings) {
          for (const shift of SHIFTS) {
              for (const role of Object.keys(ROLE_SUGGESTIONS)) {
                  const capacity = getRoleCapacity(day, shift, role)
                  if (!capacity) continue

                  const scheduledCount = (allSchedule || []).filter(s =>
                      s.day_of_week === day &&
                      s.shift_time === shift &&
                      s.role === role &&
                      (!s.start_date || s.start_date <= date) &&
                      (!s.end_date || s.end_date >= date) &&
                      isActiveThisWeek(date, s.week_pattern)
                  ).length

                  const approvedCoverCount = (approvedClinicCovers || []).filter(r =>
                      r.shift_date === date &&
                      r.shift_time === shift &&
                      r.role === role
                  ).length

                  const openings = Math.max(
                      capacity - scheduledCount - approvedCoverCount,
                      0
                  )

                  if (openings > 0) {
                      clinicOpenings.push({
                          source: 'clinic_opening',
                          callout_date: date,
                          day_of_week: day,
                          shift_time: shift,
                          role,
                          openings,
                      })
                  }
              }
          }
      }


      const mergedOpenings = [
          ...(openSubs || [])
              .filter(c => !isClinicClosed(c.callout_date, closedDates))
              .map(c => ({
              ...c,
              source: 'callout',
              profiles: c.volunteer,
              openings: 1,
          })),
          ...clinicOpenings,
      ].sort((a, b) =>
          a.callout_date.localeCompare(b.callout_date) ||
          SHIFTS.indexOf(a.shift_time) - SHIFTS.indexOf(b.shift_time) ||
          (a.role || '').localeCompare(b.role || '')
      )
      setOpenShifts(mergedOpenings)

    setMyCoverRequests(myCoverReqs || [])

    setCalloutLoading(false)

  }, [user])

  const fetchAccountTab = useCallback(async () => {
    if (!user || fetchedTabs.current.has('account')) return
    fetchedTabs.current.add('account')

    const [{ data: summary }, { data: history }, pushState] = await Promise.all([
      // Aggregated server-side: one row instead of every completed shift.
      supabase.rpc('volunteer_account_summary'),
      supabase
        .from('shifts')
        .select('id, clock_in, clock_out, role')
        .eq('volunteer_id', user.id)
        .order('clock_in', { ascending: false })
        .limit(10),
      (async () => {
        if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return false
        try {
          const reg = await Promise.race([
            navigator.serviceWorker.ready,
            new Promise((_, reject) => setTimeout(() => reject(new Error('SW timeout')), 3000)),
          ])
          const sub = await reg?.pushManager?.getSubscription().catch(() => null)
          return !!sub
        } catch { return false }
      })(),
    ])

    setAccountSummary({
      totalHours: Number(summary?.[0]?.total_hours ?? 0),
      completedShifts: Number(summary?.[0]?.completed_shifts ?? 0),
    })
    setShifts(history || [])
    setPushEnabled(pushState)
  }, [user])

  // ── Tab switch handler ────────────────────────────────────────────────────
  async function handleTabChange(newTab) {
    // Reaching Messages through normal navigation (bottom nav, quadrant box,
    // sidebar) always shows the full inbox. Only the Direct Messages card on
    // Home opens it pre-filtered (see openDirectMessages).
    if (newTab === 'messages') { setMessagesFilter('all'); setMessageId(null) }
    setTab(newTab)
    if (newTab === 'schedule')    await fetchScheduleTab()
    if (newTab === 'callout')     await fetchCalloutTab()
    if (newTab === 'account')     await fetchAccountTab()
  }

  // ── Clock helpers ─────────────────────────────────────────────────────────
  function getCurrentShiftWindow() {
    const now = new Date()
    const mtnStr = now.toLocaleString('en-US', { timeZone: 'America/Denver' })
    const mtn = new Date(mtnStr)
    const dayIndex = mtn.getDay()
    if (dayIndex === 0 || dayIndex === 6) return { day: null, shift: null }
    const day = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][dayIndex]
    const h = mtn.getHours() + mtn.getMinutes() / 60
    const shift = h >= 10 && h < 14 ? '10-2' : h >= 14 && h < 18 ? '2-6' : null
    return { day, shift }
  }

  // Home → Direct Messages card: open Messages filtered to messages sent
  // directly to this volunteer, optionally expanding one thread.
  function openDirectMessages(threadId = null) {
    setMessagesFilter('direct')
    setMessageId(threadId)
    setTab('messages')
  }

  async function handleClockIn() {
    setClockLoading(true)
    let resolvedRole = null
    const { day, shift } = getCurrentShiftWindow()
    if (day && shift) {
      const matches = schedule.filter(s => s.day_of_week === day && s.shift_time === shift)
      if (matches.length === 1) resolvedRole = matches[0].role
      else if (matches.length > 1) {
        const preferred = matches.find(s => s.role === profile?.default_role)
        resolvedRole = preferred ? preferred.role : matches[0].role
      }
    }
    if (!resolvedRole && profile?.default_role) resolvedRole = profile.default_role
    const { data, error } = await supabase
      .from('shifts')
      .insert({ volunteer_id: user.id, clock_in: new Date().toISOString(), role: resolvedRole, affiliation: profile?.affiliation || null })
      .select('id, clock_in, role, affiliation')
      .single()
    if (error) showToast(error.message, 'error')
    else { setActiveShift(data); showToast('Clocked in successfully!', 'success') }
    setClockLoading(false)
  }

  async function handleClockOut() {
    setClockLoading(true)
    const { error } = await supabase
      .from('shifts')
      .update({ clock_out: new Date().toISOString() })
      .eq('id', activeShift.id)
    if (error) showToast(error.message, 'error')
    else {
      setActiveShift(null)
      showToast('Clocked out. Great work!', 'success')
      // Invalidate account tab so total hours refresh on next visit
      fetchedTabs.current.delete('account')
    }
    setClockLoading(false)
  }

  // Lists the files inside each onboarding document so each row can show one
  // line per file (same as the admin pipeline). Cached per item and re-read
  // only when the stored path changes (every upload/remove writes a new path).
  const onboardingPathsKey = ONBOARDING_UPLOAD_DOCS.map(i => onboardingChecklist?.[i.urlKey] || '').join('|')
  useEffect(() => {
    if (!onboardingApp?.id) return
    for (const item of ONBOARDING_UPLOAD_DOCS) {
      const path   = onboardingChecklist?.[item.urlKey] || null
      const cached = onboardingFiles[item.key]
      if (!path) {
        if (cached) setOnboardingFiles(prev => { const next = { ...prev }; delete next[item.key]; return next })
        continue
      }
      if (cached?.path === path) continue

      const flagged = (onboardingChecklist?.volunteer_uploads || []).includes(item.key)
      setOnboardingFiles(prev => ({ ...prev, [item.key]: { path, files: [], loading: true } }))
      readStoredFiles(supabase, item.bucket, path, flagged, false)
        .then(files => setOnboardingFiles(prev =>
          prev[item.key]?.path === path
            ? { ...prev, [item.key]: { path, files: files.map(({ name, source }) => ({ name, source })) } }
            : prev))
        .catch(async e => {
          console.error(`Could not read ${item.label} files:`, e)
          const detail = await describeStorageError(e)
          setOnboardingFiles(prev =>
            prev[item.key]?.path === path
              ? { ...prev, [item.key]: { path, files: [], error: detail } }
              : prev)
        })
    }
  }, [onboardingApp?.id, onboardingPathsKey])

  // Loads a preview of the uploaded onboarding profile picture. The image is
  // stored inside a zip (or as a single file), so pull the first image out and
  // hand the card an object URL to render. Re-runs whenever the stored path
  // changes, and revokes the previous URL to avoid leaking blobs.
  const profilePictureDoc = ONBOARDING_UPLOAD_DOCS.find(i => i.key === 'profile_picture')
  const profilePicturePath = profilePictureDoc ? onboardingChecklist?.[profilePictureDoc.urlKey] : null
  useEffect(() => {
    if (!profilePictureDoc || !profilePicturePath) { setOnboardingProfilePreview(null); return }
    let cancelled = false
    let objectUrl = null
    ;(async () => {
      try {
        const blob = await fetchStoredBlob(supabase, profilePictureDoc.bucket, profilePicturePath)
        let imageBlob = blob
        if (/\.zip$/i.test(profilePicturePath)) {
          const zip   = await JSZip.loadAsync(blob)
          const entry = Object.values(zip.files).find(f => !f.dir)
          if (!entry) { if (!cancelled) setOnboardingProfilePreview(null); return }
          imageBlob = await entry.async('blob')
        }
        if (cancelled) return
        objectUrl = URL.createObjectURL(imageBlob)
        if (!cancelled) setOnboardingProfilePreview(objectUrl)
      } catch {
        if (!cancelled) setOnboardingProfilePreview(null)
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [profilePicturePath])

  // ── Onboarding form documents (parking pass / confidentiality agreement) ──
  // The form page posts the PDF it generated back to us; we save it to the
  // item's bucket and point the checklist at it, exactly like an uploaded file
  // (the RPC clears the item's approval so an admin reviews it).
  useEffect(() => {
    async function onMessage(e) {
      if (!e.data || !onboardingFormModal || !onboardingApp?.id) return

      // Only accept PDFs from our own origin and from the form iframe — the
      // listener is on window, so without this any page/frame could inject a
      // document into the currently open applicant's checklist.
      if (e.origin !== window.location.origin) return
      if (onboardingFormIframeRef.current?.contentWindow && e.source !== onboardingFormIframeRef.current.contentWindow) return

      const item = ONBOARDING_FORM_DOCS.find(d => `${d.form}_pdf` === e.data.type)
      if (!item) return

      // A form that posts twice (double click, resubmit) must not upload twice.
      if (onboardingFormSavingRef.current) return
      onboardingFormSavingRef.current = true

      setOnboardingFormSaving(true)
      try {
        const byteChars = atob(e.data.base64)
        const byteNums  = new Array(byteChars.length)
        for (let i = 0; i < byteChars.length; i++) byteNums[i] = byteChars.charCodeAt(i)
        const blob     = new Blob([new Uint8Array(byteNums)], { type: 'application/pdf' })
        const path     = `${onboardingApp.id}/${item.key}-${Date.now()}.pdf`

        const { error: upErr } = await supabase.storage
          .from(item.bucket).upload(path, blob, { contentType: 'application/pdf', upsert: true })
        if (upErr) throw upErr

        const { data: replacedPath, error: rpcErr } = await supabase.rpc('volunteer_set_checklist_file', {
          p_applicant_id: onboardingApp.id,
          p_item_key: item.key,
          p_url: path,
        })
        if (rpcErr) {
          await supabase.storage.from(item.bucket).remove([path])   // don't leave the new PDF orphaned
          throw rpcErr
        }

        // The PDF this one replaces is superseded — delete it so they don't
        // pile up. The RPC returns the path it actually replaced (which can be
        // newer than what this page loaded); the path this page last saw is
        // cleaned up too. Best-effort — a permissions failure only warns.
        await removeReplacedFiles(supabase, item.bucket, item.label,
          [replacedPath, onboardingChecklist?.[item.urlKey]], path)

        setOnboardingChecklist(prev => ({
          ...(prev || {}),
          [item.key]: false,       // the RPC cleared the approval — an admin reviews it
          [item.urlKey]: path,
          volunteer_uploads: Array.from(new Set([...(prev?.volunteer_uploads || []), item.key])),
        }))

        onboardingFormIframeRef.current?.contentWindow?.postMessage({ type: `${item.form}_saved` }, '*')
        showToast(`${item.label} saved`, 'success')
        setOnboardingFormModal(null)
      } catch (err) {
        showToast(err.message || 'Upload failed', 'error')
        onboardingFormIframeRef.current?.contentWindow?.postMessage(
          { type: `${item.form}_error`, message: err.message }, '*'
        )
      }
      onboardingFormSavingRef.current = false
      setOnboardingFormSaving(false)
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [onboardingFormModal, onboardingApp, onboardingChecklist])

  function openOnboardingForm(item) {
    onboardingFormSavingRef.current = false
    setOnboardingFormModal({ itemKey: item.key })
    setOnboardingFormSaving(false)
  }

  // Re-reads the item's current path/flag right before changing it, so a file
  // an admin uploaded while this page was open isn't lost.
  async function getFreshOnboardingState(item) {
    const { data, error } = await supabase.from('onboarding_checklists')
      .select(`${item.urlKey}, volunteer_uploads`)
      .eq('applicant_id', onboardingApp.id)
      .maybeSingle()
    if (error) throw error
    return {
      path:    data?.[item.urlKey] ?? null,
      flagged: (data?.volunteer_uploads || []).includes(item.key),
    }
  }

  // Writes the item's full file list as a new zip and points the checklist at
  // it through the volunteer RPC (which also clears that item's approval), then
  // drops the zip it replaces. An empty list clears the document's path with a
  // dedicated RPC — storing an empty zip left the checklist pointing at a
  // document with no files, which the required-document counter counted as
  // present and neither UI could remove.
  async function commitOnboardingFiles(item, oldPath, files) {
    if (files.length === 0) {
      const { data: clearedPath, error } = await supabase.rpc('volunteer_clear_checklist_file', {
        p_applicant_id: onboardingApp.id,
        p_item_key: item.key,
      })
      if (error) throw error

      // The RPC returns the path it actually cleared; also delete the one this
      // page read. Best-effort — a permissions failure only warns.
      await removeReplacedFiles(supabase, item.bucket, item.label, [clearedPath, oldPath], null)

      setOnboardingChecklist(prev => {
        if (!prev) return prev
        const next = {
          ...prev,
          [item.key]: false,
          [item.urlKey]: null,
        }
        next.volunteer_uploads = (prev.volunteer_uploads || []).filter(k => k !== item.key)
        return next
      })
      setOnboardingFiles(prev => {
        const next = { ...prev }
        delete next[item.key]
        return next
      })
      return
    }

    const newPath = await writeChecklistZip(supabase, item.bucket, onboardingApp.id, item.key, files)

    const { data: replacedPath, error } = await supabase.rpc('volunteer_set_checklist_file', {
      p_applicant_id: onboardingApp.id,
      p_item_key: item.key,
      p_url: newPath,
    })
    if (error) {
      await supabase.storage.from(item.bucket).remove([newPath])   // don't leave the new zip orphaned
      throw error
    }

    // The old zip is superseded; delete it so replaced/removed files don't
    // pile up. The RPC returns the path it actually replaced; the path this
    // page read is cleaned up too. Best-effort — a permissions failure only warns.
    await removeReplacedFiles(supabase, item.bucket, item.label, [replacedPath, oldPath], newPath)

    setOnboardingChecklist(prev => ({
      ...(prev || {}),
      [item.key]: false,
      [item.urlKey]: newPath,
      volunteer_uploads: Array.from(new Set([...(prev?.volunteer_uploads || []), item.key])),
    }))
    setOnboardingFiles(prev => ({
      ...prev,
      [item.key]: { path: newPath, files: files.map(({ name, source }) => ({ name, source })) },
    }))
  }

  // Adds the picked files to whatever is already on the item — the same merge
  // behaviour as the admin pipeline's "+ Attach File".
  async function handleOnboardingDocUpload(item, filesArr) {
    if (!onboardingApp?.id || !filesArr.length) return

    const tooBig = filesArr.find(file => file.size > MAX_FILE_SIZE)
    if (tooBig) {
      showToast(`${tooBig.name} is larger than 5 MB`, 'error')
      return
    }

    setOnboardingUploadingKey(item.key)
    try {
      const { path: oldPath, flagged } = await getFreshOnboardingState(item)
      const existing = oldPath ? await readStoredFiles(supabase, item.bucket, oldPath, flagged, true) : []

      const taken = new Set(existing.map(f => f.name))
      const added = filesArr.map(file => {
        const name = uniqueFileName(file.name, taken)
        taken.add(name)
        return { name, data: file, source: 'volunteer' }
      })

      await commitOnboardingFiles(item, oldPath, [...existing, ...added])
      showToast(added.length === 1 ? `${item.label}: ${added[0].name} uploaded` : `${item.label}: ${added.length} files uploaded`, 'success')
    } catch (e) {
      showToast(await describeStorageError(e, 'Upload failed'), 'error')
    } finally {
      setOnboardingUploadingKey(null)
    }
  }

  // Removes one file from the item (rebuilds the zip without it).
  async function handleRemoveOnboardingFile(item, fileName) {
    const ok = await confirmAction({
      label: 'Remove this file?',
      confirmText: 'Yes',
      cancelText: 'No',
      danger: true,
    })
    if (!ok) return

    setOnboardingRemovingFile({ itemKey: item.key, name: fileName })
    try {
      const { path: oldPath, flagged } = await getFreshOnboardingState(item)
      const existing  = oldPath ? await readStoredFiles(supabase, item.bucket, oldPath, flagged, true) : []
      const remaining = existing.filter(f => f.name !== fileName)

      if (remaining.length === existing.length) {
        // Already gone (e.g. an admin changed it) — resync the list.
        showToast('That file is no longer on record', 'error')
        if (oldPath) {
          const fresh = await readStoredFiles(supabase, item.bucket, oldPath, flagged, false)
          setOnboardingFiles(prev => ({ ...prev, [item.key]: { path: oldPath, files: fresh.map(({ name, source }) => ({ name, source })) } }))
        }
        return
      }

      await commitOnboardingFiles(item, oldPath, remaining)
      showToast(`${fileName} removed`, 'success')
    } catch (e) {
      showToast(await describeStorageError(e, 'Remove failed'), 'error')
    } finally {
      setOnboardingRemovingFile(null)
    }
  }

  // The row points at an object that can't be read (deleted/offloaded), so
  // there's nothing to list or merge into. Replace it with an empty document
  // so the item isn't stuck and a new file can be attached.
  async function handleClearBrokenOnboardingFile(item) {
    setOnboardingRemovingFile({ itemKey: item.key, name: null })
    try {
      const { path: oldPath } = await getFreshOnboardingState(item)
      await commitOnboardingFiles(item, oldPath, [])
      showToast(`${item.label} cleared — you can upload a new file`, 'success')
    } catch (e) {
      showToast(await describeStorageError(e, 'Could not clear the file'), 'error')
    } finally {
      setOnboardingRemovingFile(null)
    }
  }

  // Opens a single file from an item's document in a new tab.
  async function openOnboardingFile(item, fileName) {
    const path = onboardingFiles[item.key]?.path || onboardingChecklist?.[item.urlKey]
    if (!path) return

    // Open the tab now, inside the click, so the popup isn't blocked while the
    // file is being fetched.
    const tab = window.open('', '_blank')
    try {
      const blob = await extractStoredFile(supabase, item.bucket, path, fileName)
      const url  = URL.createObjectURL(new Blob([blob], { type: mimeForFileName(fileName) }))
      if (tab) {
        tab.location.href = url
      } else {
        const link = document.createElement('a')
        link.href = url; link.download = fileName
        document.body.appendChild(link); link.click(); document.body.removeChild(link)
      }
      setTimeout(() => URL.revokeObjectURL(url), 300000)
    } catch (e) {
      tab?.close()
      showToast(`Could not open file: ${await describeStorageError(e)}`, 'error')
    }
  }

  async function handleCallout(e) {
    e.preventDefault()
    // Guard against duplicate submissions (e.g. a double-click on the submit
    // button firing this handler twice before the first request resolves).
    if (calloutSubmitting) return
    setCalloutSubmitting(true)
    try {
      const dayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday']
      if (calloutMode === 'single') {
        const derivedDay = calloutDate ? dayNames[new Date(calloutDate + 'T12:00:00').getDay()] : null
        const { data, error } = await supabase.from('callouts').insert({
          volunteer_id: user.id, callout_date: calloutDate, day_of_week: derivedDay,
          shift_time: calloutShift || null, reason: calloutReason, role: calloutRole || null,
        }).select('id, callout_date, day_of_week, shift_time, role, reason, status').single()

        if (error) showToast(error.message, 'error')
        else {
          setMyCallouts(prev =>
            [...prev, data].sort((a, b) => new Date(a.callout_date) - new Date(b.callout_date))
          )
          showToast('Substitution request submitted!', 'success')
          setCalloutDate(''); setCalloutShift(''); setCalloutReason(''); setCalloutRole('')
        }
        return
      }
      if (!calloutStartDate || !calloutEndDate) return
      const start = new Date(calloutStartDate + 'T12:00:00')
      const end   = new Date(calloutEndDate   + 'T12:00:00')
      const rows  = []
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const dayName = dayNames[d.getDay()]
        if (dayName === 'sunday' || dayName === 'saturday') continue
        const dateStr = d.toLocaleDateString('en-CA')
        const matchingShifts = schedule.filter(s => s.day_of_week === dayName)
        if (matchingShifts.length === 0) continue
        const seen = new Set()
        for (const s of matchingShifts) {
          const key = `${dateStr}|${s.shift_time}`
          if (seen.has(key)) continue
          seen.add(key)
          rows.push({ volunteer_id: user.id, callout_date: dateStr, day_of_week: dayName, shift_time: s.shift_time, reason: calloutReason || null, role: s.role || null })
        }
      }
      if (rows.length === 0) { showToast('No scheduled shifts found in that date range.', 'error'); return }
      const { data, error } = await supabase.from('callouts').insert(rows)
        .select('id, callout_date, day_of_week, shift_time, role, reason, status')

      if (error) showToast(error.message, 'error')
      else {
        setMyCallouts(prev =>
          [...prev, ...data].sort((a, b) => new Date(a.callout_date) - new Date(b.callout_date))
        )
        showToast(`${rows.length} substitution request${rows.length !== 1 ? 's' : ''} submitted!`, 'success')
        setCalloutStartDate(''); setCalloutEndDate(''); setCalloutReason('')
      }
    } finally {
      setCalloutSubmitting(false)
    }
  }

  async function handleCancelCallout(calloutId) {
    const ok = await confirmAction({
      label: 'Delete Substitution Request?',
      confirmText: 'yes',
      cancelText: 'no',
      danger: true,
    })
    if (!ok) return
    const { data, error } = await supabase
      .from('callouts')
      .update({ status: 'denied' })
      .eq('id', calloutId)
    if (error) showToast(error.message, 'error')
    else {
      showToast('Substitution request cancelled.', 'success')
      setMyCallouts(prev => prev.filter(c => c.id !== calloutId));
    }
  }

    function getOpeningKey(opening) {
        if (opening.source === 'callout') {
            return `callout:${opening.id}`
        }
        return `clinic:${opening.callout_date}:${opening.shift_time}:${opening.role}`
    }

    async function handleRequestCover(opening) {
    // Find the open shift being requested

    const isCallout = opening.source === 'callout'
    const openingKey = getOpeningKey(opening)

    const openShift = openShifts.find(shift => getOpeningKey(shift) === openingKey)

    if (!openShift) {
        showToast("This shift has been taken or is no longer available.", "error")
        return
    }

    const shiftDate = openShift.callout_date                        // e.g. "2025-09-10"
    const shiftTime = openShift.shift_time                          // e.g. "10-2"
    const dayName   = openShift.day_of_week                         // e.g. "tuesday"

    // 0. Re-check closures at submit time (the list may be stale)
    const { data: closures } = await supabase
        .from('closed_dates')
        .select('start_date, end_date, name')
        .or(`end_date.gte.${shiftDate},and(end_date.is.null,start_date.gte.${shiftDate})`)
    if (isClinicClosed(shiftDate, closures)) {
        showToast("The clinic is closed on that date, so this shift can't be picked up.", 'error')
        setOpenShifts(prev => prev.filter(s => s.callout_date !== shiftDate))
        return
    }

    // 1. Check regular schedule — same day + same shift_time
    const scheduleConflict = schedule.some(
        s => s.day_of_week === dayName && s.shift_time === shiftTime
    )
    if (scheduleConflict) {
        showToast("You're already scheduled for that shift.", 'error')
        return
    }

    // 2. Check already-approved covers — same date + same shift_time

    const clinicCoverConflict = myCoverRequests.some(r =>
        r.callout_id === null &&
        r.status === 'approved' &&
        r.shift_date === shiftDate &&
        r.shift_time === shiftTime
    )

    const coverConflict = approvedCovers.some(
        r => r.callout?.callout_date === shiftDate && r.callout?.shift_time === shiftTime
    ) || clinicCoverConflict


    if (coverConflict) {
        showToast("You're already covering a shift at that time.", 'error')
        return
    }


    setRequestingCoverId(openingKey)

    const request = isCallout
        ? {
            callout_id: opening.id,
            volunteer_id: user.id,
        } : {
            callout_id: null,
            volunteer_id: user.id,
            shift_date: opening.callout_date,
            shift_time: opening.shift_time,
            role: opening.role,
        }

    const { error } = await supabase.from('shift_cover_requests').insert(request)

    if (error) {
        showToast(error.message, 'error')
    } else {
        showToast('Cover request submitted!', 'success')
        setMyCoverRequests(prev => [...prev, { ...request, status: 'pending' }])
    }

    setRequestingCoverId(null)
  }

  async function handleSaveTbExp(value) {
    if (!user) return
    const cleaned = (value || '').trim()
    const currentValue = profile?.tb_exp || null

    // 'N/A' and 'expired' are sentinels, not dates: the date input renders
    // them as blank, so a plain focus/blur would otherwise write null over
    // the sentinel and lose the "not required for this position" marker.
    if (!cleaned && (currentValue === 'N/A' || currentValue === 'expired')) {
      setTbExpDraft(currentValue)
      return
    }

    const nextValue = cleaned || null
    if (currentValue === nextValue) return

    const { error } = await supabase.from('profiles').update({ tb_exp: nextValue }).eq('id', user.id)
    if (error) {
      showToast(error.message, 'error')
      return
    }
    setProfile(prev => prev ? { ...prev, tb_exp: nextValue || '' } : prev)
    setTbExpDraft(nextValue || '')

    // Changing an approved TB date invalidates that approval. Clear it the
    // same way replacing the TB file does, so an admin reviews the new date.
    // This has to go through an RPC: volunteers only have SELECT access to
    // onboarding_checklists, so a direct update would silently match 0 rows
    // (no error) and leave the item approved on the server.
    if (onboardingApp?.id && onboardingChecklist?.tb_test === true) {
      const { error: checklistError } = await supabase.rpc('volunteer_clear_checklist_approval', {
        p_applicant_id: onboardingApp.id,
        p_item_key: 'tb_test',
      })

      if (checklistError) {
        showToast(`TB expiration updated, but approval could not be cleared: ${checklistError.message}`, 'error')
        return
      }
      setOnboardingChecklist(prev => prev ? { ...prev, tb_test: false } : prev)
    }

    showToast('TB expiration updated!', 'success')
  }

  async function handleAvatarUpload(file) {
    if (!file || !user) return
    if (file.size > MAX_FILE_SIZE) {
      showToast('Image is larger than 5 MB', 'error')
      return
    }
    setAvatarUploading(true)
    try {
      const compressed = await squareImage(file)
      const path = `${user.id}/avatar.jpg`
      const { error: uploadErr } = await supabase.storage
        .from('avatars')
        .upload(path, compressed, { upsert: true, contentType: 'image/jpeg', cacheControl: '3600' })
      if (uploadErr) throw uploadErr

      const { error: dbErr } = await supabase
        .from('profiles')
        .update({ avatar_url: path })
        .eq('id', user.id)
      if (dbErr) throw dbErr

      const { data } = await supabase.storage.from('avatars').createSignedUrl(path, 3600)
      setAvatarUrl(data?.signedUrl || null)
      setProfile(prev => prev ? { ...prev, avatar_url: path } : prev)
      showToast('Profile picture updated!', 'success')
    } catch (e) {
      showToast(e.message || 'Could not update profile picture', 'error')
    } finally {
      setAvatarUploading(false)
    }
  }

  async function handleSaveCreds(e) {
    e.preventDefault()
    setSavingCreds(true)
    const { error } = await supabase.from('profiles').update({
      license_exp: credForm.license_exp || null,
      bls_exp:     credForm.bls_exp     || null,
      dea_exp:     credForm.dea_exp     || null,
      tb_exp:      credForm.tb_exp      || null,
    }).eq('id', user.id)
    if (error) {
      showToast(error.message, 'error')
    } else {
      showToast('Credentials updated!', 'success')
      const { data: fresh } = await supabase
        .from('profiles')
        .select('id, full_name, role, default_role, affiliation, license_exp, bls_exp, dea_exp, tb_exp, avatar_url')
        .eq('id', user.id)
        .single()
      setProfile(fresh)
      setEditingCreds(false)
    }
    setSavingCreds(false)
  }

  async function handleChangePassword(e) {
    e.preventDefault()
    if (newPassword !== confirmPassword) { showToast('Passwords do not match', 'error'); return }
    if (newPassword.length < 6) { showToast('Password must be at least 6 characters', 'error'); return }
    setChangingPassword(true)
    const { error } = await supabase.auth.updateUser({ password: newPassword })
    if (error) showToast(error.message, 'error')
    else { showToast('Password updated!', 'success'); setNewPassword(''); setConfirmPassword('') }
    setChangingPassword(false)
  }

  function showToast(text, type) {
    setToast({ text, type })
    setTimeout(() => setToast(null), 3500)
  }

  function calcHours(clock_in, clock_out) {
    if (!clock_out) return 'Active'
    return ((asUTC(clock_out) - asUTC(clock_in)) / 3600000).toFixed(1) + 'h'
  }
  function totalHours() {
    return accountSummary.totalHours.toFixed(1)
  }

  async function handleSignOut() { await supabase.auth.signOut(); window.location.href = '/' }

  const myShiftCombos = schedule.reduce((acc, s) => {
    const key = `${s.day_of_week}|${s.shift_time}`
    if (!acc.find(x => x.key === key)) acc.push({ key, day: s.day_of_week, shift_time: s.shift_time, label: `${s.day_of_week.charAt(0).toUpperCase() + s.day_of_week.slice(1, 3)} ${s.shift_time}` })
    return acc
  }, [])

  const myRoles = [...new Set([
    ...schedule.filter(s => s.volunteer_id === user?.id).map(s => s.role).filter(Boolean),
    ...(profile?.default_role === 'Lab Director' ? ['Lab'] : []),
    ...(profile?.default_role === 'Lab' ? ['Lab'] : []),
  ])]

  // All roles relevant to this volunteer for training purposes — their
  // default role plus every role they're actually scheduled for.
  const trainingRoles = [...new Set([profile?.default_role, ...myRoles].filter(Boolean))]

  // ── Home: shifts this volunteer is scheduled for TODAY ───────────────────
  // Recurring schedule (respecting date range + 1st/3rd vs 2nd/4th week
  // patterns), minus shifts with an approved call-out today, plus approved
  // shift covers for today. Empty = not scheduled today.
  const todayShifts = (() => {
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
    const dayName = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][new Date(todayStr + 'T12:00:00').getDay()]
    const calledOut = new Set(
      MyCallouts
        .filter(c => c.callout_date === todayStr && c.status === 'approved')
        .map(c => c.shift_time)
    )
    const out = []
    const seen = new Set()
    const add = (shift_time, role) => {
      const key = `${shift_time}|${role}`
      if (!role || seen.has(key)) return
      seen.add(key)
      out.push({ shift_time, role })
    }
    schedule
      .filter(s => s.day_of_week === dayName)
      .filter(s => !s.start_date || s.start_date <= todayStr)
      .filter(s => !s.end_date || s.end_date >= todayStr)
      .filter(s => isActiveThisWeek(todayStr, s.week_pattern))
      .filter(s => !calledOut.has(s.shift_time))
      .forEach(s => add(s.shift_time, s.role))
    approvedCovers
      .filter(r => r.callout?.callout_date === todayStr)
      .forEach(r => add(r.callout.shift_time, r.callout.role))
    return out.sort((a, b) => SHIFTS.indexOf(a.shift_time) - SHIFTS.indexOf(b.shift_time))
  })()

  // Direct Messages card data
  const directUnreadCount = homeDirect.threads.filter(t => t.unread).length
  const directPreview = homeDirect.threads.filter(t => t.unread).slice(0, 2)

  // "Nov 17 at 9:15 AM" / "Yesterday" / "Today at 9:15 AM" (Mountain time)
  function formatHomeMessageDate(ts) {
    if (!ts) return ''
    const d = asUTC(ts)
    const tz = { timeZone: 'America/Denver' }
    const dayKey = x => x.toLocaleDateString('en-CA', tz)
    const time = d.toLocaleTimeString('en-US', { ...tz, hour: 'numeric', minute: '2-digit' })
    const now = new Date()
    if (dayKey(d) === dayKey(now)) return `Today at ${time}`
    const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1)
    if (dayKey(d) === dayKey(yesterday)) return 'Yesterday'
    return `${d.toLocaleDateString('en-US', { ...tz, month: 'short', day: 'numeric' })} at ${time}`
  }

  const trainingBadgeText = trainingProgress && trainingProgress.required > 0
    ? `${trainingProgress.completed}/${trainingProgress.required} Complete`
    : null

  const calloutSubmitDisabled = calloutMode === 'single'
    ? (!calloutDate || !calloutShift || !calloutRole || !calloutReason.trim())
    : (!calloutStartDate || !calloutEndDate || !calloutReason.trim())

  const TABS = [
    ['clock', 'Clock'],
    ['schedule', 'Schedule'],
    ['callout', 'Substitution Requests'],
    ['messages', 'Messages'],
    ...(TASK_TEAMS.includes(profile?.default_role) ? [['tasks', 'Tasks']] : []),
    ['account', 'Account'],
    ...(trainingAvailable ? [['training', 'Training']] : []),
    ...(surveyOpen ? [['feedback', 'Feedback']] : []),
    ...(trainingMaterialAvailable? [['volunteerTrainingView', 'Supplementary Notes']] : []),
    ...(trainingSchedule.length > 0? [['trainees', 'Trainees']] : [])
  ]

  function tabBadge(key) {
    return key === 'messages' ? unreadCount :
      key === 'training' && trainingAvailable && !trainingAcknowledged ? 1 :
      key === 'feedback' && surveyOpen && !surveySubmitted ? 1 : 0
  }

  // Sidebar nav order: Substitution Requests, Tasks, then everything else, then Account last.
  // (Switch View and Sign out are rendered separately, pinned to top/bottom.)
  const sidebarNavItems = (() => {
    const byKey = key => TABS.find(([k]) => k === key)
    const calloutEntry = byKey('callout')
    const tasksEntry   = byKey('tasks')
    const accountEntry = byKey('account')
    const rest = TABS.filter(([k]) => !['callout', 'tasks', 'account', 'clock', 'messages', 'schedule'].includes(k))
    const ordered = [
      ...(calloutEntry ? [calloutEntry] : []),
      ...(tasksEntry ? [tasksEntry] : []),
      ...rest,
      ...(accountEntry ? [accountEntry] : []),
    ]
    return ordered.map(([key, label]) => ({ key, label, badge: tabBadge(key) }))
  })()

  // Each entry is a destination the volunteer page can switch to. Most
  // people match at most one of the admin / clinical / OSSM cases, but an
  // admin whose default_role is also 'OSSM' should see buttons for BOTH
  // the admin page and the OSSM page, so this builds a list rather than
  // picking a single destination.
  const switchViewItems = [
    ...(profile?.role === 'admin' && profile?.default_role !== 'Office Manager'
      ? [{ key: 'admin', label: 'Switch View', onClick: () => { window.location.href = '/admin' } }]
      : profile?.default_role === 'Clinical Supervisor' || profile?.default_role === 'Office Manager'
      ? [{ key: 'clinical-supervisor', label: 'Switch View', onClick: () => { window.location.href = '/clinical-supervisor' } }]
      : []),
    ...(profile?.default_role === 'OSSM'
      ? [{ key: 'ossm', label: 'OSSM View', onClick: () => { window.location.href = '/ossm' } }]
      : []),
  ]

  if (loading) return (
    <div style={{
      minHeight: '100vh',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      background: 'var(--bg)',
      gap: '1rem',
    }}>
      <div style={{ display: 'flex', gap: '6px' }}>
        {[0, 1, 2].map(i => (
          <span
            key={i}
            style={{
              width: 10,
              height: 10,
              borderRadius: '50%',
              background: 'var(--muted)',
              animation: `bounce 1s infinite ${i * 0.15}s`,
            }}
          />
        ))}
      </div>

      <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>
        Loading your page
      </p>

      {/* inject animation keyframes */}
      <style>{`
        @keyframes bounce {
          0%, 100% { transform: translateY(0); opacity: 0.4; }
          50% { transform: translateY(-6px); opacity: 1; }
        }
      `}</style>
    </div>
  )

  const renderOnboardingDocCard = (item) => {
                    const isProfilePicture = item.key === 'profile_picture'
                    const approved       = onboardingChecklist?.[item.key] === true
                    const isRequired     = onboardingRequiredKeys.includes(item.key)
                    // Form documents (parking pass / confidentiality agreement)
                    // are filled out rather than attached, but sit on the same
                    // checklist as everything else.
                    const isForm         = !!item.form
                    const isOptional     = isDocOptional(item.key, onboardingAffiliation, onboardingRole)
                    // An admin checking a document overrides the position-based
                    // "not needed" state — they want that file.
                    const notNeeded      = !approved && isDocNotNeeded(item.key, onboardingAffiliation, onboardingRole)
                    const storedPath     = onboardingChecklist?.[item.urlKey] || null
                    const fileEntry      = onboardingFiles[item.key]
                    const files          = fileEntry?.files || []
                    const uploading      = onboardingUploadingKey === item.key
                    const removing       = onboardingRemovingFile?.itemKey === item.key
                    const rowBusy        = uploading || removing
                    // A stored path with no readable files is an empty
                    // document (removing the last file stores an empty zip) —
                    // treat it as "no file yet".
                    const hasFile        = !!storedPath && (!fileEntry || files.length > 0 || fileEntry.loading || !!fileEntry.error)
                    // A form document is a single PDF, so its name comes straight
                    // off the stored path.
                    const formFileName   = isForm && storedPath ? storedPath.split('/').pop() : null
                    // The "admin approved" badge — status only. The volunteer
                    // can still add/remove files; doing so clears the approval
                    // so an admin re-reviews (enforced server-side by the RPC).
                    const locked         = approved && hasFile
                    const approvedNoFile = approved && !hasFile
                    // Only an in-flight upload/remove blocks the controls —
                    // "not needed" and already-approved items stay usable.
                    const disabled       = rowBusy
                    // "Not needed" and optional items share the muted look:
                    // neutral border, plain surface and a light gray title.
                    // Buttons/fields keep their normal colors and stay
                    // interactive. Only in-flight work dims the controls.
                    const dimmed         = rowBusy
                    // The TB expiration date remains editable after approval and
                    // even when the TB test is not needed for the position.
                    // Changing it clears that approval for admin review.
                    const dateDisabled   = rowBusy
                    const blueCard       = hasFile || approved
                    // Optional and "not needed" cards share the muted look:
                    // neutral border, plain surface and a light gray title.
                    const mutedCard      = (notNeeded || isOptional) && !blueCard
                    const buttonLabel    = uploading
                      ? 'Uploading...'
                      : '+ Attach File'
                    const tbDateValue    = tbExpDraft && tbExpDraft !== 'N/A' && tbExpDraft !== 'expired'
                      ? tbExpDraft
                      : ''

                    return (
                      <div
                        key={item.key}
                        style={{
                          padding: '0.85rem 1rem',
                          borderRadius: '10px',
                          border: `1px solid ${blueCard ? '#0369a155' : mutedCard ? '#d4d8df' : '#9ca3af'}`,
                          background: blueCard ? '#0369a108' : 'var(--surface)',
                          transition: 'all 0.15s',
                          ...(isProfilePicture ? { display: 'flex', alignItems: 'center', gap: '0.85rem' } : {}),
                        }}
                      >
                        <div style={isProfilePicture ? { flex: '1 1 auto', minWidth: 0 } : undefined}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: '0.9rem', fontWeight: blueCard ? 600 : 500, color: mutedCard ? '#858c95' : 'var(--text)' }}>
                            {item.label}
                            {isRequired && <span style={{ color: '#0369a1', fontWeight: 700 }}> *</span>}
                          </span>
                          {isOptional && (
                            <span style={{ padding: '0.12rem 0.45rem', borderRadius: '999px', fontSize: '0.62rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }}>
                              Optional
                            </span>
                          )}
                          {(locked || approvedNoFile) && (
                            <span style={{ padding: '0.12rem 0.45rem', borderRadius: '999px', fontSize: '0.62rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em', background: 'rgba(2,65,107,0.08)', color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.25)' }}>
                              Approved
                            </span>
                          )}
                          {!locked && notNeeded && (
                            <span style={{ padding: '0.12rem 0.45rem', borderRadius: '999px', fontSize: '0.62rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }}>
                              Not needed for your position
                            </span>
                          )}
                        </div>

                        {isForm ? (
                          /* Form documents: no file to attach — the volunteer
                             fills out the form and the PDF it generates is
                             saved for them. Once a form is filled out there is
                             no button row; "Edit" reopens the form. */
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginTop: '0.55rem' }}>
                            {formFileName ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <button
                                  type="button"
                                  onClick={() => openOnboardingFile(item, formFileName)}
                                  title="Open file"
                                  style={{ background: 'none', border: 'none', padding: 0, color: '#0369a1', textDecoration: 'underline', cursor: 'pointer', fontSize: '0.82rem', fontFamily: 'DM Sans, sans-serif', textAlign: 'left', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                >
                                  {formFileName}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openOnboardingForm(item)}
                                  style={{ flexShrink: 0, padding: '0.2rem 0.6rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }}
                                >
                                  Edit
                                </button>
                              </div>
                            ) : (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.4rem', flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  onClick={() => openOnboardingForm(item)}
                                  style={{
                                    padding: '0.35rem 0.75rem',
                                    borderRadius: '6px',
                                    fontSize: '0.75rem',
                                    fontWeight: 600,
                                    fontFamily: 'DM Sans, sans-serif',
                                    cursor: 'pointer',
                                    background: 'var(--surface)',
                                    color: 'var(--muted)',
                                    border: '1px solid var(--border)',
                                  }}
                                >
                                  Fill Out Form
                                </button>
                              </div>
                            )}
                          </div>
                        ) : (
                          <>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginTop: '0.55rem' }}>
                          <input
                            ref={el => { onboardingFileRefs.current[item.key] = el }}
                            type="file"
                            multiple={item.key !== 'profile_picture'}
                            accept={item.key === 'profile_picture' ? '.jpg,.jpeg,.png,.webp,image/*' : '.pdf,.jpg,.jpeg,.png,.webp,image/*'}
                            style={{ display: 'none' }}
                            onChange={e => {
                              const picked = Array.from(e.target.files || [])
                              // The profile picture is a single image — only take
                              // the first pick even if the browser allows several.
                              if (item.key === 'profile_picture') picked.splice(1)
                              if (picked.length) handleOnboardingDocUpload(item, picked)
                              e.target.value = ''
                            }}
                          />

                          {fileEntry?.loading && (
                            <span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontStyle: 'italic' }}>Loading files…</span>
                          )}
                          {fileEntry?.error && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                              <span style={{ fontSize: '0.72rem', color: 'var(--danger)' }}>Couldn't read the uploaded files: {fileEntry.error}</span>
                              <button
                                type="button"
                                onClick={() => handleClearBrokenOnboardingFile(item)}
                                disabled={rowBusy}
                                title="Clear the reference so you can upload a new file"
                                style={{ padding: '0.2rem 0.6rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 500, cursor: rowBusy ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', opacity: rowBusy ? 0.6 : 1 }}
                              >
                                {removing ? 'Clearing...' : 'Remove'}
                              </button>
                            </div>
                          )}

                          {/* One row per file: the file name in blue + Remove.
                              The admin pipeline's "volunteer upload" badge is
                              intentionally not shown here. */}
                          {files.map(f => {
                            const fileRemoving = removing && onboardingRemovingFile?.name === f.name
                            return (
                              <div key={f.name} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <button
                                  type="button"
                                  onClick={() => openOnboardingFile(item, f.name)}
                                  title="Open file"
                                  style={{ background: 'none', border: 'none', padding: 0, color: '#0369a1', textDecoration: 'underline', cursor: 'pointer', fontSize: '0.82rem', fontFamily: 'DM Sans, sans-serif', textAlign: 'left', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                >
                                  {f.name}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveOnboardingFile(item, f.name)}
                                  disabled={disabled}
                                  style={{ flexShrink: 0, padding: '0.2rem 0.6rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 500, cursor: disabled ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', opacity: dimmed ? 0.5 : 1 }}
                                >
                                  {fileRemoving ? 'Removing...' : 'Remove'}
                                </button>
                              </div>
                            )
                          })}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.4rem', flexWrap: 'wrap' }}>
                          {/* The profile picture holds a single file; once one is
                              attached the attach button is hidden. */}
                          {!(item.key === 'profile_picture' && hasFile) && (
                          <button
                            onClick={() => onboardingFileRefs.current[item.key]?.click()}
                            disabled={disabled}
                            style={{
                              padding: '0.35rem 0.75rem',
                              borderRadius: '6px',
                              fontSize: '0.75rem',
                              fontWeight: 600,
                              fontFamily: 'DM Sans, sans-serif',
                              cursor: disabled ? 'not-allowed' : 'pointer',
                              background: 'var(--surface)',
                              color: 'var(--muted)',
                              border: '1px solid var(--border)',
                              opacity: dimmed ? 0.6 : 1,
                            }}
                          >
                            {buttonLabel}
                          </button>
                          )}
                          {item.key === 'tb_test' && (
                            <>
                              <span style={{ fontSize: '0.67rem', color: 'var(--muted)' }}>Expiration Date:</span>
                              <input
                                type="date"
                                value={tbDateValue}
                                onChange={e => setTbExpDraft(e.target.value)}
                                onBlur={e => handleSaveTbExp(e.target.value)}
                                onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
                                disabled={dateDisabled}
                                title="Expiration Date"
                                style={{
                                  width: '140px',
                                  padding: '0.35rem 0.6rem',
                                  borderRadius: '6px',
                                  fontSize: '0.75rem',
                                  fontFamily: 'DM Sans, sans-serif',
                                  background: 'var(--bg)',
                                  color: 'var(--text)',
                                  border: '1px solid var(--border)',
                                  outline: 'none',
                                  boxSizing: 'border-box',
                                  cursor: dateDisabled ? 'not-allowed' : 'text',
                                  opacity: dateDisabled ? 0.6 : 1,
                                }}
                              />
                            </>
                          )}
                        </div>
                          </>
                        )}
                        </div>
                        {isProfilePicture && (
                          <div
                            aria-hidden="true"
                            style={{
                              flexShrink: 0,
                              width: '64px',
                              height: '64px',
                              borderRadius: '50%',
                              overflow: 'hidden',
                              background: '#d4d8df',
                            }}
                          >
                            {onboardingProfilePreview && (
                              <img
                                src={onboardingProfilePreview}
                                alt="Profile picture preview"
                                style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                              />
                            )}
                          </div>
                        )}
                      </div>
                    )
  }

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', padding: '1.5rem', paddingBottom: isMobile ? '5.5rem' : '1.5rem' }}>
      <div style={{ maxWidth: isMobile ? '600px' : '760px', margin: '0 auto' }}>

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
                width: '56px',
                height: '56px',
                cursor: 'pointer',
                padding: '0',
                alignItems: 'center',
              }}
            >
              <span style={{ width: '28px', height: '3px', background: 'var(--text)', borderRadius: '2px' }} />
              <span style={{ width: '28px', height: '3px', background: 'var(--text)', borderRadius: '2px' }} />
              <span style={{ width: '28px', height: '3px', background: 'var(--text)', borderRadius: '2px' }} />
            </button>
            <button
              onClick={() => { handleTabChange('account'); handleLogoTap() }}
              aria-label="Account"
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                width: '48px',
                height: '48px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <img
                src="/logos/logo2-96.webp"
                alt="Account"
                style={{ width: '48px', height: '48px', objectFit: 'contain', borderRadius: '10px' }}
              />
            </button>
          </div>
        ) : (
          <DesktopHeader
            activeTab={tab}
            onSelectTab={handleTabChange}
            otherItems={sidebarNavItems}
            otherOpen={otherMenuOpen}
            onToggleOther={() => setOtherMenuOpen(o => !o)}
            onCloseOther={() => setOtherMenuOpen(false)}
            switchViewItems={switchViewItems}
            onSignOut={handleSignOut}
            unreadCount={unreadCount}
          />
        )}


      { tab === 'volunteerTrainingView' && (
              <VolunteerTrainingView
          profileRoles={profileRoles}
              />
      )}

      { tab === 'trainees' && (
              <Trainees trainingSchedule={trainingSchedule}/>
      )}

        {/* Survey banner — stays pinned at the top for the entire survey
            window, even after submitting, since submissions are anonymous
            and we have no way (and no need) to know who has completed it. */}
        {surveyOpen && !isOnboardingStage && (
          <div
            onClick={() => setTab('feedback')}
            style={{
              marginBottom: '1rem',
              padding: '0.8rem 1.1rem',
              borderRadius: '10px',
              background: 'rgba(2,65,107,0.06)',
              border: '1px solid rgba(2,65,107,0.25)',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
            }}
          >
            <div>
              <p style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--accent)', marginBottom: '0.15rem' }}>
                Volunteer Feedback Survey
              </p>
              <p style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>
                Anonymous &amp; open through Sunday — only needs to be completed once, takes 2-5 minutes.
              </p>
            </div>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </div>
        )}

        {/* ── HOME (CLOCK) TAB ────────────────────────────────────────────── */}
        {tab === 'clock' && (() => {
          const chevron = (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="9 18 15 12 9 6" />
            </svg>
          )
          const iconProps = { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'var(--accent)', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }
          const icons = {
            calendar: <svg {...iconProps}><rect x="4" y="5.5" width="16" height="14" rx="1.5" /><path d="M4 9.5h16" /><path d="M8 3.5v3M16 3.5v3" /></svg>,
            callout: <svg {...iconProps}><path d="M4 10v4h3l7 4V6L7 10H4z" /><path d="M17 9.5a4 4 0 0 1 0 5" /><path d="M19.5 7a7.5 7.5 0 0 1 0 10" /></svg>,
            training: <svg {...iconProps}><path d="M2.5 9.5 12 5l9.5 4.5L12 14 2.5 9.5z" /><path d="M6.5 11.5V16c0 1 2.5 2.5 5.5 2.5s5.5-1.5 5.5-2.5v-4.5" /><path d="M21.5 9.5V14" /></svg>,
            messages: <svg {...iconProps}><path d="M4 5.5h16v11H8l-4 3.5V5.5z" /></svg>,
          }
          const pill = (bg, color) => ({
            display: 'inline-flex', alignItems: 'center', gap: '0.25rem',
            background: bg, color, borderRadius: '100px',
            padding: '0.12rem 0.55rem', fontSize: '0.7rem', fontWeight: 600, whiteSpace: 'nowrap',
          })
          const tile = {
            position: 'relative', textAlign: 'left', cursor: 'pointer',
            background: 'var(--surface)', border: '1.5px solid var(--accent)', borderRadius: '8px',
            padding: '0.7rem 0.75rem', minHeight: '86px',
            display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
            fontFamily: 'DM Sans, sans-serif', color: 'var(--accent)',
          }
          const quickTile = ({ key, icon, label, badge, onClick }) => (
            <button key={key} onClick={onClick} style={tile}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.4rem' }}>
                {icon}
                {badge}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                <span style={{ fontWeight: 600, fontSize: '0.92rem' }}>{label}</span>
                {chevron}
              </div>
            </button>
          )
          const showShiftInfo = scheduleLoaded && todayShifts.length > 0
          const multi = todayShifts.length > 1

          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>

              {/* Clock in / out banner. "Today's Shift" + role only appear when
                  the volunteer is actually scheduled today. Hidden while the
                  volunteer is still in onboarding. */}
              {!isOnboardingStage && (
              <div style={{ ...S.card, background: 'var(--surface)', boxShadow: '0 4px 10px rgba(2,65,107,0.12)', padding: '1.1rem' }}>
                {showShiftInfo && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', marginBottom: '0.9rem' }}>
                    <div style={{ width: '46px', height: '46px', borderRadius: '50%', background: 'rgba(2,65,107,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                      {icons.calendar}
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <p style={{ fontWeight: 700, fontSize: '1rem', color: 'var(--text)', marginBottom: '0.2rem' }}>Today&rsquo;s Shift</p>
                      {todayShifts.map(sh => (
                        <p key={`${sh.shift_time}|${sh.role}`} style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.82rem', color: 'var(--muted)' }}>
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                            <path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z" /><circle cx="12" cy="9.5" r="2.5" />
                          </svg>
                          <span style={{ display: 'flex', flexWrap: 'wrap', columnGap: '0.3rem' }}>
                            {/* Each piece is an unbreakable unit, so a line can only wrap
                                between the role and the time, never inside "10-2" */}
                            <span style={{ whiteSpace: 'nowrap' }}>{sh.role}</span>
                            {multi && <span style={{ whiteSpace: 'nowrap' }}>· {sh.shift_time}</span>}
                          </span>
                        </p>
                      ))}
                    </div>
                  </div>
                )}

                {activeShift ? (
                  <button onClick={handleClockOut} disabled={clockLoading} style={{ width: '100%', padding: '1rem', background: 'var(--danger)', color: '#fff', border: 'none', borderRadius: '10px', fontSize: '1rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>
                    {clockLoading ? 'Processing...' : 'Clock Out'}
                  </button>
                ) : (
                  <button onClick={handleClockIn} disabled={clockLoading} style={{ width: '100%', padding: '1rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '10px', fontSize: '1rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>
                    {clockLoading ? 'Processing...' : 'Clock In'}
                  </button>
                )}

                {(todayTraining.length != 0) && (
                    <div style={{ marginTop: '1rem', padding: '0.75rem 1rem', background: 'rgba(96,165,250,0.12)', border: '1px solid rgba(19, 90, 115, 0.35)', borderRadius: '8px', display: 'flex', justifyContent: 'center', alignItems: 'center', display: 'flex', flexDirection: 'column'}}>
                        {todayTraining.map(row => (
                                <p key={row.id} style={{ fontSize: '0.75rem', color: 'var(--muted)', letterSpacing: '0.05em', marginBottom: '0.2rem' }}>You are assigned to train {row.trainee.full_name} in {row.role} today.</p>
                        ))}
                    </div>)
                }

                {lunchAssignment && (
                  <div style={{ marginTop: '1rem', padding: '0.75rem 1rem', background: 'rgba(96,165,250,0.12)', border: '1px solid rgba(19, 90, 115, 0.35)', borderRadius: '8px' }}>
                    <p style={{ fontSize: '0.75rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.2rem' }}>Your Lunch Slot</p>
                    <p style={{ fontWeight: 600, color: '#02416b', fontSize: '0.95rem' }}>
                      {lunchAssignment.lunch_shift === 1 ? 'Shift 1 · 12:30–1:00 PM' : 'Shift 2 · 1:00–1:30 PM'}
                    </p>
                  </div>
                )}
              </div>
              )}

              {/* Quick actions */}
              {!isOnboardingStage && (
              <div>
                <p style={{ fontWeight: 700, fontSize: '0.95rem', color: 'var(--text)', marginBottom: '0.6rem' }}>Quick Actions</p>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  {quickTile({ key: 'schedule', icon: icons.calendar, label: 'Schedule', onClick: () => handleTabChange('schedule') })}
                  {quickTile({ key: 'callout', icon: icons.callout, label: 'Substitution Request', onClick: () => handleTabChange('callout') })}
                  {quickTile({
                    key: 'training',
                    icon: icons.training,
                    label: 'Training',
                    badge: trainingAvailable && !trainingAcknowledged && (
                      <span
                        aria-label="Weekly training incomplete"
                        style={{ width: '10px', height: '10px', borderRadius: '50%', background: '#02416b', flexShrink: 0, marginTop: '0.1rem' }}
                      />
                    ),
                    onClick: () => trainingAvailable ? setTab('training') : showToast('No weekly training is posted this week.', 'success'),
                  })}
                  {/* Quadrant box: opens the full Messages tab as normal (unfiltered) */}
                  {quickTile({
                    key: 'messages',
                    icon: icons.messages,
                    label: 'Messages',
                    badge: unreadCount > 0 && (
                      <span aria-label="Unread messages" style={{ width: '10px', height: '10px', borderRadius: '50%', background: '#2563eb', flexShrink: 0, marginTop: '0.1rem' }} />
                    ),
                    onClick: () => handleTabChange('messages'),
                  })}
                </div>
              </div>
              )}

              {/* Direct Messages — opens Messages filtered to "Directly to me" */}
              {!isOnboardingStage && (
              <div
                onClick={() => openDirectMessages()}
                style={{ ...S.card, padding: '1.1rem', cursor: 'pointer', background: 'var(--surface)' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', marginBottom: '0.8rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                    {icons.messages}
                    <span style={{ fontWeight: 700, fontSize: '1rem', color: 'var(--accent)' }}>Direct Messages</span>
                  </div>
                  {directUnreadCount > 0 && (
                    <span style={pill('var(--accent)', '#fff')}>{directUnreadCount} New</span>
                  )}
                </div>

                {directPreview.length === 0 ? (
                  <p style={{ fontSize: '0.85rem', color: 'var(--muted)', padding: '0.25rem 0 0.75rem' }}>No new direct messages.</p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {directPreview.map(t => (
                      <div
                        key={t.id}
                        onClick={e => { e.stopPropagation(); openDirectMessages(t.id) }}
                        style={{ display: 'flex', alignItems: 'flex-start', gap: '0.6rem', padding: '0.7rem 0.8rem', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '8px' }}
                      >
                        <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: t.unread ? 'var(--accent)' : 'transparent', marginTop: '0.45rem', flexShrink: 0 }} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '0.5rem' }}>
                            <span style={{ fontWeight: 700, fontSize: '0.9rem', color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {homeDirect.names[t.senderId] || 'Volunteer'}
                            </span>
                            <span style={{ fontSize: '0.72rem', color: 'var(--accent)', whiteSpace: 'nowrap', flexShrink: 0 }}>
                              {formatHomeMessageDate(t.created_at)}
                            </span>
                          </div>
                          <p style={{ fontSize: '0.8rem', color: 'var(--muted)', margin: '0.15rem 0 0.4rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {t.body || (t.hasAttachment ? 'Sent an attachment' : '')}
                          </p>
                          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', border: '1px solid var(--accent)', color: 'var(--accent)', borderRadius: '100px', padding: '0.1rem 0.6rem', fontSize: '0.72rem', fontWeight: 600 }}>
                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 14 4 9 9 4" /><path d="M20 20v-7a4 4 0 0 0-4-4H4" /></svg>
                              Reply
                            </span>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <p style={{ textAlign: 'center', fontWeight: 700, fontSize: '0.88rem', color: 'var(--accent)', marginTop: '0.9rem' }}>
                  View All Messages
                </p>
              </div>
              )}

            {/* ── Affiliation — volunteer-facing Step 1 from the pipeline ── */}
            {onboardingApp?.stage === 'onboarding' && (
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', marginBottom: '0.3rem', flexWrap: 'wrap' }}>
                  <h2 style={{ fontWeight: 600, fontSize: '1.05rem' }}>Affiliation</h2>
                </div>
                <p style={{ fontSize: '0.82rem', color: 'var(--muted)', marginBottom: '0.9rem', lineHeight: 1.5 }}>
                  Choose from the options below how you are affiliated with the clinic.
                </p>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem' }}>
                  {AFFILIATION_OPTIONS.map(opt => {
                    const active = onboardingAffilForm.affiliation === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setOnboardingAffilForm(prev => prev.affiliation === opt.value
                          ? prev
                          : { ...EMPTY_ONBOARDING_AFFILIATION_FORM, affiliation: opt.value })}
                        disabled={onboardingAffilSaving}
                        style={{
                          padding: '0.75rem 1rem',
                          borderRadius: '10px',
                          border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                          background: active ? 'rgba(2,65,107,0.1)' : 'var(--surface)',
                          color: active ? 'var(--accent)' : 'var(--text)',
                          fontWeight: active ? 700 : 400,
                          cursor: onboardingAffilSaving ? 'not-allowed' : 'pointer',
                          fontFamily: 'DM Sans, sans-serif',
                          fontSize: '0.88rem',
                          whiteSpace: 'nowrap',
                          transition: 'all 0.15s',
                          opacity: onboardingAffilSaving ? 0.6 : 1,
                        }}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>

                {onboardingAffilForm.affiliation && (
                  <div style={{ marginTop: '0.85rem' }}>
                    <AffiliationExtras form={onboardingAffilForm} setForm={setOnboardingAffilForm} />
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '0.9rem' }}>
                  <button
                    type="button"
                    onClick={saveOnboardingAffiliation}
                    disabled={onboardingAffilSaving || !isOnboardingAffiliationValid(onboardingAffilForm)}
                    style={{
                      padding: '0.6rem 1.1rem',
                      borderRadius: '8px',
                      border: 'none',
                      background: 'var(--accent)',
                      color: '#fff',
                      fontWeight: 600,
                      fontSize: '0.85rem',
                      fontFamily: 'DM Sans, sans-serif',
                      cursor: (onboardingAffilSaving || !isOnboardingAffiliationValid(onboardingAffilForm)) ? 'not-allowed' : 'pointer',
                      opacity: (onboardingAffilSaving || !isOnboardingAffiliationValid(onboardingAffilForm)) ? 0.55 : 1,
                    }}
                  >
                    {onboardingAffilSaving ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </div>
            )}

            {onboardingApp?.stage === 'onboarding' && (
              <div style={{ marginTop: '1.25rem', paddingTop: '1.25rem', borderTop: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '0.75rem', marginBottom: '0.3rem' }}>
                  <h2 style={{ fontWeight: 600, fontSize: '1.05rem' }}>Onboarding Documents</h2>
                  {onboardingPrefsSaved && (
                    <span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace', whiteSpace: 'nowrap' }}>
                      {onboardingApprovedRequired} / {onboardingRequiredKeys.length} required approved
                    </span>
                  )}
                </div>
                <p style={{ fontSize: '0.82rem', color: 'var(--muted)', marginBottom: '0.9rem', lineHeight: 1.5 }}>
                  {onboardingPrefsSaved
                    ? 'Upload the documents required for your position. An admin will review and approve each file.'
                    : 'Your affiliation and position are still being finalized, so every document type is available. Upload what you have — an admin will review and approve each file.'}
                </p>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  {ONBOARDING_DOCS.filter(i => i.key !== 'profile_picture').map(item => renderOnboardingDocCard(item))}
                </div>
              </div>
            )}

            {onboardingApp?.stage === 'onboarding' && (
              <div style={{ marginTop: '1.25rem', paddingTop: '1.25rem', borderTop: '1px solid var(--border)' }}>
                <h2 style={{ fontWeight: 600, fontSize: '1.05rem', marginBottom: '0.3rem' }}>Profile Picture</h2>
                <p style={{ fontSize: '0.82rem', color: 'var(--muted)', marginBottom: '0.9rem', lineHeight: 1.5 }}>
                  This will be used for your prfile picture on the portal, and your badge picture. Crop the image so your face is in the center.
                </p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  {ONBOARDING_DOCS.filter(i => i.key === 'profile_picture').map(item => renderOnboardingDocCard(item))}
                </div>
              </div>
            )}

              {/* Weekly Training — shows how many required trainings are done */}
              {!isOnboardingStage && (
              <div
                onClick={() => trainingAvailable ? setTab('training') : showToast('No weekly training is posted this week.', 'success')}
                style={{ ...S.card, padding: '1rem 1.1rem', cursor: 'pointer', background: 'var(--surface)', display: 'flex', alignItems: 'center', gap: '0.9rem', position: 'relative' }}
              >
                <div style={{ width: '46px', height: '46px', borderRadius: '50%', background: 'rgba(2,65,107,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  {icons.training}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  {trainingBadgeText && (
                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '0.15rem' }}>
                      <span style={pill('var(--accent)', '#fff')}>
                        {trainingProgress.completed}/{trainingProgress.required} Complete
                        {trainingProgress.percent != null && ` · ${trainingProgress.percent % 1 === 0 ? trainingProgress.percent.toFixed(0) : trainingProgress.percent.toFixed(1)}%`}
                      </span>
                    </div>
                  )}
                  <p style={{ fontWeight: 700, fontSize: '1rem', color: 'var(--accent)' }}>Weekly Training</p>
                  <p style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
                    {!trainingAvailable
                      ? 'No training posted this week'
                      : trainingAcknowledged
                        ? 'This week’s training · Completed'
                        : 'This week’s training · Required'}
                  </p>
                </div>
                {chevron}
              </div>
              )}
            </div>
          )
        })()}

        {tab === 'schedule' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {/* ── Existing recurring schedule ── */}
            <div style={S.card}>
              <h2 style={{ fontWeight: 600, marginBottom: '1.25rem' }}>My Schedule</h2>
              {schedule.length === 0 ? (
                <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>You have no scheduled shifts yet.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {DAYS.map(day => {
                    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
                    const wom = (() => {
                      const d = new Date(today + 'T12:00:00'); let count = 0; const target = d.getDay()
                      const check = new Date(d.getFullYear(), d.getMonth(), 1)
                      while (check <= d) { if (check.getDay() === target) count++; check.setDate(check.getDate() + 1) }
                      return count
                    })()
                    const dayEntries = schedule.filter(s => {
                      if (s.day_of_week !== day.toLowerCase()) return false
                      if (s.start_date && s.start_date > today) return false
                      if (s.end_date   && s.end_date   < today) return false
                      if (s.week_pattern === 'odd'  && wom % 2 !== 1) return false
                      if (s.week_pattern === 'even' && wom % 2 !== 0) return false
                      return true
                    })
                    if (dayEntries.length === 0) return null
                    return (
                      <div key={day} style={{ padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                        <p style={{ fontWeight: 600, textTransform: 'capitalize', marginBottom: '0.6rem' }}>{day}</p>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                          {SHIFTS.map(shift => {
                            const shiftEntries = dayEntries.filter(s => s.shift_time === shift)
                            if (shiftEntries.length === 0) return null
                            return shiftEntries.map(entry => (
                              <div key={entry.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                                <div>
                                  <span style={{ fontSize: '0.9rem' }}>{entry.role}</span>
                                  {entry.week_pattern && entry.week_pattern !== 'every' && (
                                    <span style={{ marginLeft: '0.4rem', fontSize: '0.72rem', background: 'rgba(96,165,250,0.12)', color: '#60a5fa', borderRadius: '4px', padding: '0.1rem 0.35rem' }}>
                                      {entry.week_pattern === 'odd' ? '1st & 3rd week' : '2nd & 4th week'}
                                    </span>
                                  )}
                                  {entry.notes && (
                                    <span style={{ marginLeft: '0.4rem', fontSize: '0.72rem', background: 'rgba(96,165,250,0.12)', color: '#60a5fa', borderRadius: '4px', padding: '0.1rem 0.35rem' }}>
                                      {entry.notes}
                                    </span>
                                  )}
                                </div>
                                <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: 'var(--muted)', background: 'var(--surface)', padding: '0.2rem 0.6rem', borderRadius: '6px', whiteSpace: 'nowrap' }}>
                                  {shift}
                                </span>
                              </div>
                            ))
                          })}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
          {/* The list of trainings this volunteer is giving*/}
          {trainingSchedule.length > 0 && (<>
              <h2 style={{ fontWeight: 600, marginBottom: '1.25rem', marginTop: '1.25rem' }}>Scheduled Trainings</h2>
              {trainingSchedule.length === 0 ? (
                  <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>You have no scheduled shifts yet.</p>
              ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {DAYS.map(day => {
                    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
                    const wom = (() => {
                      const d = new Date(today + 'T12:00:00'); let count = 0; const target = d.getDay()
                      const check = new Date(d.getFullYear(), d.getMonth(), 1)
                      while (check <= d) { if (check.getDay() === target) count++; check.setDate(check.getDate() + 1) }
                      return count
                    })()
                    const dayEntries = trainingSchedule.filter(s => {
                      if (s.day_of_week !== day.toLowerCase()) return false
                      if (s.start_date && s.start_date > today) return false
                      if (s.end_date   && s.end_date   < today) return false
                      if (s.week_pattern === 'odd'  && wom % 2 !== 1) return false
                      if (s.week_pattern === 'even' && wom % 2 !== 0) return false
                      return true
                    })
                    if (dayEntries.length === 0) return null
                    return (
                        <div key={day} style={{ padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                        <p style={{ fontWeight: 600, textTransform: 'capitalize', marginBottom: '0.6rem' }}>{day}</p>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                        {SHIFTS.map(shift => {
                          const shiftEntries = dayEntries.filter(s => s.shift_time === shift)
                          if (shiftEntries.length === 0) return null
                          return shiftEntries.map(entry => (
                              <div key={entry.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                              <div>
                              { entry.trainee && (
                                <span style={{ marginRight: '0.4rem', fontSize: '0.95rem', borderRadius: '4px', padding: '0.1rem 0.35rem' }}>
                                  {entry.trainee.full_name} in <span style={{ fontSize: '0.95rem' }}>{entry.role}</span>
                                </span>
                              )}
                              {entry.week_pattern && entry.week_pattern !== 'every' && (
                                  <span style={{ marginLeft: '0.4rem', fontSize: '0.72rem', background: 'rgba(96,165,250,0.12)', color: '#60a5fa', borderRadius: '4px', padding: '0.1rem 0.35rem' }}>
                                  {entry.week_pattern === 'odd' ? '1st & 3rd week' : '2nd & 4th week'}
                                </span>
                              )}
                            {entry.notes && (
                                <span style={{ marginLeft: '0.4rem', fontSize: '0.72rem', background: 'rgba(96,165,250,0.12)', color: '#60a5fa', borderRadius: '4px', padding: '0.1rem 0.35rem' }}>
                                {entry.notes}
                              </span>
                            )}
                            </div>
                              <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.8rem', color: 'var(--muted)', background: 'var(--surface)', padding: '0.2rem 0.6rem', borderRadius: '6px', whiteSpace: 'nowrap' }}>
                              {shift}
                            </span>
                              </div>
                          ))
                        })}
                      </div>
                        </div>
                    )
                  })}
                </div>
              )}
          </>)}
          </div>



            {MyCallouts.length > 0 && (
              <div style={S.card}>
                <h2 style={{ fontWeight: 600, marginBottom: '1.25rem' }}>
                  Active Substitution Requests
                </h2>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {MyCallouts.map(c => (
                    <div
                      key={c.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '0.75rem 1rem',
                        background: 'var(--bg)',
                        borderRadius: '8px',
                        border: '1px solid var(--border)',
                        gap: '0.75rem',
                        flexWrap: 'wrap',
                      }}
                    >
                      {/* LEFT SIDE (like schedule role + tags) */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                        
                        <span style={{
                          fontFamily: 'DM Mono, monospace',
                          fontSize: '0.85rem',
                          fontWeight: 600,
                          color: 'var(--text)',
                        }}>
                          {new Date(c.callout_date + 'T12:00:00').toLocaleDateString(
                            'en-US',
                            { weekday: 'short', month: 'short', day: 'numeric' }
                          )} {c.shift_time}
                        </span>

                        {c.role && (
                          <span style={{
                            fontSize: '0.78rem',
                            color: 'var(--muted)'
                          }}>
                            {c.role}
                          </span>
                        )}

                        {c.reason && (
                          <span style={{
                            fontSize: '0.72rem',
                            background: 'rgba(96,165,250,0.12)',
                            color: '#60a5fa',
                            borderRadius: '4px',
                            padding: '0.1rem 0.35rem',
                          }}>
                            {c.reason}
                          </span>
                        )}
                      </div>

                      {/* RIGHT SIDE (status-style like schedule shift time) */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>

                        <span style={{
                          fontFamily: 'DM Mono, monospace',
                          fontSize: '0.8rem',
                          color: c.status === 'approved' ? '#02416B' : '#000000',
                          background: c.status === 'approved' ? '#92a6b9' : '#bdbdbd',
                          padding: '0.2rem 0.6rem',
                          borderRadius: '6px',
                          whiteSpace: 'nowrap',
                        }}>
                          {c.status === 'approved' ? 'Approved' : 'Pending'}
                        </span>

                        <button
                          onClick={() => handleCancelCallout(c.id)}
                          style={{ width: '28px', height: '28px', borderRadius: '50%', background: 'transparent', border: '1px solid var(--border)', color: 'var(--muted)', cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, transition: 'border-color 0.15s, color 0.15s' }}
                          onMouseEnter={e => { e.currentTarget.style.borderColor = '#ef4444'; e.currentTarget.style.color = '#ef4444' }}
                          onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = 'var(--muted)' }}
                        >✕</button>

                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── Shifts you're covering ── */}
            {approvedCovers.length > 0 && (
              <div style={{
                borderRadius: '12px',
                border: '1px solid rgba(2,65,107,0.4)',
                background: 'rgba(2,65,107,0.04)',
                overflow: 'hidden',
              }}>
                <div style={{
                  padding: '0.75rem 1.25rem',
                  borderBottom: '1px solid rgba(2,65,107,0.15)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.6rem',
                }}>
                  <span style={{
                    fontSize: '0.7rem', fontWeight: 700, letterSpacing: '0.07em',
                    textTransform: 'uppercase', padding: '0.2rem 0.6rem',
                    borderRadius: '100px', background: 'rgba(2,65,107,0.12)',
                    color: 'var(--accent)', border: '1px solid rgba(2,65,107,0.35)',
                  }}>
                    Covering
                  </span>
                  <span style={{ fontSize: '0.82rem', color: 'var(--accent)', fontWeight: 500 }}>
                    {approvedCovers.length} shift{approvedCovers.length !== 1 ? 's' : ''} you've picked up
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  {approvedCovers.map((r, i) => {
                    const c = r.callout
                    return (
                      <div
                        key={r.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '0.65rem 1.25rem',
                          borderBottom: i < approvedCovers.length - 1 ? '1px solid rgba(2,65,107,0.1)' : 'none',
                          gap: '0.75rem',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                          <span style={{
                            fontFamily: 'DM Mono, monospace', fontSize: '0.85rem',
                            fontWeight: 600, color: 'var(--text)',
                          }}>
                            {new Date(c.callout_date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
                          </span>
                          <span style={{
                            fontFamily: 'DM Mono, monospace', fontSize: '0.78rem',
                            background: 'rgba(2,65,107,0.1)', color: 'var(--accent)',
                            padding: '0.15rem 0.5rem', borderRadius: '6px',
                            border: '1px solid rgba(2,65,107,0.3)',
                          }}>
                            {c.shift_time}
                          </span>
                          {c.role && (
                            <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>{c.role}</span>
                          )}
                        </div>
                        {c.volunteer?.full_name && (
                          <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
                            covering for <span style={{ fontWeight: 600, color: 'var(--text)' }}>{c.volunteer.full_name}</span>
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── CALLOUT TAB ─────────────────────────────────────────────────── */}
        {tab === 'callout' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={S.card}>
              <h2 style={{ fontWeight: 600, marginBottom: '1.25rem' }}>Submit a Substitution Request</h2>
              <form onSubmit={handleCallout} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div>
                  <label style={S.label}>Type</label>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    {[['single','Single Shift'],['range','Date Range']].map(([val, label]) => (
                      <button key={val} type="button"
                        onClick={() => { setCalloutMode(val); setCalloutDate(''); setCalloutShift(''); setCalloutRole(''); setCalloutStartDate(''); setCalloutEndDate('') }}
                        style={{ padding: '0.45rem 0.9rem', borderRadius: '8px', fontSize: '0.85rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: calloutMode === val ? 'var(--accent)' : 'var(--surface)', color: calloutMode === val ? '#fff' : 'var(--muted)', border: calloutMode === val ? 'none' : '1px solid var(--border)' }}>
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {calloutMode === 'single' && <>
                  <div><label style={S.label}>Date you can't make it</label><input type="date" value={calloutDate} onChange={e => setCalloutDate(e.target.value)} required style={S.input} /></div>
                  <div>
                    <label style={S.label}>Shift</label>
                    <select value={calloutShift} onChange={e => {
                      const shift = e.target.value; setCalloutShift(shift)
                      if (calloutDate && shift) {
                        const dn = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday']
                        const d = dn[new Date(calloutDate + 'T12:00:00').getDay()]
                        const m = schedule.find(s => s.day_of_week === d && s.shift_time === shift)
                        if (m?.role) setCalloutRole(m.role)
                      }
                    }} style={S.input}>
                      <option value="">— Select —</option>
                      {SHIFTS.map(s => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={S.label}>Role</label>
                    <select value={calloutRole} onChange={e => setCalloutRole(e.target.value)} required style={S.input}>
                      <option value="">— Select role —</option>
                      {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </div>
                </>}
                {calloutMode === 'range' && <>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                    <div><label style={S.label}>From</label><input type="date" value={calloutStartDate} onChange={e => setCalloutStartDate(e.target.value)} required style={S.input} /></div>
                    <div><label style={S.label}>To</label><input type="date" value={calloutEndDate} onChange={e => setCalloutEndDate(e.target.value)} required style={S.input} /></div>
                  </div>
                  <p style={{ fontSize: '0.82rem', color: 'var(--muted)', lineHeight: 1.5 }}>A substitution request will be submitted for each of your scheduled shifts within this range. Weekends are skipped automatically.</p>
                </>}
                <div><label style={S.label}>Reason <span style={{ color: 'var(--accent)' }}>*</span></label><textarea ref={calloutReasonRef} value={calloutReason} onChange={e => setCalloutReason(e.target.value)} rows={4} placeholder="Let the team know why..." required style={{ ...S.input, resize: calloutFieldSizingSupported ? 'none' : 'vertical', overflowY: 'auto', overflowX: 'hidden', fieldSizing: 'content', minBlockSize: '4lh' }} /></div>
                <button type="submit" disabled={calloutSubmitDisabled || calloutSubmitting} style={{ padding: '0.85rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: (calloutSubmitDisabled || calloutSubmitting) ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', opacity: (calloutSubmitDisabled || calloutSubmitting) ? 0.5 : 1 }}>{calloutSubmitting ? 'Submitting…' : 'Submit Substitution Request'}</button>
              </form>
            </div>

            <div style={S.card}>
              <h2 style={{ fontWeight: 600, marginBottom: '0.4rem' }}>Open Shifts</h2>
              <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginBottom: '1.25rem' }}>Shifts that need coverage — tap to volunteer.</p>
              {calloutLoading ? (
                  <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>
                      Refreshing open shifts…
                  </p>
              ) : openShifts.length === 0 ? <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>No open shifts right now.</p> : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {openShifts.map(c => {
                      const myReq = myCoverRequests.find(r =>
                          c.source === 'callout'
                              ? r.callout_id === c.id
                              : r.callout_id === null &&
                              r.shift_date === c.callout_date &&
                              r.shift_time === c.shift_time &&
                              r.role === c.role
                      )
                      const isClinicOpening = c.source === 'clinic_opening'
                      const isApproved = myReq?.status === 'approved'
                    return (
                      <div key={getOpeningKey(c)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem',
                          background: isClinicOpening
                              ? 'rgba(2,65,107,0.05)'
                              : 'var(--bg)',
                          borderRadius: '8px', border: `1px solid ${isApproved ? 'rgba(74,222,128,0.4)' : 'var(--border)'}`, flexWrap: 'wrap', gap: '0.75rem' }}>
                        <div>
                          <p style={{ fontWeight: 600, fontSize: '0.9rem' }}>{c.callout_date}<span style={{ marginLeft: '0.5rem', fontFamily: 'DM Mono, monospace', fontSize: '0.82rem', color: 'var(--muted)' }}>{c.shift_time}</span></p>
                            {isClinicOpening && (
                                <span style={{ color: 'var(--accent)', fontWeight: 400 }}>
                                    {' · '}
                                    {c.openings} opening{c.openings === 1 ? '' : 's'} available
                                </span>
                            )}
                            <p style={{ color: 'var(--muted)', fontSize: '0.82rem', textTransform: 'capitalize' }}>{c.day_of_week}{c.role ? ` · ${c.role}` : ''}{c.profiles?.full_name ? ` · ${c.profiles.full_name} requested a substitution` : ''}</p>
                        </div>
                        {isApproved
                          ? <span style={{ fontSize: '0.8rem', padding: '0.25rem 0.7rem', borderRadius: '100px', background: 'rgba(74,222,128,0.12)', color: 'var(--accent)', border: '1px solid rgba(74,222,128,0.3)', fontWeight: 600 }}>✓ You're covering</span>
                          : myReq
                            ? <span style={{ fontSize: '0.8rem', padding: '0.25rem 0.7rem', borderRadius: '100px', background: 'rgba(96,165,250,0.1)', color: '#60a5fa', border: '1px solid rgba(96,165,250,0.3)', fontWeight: 500 }}>Requested</span>
                            : <button onClick={() => handleRequestCover(c)} disabled={requestingCoverId === getOpeningKey(c)} style={{ padding: '0.35rem 0.9rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '6px', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{requestingCoverId === getOpeningKey(c) ? '...' : 'I can cover'}</button>}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── MESSAGES TAB ────────────────────────────────────────────────── */}
        {tab === 'messages' && (
          <MessageTab
            user={user}
            profile={profile}
            supabase={supabase}
            showToast={showToast}
            isMobile={isMobile}
            getInboxMessages={getInboxMessages}
            MAX_FILE_SIZE={MAX_FILE_SIZE}
            schedule={schedule}
            onUnreadCountChange={setUnreadCount}
            openMessageId={messageId}
            initialFilter={messagesFilter}
            sheetBottomOffset="calc(76px + env(safe-area-inset-bottom, 0px))"
          />
        )}

        {tab === 'tasks' && TASK_TEAMS.includes(profile?.default_role) && (
          <VolunteerTasks userId={user.id} defaultRole={profile?.default_role} />
        )}

        {/* ── TRAINING TAB ─────────────────────────────────────────────────── */}
        {tab === 'training' && trainingAvailable && (
          <WeeklyTrainingBanner
            userId={user.id}
            roles={trainingRoles}
            weekStart={trainingWeekStart}
            onAcknowledged={() => {
              setTrainingAcknowledged(true)
              loadTrainingProgress()
              setTab('clock')
            }}
          />
        )}

        {/* ── FEEDBACK TAB ─────────────────────────────────────────────────
            Fully anonymous — no userId is passed in, since we no longer
            track who completes the survey. */}
        {tab === 'feedback' && surveyOpen && (
          <BiannualSurvey
            submitted={surveySubmitted}
            onSubmitted={() => setSurveySubmitted(true)}
          />
        )}

        {/* ── ACCOUNT TAB ─────────────────────────────────────────────────── */}
        {tab === 'account' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>

            {/* Profile summary */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '1.25rem' }}>
              <div
                role="button"
                tabIndex={0}
                onClick={() => { if (!avatarUploading) avatarInputRef.current?.click() }}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!avatarUploading) avatarInputRef.current?.click() }
                }}
                onMouseEnter={() => setAvatarHover(true)}
                onMouseLeave={() => setAvatarHover(false)}
                title="Change profile picture"
                style={{
                  position: 'relative',
                  width: 'clamp(72px, 20vw, 100px)',
                  height: 'clamp(72px, 20vw, 100px)',
                  borderRadius: '50%',
                  overflow: 'hidden',
                  flexShrink: 0,
                  background: 'var(--bg)',
                  border: '2px solid var(--accent)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: avatarUploading ? 'default' : 'pointer',
                  fontWeight: 700,
                  fontSize: '2rem',
                  color: 'var(--accent)',
                }}
              >
                {avatarUrl
                  ? <img src={avatarUrl} alt={profile?.full_name || 'Profile picture'} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  : <span>{profile?.full_name?.charAt(0)?.toUpperCase() || '?'}</span>}

                <div style={{
                  position: 'absolute', inset: 0,
                  background: 'rgba(55, 65, 81, 0.6)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  opacity: avatarUploading || avatarHover ? 1 : 0,
                  transition: 'opacity 0.15s ease',
                  pointerEvents: 'none',
                }}>
                  {avatarUploading ? (
                    <span style={{ color: '#e5e7eb', fontSize: '0.7rem', fontWeight: 600 }}>Uploading…</span>
                  ) : (
                    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#e5e7eb" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
                    </svg>
                  )}
                </div>
              </div>
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={e => {
                  const f = e.target.files?.[0]
                  if (f) handleAvatarUpload(f)
                  e.target.value = ''
                }}
              />
              <div>
                <p style={{ fontSize: '1.6rem', fontWeight: 600, color: 'var(--text)', lineHeight: 1 }}>{profile?.full_name || '—'}</p>
              </div>
            </div>

            {/* Hours summary */}
            <div style={{ ...S.card, borderColor: 'var(--accent)', background: 'rgba(2,65,107,0.04)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <p style={{ fontSize: '0.8rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.3rem' }}>Total Hours</p>
                <p style={{ fontSize: '2rem', fontWeight: 700, fontFamily: 'DM Mono, monospace', color: 'var(--accent)', lineHeight: 1 }}>{totalHours()}<span style={{ fontSize: '1rem', fontWeight: 500, marginLeft: '0.25rem', color: 'var(--muted)' }}>hrs</span></p>
              </div>
              <div style={{ textAlign: 'right' }}>
                <p style={{ fontSize: '0.8rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.3rem' }}>Completed Shifts</p>
                <p style={{ fontSize: '2rem', fontWeight: 700, fontFamily: 'DM Mono, monospace', color: 'var(--text)', lineHeight: 1 }}>{accountSummary.completedShifts}</p>
              </div>
            </div>

            {/* Shift history */}
            <div style={{ ...S.card, padding: 0, overflow: 'hidden' }}>
              <button onClick={() => setShowShiftHistory(h => !h)} style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '1rem 1.25rem', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>
                <span style={{ fontWeight: 600, fontSize: '1rem', color: 'var(--text)' }}>Shift History</span>
                <span style={{ color: 'var(--muted)', fontSize: '1.1rem', transform: showShiftHistory ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s' }}>▾</span>
              </button>
              {showShiftHistory && (
                <div style={{ padding: '0 1.25rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {shifts.length === 0 ? <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>No shifts recorded yet.</p> : shifts.map(s => (
                    <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                      <div><p style={{ fontWeight: 500, fontSize: '0.9rem' }}>{formatDate(s.clock_in)}</p><p style={{ color: 'var(--muted)', fontSize: '0.8rem' }}>{formatTime(s.clock_in)} → {formatTime(s.clock_out)}</p></div>
                      <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.9rem', color: s.clock_out ? 'var(--accent)' : 'var(--warn)' }}>{calcHours(s.clock_in, s.clock_out)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Provider credentials */}
            {isProvider && (
              <div style={{ ...S.card, borderColor: 'rgba(125,211,252,0.4)', background: 'rgba(125,211,252,0.03)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
                  <div>
                    <h2 style={{ fontWeight: 600, fontSize: '1rem' }}>My Credentials</h2>
                    <p style={{ color: 'var(--muted)', fontSize: '0.82rem', marginTop: '0.15rem' }}>License &amp; certification expiration dates</p>
                  </div>
                  <button
                    onClick={() => {
                      if (!editingCreds) setCredForm({ license_exp: profile?.license_exp || '', bls_exp: profile?.bls_exp || '', dea_exp: profile?.dea_exp || '', tb_exp: profile?.tb_exp || '' })
                      setEditingCreds(e => !e)
                    }}
                    style={{ padding: '0.4rem 0.9rem', borderRadius: '8px', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: editingCreds ? 'var(--surface)' : 'rgba(125,211,252,0.15)', color: editingCreds ? 'var(--muted)' : '#7dd3fc', border: editingCreds ? '1px solid var(--border)' : '1px solid rgba(125,211,252,0.4)' }}
                  >
                    {editingCreds ? 'Cancel' : 'Update'}
                  </button>
                </div>
                {!editingCreds ? (
                  <ProviderCredCard vol={profile} />
                ) : (
                  <form onSubmit={handleSaveCreds} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: '0.75rem' }}>
                      {PROVIDER_CRED_FIELDS.map(f => (
                        <CredentialInput key={f.key} fieldKey={f.key} label={f.label} value={credForm[f.key] || ''} onChange={val => setCredForm(prev => ({ ...prev, [f.key]: val }))} allowNA={f.key === 'dea_exp'} />
                      ))}
                    </div>
                    <button type="submit" disabled={savingCreds} style={{ padding: '0.85rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: savingCreds ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif' }}>
                      {savingCreds ? 'Saving…' : 'Save Credentials'}
                    </button>
                  </form>
                )}
              </div>
            )}

            {/* Submit hours — disabled for volunteers, available on provider page
            {!isIntern && (
              <SubmitHoursPanel
                supabase={supabase}
                userId={user.id}
                roles={ROLES}
                showToast={showToast}
                defaultRole={profile?.default_role}
              />
            )}
            */}

            {/* Push notifications */}
            <div style={S.card}>
              <h2 style={{ fontWeight: 600, marginBottom: '0.4rem' }}>Notifications</h2>
              <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginBottom: '1.25rem' }}>Get notified about new messages and shift updates.</p>
              <button
                onClick={async () => {
                  setPushLoading(true)
                  if (pushEnabled) { await unsubscribeFromPush(supabase, user.id); setPushEnabled(false) }
                  else { const sub = await subscribeToPush(supabase, user.id); setPushEnabled(!!sub); if (!sub) showToast('Notification permission denied', 'error') }
                  setPushLoading(false)
                }}
                disabled={pushLoading}
                style={{ padding: '0.85rem', width: '100%', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: pushLoading ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', background: pushEnabled ? 'var(--danger)' : 'var(--accent)', color: '#fff' }}
              >
                {pushLoading ? 'Working...' : pushEnabled ? 'Turn off notifications' : 'Turn on notifications'}
              </button>
            </div>

            {/* Change password */}
            <div style={S.card}>
              <h2 style={{ fontWeight: 600, marginBottom: '0.4rem' }}>Change Password</h2>
              <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginBottom: '1.25rem' }}>Must be at least 6 characters.</p>
              <form onSubmit={handleChangePassword} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div><label style={S.label}>New Password</label><input type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)} required placeholder="New password" style={S.input} /></div>
                <div><label style={S.label}>Confirm New Password</label><input type="password" value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} required placeholder="Repeat new password" style={S.input} /></div>
                <button type="submit" disabled={changingPassword || !newPassword || !confirmPassword} style={{ padding: '0.85rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, cursor: changingPassword ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{changingPassword ? 'Updating...' : 'Update Password'}</button>
              </form>
            </div>

          </div>
        )}

        {/* Mobile sidebar */}
        <MobileSidebar
          open={isMobile && sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          navItems={sidebarNavItems}
          activeTab={tab}
          onSelectTab={handleTabChange}
          switchViewItems={switchViewItems}
          onSignOut={handleSignOut}
        />

        {/* Bottom nav — always visible on mobile */}
        {isMobile && (
          <BottomNav activeTab={tab} onSelectTab={handleTabChange} unreadCount={unreadCount} />
        )}

        {/* Onboarding form document (parking pass / confidentiality agreement) */}
        {onboardingFormModal && (() => {
          const formItem = ONBOARDING_FORM_DOCS.find(d => d.key === onboardingFormModal.itemKey)
          if (!formItem) return null
          const today  = new Date().toISOString().slice(0, 10)
          const params = new URLSearchParams({ name: profile?.full_name || '', date: today })
          const src    = `/${formItem.formPage}?${params.toString()}`

          return (
            <div
              style={{ position: 'fixed', inset: 0, zIndex: 1300, background: 'rgba(2,30,55,0.55)', backdropFilter: 'blur(3px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}
              onClick={e => { if (e.target === e.currentTarget && !onboardingFormSaving) setOnboardingFormModal(null) }}
            >
              <div style={{ background: 'var(--surface)', borderRadius: '14px', border: '1px solid var(--border)', boxShadow: '0 8px 48px rgba(2,65,107,0.22)', width: '100%', maxWidth: formItem.formWidth || 760, maxHeight: '92vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.85rem 1.25rem', borderBottom: '1px solid var(--border)', background: 'var(--bg)' }}>
                  <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#02416b', fontFamily: 'DM Sans, sans-serif', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                    {formItem.label}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                    {onboardingFormSaving && <span style={{ fontSize: '0.78rem', color: '#0369a1', fontStyle: 'italic', fontFamily: 'DM Sans, sans-serif' }}>Saving PDF…</span>}
                    <button
                      onClick={() => setOnboardingFormModal(null)}
                      disabled={onboardingFormSaving}
                      style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: onboardingFormSaving ? 'not-allowed' : 'pointer', fontSize: '1.2rem', lineHeight: 1, padding: '0.1rem 0.3rem' }}
                      title="Close"
                    >×</button>
                  </div>
                </div>
                <iframe
                  ref={onboardingFormIframeRef}
                  src={src}
                  title={formItem.label}
                  style={{ flex: 1, border: 'none', minHeight: 600, background: '#f9fafb' }}
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
                />
              </div>
            </div>
          )
        })()}

        {/* Toast */}
        {toast && (
          <div style={{ position: 'fixed', bottom: isMobile ? '4.75rem' : '1.5rem', left: '50%', transform: 'translateX(-50%)', background: toast.type === 'success' ? 'var(--accent)' : 'var(--danger)', color: '#fff', padding: '0.75rem 1.5rem', borderRadius: '100px', fontWeight: 500, fontSize: '0.9rem', boxShadow: '0 4px 20px rgba(0,0,0,0.3)' }}>
            {toast.text}
          </div>
        )}

        {/* Hidden dev credits — triple-tap the header logo on mobile to open */}
        {showCredits && isMobile && (
          <div onClick={() => setShowCredits(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100, padding: '1.5rem', cursor: 'pointer' }}>
            <div onClick={e => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '16px', padding: '2rem 1.75rem', maxWidth: '320px', width: '100%', textAlign: 'center', cursor: 'default' }}>
              <p style={{ fontSize: '0.75rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '0.5rem' }}>Developed by</p>
              <p style={{ fontSize: '1.3rem', fontWeight: 700, color: 'var(--text)', marginBottom: '1.5rem' }}>Joshua Kent <br /> Michael Scott <br /> William Bingham</p>
              <button onClick={() => setShowCredits(false)} style={{ padding: '0.6rem 1.5rem', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, fontSize: '0.85rem', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}>Close</button>
            </div>
          </div>
        )}

        {/* Enable-notifications banner (mobile only) */}
        {showNotifBanner && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1200, padding: '1.5rem' }}>
            <div style={{ background: '#fff', borderRadius: '16px', padding: '1.75rem 1.5rem', maxWidth: '340px', width: '100%', textAlign: 'center', boxShadow: '0 8px 40px rgba(0,0,0,0.35)' }}>
              <p style={{ fontSize: '1rem', fontWeight: 500, color: '#1a1a1a', lineHeight: 1.5, marginBottom: '1.5rem' }}>Enable notifications so you don't miss messages</p>
              <div style={{ display: 'flex', gap: '0.75rem' }}>
                <button onClick={handleNotifBannerEnable} disabled={notifBannerLoading} style={{ flex: 1, padding: '0.75rem', background: '#02416B', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 600, fontSize: '0.9rem', cursor: notifBannerLoading ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif' }}>{notifBannerLoading ? 'Working…' : 'Yes'}</button>
                <button onClick={handleNotifBannerDecline} disabled={notifBannerLoading} style={{ flex: 1, padding: '0.75rem', background: '#fff', color: '#02416B', border: '1px solid #02416B', borderRadius: '8px', fontWeight: 600, fontSize: '0.9rem', cursor: notifBannerLoading ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif' }}>Later</button>
              </div>
            </div>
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
    </div>
  )
}
// ── Default export ──────────────────────────────────────────────────────────
// Wrapped in DebugErrorBoundary so any render-time error becomes visible
// on screen + in the console, instead of silently leaving a blank page.
export default function VolunteerPage() {
  return (
    <DebugErrorBoundary>
      <VolunteerPageInner />
    </DebugErrorBoundary>
  )
}
