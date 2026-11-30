// ── Weekly Training: shared date helpers ─────────────────────────────────────
// Used by both the admin editor (WeeklyTraining) and the volunteer-facing
// viewer (WeeklyTrainingBanner) so they always agree on how a "week" is keyed.
//
// A training week is always identified by the ISO date (YYYY-MM-DD) of its
// Monday. Unlike the biannual survey, this recurs every single week — there's
// no month gating.

function pad(n) {
  return String(n).padStart(2, '0')
}

export function getMonday(date) {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  const day = d.getDay() // 0 = Sun, 1 = Mon …
  const diff = day === 0 ? -6 : 1 - day
  d.setDate(d.getDate() + diff)
  return d
}

export function toWeekKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function currentTrainingWeekStart() {
  return toWeekKey(getMonday(new Date()))
}

export function nextTrainingWeekStart() {
  const d = new Date()
  d.setDate(d.getDate() + 7)
  return toWeekKey(getMonday(d))
}

// "Monday, June 22 – Friday, June 26" style label for a given week key
export function formatWeekRange(weekKey) {
  const [y, m, d] = weekKey.split('-').map(Number)
  const monday = new Date(y, m - 1, d)
  const friday = new Date(monday)
  friday.setDate(monday.getDate() + 4)
  const fmt = (dt, withWeekday) =>
    dt.toLocaleDateString('en-US', withWeekday
      ? { weekday: 'long', month: 'long', day: 'numeric' }
      : { month: 'long', day: 'numeric' })
  return `${fmt(monday, true)} – ${fmt(friday, false)}`
}

// Short "Jun 22 – Jun 26" label, used in compact admin UI
export function formatWeekRangeShort(weekKey) {
  const [y, m, d] = weekKey.split('-').map(Number)
  const monday = new Date(y, m - 1, d)
  const friday = new Date(monday)
  friday.setDate(monday.getDate() + 4)
  const fmt = (dt) => dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  return `${fmt(monday)} – ${fmt(friday)}`
}

// ── Role-specific training categories ─────────────────────────────────────
// Matches the "Specific Role Trainings" table from the training template.
export const TRAINING_ROLES = [
  'Administrative Assistant',
  'Intake',
  'Clinical Supervisor',
  'Communications',
  'Credentialing',
  'Float',
  'Human Resources',
  'Information Systems',
  'Lab',
  'Mental Health',
  'Office Assistant',
  'Office Manager',
  'OSSM',
  'Patient Nav.',
  'Pharmacy',
  'Physical Wellness',
  'Receptionist',
  'Scribe',
  'Support Center',
]

export const NO_ROLE_TRAINING_TEXT = 'No specific weekly training for this role.'

// ── Training completion tracking ─────────────────────────────────────────────
// Shared by the Office Manager completion report (WeeklyTrainingCompletion) and
// the volunteer home page so both always calculate the percentage identically.
//
//   required  = number of distinct training weeks (Mon–Sun) in which the
//               volunteer has an attendance record that was NOT excused.
//               Weeks of the Volunteer Feedback Survey never count, because
//               no weekly training is published during them.
//   completed = how many of those required weeks the volunteer acknowledged.
//   percent   = completed / required × 100, rounded to one decimal.
//
// Tracking began the week of June 29, 2026; earlier weeks are ignored.
export const TRACKING_START_DATE = '2026-06-29'
export const TRACKING_START_WEEK = toWeekKey(getMonday(new Date(2026, 5, 29))) // 2026-06-29 (Mon)

// "2026-07-01" (or a full timestamp) → the week key (Monday) it falls in.
export function weekKeyFromDateStr(dateStr) {
  if (!dateStr) return null
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number)
  if (!y || !m || !d) return null
  return toWeekKey(getMonday(new Date(y, m - 1, d)))
}

export function trainingPercent(completed, required) {
  if (!required) return null
  return Math.round((completed / required) * 1000) / 10
}

// attendanceRows: [{ shift_date }]  (already filtered to non-excused rows)
// ackRows:        [{ week_start }]
// isSurveyWeekKey: (weekKey) => boolean — weeks to leave out of "required"
export function computeTrainingProgress(attendanceRows, ackRows, isSurveyWeekKey = () => false) {
  const requiredWeeks = new Set()
  for (const row of attendanceRows || []) {
    const wk = weekKeyFromDateStr(row.shift_date)
    if (!wk || wk < TRACKING_START_WEEK || isSurveyWeekKey(wk)) continue
    requiredWeeks.add(wk)
  }
  const acked = new Set(
    (ackRows || []).map(r => (r.week_start ? String(r.week_start).slice(0, 10) : null)).filter(Boolean)
  )
  const required = requiredWeeks.size
  const completed = [...requiredWeeks].filter(w => acked.has(w)).length
  return { required, completed, percent: trainingPercent(completed, required) }
}