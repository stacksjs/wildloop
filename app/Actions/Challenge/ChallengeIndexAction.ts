// Auth is imported explicitly: it is NOT in the API server bundle's auto-imports,
// so `Auth.user()` threw "Auth.user is not a function" at runtime in production
// while type-checking clean against the declarations. Everything else here is
// auto-imported as usual.
//
// GET /api/challenges (auth) - the session user's challenges, both sent and
// received (#965), with challenger/challenged/territory names joined so the
// challenges page can render its active/sent/received/completed tabs.

import { Auth } from '@stacksjs/auth'
import { db } from '@stacksjs/orm'
import { avatarOf } from '../../Support/avatars'
import User from '../../Models/User'

export default new Action({
  name: 'Challenge Index',
  description: 'List the acting user\'s challenges (sent + received)',
  method: 'GET',

  async handle(request) {
    const userId = (await Auth.user().catch(() => null))?.id
    if (!userId)
      return response.json({ success: false, error: 'Authentication required' }, 401)

    try {
      const mine = (await db.sql`
        SELECT *
        FROM challenges
        WHERE challenger_id = ${userId} OR challenged_id = ${userId}
        ORDER BY created_at DESC, id DESC
      `.execute()) as any[] ?? []

      const userIds = [...new Set(mine.flatMap((c: any) => [c.challenger_id, c.challenged_id]).filter(Boolean))]
      const territoryIds = [...new Set(mine.map((c: any) => c.territory_id).filter(Boolean))]
      const [users, territories] = await Promise.all([
        userIds.length ? (async () => (await User.whereIn('id', userIds).get()) ?? [])() : Promise.resolve([]),
        territoryIds.length ? (async () => (await Territory.whereIn('id', territoryIds).select('id', 'name').get()) ?? [])() : Promise.resolve([]),
      ])
      const userName = new Map(users.map((u: any) => [u.id, u.name]))
      const userAvatar = new Map(users.map((u: any) => [u.id, avatarOf(u)]))
      const territoryName = new Map(territories.map((t: any) => [t.id, t.name]))

      const challenges = mine
        .map((c: any) => shapeChallenge(c, {
          challengerName: userName.get(c.challenger_id),
          challengedName: userName.get(c.challenged_id),
          challengerAvatar: userAvatar.get(c.challenger_id) ?? null,
          challengedAvatar: userAvatar.get(c.challenged_id) ?? null,
          territoryName: territoryName.get(c.territory_id),
        }))
        .sort((a: any, b: any) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''))

      // Generous default - the page filters the full set into client-side
      // tabs (active/sent/received/completed) and has no load-more (#978 review).
      const paged = paginate(challenges, readPageParams(request, { defaultLimit: 200, maxLimit: 200 }))
      return response.json({ success: true, challenges: paged.items, meta: paged.meta })
    }
    catch (error) {
      console.error('[challenges] index failed:', error)
      return response.json({ success: false, error: 'Failed to fetch challenges' }, 500)
    }
  },
})
