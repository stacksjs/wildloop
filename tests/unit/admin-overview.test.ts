import { describe, expect, it } from 'bun:test'
import { countOf, summarizeRoleCounts } from '../../app/Support/modelCounts'

describe('admin overview counts', () => {
  it('uses the database count aggregate without loading rows', async () => {
    let countCalls = 0

    const count = await countOf({
      async count() {
        countCalls += 1
        return 593188
      },
    })

    expect(count).toBe(593188)
    expect(countCalls).toBe(1)
  })

  it('returns zero when an optional table is unavailable', async () => {
    const count = await countOf({
      async count() {
        throw new Error('missing table')
      },
    })

    expect(count).toBe(0)
  })

  it('summarizes per-role counts and unassigned users without loading every user row', () => {
    const summary = summarizeRoleCounts(5, [
      { user_id: 1, role: 'admin' },
      { user_id: 1, role: 'paid' },
      { user_id: 1, role: 'admin' },
      { user_id: 2, role: 'client' },
      { user_id: 3, role: 'paid' },
    ])

    expect(summary.admins).toBe(1)
    expect(summary.clients).toBe(1)
    expect(summary.paid).toBe(2)
    expect(summary.unassigned).toBe(2)
    expect(summary.rolesByUser.get(1)).toEqual(['admin', 'paid'])
  })
})
