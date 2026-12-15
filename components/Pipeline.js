'use client'
import JSZip from 'jszip'
import { useState, useEffect, useRef, useMemo } from 'react'
import { ROLES, SHIFTS, ROLE_SUGGESTIONS, SCHOOLS, MAJORS, AFFILIATION_OPTIONS, getRoleCapacity, MAX_FILE_SIZE } from '../lib/constants'
import { formatSlotFull, formatSlotDayLabel, formatSlotTime, TIMEZONE_LABEL } from '../lib/interview-schedule'
import { useConfirm } from '../lib/ConfirmDialog'
import {
  ONBOARDING_DOCS,
  ONBOARDING_FILE_DOCS,
  ONBOARDING_FORM_DOC_KEYS,
  ONBOARDING_UPLOAD_DOCS,
  getRequiredDocKeys,
  hasSavedOnboardingPrefs,
} from '../lib/onboardingDocs'
import { squareImage } from '../lib/imageUtils'

// ─── Constants ────────────────────────────────────────────────────────────────

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday']

const ALL_SLOTS = DAYS.flatMap(day =>
  SHIFTS.map(shift => ({
    key: `${day}-${shift}`,
    day,
    shift,
    label: `${day.slice(0,3).charAt(0).toUpperCase()}${day.slice(1,3)} ${shift}`
  }))
)

function parseSlotKey(key) {
  const idx   = key.indexOf('-')
  const day   = key.slice(0, idx)
  const shift = key.slice(idx + 1)
  return { day, shift }
}

// ── Application shift-availability helpers ────────────────────────────────
// The volunteer application form stores each shift as its own boolean
// column (e.g. shift_mon_10_2, shift_tue_2_6 — abbreviated day + shift with
// underscores), while the waitlist's preferred_slots/onboard_preferred_slots
// use "monday-10-2" style keys (full day name + shift). These helpers
// translate between the two so an applicant's stated availability can be
// displayed and used to pre-fill those slots.
function shiftColumnKey(day, shift) {
  return `shift_${day.slice(0, 3)}_${shift.replace(/-/g, '_')}`
}

function getStatedAvailability(applicant) {
  return ALL_SLOTS.filter(s => applicant?.[shiftColumnKey(s.day, s.shift)])
}

function formatStatedAvailability(applicant) {
  const slots = getStatedAvailability(applicant)
  return slots.length ? slots.map(s => s.label).join(', ') : null
}

// Joins a text[] application field into a readable string, appending the
// free-text "Other" value (e.g. languages_other, certifications_other,
// skills_other) when "Other" was one of the selections.
function joinWithOther(values, otherValue) {
  if (!values || values.length === 0) return null
  const parts = values.map(v => (v === 'Other' && otherValue ? `Other (${otherValue})` : v))
  return parts.join(', ')
}

// Combines a reference's name + contact info into one display string,
// e.g. "Jane Doe — (801) 555-0100". Returns null if both are empty.
function formatReference(name, contact) {
  if (!name && !contact) return null
  if (name && contact) return `${name} — ${contact}`
  return name || contact
}

const STAGES       = ['applied', 'interview', 'onboarding', 'rejected']
const OFFLOADED_REJECTED_STAGE = 'rejected_offloaded'
const STAGE_LABELS = { applied: 'Applied', interview: 'Interview', onboarding: 'Onboarding', rejected: 'Rejected' }

// Onboarding is expected to be finished within four weeks. Applicants still
// sitting in the onboarding stage after that are flagged as past deadline.
const ONBOARDING_DEADLINE_DAYS = 28
function isPastOnboardingDeadline(applicant) {
  if (applicant?.stage !== 'onboarding' || !applicant.stage_updated_at) return false
  const entered = new Date(applicant.stage_updated_at).getTime()
  if (Number.isNaN(entered)) return false
  return Date.now() - entered >= ONBOARDING_DEADLINE_DAYS * 24 * 60 * 60 * 1000
}

// ── Blue-only palette ─────────────────────────────────────────────────────────
const C = {
  primary:  '#02416b',
  blue:     '#0369a1',
  light:    '#0ea5e9',
  pale:     '#bae6fd',
  muted:    '#7dd3fc',
  warn:     '#0284c7',
  danger:   '#1e40af',
  success:  '#0369a1',
}

const STAGE_COLORS = {
  applied:               C.light,
  interview:             C.warn,
  onboarding:            C.blue,
  onboarding_missionary: C.primary,
  rejected:              C.danger,
}

const EMAIL_STAGES = ['interview', 'onboarding', 'onboarding_missionary', 'rejected']

const TEMPLATE_LABELS = {
  interview:             'Interview Invitation',
  onboarding:            'Onboarding Welcome',
  onboarding_missionary: 'Onboarding — Missionary',
  rejected:              'Rejection Notice',
}

const PROVIDER_CRED_FIELDS = [
  { key: 'license_exp', label: 'License'            },
  { key: 'bls_exp',     label: 'BLS'                },
  { key: 'dea_exp',     label: 'DEA', allowNA: true },
  { key: 'ftca_exp',    label: 'FTCA'               },
  { key: 'tb_exp',      label: 'TB'                 },
]

// ── Onboarding checklist document storage ────────────────────────────────────
// Each checklist item still stores ONE path in onboarding_checklists
// (item.urlKey) pointing at a .zip, which acts as that item's "folder" of
// files. Who uploaded each file is stamped in the zip entry's comment
// ('admin' | 'volunteer'). Entries with no stamp (older uploads) fall back to
// the item's volunteer_uploads flag. A volunteer upload that isn't a zip is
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

// supabase-js reports a failed storage download as the literal string "{}"
// (it JSON-stringifies the Response it never read), which is what showed up as
// "Couldn't read the uploaded files: {}". Pull the real status/body out of the
// wrapped response so the UI actually says why it failed.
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
// fetch — the same access path handleOffload() already uses for these buckets.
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

// Copies the onboarding "Profile Picture" document into the applicant's real
// avatar slot (avatars bucket + profiles.avatar_url). Newest uploads are
// appended to the document archive, so the last image is the one to use.
// Returns the stored avatar path, or null when there is no picture on file.
async function copyOnboardingProfilePicture(supabase, applicantId, volunteerId) {
  const doc = ONBOARDING_DOCS.find(d => d.key === 'profile_picture')
  if (!doc?.bucket || !doc?.urlKey || !volunteerId) return null

  const { data, error } = await supabase
    .from('onboarding_checklists')
    .select(doc.urlKey)
    .eq('applicant_id', applicantId)
    .maybeSingle()
  if (error) throw error

  const storedPath = data?.[doc.urlKey]
  if (!storedPath) return null

  const files  = await readStoredFiles(supabase, doc.bucket, storedPath, false, true)
  const images = files.filter(f => f.data && /^image\//.test(mimeForFileName(f.name)))
  if (images.length === 0) return null

  const photo      = images[images.length - 1]
  const compressed = await squareImage(photo.data)
  const path       = `${volunteerId}/avatar.jpg`
  const { error: uploadError } = await supabase.storage
    .from(AVATAR_BUCKET)
    .upload(path, compressed, {
      upsert: true,
      contentType: 'image/jpeg',
      cacheControl: '3600',
    })
  if (uploadError) throw uploadError

  const { error: dbError } = await supabase
    .from('profiles')
    .update({ avatar_url: path })
    .eq('id', volunteerId)
  if (dbError) throw dbError

  return path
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
const TOTAL_STEPS = 3

// Storage bucket holding applicant resumes. A resume is a single file for
// most applications, but the Recently Added panel can attach more than one —
// those are stored as a zip, with volunteer_applications.resume_url pointing
// at it, exactly like the other onboarding documents.
const RESUME_BUCKET = 'resumes'

// Documents bundled into an applicant's OneDrive archive on offload. Excludes
// the profile picture, which lives in its own bucket and is not an onboarding
// document.
const FILE_CHECKLIST_ITEMS = ONBOARDING_FILE_DOCS.filter(i => i.key !== 'profile_picture')

// Bucket holding a volunteer's real (displayed) profile picture.
const AVATAR_BUCKET = 'avatars'

// Signed avatar URLs keyed by storage path. Reusing the same URL across renders
// lets the browser serve the image from its cache instead of re-downloading it,
// and it keeps us from minting a fresh token on every load. Entries are re-signed
// after AVATAR_URL_TTL_MS so a replaced avatar (same path, new contents) still
// shows up reasonably soon and the URL never approaches its 1-hour expiry.
const AVATAR_URL_TTL_MS = 10 * 60 * 1000
const avatarUrlCache = new Map() // path -> { url, signedAt }

// ─── Preparedness scoring ─────────────────────────────────────────────────────
// Hard-coded 100-pt "preparedness" score for each of the six scored roles,
// computed from the volunteer application. Only roles the applicant listed in
// roles_interested are scored. Every category is capped at its stated maximum,
// and each role's category maximums add up to exactly 100.
//
//   • Certifications / Skills — additive per matched item, then capped
//   • Patient care hours      — linear, full points at PREP_HOURS_FULL_AT hrs
//   • Shift availability      — worth PREP_SHIFT_MAX (20) pts for EVERY role;
//                               linear, 1 of 10 shifts = 1/10 of the points,
//                               10 of 10 = all of the points
//   • Language proficiency    — non-English language(s) × proficiency level
//
// Application values are matched by keyword rather than exact string, so
// "Registered Nurse (RN)" and "RN" both count, "AEMT" never counts as "EMT",
// and minor wording changes in the application form won't silently zero a score.

const PREP_HOURS_FULL_AT = 300
const PREP_SHIFT_MAX = 20   // same weight for every role

// Language: share of the language points earned per proficiency level. The
// application's dropdown offers None / Basic / Conversational / Fluent /
// Native; the highest level found in language_proficiency wins ("None"
// scores 0 even if a language box was ticked). If a non-English language is
// listed but no level was chosen, PREP_LANG_DEFAULT_FACTOR is used.
const PREP_LANG_LEVELS = [
  { factor: 1,    label: 'Native / fluent', re: /\b(native|fluen\w*|bilingual|mother tongue)\b/ },
  { factor: 0.75, label: 'Advanced',        re: /\b(advanced|proficient|professional|fully)\b/ },
  { factor: 0.5,  label: 'Conversational',  re: /\b(conversation\w*|intermediate)\b/ },
  { factor: 0.25, label: 'Basic',           re: /\b(basic|beginner|elementary|limited|novice)\b/ },
  { factor: 0,    label: 'None',            re: /\bnone\b/ },
]
const PREP_LANG_DEFAULT_FACTOR = 0.5

// Matched against normText() output (lowercase, punctuation → spaces).
const PREP_CERT_MATCHERS = {
  RN:   /\brn\b|registered nurse/,
  LPN:  /\blpn\b|licensed practical/,
  MA:   /\b[cr]?ma\b|medical assistant/,
  AEMT: /\baemt\b|advanced emt|advanced emergency medical/,
  EMT:  /\bemt\b|emergency medical tech/,
  CNA:  /\bcna\b|\brna\b|nursing assistant/,   // the application also offers "RNA"; scored the same as CNA
  ACLS: /\bacls\b|advanced cardiac|advanced cardiovascular/,
  BLS:  /\bbls\b|basic life support/,
  CPR:  /\bcpr\b/,
}

const PREP_SKILL_MATCHERS = {
  vitalSigns:     /vital/,
  patientIntake:  /intake/,
  phlebotomy:     /phlebotom|venipuncture/,
  emr:            /\bemr\b|\behr\b|electronic (medical|health) record/,
  medTerminology: /medical terminology|med terminology/,
  medTranslation: /translat|interpret/,
  scheduling:     /schedul|front desk/,
  office:         /microsoft|google workspace|google suite|g suite|office suite/,
  scribing:       /scrib/,
  lab:            /laborator|\blab\b/,
}

const PREP_SKILL_LABELS = {
  vitalSigns:     'Vital Signs',
  patientIntake:  'Patient Intake',
  phlebotomy:     'Phlebotomy/Venipuncture',
  emr:            'EMR',
  medTerminology: 'Medical Terminology',
  medTranslation: 'Medical Translation',
  scheduling:     'Scheduling/Front Desk',
  office:         'Microsoft Office/Google Workspace',
  scribing:       'Medical Scribing',
  lab:            'Laboratory Skills',
}

// Category kinds: 'certs' | 'skills' (pts table + cap), 'hours' | 'shifts' |
// 'language' (max only). Categories are listed in the same order as the spec.
const PREP_ROLES = [
  {
    key: 'intake', role: 'Intake', short: 'Intake', aliases: ['intake'],
    categories: [
      { kind: 'certs', label: 'Certifications', cap: 31, pts: { RN: 31, LPN: 25, MA: 21, AEMT: 19, EMT: 15, CNA: 12, ACLS: 9, BLS: 6, CPR: 4, Other: 3 } },
      { kind: 'skills', label: 'Skills', cap: 22, pts: { vitalSigns: 9, patientIntake: 5, emr: 4, medTerminology: 4 } },
      { kind: 'hours', label: 'Patient care hours', cap: 17 },
      { kind: 'shifts', label: 'Shift availability', cap: PREP_SHIFT_MAX },
      { kind: 'language', label: 'Language proficiency', cap: 10 },
    ],
  },
  {
    key: 'navigator', role: 'Patient Nav.', short: 'Navigator', aliases: ['patient nav', 'patient navigator', 'patient navigators'],
    categories: [
      { kind: 'language', label: 'Language proficiency', cap: 44 },
      { kind: 'skills', label: 'Skills', cap: 26, pts: { medTranslation: 16, patientIntake: 5, scheduling: 5 } },
      { kind: 'shifts', label: 'Shift availability', cap: PREP_SHIFT_MAX },
      { kind: 'certs', label: 'Certifications', cap: 10, pts: { BLS: 6, CPR: 4 } },
    ],
  },
  {
    key: 'support', role: 'Support Center', short: 'Support Ctr', aliases: ['support center', 'support centre'],
    categories: [
      { kind: 'shifts', label: 'Shift availability', cap: PREP_SHIFT_MAX },
      { kind: 'skills', label: 'Skills', cap: 53, pts: { scheduling: 33, office: 13, patientIntake: 7 } },
      { kind: 'language', label: 'Language proficiency', cap: 20 },
      { kind: 'certs', label: 'Certifications', cap: 7, pts: { BLS: 4, CPR: 3 } },
    ],
  },
  {
    key: 'scribe', role: 'Scribe', short: 'Scribe', aliases: ['scribe', 'medical scribe'],
    categories: [
      { kind: 'skills', label: 'Skills', cap: 45, pts: { scribing: 28, medTerminology: 11, emr: 6 } },
      { kind: 'shifts', label: 'Shift availability', cap: PREP_SHIFT_MAX },
      { kind: 'hours', label: 'Patient care hours', cap: 15 },
      { kind: 'certs', label: 'Certifications', cap: 10, pts: { BLS: 6, CPR: 4 } },
      { kind: 'language', label: 'Language proficiency', cap: 10 },
    ],
  },
  {
    key: 'lab', role: 'Lab', short: 'Lab', aliases: ['lab', 'laboratory'],
    categories: [
      { kind: 'skills', label: 'Skills', cap: 28, pts: { phlebotomy: 28, lab: 19 } },
      { kind: 'certs', label: 'Certifications', cap: 29, pts: { MA: 17, RN: 17, LPN: 17, AEMT: 17, CNA: 12, EMT: 12 } },
      { kind: 'hours', label: 'Patient care hours', cap: 13 },
      { kind: 'shifts', label: 'Shift availability', cap: PREP_SHIFT_MAX },
      { kind: 'language', label: 'Language proficiency', cap: 10 },
    ],
  },
  {
    key: 'receptionist', role: 'Receptionist', short: 'Reception', aliases: ['receptionist'],
    categories: [
      { kind: 'shifts', label: 'Shift availability', cap: PREP_SHIFT_MAX },
      { kind: 'skills', label: 'Skills', cap: 60, pts: { scheduling: 39, office: 21 } },
      { kind: 'certs', label: 'Certifications', cap: 7, pts: { BLS: 4, CPR: 3 } },
      { kind: 'language', label: 'Language proficiency', cap: 13 },
    ],
  },
]

// ─── Staffing-need scoring (Applied stage) ────────────────────────────────
// A quick "High / Moderate / Low Staffing Need" read on each applicant,
// based on the same six clinic roles PREP_ROLES already knows how to match
// against roles_interested (Intake, Scribe, Lab, Patient Nav.,
// Receptionist, Support Center):
//   • High     — an open clinic slot exists for a role/day/shift combo the
//                applicant is interested in
//   • Moderate — not High, but fewer than 4 waitlist entries are interested
//                in the same role as the applicant
//   • Low      — neither of the above
const STAFFING_ROLES = PREP_ROLES.map(r => r.role)
const STAFFING_WAITLIST_THRESHOLD = 4

// Every role that can ever need clinic coverage: any role with a capacity
// above zero on any day/shift. Zero-capacity roles (Mental Health,
// Young Support) and roles with no capacity configured at all (e.g.
// Information Systems) can never have an open shift, so they never match.
const MATCH_ROLES = Object.keys(ROLE_SUGGESTIONS).filter(role =>
  DAYS.some(day => SHIFTS.some(shift => (getRoleCapacity(day, shift, role) ?? 0) > 0))
)

// Normalized interests for schedulable roles outside the six scored clinic
// roles (which getApplicantStaffingRoles already covers).
const MATCH_ROLE_ALIASES = {
  'float': 'Float',
  'clinical supervisor': 'Clinical Supervisor',
}

// Roles that should never surface as "open shifts" for an applicant
const OPEN_SHIFT_EXCLUDED_ROLES = new Set(['Clinical Supervisor', 'Float'])

// Canonical schedulable roles the applicant expressed interest in, deduped,
// in the order listed. Extends getApplicantStaffingRoles (left untouched for
// preparedness scoring) with the MATCH_ROLES above.
function getApplicantMatchRoles(applicant) {
  const roles = getApplicantStaffingRoles(applicant)
  const seen = new Set(roles)
  for (const label of prepToList(applicant?.roles_interested).map(normText)) {
    const role = MATCH_ROLE_ALIASES[label]
    if (!role || seen.has(role) || !MATCH_ROLES.includes(role)) continue
    seen.add(role)
    roles.push(role)
  }
  return roles
}

// Canonical clinic roles (matching PREP_ROLES aliases) the applicant expressed
// interest in, deduped, in the order listed.
function getApplicantStaffingRoles(applicant) {
  const interested = prepToList(applicant?.roles_interested).map(normText)
  const roles = []
  const seen = new Set()
  for (const label of interested) {
    const cfg = PREP_ROLES.find(r => r.aliases.includes(label))
    if (!cfg || seen.has(cfg.role)) continue
    seen.add(cfg.role)
    roles.push(cfg.role)
  }
  return roles
}

// Set of "day-shift-role" keys (role limited to MATCH_ROLES — every role the
// schedule can need) that currently have an unfilled clinic slot — mirrors
// the openings math in ClinicOpenings.jsx / Waitlist.js's computeAvailableSlots.
function computeOpenStaffingSlotSet(scheduleRows) {
  const today = new Date().toISOString().split('T')[0]
  const activeRows = (scheduleRows || []).filter(r => r.end_date == null || r.end_date > today)
  const set = new Set()
  for (const day of DAYS) {
    for (const shift of SHIFTS) {
      for (const role of MATCH_ROLES) {
        const required = getRoleCapacity(day, shift, role)
        if (!required) continue
        const slotRows = activeRows.filter(r =>
          r.day_of_week?.toLowerCase().trim() === day &&
          r.shift_time?.toLowerCase().trim()  === shift &&
          r.role                               === role
        )
        const filled = slotRows.reduce((sum, r) => sum + (r.week_pattern === 'every' ? 1 : 0.5), 0)
        if (filled < required) set.add(`${day}-${shift}-${role}`)
      }
    }
  }
  return set
}

// How many waitlist entries are interested in each staffing role. An entry
// with no preferred_roles set is "flexible" and counts toward every role
// (same convention Waitlist.js/computeAvailableSlots uses for empty prefs).
function computeWaitlistRoleCounts(waitlistRows) {
  const counts = {}
  for (const role of MATCH_ROLES) counts[role] = 0
  for (const entry of (waitlistRows || [])) {
    const roles = (entry.preferred_roles?.length > 0) ? entry.preferred_roles : MATCH_ROLES
    for (const role of roles) {
      if (counts[role] !== undefined) counts[role] += 1
    }
  }
  return counts
}

// Returns 'high' | 'moderate' | 'low', or null if the applicant hasn't
// expressed interest in any of the six scored clinic roles.
function getStaffingNeedLevel(applicant, openSlotSet, waitlistCounts) {
  const roles = getApplicantMatchRoles(applicant)
  if (roles.length === 0) return null

  const statedSlots = getStatedAvailability(applicant)
  const slots = statedSlots.length > 0 ? statedSlots : ALL_SLOTS   // no shifts checked = flexible

  const hasOpenSlot = roles.some(role =>
    slots.some(s => openSlotSet.has(`${s.day}-${s.shift}-${role}`))
  )
  if (hasOpenSlot) return 'high'

  const underStaffedWaitlist = roles.some(role => (waitlistCounts[role] ?? 0) < STAFFING_WAITLIST_THRESHOLD)
  if (underStaffedWaitlist) return 'moderate'

  return 'low'
}

// Per-role open day-shift slots matching the applicant's interested role(s)
// + stated shift(s) — [{ role, labels: ['Mon 10-2', ...] }], one entry per
// canonical role even when nothing matches. Empty when the applicant listed
// no recognized clinic roles.
function getOpenShiftLines(applicant, openSlotSet) {
  const roles = getApplicantMatchRoles(applicant)
    .filter(role => !OPEN_SHIFT_EXCLUDED_ROLES.has(role))
  if (roles.length === 0) return []
  const statedSlots = getStatedAvailability(applicant)
  const slots = statedSlots.length > 0 ? statedSlots : ALL_SLOTS
  return roles.map(role => ({
    role,
    labels: slots
      .filter(s => openSlotSet.has(`${s.day}-${s.shift}-${role}`))
      .map(s => s.label),
  }))
}

// Number of unfilled day-shift-role clinic slots matching the applicant's
// interested role(s) + stated shift(s). Same flexible-availability convention
// as getStaffingNeedLevel: no shifts checked = available for all slots.
function countOpenShiftMatches(applicant, openSlotSet) {
  return getOpenShiftLines(applicant, openSlotSet).reduce((n, line) => n + line.labels.length, 0)
}

const STAFFING_NEED_STYLE = {
  high:     { label: 'High Staffing Need',     color: C.primary },
  moderate: { label: 'Moderate Staffing Need', color: C.blue    },
  low:      { label: 'Low Staffing Need',      color: C.muted   },
}

function normText(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

// text[] columns normally arrive as arrays; tolerate a delimited string too.
function prepToList(v) {
  if (Array.isArray(v)) return v
  if (typeof v === 'string') return v.split(/[,;\n]/)
  return []
}

function prepClassifyCerts(applicant) {
  const found = new Set()
  for (const raw of prepToList(applicant?.certifications)) {
    const t = normText(raw)
    if (!t) continue
    if (t === 'other') { found.add('Other'); continue }
    let hits = Object.keys(PREP_CERT_MATCHERS).filter(k => PREP_CERT_MATCHERS[k].test(t))
    if (hits.includes('AEMT')) hits = hits.filter(k => k !== 'EMT')   // "Advanced EMT" is AEMT only
    if (hits.length === 0) found.add('Other')   // a real cert we don't have a tier for
    hits.forEach(k => found.add(k))
  }
  if (normText(applicant?.certifications_other)) found.add('Other')
  return found
}

function prepClassifySkills(applicant) {
  const found = new Set()
  for (const raw of prepToList(applicant?.skills_selected)) {
    const t = normText(raw)
    if (!t) continue
    Object.keys(PREP_SKILL_MATCHERS).forEach(k => { if (PREP_SKILL_MATCHERS[k].test(t)) found.add(k) })
  }
  return found
}

function prepPatientHours(applicant) {
  const n = parseFloat(String(applicant?.patient_care_hours ?? '').replace(/[^0-9.]/g, ''))
  return Number.isFinite(n) && n > 0 ? n : 0
}

// Non-English languages spoken + the proficiency level read from
// language_proficiency. English alone earns nothing.
function prepLanguageContext(applicant) {
  const names = []
  for (const l of prepToList(applicant?.languages_spoken)) {
    const t = normText(l)
    if (!t || t === 'english') continue
    if (t === 'other') { if (!normText(applicant?.languages_other)) names.push('Other') }
    else names.push(String(l).trim())
  }
  if (normText(applicant?.languages_other)) names.push(String(applicant.languages_other).trim())
  if (names.length === 0) {
    for (const l of prepToList(applicant?.languages)) {
      const t = normText(l)
      if (t && t !== 'english') names.push(String(l).trim())
    }
  }
  if (names.length === 0) return { factor: 0, note: 'No non-English language listed' }

  const text = normText(applicant?.language_proficiency)
  const levels = PREP_LANG_LEVELS.filter(lv => lv.re.test(text))
  const best = levels.reduce((a, b) => (!a || b.factor > a.factor ? b : a), null)
  const list = names.join(', ')
  return best
    ? { factor: best.factor, note: `${list} — ${best.label}` }
    : { factor: PREP_LANG_DEFAULT_FACTOR, note: `${list} — level not stated (counted as conversational)` }
}

function prepTrim(n) {
  const r = Math.round(n * 10) / 10
  return Number.isInteger(r) ? String(r) : r.toFixed(1)
}

// Returns one entry per scored role the applicant is interested in, in the
// order they listed them: { key, role, short, total, max, categories: [...] }.
function getPreparednessScores(applicant) {
  const interested = prepToList(applicant?.roles_interested).map(normText)
  if (interested.length === 0) return []

  const ctx = {
    certs:  prepClassifyCerts(applicant),
    skills: prepClassifySkills(applicant),
    hours:  prepPatientHours(applicant),
    shifts: getStatedAvailability(applicant).length,
    lang:   prepLanguageContext(applicant),
  }

  const results = []
  const seen = new Set()
  for (const label of interested) {
    const cfg = PREP_ROLES.find(r => r.aliases.includes(label))
    if (!cfg || seen.has(cfg.key)) continue
    seen.add(cfg.key)

    const categories = cfg.categories.map(cat => {
      let earned = 0, note = ''
      if (cat.kind === 'certs') {
        const matched = Object.keys(cat.pts).filter(k => ctx.certs.has(k))
        earned = Math.min(matched.reduce((s, k) => s + cat.pts[k], 0), cat.cap)
        note = matched.length ? matched.join(', ') : 'None'
      } else if (cat.kind === 'skills') {
        const matched = Object.keys(cat.pts).filter(k => ctx.skills.has(k))
        earned = Math.min(matched.reduce((s, k) => s + cat.pts[k], 0), cat.cap)
        note = matched.length ? matched.map(k => PREP_SKILL_LABELS[k]).join(', ') : 'None'
      } else if (cat.kind === 'hours') {
        earned = cat.cap * Math.min(ctx.hours, PREP_HOURS_FULL_AT) / PREP_HOURS_FULL_AT
        note = ctx.hours ? `${prepTrim(ctx.hours)} hrs (full points at ${PREP_HOURS_FULL_AT})` : 'None reported'
      } else if (cat.kind === 'shifts') {
        earned = cat.cap * Math.min(ctx.shifts, ALL_SLOTS.length) / ALL_SLOTS.length
        note = `${ctx.shifts} of ${ALL_SLOTS.length} shifts`
      } else if (cat.kind === 'language') {
        earned = cat.cap * ctx.lang.factor
        note = ctx.lang.note
      }
      return { label: cat.label, earned, max: cat.cap, note }
    })

    results.push({
      key: cfg.key, role: cfg.role, short: cfg.short,
      total: categories.reduce((s, c) => s + c.earned, 0),
      max: categories.reduce((s, c) => s + c.max, 0),
      categories,
    })
  }
  return results
}

// Same scoring math as getPreparednessScores, but returns every one of the
// six core clinical roles regardless of roles_interested — used by the
// Applied-stage "Compare Applicants" overlay so every applicant lines up
// against the same six columns. `interested` flags roles the applicant
// actually listed, so the overlay can distinguish "scored high because
// they're genuinely prepared" from "scored high but never asked for this role".
function getAllRoleScores(applicant) {
  const ctx = {
    certs:  prepClassifyCerts(applicant),
    skills: prepClassifySkills(applicant),
    hours:  prepPatientHours(applicant),
    shifts: getStatedAvailability(applicant).length,
    lang:   prepLanguageContext(applicant),
  }
  const interestedRoles = new Set(getApplicantStaffingRoles(applicant))

  return PREP_ROLES.map(cfg => {
    const total = cfg.categories.reduce((sum, cat) => {
      let earned = 0
      if (cat.kind === 'certs') {
        const matched = Object.keys(cat.pts).filter(k => ctx.certs.has(k))
        earned = Math.min(matched.reduce((s, k) => s + cat.pts[k], 0), cat.cap)
      } else if (cat.kind === 'skills') {
        const matched = Object.keys(cat.pts).filter(k => ctx.skills.has(k))
        earned = Math.min(matched.reduce((s, k) => s + cat.pts[k], 0), cat.cap)
      } else if (cat.kind === 'hours') {
        earned = cat.cap * Math.min(ctx.hours, PREP_HOURS_FULL_AT) / PREP_HOURS_FULL_AT
      } else if (cat.kind === 'shifts') {
        earned = cat.cap * Math.min(ctx.shifts, ALL_SLOTS.length) / ALL_SLOTS.length
      } else if (cat.kind === 'language') {
        earned = cat.cap * ctx.lang.factor
      }
      return sum + earned
    }, 0)
    return { key: cfg.key, short: cfg.short, total: Math.round(total), interested: interestedRoles.has(cfg.role) }
  })
}

// Blue-palette tiers so a score reads at a glance.
function prepTierColor(total) {
  if (total >= 70) return C.primary
  if (total >= 40) return C.blue
  return C.light
}

// Per-role scores for the applicant detail view (Applied stage only). Nothing
// is shown on the pipeline list. Each role's score is a button; its category
// breakdown stays hidden until that score is clicked (click again to hide).
function PreparednessPanel({ applicant, card, secLabel }) {
  const [openKeys, setOpenKeys] = useState([])
  const scores = getPreparednessScores(applicant)
  if (scores.length === 0) return null

  const toggle = key => setOpenKeys(keys => keys.includes(key) ? keys.filter(k => k !== key) : [...keys, key])
  const openScores = scores.filter(s => openKeys.includes(s.key))

  return (
    <div style={{ ...card, padding: '1rem 1.25rem' }}>
      <p style={secLabel}>Preparedness</p>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
        {scores.map(s => {
          const color  = prepTierColor(s.total)
          const isOpen = openKeys.includes(s.key)
          return (
            <button key={s.key} type="button" onClick={() => toggle(s.key)} aria-expanded={isOpen}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.78rem', padding: '0.25rem 0.7rem', borderRadius: '100px', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: color + (isOpen ? '26' : '14'), color, border: `1px solid ${color}${isOpen ? '99' : '44'}`, whiteSpace: 'nowrap' }}>
              {s.short}
              <span style={{ fontFamily: 'DM Mono, monospace', fontWeight: 700 }}>{Math.round(s.total)}</span>
              <span style={{ fontSize: '0.6rem', opacity: 0.7 }}>{isOpen ? '▾' : '▸'}</span>
            </button>
          )
        })}
      </div>

      {openScores.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: '0.75rem', marginTop: '0.9rem' }}>
          {openScores.map(s => {
            const color = prepTierColor(s.total)
            return (
              <div key={s.key} style={{ padding: '0.75rem 0.9rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '0.6rem' }}>
                  <p style={{ fontWeight: 600, fontSize: '0.9rem' }}>{s.role}</p>
                  <p style={{ fontFamily: 'DM Mono, monospace', fontWeight: 700, fontSize: '1rem', color }}>
                    {Math.round(s.total)}<span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontWeight: 500 }}>/{s.max}</span>
                  </p>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {s.categories.map(c => (
                    <div key={c.label}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem' }}>
                        <span>{c.label}</span>
                        <span style={{ fontFamily: 'DM Mono, monospace', color: 'var(--muted)' }}>{prepTrim(c.earned)}/{c.max}</span>
                      </div>
                      <div style={{ height: 4, borderRadius: 2, background: 'var(--border)', marginTop: '0.2rem', overflow: 'hidden' }}>
                        <div style={{ height: '100%', width: `${c.max ? (c.earned / c.max) * 100 : 0}%`, background: color, borderRadius: 2 }} />
                      </div>
                      <p style={{ fontSize: '0.68rem', color: 'var(--muted)', marginTop: '0.15rem', lineHeight: 1.4 }}>{c.note}</p>
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ─── Slot picker ──────────────────────────────────────────────────────────────
function SlotPicker({ selected, onChange }) {
  const toggle = (key) =>
    onChange(selected.includes(key) ? selected.filter(k => k !== key) : [...selected, key])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
      <div style={{ display: 'grid', gridTemplateColumns: `120px repeat(${SHIFTS.length}, 1fr)`, gap: '0.35rem', alignItems: 'center' }}>
        <div />
        {SHIFTS.map(s => (
          <div key={s} style={{ textAlign: 'center', fontSize: '0.72rem', fontWeight: 700, color: C.muted, fontFamily: 'DM Mono, monospace', letterSpacing: '0.04em' }}>{s}</div>
        ))}
      </div>
      {DAYS.map(day => (
        <div key={day} style={{ display: 'grid', gridTemplateColumns: `120px repeat(${SHIFTS.length}, 1fr)`, gap: '0.35rem', alignItems: 'center' }}>
          <div style={{ fontSize: '0.8rem', fontWeight: 500, color: 'var(--text)', textTransform: 'capitalize', paddingRight: '0.5rem' }}>{day}</div>
          {SHIFTS.map(shift => {
            const key    = `${day}-${shift}`
            const active = selected.includes(key)
            return (
              <button
                key={key}
                type="button"
                onClick={() => toggle(key)}
                style={{
                  padding: '0.5rem 0.25rem',
                  borderRadius: '8px',
                  border: `1px solid ${active ? C.blue + '88' : 'var(--border)'}`,
                  background: active ? C.blue + '1a' : 'var(--bg)',
                  color: active ? C.blue : 'var(--muted)',
                  fontWeight: active ? 700 : 400,
                  fontSize: '0.72rem',
                  cursor: 'pointer',
                  fontFamily: 'DM Mono, monospace',
                  transition: 'all 0.12s',
                  textAlign: 'center',
                }}
              >
                {active ? '✓' : '○'}
              </button>
            )
          })}
        </div>
      ))}
      <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', paddingTop: '0.25rem' }}>
        <button type="button" onClick={() => onChange(ALL_SLOTS.map(s => s.key))} style={{ padding: '0.25rem 0.65rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }}>All</button>
        <button type="button" onClick={() => onChange([])} style={{ padding: '0.25rem 0.65rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }}>None</button>
        {SHIFTS.map(shift => (
          <button key={shift} type="button"
            onClick={() => {
              const shiftKeys = DAYS.map(d => `${d}-${shift}`)
              const allOn     = shiftKeys.every(k => selected.includes(k))
              onChange(allOn ? selected.filter(k => !shiftKeys.includes(k)) : [...new Set([...selected, ...shiftKeys])])
            }}
            style={{ padding: '0.25rem 0.65rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Mono, monospace', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }}
          >All {shift}</button>
        ))}
      </div>
    </div>
  )
}

// ─── Role picker ──────────────────────────────────────────────────────────────
function RolePicker({ selected, onChange }) {
  const toggle = (r) => onChange(selected.includes(r) ? selected.filter(x => x !== r) : [...selected, r])
  return (
    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
      {ROLES.map(r => {
        const active = selected.includes(r)
        return (
          <button key={r} type="button" onClick={() => toggle(r)} style={{ padding: '0.35rem 0.8rem', borderRadius: '100px', fontSize: '0.78rem', fontWeight: active ? 600 : 400, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', border: `1px solid ${active ? C.blue + '66' : 'var(--border)'}`, background: active ? C.blue + '18' : 'var(--bg)', color: active ? C.blue : 'var(--muted)', transition: 'all 0.12s' }}>{r}</button>
        )
      })}
    </div>
  )
}

// ─── WelcomePacketManager ─────────────────────────────────────────────────────
// Lifted out of Pipeline so React never remounts it during parent re-renders.
function WelcomePacketManager({ supabase, msg, outlineBtn, solidBtn, secLabel, card }) {
  const [packetPath, setPacketPath] = useState(null)
  const [uploading,  setUploading]  = useState(false)
  const ref = useRef(null)

  useEffect(() => { loadPacketMeta() }, [])

  async function loadPacketMeta() {
    const { data } = await supabase
      .from('email_templates')
      .select('welcome_packet_path')
      .eq('stage', 'onboarding')
      .maybeSingle()
    if (data?.welcome_packet_path) setPacketPath(data.welcome_packet_path)
  }

  async function handleUpload(file) {
    setUploading(true)
    const path = `welcome_packet.pdf`
    const { error } = await supabase.storage
      .from('onboarding-assets')
      .upload(path, file, { upsert: true, contentType: 'application/pdf' })
    if (error) { msg(error.message, 'error'); setUploading(false); return }

    await supabase
      .from('email_templates')
      .update({ welcome_packet_path: path })
      .eq('stage', 'onboarding')

    setPacketPath(path)
    msg('Welcome packet updated')
    setUploading(false)
  }

  async function viewCurrent() {
    const { data } = await supabase.storage
      .from('onboarding-assets')
      .createSignedUrl(packetPath, 60)
    if (data?.signedUrl) window.open(data.signedUrl, '_blank')
  }

  return (
    <div style={{
      ...card,
      padding: '1rem 1.25rem',
      borderColor: C.blue + '44',
      background: C.blue + '06',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: '0.75rem',
      marginBottom: '0.5rem',
    }}>
      <div>
        <p style={{ ...secLabel, marginBottom: '0.2rem', color: C.blue }}>
          Welcome Packet Attachment
        </p>
        <p style={{ fontSize: '0.8rem', color: 'var(--muted)', lineHeight: 1.5 }}>
          {packetPath
            ? 'A PDF is attached to every onboarding email automatically (both standard and missionary).'
            : 'No packet uploaded yet — onboarding emails will send without an attachment.'}
        </p>
      </div>
      <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexShrink: 0 }}>
        {packetPath && (
          <button onClick={viewCurrent} style={outlineBtn(C.blue)}>
            View Current ↗
          </button>
        )}
        <input
          ref={ref}
          type="file"
          accept=".pdf"
          style={{ display: 'none' }}
          onChange={e => {
            const f = e.target.files?.[0]
            if (f) handleUpload(f)
            e.target.value = ''
          }}
        />
        <button
          onClick={() => ref.current?.click()}
          disabled={uploading}
          style={solidBtn(C.blue, uploading)}
        >
          {uploading ? 'Uploading...' : packetPath ? 'Replace Packet' : '+ Upload Packet'}
        </button>
      </div>
    </div>
  )
}

// ─── EmailTemplatesTab ────────────────────────────────────────────────────────
// Lifted out of Pipeline so React never remounts it during parent re-renders.
function EmailTemplatesTab({
  supabase, profile,
  templatesLoading, templates, setTemplates,
  templateDrafts, setTemplateDrafts,
  activeTemplate, setActiveTemplate,
  savingTemplate, saveTemplate, updateDraft,
  card, inputStyle, labelStyle, secLabel,
  solidBtn, ghostBtn, outlineBtn, msg,
}) {
  if (templatesLoading) return <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>Loading templates...</p>

  const draft   = templateDrafts[activeTemplate] || templates[activeTemplate] || { subject: '', body: '' }
  const isDirty = JSON.stringify(draft) !== JSON.stringify(templates[activeTemplate] || {})

  // Preview: replace placeholders with sample values
  const senderPreview   = profile?.full_name || 'Your Name'
  const schedulingPreview = 'https://yourapp.com/schedule/sample-token-1234'
  const previewSubject = (draft.subject || '')
    .replace(/\{\{name\}\}/g, 'Jane Doe')
    .replace(/\{\{email\}\}/g, 'jane@example.com')
    .replace(/\{\{sender_name\}\}/g, senderPreview)
    .replace(/\{\{scheduling_link\}\}/g, schedulingPreview)
  const previewBody    = (draft.body    || '')
    .replace(/\{\{name\}\}/g, 'Jane Doe')
    .replace(/\{\{email\}\}/g, 'jane@example.com')
    .replace(/\{\{sender_name\}\}/g, senderPreview)
    .replace(/\{\{scheduling_link\}\}/g, schedulingPreview)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>

      <WelcomePacketManager
        supabase={supabase}
        msg={msg}
        outlineBtn={outlineBtn}
        solidBtn={solidBtn}
        secLabel={secLabel}
        card={card}
      />

      {/* Stage selector pills */}
      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
        {EMAIL_STAGES.map(stage => {
          const color   = STAGE_COLORS[stage]
          const active  = activeTemplate === stage
          const hasDiff = JSON.stringify(templateDrafts[stage]) !== JSON.stringify(templates[stage] || {})
          return (
            <button
              key={stage}
              onClick={() => setActiveTemplate(stage)}
              style={{
                padding: '0.45rem 0.9rem', borderRadius: '8px', fontSize: '0.82rem',
                fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif',
                background: active ? color + '18' : 'var(--surface)',
                color: active ? color : 'var(--muted)',
                border: active ? `1px solid ${color}55` : '1px solid var(--border)',
                display: 'flex', alignItems: 'center', gap: '0.4rem',
              }}
            >
              {TEMPLATE_LABELS[stage]}
              {hasDiff && <span style={{ width: 6, height: 6, borderRadius: '50%', background: color, display: 'inline-block' }} />}
            </button>
          )
        })}
      </div>

      {/* Editor + Preview side by side */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', alignItems: 'start' }}>

        {/* Left: editor */}
        <div style={{ ...card, padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <p style={{ ...secLabel, color: STAGE_COLORS[activeTemplate], marginBottom: 0 }}>
              {TEMPLATE_LABELS[activeTemplate]}
            </p>
            <span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace' }}>
              Use {'{{name}}'}, {'{{email}}'}, {'{{sender_name}}'}
              {activeTemplate === 'interview' && <>, {'{{scheduling_link}}'}</>}
            </span>
          </div>

          <div>
            <label style={labelStyle}>Subject line</label>
            <input
              value={draft.subject}
              onChange={e => updateDraft(activeTemplate, 'subject', e.target.value)}
              placeholder="Subject…"
              style={inputStyle}
            />
          </div>

          <div>
            <label style={labelStyle}>Body</label>
            <textarea
              value={draft.body}
              onChange={e => updateDraft(activeTemplate, 'body', e.target.value)}
              placeholder="Email body…"
              rows={14}
              style={{ ...inputStyle, resize: 'vertical', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}
            />
          </div>

          <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', alignItems: 'center' }}>
            {isDirty && (
              <button
                onClick={() => setTemplateDrafts(prev => ({ ...prev, [activeTemplate]: templates[activeTemplate] || { subject: '', body: '' } }))}
                style={ghostBtn()}
              >
                Discard
              </button>
            )}
            <button
              onClick={() => saveTemplate(activeTemplate)}
              disabled={savingTemplate || !isDirty}
              style={solidBtn(STAGE_COLORS[activeTemplate], savingTemplate || !isDirty)}
            >
              {savingTemplate ? 'Saving...' : 'Save Template'}
            </button>
          </div>
        </div>

        {/* Right: preview */}
        <div style={{ ...card, padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem', background: 'var(--bg)' }}>
          <p style={{ ...secLabel, marginBottom: 0 }}>Preview — sample applicant</p>

          {/* Email chrome mockup */}
          <div style={{ border: '1px solid var(--border)', borderRadius: '10px', overflow: 'hidden', fontSize: '0.85rem' }}>
            {/* Header */}
            <div style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--border)', background: 'var(--surface)' }}>
              <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.3rem' }}>
                <span style={{ color: 'var(--muted)', fontSize: '0.78rem', minWidth: 50 }}>To</span>
                <span style={{ fontSize: '0.78rem' }}>Jane Doe &lt;jane@example.com&gt;</span>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <span style={{ color: 'var(--muted)', fontSize: '0.78rem', minWidth: 50 }}>Subject</span>
                <span style={{ fontSize: '0.78rem', fontWeight: 600 }}>{previewSubject || <em style={{ opacity: 0.5 }}>No subject</em>}</span>
              </div>
            </div>
            {/* Body */}
            <div style={{ padding: '1rem', background: 'var(--surface)', whiteSpace: 'pre-wrap', lineHeight: 1.7, fontSize: '0.85rem', color: 'var(--text)', minHeight: 200 }}>
              {previewBody || <span style={{ color: 'var(--muted)', fontStyle: 'italic' }}>No body yet</span>}
            </div>
          </div>

          <p style={{ fontSize: '0.75rem', color: 'var(--muted)', lineHeight: 1.5 }}>
            This email is sent automatically when an applicant is moved to <strong>{STAGE_LABELS[activeTemplate]}</strong>.
          </p>
        </div>
      </div>
    </div>
  )
}

// ─── CalendarTab ──────────────────────────────────────────────────────────────
// Lifted out of Pipeline so React never remounts it during parent re-renders.
// Admin-facing view of the interview self-scheduling system: shows booked
// appointments (however they were booked — by the applicant themselves via
// their link, or manually by an admin on the applicant's detail page), lets
// staff carve out blackout windows, and surfaces each interview-stage
// applicant's personal scheduling link so it can be copied into an email.
function CalendarTab({
  supabase, profile, applicants,
  card, inputStyle, labelStyle, secLabel,
  solidBtn, ghostBtn, outlineBtn, msg, audit,
}) {
  const [appointments,   setAppointments]   = useState([])
  const [blocked,        setBlocked]        = useState([])
  const [loading,        setLoading]        = useState(true)
  const [cancellingId,   setCancellingId]   = useState(null)
  const [deletingId,     setDeletingId]     = useState(null)
  const [copiedToken,    setCopiedToken]    = useState(null)

  const EMPTY_BLOCK_FORM = { startDate: '', startTime: '', endDate: '', endTime: '', reason: '' }
  const [blockForm,  setBlockForm]  = useState(EMPTY_BLOCK_FORM)
  const [savingBlock, setSavingBlock] = useState(false)

  // Manual interview scheduling (admin picks an applicant + a date/time directly)
  const EMPTY_MANUAL_FORM = { applicantId: '', date: '', time: '' }
  const [manualForm,      setManualForm]      = useState(EMPTY_MANUAL_FORM)
  const [schedulingManual, setSchedulingManual] = useState(false)

  useEffect(() => { load() }, [])

  async function load() {
    setLoading(true)
    const [{ data: appts, error: apptErr }, { data: blocks, error: blockErr }] = await Promise.all([
      supabase
        .from('interview_appointments')
        .select('id, applicant_id, scheduled_at, status, source, volunteer_applications ( full_name, email, stage )')
        .eq('status', 'booked')
        .order('scheduled_at', { ascending: true }),
      supabase
        .from('interview_blocked_times')
        .select('id, start_at, end_at, reason')
        .order('start_at', { ascending: true }),
    ])
    if (apptErr)  console.error('load appointments failed:', apptErr)
    if (blockErr) console.error('load blocked times failed:', blockErr)
    setAppointments(appts ?? [])
    setBlocked(blocks ?? [])
    setLoading(false)
  }

  async function cancelAppointment(appt) {
    setCancellingId(appt.id)

    const { error } = await supabase.from('interview_appointments').delete().eq('id', appt.id)
    if (error) {
      msg(`Failed to cancel: ${error.message}`, 'error')
      setCancellingId(null)
      return
    }

    // Clear the applicant's cached scheduled time so the Pipeline tab no
    // longer shows or gates on an interview that no longer exists.
    const { error: applicantError } = await supabase.from('volunteer_applications')
      .update({ interview_scheduled_at: null })
      .eq('id', appt.applicant_id)
    if (applicantError) console.error('failed to clear interview_scheduled_at:', applicantError)

    await audit(
      'interview_appointment_cancelled',
      'applicant',
      appt.applicant_id,
      appt.volunteer_applications?.full_name,
      `interview scheduled for ${formatSlotFull(appt.scheduled_at)} was cancelled and removed`
    )

    msg('Interview cancelled')
    await load()
    setCancellingId(null)
  }

  async function scheduleManual() {
    if (!manualForm.applicantId || !manualForm.date) return
    setSchedulingManual(true)
    const iso = manualForm.time
      ? new Date(`${manualForm.date}T${manualForm.time}`).toISOString()
      : new Date(`${manualForm.date}T00:00`).toISOString()

    const { error: apptError } = await supabase.from('interview_appointments').insert({
      applicant_id: manualForm.applicantId,
      scheduled_at: iso,
      status:       'booked',
      source:       'admin',
    })
    if (apptError) {
      msg(`Failed to schedule: ${apptError.message}`, 'error')
      setSchedulingManual(false)
      return
    }

    // Keep the applicant record's cached scheduled time in sync (used to gate
    // moving an applicant to onboarding on the Pipeline tab).
    const { error: applicantError } = await supabase.from('volunteer_applications')
      .update({ interview_scheduled_at: iso })
      .eq('id', manualForm.applicantId)
    if (applicantError) msg(`Interview booked, but failed to update applicant record: ${applicantError.message}`, 'error')
    else msg('Interview scheduled')

    setManualForm(EMPTY_MANUAL_FORM)
    await load()
    setSchedulingManual(false)
  }

  async function addBlock() {
    if (!blockForm.startDate || !blockForm.endDate) return
    const start = new Date(`${blockForm.startDate}T${blockForm.startTime || '00:00'}`)
    const end   = new Date(`${blockForm.endDate}T${blockForm.endTime || '23:59'}`)
    if (end <= start) { msg('End time must be after start time.', 'error'); return }

    setSavingBlock(true)
    const { error } = await supabase.from('interview_blocked_times').insert({
      start_at:   start.toISOString(),
      end_at:     end.toISOString(),
      reason:     blockForm.reason || null,
      created_by: profile?.id ?? null,
    })
    if (error) msg(`Failed to add blocked time: ${error.message}`, 'error')
    else { msg('Blocked time added'); setBlockForm(EMPTY_BLOCK_FORM); await load() }
    setSavingBlock(false)
  }

  async function deleteBlock(id) {
    setDeletingId(id)
    const { error } = await supabase.from('interview_blocked_times').delete().eq('id', id)
    if (error) msg(`Failed to remove blocked time: ${error.message}`, 'error')
    else { msg('Blocked time removed'); await load() }
    setDeletingId(null)
  }

  function copyLink(token) {
    const url = `${window.location.origin}/schedule/${token}`
    navigator.clipboard.writeText(url).then(() => {
      setCopiedToken(token)
      setTimeout(() => setCopiedToken(t => (t === token ? null : t)), 2000)
    })
  }

  // Group appointments by local calendar day for display
  function groupByDay(list) {
    const byDay = new Map()
    for (const a of list) {
      const key = formatSlotDayLabel(a.scheduled_at)
      if (!byDay.has(key)) byDay.set(key, [])
      byDay.get(key).push(a)
    }
    return Array.from(byDay.entries())
  }

  const now = new Date()
  // Only surface appointments for applicants still in the interview stage —
  // once an applicant moves on (onboarding, rejected, back to applied), their
  // slot is hidden here even though the row itself is left alone in the DB.
  const visibleAppointments = appointments.filter(a => a.volunteer_applications?.stage === 'interview')
  const upcomingAppointments = visibleAppointments.filter(a => new Date(a.scheduled_at) >= now)
  const lapsedAppointments   = visibleAppointments
    .filter(a => new Date(a.scheduled_at) < now)
    .sort((a, b) => new Date(b.scheduled_at) - new Date(a.scheduled_at)) // most recently lapsed first

  const upcomingDays = groupByDay(upcomingAppointments)
  const lapsedDays   = groupByDay(lapsedAppointments)

  const interviewApplicants = (applicants || []).filter(a => a.stage === 'interview')

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>

      {/* ── Upcoming interviews ── */}
      <div style={card}>
        <p style={secLabel}>Upcoming Interviews <span style={{ opacity: 0.7 }}>({TIMEZONE_LABEL})</span></p>
        {loading ? (
          <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>Loading...</p>
        ) : upcomingDays.length === 0 ? (
          <p style={{ color: 'var(--muted)', fontSize: '0.85rem', fontStyle: 'italic' }}>No interviews booked yet.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {upcomingDays.map(([day, appts]) => (
              <div key={day}>
                <p style={{ fontSize: '0.78rem', fontWeight: 700, color: C.blue, marginBottom: '0.5rem' }}>{day}</p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {appts.map(a => (
                    <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.65rem 0.9rem', borderRadius: '8px', border: '1px solid var(--border)', background: 'var(--bg)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                        <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.85rem', fontWeight: 600, color: C.primary, minWidth: 84 }}>{formatSlotTime(a.scheduled_at)}</span>
                        <div>
                          <p style={{ fontWeight: 500, fontSize: '0.88rem' }}>{a.volunteer_applications?.full_name ?? '—'}</p>
                          <p style={{ fontSize: '0.76rem', color: 'var(--muted)' }}>{a.volunteer_applications?.email}</p>
                        </div>
                        <span style={{ fontSize: '0.65rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: (a.source === 'self' ? C.light : C.muted) + '18', color: a.source === 'self' ? C.light : 'var(--muted)', border: `1px solid ${a.source === 'self' ? C.light : 'var(--muted)'}44`, fontWeight: 600 }}>
                          {a.source === 'self' ? 'self-booked' : 'admin'}
                        </span>
                      </div>
                      <button onClick={() => cancelAppointment(a)} disabled={cancellingId === a.id} style={ghostBtn()}>
                        {cancellingId === a.id ? 'Cancelling...' : 'Cancel'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Lapsed interviews (scheduled time has passed but appointment is still "booked") ── */}
      <div style={card}>
        <p style={secLabel}>Lapsed Interviews <span style={{ opacity: 0.7 }}>({TIMEZONE_LABEL})</span></p>
        {loading ? (
          <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>Loading...</p>
        ) : lapsedDays.length === 0 ? (
          <p style={{ color: 'var(--muted)', fontSize: '0.85rem', fontStyle: 'italic' }}>No lapsed interviews.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {lapsedDays.map(([day, appts]) => (
              <div key={day}>
                <p style={{ fontSize: '0.78rem', fontWeight: 700, color: C.danger, marginBottom: '0.5rem' }}>{day}</p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {appts.map(a => (
                    <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.65rem 0.9rem', borderRadius: '8px', border: `1px solid ${C.danger}33`, background: C.danger + '08' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                        <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.85rem', fontWeight: 600, color: C.danger, minWidth: 84 }}>{formatSlotTime(a.scheduled_at)}</span>
                        <div>
                          <p style={{ fontWeight: 500, fontSize: '0.88rem' }}>{a.volunteer_applications?.full_name ?? '—'}</p>
                          <p style={{ fontSize: '0.76rem', color: 'var(--muted)' }}>{a.volunteer_applications?.email}</p>
                        </div>
                        <span style={{ fontSize: '0.65rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: C.danger + '18', color: C.danger, border: `1px solid ${C.danger}44`, fontWeight: 600 }}>
                          lapsed
                        </span>
                        <span style={{ fontSize: '0.65rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: (a.source === 'self' ? C.light : C.muted) + '18', color: a.source === 'self' ? C.light : 'var(--muted)', border: `1px solid ${a.source === 'self' ? C.light : 'var(--muted)'}44`, fontWeight: 600 }}>
                          {a.source === 'self' ? 'self-booked' : 'admin'}
                        </span>
                      </div>
                      <button onClick={() => cancelAppointment(a)} disabled={cancellingId === a.id} style={ghostBtn()}>
                        {cancellingId === a.id ? 'Cancelling...' : 'Cancel'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Blocked times ── */}
      <div style={card}>
        <p style={secLabel}>Blocked Times</p>
        <p style={{ fontSize: '0.8rem', color: 'var(--muted)', marginBottom: '1rem', lineHeight: 1.5 }}>
          Applicants won't see or be able to book any slot that falls inside a blocked window (vacations, holidays,
          all-staff meetings, etc.).
        </p>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr auto', gap: '0.6rem', alignItems: 'end', marginBottom: '1rem' }}>
          <div>
            <label style={labelStyle}>Start date</label>
            <input type="date" value={blockForm.startDate} onChange={e => setBlockForm(f => ({ ...f, startDate: e.target.value }))} style={inputStyle} />
          </div>
          <div>
            <label style={labelStyle}>Start time</label>
            <input type="time" value={blockForm.startTime} onChange={e => setBlockForm(f => ({ ...f, startTime: e.target.value }))} style={inputStyle} />
          </div>
          <div>
            <label style={labelStyle}>End date</label>
            <input type="date" value={blockForm.endDate} onChange={e => setBlockForm(f => ({ ...f, endDate: e.target.value }))} style={inputStyle} />
          </div>
          <div>
            <label style={labelStyle}>End time</label>
            <input type="time" value={blockForm.endTime} onChange={e => setBlockForm(f => ({ ...f, endTime: e.target.value }))} style={inputStyle} />
          </div>
          <button onClick={addBlock} disabled={savingBlock || !blockForm.startDate || !blockForm.endDate} style={solidBtn(C.warn, savingBlock || !blockForm.startDate || !blockForm.endDate)}>
            {savingBlock ? 'Adding...' : 'Add Block'}
          </button>
        </div>
        <div style={{ marginBottom: '1rem' }}>
          <label style={labelStyle}>Reason (optional)</label>
          <input type="text" placeholder="e.g. Staff retreat" value={blockForm.reason} onChange={e => setBlockForm(f => ({ ...f, reason: e.target.value }))} style={inputStyle} />
        </div>

        {blocked.length === 0 ? (
          <p style={{ color: 'var(--muted)', fontSize: '0.85rem', fontStyle: 'italic' }}>No blocked times set.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {blocked.map(b => (
              <div key={b.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.65rem 0.9rem', borderRadius: '8px', border: '1px solid var(--border)', background: 'var(--bg)' }}>
                <div>
                  <p style={{ fontWeight: 500, fontSize: '0.88rem' }}>{formatSlotFull(b.start_at)} → {formatSlotFull(b.end_at)}</p>
                  {b.reason && <p style={{ fontSize: '0.76rem', color: 'var(--muted)' }}>{b.reason}</p>}
                </div>
                <button onClick={() => deleteBlock(b.id)} disabled={deletingId === b.id} style={ghostBtn()}>
                  {deletingId === b.id ? 'Removing...' : 'Remove'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Manually schedule an interview ── */}
      <div style={card}>
        <p style={secLabel}>Manually Schedule Interview</p>
        <p style={{ fontSize: '0.8rem', color: 'var(--muted)', marginBottom: '1rem', lineHeight: 1.5 }}>
          Book an interview time for an applicant directly, as an alternative to them booking it themselves via their
          scheduling link.
        </p>
        {interviewApplicants.length === 0 ? (
          <p style={{ color: 'var(--muted)', fontSize: '0.85rem', fontStyle: 'italic' }}>No applicants currently in the Interview stage.</p>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr 1fr auto', gap: '0.6rem', alignItems: 'end' }}>
            <div>
              <label style={labelStyle}>Applicant</label>
              <select value={manualForm.applicantId} onChange={e => setManualForm(f => ({ ...f, applicantId: e.target.value }))} style={inputStyle}>
                <option value="">Select applicant…</option>
                {interviewApplicants.map(a => (
                  <option key={a.id} value={a.id}>{a.full_name} — {a.email}</option>
                ))}
              </select>
            </div>
            <div>
              <label style={labelStyle}>Date</label>
              <input type="date" value={manualForm.date} onChange={e => setManualForm(f => ({ ...f, date: e.target.value }))} style={inputStyle} />
            </div>
            <div>
              <label style={labelStyle}>Time</label>
              <input type="time" value={manualForm.time} onChange={e => setManualForm(f => ({ ...f, time: e.target.value }))} style={inputStyle} />
            </div>
            <button
              onClick={scheduleManual}
              disabled={schedulingManual || !manualForm.applicantId || !manualForm.date || !manualForm.time}
              style={solidBtn(C.warn, schedulingManual || !manualForm.applicantId || !manualForm.date || !manualForm.time)}
            >
              {schedulingManual ? 'Scheduling...' : 'Schedule'}
            </button>
          </div>
        )}
      </div>

      {/* ── Scheduling links ── 
      <div style={card}>
        <p style={secLabel}>Applicant Scheduling Links</p>
        <p style={{ fontSize: '0.8rem', color: 'var(--muted)', marginBottom: '1rem', lineHeight: 1.5 }}>
          Each applicant in the Interview stage has a personal link they can use to pick, reschedule, or cancel
          their own interview time — no admin action needed. Copy it into their interview invitation email.
        </p>
        {interviewApplicants.length === 0 ? (
          <p style={{ color: 'var(--muted)', fontSize: '0.85rem', fontStyle: 'italic' }}>No applicants currently in the Interview stage.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {interviewApplicants.map(a => (
              <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.65rem 0.9rem', borderRadius: '8px', border: '1px solid var(--border)', background: 'var(--bg)' }}>
                <div>
                  <p style={{ fontWeight: 500, fontSize: '0.88rem' }}>{a.full_name}</p>
                  <p style={{ fontSize: '0.76rem', color: 'var(--muted)' }}>{a.email}</p>
                </div>
                <button onClick={() => copyLink(a.interview_scheduling_token)} style={outlineBtn(copiedToken === a.interview_scheduling_token ? C.success : C.blue)}>
                  {copiedToken === a.interview_scheduling_token ? 'Copied ✓' : 'Copy Link'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>*/}
    </div>
  )
}

// Textbox inputs for extra fields that only appear for certain affiliation types (missionary, student, intern, provider).

function CredentialInput({ fieldKey, label, value, onChange, allowNA, labelStyle, inputStyle }) {
  const mode = value === 'N/A' ? 'na' : value === 'expired' ? 'expired' : 'date'
  return (
    <div>
      <label style={labelStyle}>{label}</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
        <select value={mode} onChange={e => { const m = e.target.value; onChange(m === 'na' ? 'N/A' : m === 'expired' ? 'expired' : '') }} style={{ ...inputStyle, fontSize: '0.82rem', padding: '0.45rem 0.65rem' }}>
          <option value="date">Set date</option>
          {allowNA && <option value="na">N/A</option>}
          <option value="expired">Mark expired</option>
        </select>
        {mode === 'date' && <input type="date" value={value && value !== 'N/A' && value !== 'expired' ? value : ''} onChange={e => onChange(e.target.value)} style={{ ...inputStyle, fontSize: '0.82rem', padding: '0.45rem 0.65rem' }} />}
      </div>
    </div>
  )
}

function AffiliationExtras({ onboardForm, setOnboardForm, labelStyle, inputStyle, secLabel }) {
  const a = onboardForm.affiliation
  if (a === 'missionary') return (
    <div style={{ padding: '1rem', background: 'var(--bg)', borderRadius: '10px', border: `1px solid ${C.blue}33` }}>
      <p style={{ ...secLabel, marginBottom: '0.75rem' }}>SMA Contact Information</p>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
        <div><label style={labelStyle}>SMA Name <span style={{ color: C.danger }}>*</span></label><input value={onboardForm.sma_name} onChange={e => setOnboardForm(f => ({ ...f, sma_name: e.target.value }))} placeholder="Full name" style={inputStyle} required /></div>
        <div><label style={labelStyle}>SMA Contact <span style={{ color: C.danger }}>*</span></label><input value={onboardForm.sma_contact} onChange={e => setOnboardForm(f => ({ ...f, sma_contact: e.target.value }))} placeholder="Phone or email" style={inputStyle} required /></div>
      </div>
    </div>
  )
  if (a === 'student') return (
    <div style={{ padding: '1rem', background: 'var(--bg)', borderRadius: '10px', border: `1px solid ${C.blue}33` }}>
      <p style={{ ...secLabel, marginBottom: '0.75rem' }}>Academic Information</p>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
        <div>
          <label style={labelStyle}>School <span style={{ color: C.danger }}>*</span></label>
          <select value={onboardForm.school} onChange={e => setOnboardForm(f => ({ ...f, school: e.target.value }))} style={inputStyle}>
            <option value="">— Select school —</option>
            {SCHOOLS.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div>
          <label style={labelStyle}>Major <span style={{ color: C.danger }}>*</span></label>
          <select value={onboardForm.major} onChange={e => setOnboardForm(f => ({ ...f, major: e.target.value }))} style={inputStyle}>
            <option value="">— Select major —</option>
            {MAJORS.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
      </div>
    </div>
  )
  if (a === 'intern') return (
    <div style={{ padding: '1rem', background: 'var(--bg)', borderRadius: '10px', border: `1px solid ${C.blue}33` }}>
      <p style={{ ...secLabel, marginBottom: '0.75rem' }}>Internship Details</p>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
        <div><label style={labelStyle}>School <span style={{ color: C.danger }}>*</span></label><input value={onboardForm.intern_school} onChange={e => setOnboardForm(f => ({ ...f, intern_school: e.target.value }))} style={inputStyle} /></div>
        <div><label style={labelStyle}>Department <span style={{ color: C.danger }}>*</span></label><input value={onboardForm.intern_department} onChange={e => setOnboardForm(f => ({ ...f, intern_department: e.target.value }))} style={inputStyle} /></div>
        <div><label style={labelStyle}>Advisor Name <span style={{ color: C.danger }}>*</span></label><input value={onboardForm.advisor_name} onChange={e => setOnboardForm(f => ({ ...f, advisor_name: e.target.value }))} style={inputStyle} /></div>
        <div><label style={labelStyle}>Advisor Contact <span style={{ color: C.danger }}>*</span></label><input value={onboardForm.advisor_contact} onChange={e => setOnboardForm(f => ({ ...f, advisor_contact: e.target.value }))} style={inputStyle} /></div>
      </div>
    </div>
  )
  if (a === 'provider') return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
      <div style={{ padding: '1rem', background: 'var(--bg)', borderRadius: '10px', border: `1px solid ${C.blue}33` }}>
        <p style={{ ...secLabel, marginBottom: '0.75rem' }}>Credentials / Licensure <span style={{ color: 'var(--muted)', fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>(optional)</span></p>
        <input value={onboardForm.credentials} onChange={e => setOnboardForm(f => ({ ...f, credentials: e.target.value }))} placeholder="e.g. MD, NP, RN, PA" style={inputStyle} />
      </div>
      <div style={{ padding: '1rem', background: 'var(--bg)', borderRadius: '10px', border: `1px solid ${C.blue}33` }}>
        <p style={{ ...secLabel, color: C.muted, marginBottom: '0.85rem' }}>Credential Expiration Dates <span style={{ color: 'var(--muted)', fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>(optional)</span></p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '0.75rem' }}>
          {PROVIDER_CRED_FIELDS.map(f => <CredentialInput key={f.key} fieldKey={f.key} label={f.label} value={onboardForm[f.key] || ''} onChange={val => setOnboardForm(p => ({ ...p, [f.key]: val }))} allowNA={!!f.allowNA} labelStyle={labelStyle} inputStyle={inputStyle} />)}
        </div>
      </div>
    </div>
  )
  return null
}

// ─────────────────────────────────────────────────────────────────────────────
export default function Pipeline({ supabase, profile, onVolunteerCreated, onOpenVolunteer }) {

  // ── Confirmation modal hook (lib/ConfirmDialog) ─────────────────────────
  const confirmAction = useConfirm()

  // Pipeline state
  const [applicants,      setApplicants]      = useState([])
  const [offloadedRejected, setOffloadedRejected] = useState([])  // name-only rows
  const [completed,       setCompleted]       = useState([])
  const [loading,         setLoading]         = useState(true)
  const [loadError,       setLoadError]       = useState(null)
  const [selected,        setSelected]        = useState(null)
  const [activeTab,       setActiveTab]       = useState('pipeline')
  const [stageFilter,     setStageFilter]     = useState('applied')
  const [movingStage,     setMovingStage]     = useState(false)
  const [affiliationModal, setAffiliationModal] = useState(null)   // { applicant } | null
  const [affiliationPick,  setAffiliationPick]  = useState('')      // value chosen in modal
  const [rejectModal,      setRejectModal]      = useState(null)   // { applicant } | null — choose notify-email vs silent reject

  // Waitlist hand-off (onboarding final step)
  const [movingToWaitlistId,   setMovingToWaitlistId]   = useState(null)

  // templates shape: { interview: { subject, body }, onboarding: { ... }, rejected: { ... } }
  const [templates,        setTemplates]        = useState({})
  const [templatesLoading, setTemplatesLoading] = useState(false)
  const [activeTemplate,   setActiveTemplate]   = useState('interview')
  const [savingTemplate,   setSavingTemplate]   = useState(false)
  // local edits per stage before saving
  const [templateDrafts,   setTemplateDrafts]   = useState({})

  // ── Parking pass modal state ───────────────────────────────────────────────
  const [parkingPassModal,  setParkingPassModal]  = useState(null)
  const [parkingPassSaving, setParkingPassSaving] = useState(false)
  const parkingPassIframeRef = useRef(null)

  // ── Confidentiality agreement modal state ─────────────────────────────────
  const [confidentialityModal,  setConfidentialityModal]  = useState(null)
  const [confidentialitySaving, setConfidentialitySaving] = useState(false)
  const confidentialityIframeRef = useRef(null)

  // Recently Added state
  const [recentChecklist,    setRecentChecklist]    = useState({})
  const [recentUploadingKey, setRecentUploadingKey] = useState(null)
  const [offloadingId,       setOffloadingId]       = useState(null)
  const [expandedId,         setExpandedId]         = useState(null)
  const [recentPhotoUrls,    setRecentPhotoUrls]    = useState({})   // { [applicantId]: signedUrl }
  const [failedPhotoIds,     setFailedPhotoIds]     = useState({})   // { [applicantId]: true } — image failed, show initial
  const [recentFiles,        setRecentFiles]        = useState({})   // { [applicantId]: { [itemKey]: { path, files, loading?, error? } } }
  const [recentRemovingFile, setRecentRemovingFile] = useState(null) // { applicantId, itemKey, name } | null
  const [recentResume,       setRecentResume]       = useState({})   // { [applicantId]: { path, files, loading?, error? } }
  const [recentResumeBusy,   setRecentResumeBusy]   = useState(null) // { applicantId, action: 'upload' | 'remove' | 'clear', name? } | null

  // Onboarding form
  const EMPTY_FORM = {
    affiliation: '', sma_name: '', sma_contact: '',
    school: '', major: '',
    intern_school: '', intern_department: '', advisor_name: '', advisor_contact: '',
    credentials: '',
    license_exp: '', bls_exp: '', dea_exp: '', ftca_exp: '', tb_exp: '',
    default_role: '',
  }
  const [onboardForm,  setOnboardForm]  = useState(EMPTY_FORM)
  const [onboardStep,  setOnboardStep]  = useState(1)
  const [savingStep,   setSavingStep]   = useState(false)
  const [saveError,    setSaveError]    = useState(null)

  // Admin notes — free text captured during onboarding, carried over to the
  // volunteer's profile once created (visible/editable on the Volunteers tab).
  const [notesDraft,  setNotesDraft]  = useState('')
  const [savingNotes, setSavingNotes] = useState(false)

  const EMPTY_CHECKLIST = {
    confidentiality_agreement: false,
    tb_test: false,
    background_check: false,
    welcome_packet: false,
    parking_pass: false,
    id_check: false,
    profile_picture: false,
    immunization: false,
    licenses_certifications: false,
    licenses_url: null,
    background_check_url: null,
    id_check_url: null,
    profile_picture_url: null,
    confidentiality_url: null,
    immunization_url: null,
    tb_test_url: null,
    parking_pass_url: null,
    volunteer_uploads: [],
  }
  const [checklist,       setChecklist]       = useState(EMPTY_CHECKLIST)
  const [savingChecklist, setSavingChecklist] = useState(false)
  const [uploadingKey,    setUploadingKey]    = useState(null)
  const [checklistFiles, setChecklistFiles] = useState({})     // { [itemKey]: { path, files: [{ name, source }], loading?, error? } }
  const [removingFile,   setRemovingFile]   = useState(null)   // { itemKey, name } | null

  const [toast, setToast] = useState(null)

  // ── Staffing-need context (Applied stage badge) ────────────────────────────
  // Raw rows pulled once and recomputed into lookups via useMemo below.
  const [staffingSchedule, setStaffingSchedule] = useState([])
  const [staffingWaitlist, setStaffingWaitlist] = useState([])

  // ── Applied-stage "Compare Applicants" overlay ──────────────────────────
  const [compareOpen, setCompareOpen] = useState(false)

  // ── Applicant profile photo state ──────────────────────────────────────────
  const [applicantPhotoUrl,       setApplicantPhotoUrl]       = useState(null)
  const [applicantAvatarPath,     setApplicantAvatarPath]     = useState(null)

  useEffect(() => { loadAll(); loadStaffingContext() }, [])

  useEffect(() => {
    if (activeTab === 'templates' && Object.keys(templates).length === 0) {
      loadTemplates()
    }
  }, [activeTab])

  // Lists the files inside each onboarding checklist document so step 3 can show
  // one line per file. Cached per item and re-read only when the stored path
  // changes (every upload/remove writes a new path).
  const checklistPathsKey = ONBOARDING_UPLOAD_DOCS.map(i => checklist[i.urlKey] || '').join('|')
  useEffect(() => {
    if (selected?.stage !== 'onboarding') return
    for (const item of ONBOARDING_UPLOAD_DOCS) {
      const path   = checklist[item.urlKey] || null
      const cached = checklistFiles[item.key]
      if (!path) {
        if (cached) setChecklistFiles(prev => { const next = { ...prev }; delete next[item.key]; return next })
        continue
      }
      if (cached?.path === path) continue

      const flagged = (checklist.volunteer_uploads || []).includes(item.key)
      setChecklistFiles(prev => ({ ...prev, [item.key]: { path, files: [], loading: true } }))
      readStoredFiles(supabase, item.bucket, path, flagged, false)
        .then(files => setChecklistFiles(prev =>
          prev[item.key]?.path === path
            ? { ...prev, [item.key]: { path, files: files.map(({ name, source }) => ({ name, source })) } }
            : prev))
        .catch(async e => {
          console.error(`Could not read ${item.label} files:`, e)
          const detail = await describeStorageError(e)
          setChecklistFiles(prev =>
            prev[item.key]?.path === path
              ? { ...prev, [item.key]: { path, files: [], error: detail } }
              : prev)
        })
    }
  }, [selected?.id, selected?.stage, checklistPathsKey])

  // Same one-line-per-file listing for the Recently Added panel, scoped to the
  // card the admin has expanded. Re-reads when that applicant's stored paths
  // change (upload, remove, or clear).
  const recentPathsKey = useMemo(() => {
    if (!expandedId) return ''
    const cl = recentChecklist[expandedId] || {}
    return ONBOARDING_UPLOAD_DOCS.map(i => cl[i.urlKey] || '').join('|')
  }, [expandedId, recentChecklist])
  useEffect(() => {
    if (!expandedId) return
    const cl = recentChecklist[expandedId] || {}
    for (const item of ONBOARDING_UPLOAD_DOCS) {
      const path   = cl[item.urlKey] || null
      const cached = recentFiles[expandedId]?.[item.key]
      if (!path) {
        if (cached) setRecentFiles(prev => {
          const app = { ...(prev[expandedId] || {}) }
          delete app[item.key]
          return { ...prev, [expandedId]: app }
        })
        continue
      }
      if (cached?.path === path) continue

      const flagged = (cl.volunteer_uploads || []).includes(item.key)
      setRecentFiles(prev => ({
        ...prev,
        [expandedId]: { ...(prev[expandedId] || {}), [item.key]: { path, files: [], loading: true } },
      }))
      readStoredFiles(supabase, item.bucket, path, flagged, false)
        .then(files => setRecentFiles(prev => {
          const app = prev[expandedId] || {}
          if (app[item.key]?.path !== path) return prev
          return {
            ...prev,
            [expandedId]: { ...app, [item.key]: { path, files: files.map(({ name, source }) => ({ name, source })) } },
          }
        }))
        .catch(async e => {
          console.error(`Could not read ${item.label} files:`, e)
          const detail = await describeStorageError(e)
          setRecentFiles(prev => {
            const app = prev[expandedId] || {}
            if (app[item.key]?.path !== path) return prev
            return { ...prev, [expandedId]: { ...app, [item.key]: { path, files: [], error: detail } } }
          })
        })
    }
  }, [expandedId, recentPathsKey, recentChecklist])

  // The resume is stored the same way as the other documents — a zip in the
  // "resumes" bucket that resume_url points at — so the same read helper
  // lists it. Older applications still have a single file there (a non-zip
  // path), which the helper returns as a one-file list.
  const recentResumePath = expandedId
    ? (completed.find(a => a.id === expandedId)?.resume_url || null)
    : null
  useEffect(() => {
    if (!expandedId) return
    const cached = recentResume[expandedId]
    const path   = recentResumePath

    if (!path) {
      if (cached) setRecentResume(prev => {
        const next = { ...prev }
        delete next[expandedId]
        return next
      })
      return
    }
    if (cached?.path === path) return

    setRecentResume(prev => ({ ...prev, [expandedId]: { path, files: [], loading: true } }))
    // The applicant submitted the resume with the application, so entries with
    // no uploader comment are volunteer files; files attached by an admin carry
    // an explicit 'admin' comment (see handleRecentResumeUpload).
    readStoredFiles(supabase, RESUME_BUCKET, path, true, false)
      .then(files => setRecentResume(prev => {
        if (prev[expandedId]?.path !== path) return prev
        return { ...prev, [expandedId]: { path, files: files.map(({ name, source }) => ({ name, source })) } }
      }))
      .catch(async e => {
        console.error('Could not read resume files:', e)
        const detail = await describeStorageError(e)
        setRecentResume(prev => {
          if (prev[expandedId]?.path !== path) return prev
          return { ...prev, [expandedId]: { path, files: [], error: detail } }
        })
      })
  }, [expandedId, recentResumePath])

  // Lookups for the Applied-stage "Staffing Need" badge — recomputed only
  // when the underlying clinic schedule / waitlist rows change.
  const staffingOpenSlots = useMemo(
    () => computeOpenStaffingSlotSet(staffingSchedule),
    [staffingSchedule]
  )
  const staffingWaitlistCounts = useMemo(
    () => computeWaitlistRoleCounts(staffingWaitlist),
    [staffingWaitlist]
  )

  // ── Parking pass PDF message listener ─────────────────────────────────────
  useEffect(() => {
    async function onMessage(e) {
      if (!e.data || e.data.type !== 'parking_pass_pdf') return
      if (!parkingPassModal) return

      const { base64, volunteer_name, date_issued } = e.data
      const { applicantId, isRecent } = parkingPassModal

      setParkingPassSaving(true)
      try {
        const byteChars = atob(base64)
        const byteNums  = new Array(byteChars.length)
        for (let i = 0; i < byteChars.length; i++) byteNums[i] = byteChars.charCodeAt(i)
        const blob     = new Blob([new Uint8Array(byteNums)], { type: 'application/pdf' })
        const filename = `${applicantId}/parking_pass-${Date.now()}.pdf`

        const { error: upErr } = await supabase.storage
          .from('onboarding-parking-passes').upload(filename, blob, { contentType: 'application/pdf', upsert: true })

        if (upErr) {
          msg(upErr.message, 'error')
          parkingPassIframeRef.current?.contentWindow?.postMessage(
            { type: 'parking_pass_error', message: upErr.message }, '*'
          )
          setParkingPassSaving(false)
          return
        }

        if (isRecent) {
          const next = { ...(recentChecklist[applicantId] || { ...EMPTY_CHECKLIST }), parking_pass: true, parking_pass_url: filename }
          setRecentChecklist(prev => ({ ...prev, [applicantId]: next }))
        } else {
          setChecklist(prev => ({ ...prev, parking_pass: true, parking_pass_url: filename }))
        }
        // The admin filled this out, so it's no longer a volunteer upload.
        clearVolunteerUploadFlag(applicantId, 'parking_pass', isRecent)
        await saveGeneratedForm(applicantId, { key: 'parking_pass', urlKey: 'parking_pass_url', bucket: 'onboarding-parking-passes', label: 'parking pass' }, filename)

        await audit('parking_pass_generated', 'applicant', applicantId, volunteer_name,
          `Issued ${date_issued}`)

        parkingPassIframeRef.current?.contentWindow?.postMessage({ type: 'parking_pass_saved' }, '*')
        msg('Parking pass PDF saved')
        setParkingPassModal(null)
      } catch (err) {
        msg(err.message || 'Upload failed', 'error')
        parkingPassIframeRef.current?.contentWindow?.postMessage(
          { type: 'parking_pass_error', message: err.message }, '*'
        )
      }
      setParkingPassSaving(false)
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [parkingPassModal, checklist, recentChecklist])

  // ── Confidentiality agreement PDF message listener ────────────────────────
  useEffect(() => {
    async function onMessage(e) {
      if (!e.data || e.data.type !== 'confidentiality_agreement_pdf') return
      if (!confidentialityModal) return

      const { base64, printed_name, date_signed } = e.data
      const { applicantId, isRecent } = confidentialityModal

      setConfidentialitySaving(true)
      try {
        const byteChars = atob(base64)
        const byteNums  = new Array(byteChars.length)
        for (let i = 0; i < byteChars.length; i++) byteNums[i] = byteChars.charCodeAt(i)
        const blob     = new Blob([new Uint8Array(byteNums)], { type: 'application/pdf' })
        const filename = `${applicantId}/confidentiality_agreement-${Date.now()}.pdf`

        const { error: upErr } = await supabase.storage
          .from('onboarding-confidentiality').upload(filename, blob, { contentType: 'application/pdf', upsert: true })

        if (upErr) {
          msg(upErr.message, 'error')
          confidentialityIframeRef.current?.contentWindow?.postMessage(
            { type: 'confidentiality_agreement_error', message: upErr.message }, '*'
          )
          setConfidentialitySaving(false)
          return
        }

        if (isRecent) {
          const next = { ...(recentChecklist[applicantId] || { ...EMPTY_CHECKLIST }), confidentiality_agreement: true, confidentiality_url: filename }
          setRecentChecklist(prev => ({ ...prev, [applicantId]: next }))
        } else {
          setChecklist(prev => ({ ...prev, confidentiality_agreement: true, confidentiality_url: filename }))
        }
        // The admin filled this out, so it's no longer a volunteer upload.
        clearVolunteerUploadFlag(applicantId, 'confidentiality_agreement', isRecent)
        await saveGeneratedForm(applicantId, { key: 'confidentiality_agreement', urlKey: 'confidentiality_url', bucket: 'onboarding-confidentiality', label: 'confidentiality agreement' }, filename)

        await audit('confidentiality_agreement_signed', 'applicant', applicantId, printed_name,
          `Signed by ${printed_name} on ${date_signed}`)

        confidentialityIframeRef.current?.contentWindow?.postMessage(
          { type: 'confidentiality_agreement_saved' }, '*'
        )
        msg('Confidentiality agreement PDF saved')
        setConfidentialityModal(null)
      } catch (err) {
        msg(err.message || 'Upload failed', 'error')
        confidentialityIframeRef.current?.contentWindow?.postMessage(
          { type: 'confidentiality_agreement_error', message: err.message }, '*'
        )
      }
      setConfidentialitySaving(false)
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [confidentialityModal, checklist, recentChecklist])

  // ─── Loaders ──────────────────────────────────────────────────────────────

  async function loadAll() {
    setLoading(true); setLoadError(null)
    const [appRes, compRes] = await Promise.all([
      supabase.from('volunteer_applications').select('*').in('stage', STAGES).order('created_at', { ascending: false }),
      // Recently Added shows anyone who has finished onboarding (moved to the
      // waitlist, or rejected out of onboarding).
      supabase.from('volunteer_applications').select('*').in('stage', ['completed']).order('stage_updated_at', { ascending: false }),
    ])
    if (appRes.error)  { setLoadError(appRes.error.message); setApplicants([]) }
    else setApplicants(appRes.data || [])
    if (!compRes.error) {
      const completedApps = compRes.data || []
      setCompleted(completedApps)
      if (completedApps.length > 0) {
        await Promise.all([
          loadRecentChecklists(completedApps.map(a => a.id)),
          loadRecentPhotos(completedApps),
        ])
      }
    }
    await loadOffloadedRejected()
    setLoading(false)
  }

  async function loadApplicants() {
    const { data, error } = await supabase
      .from('volunteer_applications').select('*').in('stage', STAGES).order('created_at', { ascending: false })
    if (error) { setLoadError(error.message); setApplicants([]) }
    else setApplicants(data || [])
  }

  // Name-only query on purpose: nothing but id/name/date is ever pulled for
  // offloaded rejections, so no other PII reaches the client.
  async function loadOffloadedRejected() {
    const { data, error } = await supabase
      .from('volunteer_applications')
      .select('id, full_name, stage_updated_at')
      .eq('stage', OFFLOADED_REJECTED_STAGE)
    if (error) { console.error('load offloaded rejections failed:', error); return }
    setOffloadedRejected((data || []).map(r => ({ ...r, stage: OFFLOADED_REJECTED_STAGE, _offloaded: true })))
  }

  // Clinic schedule + waitlist rows feeding the Applied-stage "Staffing Need"
  // badge. Failures here are non-fatal — the badge just won't render.
  async function loadStaffingContext() {
    const [schedRes, wlRes] = await Promise.all([
      supabase.from('schedule').select('day_of_week, shift_time, role, end_date, week_pattern'),
      supabase.from('waitlist').select('preferred_roles'),
    ])
    if (!schedRes.error) setStaffingSchedule(schedRes.data || [])
    if (!wlRes.error)    setStaffingWaitlist(wlRes.data || [])
  }

  async function loadCompleted() {
    const { data, error } = await supabase
      .from('volunteer_applications').select('*').in('stage', ['completed']).order('stage_updated_at', { ascending: false })
    if (!error && data) {
      setCompleted(data)
      if (data.length > 0) {
        const ids = data.map(a => a.id)
        await Promise.all([
          loadRecentChecklists(ids),
          loadRecentPhotos(data),
        ])
      }
    }
  }

  async function loadRecentChecklists(ids) {
    if (!ids.length) return
    const { data } = await supabase.from('onboarding_checklists').select('*').in('applicant_id', ids)
    if (data) {
      const map = {}
      data.forEach(row => {
        map[row.applicant_id] = {
          confidentiality_agreement: row.confidentiality_agreement ?? false,
          tb_test:          row.tb_test          ?? false,
          background_check: row.background_check ?? false,
          welcome_packet:   row.welcome_packet   ?? false,
          parking_pass:     row.parking_pass     ?? false,
          id_check:         row.id_check         ?? false,
          profile_picture:  row.profile_picture   ?? false,
          immunization:     row.immunization     ?? false,
          licenses_certifications: row.licenses_certifications ?? false,
          licenses_url:            row.licenses_url ?? null,
          background_check_url: row.background_check_url ?? null,
          id_check_url:     row.id_check_url     ?? null,
          profile_picture_url: row.profile_picture_url ?? null,
          confidentiality_url: row.confidentiality_url ?? null,
          immunization_url: row.immunization_url ?? null,
          tb_test_url:      row.tb_test_url      ?? null,
          parking_pass_url: row.parking_pass_url ?? null,
          volunteer_uploads: row.volunteer_uploads ?? [],
        }
      })
      setRecentChecklist(map)
    }
  }

  // Loads the saved avatar for each completed application so the Recently
  // Added cards show the real profile picture (and can open the profile from
  // it). Missing avatars simply leave the card showing the name's initial.
  async function loadRecentPhotos(apps) {
    const linked = apps.filter(a => a.volunteer_id)
    if (!linked.length) return
    const { data: profileRows, error } = await supabase
      .from('profiles')
      .select('id, avatar_url')
      .in('id', linked.map(a => a.volunteer_id))
    if (error || !profileRows) return
    const avatarById = new Map(profileRows.map(p => [p.id, p.avatar_url]))

    // Sign every avatar that isn't already cached (and still fresh) in one
    // request instead of one per applicant.
    const now = Date.now()
    const paths = [...new Set(linked.map(a => avatarById.get(a.volunteer_id)).filter(Boolean))]
    const stale = paths.filter(path => {
      const hit = avatarUrlCache.get(path)
      return !hit || now - hit.signedAt > AVATAR_URL_TTL_MS
    })
    if (stale.length) {
      const { data: signed } = await supabase.storage.from(AVATAR_BUCKET).createSignedUrls(stale, 3600)
      ;(signed || []).forEach(row => {
        if (row?.path && row.signedUrl) avatarUrlCache.set(row.path, { url: row.signedUrl, signedAt: now })
      })
    }

    const entries = linked.map(a => {
      const path = avatarById.get(a.volunteer_id)
      if (!path) return null
      const hit = avatarUrlCache.get(path)
      return hit?.url ? [a.id, hit.url] : null
    })
    setRecentPhotoUrls(prev => ({ ...prev, ...Object.fromEntries(entries.filter(Boolean)) }))
    setFailedPhotoIds(prev => {
      const ids = entries.filter(Boolean).map(([id]) => id)
      if (!ids.some(id => prev[id])) return prev
      const next = { ...prev }
      ids.forEach(id => delete next[id])
      return next
    })
  }

  async function loadChecklist(applicantId) {
    const { data } = await supabase.from('onboarding_checklists').select('*').eq('applicant_id', applicantId).maybeSingle()
    setChecklist(data ? {
      confidentiality_agreement: data.confidentiality_agreement ?? false,
      tb_test:          data.tb_test          ?? false,
      background_check: data.background_check ?? false,
      welcome_packet:   data.welcome_packet   ?? false,
      parking_pass:     data.parking_pass     ?? false,
      id_check:         data.id_check         ?? false,
      profile_picture:  data.profile_picture   ?? false,
      immunization:     data.immunization     ?? false,
      licenses_certifications: data.licenses_certifications ?? false,
      licenses_url:            data.licenses_url ?? null,
      background_check_url: data.background_check_url ?? null,
      id_check_url:     data.id_check_url     ?? null,
      profile_picture_url: data.profile_picture_url ?? null,
      confidentiality_url: data.confidentiality_url ?? null,
      immunization_url: data.immunization_url ?? null,
      tb_test_url:      data.tb_test_url      ?? null,
      parking_pass_url: data.parking_pass_url ?? null,
      volunteer_uploads: data.volunteer_uploads ?? [],
    } : EMPTY_CHECKLIST)
  }

  // True when the applicant has a TB test document on file. Read straight from
  // the DB rather than the local checklist state, so a document uploaded (or
  // removed) while this page was open is still accounted for.
  async function hasUploadedTbTest(applicantId) {
    const { data } = await supabase
      .from('onboarding_checklists')
      .select('tb_test_url')
      .eq('applicant_id', applicantId)
      .maybeSingle()
    return !!data?.tb_test_url
  }

  async function loadTemplates() {
    setTemplatesLoading(true)
    const { data, error } = await supabase
      .from('email_templates')
      .select('stage, subject, body')
      .in('stage', EMAIL_STAGES)

    if (!error && data) {
      const map = {}
      data.forEach(row => { map[row.stage] = { subject: row.subject, body: row.body } })
      setTemplates(map)
      // Initialise drafts from DB values so inputs are populated immediately
      setTemplateDrafts(map)
    }
    setTemplatesLoading(false)
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  function msg(text, type = 'success') { setToast({ text, type }); setTimeout(() => setToast(null), 3500) }

  async function audit(action, target_type, target_id, target_name, details) {
    try {
      await supabase.from('audit_logs').insert({
        admin_id: profile.id, action, target_type,
        target_id:   target_id   ? String(target_id) : null,
        target_name: target_name || null,
        details:     details     || null,
      })
    } catch (e) { console.error('audit failed:', e) }
  }

  async function saveOnboardProgress(applicantId, patch) {
    setSavingStep(true)
    setSaveError(null)
    const { error } = await supabase.from('volunteer_applications').update(patch).eq('id', applicantId)
    setSavingStep(false)
    if (error) {
      setSaveError(error.message)
      msg(error.message, 'error')
      return false
    }
    return true
  }

  // Switching onboarding step tabs attempts to save the current step's data
  // first, so admins don't have to click "Save & Next" to keep their edits.
  async function handleOnboardTabSwitch(applicantId, nextStep) {
    if (nextStep === onboardStep || savingStep) return
    let patch = null
    if (onboardStep === 1 && onboardForm.affiliation) {
      patch = {
        onboard_affiliation: onboardForm.affiliation,
        onboard_affil_data: buildAffilData(),
      }
    } else if (onboardStep === 2 && onboardForm.default_role) {
      patch = { onboard_default_role: onboardForm.default_role }
    }
    if (patch) {
      const ok = await saveOnboardProgress(applicantId, patch)
      if (!ok) return
    }
    setOnboardStep(nextStep)
  }

  // ─── Admin notes (application/needs/wants) ────────────────────────────────
  async function saveApplicantNotes(applicantId, value) {
    setSavingNotes(true)
    const { error } = await supabase.from('volunteer_applications').update({ notes: value }).eq('id', applicantId)
    if (error) {
      msg(error.message, 'error')
    } else {
      setSelected(prev => (prev && prev.id === applicantId) ? { ...prev, notes: value } : prev)
    }
    setSavingNotes(false)
  }

  async function sendStageEmail(applicant, stage, opts = {}) {
    if (!EMAIL_STAGES.includes(stage)) return false

    // For onboarding emails (both regular and missionary), generate a signed URL for the welcome packet
    let attachmentUrl = null
    const isOnboardingVariant = stage === 'onboarding' || stage === 'onboarding_missionary'
    if (isOnboardingVariant) {
      const { data: tmpl } = await supabase
        .from('email_templates')
        .select('welcome_packet_path')
        .eq('stage', 'onboarding')
        .maybeSingle()

      if (tmpl?.welcome_packet_path) {
        const { data: signed } = await supabase.storage
          .from('onboarding-assets')
          .createSignedUrl(tmpl.welcome_packet_path, 3600)
        attachmentUrl = signed?.signedUrl ?? null
      }
    }

    // For the interview invitation, build the applicant's personal self-scheduling
    // link so the edge function can substitute it into the {{scheduling_link}}
    // placeholder in the email body.
    const schedulingLink = stage === 'interview' && applicant.interview_scheduling_token
      ? `${window.location.origin}/schedule/${applicant.interview_scheduling_token}`
      : null

    try {
      const { error } = await supabase.functions.invoke('send-stage-email', {
        body: {
          applicantEmail: applicant.email,
          applicantName:  applicant.full_name,
          stage,
          attachmentUrl,
          schedulingLink,
          senderName: profile?.full_name || 'BFC Volunteer Team',
        },
      })
      if (error) {
        console.error('Email send error:', error)
        if (!opts.quiet) msg(`Stage moved, but email failed: ${error.message}`, 'error')
        return false
      } else {
        const stageLabel = stage === 'onboarding_missionary' ? 'Onboarding (Missionary)' : STAGE_LABELS[stage] ?? stage
        if (!opts.quiet) msg(`Moved to ${stageLabel} — email sent to ${applicant.email}`)
        return true
      }
    } catch (e) {
      console.error('Email send exception:', e)
      if (!opts.quiet) msg(`Stage moved, but email failed: ${e.message}`, 'error')
      return false
    }
  }

  // ─── Pipeline actions ─────────────────────────────────────────────────────

  // ── MODIFIED: moveToStage now fires sendStageEmail after a successful move ─
  // opts.silent — when true (used for rejections), skips sendStageEmail entirely
  async function moveToStage(applicant, stage, opts = {}) {
    setMovingStage(true)
    const { error } = await supabase.from('volunteer_applications')
      .update({ stage, stage_updated_at: new Date().toISOString() }).eq('id', applicant.id)
    if (error) {
      msg(error.message, 'error')
    } else {
      await audit(`pipeline_${stage}`, 'applicant', applicant.id, applicant.full_name, opts.silent ? `${stage} (silent — no email sent)` : stage)
      await loadApplicants()
      setSelected(prev => prev?.id === applicant.id ? { ...prev, stage } : prev)

      if (opts.silent) {
        msg(`Moved to ${STAGE_LABELS[stage] ?? stage} — no email sent`)
      } else {
        await sendStageEmail(applicant, stage)
      }
    }
    setMovingStage(false)
  }

  // ── NEW: opens the reject modal so the admin can choose notify-email vs silent ─
  function openRejectModal(applicant) {
    setRejectModal({ applicant })
  }

  async function confirmReject(silent) {
    if (!rejectModal) return
    const { applicant } = rejectModal
    setRejectModal(null)
    await moveToStage(applicant, 'rejected', { silent })
  }

  // ── Opens the affiliation modal before creating the volunteer profile ─────
  function openAffiliationModal(applicant) {
    // Pre-fill with any previously saved affiliation on the applicant row
    setAffiliationPick(applicant.onboard_affiliation || '')
    setAffiliationModal({ applicant })
  }

  // Interview "Create Volunteer Profile" confirm: creates the account with
  // just the picked affiliation (no position/docs checks), moves the
  // applicant to onboarding, and sends the onboarding email for that
  // affiliation. Full validation happens later at the Move to Waitlist gate.
  // `silent` skips the welcome email (the account and stage move are identical).
  async function confirmCreateAtInterview(silent = false) {
    if (!affiliationModal) return
    const { applicant } = affiliationModal
    const affiliation   = affiliationPick
    if (applicant.volunteer_id) { msg(`${applicant.full_name} already has a volunteer profile.`, 'error'); return }

    setMovingStage(true)

    const tbTestUploaded = await hasUploadedTbTest(applicant.id)
    const uid = await createAccountAndProfile(applicant, affiliation, onboardForm, tbTestUploaded)
    if (!uid) { setMovingStage(false); return }

    // Move stage (persisting the picked affiliation for the onboarding steps)
    const { error } = await supabase.from('volunteer_applications')
      .update({ stage: 'onboarding', volunteer_id: uid, onboard_affiliation: affiliation || null, stage_updated_at: new Date().toISOString() })
      .eq('id', applicant.id)

    if (error) {
      msg(error.message, 'error')
      setMovingStage(false)
      return
    }

    await audit('created_volunteer', 'volunteer', uid, applicant.full_name,
      `from interview → profile created, moved to onboarding, affiliation: ${affiliation || 'unknown'}`)
    if (onVolunteerCreated) onVolunteerCreated()
    await loadApplicants()
    setSelected(prev => prev?.id === applicant.id
      ? { ...prev, stage: 'onboarding', volunteer_id: uid, onboard_affiliation: affiliation }
      : prev
    )
    // Keep the wizard form in sync so onboarding step 1 starts pre-filled
    // with the picked affiliation instead of demanding it again.
    setOnboardForm(prev => ({ ...prev, affiliation: affiliation || '' }))
    await loadChecklist(applicant.id)

    if (!silent) {
      // Fire the correct email template based on affiliation
      const emailStage = affiliation === 'missionary' ? 'onboarding_missionary' : 'onboarding'
      const emailOk = await sendStageEmail({ ...applicant, onboard_affiliation: affiliation }, emailStage, { quiet: true })
      msg(
        emailOk
          ? `Profile created for ${applicant.full_name} — moved to onboarding, email sent (temp password BFC2025!)`
          : `Profile created for ${applicant.full_name} — moved to onboarding, but the welcome email failed to send (temp password BFC2025!)`,
        emailOk ? 'success' : 'error'
      )
    } else {
      msg(`Profile created for ${applicant.full_name} — moved to onboarding (No email sent)`)
    }
    setMovingStage(false)
    setAffiliationModal(null)
  }

  // ─── Waitlist hand-off (onboarding final step) ────────────────────────────

  // Falls back to what the applicant said on their application when staff
  // haven't set/overridden availability, instead of starting blank.
  function getWaitlistDraft(applicant) {
    const savedSlots = applicant.onboard_preferred_slots
    const statedSlots = getStatedAvailability(applicant).map(s => s.key)
    return {
      preferred_slots: savedSlots?.length ? savedSlots : statedSlots,
      preferred_roles: applicant.onboard_preferred_roles ?? [],
    }
  }

  async function moveToWaitlist(applicant) {
    const { preferred_slots, preferred_roles } = getWaitlistDraft(applicant)
    setMovingToWaitlistId(applicant.id)

    const { error: waitlistErr } = await supabase.from('waitlist').insert({
      volunteer_id:    applicant.volunteer_id,
      preferred_slots,
      preferred_roles,
      source:          'pipeline',
      added_by:        profile.id,
    })
    // If the insert fails — most commonly because this volunteer was already
    // added to the waitlist manually, outside this flow — don't leave them
    // stuck in onboarding. Fall through to the stage update either way, and
    // just flag that the waitlist insert didn't go through so staff can
    // confirm the existing waitlist entry looks right.
    if (waitlistErr) {
      msg(`Waitlist insert failed (${waitlistErr.message}) — moving them to completed anyway since they may already be on the waitlist. Please double-check their waitlist entry.`, 'error')
    }

    const { error: appErr } = await supabase.from('volunteer_applications')
      .update({ stage: 'completed', stage_updated_at: new Date().toISOString() })
      .eq('id', applicant.id)
    if (appErr) {
      msg(`Failed to update pipeline stage: ${appErr.message}`, 'error')
      setMovingToWaitlistId(null)
      return
    }

    // Carry the onboarding profile picture over to their real avatar. This is
    // best-effort: a storage failure must not undo the completed waitlist move.
    let avatarCopyError = null
    try {
      await copyOnboardingProfilePicture(supabase, applicant.id, applicant.volunteer_id)
    } catch (e) {
      avatarCopyError = e
      console.warn('Could not copy onboarding profile picture:', e)
    }

    await audit(
      waitlistErr ? 'moved_to_waitlist_stage_only' : 'moved_to_waitlist',
      'volunteer', applicant.volunteer_id, applicant.full_name,
      waitlistErr
        ? `waitlist insert failed (${waitlistErr.message}) — stage set to completed without creating a new waitlist row; verify existing waitlist entry`
        : `preferred_roles: ${preferred_roles.join(', ') || 'none'}`
    )
    if (!waitlistErr) msg(`${applicant.full_name} moved to the waitlist`)
    if (avatarCopyError) {
      msg(`Waitlist move complete, but the onboarding profile picture could not be copied: ${await describeStorageError(avatarCopyError)}`, 'error')
    }

    setSelected(null)
    await loadAll()
    setActiveTab('recent')
    setMovingToWaitlistId(null)
  }

  async function toggleChecklistItem(applicantId, key, value) {
    setSavingChecklist(true)
    const prev = checklist
    setChecklist({ ...prev, [key]: value })
    const now = new Date().toISOString()

    // Only write the approval flag — never the whole checklist. A volunteer
    // may have replaced a document while this page was open, and upserting
    // every column would silently revert their newer upload.
    const { data, error } = await supabase.from('onboarding_checklists')
      .update({ [key]: value, updated_at: now })
      .eq('applicant_id', applicantId)
      .select('applicant_id')

    if (error) {
      msg(error.message, 'error')
      setChecklist(prev)
    } else if (!data || data.length === 0) {
      // No checklist row yet (nothing uploaded/toggled before) — create one
      // with explicit defaults so the insert never depends on table defaults.
      const { error: insErr } = await supabase.from('onboarding_checklists').insert({
        applicant_id: applicantId,
        confidentiality_agreement: false,
        tb_test: false,
        background_check: false,
        welcome_packet: false,
        parking_pass: false,
        id_check: false,
        profile_picture: false,
        immunization: false,
        licenses_certifications: false,
        [key]: value,
        updated_at: now,
      })
      if (insErr) { msg(insErr.message, 'error'); setChecklist(prev) }
    }

    setSavingChecklist(false)
  }

  // ─── Onboarding checklist: multi-file documents ───────────────────────────
  // Drops one item's "volunteer upload" flag from local state, so the pill
  // disappears as soon as an admin fills out / edits that document.
  function clearVolunteerUploadFlag(applicantId, itemKey, isRecent = false) {
    if (isRecent) {
      setRecentChecklist(prev => ({
        ...prev,
        [applicantId]: {
          ...(prev[applicantId] || { ...EMPTY_CHECKLIST }),
          volunteer_uploads: (prev[applicantId]?.volunteer_uploads || []).filter(k => k !== itemKey),
        },
      }))
    } else {
      setChecklist(prev => ({
        ...prev,
        volunteer_uploads: (prev.volunteer_uploads || []).filter(k => k !== itemKey),
      }))
    }
  }

  // Writes only the generated form's own columns (approval + path) plus its
  // "volunteer uploaded" flag. Upserting the whole checklist from React state
  // here used to revert a volunteer's newer upload or another admin's approval
  // made after this page loaded.
  async function saveGeneratedForm(applicantId, item, filename) {
    // Remember the PDF this one replaces so it can be deleted afterwards.
    const { data: prevRow } = await supabase.from('onboarding_checklists')
      .select(item.urlKey)
      .eq('applicant_id', applicantId)
      .maybeSingle()
    const replacedPath = prevRow?.[item.urlKey] ?? null

    const { error } = await supabase.from('onboarding_checklists')
      .upsert({
        applicant_id: applicantId,
        [item.key]: true,
        [item.urlKey]: filename,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'applicant_id' })
    if (error) {
      if (item.bucket) await supabase.storage.from(item.bucket).remove([filename])   // don't leave the new PDF orphaned
      throw error
    }

    // The replaced PDF is no longer referenced — delete it so it doesn't pile up.
    if (item.bucket) await removeReplacedFiles(supabase, item.bucket, item.label, [replacedPath], filename)

    // Clear just this item's volunteer-upload flag, if set.
    const { data: row } = await supabase.from('onboarding_checklists')
      .select('volunteer_uploads')
      .eq('applicant_id', applicantId)
      .maybeSingle()
    if ((row?.volunteer_uploads || []).includes(item.key)) {
      await supabase.from('onboarding_checklists')
        .update({ volunteer_uploads: row.volunteer_uploads.filter(k => k !== item.key) })
        .eq('applicant_id', applicantId)
    }
  }

  // Re-reads the item's current path/flag from the DB right before changing it,
  // so a document the volunteer uploaded while this page was open isn't lost.
  async function getFreshItemState(applicantId, item) {
    const { data, error } = await supabase.from('onboarding_checklists')
      .select(`${item.urlKey}, volunteer_uploads`)
      .eq('applicant_id', applicantId)
      .maybeSingle()
    if (error) throw error
    return {
      path:    data?.[item.urlKey] ?? null,
      flagged: (data?.volunteer_uploads || []).includes(item.key),
    }
  }

  // Writes the item's full file list as a new zip, points the checklist at it,
  // then deletes the zip it replaces. An empty list clears the item. Shared by
  // the onboarding checklist and the Recently Added panel so both write through
  // the targeted admin RPC instead of upserting a whole stale checklist row.
  async function writeChecklistFiles(applicantId, item, oldPath, files) {
    let newPath = null
    let replacedPath = null   // the path the database reports it replaced

    if (files.length > 0) {
      newPath = await writeChecklistZip(supabase, item.bucket, applicantId, item.key, files)

      // Targeted RPC: writes only this item's URL (and clears its volunteer flag
      // server-side). It never touches other URLs, flags, or approvals, so a
      // concurrently-uploaded document isn't clobbered.
      const { data: rpcReplaced, error } = await supabase.rpc('admin_set_checklist_file', {
        p_applicant_id: applicantId,
        p_item_key: item.key,
        p_url: newPath,
      })
      if (error) {
        await supabase.storage.from(item.bucket).remove([newPath])   // don't leave the new zip orphaned
        throw error
      }
      replacedPath = rpcReplaced
    } else {
      // Last file removed — clear just this item's path.
      const { error } = await supabase.from('onboarding_checklists')
        .update({ [item.urlKey]: null, updated_at: new Date().toISOString() })
        .eq('applicant_id', applicantId)
      if (error) throw error
    }

    // The old zip is superseded; delete it so replaced/removed files don't pile up.
    // The RPC returns the path it actually replaced; the path this page read is
    // cleaned up too.
    await removeReplacedFiles(supabase, item.bucket, item.label, [replacedPath, oldPath], newPath)

    return newPath
  }

  // Onboarding checklist target: updates the selected applicant's local state.
  async function commitChecklistFiles(applicantId, item, oldPath, files) {
    const newPath = await writeChecklistFiles(applicantId, item, oldPath, files)

    setChecklist(prev => ({
      ...prev,
      [item.urlKey]: newPath,
      volunteer_uploads: newPath
        ? (prev.volunteer_uploads || []).filter(k => k !== item.key)
        : (prev.volunteer_uploads || []),
    }))
    setChecklistFiles(prev => {
      const next = { ...prev }
      if (newPath) next[item.key] = { path: newPath, files: files.map(({ name, source }) => ({ name, source })) }
      else delete next[item.key]
      return next
    })
  }

  // Recently Added target: same storage/RPC write, but updates the completed
  // applicant's state instead of the selected applicant's. The volunteer-upload
  // flag is kept in sync locally too — the RPC clears it server-side.
  async function commitRecentChecklistFiles(applicantId, item, oldPath, files) {
    const newPath = await writeChecklistFiles(applicantId, item, oldPath, files)

    setRecentChecklist(prev => ({
      ...prev,
      [applicantId]: {
        ...(prev[applicantId] || { ...EMPTY_CHECKLIST }),
        [item.urlKey]: newPath,
        volunteer_uploads: newPath
          ? (prev[applicantId]?.volunteer_uploads || []).filter(k => k !== item.key)
          : (prev[applicantId]?.volunteer_uploads || []),
      },
    }))
    setRecentFiles(prev => {
      const app = { ...(prev[applicantId] || {}) }
      if (newPath) app[item.key] = { path: newPath, files: files.map(({ name, source }) => ({ name, source })) }
      else delete app[item.key]
      return { ...prev, [applicantId]: app }
    })
  }

  // Adds the picked files to whatever is already on the item.
  async function handleFileUpload(applicantId, item, filesArr) {
    if (!filesArr.length || !item.bucket || !item.urlKey) return

    const tooBig = filesArr.find(file => file.size > MAX_FILE_SIZE)
    if (tooBig) { msg(`${tooBig.name} is larger than 5 MB`, 'error'); return }

    setUploadingKey(item.key)

    try {
      const { path: oldPath, flagged } = await getFreshItemState(applicantId, item)
      const existing = oldPath ? await readStoredFiles(supabase, item.bucket, oldPath, flagged, true) : []

      const taken = new Set(existing.map(f => f.name))
      const added = filesArr.map(file => {
        const name = uniqueFileName(file.name, taken)
        taken.add(name)
        return { name, data: file, source: 'admin' }
      })

      await commitChecklistFiles(applicantId, item, oldPath, [...existing, ...added])
      msg(added.length === 1 ? `${item.label}: ${added[0].name} uploaded` : `${item.label}: ${added.length} files uploaded`)
    } catch (e) {
      msg(await describeStorageError(e, 'Upload failed'), 'error')
    } finally {
      setUploadingKey(null)
    }
  }

  // Removes one file from the item (permanently deletes it from storage).
  async function handleRemoveFile(applicantId, item, fileName) {
    const ok = await confirmAction({
      label: 'Remove this file?',
      confirmText: 'Yes',
      cancelText: 'No',
      danger: true,
    })
    if (!ok) return

    setRemovingFile({ itemKey: item.key, name: fileName })

    try {
      const { path: oldPath, flagged } = await getFreshItemState(applicantId, item)
      const existing  = oldPath ? await readStoredFiles(supabase, item.bucket, oldPath, flagged, true) : []
      const remaining = existing.filter(f => f.name !== fileName)

      if (remaining.length === existing.length) {
        // Already gone (e.g. someone else changed it) — resync the list.
        msg('That file is no longer on record', 'error')
        await loadChecklist(applicantId)
        return
      }

      await commitChecklistFiles(applicantId, item, oldPath, remaining)
      msg(`${fileName} removed`)
    } catch (e) {
      msg(await describeStorageError(e, 'Remove failed'), 'error')
    } finally {
      setRemovingFile(null)
    }
  }

  // The row points at an object that is no longer in Storage (old uploads that
  // were offloaded/deleted), so there is nothing to list, open, or merge into.
  // Drop just the DB reference so the item isn't stuck. Storage is deliberately
  // left alone: "Object not found" is also what a permissions failure looks
  // like, so deleting here could destroy a file this session merely can't see.
  async function handleClearBrokenFile(applicantId, item) {
    const ok = await confirmAction({
      label: 'Missing file. Delete the reference?',
      confirmText: 'Yes',
      cancelText: 'No',
      danger: false,
    })
    if (!ok) return

    setRemovingFile({ itemKey: item.key, name: null })
    try {
      const { error } = await supabase.from('onboarding_checklists')
        .update({ [item.urlKey]: null, updated_at: new Date().toISOString() })
        .eq('applicant_id', applicantId)
      if (error) throw error

      setChecklist(prev => ({ ...prev, [item.urlKey]: null }))
      setChecklistFiles(prev => { const next = { ...prev }; delete next[item.key]; return next })
      msg(`${item.label} cleared — you can upload a new file`)
    } catch (e) {
      msg(await describeStorageError(e, 'Could not clear the file'), 'error')
    } finally {
      setRemovingFile(null)
    }
  }

  // Opens a single file from a stored document in a new tab. The document is a
  // zip, so the named entry is extracted first (see extractStoredFile).
  async function openStoredFile(item, path, fileName) {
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
      const detail = await describeStorageError(e)
      // A missing object is a dead reference, not a permissions problem — say
      // so, and offer to clear it (the row can then take a new upload).
      if (/object not found|not_found|404/i.test(detail)) {
        msg(`File is missing from Storage: ${detail}`, 'error')
      } else {
        msg(`Could not open file: ${detail}`, 'error')
      }
    }
  }

  async function openChecklistFile(item, fileName) {
    await openStoredFile(item, checklist[item.urlKey], fileName)
  }

  async function openRecentFile(applicantId, item, fileName) {
    await openStoredFile(item, recentChecklist[applicantId]?.[item.urlKey], fileName)
  }

  // Opens one file from the applicant's resume. The resume lives in the
  // "resumes" bucket under volunteer_applications.resume_url.
  async function openRecentResume(applicantId, fileName) {
    const applicant = completed.find(a => a.id === applicantId)
    await openStoredFile({ bucket: RESUME_BUCKET }, applicant?.resume_url, fileName)
  }

  // ─── Recently Added: per-item file upload ─────────────────────────────────

  // Adds the picked files to whatever is already on the item, the same way the
  // onboarding checklist does — through the targeted admin RPC, never a
  // whole-row upsert (which would rewrite other items from a stale snapshot).
  async function handleRecentFileUpload(applicantId, item, filesArr) {
    if (!filesArr.length || !item.bucket || !item.urlKey) return

    const tooBig = filesArr.find(file => file.size > MAX_FILE_SIZE)
    if (tooBig) { msg(`${tooBig.name} is larger than 5 MB`, 'error'); return }

    setRecentUploadingKey(`${applicantId}-${item.key}`)

    try {
      const { path: oldPath, flagged } = await getFreshItemState(applicantId, item)
      const existing = oldPath ? await readStoredFiles(supabase, item.bucket, oldPath, flagged, true) : []

      const taken = new Set(existing.map(f => f.name))
      const added = filesArr.map(file => {
        const name = uniqueFileName(file.name, taken)
        taken.add(name)
        return { name, data: file, source: 'admin' }
      })

      await commitRecentChecklistFiles(applicantId, item, oldPath, [...existing, ...added])
      msg(added.length === 1 ? `${item.label}: ${added[0].name} uploaded` : `${item.label}: ${added.length} files uploaded`)
    } catch (e) {
      msg(await describeStorageError(e, 'Upload failed'), 'error')
    } finally {
      setRecentUploadingKey(null)
    }
  }

  // Removes one file from the item (rebuilds the zip without it).
  async function handleRecentRemoveFile(applicantId, item, fileName) {
    const ok = await confirmAction({
      label: 'Remove this file?',
      confirmText: 'Yes',
      cancelText: 'No',
      danger: true,
    })
    if (!ok) return

    setRecentRemovingFile({ applicantId, itemKey: item.key, name: fileName })

    try {
      const { path: oldPath, flagged } = await getFreshItemState(applicantId, item)
      const existing  = oldPath ? await readStoredFiles(supabase, item.bucket, oldPath, flagged, true) : []
      const remaining = existing.filter(f => f.name !== fileName)

      if (remaining.length === existing.length) {
        msg('That file is no longer on record', 'error')
        return
      }

      await commitRecentChecklistFiles(applicantId, item, oldPath, remaining)
      msg(`${fileName} removed`)
    } catch (e) {
      msg(await describeStorageError(e, 'Remove failed'), 'error')
    } finally {
      setRecentRemovingFile(null)
    }
  }

  // The row points at an object that is no longer in Storage. Drop just the DB
  // reference so the item isn't stuck and a new file can be attached.
  async function handleRecentClearBrokenFile(applicantId, item) {
    const ok = await confirmAction({
      label: 'Missing file. Delete the reference?',
      confirmText: 'Yes',
      cancelText: 'No',
      danger: false,
    })
    if (!ok) return

    setRecentRemovingFile({ applicantId, itemKey: item.key, name: null })
    try {
      const { error } = await supabase.from('onboarding_checklists')
        .update({ [item.urlKey]: null, updated_at: new Date().toISOString() })
        .eq('applicant_id', applicantId)
      if (error) throw error

      setRecentChecklist(prev => ({
        ...prev,
        [applicantId]: {
          ...(prev[applicantId] || { ...EMPTY_CHECKLIST }),
          [item.urlKey]: null,
          volunteer_uploads: (prev[applicantId]?.volunteer_uploads || []).filter(k => k !== item.key),
        },
      }))
      setRecentFiles(prev => {
        const app = { ...(prev[applicantId] || {}) }
        delete app[item.key]
        return { ...prev, [applicantId]: app }
      })
      msg(`${item.label} cleared — you can upload a new file`)
    } catch (e) {
      msg(await describeStorageError(e, 'Could not clear the file'), 'error')
    } finally {
      setRecentRemovingFile(null)
    }
  }

  // ─── Recently Added: resume files ──────────────────────────────────────────

  // The resume is stored the same way as the other documents: a zip in the
  // "resumes" bucket that volunteer_applications.resume_url points at. Older
  // applications have a single file there instead, which readStoredFiles
  // returns as a one-file list — so both shapes are handled by the same code.

  // Re-reads the applicant's current resume path so a resume attached from
  // elsewhere (e.g. the application form) isn't overwritten by a stale copy.
  async function getFreshResumePath(applicantId) {
    const { data, error } = await supabase.from('volunteer_applications')
      .select('resume_url')
      .eq('id', applicantId)
      .maybeSingle()
    if (error) throw error
    return data?.resume_url ?? null
  }

  // Writes the resume's full file list as a new zip and points resume_url at
  // it, then deletes the object it replaces. An empty list clears the reference.
  async function commitRecentResume(applicantId, oldPath, files) {
    let newPath = null

    if (files.length > 0) {
      newPath = await writeChecklistZip(supabase, RESUME_BUCKET, applicantId, 'resume', files)

      const { error } = await supabase.from('volunteer_applications')
        .update({ resume_url: newPath })
        .eq('id', applicantId)
      if (error) {
        await supabase.storage.from(RESUME_BUCKET).remove([newPath])  // don't leave the new zip orphaned
        throw error
      }
    } else {
      const { error } = await supabase.from('volunteer_applications')
        .update({ resume_url: null })
        .eq('id', applicantId)
      if (error) throw error
    }

    // The old object is superseded; delete it so replaced/removed resumes
    // don't pile up.
    if (oldPath && oldPath !== newPath) {
      const { error: delErr } = await supabase.storage.from(RESUME_BUCKET).remove([oldPath])
      if (delErr) console.warn('Could not delete old resume file:', delErr)
    }

    setCompleted(prev => prev.map(a => (a.id === applicantId ? { ...a, resume_url: newPath } : a)))
    setRecentResume(prev => {
      const next = { ...prev }
      if (newPath) next[applicantId] = { path: newPath, files: files.map(({ name, source }) => ({ name, source })) }
      else delete next[applicantId]
      return next
    })
  }

  // Adds the picked files to whatever resumes are already on file.
  async function handleRecentResumeUpload(applicantId, filesArr) {
    if (!filesArr.length) return

    const tooBig = filesArr.find(file => file.size > MAX_FILE_SIZE)
    if (tooBig) { msg(`${tooBig.name} is larger than 5 MB`, 'error'); return }

    setRecentResumeBusy({ applicantId, action: 'upload' })

    try {
      const oldPath = await getFreshResumePath(applicantId)
      const existing = oldPath ? await readStoredFiles(supabase, RESUME_BUCKET, oldPath, false, true) : []

      const taken = new Set(existing.map(f => f.name))
      const added = filesArr.map(file => {
        const name = uniqueFileName(file.name, taken)
        taken.add(name)
        return { name, data: file, source: 'admin' }
      })

      await commitRecentResume(applicantId, oldPath, [...existing, ...added])
      msg(added.length === 1 ? `Resume: ${added[0].name} uploaded` : `Resume: ${added.length} files uploaded`)
    } catch (e) {
      msg(await describeStorageError(e, 'Upload failed'), 'error')
    } finally {
      setRecentResumeBusy(null)
    }
  }

  // Removes one resume file (rebuilds the zip without it).
  async function handleRecentResumeRemove(applicantId, fileName) {
    const ok = await confirmAction({
      label: 'Remove this file?',
      confirmText: 'Yes',
      cancelText: 'No',
      danger: true,
    })
    if (!ok) return

    setRecentResumeBusy({ applicantId, action: 'remove', name: fileName })

    try {
      const oldPath = await getFreshResumePath(applicantId)
      const existing  = oldPath ? await readStoredFiles(supabase, RESUME_BUCKET, oldPath, false, true) : []
      const remaining = existing.filter(f => f.name !== fileName)

      if (remaining.length === existing.length) {
        msg('That file is no longer on record', 'error')
        return
      }

      await commitRecentResume(applicantId, oldPath, remaining)
      msg(`${fileName} removed`)
    } catch (e) {
      msg(await describeStorageError(e, 'Remove failed'), 'error')
    } finally {
      setRecentResumeBusy(null)
    }
  }

  // The resume points at an object that is no longer in Storage, so there is
  // nothing to list, open, or merge into. Drop just the DB reference so the
  // row isn't stuck. Storage is deliberately left alone: "Object not found" is
  // also what a permissions failure looks like, so deleting here could destroy
  // a file this session merely can't see.
  async function handleRecentClearBrokenResume(applicantId) {
    const ok = await confirmAction({
      label: 'Missing file. Delete the reference?',
      confirmText: 'Yes',
      cancelText: 'No',
      danger: false,
    })
    if (!ok) return

    setRecentResumeBusy({ applicantId, action: 'clear' })
    try {
      const { error } = await supabase.from('volunteer_applications')
        .update({ resume_url: null })
        .eq('id', applicantId)
      if (error) throw error

      setCompleted(prev => prev.map(a => (a.id === applicantId ? { ...a, resume_url: null } : a)))
      setRecentResume(prev => {
        const next = { ...prev }
        delete next[applicantId]
        return next
      })
      msg('Resume cleared — you can upload a new file')
    } catch (e) {
      msg(await describeStorageError(e, 'Could not clear the file'), 'error')
    } finally {
      setRecentResumeBusy(null)
    }
  }

  async function openResume(resumeUrl) {
    if (!resumeUrl) return

    // A resume is normally a single file, but the Recently Added panel can
    // attach more than one — those are stored as a zip. Open the first file
    // inside the archive so this button still opens the resume itself.
    if (/\.zip$/i.test(resumeUrl)) {
      try {
        const files = await readStoredFiles(supabase, RESUME_BUCKET, resumeUrl, false, false)
        if (files.length > 0) {
          await openStoredFile({ bucket: RESUME_BUCKET }, resumeUrl, files[0].name)
          return
        }
      } catch (e) {
        console.error('Could not read resume archive:', e)
      }
    }

    const { data, error } = await supabase.storage.from(RESUME_BUCKET).createSignedUrl(resumeUrl, 60)
    if (error) { msg('Could not load resume', 'error'); return }
    window.open(data.signedUrl, '_blank')
  }

  async function makeApplicantZip(applicant) {
    const { data: cl, error } = await supabase
        .from('onboarding_checklists')
        .select('*')
        .eq('applicant_id', applicant.id)
        .maybeSingle()
    const fileUrls = []

    if (error) {
      throw new Error(`Could not find applicant onboarding checklist: ${error.message}`)
    }

    if (applicant.resume_url) {
      const {
        data: rData,
        error: rErr
      } = await supabase.storage.from('resumes').createSignedUrl(applicant.resume_url, 300)
      if (!rErr && rData?.signedUrl) {
        const ext = applicant.resume_url.split('.').pop()
        fileUrls.push({
          label: 'Resume',
          url: rData.signedUrl,
          filename: `resume.${ext}`,
          bucket: 'resumes',
          path: applicant.resume_url
        })
      } else {
        throw new Error(`Supabase URL signing for resume failed (${rErr?.message || "No URL provided"}), try again later or contact IS`)
      }
    }

    for (const item of FILE_CHECKLIST_ITEMS) {
      const storagePath = cl?.[item.urlKey]
      if (!storagePath) continue
      const { data, error } = await supabase.storage.from(item.bucket).createSignedUrl(storagePath, 300)
      if (!error && data?.signedUrl) {
        fileUrls.push({ label: item.label, url: data.signedUrl, filename: `${item.key}.${storagePath.split('.').pop()}`, bucket: item.bucket, path: storagePath, urlKey: item.urlKey, itemKey: item.key })
      } else {
        throw new Error(`Could not access ${item.label}: ${error?.message || 'No signed URL returned'}`)
      }
    }

    if (fileUrls.length === 0) {
      return {
        zip: null,
        urls: []
      }
    }

    const zip = new JSZip()

    const newFolder = zip.folder(applicant.full_name.replace(/\s+/g, '_'))
    for (const entry of fileUrls) {
      const res = await fetch(entry.url)

      if (!res.ok) throw new Error(`Could not fetch ${entry.label}`)

      newFolder.file(entry.filename, await res.blob())
    }

    const newZip = await zip.generateAsync({ type : "blob"})

    return {
      zip: newZip,
      urls: fileUrls
    }
  }


  async function uploadToOneDrive(applicant, applicantZip) {
    if (!applicantZip || applicantZip.size === 0) {
      throw new Error('Cannot upload an empty ZIP')
    }

    const { data, error } = await supabase.functions.invoke(
        'offload-create-upload-session',
        {
          body: { applicantId: applicant.id }
        }
    )

    if (error) {
      let details = error.message

      if (error.context instanceof Response) {
        const status = error.context.status
        const body = await error.context.json().catch(() => null)

        details = `HTTP ${status}: ${body?.error || body?.message || error.message}`
      }

      throw new Error(`Could not create upload session: ${details}`)
    }

    if (!data?.uploadUrl) {
      throw new Error('No upload URL returned')
    }

    const totalSize = applicantZip.size
    const chunkSize = 5 * 1024 * 1024 // microsoft requires chunk sizes to be multiples of 320 KiB
                                              // Chunking is probably overkill since simple uploads work for up
                                              // to 250 MiB, but this makes it more bulletproof

    for (let start = 0; start < totalSize; start += chunkSize) {
      const end = Math.min(start + chunkSize, totalSize) - 1

      const response = await fetch(data.uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Range': `bytes ${start}-${end}/${totalSize}`
        },
        body: applicantZip.slice(start, end + 1)
      })

      if (!response.ok) {
        throw new Error(`OneDrive upload failed (HTTP ${response.status})`)
      }

      const result = await response.json()

      if (end < totalSize - 1) {
        if (response.status !== 202) {
          throw new Error('Unexpected response during OneDrive upload')
        }

        continue
      }

      if (![200, 201].includes(response.status)) {
        throw new Error('Microsoft did not confirm upload completion')
      }

      if (
          !result.id ||
          result.size !== totalSize ||
          result.name !== data.filename
      ) {
        throw new Error('Uploaded archive metadata did not match')
      }

      console.info('[offload] OneDrive upload complete', {
        applicantId: applicant.id,
        itemId: result.id,
        filename: result.name,
        size: result.size,
        webUrl: result.webUrl || null,
        driveId: result.parentReference?.driveId || null,
        path: result.parentReference?.path || null,
      })

      return {
        itemId: result.id,
        filename: result.name,
        size: result.size,
        webUrl: result.webUrl || null,
        driveId: result.parentReference?.driveId || null,
        path: result.parentReference?.path || null,
      }
    }

    throw new Error('Upload did not complete')
  }

  async function cleanupOffload(applicant, applicantZip, oneDriveArchive) {
    const { data, error } = await supabase.functions.invoke(
        'offload-cleanup',
        {
          body: {
            applicantId: applicant.id,
            archive: oneDriveArchive ? {
              itemId:   oneDriveArchive.itemId,
              filename: oneDriveArchive.filename,
              size:     oneDriveArchive.size,
            } : null,
            files: applicantZip.urls.map(({ bucket, path }) => ({
              bucket,
              path
            }))
          }
        }
    )

    if (error) {
      let details = error.message

      if (error.context instanceof Response) {
        const status = error.context.status
        const body = await error.context.json().catch(() => null)
        details = `HTTP ${status}: ${body?.error || body?.message || error.message}`
      }

      throw new Error(`Cleanup failed: ${details}`)
    }

    if (!data?.success || data.stage !== 'offloaded') {
      throw new Error('Cleanup did not confirm successful offloading')
    }

    return data
  }

  const offloadingRef = useRef(false) // better than offloadingId I suppose

  async function handleOffload(applicant) {

    const confirmed = window.confirm(
        `Offload documents for ${applicant.full_name}?\n\n` +
        `This will archive any documents they have to OneDrive and ` +
        `permanently delete the originals from the portal, ` +
        `once the archive has been verified.\n\n` +
        `This action cannot be undone.`
    )

    if (!confirmed) return

    // multiple offloads at the same time could be a bit dangerous, so we should
    // probably wait for the current one to finish
    if (offloadingRef.current) return

    offloadingRef.current = true

    setOffloadingId(applicant.id)

    let oneDriveArchive = null
    let collectedFiles = []
    const wasRejected = applicant.stage === 'rejected'

    try {
      const applicantZip = await makeApplicantZip(applicant)
      const files = applicantZip.urls || []
      const fileNames = files.map(f => f.filename)
      const fileLabels = files.map(f => f.label)
      collectedFiles = fileLabels

      console.info('[offload] documents collected', {
        applicantId: applicant.id,
        name: applicant.full_name,
        fileCount: files.length,
        files: files.map(f => ({ label: f.label, filename: f.filename, bucket: f.bucket, path: f.path })),
      })

      if (files.length === 0) {
        console.warn('[offload] no documents found ΓÇö OneDrive upload skipped', {
          applicantId: applicant.id,
          name: applicant.full_name,
        })
      } else if (applicantZip.zip) {
        oneDriveArchive = await uploadToOneDrive(applicant, applicantZip.zip)
      }

      const cleanupResult = await cleanupOffload(applicant, applicantZip, oneDriveArchive)
      const deletedFiles = cleanupResult?.deletedFiles ?? files.length

      console.info('[offload] complete', {
        applicantId: applicant.id,
        name: applicant.full_name,
        offloadedFiles: fileNames,
        archive: oneDriveArchive,
        deletedFiles,
      })

      // Keep rejected applicants visible (name only) in the Rejected view.
      if (wasRejected) {
        const { error: keepErr } = await supabase.from('volunteer_applications')
          .update({ stage: OFFLOADED_REJECTED_STAGE })
          .eq('id', applicant.id)
        if (keepErr) msg(`Offloaded, but could not keep the name in the Rejected list: ${keepErr.message}`, 'error')
      }

      const archiveDetails = files.length === 0
        ? 'no documents found ΓÇö nothing archived to OneDrive'
        : `archived ${files.length} file${files.length !== 1 ? 's' : ''} to OneDrive (${fileNames.join(', ')})` +
          (oneDriveArchive?.webUrl ? ` at ${oneDriveArchive.webUrl}` : '')

      await audit(
          'applicant_offloaded',
          'applicant',
          applicant.id,
          applicant.full_name,
          `${archiveDetails}; ${deletedFiles} original${deletedFiles === 1 ? '' : 's'} removed from Supabase Storage`
      )

      await loadAll() // we don't want to offload someone twice

      msg(files.length === 0
        ? `Offloaded ${applicant.full_name}: no documents found ΓÇö nothing archived`
        : `Offloaded ${applicant.full_name}: ${files.length} file${files.length !== 1 ? 's' : ''} archived (${fileLabels.join(', ')})`)

    } catch (error) {
      console.error('[offload] failed', {
        applicantId: applicant.id,
        name: applicant.full_name,
        collectedFiles,
        archive: oneDriveArchive,
        error,
      })
      msg(`Offload failed: "${error.message}"` + (oneDriveArchive ? "(OneDrive archive successfully created)" : ""), 'error')
    } finally {
      setOffloadingId(null)
      offloadingRef.current = false
    }
  }

  // ─── Create volunteer profile ──────────────────────────────────────────────
  // Account creation is intentionally guard-free: affiliation, position, and
  // required docs are enforced later — by the onboarding steps and the gated
  // "Move to Waitlist" action — instead of blocking creation.

  // Shared account-creation core for the interview and onboarding entry
  // points. Creates the auth user + profiles row. Returns the new profile id,
  // or null (with an error toast) when anything failed. `form` supplies the
  // staff-entered extras/position and may be empty. `tbTestUploaded` records
  // whether a TB test document is already on file for the applicant.
  async function createAccountAndProfile(applicant, affil, form, tbTestUploaded = false) {
    const { data: fnData, error: fnErr } = await supabase.functions.invoke('create-volunteer', {
      body: { email: applicant.email, password: 'BFC2025!' },
    })
    if (fnErr) { msg(fnErr.message, 'error'); return null }
    if (fnData?.error) { msg(fnData.error, 'error'); return null }

    const { error: profileErr } = await supabase.from('profiles').insert(
      buildProfileInsert(fnData.user.id, applicant, affil, form, tbTestUploaded)
    )
    if (profileErr) { msg(profileErr.message, 'error'); return null }
    return fnData.user.id
  }

  // Full profiles-row mapping used at creation. The onboarding-final sync
  // reuses this and keeps only the onboarding-owned columns (see SYNC_COLUMNS):
  // identity/contact columns are set once here, and the avatar only exists
  // at creation time.
  // `tbTestUploaded` says whether a TB test document is on file for this
  // applicant — it decides the TB expiration fallback (see tb_exp below).
  function buildProfileInsert(uid, applicant, affil, form, tbTestUploaded = false) {
    const isProvider = affil === 'provider'
    // A real expiration date is a "YYYY-MM-DD" string. "N/A" and "expired"
    // are placeholders used elsewhere for credentials and mean no date here.
    const tbExpDate = form.tb_exp && form.tb_exp !== 'N/A' && form.tb_exp !== 'expired'
      ? form.tb_exp
      : ''
    // profiles has no dedicated columns for educational_background, the raw
    // `skills` text field, or reference contacts — fold them into
    // admin_notes so this info isn't silently dropped when the applicant
    // becomes a volunteer profile.
    const extraInfo = [
      applicant.educational_background ? `Educational Background: ${applicant.educational_background}` : null,
      applicant.skills ? `Additional Skills: ${applicant.skills}` : null,
      formatReference(applicant.ref1_name, applicant.ref1_contact) ? `Reference 1: ${formatReference(applicant.ref1_name, applicant.ref1_contact)}` : null,
      formatReference(applicant.ref2_name, applicant.ref2_contact) ? `Reference 2: ${formatReference(applicant.ref2_name, applicant.ref2_contact)}` : null,
    ].filter(Boolean).join('\n')

    return {
      id: uid, full_name: applicant.full_name, email: applicant.email,
      phone: applicant.phone || null, role: 'volunteer', affiliation: affil || null,
      languages: joinWithOther(applicant.languages_spoken, applicant.languages_other) || applicant.languages || null,
      default_role: form.default_role || null,
      status: 'active',
      avatar_url: applicantAvatarPath || null,
      sma_name:    affil === 'missionary' ? (form.sma_name    || null) : null,
      sma_contact: affil === 'missionary' ? (form.sma_contact || null) : null,
      school:      affil === 'student'    ? (form.school      || null) : null,
      major:       affil === 'student'    ? (form.major       || null) : null,
      intern_school:     affil === 'intern' ? (form.intern_school     || null) : null,
      intern_department: affil === 'intern' ? (form.intern_department || null) : null,
      advisor_name:      affil === 'intern' ? (form.advisor_name      || null) : null,
      advisor_contact:   affil === 'intern' ? (form.advisor_contact   || null) : null,
      credentials: isProvider ? (form.credentials || null) : (joinWithOther(applicant.certifications, applicant.certifications_other) || applicant.credentials || null),
      license_exp: isProvider ? (form.license_exp || null) : null,
      bls_exp:     isProvider ? (form.bls_exp     || null) : null,
      dea_exp:     isProvider ? (form.dea_exp     || null) : null,
      ftca_exp:    isProvider ? (form.ftca_exp    || null) : null,
      // TB expiration: use the date staff entered. With no date, a TB test
      // document on file means the test exists but its expiry was never
      // recorded — store null so the profile shows "Not set". With no
      // document either, the test doesn't apply to this volunteer — "N/A".
      // The "N/A"/"expired" sentinels are placeholders, not real dates: they
      // can be carried over from a profile created earlier in onboarding, so
      // they fall through to the document-based fallback below.
      tb_exp:      tbExpDate || (tbTestUploaded ? null : 'N/A'),
      admin_notes: [notesDraft || applicant.notes || null, extraInfo || null].filter(Boolean).join('\n\n') || null,
    }
  }

  // Columns owned by the onboarding flow, copied onto the profile when an
  // applicant finishes onboarding.
  const SYNC_COLUMNS = [
    'affiliation', 'default_role',
    'sma_name', 'sma_contact', 'school', 'major',
    'intern_school', 'intern_department', 'advisor_name', 'advisor_contact',
    'credentials', 'license_exp', 'bls_exp', 'dea_exp', 'ftca_exp', 'tb_exp',
    'admin_notes',
  ]

  // Final onboarding gate: moves the selected applicant to the waitlist.
  // Requires the complete file (affiliation + position + required approvals —
  // the same allStepsValid check as the UI). Creates the profile first when
  // the applicant doesn't have one yet, syncs the finalized info onto it, then
  // moves the application to completed and adds them to the waitlist.
  async function finalizeOnboardingMoveToWaitlist() {
    const applicant = selected
    if (!applicant) return
    if (!allStepsValid) {
      const parts = []
      if (missingRequiredDocs.length > 0) parts.push(`Missing required: ${missingRequiredDocs.join(', ')}.`)
      if (missingApprovalDocs.length > 0) parts.push(`Missing approval: ${missingApprovalDocs.join(', ')}.`)
      msg(parts.join(' ') || `Missing required: ${getMissingOnboardingRequirements().join(', ')}.`, 'error')
      if (!step1Valid()) setOnboardStep(1)
      else if (!step2Valid) setOnboardStep(2)
      else setOnboardStep(3)
      return
    }
    setMovingStage(true)
    // Read the TB test upload state from the DB so the expiration fallback
    // reflects the documents actually on file, not a stale local checklist.
    const tbTestUploaded = await hasUploadedTbTest(applicant.id)
    let uid = applicant.volunteer_id
    if (!uid) {
      uid = await createAccountAndProfile(applicant, onboardForm.affiliation, onboardForm, tbTestUploaded)
      if (!uid) { setMovingStage(false); return }
      if (onVolunteerCreated) onVolunteerCreated()
    }
    const full = buildProfileInsert(uid, applicant, onboardForm.affiliation, onboardForm, tbTestUploaded)
    const syncPatch = Object.fromEntries(Object.entries(full).filter(([k]) => SYNC_COLUMNS.includes(k)))
    const { error: syncErr } = await supabase.from('profiles').update(syncPatch).eq('id', uid)
    if (syncErr) { msg(`Profile sync failed: ${syncErr.message}`, 'error'); setMovingStage(false); return }
    const { error: appErr } = await supabase.from('volunteer_applications')
      .update({ volunteer_id: uid, stage_updated_at: new Date().toISOString() })
      .eq('id', applicant.id)
    if (appErr) { msg(`Failed to update application: ${appErr.message}`, 'error'); setMovingStage(false); return }

    await audit('onboarding_complete', 'volunteer', uid, applicant.full_name, 'onboarding complete — moved to waitlist')
    if (onVolunteerCreated) onVolunteerCreated()
    const updated = { ...applicant, volunteer_id: uid }
    setSelected(prev => prev?.id === applicant.id ? updated : prev)
    await moveToWaitlist(updated)
    setMovingStage(false)
  }

  // ─── Select applicant ─────────────────────────────────────────────────────

  async function selectApplicant(a) {
    let applicant = a

    // re-fetch the applicant row if it's in the interview stage, to ensure interview_scheduled_at is up to date
    if (a.stage === 'interview') {
      const { data, error } = await supabase
        .from('volunteer_applications')
        .select('*')
        .eq('id', a.id)
        .single()

      if (error) {
        console.error('failed to refresh applicant on select:', error)
      } else if (data) {
        applicant = data
        setApplicants(prev => prev.map(app => app.id === data.id ? data : app))
      }
    }

    setSelected(applicant)
    setOnboardStep(1)
    setSaveError(null)
    setChecklist(EMPTY_CHECKLIST)
    setChecklistFiles({})
    setNotesDraft(a.notes || '')

    // Staff-entered values (affiliData) take priority if they've already
    // been filled in; otherwise fall back to what the applicant told us on
    // the application itself (School/Program), so nobody has to re-ask a
    // question already answered.
    const affiliData = applicant.onboard_affil_data || {}
    let profileTbExp = ''
    if (applicant.stage === 'onboarding' && applicant.volunteer_id) {
      const { data: profileRow } = await supabase
        .from('profiles')
        .select('tb_exp')
        .eq('id', applicant.volunteer_id)
        .maybeSingle()
      profileTbExp = profileRow?.tb_exp || ''
    }
    setOnboardForm({
      affiliation:   applicant.onboard_affiliation   || '',
      default_role:  applicant.onboard_default_role  || '',
      preferred_slots: applicant.onboard_preferred_slots || [],
      preferred_roles: applicant.onboard_preferred_roles || [],
      sma_name:          affiliData.sma_name          || '',
      sma_contact:       affiliData.sma_contact        || '',
      school:            affiliData.school             || applicant.school  || '',
      major:             affiliData.major              || applicant.program || '',
      intern_school:     affiliData.intern_school      || '',
      intern_department: affiliData.intern_department  || '',
      advisor_name:      affiliData.advisor_name       || '',
      advisor_contact:   affiliData.advisor_contact    || '',
      credentials:       affiliData.credentials        || '',
      license_exp:       affiliData.license_exp        || '',
      bls_exp:           affiliData.bls_exp            || '',
      dea_exp:           affiliData.dea_exp            || '',
      ftca_exp:          affiliData.ftca_exp           || '',
      tb_exp:            profileTbExp                   || affiliData.tb_exp || '',
    })

    // Always re-read the checklist when opening an applicant so the file
    // links and volunteer-upload pills reflect any upload made since the
    // page was last rendered (e.g. the volunteer replaced a document).
    if (applicant.stage === 'onboarding') await loadChecklist(applicant.id)

    // Reset photo state, then load the saved avatar for an applicant who
    // already has a volunteer profile. No profile row means no picture.
    setApplicantPhotoUrl(null)
    setApplicantAvatarPath(null)
    if (applicant.volunteer_id) {
      const { data: photoProfile } = await supabase
        .from('profiles')
        .select('avatar_url')
        .eq('id', applicant.volunteer_id)
        .maybeSingle()
      if (photoProfile?.avatar_url) {
        const { data: signed } = await supabase.storage
          .from(AVATAR_BUCKET)
          .createSignedUrl(photoProfile.avatar_url, 3600)
        setApplicantPhotoUrl(signed?.signedUrl || null)
      }
    }
  }

  // ─── Derived ──────────────────────────────────────────────────────────────

  const filteredApplicants = (() => {
    const base = applicants.filter(a => a.stage === stageFilter)
    if (stageFilter === 'interview') {
      // 1. Upcoming interviews first, soonest→latest (this afternoon, tomorrow, next week...).
      // 2. Past interviews next, most recent→oldest.
      // 3. Applicants with no interview date at the bottom, sorted by application date, newest first.
      const now = new Date()
      const withDate    = base.filter(a => a.interview_scheduled_at)
      const withoutDate = base.filter(a => !a.interview_scheduled_at)

      const upcoming = withDate
        .filter(a => new Date(a.interview_scheduled_at) >= now)
        .sort((a, b) => new Date(a.interview_scheduled_at) - new Date(b.interview_scheduled_at))
      const past = withDate
        .filter(a => new Date(a.interview_scheduled_at) < now)
        .sort((a, b) => new Date(b.interview_scheduled_at) - new Date(a.interview_scheduled_at))
      const noDate = [...withoutDate].sort((a, b) => new Date(b.created_at) - new Date(a.created_at))

      return [...upcoming, ...past, ...noDate]
    }
    if (stageFilter === 'onboarding') {
      // Overdue applicants (past the 4-week deadline) float to the top. Within
      // each group, sort by interview date descending; applicants without one
      // go to the bottom.
      const byInterview = arr => {
        const withDate    = arr.filter(a =>  a.interview_scheduled_at).sort((a, b) => new Date(b.interview_scheduled_at) - new Date(a.interview_scheduled_at))
        const withoutDate = arr.filter(a => !a.interview_scheduled_at)
        return [...withDate, ...withoutDate]
      }
      const overdue = base.filter(isPastOnboardingDeadline)
      const current = base.filter(a => !isPastOnboardingDeadline(a))
      return [...byInterview(overdue), ...byInterview(current)]
    }
    if (stageFilter === 'rejected') {
      // Alphabetical by full name; offloaded rejections are included (name only).
      return [...base, ...offloadedRejected]
        .sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''))
    }
    // Default (applied): most placeable first — applicants whose availability +
    // interested roles match the most open clinic slots — then newest first.
    return [...base].sort((x, y) =>
      countOpenShiftMatches(y, staffingOpenSlots) - countOpenShiftMatches(x, staffingOpenSlots) ||
      new Date(y.created_at) - new Date(x.created_at)
    )
  })()
  const stageCounts        = STAGES.reduce((acc, s) => { acc[s] = applicants.filter(a => a.stage === s).length; return acc }, {})
  stageCounts.rejected += offloadedRejected.length

  // ─── Onboarding document validation ──────────────────────────────────────────

  const onboardingPrefsSaved  = hasSavedOnboardingPrefs(onboardForm.affiliation, onboardForm.default_role)
  const requiredChecks         = onboardingPrefsSaved
    ? getRequiredDocKeys(onboardForm.affiliation, onboardForm.default_role)
    : []
  // Required docs with no file uploaded AND not approved. Approving a required
  // doc is an explicit admin sign-off, so an approved doc never counts as
  // missing even when nothing is on file.
  const missingRequiredDocs    = requiredChecks
    .filter(key => {
      if (checklist[key]) return false
      const item = ONBOARDING_DOCS.find(i => i.key === key)
      return !item?.urlKey || !checklist[item.urlKey]
    })
    .map(key => ONBOARDING_DOCS.find(i => i.key === key)?.label ?? key)
  // Every doc field with a file on file that hasn't been approved — required or
  // not. Uploaded-but-unapproved is what blocks the waitlist hand-off.
  const missingApprovalDocs    = ONBOARDING_DOCS
    .filter(item => item.urlKey && checklist[item.urlKey] && !checklist[item.key])
    .map(item => item.label)
  const completedRequiredCount = requiredChecks.length - missingRequiredDocs.length
  const docsComplete           = missingRequiredDocs.length === 0 && missingApprovalDocs.length === 0

  // ─── Shared styles ────────────────────────────────────────────────────────

  const card       = { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', padding: '1.5rem' }
  const inputStyle = { width: '100%', padding: '0.75rem 1rem', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--text)', fontSize: '0.95rem', outline: 'none', fontFamily: 'DM Sans, sans-serif', boxSizing: 'border-box', colorScheme: 'light' }
  const labelStyle = { display: 'block', fontSize: '0.78rem', color: 'var(--muted)', marginBottom: '0.4rem', textTransform: 'uppercase', letterSpacing: '0.05em' }
  const secLabel   = { fontSize: '0.72rem', fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '0.85rem' }

  const solidBtn = (color, disabled) => ({
    padding: '0.65rem 1.35rem', borderRadius: '8px', border: 'none',
    background: disabled ? 'var(--surface)' : color,
    color: disabled ? 'var(--muted)' : '#fff',
    fontWeight: 600, cursor: disabled ? 'not-allowed' : 'pointer',
    fontFamily: 'DM Sans, sans-serif', fontSize: '0.875rem',
    opacity: disabled ? 0.5 : 1, transition: 'opacity 0.15s',
  })
  const outlineBtn = (color) => ({
    padding: '0.65rem 1.35rem', borderRadius: '8px', border: `1px solid ${color}55`,
    background: color + '12', color, fontWeight: 600, cursor: 'pointer',
    fontFamily: 'DM Sans, sans-serif', fontSize: '0.875rem',
  })
  const ghostBtn = () => ({
    padding: '0.65rem 1.25rem', borderRadius: '8px', border: '1px solid var(--border)',
    background: 'var(--surface)', color: 'var(--muted)', fontWeight: 500,
    cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', fontSize: '0.875rem',
  })

  // ─── Sub-components ───────────────────────────────────────────────────────

  function StagePill({ stage }) {
    const color = STAGE_COLORS[stage] || C.muted
    return <span style={{ fontSize: '0.72rem', padding: '0.15rem 0.6rem', borderRadius: '100px', fontWeight: 600, background: color + '18', color, border: `1px solid ${color}44` }}>{STAGE_LABELS[stage] || stage}</span>
  }

  // Applied-stage-only badge: High / Moderate / Low Staffing Need, based on
  // whether the applicant's interested role(s) + shift(s) line up with an
  // open clinic slot, or a thin waitlist for that role. Renders nothing if
  // the applicant hasn't listed any of the six scored clinic roles.
  function StaffingNeedBadge({ applicant }) {
    const level = getStaffingNeedLevel(applicant, staffingOpenSlots, staffingWaitlistCounts)
    if (!level) return null
    const { label, color } = STAFFING_NEED_STYLE[level]
    return (
      <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.6rem', borderRadius: '100px', fontWeight: 600, background: color + '18', color, border: `1px solid ${color}44`, whiteSpace: 'nowrap' }}>
        {label}
      </span>
    )
  }

  // Applied-stage-only pill: how many open clinic slots line up with the
  // applicant's interested role(s) + shift(s). Renders nothing when there's
  // no match (or no listed roles).
  function OpenShiftsBadge({ applicant }) {
    const n = countOpenShiftMatches(applicant, staffingOpenSlots)
    if (n === 0) return null
    return (
      <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.6rem', borderRadius: '100px', fontWeight: 600, background: C.blue + '18', color: C.blue, border: `1px solid ${C.blue}44`, whiteSpace: 'nowrap' }}>
        Available For {n} Open Shift{n === 1 ? '' : 's'}
      </span>
    )
  }

  function StepDots({ current, total, color }) {
    return (
      <div style={{ display: 'flex', gap: '0.35rem' }}>
        {Array.from({ length: total }).map((_, i) => (
          <div key={i} style={{ width: 28, height: 6, borderRadius: 3, background: i < current ? color : 'var(--border)', transition: 'background 0.2s' }} />
        ))}
      </div>
    )
  }

  function SavedBadge() {
    if (savingStep) {
      return <span style={{ fontSize: '0.7rem', color: 'var(--muted)', fontStyle: 'italic' }}>saving…</span>
    }
    if (saveError) {
      return <span style={{ fontSize: '0.7rem', color: C.danger, fontWeight: 600 }}>not saved</span>
    }
    return <span style={{ fontSize: '0.7rem', color: C.light, fontWeight: 600 }}>✓ saved</span>
  }

  // Shared body for the document rows (onboarding checklist, Recently Added
  // documents, Recently Added resume). The parent owns the state (which files
  // are loaded, which item is busy) and passes the per-row callbacks; this
  // component owns the hidden picker and the shared loading / stale / empty /
  // file-list UI so those behaviours cannot drift between rows.
  function AttachmentList({
    accept,
    entry,
    files,
    busy,
    uploading,
    removingName,      // file name being removed, true for "any file", or null
    clearing,          // a clear/reference removal is in flight for the row
    onOpen,
    onRemoveFile,
    onClearStale,
    onAttach,
    footer = null,
    emptyLabel = 'Stored document is empty — no files inside.',
    singleFile = false,   // only one file allowed; hide "+ Attach File" once it exists
  }) {
    const ref = useRef(null)

    const smallBtn = disabled => ({ padding: '0.2rem 0.6rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 500, cursor: disabled ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', opacity: disabled ? 0.5 : 1 })
    const attachBtn = disabled => ({ padding: '0.2rem 0.65rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 600, cursor: disabled ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)', opacity: disabled ? 0.5 : 1 })
    const linkStyle = { background: 'none', border: 'none', padding: 0, color: C.blue, textDecoration: 'underline', cursor: 'pointer', fontSize: '0.82rem', fontFamily: 'DM Sans, sans-serif', textAlign: 'left', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
    const pillStyle = { padding: '0.12rem 0.45rem', borderRadius: '999px', fontSize: '0.62rem', fontWeight: 700, letterSpacing: '0.02em', textTransform: 'uppercase', background: C.blue + '14', color: C.blue, border: `1px solid ${C.blue}44`, whiteSpace: 'nowrap', flexShrink: 0 }
    const staleRow = { display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginTop: '0.4rem' }}>
        <input ref={ref}
               type="file"
               multiple={!singleFile}
               accept={accept}
               style={{ display: 'none' }}
               onChange={e => {
                 const picked = Array.from(e.target.files || [])
                 if (picked.length > 0) onAttach(picked)
                 e.target.value = ''
               }}
        />

        {entry?.loading && <span style={{ fontSize: '0.72rem', color: 'var(--muted)', fontStyle: 'italic' }}>Loading files…</span>}

        {entry?.error && (
          <div style={staleRow}>
            {/* The stored object is gone/unreadable. Show a friendly label in the
                file-name slot (blue like a file name, but not a link) and keep
                the raw storage error in the tooltip for debugging. */}
            <span title={entry.error} style={{ fontSize: '0.82rem', color: C.blue, fontFamily: 'DM Sans, sans-serif' }}>Stale File Reference</span>
            <button type="button" onClick={onClearStale} disabled={busy}
              title="Clear the reference so you can upload a new file"
              style={smallBtn(busy)}>
              {clearing ? 'Clearing...' : 'Remove'}
            </button>
          </div>
        )}

        {/* A stored path with no readable files is an empty document (older
            clients stored an empty zip when the last file was removed) — say
            so instead of showing a blank row. */}
        {entry && !entry.loading && !entry.error && files.length === 0 && (
          <div style={staleRow}>
            <span style={{ fontSize: '0.72rem', color: C.danger }}>{emptyLabel}</span>
            <button type="button" onClick={onClearStale} disabled={busy}
              title="Clear the empty document so a new file can be attached"
              style={smallBtn(busy)}>
              {clearing ? 'Clearing...' : 'Remove'}
            </button>
          </div>
        )}

        {files.map(f => {
          const removing = removingName === true || removingName === f.name
          return (
            <div key={f.name} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <button type="button" onClick={() => onOpen(f.name)} title="Open file" style={linkStyle}>
                {f.name}
              </button>
              <button type="button" onClick={() => onRemoveFile(f.name)} disabled={busy} style={{ ...smallBtn(busy), flexShrink: 0 }}>
                {removing ? 'Removing...' : 'Remove'}
              </button>
              {f.source === 'volunteer' && <span style={pillStyle}>volunteer upload</span>}
            </div>
          )
        })}

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          {!(singleFile && files.length > 0) && (
            <button type="button" onClick={() => ref.current?.click()} disabled={busy} style={attachBtn(busy)}>
              {uploading ? 'Uploading...' : '+ Attach File'}
            </button>
          )}
          {footer}
        </div>
      </div>
    )
  }

  function FileRow({ item, applicantId }) {
    if (!item.bucket || !item.urlKey) return null

    const entry   = checklistFiles[item.key]
    const files   = entry?.files || []
    const rowBusy = uploadingKey === item.key || removingFile?.itemKey === item.key

    return (
      <AttachmentList
        accept=".pdf,.jpg,.jpeg,.png,.webp,image/*"
        entry={entry}
        files={files}
        busy={rowBusy}
        uploading={uploadingKey === item.key}
        removingName={removingFile?.itemKey === item.key ? (removingFile?.name || true) : null}
        clearing={removingFile?.itemKey === item.key}
        onOpen={name => openChecklistFile(item, name)}
        onRemoveFile={name => handleRemoveFile(applicantId, item, name)}
        onClearStale={() => handleClearBrokenFile(applicantId, item)}
        onAttach={picked => handleFileUpload(applicantId, item, picked)}
        singleFile={item.key === 'profile_picture'}
        footer={item.key === 'tb_test' && (
          <>
            <span style={{ fontSize: '0.67rem', color: 'var(--muted)', fontFamily: 'DM Sans, sans-serif' }}>Expiration Date:</span>
            <input
              type="date"
              value={onboardForm.tb_exp && onboardForm.tb_exp !== 'N/A' && onboardForm.tb_exp !== 'expired' ? onboardForm.tb_exp : ''}
              onChange={e => setOnboardForm(f => ({ ...f, tb_exp: e.target.value }))}
              onBlur={e => saveOnboardProgress(applicantId, { onboard_affil_data: buildAffilData() })}
              onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
              title="Expiration Date"
              style={{ width: '140px', padding: '0.25rem 0.55rem', borderRadius: '6px', fontSize: '0.75rem', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)', outline: 'none', boxSizing: 'border-box' }}
            />
          </>
        )}
      />
    )
  }

  // Parking pass / confidentiality agreement: the document is a PDF form that
  // gets filled out in its own modal. The row works like FileRow, except
  // "+ Attach File" becomes "Fill Out Form" and the per-file "Remove" becomes
  // "Edit". Once a form has been filled out there is no button row — the
  // "Edit" button on the saved file is the way back into the form.
  function FormRow({ item, applicantId, applicantName }) {
    const path        = checklist[item.urlKey] || null
    const fileName    = path ? path.split('/').pop() : null
    const isVolunteer = (checklist.volunteer_uploads || []).includes(item.key)

    const openForm = () => {
      if (item.key === 'confidentiality_agreement') openConfidentialityModal(applicantId, applicantName)
      else openParkingPassModal(applicantId, applicantName)
    }

    const btnStyle = { padding: '0.2rem 0.6rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginTop: '0.4rem' }}>
        {fileName ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <button type="button" onClick={() => openChecklistFile(item, fileName)} title="Open file"
              style={{ background: 'none', border: 'none', padding: 0, color: C.blue, textDecoration: 'underline', cursor: 'pointer', fontSize: '0.82rem', fontFamily: 'DM Sans, sans-serif', textAlign: 'left', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {fileName}
            </button>
            <button type="button" onClick={openForm} style={{ ...btnStyle, flexShrink: 0 }}>
              Edit
            </button>
            {isVolunteer && (
              <span style={{ padding: '0.12rem 0.45rem', borderRadius: '999px', fontSize: '0.62rem', fontWeight: 700, letterSpacing: '0.02em', textTransform: 'uppercase', background: C.blue + '14', color: C.blue, border: `1px solid ${C.blue}44`, whiteSpace: 'nowrap', flexShrink: 0 }}>volunteer upload</span>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" onClick={openForm} style={{ ...btnStyle, fontWeight: 600 }}>
              Fill Out Form
            </button>
          </div>
        )}
      </div>
    )
  }

  // ─── Recently Added rows ──────────────────────────────────────────────────
  // The completed-volunteer panel shows the same document rows as the
  // onboarding checklist (one line per file, remove/attach controls), but
  // without the approval checkbox — approval only applies during onboarding.

  function RecentFileRow({ item, applicantId }) {
    if (!item.bucket || !item.urlKey) return null

    const entry     = recentFiles[applicantId]?.[item.key]
    const files     = entry?.files || []
    const uploadKey = `${applicantId}-${item.key}`
    const removeMatches = recentRemovingFile?.applicantId === applicantId && recentRemovingFile?.itemKey === item.key
    const rowBusy   = recentUploadingKey === uploadKey || removeMatches

    return (
      <AttachmentList
        accept=".pdf,.jpg,.jpeg,.png,.webp,image/*"
        entry={entry}
        files={files}
        busy={rowBusy}
        uploading={recentUploadingKey === uploadKey}
        removingName={removeMatches ? (recentRemovingFile?.name || true) : null}
        clearing={removeMatches}
        onOpen={name => openRecentFile(applicantId, item, name)}
        onRemoveFile={name => handleRecentRemoveFile(applicantId, item, name)}
        onClearStale={() => handleRecentClearBrokenFile(applicantId, item)}
        onAttach={picked => handleRecentFileUpload(applicantId, item, picked)}
      />
    )
  }

  // Parking pass / confidentiality agreement on the Recently Added panel: the
  // saved PDF is listed like any other file, with an "Edit" button instead of
  // "Remove" and no attach button.
  function RecentFormRow({ item, applicantId, applicantName }) {
    const path        = recentChecklist[applicantId]?.[item.urlKey] || null
    const fileName    = path ? path.split('/').pop() : null
    const isVolunteer = (recentChecklist[applicantId]?.volunteer_uploads || []).includes(item.key)

    const openForm = () => {
      if (item.key === 'confidentiality_agreement') openConfidentialityModal(applicantId, applicantName, true)
      else openParkingPassModal(applicantId, applicantName, true)
    }

    const btnStyle = { padding: '0.2rem 0.6rem', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: 'var(--surface)', color: 'var(--muted)', border: '1px solid var(--border)' }

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginTop: '0.4rem' }}>
        {fileName ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <button type="button" onClick={() => openRecentFile(applicantId, item, fileName)} title="Open file"
              style={{ background: 'none', border: 'none', padding: 0, color: C.blue, textDecoration: 'underline', cursor: 'pointer', fontSize: '0.82rem', fontFamily: 'DM Sans, sans-serif', textAlign: 'left', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {fileName}
            </button>
            <button type="button" onClick={openForm} style={{ ...btnStyle, flexShrink: 0 }}>
              Edit
            </button>
            {isVolunteer && (
              <span style={{ padding: '0.12rem 0.45rem', borderRadius: '999px', fontSize: '0.62rem', fontWeight: 700, letterSpacing: '0.02em', textTransform: 'uppercase', background: C.blue + '14', color: C.blue, border: `1px solid ${C.blue}44`, whiteSpace: 'nowrap', flexShrink: 0 }}>volunteer upload</span>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" onClick={openForm} style={{ ...btnStyle, fontWeight: 600 }}>
              Fill Out Form
            </button>
          </div>
        )}
      </div>
    )
  }

  // The resume on the Recently Added panel works exactly like the other
  // document rows: every file on its own line as a blue underlined link, a
  // Remove button per file, a "volunteer upload" pill for files the applicant
  // submitted, and an always-available "+ Attach File" button (the picker
  // accepts multiple files and merges them with what is already on file).
  function RecentResumeRow({ applicantId }) {
    const entry = recentResume[applicantId]
    const files = entry?.files || []
    const busyEntry = recentResumeBusy?.applicantId === applicantId ? recentResumeBusy : null
    const busy = !!busyEntry

    return (
      <AttachmentList
        accept=".pdf,.doc,.docx,.txt,.rtf,image/*"
        entry={entry}
        files={files}
        busy={busy}
        uploading={busyEntry?.action === 'upload'}
        removingName={busyEntry?.action === 'remove' ? (busyEntry.name || true) : null}
        clearing={busyEntry?.action === 'clear'}
        onOpen={name => openRecentResume(applicantId, name)}
        onRemoveFile={name => handleRecentResumeRemove(applicantId, name)}
        onClearStale={() => handleRecentClearBrokenResume(applicantId)}
        onAttach={picked => handleRecentResumeUpload(applicantId, picked)}
      />
    )
  }

  // ─── Validity ─────────────────────────────────────────────────────────────

  function getMissingAffiliationRequirements() {
    const a = onboardForm.affiliation
    if (!a) return ['Affiliation']

    const missing = []
    if (a === 'missionary') {
      if (!onboardForm.sma_name?.trim()) missing.push('SMA Name')
      if (!onboardForm.sma_contact?.trim()) missing.push('SMA Contact')
    }
    if (a === 'student' && !onboardForm.school) {
      missing.push('School')
    }
    if (a === 'intern') {
      if (!onboardForm.intern_school) missing.push('Intern School')
      if (!onboardForm.intern_department) missing.push('Intern Department')
      if (!onboardForm.advisor_name) missing.push('Advisor Name')
      if (!onboardForm.advisor_contact) missing.push('Advisor Contact')
    }
    return missing
  }

  function getMissingOnboardingRequirements() {
    return [
      ...getMissingAffiliationRequirements(),
      ...(onboardForm.default_role ? [] : ['Default Position']),
      ...missingRequiredDocs,
    ]
  }

  function step1Valid() {
    return getMissingAffiliationRequirements().length === 0
  }
  const step2Valid    = !!onboardForm.default_role
  const allStepsValid = step1Valid() && step2Valid && docsComplete

  function profileSummary() {
    const base = [
      { label: 'Name',     value: selected?.full_name },
      { label: 'Email',    value: selected?.email },
      { label: 'Affil.',   value: onboardForm.affiliation },
      { label: 'Position', value: onboardForm.default_role },
    ]
    return base
  }

  function buildAffilData() {
    const f = onboardForm
    return {
      sma_name: f.sma_name, sma_contact: f.sma_contact,
      school: f.school, major: f.major,
      intern_school: f.intern_school, intern_department: f.intern_department,
      advisor_name: f.advisor_name, advisor_contact: f.advisor_contact,
      credentials: f.credentials,
      license_exp: f.license_exp, bls_exp: f.bls_exp, dea_exp: f.dea_exp,
      ftca_exp: f.ftca_exp, tb_exp: f.tb_exp,
    }
  }

  // ─── Affiliation pre-move modal ───────────────────────────────────────────

  function AffiliationModal() {
    if (!affiliationModal) return null
    const { applicant } = affiliationModal
    const canConfirm    = !!affiliationPick

    return (
      <div
        style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(2,30,55,0.55)', backdropFilter: 'blur(3px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}
        onClick={e => { if (e.target === e.currentTarget && !movingStage) setAffiliationModal(null) }}
      >
        <div style={{ background: 'var(--surface)', borderRadius: '14px', border: '1px solid var(--border)', boxShadow: '0 8px 48px rgba(2,65,107,0.22)', width: '100%', maxWidth: 420, padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>

          {/* Header */}
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
            <div>
              <p style={{ fontWeight: 700, fontSize: '1rem', marginBottom: '0.25rem' }}>
                Create Volunteer Profile
              </p>
              <p style={{ fontSize: '0.82rem', color: 'var(--muted)', lineHeight: 1.5 }}>
                Select <strong>{applicant.full_name}</strong>'s affiliation before confirming. This determines which onboarding email they receive. Position and documents are completed later in onboarding.
              </p>
            </div>
            {!movingStage && (
              <button
                onClick={() => setAffiliationModal(null)}
                style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: '1.2rem', lineHeight: 1, padding: '0.1rem 0.3rem', flexShrink: 0 }}
                title="Cancel"
              >×</button>
            )}
          </div>

          {/* Affiliation picker */}
          <div>
            <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--muted)', marginBottom: '0.5rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Applicant Affiliation <span style={{ color: C.danger }}>*</span>
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: '0.5rem' }}>
              {AFFILIATION_OPTIONS.map(opt => {
                const active = affiliationPick === opt.value
                const isMissionary = opt.value === 'missionary'
                return (
                  <button
                    key={opt.value}
                    onClick={() => setAffiliationPick(opt.value)}
                    disabled={movingStage}
                    style={{
                      padding: '0.65rem 0.75rem',
                      borderRadius: '10px',
                      border: `1px solid ${active ? (isMissionary ? C.light : C.blue) : 'var(--border)'}`,
                      background: active ? (isMissionary ? C.light + '18' : C.blue + '18') : 'var(--bg)',
                      color: active ? (isMissionary ? C.light : C.blue) : 'var(--text)',
                      fontWeight: active ? 700 : 400,
                      cursor: movingStage ? 'not-allowed' : 'pointer',
                      fontFamily: 'DM Sans, sans-serif',
                      fontSize: '0.85rem',
                      transition: 'all 0.15s',
                      textAlign: 'center',
                    }}
                  >
                    {opt.label}
                    {isMissionary && (
                      <span style={{ display: 'block', fontSize: '0.65rem', color: active ? C.light : 'var(--muted)', fontWeight: 400, marginTop: '0.15rem' }}>
                        missionary email
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Email preview note */}
          {affiliationPick && (
            <div style={{ padding: '0.65rem 0.9rem', borderRadius: '8px', background: C.blue + '08', border: `1px solid ${C.blue}33`, fontSize: '0.8rem', color: C.blue, lineHeight: 1.5 }}>
              {affiliationPick === 'missionary'
                ? <>Will send the <strong>Onboarding — Missionary</strong> email template unless "Create Profile Silently" is selected.</>
                : <>Will send the <strong>Onboarding Welcome</strong> email template unless "Create Profile Silently" is selected.</>
              }
            </div>
          )}

          {/* Actions */}
          <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end' }}>
            {!movingStage && (
              <button onClick={() => setAffiliationModal(null)} style={ghostBtn()}>
                Cancel
              </button>
            )}
            <button
              onClick={() => confirmCreateAtInterview(false)}
              disabled={!canConfirm || movingStage}
              style={solidBtn(C.blue, !canConfirm || movingStage)}
            >
              {movingStage ? 'Creating...' : 'Create Profile & Send Email'}
            </button>
            <button
              onClick={() => confirmCreateAtInterview(true)}
              disabled={!canConfirm || movingStage}
              style={solidBtn(C.muted, !canConfirm || movingStage)}
            >
              {movingStage ? 'Creating...' : 'Create Profile Silently'}
            </button>
          </div>
        </div>
      </div>
    )
  }

  // ── NEW: lets the admin choose between a normal rejection (sends the
  // Rejection Notice email) and a silent rejection (no email at all — for
  // accidental applications, requests to be withdrawn, wrong-system submissions, etc.) ──
  function RejectModal() {
    if (!rejectModal) return null
    const { applicant } = rejectModal

    return (
      <div
        style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(2,30,55,0.55)', backdropFilter: 'blur(3px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}
        onClick={e => { if (e.target === e.currentTarget && !movingStage) setRejectModal(null) }}
      >
        <div style={{ background: 'var(--surface)', borderRadius: '14px', border: '1px solid var(--border)', boxShadow: '0 8px 48px rgba(2,65,107,0.22)', width: '100%', maxWidth: 440, padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>

          {/* Header */}
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
            <div>
              <p style={{ fontWeight: 700, fontSize: '1rem', marginBottom: '0.25rem' }}>
                Reject Application
              </p>
              <p style={{ fontSize: '0.82rem', color: 'var(--muted)', lineHeight: 1.5 }}>
                Choose how to reject <strong>{applicant.full_name}</strong>. This determines whether they receive a rejection email.
              </p>
            </div>
            {!movingStage && (
              <button
                onClick={() => setRejectModal(null)}
                style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: '1.2rem', lineHeight: 1, padding: '0.1rem 0.3rem', flexShrink: 0 }}
                title="Cancel"
              >×</button>
            )}
          </div>

          {/* Options */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <button
              onClick={() => confirmReject(false)}
              disabled={movingStage}
              style={{
                display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '0.2rem',
                padding: '0.75rem 0.9rem', borderRadius: '10px', textAlign: 'left',
                border: `1px solid ${C.danger}55`, background: C.danger + '0a',
                cursor: movingStage ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif',
              }}
            >
              <span style={{ fontWeight: 700, fontSize: '0.88rem', color: C.danger }}>Notify &amp; Email</span>
              <span style={{ fontSize: '0.76rem', color: 'var(--muted)', lineHeight: 1.4 }}>
                Sends the <strong>Rejection Notice</strong> template to {applicant.email}.
              </span>
            </button>

            <button
              onClick={() => confirmReject(true)}
              disabled={movingStage}
              style={{
                display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '0.2rem',
                padding: '0.75rem 0.9rem', borderRadius: '10px', textAlign: 'left',
                border: '1px solid var(--border)', background: 'var(--bg)',
                cursor: movingStage ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif',
              }}
            >
              <span style={{ fontWeight: 700, fontSize: '0.88rem' }}>Silent Reject</span>
              <span style={{ fontSize: '0.76rem', color: 'var(--muted)', lineHeight: 1.4 }}>
                No email is sent. Use for accidental, duplicate, or out-of-system applications (e.g. they emailed asking to be withdrawn).
              </span>
            </button>
          </div>

          {/* Actions */}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            {!movingStage && (
              <button onClick={() => setRejectModal(null)} style={ghostBtn()}>
                Cancel
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  // ─── Parking pass modal helpers ───────────────────────────────────────────

  function openParkingPassModal(applicantId, applicantName, isRecent = false) {
    setParkingPassModal({ applicantId, applicantName, isRecent })
    setParkingPassSaving(false)
  }

  function ParkingPassModal() {
    if (!parkingPassModal) return null
    const { applicantName } = parkingPassModal
    const today  = new Date().toISOString().slice(0, 10)
    const params = new URLSearchParams({ name: applicantName || '', date: today })
    const src    = `/parking_pass.html?${params.toString()}`

    return (
      <div
        style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(2,30,55,0.55)', backdropFilter: 'blur(3px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}
        onClick={e => { if (e.target === e.currentTarget) setParkingPassModal(null) }}
      >
        <div style={{ background: 'var(--surface)', borderRadius: '14px', border: '1px solid var(--border)', boxShadow: '0 8px 48px rgba(2,65,107,0.22)', width: '100%', maxWidth: 600, maxHeight: '92vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.85rem 1.25rem', borderBottom: '1px solid var(--border)', background: 'var(--bg)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
              <span style={{ fontSize: '0.82rem', fontWeight: 700, color: C.primary, fontFamily: 'DM Sans, sans-serif', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Parking Pass</span>
              {applicantName && <span style={{ fontSize: '0.82rem', color: 'var(--muted)', fontFamily: 'DM Sans, sans-serif' }}>— {applicantName}</span>}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              {parkingPassSaving && <span style={{ fontSize: '0.78rem', color: C.blue, fontStyle: 'italic', fontFamily: 'DM Sans, sans-serif' }}>Saving PDF…</span>}
              <button onClick={() => setParkingPassModal(null)} style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: '1.2rem', lineHeight: 1, padding: '0.1rem 0.3rem' }} title="Close">×</button>
            </div>
          </div>
          <iframe
            ref={parkingPassIframeRef}
            src={src}
            title="Volunteer Parking Pass"
            style={{ flex: 1, border: 'none', minHeight: 580, background: '#f9fafb' }}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          />
        </div>
      </div>
    )
  }

  // ─── Confidentiality agreement modal helpers ──────────────────────────────

  function openConfidentialityModal(applicantId, applicantName, isRecent = false) {
    setConfidentialityModal({ applicantId, applicantName, isRecent })
    setConfidentialitySaving(false)
  }

  function ConfidentialityModal() {
    if (!confidentialityModal) return null
    const { applicantName } = confidentialityModal
    const today  = new Date().toISOString().slice(0, 10)
    const params = new URLSearchParams({ name: applicantName || '', date: today })
    const src    = `/confidentiality_agreement.html?${params.toString()}`

    return (
      <div
        style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(2,30,55,0.55)', backdropFilter: 'blur(3px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}
        onClick={e => { if (e.target === e.currentTarget) setConfidentialityModal(null) }}
      >
        <div style={{ background: 'var(--surface)', borderRadius: '14px', border: '1px solid var(--border)', boxShadow: '0 8px 48px rgba(2,65,107,0.22)', width: '100%', maxWidth: 760, maxHeight: '92vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.85rem 1.25rem', borderBottom: '1px solid var(--border)', background: 'var(--bg)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
              <span style={{ fontSize: '0.82rem', fontWeight: 700, color: C.primary, fontFamily: 'DM Sans, sans-serif', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Confidentiality Agreement</span>
              {applicantName && <span style={{ fontSize: '0.82rem', color: 'var(--muted)', fontFamily: 'DM Sans, sans-serif' }}>— {applicantName}</span>}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              {confidentialitySaving && <span style={{ fontSize: '0.78rem', color: C.blue, fontStyle: 'italic', fontFamily: 'DM Sans, sans-serif' }}>Saving PDF…</span>}
              <button onClick={() => setConfidentialityModal(null)} style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: '1.2rem', lineHeight: 1, padding: '0.1rem 0.3rem' }} title="Close">×</button>
            </div>
          </div>
          <iframe
            ref={confidentialityIframeRef}
            src={src}
            title="Volunteer & Student Confidentiality Agreement"
            style={{ flex: 1, border: 'none', minHeight: 680, background: '#f9fafb' }}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          />
        </div>
      </div>
    )
  }

  // Applied-stage-only: a plain black-and-white comparison table so several
  // applicants can be scanned side by side — staffing need, a score for
  // each of the six core clinical roles, and service-missionary status, all
  // aligned into the same columns. No color coding is used, only bold vs.
  // regular weight, so it stays scannable at a glance.
  function CompareApplicantsOverlay() {
    if (!compareOpen) return null

    const rows = applicants
      .filter(a => a.stage === 'applied')
      .map(a => ({
        id: a.id,
        name: a.full_name || 'Unnamed',
        level: getStaffingNeedLevel(a, staffingOpenSlots, staffingWaitlistCounts),
        scores: getAllRoleScores(a),
        missionary: !!a.is_service_missionary,
      }))
      .sort((x, y) => x.name.localeCompare(y.name))

    const roleShorts  = PREP_ROLES.map(r => r.short)
    const levelLabel  = { high: 'High', moderate: 'Moderate', low: 'Low' }

    const thStyle = { textAlign: 'left', padding: '0.5rem 0.6rem', borderBottom: '2px solid #000', fontSize: '0.66rem', textTransform: 'uppercase', letterSpacing: '0.04em', whiteSpace: 'nowrap', position: 'sticky', top: 0, background: '#fff' }
    const tdStyle = { padding: '0.5rem 0.6rem', borderBottom: '1px solid #ddd', whiteSpace: 'nowrap' }

    return (
      <div
        style={{ position: 'fixed', inset: 0, zIndex: 220, background: 'rgba(0,0,0,0.65)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}
        onClick={e => { if (e.target === e.currentTarget) setCompareOpen(false) }}
      >
        <div style={{ background: '#fff', color: '#000', borderRadius: '10px', border: '1px solid #000', width: '100%', maxWidth: 1040, maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', fontFamily: 'DM Sans, sans-serif' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.9rem 1.25rem', borderBottom: '2px solid #000' }}>
            <span style={{ fontSize: '0.85rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }}>Compare Applicants — Applied ({rows.length})</span>
            <button onClick={() => setCompareOpen(false)} style={{ background: 'none', border: 'none', color: '#000', cursor: 'pointer', fontSize: '1.3rem', lineHeight: 1, padding: '0.1rem 0.3rem' }} title="Close">×</button>
          </div>
          <div style={{ overflow: 'auto', padding: '0 1.25rem' }}>
            {rows.length === 0 ? (
              <p style={{ padding: '1.5rem 0', fontStyle: 'italic', color: '#555' }}>No applicants in the Applied stage.</p>
            ) : (
              <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: '0.8rem' }}>
                <thead>
                  <tr>
                    <th style={thStyle}>Name</th>
                    <th style={thStyle}>Staffing Need</th>
                    {roleShorts.map(s => <th key={s} style={thStyle}>{s}</th>)}
                    <th style={thStyle}>Service Missionary</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.id}>
                      <td style={{ ...tdStyle, fontWeight: 600 }}>{r.name}</td>
                      <td style={{ ...tdStyle, fontWeight: r.level === 'high' ? 700 : 400, color: r.level ? '#000' : '#999' }}>
                        {r.level ? levelLabel[r.level] : '—'}
                      </td>
                      {r.scores.map(s => (
                        <td key={s.key} style={{ ...tdStyle, fontFamily: 'DM Mono, monospace', fontWeight: s.interested ? 700 : 400, color: s.interested ? '#000' : '#999' }}>
                          {s.total}
                        </td>
                      ))}
                      <td style={{ ...tdStyle, fontWeight: r.missionary ? 700 : 400 }}>{r.missionary ? 'Yes' : 'No'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div style={{ padding: '0.7rem 1.25rem', borderTop: '1px solid #ccc' }}>
            <span style={{ fontSize: '0.68rem', color: '#555' }}>Bold role scores are roles the applicant listed interest in; gray scores are shown for comparison only. Staffing Need reflects current clinic openings and waitlist depth.</span>
          </div>
        </div>
      </div>
    )
  }

  async function saveTemplate(stage) {
    const draft = templateDrafts[stage]
    if (!draft?.subject || !draft?.body) {
      msg('Subject and body are required', 'error')
      return
    }
    setSavingTemplate(true)
    const { error } = await supabase
      .from('email_templates')
      .upsert({ stage, subject: draft.subject, body: draft.body, updated_at: new Date().toISOString() }, { onConflict: 'stage' })
    if (error) {
      msg(`Save failed: ${error.message}`, 'error')
    } else {
      setTemplates(prev => ({ ...prev, [stage]: { subject: draft.subject, body: draft.body } }))
      msg(`${TEMPLATE_LABELS[stage]} template saved`)
    }
    setSavingTemplate(false)
  }

  function updateDraft(stage, field, value) {
    setTemplateDrafts(prev => ({
      ...prev,
      [stage]: { ...(prev[stage] || {}), [field]: value },
    }))
  }
  


  // ─────────────────────────── RECENTLY ADDED ───────────────────────────────

  function RecentlyAdded() {
    if (loading) return <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>Loading...</p>

    if (completed.length === 0) return (
      <div style={{ ...card, textAlign: 'center', padding: '2.5rem' }}>
        <p style={{ color: 'var(--muted)', fontSize: '0.9rem', fontStyle: 'italic' }}>No recently added volunteers.</p>
      </div>
    )

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        {completed.map(a => {
          const cl           = recentChecklist[a.id] || {}
          const isOffloading = offloadingId === a.id
          const isExpanded   = expandedId === a.id
          // One document per stored checklist file plus the resume, which lives
          // on the application row rather than the checklist.
          const docCount     = ONBOARDING_FILE_DOCS.filter(i => cl[i.urlKey]).length + (a.resume_url ? 1 : 0)
          const docTotal     = ONBOARDING_FILE_DOCS.length + 1

          return (
            <div key={a.id} style={{ background: 'var(--surface)', border: `1px solid ${isExpanded ? C.blue + '55' : 'var(--border)'}`, borderRadius: '12px', overflow: 'hidden', transition: 'border-color 0.2s' }}>

              {/* ── Card header row ── */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem', padding: '1rem 1.25rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
                  {/* Profile photo — opens the volunteer's profile */}
                  {(() => {
                    const photoUrl   = failedPhotoIds[a.id] ? null : (recentPhotoUrls[a.id] || null)
                    const hasProfile = !!a.volunteer_id
                    return (
                      <div
                        onClick={() => { if (hasProfile) onOpenVolunteer?.(a.volunteer_id) }}
                        title={hasProfile ? 'View profile' : 'No profile yet'}
                        style={{ position: 'relative', width: 38, height: 38, borderRadius: '50%', background: C.primary + '22', border: `2px solid ${C.blue}55`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: '1rem', color: C.blue, overflow: 'hidden', cursor: hasProfile ? 'pointer' : 'default', flexShrink: 0 }}
                      >
                        {photoUrl
                          ? <img src={photoUrl} alt={a.full_name} onError={() => setFailedPhotoIds(prev => ({ ...prev, [a.id]: true }))} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                          : <span>{a.full_name?.charAt(0)}</span>
                        }
                      </div>
                    )
                  })()}
                  <div>
                    <p style={{ fontWeight: 600, fontSize: '0.95rem' }}>{a.full_name}</p>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.15rem', flexWrap: 'wrap' }}>
                      <p style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>{a.email}</p>
                      <span style={{ fontSize: '0.7rem', padding: '0.1rem 0.5rem', borderRadius: '100px', background: C.blue + '14', color: C.blue, border: `1px solid ${C.blue}33`, fontWeight: 600 }}>Active</span>
                      <span style={{ fontSize: '0.7rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace' }}>{docCount} / {docTotal} documents</span>
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button
                    onClick={() => setExpandedId(isExpanded ? null : a.id)}
                    style={{ padding: '0.35rem 0.85rem', borderRadius: '7px', fontSize: '0.75rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: isExpanded ? C.blue + '20' : C.primary + '12', color: C.blue, border: `1px solid ${C.blue}44` }}
                  >
                    {isExpanded ? '▲ Hide Documents' : `▼ View Documents (${docCount})`}
                  </button>
                  <button
                    onClick={() => handleOffload(a)}
                    disabled={offloadingId !== null}
                    style={{ padding: '0.35rem 0.85rem', borderRadius: '7px', fontSize: '0.75rem', fontWeight: 600, cursor: isOffloading ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', background: isOffloading ? 'var(--surface)' : C.primary + '12', color: isOffloading ? 'var(--muted)' : C.primary, border: `1px solid ${C.primary}${isOffloading ? '22' : '55'}`, opacity: isOffloading ? 0.6 : 1, display: 'flex', alignItems: 'center', gap: '0.35rem' }}
                  >
                    {isOffloading
                      ? <><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', border: `2px solid ${C.primary}`, borderTopColor: 'transparent', animation: 'spin 0.7s linear infinite' }} /> Offloading...</>
                      : 'OFFLOAD'
                    }
                  </button>
                </div>
              </div>

              {/* ── Expanded file panel ── */}
              {isExpanded && (
                <div style={{ borderTop: `1px solid ${C.blue}22`, background: C.primary + '08', padding: '1rem 1.25rem' }}>
                  <p style={{ ...secLabel, color: C.blue, marginBottom: '0.9rem' }}>Documents & Files</p>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>

                    {/* Resume */}
                    <div style={{ padding: '0.65rem 0.9rem', borderRadius: '8px', background: 'var(--bg)', border: '1px solid var(--border)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flex: 1, minWidth: 0 }}>
                        <span style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text)' }}>
                          Resume
                          <span style={{ fontSize: '0.7rem', color: 'var(--muted)', fontWeight: 400, marginLeft: '0.35rem' }}>(submitted with application)</span>
                        </span>
                      </div>
                      <RecentResumeRow applicantId={a.id} />
                    </div>

                    {ONBOARDING_FILE_DOCS.map(item => {
                      const isForm = ONBOARDING_FORM_DOC_KEYS.has(item.key)

                      return (
                        <div key={item.key} style={{ padding: '0.65rem 0.9rem', borderRadius: '8px', background: 'var(--bg)', border: '1px solid var(--border)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flex: 1, minWidth: 0 }}>
                            <span style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {item.label}
                            </span>
                          </div>
                          {isForm ? (
                            <RecentFormRow item={item} applicantId={a.id} applicantName={a.full_name} />
                          ) : (
                            <RecentFileRow item={item} applicantId={a.id} />
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  // ─────────────────────────── APPLICANT DETAIL ─────────────────────────────

  function ApplicantDetail({ applicant }) {
    const isApplied    = applicant.stage === 'applied'
    const isInterview  = applicant.stage === 'interview'
    const isOnboarding = applicant.stage === 'onboarding'
    const isRejected   = applicant.stage === 'rejected'

    const schoolProgram = [applicant.school, applicant.program].filter(Boolean).join(' — ')
    const languagesStr  = joinWithOther(applicant.languages_spoken, applicant.languages_other)
    const certsStr      = joinWithOther(applicant.certifications, applicant.certifications_other)
    const skillsStr     = joinWithOther(applicant.skills_selected, applicant.skills_other)
    const rolesStr      = applicant.roles_interested?.length ? applicant.roles_interested.join(', ') : null
    const availabilityStr = formatStatedAvailability(applicant)
    const ref1Str       = formatReference(applicant.ref1_name, applicant.ref1_contact)
    const ref2Str       = formatReference(applicant.ref2_name, applicant.ref2_contact)

    const fields = [
      { label: 'Email',                value: applicant.email },
      { label: 'Phone',                value: applicant.phone },
      { label: 'School / Program',     value: schoolProgram || null },
      { label: 'Educational Background', value: applicant.educational_background },
      { label: 'Languages',            value: languagesStr },
      { label: 'Additional Languages', value: applicant.languages },
      { label: 'Language Proficiency', value: applicant.language_proficiency },
      { label: 'Service Missionary',   value: applicant.is_service_missionary ? 'Yes' : 'No' },
      { label: 'Role Interest',        value: rolesStr },
      { label: 'Certifications',       value: certsStr },
      { label: 'Credentials',          value: applicant.credentials },
      { label: 'Skills',               value: skillsStr },
      { label: 'Additional Skills',    value: applicant.skills },
      { label: 'Shift Availability',   value: availabilityStr },
      { label: 'Expected Duration',    value: applicant.expected_duration },
      { label: 'Patient Care Hours',   value: applicant.patient_care_hours != null ? String(applicant.patient_care_hours) : null },
      { label: 'Referral Source',      value: applicant.referral_source },
      { label: 'Experience Notes',     value: applicant.experience_notes },
      { label: 'Reference 1',          value: ref1Str },
      { label: 'Reference 2',          value: ref2Str },
    ].filter(f => f.value)

    const checklistCount    = ONBOARDING_DOCS.filter(i => checklist[i.key]).length
    const s1 = step1Valid()
    const openShiftLines = isApplied ? getOpenShiftLines(applicant, staffingOpenSlots) : []

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>

        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
            {/* Profile photo — opens the volunteer's profile when one exists */}
            <div
              onClick={() => { if (applicant.volunteer_id) onOpenVolunteer?.(applicant.volunteer_id) }}
              title={applicant.volunteer_id ? 'View profile' : 'No profile yet'}
              style={{ position: 'relative', width: 48, height: 48, borderRadius: '50%', background: C.primary + '18', border: `2px solid ${C.blue}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: '1.2rem', color: C.blue, overflow: 'hidden', cursor: applicant.volunteer_id ? 'pointer' : 'default', flexShrink: 0 }}
            >
              {applicantPhotoUrl
                ? <img src={applicantPhotoUrl} alt={applicant.full_name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                : <span>{applicant.full_name?.charAt(0)}</span>
              }
            </div>
            <div>
              <h3 style={{ fontWeight: 600, fontSize: '1.1rem' }}>{applicant.full_name}</h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.2rem' }}>
                <StagePill stage={applicant.stage} />
                {isPastOnboardingDeadline(applicant) && (
                  <span style={{ fontSize: '0.68rem', padding: '0.15rem 0.6rem', borderRadius: '100px', fontWeight: 600, background: 'rgba(220,38,38,0.10)', color: '#dc2626', border: '1px solid rgba(220,38,38,0.35)', whiteSpace: 'nowrap' }}>
                    Past Deadline (4 Weeks)
                  </span>
                )}
                <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>Applied {applicant.created_at ? new Date(applicant.created_at).toLocaleDateString() : '—'}</span>
              </div>
            </div>
          </div>
          <button onClick={() => { setSelected(null); setOnboardStep(1) }} style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: '0.875rem', fontFamily: 'DM Sans, sans-serif' }}>Back</button>
        </div>

        {/* Application data */}
        <div style={{ ...card, padding: '1rem 1.25rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.85rem' }}>
            <p style={secLabel}>Application</p>
            {applicant.resume_url && <button onClick={() => openResume(applicant.resume_url)} style={outlineBtn(C.blue)}>View Resume</button>}
          </div>
          {fields.length === 0
            ? <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.88rem' }}>No application data on file.</p>
            : <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                {fields.map(f => <div key={f.label} style={{ padding: '0.65rem 0.9rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)', gridColumn: f.value?.length > 80 ? '1 / -1' : undefined }}><p style={{ fontSize: '0.72rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.25rem' }}>{f.label}</p><p style={{ fontSize: '0.88rem', lineHeight: 1.5 }}>{f.value}</p></div>)}
              </div>
          }
        </div>

        {/* Open Shifts — Applied stage; each interested role with the open
            shifts the applicant is available for */}
        {isApplied && openShiftLines.length > 0 && (
          <div style={{ ...card, padding: '1rem 1.25rem' }}>
            <p style={secLabel}>Open Shifts</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {openShiftLines.map(({ role, labels }) => (
                <div key={role} style={{ padding: '0.65rem 0.9rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                  <p style={{ fontSize: '0.88rem', lineHeight: 1.5 }}>
                    <span style={{ fontWeight: 600 }}>{role}: </span>
                    <span style={labels.length ? { color: 'var(--text)' } : { color: 'var(--muted)', fontStyle: 'italic' }}>
                      {labels.length ? labels.join(', ') : 'none'}
                    </span>
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Preparedness — Applied stage; breakdown opens on click */}
        {isApplied && <PreparednessPanel key={applicant.id} applicant={applicant} card={card} secLabel={secLabel} />}

        {/* Applied */}
        {isApplied && (
          <div style={{ ...card, padding: '1rem 1.25rem', borderColor: C.warn + '55', background: C.warn + '06' }}>
            <p style={{ ...secLabel, color: C.warn }}>Review</p>
            <p style={{ fontSize: '0.85rem', color: 'var(--muted)', marginBottom: '1rem', lineHeight: 1.5 }}>Review this application and decide whether to schedule an interview or reject it.</p>
            <div style={{ marginTop: '1.25rem', paddingTop: '1rem', borderTop: `1px solid ${C.warn}22`, display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button onClick={() => openRejectModal(applicant)} disabled={movingStage} style={outlineBtn(C.danger)}>Reject Application</button>
              <button onClick={() => moveToStage(applicant, 'interview')} disabled={movingStage} style={solidBtn(C.warn, movingStage)}>Move to Interview</button>
              <button onClick={() => moveToStage(applicant, 'interview', { silent: true })} disabled={movingStage} style={outlineBtn(C.muted)}>Move to Interview (Silent)</button>
            </div>
          </div>
        )}

        {/* Interview */}
        {isInterview && (
          <div style={{ ...card, padding: '1rem 1.25rem', borderColor: C.warn + '55', background: C.warn + '06' }}>
            <p style={{ ...secLabel, color: C.warn }}>Interview</p>
            <div style={{ padding: '1rem', background: 'var(--bg)', borderRadius: '10px', border: '1px solid var(--border)', marginBottom: '1.25rem' }}>
              <p style={{ ...secLabel, marginBottom: '0.5rem' }}>Schedule</p>
              <p style={{ fontSize: '0.85rem', color: 'var(--muted)', lineHeight: 1.5 }}>
                {applicant.interview_scheduled_at
                  ? 'This applicant has an interview scheduled.'
                  : 'No interview scheduled yet.'} Manage interview times from the <strong>Calendar</strong> tab.
              </p>
            </div>
            <p style={{ ...secLabel, marginBottom: '0.65rem' }}>Decision</p>

            {!applicant.interview_scheduled_at && (
              <div style={{ marginBottom: '0.85rem', padding: '0.65rem 0.9rem', borderRadius: '8px', background: C.danger + '08', border: `1px solid ${C.danger}44`, fontSize: '0.82rem', color: C.danger, fontWeight: 500, lineHeight: 1.5 }}>
                An interview must be scheduled and saved before this applicant can be moved to onboarding.
              </div>
            )}

            <div style={{ marginTop: '1.25rem', paddingTop: '1rem', borderTop: `1px solid ${C.warn}22`, display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button onClick={() => openRejectModal(applicant)} disabled={movingStage} style={outlineBtn(C.danger)}>Reject Application</button>
              <button onClick={() => openAffiliationModal(applicant)} disabled={movingStage || !applicant.interview_scheduled_at} style={solidBtn(C.blue, movingStage || !applicant.interview_scheduled_at)}>
                Create Volunteer Profile
              </button>
            </div>
          </div>
        )}

        {/* Onboarding — 3 steps */}
        {isOnboarding && (
          <div style={{ ...card, padding: '1rem 1.25rem', borderColor: C.blue + '55', background: C.blue + '06' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                <p style={{ ...secLabel, color: C.blue, marginBottom: 0 }}>Onboarding — Step {onboardStep} of {TOTAL_STEPS}</p>
                <SavedBadge />
              </div>
              <StepDots current={onboardStep} total={TOTAL_STEPS} color={C.blue} />
            </div>

            {/* Step tabs */}
            <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '1.25rem', flexWrap: 'wrap' }}>
              {[
                { n: 1, label: 'Affiliation',  valid: s1 },
                { n: 2, label: 'Position',     valid: step2Valid },
                { n: 3, label: 'Checklist',    valid: checklistCount > 0 },
              ].map(({ n, label, valid }) => (
                <button key={n} onClick={() => handleOnboardTabSwitch(applicant.id, n)} style={{ padding: '0.35rem 0.85rem', borderRadius: '8px', fontSize: '0.78rem', fontWeight: onboardStep === n ? 700 : 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', border: `1px solid ${onboardStep === n ? C.blue : valid ? C.blue + '44' : 'var(--border)'}`, background: onboardStep === n ? C.blue + '18' : 'var(--bg)', color: onboardStep === n ? C.blue : valid ? C.blue : 'var(--muted)' }}>
                  {valid && onboardStep !== n ? `${label} ✓` : label}
                </button>
              ))}
            </div>

            {/* Step 1 */}
            {onboardStep === 1 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <p style={{ fontSize: '0.95rem', fontWeight: 600 }}>What is their affiliation?</p>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: '0.6rem' }}>
                  {AFFILIATION_OPTIONS.map(opt => { const active = onboardForm.affiliation === opt.value; return <button key={opt.value} onClick={() => setOnboardForm(f => ({ ...EMPTY_FORM, affiliation: opt.value, default_role: f.default_role }))} style={{ padding: '0.75rem 1rem', borderRadius: '10px', border: `1px solid ${active ? C.blue : 'var(--border)'}`, background: active ? C.blue + '18' : 'var(--bg)', color: active ? C.blue : 'var(--text)', fontWeight: active ? 700 : 400, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', fontSize: '0.88rem', transition: 'all 0.15s' }}>{opt.label}</button> })}
                </div>
                {onboardForm.affiliation && <AffiliationExtras onboardForm={onboardForm} setOnboardForm={setOnboardForm} labelStyle={labelStyle} inputStyle={inputStyle} secLabel={secLabel} />}
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button onClick={async () => { const ok = await saveOnboardProgress(applicant.id, { onboard_affiliation: onboardForm.affiliation, onboard_affil_data: buildAffilData() }); if (ok) setOnboardStep(2) }} disabled={!onboardForm.affiliation || savingStep} style={solidBtn(C.blue, !onboardForm.affiliation || savingStep)}>Save &amp; Next</button>
                </div>
              </div>
            )}

            {/* Step 2 */}
            {onboardStep === 2 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <p style={{ fontSize: '0.95rem', fontWeight: 600 }}>Default Position</p>
                {applicant.roles_interested?.length > 0 && (
                  <p style={{ fontSize: '0.78rem', color: 'var(--muted)', marginTop: '-0.5rem' }}>
                    {applicant.full_name} expressed interest in: {applicant.roles_interested.join(', ')}
                  </p>
                )}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: '0.6rem' }}>
                  {ROLES.map(role => {
                    const active    = onboardForm.default_role === role
                    return (
                      <button key={role} onClick={() => setOnboardForm(f => ({ ...f, default_role: role }))} style={{ position: 'relative', padding: '0.65rem 0.9rem', borderRadius: '10px', textAlign: 'left', border: `1px solid ${active ? C.blue : 'var(--border)'}`, background: active ? C.blue + '18' : 'var(--bg)', color: active ? C.blue : 'var(--text)', fontWeight: active ? 700 : 400, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', fontSize: '0.82rem', transition: 'all 0.15s' }}>
                        {role}
                      </button>
                    )
                  })}
                </div>
                <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end' }}>
                  <button onClick={() => handleOnboardTabSwitch(applicant.id, 1)} style={ghostBtn()}>Back</button>
                  <button onClick={async () => { const ok = await saveOnboardProgress(applicant.id, { onboard_default_role: onboardForm.default_role || null }); if (ok) setOnboardStep(3) }} disabled={!step2Valid || savingStep} style={solidBtn(C.blue, !step2Valid || savingStep)}>Save &amp; Next</button>
                </div>
              </div>
            )}

            {/* Step 3 */}
            {onboardStep === 3 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <p style={{ fontSize: '0.95rem', fontWeight: 600 }}>Onboarding Checklist</p>
                  {onboardingPrefsSaved && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <span style={{ fontSize: '0.78rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace' }}>{completedRequiredCount} / {requiredChecks.length} Required Complete</span>
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  {ONBOARDING_DOCS.map(item => {
                      const checked = checklist[item.key]
                      const isRequired = requiredChecks.includes(item.key)
                      return (
                        <div key={item.key} style={{ padding: '0.85rem 1rem', borderRadius: '10px', border: `1px solid ${checked ? C.blue + '55' : 'var(--border)'}`, background: checked ? C.blue + '08' : 'var(--bg)', transition: 'all 0.15s' }}>
                          <div onClick={() => !savingChecklist && toggleChecklistItem(applicant.id, item.key, !checked)} style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', cursor: 'pointer' }}>
                            <span style={{ fontSize: '0.68rem', color: 'var(--muted)', fontWeight: 600 }}>Approve:</span>
                            <div style={{ width: 20, height: 20, borderRadius: '5px', flexShrink: 0, border: `2px solid ${checked ? C.blue : 'var(--border)'}`, background: checked ? C.blue : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'all 0.15s' }}>
                              {checked && <svg width="11" height="9" viewBox="0 0 11 9" fill="none"><path d="M1 4L4 7L10 1" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                            </div>
                            <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                              <span style={{ fontSize: '0.9rem', fontWeight: checked ? 600 : 400, color: checked ? 'var(--text)' : 'var(--muted)', transition: 'color 0.15s' }}>
                                {item.label}
                                {isRequired && <span style={{ color: C.blue, fontWeight: 700 }}> *</span>}
                              </span>
                            </div>
                            {checked && <span style={{ fontSize: '0.72rem', color: C.blue, fontWeight: 600, flexShrink: 0 }}>Complete</span>}
                          </div>
                          {item.bucket && (ONBOARDING_FORM_DOC_KEYS.has(item.key)
                            ? <FormRow item={item} applicantId={applicant.id} applicantName={applicant.full_name} />
                            : <FileRow item={item} applicantId={applicant.id} />)}
                        </div>
                      )
                    })
                  }
                </div>

                {(missingRequiredDocs.length > 0 || missingApprovalDocs.length > 0) && (
                  <div style={{ padding: '0.75rem 1rem', borderRadius: '8px', background: C.danger + '08', border: `1px solid ${C.danger}44`, fontSize: '0.83rem', color: C.danger, fontWeight: 500, lineHeight: 1.6 }}>
                    {missingRequiredDocs.length > 0 && (<>
                      <span style={{ fontWeight: 700 }}>Missing required:</span>{' '}
                      <span style={{ fontWeight: 700 }}>{missingRequiredDocs.join(', ')}</span>.
                    </>)}
                    {missingRequiredDocs.length > 0 && missingApprovalDocs.length > 0 && ' '}
                    {missingApprovalDocs.length > 0 && (<>
                      <span style={{ fontWeight: 700 }}>Missing approval:</span>{' '}
                      <span style={{ fontWeight: 700 }}>{missingApprovalDocs.join(', ')}</span>.
                    </>)}
                  </div>
                )}

                <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                  <button onClick={() => handleOnboardTabSwitch(applicant.id, 2)} style={ghostBtn()}>Back</button>

                </div>

                {allStepsValid && !movingStage && (
                  <div style={{ padding: '0.85rem 1rem', borderRadius: '8px', background: C.blue + '06', border: `1px solid ${C.blue}25` }}>
                    <p style={{ ...secLabel, marginBottom: '0.6rem' }}>Profile Summary</p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                      {profileSummary().map(item => <div key={item.label} style={{ padding: '0.3rem 0.75rem', borderRadius: '100px', background: 'var(--surface)', border: '1px solid var(--border)', fontSize: '0.78rem', color: 'var(--muted)' }}><span style={{ color: 'var(--text)', fontWeight: 500 }}>{item.label}: </span>{item.value}</div>)}
                      {!applicant.volunteer_id && (
                        <div style={{ padding: '0.3rem 0.75rem', borderRadius: '100px', background: C.blue + '10', border: `1px solid ${C.blue}35`, fontSize: '0.78rem' }}><span style={{ color: 'var(--muted)', fontWeight: 500 }}>Password: </span><span style={{ fontFamily: 'DM Mono, monospace', color: C.blue, fontWeight: 600 }}>BFC2025!</span></div>
                      )}
                    </div>
                    <p style={{ fontSize: '0.8rem', color: C.light, fontWeight: 500, marginTop: '0.6rem' }}>✓ Moving to Waitlist will sync this info to their volunteer profile.</p>
                  </div>
                )}
              </div>
            )}

            {/* Actions — always visible in onboarding, bottom-right like the other stages */}
            <div style={{ marginTop: '1.25rem', paddingTop: '1rem', borderTop: `1px solid ${C.blue}22`, display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button onClick={() => openRejectModal(applicant)} disabled={movingStage || movingToWaitlistId === applicant.id} style={outlineBtn(C.danger)}>
                Reject Application
              </button>
              <button onClick={finalizeOnboardingMoveToWaitlist} disabled={movingStage || movingToWaitlistId === applicant.id || !allStepsValid} style={solidBtn(C.primary, movingStage || movingToWaitlistId === applicant.id || !allStepsValid)}>
                {movingStage || movingToWaitlistId === applicant.id ? 'Moving…' : 'Move to Waitlist'}
              </button>
            </div>
          </div>
        )}

        {(isOnboarding) && (
          <div style={{ ...card, padding: '1rem 1.25rem', background: 'var(--bg)', border: `1px solid ${C.blue}2a` }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.6rem' }}>
              <p style={{ ...secLabel, color: C.blue, marginBottom: 0 }}>Admin Notes</p>
              <span style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>{savingNotes ? 'Saving…' : 'Saved to applicant & carried to profile'}</span>
            </div>
            <textarea
              value={notesDraft}
              onChange={e => setNotesDraft(e.target.value)}
              onBlur={() => saveApplicantNotes(applicant.id, notesDraft)}
              placeholder="Notes on this person's application, needs, or wants…"
              rows={4}
              style={{ ...inputStyle, resize: 'vertical', fontFamily: 'DM Sans, sans-serif', lineHeight: 1.5 }}
            />
          </div>
        )}

        {/* Rejected */}
        {isRejected && (
          <div style={{ ...card, padding: '1rem 1.25rem', borderColor: C.danger + '44', background: C.danger + '06' }}>
            <p style={{ fontSize: '0.85rem', color: C.danger, fontWeight: 500 }}>This applicant has been rejected.</p>
          </div>
        )}
      </div>
    )
  }

  // ─────────────────────────── ROOT RENDER ──────────────────────────────────

  if (selected) {
    return (
      <div style={{ position: 'relative' }}>
        {ApplicantDetail({ applicant: selected })}
        {toast && <Toast toast={toast} />}
        <AffiliationModal />
        <RejectModal />
        <ParkingPassModal />
        <ConfidentialityModal />
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>

      {/* ── Tab switcher — now includes Email Templates ── */}
      <div style={{ display: 'flex', gap: '0.4rem', borderBottom: '1px solid var(--border)', paddingBottom: '0.75rem' }}>
        {[
          { id: 'pipeline',  label: 'Pipeline' },
          { id: 'calendar',  label: 'Calendar' },
          { id: 'recent',    label: `Recently Added${completed.length > 0 ? ` (${completed.length})` : ''}` },
          { id: 'templates', label: 'Email Templates' },  
        ].map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            style={{
              padding: '0.45rem 1rem', borderRadius: '8px', fontSize: '0.85rem', fontWeight: activeTab === tab.id ? 700 : 500,
              cursor: 'pointer', fontFamily: 'DM Sans, sans-serif',
              background: activeTab === tab.id ? C.blue + '18' : 'transparent',
              color: activeTab === tab.id ? C.blue : 'var(--muted)',
              border: activeTab === tab.id ? `1px solid ${C.blue}44` : '1px solid transparent',
              transition: 'all 0.15s',
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Pipeline tab */}
      {activeTab === 'pipeline' && (
        <>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              {STAGES.map(stage => {
                const color  = STAGE_COLORS[stage]
                const active = stageFilter === stage
                return (
                  <button key={stage} onClick={() => setStageFilter(stage)} style={{ padding: '0.45rem 0.9rem', borderRadius: '8px', fontSize: '0.82rem', fontWeight: 500, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: active ? color + '18' : 'var(--surface)', color: active ? color : 'var(--muted)', border: active ? `1px solid ${color}55` : '1px solid var(--border)' }}>
                    {STAGE_LABELS[stage]} <span style={{ fontFamily: 'DM Mono, monospace', fontSize: '0.78rem', opacity: 0.8 }}>({stageCounts[stage]})</span>
                  </button>
                )
              })}
            </div>
            {stageFilter === 'applied' && (
              <button onClick={() => setCompareOpen(true)} style={{ padding: '0.45rem 0.9rem', borderRadius: '8px', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Sans, sans-serif', background: '#000', color: '#fff', border: '1px solid #000' }}>
                Compare Applicants
              </button>
            )}
          </div>

          {loadError && (
            <div style={{ padding: '0.85rem 1rem', borderRadius: '10px', background: C.danger + '08', border: `1px solid ${C.danger}33` }}>
              <p style={{ fontSize: '0.85rem', color: C.danger, fontWeight: 500 }}>Failed to load: {loadError}</p>
            </div>
          )}

          <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', padding: '1.5rem' }}>
            {loading ? (
              <p style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>Loading applicants...</p>
            ) : filteredApplicants.length === 0 ? (
              <p style={{ color: 'var(--muted)', fontSize: '0.9rem', fontStyle: 'italic' }}>No applicants in this stage.</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                {filteredApplicants.map(a => {
                  if (a._offloaded) {
                    return (
                      <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem', borderRadius: '8px', border: '1px solid var(--border)', background: 'var(--bg)', cursor: 'default' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                          <div style={{ width: 36, height: 36, borderRadius: '50%', background: C.primary + '14', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600, color: C.blue, fontSize: '0.95rem', flexShrink: 0 }}>{a.full_name?.charAt(0)}</div>
                          <p style={{ fontWeight: 500, fontSize: '0.9rem' }}>{a.full_name}</p>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                          <StagePill stage="rejected" />
                          <span style={{ fontSize: '0.68rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: C.muted + '18', color: 'var(--muted)', border: `1px solid ${C.muted}44`, fontWeight: 600 }}>offloaded</span>
                        </div>
                      </div>
                    )
                  }
                  return (
                    <div key={a.id} onClick={() => selectApplicant(a)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem', borderRadius: '8px', border: '1px solid var(--border)', background: 'var(--bg)', cursor: 'pointer', transition: 'border-color 0.15s' }} onMouseEnter={e => e.currentTarget.style.borderColor = C.blue} onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                        <div style={{ width: 36, height: 36, borderRadius: '50%', background: C.primary + '14', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600, color: C.blue, fontSize: '0.95rem', flexShrink: 0 }}>{a.full_name?.charAt(0)}</div>
                        <div>
                          <p style={{ fontWeight: 500, fontSize: '0.9rem' }}>{a.full_name}</p>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <p style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>{a.email}</p>
                            {a.resume_url && <span style={{ fontSize: '0.68rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: C.blue + '14', color: C.blue, border: `1px solid ${C.blue}33`, fontWeight: 600 }}>resume</span>}
                            {a.is_service_missionary && <span style={{ fontSize: '0.68rem', padding: '0.1rem 0.45rem', borderRadius: '100px', background: C.light + '14', color: C.light, border: `1px solid ${C.light}33`, fontWeight: 600 }}>service missionary</span>}
                            {a.stage === 'onboarding' && (
                              <span style={{ display: 'flex', gap: '0.2rem' }}>
                                {[a.onboard_affiliation, a.onboard_default_role].map((v, i) => (
                                  <span key={i} style={{ width: 6, height: 6, borderRadius: '50%', background: v ? C.light : 'var(--border)' }} />
                                ))}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                        {a.stage === 'applied' && <StaffingNeedBadge applicant={a} />}
                        {a.stage === 'applied' && <OpenShiftsBadge applicant={a} />}
                        {isPastOnboardingDeadline(a) && (
                          <span style={{ fontSize: '0.68rem', padding: '0.15rem 0.6rem', borderRadius: '100px', fontWeight: 600, background: 'rgba(220,38,38,0.10)', color: '#dc2626', border: '1px solid rgba(220,38,38,0.35)', whiteSpace: 'nowrap' }}>
                            Past Deadline (4 Weeks)
                          </span>
                        )}
                        {a.stage === 'rejected' && (() => {
                          const isOffloading = offloadingId === a.id
                          return (
                            <button
                              onClick={e => { e.stopPropagation(); handleOffload(a) }}
                              disabled={offloadingId !== null}
                              style={{ padding: '0.35rem 0.85rem', borderRadius: '7px', fontSize: '0.75rem', fontWeight: 600, cursor: offloadingId !== null ? 'not-allowed' : 'pointer', fontFamily: 'DM Sans, sans-serif', background: isOffloading ? 'var(--surface)' : C.primary + '12', color: isOffloading ? 'var(--muted)' : C.primary, border: `1px solid ${C.primary}${isOffloading ? '22' : '55'}`, opacity: offloadingId !== null ? 0.6 : 1, display: 'flex', alignItems: 'center', gap: '0.35rem' }}
                            >
                              {isOffloading
                                ? <><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', border: `2px solid ${C.primary}`, borderTopColor: 'transparent', animation: 'spin 0.7s linear infinite' }} /> Offloading...</>
                                : 'OFFLOAD'
                              }
                            </button>
                          )
                        })()}
                        {a.created_at && <span style={{ fontSize: '0.75rem', color: 'var(--muted)', fontFamily: 'DM Mono, monospace' }}>{new Date(a.created_at).toLocaleDateString()}</span>}
                        <span style={{ color: 'var(--muted)' }}>›</span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      )}

      {/* Calendar tab */}
      {activeTab === 'calendar' && (
        <CalendarTab
          supabase={supabase}
          profile={profile}
          applicants={applicants}
          card={card}
          inputStyle={inputStyle}
          labelStyle={labelStyle}
          secLabel={secLabel}
          solidBtn={solidBtn}
          ghostBtn={ghostBtn}
          outlineBtn={outlineBtn}
          msg={msg}
          audit={audit}
        />
      )}

      {/* Recently Added tab */}
      {activeTab === 'recent' && <RecentlyAdded />}

      {activeTab === 'templates' && (
        <EmailTemplatesTab
          supabase={supabase}
          profile={profile}
          templatesLoading={templatesLoading}
          templates={templates}
          setTemplates={setTemplates}
          templateDrafts={templateDrafts}
          setTemplateDrafts={setTemplateDrafts}
          activeTemplate={activeTemplate}
          setActiveTemplate={setActiveTemplate}
          savingTemplate={savingTemplate}
          saveTemplate={saveTemplate}
          updateDraft={updateDraft}
          card={card}
          inputStyle={inputStyle}
          labelStyle={labelStyle}
          secLabel={secLabel}
          solidBtn={solidBtn}
          ghostBtn={ghostBtn}
          outlineBtn={outlineBtn}
          msg={msg}
        />
      )}

      {toast && <Toast toast={toast} />}

      <AffiliationModal />
      <RejectModal />
      <ParkingPassModal />
      <ConfidentialityModal />
      <CompareApplicantsOverlay />

      <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
    </div>
  )
}

function Toast({ toast }) {
  const bg = toast.type === 'error' ? '#1e40af' : '#02416b'
  return (
    <div style={{ position: 'fixed', bottom: '1.5rem', left: '50%', transform: 'translateX(-50%)', background: bg, color: '#fff', padding: '0.75rem 1.5rem', borderRadius: '100px', fontWeight: 500, fontSize: '0.9rem', boxShadow: '0 4px 20px rgba(2,65,107,0.4)', zIndex: 100, fontFamily: 'DM Sans, sans-serif' }}>
      {toast.text}
    </div>
  )
}