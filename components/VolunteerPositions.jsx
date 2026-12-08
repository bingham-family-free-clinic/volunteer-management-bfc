'use client'

import { useMemo, useState, useEffect } from 'react'
import { ROLES, AFFILIATION_LABELS, TRAINING_STATUSES } from '../lib/constants'
import { formatDateTime } from '../lib/timeUtils'

// ── Style tokens (mirrors the admin Volunteers tab) ───────────────────────────
const card       = { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', padding: '1.5rem' }
const inputStyle = { width: '100%', padding: '0.75rem 1rem', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--text)', fontSize: '0.95rem', outline: 'none', fontFamily: 'DM Sans, sans-serif', boxSizing: 'border-box' }

const affiliationColor = {
  missionary: '#818cf8',
  intern: '#150d5a',
  student: '#38bdf8',
  volunteer: '#02416B',
  provider: '#7dd3fc',
}

const AFFILIATION_OPTIONS = [
  ...Object.entries(AFFILIATION_LABELS).map(([value, label]) => ({ value, label })),
  { value: 'BYU', label: 'BYU' },
  { value: 'UVU', label: 'UVU' },
]

function badgeStyle(color) {
  return {
    display: 'inline-block',
    padding: '0.2rem 0.6rem',
    borderRadius: '100px',
    fontSize: '0.75rem',
    fontWeight: 500,
    background: color + '22',
    color,
    border: `1px solid ${color}`,
  }
}

function pillBtn(active) {
  return {
    padding: '0.45rem 0.85rem',
    borderRadius: '8px',
    fontSize: '0.8rem',
    fontWeight: 500,
    cursor: 'pointer',
    fontFamily: 'DM Sans, sans-serif',
    background: active ? 'var(--accent)' : 'var(--surface)',
    color: active ? '#fff' : 'var(--muted)',
    border: active ? 'none' : '1px solid var(--border)',
  }
}

function positionName(position) {
  if (typeof position === 'string') return position;
  return position?.name ?? position?.label ?? position?.title ?? position?.default_role ?? ''
}

// Resolve a volunteer's roles. Newer data can supply a `roles` array; profiles
// that only have the legacy single `default_role` still work unchanged.
// `roleOverrides` holds optimistic UI updates keyed by volunteer id.
function volunteerRoleList(volunteer, roleOverrides = {}) {
  const override = volunteer?.id != null ? roleOverrides[volunteer.id] : undefined
  const raw = override !== undefined
    ? override
    : Array.isArray(volunteer?.roles)
    ? volunteer.roles
    : Array.isArray(volunteer?.positions)
    ? volunteer.positions
    : volunteer?.default_role
    ? ([volunteer.default_role].map(role => ({role: role, status: 'Trained'})))
    : []
  return Array.from(new Set(raw.filter(Boolean)))
}

// ── Training-status grouping for a position ──────────────────────────────────
// Volunteers inside a position are split into sub-sections by the status they
// hold for that specific role (Trainer, Trained, Training, …).
const STATUS_LABELS = {
  Trainer: 'Trainers',
  Trained: 'Trained',
  HighHourTrained: 'High Hour Trained',
  Training: 'In Training',
  'No status': 'No Status',
}

const STATUS_COLORS = {
  Trainer: '#f59e0b',
  Trained: '#22c55e',
  HighHourTrained: '#32d56e',
  Training: '#38bdf8',
  'No status': '#9ca3af',
}

function statusLabel(status) {
  return STATUS_LABELS[status] ?? status
}

function volunteerPositionStatus(volunteer, position, roleOverrides) {
  const roleInfo = volunteerRoleList(volunteer, roleOverrides).find(info => info.role === position)
  return roleInfo?.status || 'No status'
}

function groupByTrainingStatus(volunteers, position, roleOverrides) {
  const buckets = new Map()
  const sets = new Map()
  volunteers.forEach(volunteer => {
    const status = volunteerPositionStatus(volunteer, position, roleOverrides)
    if (!sets.has(status)) sets.set(status, new Set())
    if (!sets.get(status).has(volunteer))
      sets.get(status).add(volunteer)
  })

  for(const [key, value] of sets){
    buckets.set(key, [...value])
  }

  const knownOrder = [...TRAINING_STATUSES, 'No status']
  const extraStatuses = Array.from(buckets.keys()).filter(status => !knownOrder.includes(status))
  return [...knownOrder, ...extraStatuses]
    .filter(status => buckets.has(status))
    .map(status => ({ status, volunteers: buckets.get(status) }))
}

// ── Completed training shifts, grouped by volunteer and role ─────────────────
// training_shift_logs link a trainee's shift to the trainer who logged it.
// Showing them alongside the qualification editor lets a reviewer check the
// logged shifts and remarks before marking someone as Trained.
function CompletedTrainingShifts({
  groups,
  volunteersById,
  roleOverrides,
  onSetTrained,
  pendingRole,
  roleErrors,
  error,
  loading,
}) {
  const [open, setOpen] = useState(true)

  const traineeGroups = groups.filter(group => {
    const volunteer = volunteersById.get(group.volunteerId)
    const volunteerName = volunteer?.full_name || 'Unnamed volunteer'
    const status = volunteer ? volunteerPositionStatus(volunteer, group.role, roleOverrides) : 'No status'
    const alreadyQualified = status && status !== 'Trainee'
    const isPending = pendingRole?.volunteerId === group.volunteerId && pendingRole?.role === group.role
    console.log(volunteerName,status,alreadyQualified)
    return !alreadyQualified
  })

  console.log(traineeGroups.length)

  const totalShifts = traineeGroups.reduce((sum, group) => sum + group.logs.length, 0)

  return (
    <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
          padding: '0.85rem 1rem',
          background: open ? 'rgba(2,65,107,0.05)' : 'var(--bg)',
          border: 'none',
          cursor: 'pointer',
          fontFamily: 'DM Sans, sans-serif',
          color: open ? 'var(--accent)' : 'var(--text)',
          textAlign: 'left',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', minWidth: 0 }}>
          <span
            style={{
              display: 'inline-block',
              transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
              transition: 'transform 0.2s',
              fontSize: '0.85rem',
              color: 'var(--muted)',
              flexShrink: 0,
            }}
          >
            ›
          </span>
          <span style={{ fontWeight: 600, fontSize: '0.95rem' }}>Completed training shifts</span>
          <span style={{ ...badgeStyle('#38bdf8'), fontSize: '0.68rem' }}>{totalShifts}</span>
        </div>
        <span style={{ fontSize: '0.78rem', color: 'var(--muted)', flexShrink: 0 }}>
         {traineeGroups.length === 1 ? '1 volunteer / role' : `${traineeGroups.length} volunteer / role pairs`}
        </span>
      </button>

      {open && (
        <div style={{ padding: '0.85rem 1rem', background: 'var(--bg)', borderTop: '1px solid var(--border)' }}>
          {error && <p style={{ color: '#ef4444', fontSize: '0.82rem' }}>Could not load training shifts: {error}</p>}
          {loading ? (
            <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.85rem' }}>Loading training shifts…</p>
          ) : groups.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.85rem' }}>No completed training shifts found.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                {traineeGroups.map(group => {
                const volunteer = volunteersById.get(group.volunteerId)
                const volunteerName = volunteer?.full_name || 'Unnamed volunteer'
                const status = volunteer ? volunteerPositionStatus(volunteer, group.role, roleOverrides) : 'No status'
                const alreadyQualified = status === 'Trained' || status === 'Trainer' || status === 'HighHourTrained'
                const isPending = pendingRole?.volunteerId === group.volunteerId && pendingRole?.role === group.role

                const specialtyShiftsRequired = (group.role != "Lab" && group.role != "Patient Nav.")?1:2
                const specialtyCreditedAmount = group.logs.filter((l) => l.trainer_credited_shift).length
                const specialtyRequirementsMet = specialtyShiftsRequired <= specialtyCreditedAmount

                if(alreadyQualified) return false;

                return (
                  <div key={group.key} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '8px', overflow: 'hidden' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', padding: '0.7rem 0.85rem', flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', minWidth: 0 }}>
                        <span style={{ fontWeight: 600 }}>{volunteerName}</span>
                        {volunteer?.email && <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>{volunteer.email}</span>}
                        <span style={{ ...badgeStyle(STATUS_COLORS[status] ?? '#9ca3af'), fontSize: '0.68rem' }}>{statusLabel(status)}</span>
                        <span style={{ ...badgeStyle('#38bdf8'), fontSize: '0.68rem' }}>{group.role}</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
                          {group.logs.length} training shift{group.logs.length === 1 ? '' : 's'} in {group.role}
                        </span>
                        <span style={{ ...badgeStyle(specialtyRequirementsMet?"#00cc00":"#cc0000") }}>{specialtyCreditedAmount} / {specialtyShiftsRequired} required shifts credited</span>
                        <button
                          type="button"
                          onClick={() => onSetTrained(volunteer, group.role)}
                          disabled={!volunteer || isPending || alreadyQualified}
                          aria-label={`Mark ${volunteerName} as Trained in ${group.role}`}
                          style={{
                            padding: '0.4rem 0.75rem',
                            borderRadius: '8px',
                            fontFamily: 'DM Sans, sans-serif',
                            fontSize: '0.78rem',
                            fontWeight: 600,
                            background: alreadyQualified ? 'rgba(34,197,94,0.12)' : 'rgba(2,65,107,0.08)',
                            color: alreadyQualified ? '#16a34a' : 'var(--accent)',
                            border: `1px solid ${alreadyQualified ? 'rgba(34,197,94,0.35)' : 'rgba(2,65,107,0.35)'}`,
                            cursor: !volunteer || isPending || alreadyQualified ? 'not-allowed' : 'pointer',
                            opacity: isPending ? 0.6 : 1,
                          }}
                        >
                          {isPending ? 'Saving…' : alreadyQualified ? 'Already qualified' : 'Set to Trained'}
                        </button>
                      </div>
                    </div>

                    {roleErrors[group.volunteerId] && (
                      <p style={{ color: '#ef4444', fontSize: '0.78rem', padding: '0 0.85rem 0.6rem' }}>
                        {roleErrors[group.volunteerId]}
                      </p>
                    )}

                    <div>
                      {group.logs.map(log => {
                        const shift = log.shift || {}
                        const trainer = log.trainer
                        const trainerName = trainer?.full_name || (trainer?.id ? 'Trainer' : 'Unknown trainer')
                        return (
                          <div
                            key={log.id}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'flex-start',
                              gap: '0.75rem',
                              padding: '0.6rem 0.85rem',
                              borderTop: '1px solid var(--border)',
                              flexWrap: 'wrap',
                            }}
                          >
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem', minWidth: 0 }}>
                              <span style={{ fontSize: '0.82rem', fontWeight: 500 }}>
                                {formatDateTime(shift.clock_in)} → {shift.clock_out ? formatDateTime(shift.clock_out) : 'active'}
                              </span>
                              <span style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>
                                Trainer: {trainerName}{trainer?.email ? ` · ${trainer.email}` : ''}
                              </span>
                              {log.remarks && (
                                <span style={{ fontSize: '0.82rem', whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{log.remarks}</span>
                              )}
                            </div>
                            {log.trainer_credited_shift && (
                              <span style={{ ...badgeStyle('#f59e0b'), fontSize: '0.68rem', flexShrink: 0 }}>credited</span>
                            )}
                          </div>
                        )
                      })}
                    </div>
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

// ── One volunteer row, expandable into role management ───────────────────────
function VolunteerRow({
  volunteer,
  roles,
  allRoles,
  hours,
  expanded,
  onToggle,
  onSelectVolunteer,
  onAddRole,
  onRemoveRole,
  isPending,
  groupRole,
  error,
}) {
  const [selectedRole, setSelectedRole] = useState(groupRole)
  const [selectedRoleStatus, setSelectedRoleStatus] = useState('')
  const isInactive = (volunteer.status ?? 'active') === 'inactive'
  const selectable = typeof onSelectVolunteer === 'function'
  const availableRoles = allRoles/*.filter((role) => {
    return !roles.some(potRole => (potRole.role == role))
  })*/
  const availableStatuses = TRAINING_STATUSES
  const currentQualification = roles.find(role => role.role == groupRole).status

  async function handleAddRole(e, newRole, newQualification) {
    if (!(selectedRole || newRole) || !(selectedRoleStatus || newQualification) || isPending) return
    const added = await onAddRole(volunteer, newRole ?? selectedRole, newQualification ?? selectedRoleStatus)
    if (added){ setSelectedRole(''); setSelectedRoleStatus(''); }
  }

  async function handleRemoveRole (role, status) {
    await onRemoveRole(volunteer, role, status)
  }

  const trainerRoles = roles.filter(roleInfo => roleInfo.status == 'Trainer')
  const trainedRoles = roles.filter(roleInfo => roleInfo.status == 'Trained')
  const trainingRoles = roles.filter(roleInfo => roleInfo.status == 'Trainee')
  const highHourTrainedRoles = roles.filter(roleInfo => roleInfo.status == 'HighHourTrained')

  return (
    <div
      style={{
        borderRadius: '8px',
        border: '1px solid var(--border)',
        background: isInactive ? 'rgba(156,163,175,0.06)' : 'var(--surface)',
        opacity: isInactive ? 0.7 : 1,
        overflow: 'hidden',
        transition: 'border-color 0.15s',
      }}
      onMouseEnter={selectable ? e => { e.currentTarget.style.borderColor = 'var(--accent)' } : undefined}
      onMouseLeave={selectable ? e => { e.currentTarget.style.borderColor = 'var(--border)' } : undefined}
    >
    <div
        onClick={e => { e.stopPropagation(); onToggle() }}
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '0.75rem',
          padding: '0.65rem 0.85rem',
          cursor: selectable ? 'pointer' : 'default',
        }}
    >
      <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', minWidth: 0 }}>
         <span style={{ fontSize: '0.65rem' }}>{expanded ? '▴' : '▾'}</span>
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: '50%',
              background: 'var(--bg)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 600,
              color: isInactive ? 'var(--muted)' : 'var(--accent)',
              flexShrink: 0,
              overflow: 'hidden',
            }}
          >
            {volunteer.avatar_url ? (
              <img src={volunteer.avatar_url} alt={volunteer.full_name || 'Volunteer'} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            ) : (
              volunteer.full_name?.charAt(0) || '?'
            )}
          </div>
          <div style={{ minWidth: 0 }}>
            <p style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{volunteer.full_name || 'Unnamed volunteer'}</p>
            {volunteer.email && (
              <p style={{ fontSize: '0.8rem', color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{volunteer.email}</p>
            )}
          </div>
        </div>

      <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', flexShrink: 0 }}>
          {isInactive && <span style={badgeStyle('#9ca3af')}>inactive</span>}
          {volunteer.role === 'admin' && <span style={badgeStyle('#f59e0b')}>admin</span>}
          {volunteer.affiliation && (
            <span style={badgeStyle(affiliationColor[volunteer.affiliation] ?? '#9ca3af')}>
              {AFFILIATION_LABELS[volunteer.affiliation] ?? volunteer.affiliation}
            </span>
          )}
        <div style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.3rem',
              padding: '0.25rem 0.55rem',
              borderRadius: '6px',
              border: `1px solid ${expanded ? 'var(--accent)' : 'var(--border)'}`,
              background: !!(trainedRoles.find(r => r.role === groupRole)) && hours > 50 ? 'rgb(200,255,200)' : expanded ? 'rgba(2,65,107,0.08)' : 'var(--bg)',
              color: expanded ? 'var(--accent)' : 'var(--muted)',
              fontFamily: 'DM Sans, sans-serif',
              fontSize: '0.75rem',
              fontWeight: 600,
              cursor: 'pointer',
             }}>{(~~(hours*10))/10} hours</div>
            {currentQualification == 'Trainer' && (<button
              type="button"
              onClick={(e) => {e.stopPropagation(); handleAddRole(e, groupRole, (hours > 50)?'HighHourTrained':'Trained')}}
              aria-expanded={expanded}
              aria-label={`Remove ${volunteer.full_name || 'volunteer'} from trainers in this role`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.3rem',
                padding: '0.25rem 0.55rem',
                borderRadius: '6px',
                border: `1px solid ${expanded ? 'var(--accent)' : 'var(--border)'}`,
                background: expanded ? 'rgba(2,65,107,0.08)' : 'var(--bg)',
                color: expanded ? 'var(--accent)' : 'var(--muted)',
                fontFamily: 'DM Sans, sans-serif',
                fontSize: '0.75rem',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Remove from trainers
            </button>)}
          <button
            type="button"
            onClick={selectable ? () => onSelectVolunteer(volunteer) : undefined}
            aria-expanded={expanded}
            aria-label={`${expanded ? 'Hide' : 'Manage'} roles for ${volunteer.full_name || 'volunteer'}`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.3rem',
              padding: '0.25rem 0.55rem',
              borderRadius: '6px',
              border: `1px solid ${expanded ? 'var(--accent)' : 'var(--border)'}`,
              background: expanded ? 'rgba(2,65,107,0.08)' : 'var(--bg)',
              color: expanded ? 'var(--accent)' : 'var(--muted)',
              fontFamily: 'DM Sans, sans-serif',
              fontSize: '0.75rem',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Info
            {selectable && <span style={{ fontFamily: 'DM Mono, monospace', color: 'var(--muted)', fontSize: '0.8rem' }}>›</span>}
          </button>
        </div>
      </div>

      {expanded && (
        <div style={{ padding: '0.85rem', borderTop: '1px solid var(--border)', background: 'var(--bg)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', marginBottom: '0.55rem', marginTop: '0.55rem' }}>
            <p style={{ fontSize: '0.72rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600 }}>
              Authorized to train
            </p>
            {isPending && <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>Saving…</span>}
          </div>
          {trainerRoles.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.82rem' }}>No roles assigned.</p>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
              {trainerRoles.map(roleInfo => (
                <span
                  key={roleInfo.role}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                    padding: '0.3rem 0.55rem',
                    borderRadius: '100px',
                    border: '1px solid rgba(2,65,107,0.3)',
                    background: 'rgba(2,65,107,0.08)',
                    color: 'var(--accent)',
                    fontSize: '0.78rem',
                    fontWeight: 500,
                  }}
                >
                  {roleInfo.role}
                  <button
                    type="button"
                    onClick={() => handleRemoveRole(roleInfo.role, roleInfo.status)}
                    disabled={isPending}
                    aria-label={`Remove ${roleInfo.role} from ${volunteer.full_name || 'volunteer'}`}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'inherit',
                      cursor: isPending ? 'not-allowed' : 'pointer',
                      fontSize: '0.72rem',
                      lineHeight: 1,
                      opacity: isPending ? 0.4 : 0.75,
                    }}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', marginBottom: '0.55rem', marginTop: '0.55rem' }}>
            <p style={{ fontSize: '0.72rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600 }}>
              Trained in
            </p>
            {isPending && <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>Saving…</span>}
          </div>

          {trainedRoles.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.82rem' }}>No roles assigned.</p>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
              {trainedRoles.map(roleInfo => (
                <span
                  key={roleInfo.role}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                    padding: '0.3rem 0.55rem',
                    borderRadius: '100px',
                    border: '1px solid rgba(2,65,107,0.3)',
                    background: 'rgba(2,65,107,0.08)',
                    color: 'var(--accent)',
                    fontSize: '0.78rem',
                    fontWeight: 500,
                  }}
                >
                  {roleInfo.role}
                  <button
                    type="button"
                    onClick={() => handleRemoveRole(roleInfo.role, roleInfo.status)}
                    disabled={isPending}
                    aria-label={`Remove ${roleInfo.role} from ${volunteer.full_name || 'volunteer'}`}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'inherit',
                      cursor: isPending ? 'not-allowed' : 'pointer',
                      fontSize: '0.72rem',
                      lineHeight: 1,
                      opacity: isPending ? 0.4 : 0.75,
                    }}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', marginBottom: '0.55rem', marginTop: '0.55rem' }}>
            <p style={{ fontSize: '0.72rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600 }}>
              Trained in (High Hours)
            </p>
            {isPending && <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>Saving…</span>}
          </div>

          {highHourTrainedRoles.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.82rem' }}>No roles assigned.</p>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
              {trainedRoles.map(roleInfo => (
                <span
                  key={roleInfo.role}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                    padding: '0.3rem 0.55rem',
                    borderRadius: '100px',
                    border: '1px solid rgba(2,65,107,0.3)',
                    background: 'rgba(2,65,107,0.08)',
                    color: 'var(--accent)',
                    fontSize: '0.78rem',
                    fontWeight: 500,
                  }}
                >
                  {roleInfo.role}
                  <button
                    type="button"
                    onClick={() => handleRemoveRole(roleInfo.role, roleInfo.status)}
                    disabled={isPending}
                    aria-label={`Remove ${roleInfo.role} from ${volunteer.full_name || 'volunteer'}`}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'inherit',
                      cursor: isPending ? 'not-allowed' : 'pointer',
                      fontSize: '0.72rem',
                      lineHeight: 1,
                      opacity: isPending ? 0.4 : 0.75,
                    }}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', marginBottom: '0.55rem', marginTop: '0.55rem' }}>
            <p style={{ fontSize: '0.72rem', color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600 }}>
              In training for
            </p>
            {isPending && <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>Saving…</span>}
          </div>

          {trainingRoles.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.82rem' }}>No roles assigned.</p>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
              {trainingRoles.map(roleInfo => (
                <span
                  key={roleInfo.role}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                    padding: '0.3rem 0.55rem',
                    borderRadius: '100px',
                    border: '1px solid rgba(2,65,107,0.3)',
                    background: 'rgba(2,65,107,0.08)',
                    color: 'var(--accent)',
                    fontSize: '0.78rem',
                    fontWeight: 500,
                  }}
                >
                  {roleInfo.role}
                  <button
                    type="button"
                    onClick={() => handleRemoveRole(roleInfo.role, roleInfo.status)}
                    disabled={isPending}
                    aria-label={`Remove ${roleInfo.role} from ${volunteer.full_name || 'volunteer'}`}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'inherit',
                      cursor: isPending ? 'not-allowed' : 'pointer',
                      fontSize: '0.72rem',
                      lineHeight: 1,
                      opacity: isPending ? 0.4 : 0.75,
                    }}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}


          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
            <select
              aria-label={`Add a role for ${volunteer.full_name || 'volunteer'}`}
              value={selectedRole}
              onChange={e => setSelectedRole(e.target.value)}
              disabled={isPending || availableRoles.length === 0}
              style={{ ...inputStyle, flex: 1, minWidth: '180px', padding: '0.5rem 0.75rem', fontSize: '0.85rem' }}
            >
              <option key="" value="">{availableRoles.length === 0 ? 'All roles assigned' : `Select a role to add…`}</option>
              {availableRoles.map(role => (
                <option key={role} value={role}>{role}</option>
              ))}
            </select>
            <select
              aria-label={`Set status in ${selectedRole || 'this role'} for ${volunteer.full_name || 'volunteer'}`}
              value={selectedRoleStatus}
              onChange={e => setSelectedRoleStatus(e.target.value)}
              disabled={isPending || availableRoles.length === 0}
              style={{ ...inputStyle, flex: 1, minWidth: '180px', padding: '0.5rem 0.75rem', fontSize: '0.85rem' }}
            >
              <option value="">{availableRoles.length === 0 ? 'No role statuses' : 'Select a role status…'}</option>
              {availableStatuses.map(status => (
                <option key={status} value={status}>{status}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={handleAddRole}
              disabled={!selectedRole || isPending}
              style={{
                ...pillBtn(Boolean(selectedRole) && !isPending),
                padding: '0.5rem 0.9rem',
                cursor: !selectedRole || isPending ? 'not-allowed' : 'pointer',
                opacity: !selectedRole || isPending ? 0.6 : 1,
              }}
            >
              + Set role
            </button>
          </div>

          {error && <p style={{ color: '#ef4444', fontSize: '0.78rem', marginTop: '0.5rem' }}>{error}</p>}
        </div>
      )}
    </div>
  )
}

// ── One position + the volunteers assigned to it ─────────────────────────────
function PositionSection({
  group,
  collapsed,
  onToggle,
  onSelectVolunteer,
  allRoles,
  volunteerHours,
  roleOverrides,
  expandedVolunteerKeys,
  onToggleVolunteer,
  onAddRole,
  onRemoveRole,
  pendingRole,
  roleErrors,
}) {
  const { name, volunteers } = group
  const inactiveCount = volunteers.filter(v => (v.status ?? 'active') === 'inactive').length

  return (
    <div
      style={{
        ...card,
        padding: 0,
        overflow: 'hidden',
        borderColor: !collapsed && volunteers.length > 0 ? 'var(--accent)' : 'var(--border)',
        transition: 'border-color 0.15s',
      }}
    >
      <button
        onClick={onToggle}
        aria-expanded={!collapsed}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
          padding: '0.85rem 1rem',
          background: !collapsed ? 'rgba(2,65,107,0.05)' : 'var(--bg)',
          border: 'none',
          cursor: 'pointer',
          fontFamily: 'DM Sans, sans-serif',
          color: !collapsed ? 'var(--accent)' : 'var(--text)',
          textAlign: 'left',
          transition: 'background 0.15s',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', minWidth: 0 }}>
          <span
            style={{
              display: 'inline-block',
              transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)',
              transition: 'transform 0.2s',
              fontSize: '0.85rem',
              color: 'var(--muted)',
              flexShrink: 0,
            }}
          >
            ›
          </span>
          <span style={{ fontWeight: 600, fontSize: '0.95rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {name}
          </span>
          <span
            style={{
              fontSize: '0.72rem',
              padding: '0.1rem 0.45rem',
              borderRadius: '100px',
              background: !collapsed ? 'rgba(2,65,107,0.15)' : 'var(--surface)',
              color: !collapsed ? 'var(--accent)' : 'var(--muted)',
              border: '1px solid var(--border)',
              fontFamily: 'DM Mono, monospace',
              flexShrink: 0,
            }}
          >
            {volunteers.length}
          </span>
          {inactiveCount > 0 && (
            <span style={{ ...badgeStyle('#9ca3af'), fontSize: '0.68rem', flexShrink: 0 }}>
              {inactiveCount} inactive
            </span>
          )}
        </div>

        <span style={{ fontSize: '0.78rem', color: 'var(--muted)', flexShrink: 0 }}>
          {volunteers.length === 0 ? 'No volunteers' : volunteers.length === 1 ? '1 volunteer' : `${volunteers.length} volunteers`}
        </span>
      </button>

      {!collapsed && (
        <div style={{ padding: '0.75rem 1rem 1rem', background: 'var(--bg)', borderTop: '1px solid var(--border)' }}>
          {volunteers.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.85rem' }}>
              No volunteers trained in this position.
            </p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {groupByTrainingStatus(volunteers, name, roleOverrides).map(({ status, volunteers: statusVolunteers }) => (
                <div key={status} aria-label={`${statusLabel(status)} (${statusVolunteers.length})`}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                      marginBottom: '0.5rem',
                      paddingBottom: '0.35rem',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <span
                      style={{
                        fontSize: '0.72rem',
                        color: 'var(--muted)',
                        textTransform: 'uppercase',
                        letterSpacing: '0.05em',
                        fontWeight: 600,
                      }}
                    >
                      {statusLabel(status)}
                    </span>
                    <span style={{ ...badgeStyle(STATUS_COLORS[status] ?? '#9ca3af'), fontSize: '0.68rem' }}>
                      {statusVolunteers.length}
                    </span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {statusVolunteers.map(volunteer => {
                      const rowKey = `${name}:${volunteer.id}`
                      return (
                        <VolunteerRow
                          key={volunteer.id}
                          volunteer={volunteer}
                          roles={volunteerRoleList(volunteer, roleOverrides)}
                          allRoles={allRoles}
                          hours={volunteerHours && volunteerHours.find(r => r.volunteer_id == volunteer.id && r.role == name)?.total_hours}
                          expanded={expandedVolunteerKeys.has(rowKey)}
                          onToggle={(shouldAdd) => onToggleVolunteer(rowKey,shouldAdd)}
                          onSelectVolunteer={onSelectVolunteer}
                          onAddRole={onAddRole}
                          onRemoveRole={onRemoveRole}
                          isPending={pendingRole?.volunteerId === volunteer.id}
                          groupRole={name}
                          error={roleErrors[volunteer.id]}
                        />
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── Positions list ────────────────────────────────────────────────────────────
// Fetches profiles through Supabase, groups them by role/position, and renders
// one expandable section per position. Each volunteer row expands into a small
// role editor; persistence is delegated to the optional onAddRole/onRemoveRole
// callbacks supplied by the parent.
export default function VolunteerPositions({
//  volunteers = [],
  positions = ROLES,
  onSelectVolunteer,
  supabase,
  // Called when a role is added/removed. Both may be async and receive
  // (volunteer, role, nextRoles). Return false (or throw) to roll back the UI.
  onNewAddRole,
  onNewRemoveRole,
  title = 'Volunteer Training',
  subtitle = 'Volunteers grouped by the positions they are trained in. Green hour lables indicate a volunteer is eligible to become a trainer.',
  loading = false,
  showEmptyPositions = false,
}) {
  const [filterSearch, setFilterSearch] = useState('')
  const [filterAffiliation, setFilterAffiliation] = useState('all')
  const [onlyHighHourTrained, setOnlyHighHourTrained] = useState(false)
  const [showInactive, setShowInactive] = useState(false)
  const [showEmpty, setShowEmpty] = useState(showEmptyPositions)
  const [filtersOpen, setFiltersOpen] = useState(true)
  const [expanded, setExpanded] = useState(() => new Set())

  const [volunteers, setVolunteers] = useState([])
  const [volunteerHours, setVolunteerHours]= useState([])
  const [roleOverrides, setRoleOverrides] = useState({})
  const [expandedVolunteerKeys, setExpandedVolunteerKeys] = useState(() => new Set())
  const [pendingRole, setPendingRole] = useState(null)
  const [roleErrors, setRoleErrors] = useState({})
  const [loadError, setLoadError] = useState(null)
  const [pendingPromotions, setPendingPromotions] = useState([])
  const [trainingShiftLogs, setTrainingShiftLogs] = useState([])
  const [trainingLogError, setTrainingLogError] = useState(null)
  const [trainingLogsLoading, setTrainingLogsLoading] = useState(true)

  async function setRoleOverridesFromSupabase(updatePromotions){
    const {data :hourdata, error :hourerror} = await supabase
          .rpc('get_volunteer_hours_by_role', {});
    if(hourerror){
      setLoadError(hourerror.message)
    } else {
      setLoadError(null)
    }
    setVolunteerHours(hourdata);

    const {data, error} = await supabase
          .from('person_role_qualifications')
          .select()
    if(error){
      setLoadError(error.message)
      return;
    } else {
      setLoadError(null)
    }
    const newPendingPromotions = []
    const savedOverrides = {}
    for(const row of data){
      if(!savedOverrides[row.person_id]){
        savedOverrides[row.person_id] = []
      }
      const shouldPromote = (row.qualification =='Trained' && hourdata.some(hdo => hdo.volunteer_id == row.person_id && hdo.role == row.role && hdo.total_hours >= 50));
      // Promote those over 50 hours and that have been trained
      const addedQualification = shouldPromote?'Trainer':row.qualification;
      if(shouldPromote){
        newPendingPromotions.push({id: row.person_id, role: row.role})
      }
      savedOverrides[row.person_id].push({role: row.role, status: addedQualification})
    }
    setRoleOverrides(savedOverrides)
    setPendingPromotions(newPendingPromotions)
  }

  // Roles with more than 50 logged hours, keyed by volunteer id. Hours are
  // tracked per volunteer and role, so the filter below checks each role
  // separately (a volunteer may qualify for one role but not another).
  const highHourRoles = useMemo(() => {
    const byVolunteer = new Map()
    for (const record of volunteerHours || []) {
      if (!(Number(record.total_hours) > 50)) continue
      if (!byVolunteer.has(record.volunteer_id)) byVolunteer.set(record.volunteer_id, new Set())
      byVolunteer.get(record.volunteer_id).add(record.role)
    }
    return byVolunteer
  }, [volunteerHours])

  async function pullVolunteersFromSupabase(){
    const {data, error} = await supabase
          .from('profiles')
          .select()
    if(error){
      setLoadError(error.message)
      return;
    } else {
      setLoadError(null)
      setVolunteers(data || [])
    }
  }


  useEffect(() => {
   if (!supabase) return;
   pullVolunteersFromSupabase()
   setRoleOverridesFromSupabase(true)
  }, [supabase]);

  // Training-shift logs are fetched separately from qualifications, joining
  // each log to its trainee shift and trainer profile for the review panel.
  useEffect(() => {
    if (!supabase) return
    let cancelled = false
    setTrainingLogsLoading(true)
    ;(async () => {
      const { data, error } = await supabase
        .from('training_shift_logs')
        .select(`
          id,
          remarks,
          trainer_credited_shift,
          shift:shifts!training_shift_logs_trainee_shift_id_fkey(id, volunteer_id, role, clock_in, clock_out),
          trainer:profiles!training_shift_logs_trainer_id_fkey(id, full_name, email)
        `)
      if (cancelled) return
      if (error) {
        setTrainingLogError(error.message)
        setTrainingShiftLogs([])
      } else {
        setTrainingLogError(null)
        setTrainingShiftLogs(data || [])
      }
      setTrainingLogsLoading(false)
    })()
    return () => { cancelled = true }
  }, [supabase])

  // Role options = configured positions plus any already assigned to a
  // volunteer, so legacy/unknown roles remain removable.
  const allRoles = useMemo(() => {
    const configured = (positions || []).map(positionName).filter(Boolean)
    const assigned = (volunteers || []).flatMap(v => (volunteerRoleList(v, roleOverrides).map(roleInfo => roleInfo.role)))
    return Array.from(new Set([...configured, ...assigned]))
  }, [positions, volunteers, roleOverrides])

  const positionGroups = useMemo(() => {
    const query = filterSearch.trim().toLowerCase()

    const filtered = (volunteers || [])
      .filter(v => showInactive || (v.status || 'active') === 'active')
      .filter(v => {
        if (query && !(v.full_name || '').toLowerCase().includes(query) && !(v.email || '').toLowerCase().includes(query)) return false
        if (filterAffiliation !== 'all') {
          if (['missionary', 'student', 'volunteer', 'intern', 'provider'].includes(filterAffiliation) && v.affiliation !== filterAffiliation) return false
          if (filterAffiliation === 'BYU' && v.school !== 'BYU') return false
          if (filterAffiliation === 'UVU' && v.school !== 'UVU') return false
        }
        return true
      })

    const configured = Array.from(new Set((positions || []).map(positionName).filter(Boolean)))
    const groups = new Map(configured.map(name => [name, []]))

    filtered.forEach(v => {
      const roles = volunteerRoleList(v, roleOverrides)

      if (roles.length === 0) {
        if (onlyHighHourTrained) return
        if (!groups.has('Unassigned')) groups.set('Unassigned', [])
        groups.get('Unassigned').push(v)
        return
      }

      roles.forEach(roleInfo => {
        if (onlyHighHourTrained) {
          const isTrained = roleInfo.status === 'Trained'
          const hasHighHours = highHourRoles.get(v.id)?.has(roleInfo.role)
          if (!isTrained || !hasHighHours) return
        }
        if (!groups.has(roleInfo.role)) groups.set(roleInfo.role, [])
        groups.get(roleInfo.role).push(v)
      })
    })

    // Only surface "Unassigned" when someone actually belongs there.
    /*    if (!groups.some(info => info.role == 'Unassigned')) {
      groups.delete(groups.find(info => info.role == 'Unassigned'))
    }*/

    const showEmptyNow = showEmpty && !query && !onlyHighHourTrained

    return Array.from(groups.entries())
      .map(([name, list]) => ({
        name,
        volunteers: [...list].sort((a, b) => (a.full_name || '').localeCompare(b.full_name || '')),
      }))
      .filter(group => showEmptyNow || group.volunteers.length > 0)
  }, [volunteers, positions, filterSearch, filterAffiliation, showInactive, showEmpty, roleOverrides, onlyHighHourTrained, highHourRoles])

  const volunteersById = useMemo(
    () => new Map((volunteers || []).map(v => [v.id, v])),
    [volunteers]
  )

  // One entry per volunteer + role, with the logs for that pair newest first.
  const trainingShiftGroups = useMemo(() => {
    const groups = new Map()
    for (const log of trainingShiftLogs || []) {
      const shift = Array.isArray(log?.shift) ? log.shift[0] : log?.shift
      if (!shift?.volunteer_id) continue
      const role = shift.role || 'Unassigned'
      const key = `${shift.volunteer_id}:${role}`
      if (!groups.has(key)) groups.set(key, { key, volunteerId: shift.volunteer_id, role, logs: [] })
      groups.get(key).logs.push({
        ...log,
        shift,
        trainer: Array.isArray(log.trainer) ? log.trainer[0] : log.trainer,
      })
    }
    return Array.from(groups.values())
      .map(group => ({
        ...group,
        logs: [...group.logs].sort((a, b) =>
          (b.shift?.clock_out || b.shift?.clock_in || '').localeCompare(a.shift?.clock_out || a.shift?.clock_in || '')
        ),
      }))
      .sort((a, b) => {
        const aName = volunteersById.get(a.volunteerId)?.full_name || ''
        const bName = volunteersById.get(b.volunteerId)?.full_name || ''
        return aName.localeCompare(bName) || a.role.localeCompare(b.role)
      })
  }, [trainingShiftLogs, volunteersById])

  const visibleTrainingShiftGroups = useMemo(() => {
    const query = filterSearch.trim().toLowerCase()
    return trainingShiftGroups.filter(group => {
      const volunteer = volunteersById.get(group.volunteerId)
      if (!showInactive && (volunteer?.status || 'active') === 'inactive') return false
      if (query && !(volunteer?.full_name || '').toLowerCase().includes(query) && !(volunteer?.email || '').toLowerCase().includes(query)) return false
      if (filterAffiliation !== 'all') {
        if (['missionary', 'student', 'volunteer', 'intern', 'provider'].includes(filterAffiliation) && volunteer?.affiliation !== filterAffiliation) return false
        if (filterAffiliation === 'BYU' && volunteer?.school !== 'BYU') return false
        if (filterAffiliation === 'UVU' && volunteer?.school !== 'UVU') return false
      }
      return true
    })
  }, [trainingShiftGroups, volunteersById, filterSearch, filterAffiliation, showInactive])

  // Delete and replace for now when a role updates
  async function onRemoveRole(volunteer,roleInfo,newRoles){
    const {error: deleteError} = await supabase
          .from('person_role_qualifications')
          .delete()
          .eq('person_id', volunteer.id)
    if(deleteError){
      console.warn('SUPABASE ERROR ', deleteError);
      return false;
    }

    const newRows = newRoles.map((info) => {return {person_id: volunteer.id, role: info.role, qualification: info.status}})

    const {error: insertError} = await supabase
          .from('person_role_qualifications')
          .insert(newRows)

    if(insertError){
      console.warn('SUPABASE ERROR ', insertError);
      return false;
    }

    onNewRemoveRole && onNewRemoveRole(volunteer,role);

  }
  async function onAddRole(volunteer,roleInfo,newRoles){
    const {error: deleteError} = await supabase
          .from('person_role_qualifications')
          .delete()
          .eq('person_id', volunteer.id)
    if(deleteError){
      console.warn('SUPABASE ERROR ', deleteError);
      return false;
    }

    const newRows = newRoles.map((curRole) => {return {person_id: volunteer.id, role: curRole.role, qualification: curRole.status}})

    const {error: insertError} = await supabase
          .from('person_role_qualifications')
          .insert(newRows)

    if(insertError){
      console.warn('SUPABASE ERROR ', insertError);
      return false;
    }

    onNewAddRole && onNewAddRole(volunteer,roleInfo);
  }

  // A volunteer can appear under more than one role, so count unique people.
  const totalVolunteers = useMemo(() => {
    const ids = new Set()
    positionGroups.forEach(group => group.volunteers.forEach(v => ids.add(v.id)))
    return ids.size
  }, [positionGroups])
  const populatedPositions = positionGroups.filter(group => group.volunteers.length > 0).length

  function togglePosition(name) {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  function collapseAll() {
    setExpanded(new Set())
  }

  function expandAll() {
    setExpanded(new Set(positionGroups.map(group => group.name)))
  }

  function toggleVolunteer(key, shouldAdd) {
    //setExpandedVolunteerKey(prev => (prev === key ? null : key))
    setExpandedVolunteerKeys(prev => {
      const add = shouldAdd ?? !prev.has(key)
      const nextTags = new Set(prev)
      if(add){
        nextTags.add(key)
      } else {
        nextTags.delete(key)
      }
      return nextTags
    })
  }

  function clearRoleError(volunteerId) {
    setRoleErrors(prev => (prev[volunteerId] ? { ...prev, [volunteerId]: null } : prev))
  }

  async function handleAddRole(volunteer, role, roleStatus, overrideSameRows) {
    if (!volunteer || !role) return false

    const currentRoles = volunteerRoleList(volunteer, roleOverrides)
    if (currentRoles.some((roleInfo) => (roleInfo.role == role
                                         && roleInfo.status == roleStatus)) && !overrideSameRows) return true

    const nextRolesUnfiltered = [...currentRoles]

    const foundRoleRef = currentRoles.find((roleInfo) => (roleInfo.role == role))
    if(!overrideSameRows){
      if (foundRoleRef){
        foundRoleRef.status = roleStatus;
      } else {
        nextRolesUnfiltered.push({role: role, status: roleStatus})
      }
    }

    // Remove duplicates
    const seenRoles = new Set();
    const nextRoles = nextRolesUnfiltered.filter((role) => {
      if(!seenRoles.has(role)){
        seenRoles.add(role);
        return true;
      }
      return false;
    })

    clearRoleError(volunteer.id)
    setPendingRole({ volunteerId: volunteer.id, role })
    setRoleOverrides(prev => ({ ...prev, [volunteer.id]: nextRoles }))

    try {
      if (typeof onAddRole === 'function') {
        const result = await onAddRole(volunteer, {role: role, status: roleStatus}, nextRoles)
        if (result === false) throw new Error(`Could not add ${role}.`)
      }
      return true
    } catch (err) {
      setRoleOverrides(prev => ({ ...prev, [volunteer.id]: currentRoles }))
      setRoleErrors(prev => ({
        ...prev,
        [volunteer.id]: err?.message || `Could not add ${role}.`,
      }))
      return false
    } finally {
      setPendingRole(null)
    }
  }

  useEffect(()=>{
    if(pendingPromotions.length == 0 || volunteers.length == 0) return;
    (async () => {
      // 2 passes: don't update the database if any of the volunteer records are not present
      for(const promotion of pendingPromotions){
        if(!volunteers.some(v => v.id == promotion.id))
          return;
      }
      for(const promotion of pendingPromotions){
        handleAddRole(volunteers.find(v => v.id == promotion.id), promotion.role, 'Trainer', true)
      }
      setPendingPromotions([])
    })()
  },[pendingPromotions, volunteers])

  async function handleRemoveTrainers(volunteer,role){
    supabase
          .from('schedule')
          .update({being_trained_by: null})
          .eq('volunteer_id', volunteer.id)
          .eq('role', role)
          .select()
          .throwOnError()
          .then(()=>{})
          .catch((err) => console.warn('SUPABASE ERROR ', error))
  }

  async function handleRemoveRole(volunteer, role, status) {
    if (!volunteer || !role) return false

    const currentRoles = volunteerRoleList(volunteer, roleOverrides)
    //if (!currentRoles.some(roleDesc => (roleDesc.role == role))) return true

    const nextRoles = currentRoles.filter(existing => existing.role !== role)
    clearRoleError(volunteer.id)
    setPendingRole({ volunteerId: volunteer.id, role })
    setRoleOverrides(prev => ({ ...prev, [volunteer.id]: nextRoles }))

    try {
      if (typeof onRemoveRole === 'function') {
        const result = await onRemoveRole(volunteer, {role: role}, nextRoles)
        if (result === false) throw new Error(`Could not remove ${role}.`)
      }
      return true
    } catch (err) {
      setRoleOverrides(prev => ({ ...prev, [volunteer.id]: currentRoles }))
      setRoleErrors(prev => ({
        ...prev,
        [volunteer.id]: err?.message || `Could not remove ${role}.`,
      }))
      return false
    } finally {
      setPendingRole(null)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: '1rem', flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ fontWeight: 600, fontSize: '1.1rem' }}>{title}</h2>
          {subtitle && <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginTop: '0.2rem' }}>{subtitle}</p>}
        </div>
      </div>

      {/* Filters */}
      <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
        <button
          onClick={() => setFiltersOpen(o => !o)}
          style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1.25rem', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'DM Sans, sans-serif' }}
        >
          <span style={{ fontWeight: 600, fontSize: '0.9rem' }}>Filters</span>
          <span style={{ transform: filtersOpen ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s', color: 'var(--muted)' }}>▾</span>
        </button>
        {filtersOpen && (
          <div style={{ padding: '1rem 1.25rem', borderTop: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <input
                aria-label="Search volunteers by name or email"
                placeholder="Search name or email…"
                value={filterSearch}
                onChange={e => setFilterSearch(e.target.value)}
                style={{ ...inputStyle, flex: 1, minWidth: '180px' }}
              />
              <select
                aria-label="Filter by affiliation"
                value={filterAffiliation}
                onChange={e => setFilterAffiliation(e.target.value)}
                style={{ ...inputStyle, width: 'auto' }}
              >
                <option value="all">All affiliations</option>
                {AFFILIATION_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
              {/*              <button
                onClick={() => setOnlyHighHourTrained(on => !on)}
                aria-pressed={onlyHighHourTrained}
                title="Only show volunteers with more than 50 hours and a Trained qualification in that role"
                style={pillBtn(onlyHighHourTrained)}
              >
                {onlyHighHourTrained ? 'Show All Volunteers' : 'Over 50 Hrs & Trained'}
              </button>
              <button onClick={() => setShowInactive(s => !s)} style={pillBtn(showInactive)}>
                {showInactive ? 'Hide Inactive' : 'Show Inactive'}
                </button>*/}
              <button onClick={() => setShowEmpty(s => !s)} style={pillBtn(showEmpty)}>
                {showEmpty ? 'Hide Empty' : 'Show Empty'}
                </button>
            </div>
          </div>
        )}
      </div>

      {loadError && (
        <div style={{ ...card, borderColor: 'rgba(239,68,68,0.4)', color: '#ef4444', fontSize: '0.85rem' }}>
          Could not load volunteers: {loadError}
        </div>
      )}

      <CompletedTrainingShifts
        groups={visibleTrainingShiftGroups}
        volunteersById={volunteersById}
        roleOverrides={roleOverrides}
        onSetTrained={(volunteer, role) => {handleAddRole(volunteer, role, 'Trained'); handleRemoveTrainers(volunteer, role)}}
        pendingRole={pendingRole}
        roleErrors={roleErrors}
        error={trainingLogError}
        loading={trainingLogsLoading}
      />

      {/* Positions + volunteers */}
      {loading ? (
        <div style={{ ...card, textAlign: 'center', color: 'var(--muted)', fontSize: '0.9rem' }}>
          Loading positions…
        </div>
      ) : positionGroups.length === 0 ? (
        <div style={{ ...card, textAlign: 'center' }}>
          <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.9rem' }}>
            No positions or volunteers match these filters.
          </p>
          {!showEmpty && (
            <button onClick={() => setShowEmpty(true)} style={{ ...pillBtn(false), marginTop: '0.75rem' }}>
              Show empty positions
            </button>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {positionGroups.map(group => (
            <PositionSection
              key={group.name}
              group={group}
              collapsed={!expanded.has(group.name)}
              onToggle={() => togglePosition(group.name)}
              onSelectVolunteer={onSelectVolunteer}
              allRoles={allRoles}
              volunteerHours={volunteerHours}
              roleOverrides={roleOverrides}
              expandedVolunteerKeys={expandedVolunteerKeys}
              onToggleVolunteer={toggleVolunteer}
              onAddRole={handleAddRole}
              onRemoveRole={handleRemoveRole}
              pendingRole={pendingRole}
              roleErrors={roleErrors}
            />
          ))}
        </div>
      )}
    </div>
  )
}
