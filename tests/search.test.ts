// The search box: accounts as you type (with Bluesky's verified check) and Bluesky's post search as a feed.
// Runs on a throwaway database and a simulated Bluesky account; nothing reaches the network.
import { test, describe, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'skydash-test-')), 'test.db')
await import('../src/db.ts')
const { accounts } = await import('../src/accounts.ts')
const { verifiedOf } = await import('../src/search.ts')
const { handleApi } = await import('../src/api.ts')

const get = (path: string) => handleApi('GET', new URL(`http://x${path}`), null) as Promise<any>

const typeahead: { q: string; limit: number }[] = []
const searches: Record<string, any>[] = []
let pages: { posts: any[]; cursor?: string }[] = []

const view = (n: number, text: string, extra: Record<string, any> = {}) => ({
  uri: `at://did:x/app.bsky.feed.post/${n}`,
  cid: 'c',
  author: { did: 'did:x', handle: 'x.test', viewer: {} },
  record: { $type: 'app.bsky.feed.post', text, createdAt: new Date(Date.now() - n * 1000).toISOString() },
  indexedAt: new Date(Date.now() - n * 1000).toISOString(),
  labels: [],
  viewer: {},
  ...extra,
})

before(() => {
  const agent = {
    lex: { getDef: () => true },
    call: async (_nsid: string, params: Record<string, any>) => {
      searches.push(params)
      return { data: pages.shift() ?? { posts: [] } }
    },
    app: {
      bsky: {
        actor: {
          searchActorsTypeahead: async ({ q, limit }: { q: string; limit: number }) => {
            typeahead.push({ q, limit })
            return {
              data: {
                actors: [
                  { did: 'did:cv', handle: 'chrisvannini.com', displayName: 'Chris Vannini', avatar: 'https://a/cv.jpg', verification: { verifiedStatus: 'valid', trustedVerifierStatus: 'none' } },
                  { did: 'did:cv2', handle: 'chrisvannini.bsky.social', displayName: "Chris Vannini's backup account" },
                  { did: 'did:blocked', handle: 'blocked.test', viewer: { blocking: 'at://x' } },
                ],
              },
            }
          },
        },
        feed: { getPosts: async () => ({ data: { posts: [] } }) },
      },
    },
  }
  accounts.length = 0
  accounts.push({ slot: 1, handle: 'me.test', did: 'did:me', agent: agent as any, ok: true, followCount: 0, source: 'env' })
})

describe('people as you type', () => {
  test('matching accounts with name, handle, avatar and verified check; blocked ones left out', async () => {
    typeahead.length = 0
    const people = await get('/api/search/people?slot=1&q=%40chris%20vannini')
    assert.equal(typeahead[0].q, 'chris vannini', 'a leading @ is dropped')
    assert.deepEqual(people, [
      { did: 'did:cv', handle: 'chrisvannini.com', displayName: 'Chris Vannini', avatar: 'https://a/cv.jpg', verified: 'yes' },
      { did: 'did:cv2', handle: 'chrisvannini.bsky.social', displayName: "Chris Vannini's backup account", avatar: null, verified: null },
    ])
  })

  test('nothing typed asks Bluesky nothing', async () => {
    typeahead.length = 0
    assert.deepEqual(await get('/api/search/people?slot=1&q=%20%20'), [])
    assert.equal(typeahead.length, 0)
  })

  test('trusted verifiers get their own check', () => {
    assert.equal(verifiedOf({ verification: { trustedVerifierStatus: 'valid', verifiedStatus: 'none' } }), 'verifier')
    assert.equal(verifiedOf({ verification: { verifiedStatus: 'invalid' } }), null)
    assert.equal(verifiedOf({}), null)
  })
})

describe('post search', () => {
  test('sends the words with Top or Latest, filters and the cursor; adult posts are left out', async () => {
    searches.length = 0
    pages = [{ posts: [view(1, 'Chris Vannini on the Big Ten'), view(2, 'nsfw', { labels: [{ val: 'porn' }] }), ...Array.from({ length: 10 }, (_, i) => view(3 + i, `more ${i}`))], cursor: 'next' }]
    const out = await get('/api/search/posts?q=chris%20vannini&sort=top&type=posts&lang=en')
    const [s] = searches
    assert.equal(s.query, 'chris vannini')
    assert.equal(s.sort, 'top')
    assert.equal(s.allTime, true)
    assert.equal(s.excludeReplies, true)
    assert.deepEqual(s.languages, ['en'])
    assert.equal(out.items.length, 11)
    assert.equal(out.items[0].post.record.text, 'Chris Vannini on the Big Ten')
    assert.ok(!out.items.some((i: any) => i.post.record.text === 'nsfw'))
    assert.equal(out.cursor, 'next', "Bluesky's cursor, for the next page")
  })

  test('Latest, a later page, and reading on when a page comes back thin', async () => {
    searches.length = 0
    pages = [{ posts: [view(1, 'one')], cursor: 'p2' }, { posts: [view(2, 'two')] }]
    const out = await get('/api/search/posts?q=%23cfb&sort=latest&before=p1')
    assert.equal(searches[0].sort, 'recent')
    assert.equal(searches[0].cursor, 'p1')
    assert.deepEqual(searches[0].hashtags, ['cfb'])
    assert.equal(searches[1].cursor, 'p2')
    assert.deepEqual(out.items.map((i: any) => i.post.record.text), ['one', 'two'])
    assert.equal(out.cursor, null)
  })

  test('an empty search is refused', async () => {
    await assert.rejects(get('/api/search/posts?q=%20'), /Nothing to search for/)
  })
})
