export const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']

export const SHIFTS = ['10-2', '2-6']

export const ROLES = [
  'Intake',
  'Scribe',
  'Receptionist',
  'Lab',
  'Pharmacy',
  'Clinical Supervisor',
  'Patient Nav.',
  'Mental Health',
  'Support Center',
  'Float',
  'OSSM',
  'Information Systems',
  'Office Assistant',
  'Office Manager',
  'Administrative Assistant',
  'Human Resources',
  'Credentialing',
  'Communications',
  'Provider',
  'Director',
  'Lab Director',
  'Physical Wellness',
  'Medical Coding',
  'Facilities'
]


export const TASK_TEAMS = [
  'Information Systems',
  'Credentialing',
  'Human Resources',
  'Administrative Assistant',
  'Office Manager',
  'Communications',
]

export const TRAINING_STATUSES = [
  'Trainer',
  'Trained',
  'HighHourTrained',
  'Trainee'
]

export const AFFILIATION_LABELS = {
  missionary: 'Missionary',
  student: 'Student',
  volunteer: 'Volunteer',
  intern: 'Intern',
  provider: 'Clinical Care Volunteer',
}

// Options shown by the onboarding affiliation step in both the admin pipeline
// and the volunteer portal. Kept here so the two forms stay in sync.
export const AFFILIATION_OPTIONS = [
  { value: 'missionary', label: 'Missionary' },
  { value: 'student',    label: 'Student'    },
  { value: 'intern',     label: 'Intern'     },
  { value: 'volunteer',  label: 'Volunteer'  },
  { value: 'provider',   label: 'Provider'   },
]

export const LUNCH_SHIFTS = [
  { id: 1, label: 'Lunch Shift 1', time: '12:30–1:00 PM' },
  { id: 2, label: 'Lunch Shift 2', time: '1:00–1:30 PM'  },
]


export const MAX_FILE_SIZE = 5 * 1024 * 1024 // 5 MB

export const ROLE_SUGGESTIONS = {
  'Clinical Supervisor': 1, 'Float': 1,
  'Mental Health': 0, 'Patient Nav.': 3, 'Young Support': 0, 'Receptionist': 3,
  'Scribe': 3, 'Support Center': 2, 'Intake': 3, 'Lab': 3
}

// Per-slot capacity overrides — takes precedence over ROLE_SUGGESTIONS for the
// specific day + shift + role combinations listed here. Keyed by lowercase
// day name (matches `day_of_week` values) and shift string (matches SHIFTS).
// Monday PM (2-6) is capped tighter than the usual role limits: only 2 Scribes
// and 2 Intake, instead of the standard 3.
export const SHIFT_CAPACITY_OVERRIDES = {
  monday: {
    '2-6': {
      'Scribe': 2,
      'Intake': 2,
    },
  },
}

// Resolves the effective capacity for a role on a given day/shift: an
// override for that exact slot if one exists, otherwise the role's default
// limit from ROLE_SUGGESTIONS. Returns undefined/null for uncapped roles,
// same as ROLE_SUGGESTIONS itself.
export function getRoleCapacity(day, shift, role) {
  const dayKey = day?.toLowerCase?.()
  const override = SHIFT_CAPACITY_OVERRIDES[dayKey]?.[shift]?.[role]
  if (override !== undefined) return override
  return ROLE_SUGGESTIONS[role]
}
export const SCHOOLS = ['BYU', 'UVU', 'Norda', 'SLCC', 'U of U', 'Other']
export const MAJORS = ['Pre-Med', 'Pre-Nursing', 'Pre-PA', 'Pre-Dental', 'Pre-Pharmacy', 'Pre-PT', 'Other Pre-Health', 'Biology', 'Chemistry', 'Biochemistry', 'Neuroscience', 'Public Health', 'Health Administration', 'Nutrition / Dietetics', 'Psychology', 'Social Work', 'Computer Science', 'Data Science','Biomedical Engineering', 'Other STEM', 'Business', 'Finance', 'Marketing', 'Management','English', 'Political Science', 'Sociology', 'Communications','Other']

// One-time / guest volunteer groups (public /guest-hours form + guest_organizations table).
// NOTE: correct spelling is 'Noorda' — SCHOOLS above has a legacy 'Norda' typo; do not reuse it here.
// Self-contained model: no profiles rows, no shifts.role value. Guest hours
// live only in guest_hours_submissions and merge at read time.
export const GUEST_ORG_NAMES = ['Noorda', 'UVU PA', 'UVU Nursing']

export const ACTION_LABELS = {
  approved_callout: 'Approved substitution request', denied_callout: 'Denied substitution request',
  approved_cover: 'Approved cover', denied_cover: 'Denied cover',
  approved_hours: 'Approved hours', rejected_hours: 'Rejected hours',
  deleted_shift: 'Deleted shift', edited_shift: 'Edited shift', created_shift: 'Created shift',
  edited_volunteer: 'Edited volunteer', deactivated_volunteer: 'Deactivated volunteer',
  reactivated_volunteer: 'Reactivated volunteer', assigned_schedule: 'Assigned to schedule',
  removed_schedule: 'Removed from schedule', sent_message: 'Sent message', created_volunteer: 'Created volunteer',
  deactivated_guest_org: 'Deactivated guest org', reactivated_guest_org: 'Reactivated guest org',
  created_guest_org: 'Created guest org',
  added_newsletter_email: 'Added newsletter email', removed_newsletter_email: 'Removed newsletter email',
}
export const ACTION_COLORS = {
  approved_callout: '#4ade80', denied_callout: '#ef4444', approved_cover: '#4ade80', denied_cover: '#ef4444',
  approved_hours: '#4ade80', rejected_hours: '#ef4444', deleted_shift: '#ef4444', edited_shift: '#60a5fa',
  created_shift: '#60a5fa', edited_volunteer: '#60a5fa', deactivated_volunteer: '#f87171',
  reactivated_volunteer: '#4ade80', assigned_schedule: '#a78bfa', removed_schedule: '#f87171',
  sent_message: '#94a3b8', created_volunteer: '#a78bfa',
  deactivated_guest_org: '#f87171', reactivated_guest_org: '#4ade80',
  created_guest_org: '#a78bfa',
  added_newsletter_email: '#4ade80', removed_newsletter_email: '#f87171',
}