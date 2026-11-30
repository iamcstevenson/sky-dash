// The search box in the header, like Bluesky's: as you type, the first row searches posts for the text
// and the rows under it are matching accounts (Bluesky's people typeahead). Picking an account opens
// the "Their posts" side panel; searching posts shows Bluesky's post search (Top or Latest) as a feed.
import { accounts, accountBySlot, type Account } from './accounts.ts'
import { primaryAccount, remember } from './hydrate.ts'
import { searchV2, queryParams, isAdult } from './videos.ts'

class SearchError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// The acting account reads, so its mutes and blocks apply and people it knows rank first
function reader(slot?: unknown): Account {
  const a = accountBySlot(Number(slot)) ?? accounts.find((x) => x.ok && x.did)
  if (!a?.did) throw new SearchError(503, 'No account is signed in')
  return a
}

export type Person = { did: string; handle: string; displayName: string; avatar: string | null; verified: 'verifier' | 'yes' | null }

// Bluesky shows a check for verified accounts, and a scalloped one for trusted verifiers
export function verifiedOf(p: any): Person['verified'] {
  const v = p?.verification
  if (v?.trustedVerifierStatus === 'valid') return 'verifier'
  if (v?.verifiedStatus === 'valid') return 'yes'
  return null
}

export function person(p: any): Person {
  return { did: p.did, handle: p.handle, displayName: p.displayName ?? '', avatar: p.avatar ?? null, verified: verifiedOf(p) }
}

export async function searchPeople(slot: unknown, q: string, limit = 8): Promise<Person[]> {
  const text = q.trim().replace(/^@/, '')
  if (!text) return []
  const res = await reader(slot).agent.app.bsky.actor.searchActorsTypeahead({ q: text, limit: Math.min(Math.max(limit, 1), 20) })
  // Blocked and blocking accounts can't be opened, so they aren't offered
  return res.data.actors.filter((p) => !p.viewer?.blocking && !p.viewer?.blockedBy).map(person)
}

export type PostSearch = { q: string; sort: 'latest' | 'top'; type: string; english: boolean; before?: string; limit: number }

// One page of Bluesky's post search, as rows to hydrate and the cursor for the next page
export async function postSearchPage(s: PostSearch) {
  const account = primaryAccount()
  if (!account) throw new SearchError(503, 'No account is signed in')
  if (!s.q) throw new SearchError(400, 'Nothing to search for')
  const params: Record<string, unknown> = {
    ...queryParams(s.q),
    sort: s.sort === 'top' ? 'top' : 'recent',
    allTime: true,
    limit: Math.min(s.limit, 100),
  }
  if (s.english) params.languages = ['en']
  if (s.type === 'posts') params.excludeReplies = true
  if (s.type === 'replies') params.repliesOnly = true
  if (s.before) params.cursor = s.before
  const res = await searchV2(account, params)
  const posts = res.posts.filter((p) => !isAdult(p.labels, p.record))
  remember(account, posts)
  const rows = posts.map((p) => {
    const rec = p.record as any
    const created = Date.parse(rec?.createdAt)
    const indexed = Date.parse(p.indexedAt)
    return {
      uri: p.uri,
      author_did: p.author.did,
      sort_at: Number.isFinite(created) ? Math.min(created, indexed) : indexed,
      reply_parent: rec?.reply?.parent?.uri ?? null,
      reply_root: rec?.reply?.root?.uri ?? null,
    }
  })
  return { rows, cursor: res.cursor ?? null, total: res.hitsTotal ?? null }
}
