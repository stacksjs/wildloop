/** Count a table in SQL, returning 0 when an optional table is unavailable. */
export async function countOf(model: { count: () => Promise<number> }): Promise<number> {
  try {
    return Number(await model.count()) || 0
  }
  catch {
    return 0
  }
}

export interface RoleAssignmentRow {
  role: string
  user_id: number
}

/**
 * Derive per-role totals and unassigned count from `COUNT(*)` plus live role
 * assignments — avoiding `User.all()` full-table loads on the admin dashboard.
 */
export function summarizeRoleCounts(
  totalUsers: number,
  assignments: readonly RoleAssignmentRow[],
): {
  rolesByUser: Map<number, string[]>
  admins: number
  clients: number
  paid: number
  unassigned: number
} {
  const rolesByUser = new Map<number, string[]>()
  for (const assignment of assignments) {
    const userId = Number(assignment.user_id)
    const roles = rolesByUser.get(userId) ?? []
    const role = String(assignment.role || '')
    if (role && !roles.includes(role))
      roles.push(role)
    if (roles.length > 0)
      rolesByUser.set(userId, roles)
  }

  let admins = 0
  let clients = 0
  let paid = 0
  for (const roles of rolesByUser.values()) {
    if (roles.includes('admin')) admins += 1
    if (roles.includes('client')) clients += 1
    if (roles.includes('paid')) paid += 1
  }

  return {
    rolesByUser,
    admins,
    clients,
    paid,
    unassigned: Math.max(0, totalUsers - rolesByUser.size),
  }
}
