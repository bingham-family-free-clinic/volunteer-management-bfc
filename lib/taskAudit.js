// Task edits are made by both volunteers and admins. Store the actor in the
// existing audit_logs.admin_id column, which references the acting profile.
export async function logTaskAudit(supabase, actorId, task, action, details, targetName = task.name) {
  try {
    const { error } = await supabase.from('audit_logs').insert({
      admin_id: actorId,
      action,
      target_type: 'task',
      target_id: String(task.id),
      target_name: targetName || null,
      details: details || null,
    })

    if (error) console.error('task audit log failed:', error)
  } catch (error) {
    console.error('task audit log failed:', error)
  }
}
