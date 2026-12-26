import { config } from './config.js'
import { db } from './db.js'
import { fail } from './http.js'

/**
 * Instance administration check.
 *
 * When DRIVE_ADMIN_EMAILS is configured, only those accounts are instance admins.
 * Otherwise, the earliest registered account owns instance-level operations
 * (maintenance, cluster nodes, updates, global trash sweep).
 */
function isWorkspaceOwner(user) {
  if (!user || !user.id) return false
  if (config.adminEmails.size > 0) {
    return config.adminEmails.has(String(user.email || '').toLowerCase())
  }
  const first = db.prepare('SELECT id FROM users ORDER BY created_at ASC, rowid ASC LIMIT 1').get()
  return Boolean(first && first.id === user.id)
}

export function requireWorkspaceOwner(user, failWith = fail) {
  if (isWorkspaceOwner(user)) return true
  throw failWith(403, 'FORBIDDEN', 'This operation requires the instance administrator.')
}
