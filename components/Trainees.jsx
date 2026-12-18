'use client'

import { useMemo, useState, useEffect } from 'react'
import { supabase } from '../lib/supabase'
import { AFFILIATION_LABELS } from '../lib/constants'
import { asUTC, formatMountain, fromMountainInputValue } from '../lib/timeUtils'

// {
// id: string,
// volunteer_id: string,
// day_of_week: string,
// role: string,
// week_pattern: string,
// being_trained_by: string (always the ID of the current volunteer viewing),
// trainee: {
//  id: string,
//  full_name: string,
//  email: string,
//  role: string
// }
// }
// Group the training assignments the current volunteer is handling (rows
// where `being_trained_by` matches this viewer) into one entry per trainee
// they are training, sorted by trainee name.
function getTraineesFromSchedule(schedule){
  const groups = new Map()
  ;(schedule || []).forEach(row => {
    const trainee = row?.trainee
    if (!trainee) return
    const id = trainee.id || row.volunteer_id
    if (!groups.has(id)) groups.set(id, { trainee, assignments: [] })
    groups.get(id).assignments.push(row)
  })
  return Array.from(groups.values())
              .sort((a, b) => (a.trainee?.full_name || '').localeCompare(b.trainee?.full_name || ''))
}

// ── Style tokens (mirrors the admin Volunteers tab / VolunteerTraining UI) ────
const card = { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: '12px', padding: '1.5rem' }

const badgeStyle = (color) => ({
  display: 'inline-block',
  padding: '0.2rem 0.6rem',
  borderRadius: '100px',
  fontSize: '0.75rem',
  fontWeight: 500,
  background: color + '22',
  color,
  border: `1px solid ${color}55`,
})

const AFFILIATION_COLORS = {
  missionary: '#818cf8',
  intern: '#150d5a',
  student: '#38bdf8',
  volunteer: '#02416B',
  provider: '#7dd3fc',
}

// ── Training-status helpers (mirror VolunteerTraining.jsx) ────────────────────
const STATUS_LABELS = {
  Trainer: 'Trainers',
  Trained: 'Trained',
  Training: 'In Training',
  'No status': 'No Status',
}

const STATUS_COLORS = {
  Trainer: '#f59e0b',
  Trained: '#22c55e',
  Training: '#38bdf8',
  'No status': '#9ca3af',
}

function statusLabel(status) {
  return STATUS_LABELS[status] ?? status
}

function submitButtonStyle(disabled, submitting) {
  return {
    padding: '0.5rem 1rem',
    borderRadius: '8px',
    fontSize: '0.8rem',
    fontWeight: 600,
    fontFamily: 'DM Sans, sans-serif',
    background: disabled ? 'rgba(156,163,175,0.18)' : 'rgba(2,65,107,0.10)',
    color: disabled ? 'var(--muted)' : 'var(--accent)',
    border: `1px solid ${disabled ? 'var(--border)' : 'rgba(2,65,107,0.4)'}`,
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: submitting ? 0.65 : 1,
  }
}

const textareaStyle = {
  width: '100%',
  minHeight: '4.5rem',
  padding: '0.6rem 0.75rem',
  background: 'var(--bg)',
  border: '1px solid var(--border)',
  borderRadius: '8px',
  color: 'var(--text)',
  fontSize: '0.88rem',
  fontFamily: 'DM Sans, sans-serif',
  boxSizing: 'border-box',
  resize: 'vertical',
  outline: 'none',
}

const fieldLabelStyle = {
  display: 'block',
  fontSize: '0.8rem',
  color: 'var(--muted)',
  marginBottom: '0.35rem',
}

function mountainToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
}

// UTC bounds for the Mountain-Time day, so DB timestamps (stored in UTC)
// can be filtered without depending on the server's time zone.
function mountainDayRange(dateStr) {
  const [year, month, day] = dateStr.split('-').map(Number)
  const nextDay = new Date(Date.UTC(year, month - 1, day) + 86400000)
                      .toISOString().slice(0, 10)
  return {
    start: fromMountainInputValue(`${dateStr}T00:00`),
    end: fromMountainInputValue(`${nextDay}T00:00`),
  }
}

// A shift can only be logged on the day it started, and only after the
// clock-in has actually happened. Both running and completed shifts count.
function isLoggableShift(shift, today, accountedShiftIds) {
    if (!shift?.id || !shift.clock_in) return false
    return true;
/*  const startedAt = asUTC(shift.clock_in)*/
/*  if (Number.isNaN(startedAt.getTime()) || startedAt.getTime() > Date.now()) return false*/
  return !accountedShiftIds.includes(shift.id)//startedAt.toLocaleDateString('en-CA', { timeZone: 'America/Denver' }) === today
}

function shiftWindow(shift) {
  if (!shift?.clock_in) return '—'
  return `${new Date(shift.clock_in).toDateString()} ${formatMountain(shift.clock_in)} → ${shift.clock_out ? formatMountain(shift.clock_out) : 'still running'}`
}

export default function Trainees({
  trainingSchedule = [],
  trainerId: trainerIdProp,
}) {
  const today = mountainToday()
  const [trainerId, setTrainerId] = useState(trainerIdProp || null)
  const [traineeGroups, setTraineeGroups] = useState(() => getTraineesFromSchedule(trainingSchedule))
  const [qualifications, setQualifications] = useState({})
  const [traineeShifts, setTraineeShifts] = useState({})
  const [shiftsLoading, setShiftsLoading] = useState(true)
  const [shiftError, setShiftError] = useState(null)
  const [selectedShifts, setSelectedShifts] = useState({})
  const [logRemarks, setLogRemarks] = useState({})
  const [discreditshifts, setDiscreditshifts] = useState({})
  const [loggedShifts, setLoggedShifts] = useState({})
  const [accountedShiftIds, setAccountedShiftIds] = useState([])
  const [submittingTrainee, setSubmittingTrainee] = useState(null)
  const [toast, setToast] = useState(null)

  useEffect(() => {
    const trainGroups = getTraineesFromSchedule(trainingSchedule)
    setTraineeGroups(trainGroups)
  }, [trainingSchedule])

  useEffect(() => {
    let cancelled = false
    async function resolveTrainerId() {
      if (trainerIdProp) { setTrainerId(trainerIdProp); return }
      const { data } = await supabase.auth.getUser()
      if (!cancelled) setTrainerId(data?.user?.id ?? null)
    }
    resolveTrainerId()
    return () => { cancelled = true }
  }, [trainerIdProp])

  const traineeIds = useMemo(
    () => Array.from(new Set((traineeGroups || []).map(g => g.trainee?.id).filter(Boolean))),
    [traineeGroups]
  )

  useEffect(() => {
    if (traineeIds.length === 0) { setQualifications({}); return }
    let cancelled = false
    supabase
      .from('person_role_qualifications')
      .select('person_id, role, qualification')
      .in('person_id', traineeIds)
      .then(({ data }) => {
        if (cancelled) return
        const map = {}
        ;(data || []).forEach(row => { map[`${row.person_id}:${row.role}`] = row.qualification })
        setQualifications(map)
      })
      .catch(() => { if (!cancelled) setQualifications({}) })
    return () => { cancelled = true }
  }, [traineeIds])

  useEffect(() => {
    if(!(trainerId || trainerIdProp)) return;
    supabase
      .from('training_shift_logs')
      .select('id,trainee_shift_id')
      .eq('trainer_id', trainerId || trainerIdProp)
      .then(({ data, error }) => {
        if(error){
          setShiftError('Could not load already reported shifts: ' + error.message); return;
        }
        setAccountedShiftIds(data.map(row => row.trainee_shift_id))
      })
  },[traineeIds, trainerId, trainerIdProp])

  // Fetch the trainee shifts that started today. Only these can be logged;
  // shifts started on another day must not be credited retroactively here.
  useEffect(() => {
    if (traineeIds.length === 0) {
      setTraineeShifts({})
      setShiftError(null)
      setShiftsLoading(false)
      return
    }
    const trimmedIds = traineeIds.filter((id) => !!id);
    if(trimmedIds.length == 0) return;
    let cancelled = false
    setShiftsLoading(true)
    setShiftError(null)
    const { start, end } = mountainDayRange(today)
    supabase
      .from('shifts')
      .select('id, volunteer_id, role, clock_in, clock_out')
      .in('volunteer_id', trimmedIds)
//      .gte('clock_in', start)
//      .lt('clock_in', end)
//      .lte('clock_in', new Date().toISOString())
      .order('clock_in', { ascending: false })
      .then(({ data, error }) => {
        if (cancelled) return
        if (error) {
          setShiftError(error.message)
          setTraineeShifts({})
        } else {
          const byTrainee = {}
          ;(data || []).forEach(shift => {
            // Shifts should still be visible, just not loggable
            if (!isLoggableShift(shift, today, accountedShiftIds) || !shift.volunteer_id) return
            if (!byTrainee[shift.volunteer_id]) byTrainee[shift.volunteer_id] = []
            byTrainee[shift.volunteer_id].push(shift)
          })
          setTraineeShifts(byTrainee)
        }
        setShiftsLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setShiftError('Could not load today’s shifts.')
        setTraineeShifts({})
        setShiftsLoading(false)
      })
    return () => { cancelled = true }
  }, [traineeIds, today])

  function showToast(text, type = 'success') {
    setToast({ text, type })
    setTimeout(() => setToast(null), 3500)
  }

  async function handleSubmitLog(trainee) {
    if (!trainee?.id || !trainerId || submittingTrainee) return
    const alreadyLogged = loggedShifts[trainee.id] || []
    const eligible = (traineeShifts[trainee.id] || [])
          .filter(shift => isLoggableShift(shift, today, accountedShiftIds) && !alreadyLogged.includes(shift.id))
    const selectedId = selectedShifts[trainee.id] || eligible[0]?.id
    const shift = eligible.find(s => s.id === selectedId)
    if (!shift) {
      showToast('Select a shift started today before submitting.', 'error')
      return
    }

    setSubmittingTrainee(trainee.id)
    const { error } = await supabase
      .from('training_shift_logs')
      .insert({
        trainee_shift_id: shift.id,
        trainer_id: trainerId,
        remarks: (logRemarks[trainee.id] || '').trim() || null,
        trainer_credited_shift: !discreditshifts[trainee.id],
      })
    setSubmittingTrainee(null)

    if (error) {
      showToast('Could not submit shift log — ' + error.message, 'error')
      return
    }

    setLoggedShifts(prev => ({
      ...prev,
      [trainee.id]: [...(prev[trainee.id] || []), shift.id],
    }))
    setLogRemarks(prev => ({ ...prev, [trainee.id]: '' }))
    setDiscreditshifts(prev => ({ ...prev, [trainee.id]: false }))
    setSelectedShifts(prev => ({
      ...prev,
      [trainee.id]: eligible.find(s => s.id !== shift.id)?.id || '',
    }))
    showToast(`Shift log submitted for ${trainee.full_name || 'the trainee'}.`, 'success')
    setAccountedShiftIds((e) => [...e, selectedId])
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      {/* Header */}
      <div>
        <h2 style={{ fontWeight: 600, fontSize: '1.1em' }}>Trainees</h2>
        <p style={{ color: 'var(--muted)', fontSize: '0.85rem', marginTop: '0.2rem' }}>
          Volunteers you are training. Add remarks and give shift credit for training shifts started today.
        </p>
      </div>

      {/* Trainees this volunteer is training */}
      {traineeGroups.length === 0 ? (
        <div style={{ ...card, textAlign: 'center' }}>
          <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.9rem' }}>
            You are not training anyone right now.
          </p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {traineeGroups.map(group => {
            const { trainee, assignments } = group
            const traineeId = trainee?.id
            const traineeName = trainee?.full_name || 'Unnamed trainee'

            const trainingAssignments = []
            const seenRoles = new Set()
            ;(assignments || []).forEach(a => {
              if (!a?.role || seenRoles.has(a.role)) return
              seenRoles.add(a.role)
              trainingAssignments.push(a)
            })

            const alreadyLogged = traineeId ? (loggedShifts[traineeId] || []) : []
            const eligibleShifts = traineeId
              ? (traineeShifts[traineeId] || [])
                  .filter(shift => isLoggableShift(shift, today, accountedShiftIds))
              : []
            const selectedShiftId = eligibleShifts.some(shift => shift.id === selectedShifts[traineeId])
              ? selectedShifts[traineeId]
              : eligibleShifts[0]?.id
            const submittingThis = submittingTrainee === traineeId
            const canSubmitLog = !!traineeId && !!trainerId && !shiftsLoading && !shiftError &&
                  !submittingThis && eligibleShifts.length > 0 && !!selectedShiftId

            return (
              <div key={traineeId || traineeName} style={{ ...card, padding: 0, overflow: 'hidden' }}>
                {/* Trainee summary */}
                <div style={{ padding: '0.85rem 1rem', background: 'var(--bg)', borderBottom: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'var(--bg)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600, color: 'var(--accent)', flexShrink: 0, overflow: 'hidden' }}>
                      {trainee?.avatar_url ? (
                        <img src={trainee.avatar_url} alt={traineeName} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      ) : (
                        traineeName?.charAt(0) || '?'
                      )}
                    </div>
                    <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: '0.1rem' }}>
                      <p style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{traineeName}</p>
                      {trainee?.email && (
                        <p style={{ fontSize: '0.8rem', color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{trainee.email}</p>
                      )}
                    </div>
                    {trainee?.affiliation && (
                      <span style={badgeStyle(AFFILIATION_COLORS[trainee.affiliation] ?? '#9ca3af')}>
                        {AFFILIATION_LABELS[trainee.affiliation] ?? trainee.affiliation}
                      </span>
                    )}
                  </div>
                </div>

                {/* Training assignments */}
                <div style={{ padding: '0.85rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.5rem', background: 'var(--surface)' }}>
                  {trainingAssignments.length === 0 ? (
                    <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.85rem' }}>No training assignments found.</p>
                  ) : (
                    trainingAssignments.map(a => {
                      const status = traineeId ? qualifications[`${traineeId}:${a.role}`] : null

                      return (
                        <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', padding: '0.75rem 1rem', background: 'var(--bg)', borderRadius: '8px', border: '1px solid var(--border)', flexWrap: 'wrap' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', minWidth: 0 }}>
                            {a.role && <span style={{ fontSize: '0.9rem', fontWeight: 500 }}>{a.role}</span>}
                            {a.notes && <span style={{ fontSize: '0.72rem', background: 'rgba(96,165,250,0.12)', color: '#60a5fa', borderRadius: '4px', padding: '0.1rem 0.35rem' }}>{a.notes}</span>}
                          </div>
                          {status && (
                            <span style={badgeStyle(STATUS_COLORS[status] ?? '#9ca3af')}>{statusLabel(status)}</span>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>

                {/* Shift log: remarks + trainer shift credit */}
                <div style={{ padding: '0.9rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.7rem', background: 'var(--surface)', borderTop: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 600, fontSize: '0.92rem' }}>Log a training shift</span>
                    {shiftsLoading && <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>Checking shifts…</span>}
                  </div>

                  {shiftError && (
                    <p style={{ fontSize: '0.8rem', color: 'var(--danger)' }}>
                      Could not load today’s shifts: {shiftError}
                    </p>
                  )}
                  {/*
                  <p style={{ fontSize: '0.8rem', color: 'var(--muted)', marginTop: '-0.3rem' }}>
                    Only running or completed shifts started today ({today}) can be logged.
                  </p>
                   */}
                  {eligibleShifts.length === 0 ? (
                    <p style={{ color: 'var(--muted)', fontStyle: 'italic', fontSize: '0.85rem' }}>
                      {shiftsLoading
                        ? 'Checking for shifts started today…'
                        : alreadyLogged.length > 0
                          ? 'All of today’s shifts have already been logged.'
                          : `No shift has been started today for ${traineeName}.`}
                    </p>
                  ) : (
                    <>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                        <span style={fieldLabelStyle}>Shift to log</span>
                        {eligibleShifts.map(shift => (
                          <label
                            key={shift.id}
                            style={{
                              display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap',
                              padding: '0.5rem 0.65rem', background: 'var(--bg)',
                              border: '1px solid var(--border)', borderRadius: '8px',
                              cursor: 'pointer', fontSize: '0.85rem',
                            }}
                          >
                            <input
                              type="radio"
                              name={`log-shift-${traineeId}`}
                              value={shift.id}
                              checked={selectedShiftId === shift.id}
                              onChange={() => setSelectedShifts(prev => ({ ...prev, [traineeId]: shift.id }))}
                              style={{ accentColor: 'var(--accent)' }}
                            />
                            <span style={{ fontWeight: 500 }}>{shiftWindow(shift)}</span>
                            {shift.role && <span style={{ color: 'var(--muted)' }}>{shift.role}</span>}
                            <span style={badgeStyle(shift.clock_out ? '#22c55e' : '#f59e0b')}>
                              {shift.clock_out ? 'Completed' : 'Running'}
                            </span>
                            {accountedShiftIds.includes(shift.id) && (
                              <span style={badgeStyle('#22c55e')}>
                                Logged
                              </span>
                            )}
                          </label>
                        ))}
                      </div>

                      <div>
                        <label htmlFor={`shift-remarks-${traineeId}`} style={fieldLabelStyle}>Remarks</label>
                        <textarea
                          id={`shift-remarks-${traineeId}`}
                          rows={3}
                          value={logRemarks[traineeId] || ''}
                          onChange={e => setLogRemarks(prev => ({ ...prev, [traineeId]: e.target.value }))}
                          placeholder="How did this training shift go?"
                          style={textareaStyle}
                        />
                      </div>

                      <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={!discreditshifts[traineeId]}
                          onChange={e => setDiscreditshifts(prev => ({ ...prev, [traineeId]: !e.target.checked }))}
                          style={{ accentColor: 'var(--accent)' }}
                        />
                        Give credit for shift
                      </label>
                    </>
                  )}

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
                      {!trainerId
                        ? 'Trainer account unavailable.'
                        : eligibleShifts.length > 0
                          ? `${eligibleShifts.length} shift${eligibleShifts.length === 1 ? '' : 's'} available to log.`
                          : 'No eligible shift available.'}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleSubmitLog(trainee)}
                      disabled={accountedShiftIds.includes(selectedShiftId) && !canSubmitLog}
                      title={canSubmitLog ? 'Submit this shift log' : 'A trainee shift started today is required'}
                      style={submitButtonStyle(/*!canSubmitLog ||*/ accountedShiftIds.includes(selectedShiftId), submittingThis)}
                    >
                      {accountedShiftIds.includes(selectedShiftId)? 'Shift already logged' : submittingThis ? 'Submitting…' : 'Submit shift log'}
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div style={{ position: 'fixed', bottom: '1.5rem', left: '50%', transform: 'translateX(-50%)', background: toast.type === 'success' ? 'var(--accent)' : 'var(--danger)', color: '#fff', padding: '0.75rem 1.5rem', borderRadius: '100px', fontWeight: 500, fontSize: '0.9rem', boxShadow: '0 4px 20px rgba(0,0,0,0.3)', zIndex: 2000 }}>
          {toast.text}
        </div>
      )}
    </div>
  )
}
