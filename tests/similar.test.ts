// Keywords tab: near-duplicate posts (the same text and link card from several accounts) show once.
// Runs on a throwaway database and a simulated Bluesky account; nothing reaches the network.
import { test, describe, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'skydash-test-')), 'test.db')
const { db, savePost, saveProfile } = await import('../src/db.ts')
const { accounts } = await import('../src/accounts.ts')
const { similarKey, similarFilter } = await import('../src/similar.ts')
const { handleApi } = await import('../src/api.ts')

const TEXT = "What we learned from Kentucky football's 2026 regular season #showbiz #sports #celebrities #lifestyle"
const TITLE = "What we learned from Kentucky football's 2026 regular season"

// A post record with a link card, the way the spam in the Keywords tab looks: a different site each time
function record(text: string, title?: string, site = 'corrmag.blogspot.com/2026/11/x.html') {
  const embed = title ? { $type: 'app.bsky.embed.external', external: { uri: `https://${site}`, title, description: '' } } : undefined
  return JSON.stringify({ $type: 'app.bsky.feed.post', text: `https://${site}\n\n${text}`, createdAt: new Date().toISOString(), embed })
}

describe('similarKey', () => {
  test('the same text and card title on different sites match', () => {
    const a = similarKey(record(TEXT, TITLE, 'corrmag.blogspot.com/2026/11/what-we-learned.html'))
    const b = similarKey(record(TEXT, TITLE, 'monseven.pp.ua/p/3dcc256d-2994'))
    const c = similarKey(record(TEXT.toUpperCase() + ' !!', TITLE, 'vogue.pp.ua/p/3dcc256d-2994'))
    assert.ok(a)
    assert.equal(a, b)
    assert.equal(a, c, 'case, punctuation and links are ignored')
  })

  test('different words, or a different card, do not match', () => {
    const a = similarKey(record(TEXT, TITLE))
    assert.notEqual(a, similarKey(record('Great read on the Wildcats season so far, worth your time', TITLE)))
    assert.notEqual(a, similarKey(record(TEXT, 'Kentucky basketball preview for the new season')))
    assert.notEqual(a, similarKey(record(TEXT)))
  })

  test('short posts with no card are never matched', () => {
    assert.equal(similarKey(record('Go Cats!')), null)
    assert.equal(similarKey(record('lol')), null)
    assert.equal(similarKey(null), null)
    assert.equal(similarKey('not json'), null)
  })

  test('a bare link with the same card title matches', () => {
    assert.ok(similarKey(record('', TITLE)))
    assert.equal(similarKey(record('', TITLE, 'a.example/1')), similarKey(record('', TITLE, 'b.example/2')))
  })
})

describe('similarFilter', () => {
  test('keeps the first and notes the authors of the rest', () => {
    const keep = similarFilter()
    const rows = [
      { uri: '1', author_did: 'did:a', record: record(TEXT, TITLE) },
      { uri: '2', author_did: 'did:b', record: record(TEXT, TITLE, 'monseven.pp.ua/p/1') },
      { uri: '3', author_did: 'did:c', record: record('Go Cats!') },
      { uri: '4', author_did: 'did:d', record: record('Go Cats!') },
      { uri: '5', author_did: 'did:e', record: record(TEXT, TITLE, 'vogue.pp.ua/p/1') },
    ]
    const out = rows.map(keep).filter((r) => r !== null)
    assert.deepEqual(out.map((r) => r.uri), ['1', '3', '4'])
    assert.deepEqual(out[0].similar, ['did:b', 'did:e'])
  })
})

describe('GET /api/keywords/feed', () => {
  const now = Date.now()
  const posts = [
    { uri: 'at://did:a/app.bsky.feed.post/1', did: 'did:a', handle: 'corr.test', rec: record(TEXT, TITLE), at: now - 1000 },
    { uri: 'at://did:b/app.bsky.feed.post/2', did: 'did:b', handle: 'monseven.test', rec: record(TEXT, TITLE, 'monseven.pp.ua/p/1'), at: now - 2000 },
    { uri: 'at://did:c/app.bsky.feed.post/3', did: 'did:c', handle: 'fan.test', rec: record('Kentucky football is back next fall, cannot wait'), at: now - 3000 },
    { uri: 'at://did:d/app.bsky.feed.post/4', did: 'did:d', handle: 'vogue.test', rec: record(TEXT, TITLE, 'vogue.pp.ua/p/1'), at: now - 4000 },
  ]
  before(() => {
    db.prepare("INSERT INTO keywords (id, query, created_at) VALUES (1, '\"Kentucky football\"', ?)").run(now)
    for (const p of posts) {
      const rec = JSON.parse(p.rec)
      rec.createdAt = new Date(p.at).toISOString()
      savePost(p.uri, 'cid', p.did, rec, p.at)
      saveProfile({ did: p.did, handle: p.handle } as any)
      db.prepare('INSERT INTO keyword_hits (keyword_id, uri, sort_at) VALUES (1, ?, ?)').run(p.uri, p.at)
    }
    const views = new Map(posts.map((p) => [p.uri, { uri: p.uri, cid: 'cid', author: { did: p.did, handle: p.handle, viewer: {} }, record: JSON.parse(p.rec), indexedAt: new Date(p.at).toISOString(), viewer: {} }]))
    const agent = { app: { bsky: { feed: { getPosts: async ({ uris }: { uris: string[] }) => ({ data: { posts: uris.map((u) => views.get(u)).filter(Boolean) } }) } } } }
    accounts.length = 0
    accounts.push({ slot: 1, handle: 'me.test', did: 'did:me', agent: agent as any, ok: true, followCount: 0, source: 'env' })
  })

  test('shows the spam once, newest first, with who else posted it', async () => {
    const out: any = await handleApi('GET', new URL('http://x/api/keywords/feed'), null)
    assert.deepEqual(out.items.map((i: any) => i.post.author.handle), ['corr.test', 'fan.test'])
    assert.deepEqual(out.items[0].similar, { count: 2, handles: ['monseven.test', 'vogue.test'] })
    assert.ok(out.items[0].dupKey)
    assert.equal(out.items[1].similar, undefined)
  })

  test('the new-posts count counts the spam once', async () => {
    const out: any = await handleApi('GET', new URL(`http://x/api/keywords/new?after=${now - 60_000}`), null)
    assert.equal(out.count, 2)
  })
})
