// Auth is imported explicitly: it is NOT in the API server bundle's auto-imports,
// so `Auth.user()` threw "Auth.user is not a function" at runtime in production
// while type-checking clean against the declarations. Everything else here is
// auto-imported as usual.
//
// The admin dashboard's data source.
//
// Authorisation is enforced HERE, not in the page. A client-side check only
// decides what to draw; anyone can skip it by calling the endpoint directly.
// So this action resolves the caller from their session, confirms the `admin`
// role, and refuses otherwise - the page's own gate is a courtesy on top.

/** Roles allowed to see the dashboard. */
import { Auth } from '@stacksjs/auth'
import type { RoleAssignmentRow } from '../../Support/modelCounts'
import Activity from '../../Models/Activity'
import User from '../../Models/User'
import { avatarOf } from '../../Support/avatars'
import { countOf, summarizeRoleCounts } from '../../Support/modelCounts'
import { safeQuery } from '../../Support/safeQuery'
import { searchhqHealth } from '../../Support/searchhq'

const ADMIN_ROLES = ['admin']

/**
 * The signed-in user's role names.
 *
 * RBAC reads through a store the HTTP layer configures on boot. Installing it
 * lazily here keeps this action working in contexts that never ran that boot
 * (the CLI, a test harness) instead of throwing "RBAC store not configured".
 */
async function roleNamesFor(userId: number): Promise<string[]> {
  try {
    const { createBqbRbacStore, Rbac } = await import('@stacksjs/auth')
    Rbac.setStore(createBqbRbacStore())
    const roles = await Rbac.getUserRoles(userId)
    return (roles ?? []).map((role: any) => String(role?.name ?? '')).filter(Boolean)
  }
  catch {
    return []
  }
}

/**
 * Load every live application role assignment in one query.
 *
 * The dashboard only renders the 25 newest accounts, but its totals describe
 * the whole application. Deriving the admin count from that visible slice
 * understated the real number as soon as an older account held the role;
 * joining `users` excludes orphaned rows without loading every user into RAM.
 */
async function roleAssignments(): Promise<RoleAssignmentRow[]> {
  const rows = await db.sql`
    SELECT ur.user_id AS user_id, r.name AS role
    FROM user_roles ur
    INNER JOIN roles r ON r.id = ur.role_id
    INNER JOIN users u ON u.id = ur.user_id
    WHERE r.guard_name = 'web'
  `.execute() as RoleAssignmentRow[]

  return Array.isArray(rows) ? rows : []
}

export default new Action({
  name: 'Admin Overview',
  description: 'Counts, recent accounts and their roles for the admin dashboard',
  method: 'GET',

  async handle() {
    const user = await Auth.user().catch(() => null)
    if (!user)
      return response.json({ success: false, error: 'Sign in to continue.' }, 401)

    const roles = await roleNamesFor(user.id)
    if (!roles.some(role => ADMIN_ROLES.includes(role))) {
      // Deliberately the same shape as any other refusal: an account that is
      // not an admin learns nothing about what the dashboard contains.
      return response.json({ success: false, error: 'This area is for administrators.' }, 403)
    }

    const ACCOUNT_LIMIT = 25
    const [totalUsers, recentUsers, trails, activities, assignments, searchHealth] = await Promise.all([
      countOf(User),
      safeQuery(() => User.query().orderBy('id', 'desc').limit(ACCOUNT_LIMIT).get(), []),
      countOf(Trail),
      countOf(Activity),
      roleAssignments(),
      searchhqHealth().catch(() => ({ configured: false, ok: false, detail: 'error' })),
    ])

    const { rolesByUser, admins, clients, paid, unassigned } = summarizeRoleCounts(totalUsers, assignments)
    const accounts = Array.isArray(recentUsers) ? recentUsers : []

    const accountRoles = accounts.map((account: any) => ({
      id: account.id,
      name: account.name ?? null,
      avatar: avatarOf(account),
      email: account.email,
      created_at: account.created_at ?? null,
      roles: rolesByUser.get(Number(account.id)) ?? [],
    }))

    return response.json({
      success: true,
      viewer: { id: user.id, email: user.email, name: user.name ?? null, avatar: avatarOf(user), roles },
      counts: {
        users: totalUsers,
        trails,
        activities,
        admins,
        clients,
        paid,
        unassigned,
      },
      search: searchHealth,
      accounts: accountRoles,
      accountLimit: ACCOUNT_LIMIT,
    })
  },
})
