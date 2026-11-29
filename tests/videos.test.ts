// Videos tab: word matching, #tag searches, the word cloud and both scopes of videoPage.
// Runs on a throwaway database and a simulated Bluesky account; nothing reaches the network.
import { test, describe, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'skydash-test-')), 'test.db')
const { db } = await import('../src/db.ts')
const { accounts } = await import('../src/accounts.ts')
const videos = await import('../src/videos.ts')
const { matcher, searchable, queryParams, cloudOf, isAdult, videoPage } = videos

const VIDEO_EMBED = { $type: 'app.bsky.embed.video', video: { ref: 'x' }, alt: '' }

// A post record; "#tags" in the text get tag facets the way Bluesky's apps add them
function record(text: string, extra: Record<string, unknown> = {}) {
  const facets = [...text.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => {
    const start = Buffer.byteLength(text.slice(0, m.index))
    return { index: { byteStart: start, byteEnd: start + Buffer.byteLength(m[0]) }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: m[1] }] }
  })
  return { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString(), facets, embed: VIDEO_EMBED, ...extra }
}
const matches = (q: string, rec: any) => matcher(q)!(searchable(rec))

// ---------- People I follow: word matching ----------

describe('matcher', () => {
  test('"#tag" matches only the hashtag', () => {
    assert.equal(matches('#nba', record('Tonight on #NBA')), true)
    assert.equal(matches('#nba', record('NBA tonight')), false)
    assert.equal(matches('#nba', record('Playing #NBA2K')), false)
    assert.equal(matches('#nba', record('No tag in the text', { tags: ['nba'] })), true)
  })

  test('a plain word also matches it as a hashtag, whole words only', () => {
    assert.equal(matches('nba', record('NBA tonight')), true)
    assert.equal(matches('nba', record('Tonight on #nba')), true)
    assert.equal(matches('nba', record('WNBA tonight')), false)
  })

  test('phrases, exclusions and every word', () => {
    const rec = record('LeBron James with the dunk')
    assert.equal(matches('"lebron james"', rec), true)
    assert.equal(matches('"james lebron"', rec), false)
    assert.equal(matches('lebron dunk', rec), true)
    assert.equal(matches('lebron -dunk', rec), false)
    assert.equal(matches('-#nba', record('Tonight on #nba')), false)
    assert.equal(matches('-#nba', record('NBA tonight')), true)
  })

  test('link cards and video descriptions count', () => {
    assert.equal(matches('highlights', record('look', { embed: { $type: 'app.bsky.embed.external', external: { uri: 'https://youtu.be/x', title: 'Highlights', description: '' } } })), true)
    assert.equal(matches('goal', record('look', { embed: { ...VIDEO_EMBED, alt: 'A late goal' } })), true)
  })

  test('no words is no filter', () => {
    assert.equal(matcher('  '), null)
    assert.equal(matcher('AND OR'), null)
  })
})

// ---------- Everyone: what a #tag search sends ----------

describe('queryParams', () => {
  test('a search that is only #tags goes as words plus a hashtags filter', () => {
    assert.deepEqual(queryParams('#nba'), { query: 'nba', hashtags: ['nba'] })
    assert.deepEqual(queryParams('#nba  #WNBA'), { query: 'nba WNBA', hashtags: ['nba', 'WNBA'] })
  })

  test('anything else goes as typed', () => {
    assert.deepEqual(queryParams('#nba lakers'), { query: '#nba lakers' })
    assert.deepEqual(queryParams('lakers'), { query: 'lakers' })
    assert.deepEqual(queryParams('"lebron james"'), { query: '"lebron james"' })
  })
})

// ---------- adult content ----------

describe('isAdult', () => {
  test('labels from moderation or the poster, and adult tags', () => {
    assert.equal(isAdult([{ val: 'porn' }], record('x')), true)
    assert.equal(isAdult([], record('x', { labels: { values: [{ val: 'sexual' }] } })), true)
    assert.equal(isAdult([], record('new clip #NSFW')), true)
    assert.equal(isAdult([], record('x', { tags: ['nsfwart'] })), true)
    assert.equal(isAdult([], record('Big win #nba')), false)
    assert.equal(isAdult([{ val: '!no-unauthenticated' }], record('x')), false)
  })
})

// ---------- the word cloud ----------

describe('cloudOf', () => {
  const rows = (texts: string[], labels?: any[]) => texts.map((t) => ({ record: record(t), langs: 'en', labels }))

  test('names, phrases and #tags used by at least two videos; a click searches the phrase in quotes', () => {
    const cloud = cloudOf(rows([
      'Watch LeBron James with the dunk #nba',
      'What a night for LeBron James #nba',
      'Another one from LeBron James #nba',
      'Kentucky wins it late',
      'Big night in Kentucky',
      'Only once: Gonzaga',
    ]))
    const terms = cloud.map((w) => w.term)
    assert.ok(terms.includes('"LeBron James"'), terms.join(', '))
    assert.ok(terms.includes('#nba'), terms.join(', '))
    assert.ok(terms.includes('Kentucky'), terms.join(', '))
    assert.ok(!terms.includes('Gonzaga'), 'used once')
    // "lebron" and "james" give way to the phrase
    assert.ok(!terms.some((t) => /^(lebron|james)$/i.test(t)), terms.join(', '))
    assert.equal(cloud.find((w) => w.term === '#nba')!.count, 3)
  })

  test('filler, swear words and lowercase chatter stay out', () => {
    const cloud = cloudOf(rows(['New video clip, watch it #video', 'Watch this video clip #video', 'what a game lol', 'great game lol', 'Damn WOW', 'Damn WOW']))
    assert.deepEqual(cloud, [])
  })

  test('a #tag gives way to the same word', () => {
    const cloud = cloudOf(rows(['Go Kentucky #kentucky', 'Late win for Kentucky #kentucky', 'In Kentucky now #kentucky']))
    assert.deepEqual(cloud.map((w) => w.term), ['Kentucky'])
  })

  test('adult posts are left out', () => {
    assert.deepEqual(cloudOf(rows(['Late win for Kentucky', 'Huge night in Kentucky'], [{ val: 'porn' }])), [])
  })

  test('at most 20 words', () => {
    const tags = Array.from({ length: 30 }, (_, i) => `#team${String.fromCharCode(97 + (i % 26))}${i}`)
    const cloud = cloudOf(rows([tags.join(' '), tags.join(' ')]))
    assert.equal(cloud.length, 20)
  })
})

// ---------- videoPage: People I follow ----------

describe('videoPage, People I follow', () => {
  const base = { scope: 'following' as const, q: '', sort: 'latest' as const, hours: 24, links: false, english: false, type: 'all', limit: 2 }
  before(() => {
    db.exec("DELETE FROM posts; DELETE FROM follows; INSERT INTO follows (account_did, subject_did) VALUES ('did:me', 'did:friend')")
    const add = db.prepare('INSERT INTO posts (uri, author_did, sort_at, embed, record, langs, is_en) VALUES (?, ?, ?, ?, ?, ?, 1)')
    const now = Date.now()
    const texts = ['Kentucky wins #ncaa', 'Big night in Kentucky #ncaa', 'NCAA chatter, no tag', 'Late goal in Kentucky #ncaa']
    texts.forEach((t, i) => {
      const rec = record(t)
      add.run(`at://did:friend/app.bsky.feed.post/${i}`, 'did:friend', now - (i + 1) * 60_000, JSON.stringify(rec.embed), JSON.stringify(rec), 'en')
    })
    // Not followed, and followed but without a video: both left out
    const stranger = record('Kentucky #ncaa')
    add.run('at://did:stranger/app.bsky.feed.post/1', 'did:stranger', now - 30_000, JSON.stringify(stranger.embed), JSON.stringify(stranger), 'en')
    const noVideo = record('Kentucky #ncaa', { embed: undefined })
    add.run('at://did:friend/app.bsky.feed.post/text', 'did:friend', now - 30_000, null, JSON.stringify(noVideo), 'en')
  })

  test('newest videos first, in pages, with the cloud on the first page only', async () => {
    const first = await videoPage(base)
    assert.deepEqual(first.rows.map((r) => r.uri.split('/').at(-1)), ['0', '1'])
    assert.equal(first.total, 4)
    assert.ok(first.cloud?.some((w) => w.term === 'Kentucky'))
    const second = await videoPage({ ...base, before: first.cursor! })
    assert.deepEqual(second.rows.map((r) => r.uri.split('/').at(-1)), ['2', '3'])
    assert.equal(second.cursor, null)
    assert.equal(second.cloud, undefined)
  })

  test('clicking a #tag cloud word shows only posts with that hashtag', async () => {
    const page = await videoPage({ ...base, q: '#ncaa', limit: 30 })
    assert.deepEqual(page.rows.map((r) => r.uri.split('/').at(-1)), ['0', '1', '3'])
    assert.equal(page.total, 3)
    const plain = await videoPage({ ...base, q: 'ncaa', limit: 30 })
    assert.equal(plain.total, 4)
  })
})

// ---------- videoPage: Everyone ----------

describe('videoPage, Everyone', () => {
  const calls: Record<string, any>[] = []
  let pages: { posts: any[]; cursor?: string }[] = []
  const view = (n: number, text: string, extra: Record<string, any> = {}) => ({
    uri: `at://did:x/app.bsky.feed.post/${n}`,
    cid: 'c',
    author: { did: 'did:x', handle: 'x.test' },
    record: { ...record(text), createdAt: new Date(Date.now() - n * 1000).toISOString() },
    indexedAt: new Date(Date.now() - n * 1000).toISOString(),
    labels: [],
    ...extra,
  })
  before(() => {
    const agent = {
      lex: { getDef: () => true },
      call: async (_nsid: string, params: Record<string, any>) => {
        calls.push(params)
        return { data: pages.shift() ?? { posts: [] } }
      },
    }
    accounts.length = 0
    accounts.push({ slot: 1, handle: 'me.test', did: 'did:me', agent: agent as any, ok: true, followCount: 0, source: 'env' })
  })
  const base = { scope: 'everyone' as const, q: '', sort: 'latest' as const, hours: 3, links: false, english: true, type: 'posts', limit: 30 }

  test('a #tag search sends words, a hashtags filter and a start time; the cloud ignores the search', async () => {
    calls.length = 0
    pages = [{ posts: [view(1, 'Kentucky #ncaa'), view(2, 'Adult #nsfw'), view(3, 'Kentucky #ncaa', { labels: [{ val: 'porn' }] })], cursor: 'next' }]
    const page = await videoPage({ ...base, q: '#ncaa' })
    const [search, cloud] = calls
    assert.equal(search.query, 'ncaa')
    assert.deepEqual(search.hashtags, ['ncaa'])
    assert.ok(search.since, 'a start time')
    assert.equal(search.hasVideo, true)
    assert.equal(search.excludeReplies, true)
    assert.deepEqual(search.languages, ['en'])
    // adult posts dropped, cursor kept
    assert.deepEqual(page.rows.map((r) => r.uri.split('/').at(-1)), ['1'])
    assert.equal(page.cursor, 'next')
    // The cloud is the whole view's: no words, tags or start time
    assert.ok(cloud, 'the cloud was read')
    assert.equal(cloud.query, undefined)
    assert.equal(cloud.hashtags, undefined)
    assert.equal(cloud.since, undefined)
    assert.equal(cloud.sort, 'recent')
  })

  test('without words, posts older than the time range are cut and paging stops there', async () => {
    calls.length = 0
    const old = view(0, 'Old Kentucky video')
    old.indexedAt = new Date(Date.now() - 4 * 3_600_000).toISOString()
    pages = [{ posts: [view(1, 'Kentucky'), old], cursor: 'next' }]
    const page = await videoPage({ ...base, before: 'c1' })
    assert.equal(calls.length, 1, 'no cloud after the first page')
    assert.equal(calls[0].since, undefined, 'Bluesky refuses a start time without words')
    assert.equal(calls[0].cursor, 'c1')
    assert.deepEqual(page.rows.map((r) => r.uri.split('/').at(-1)), ['1'])
    assert.equal(page.cursor, null)
  })
})
