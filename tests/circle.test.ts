// Your circle: reading your own actions, scoring one hop out, automatic auditions, follows and unfollows,
// and the rules that keep your accounts' public follows from lining up.
// Runs on a throwaway database with simulated Bluesky accounts and a simulated public API; nothing reaches the network.
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'skydash-test-')), 'test.db')
const { db } = await import('../src/db.ts')
const { accounts } = await import('../src/accounts.ts')
await import('../src/discover.ts') // creates auditions and discover_dismissed
const circle = await import('../src/circle.ts')
const { circleNet, syncMyActions, refreshSeed, scoreAccount, saveScores, actForAccount, followDue, pruneInactive, unfollowDue } = circle

const DAY = 86_400_000
const START = Date.parse('2026-12-01T12:00:00Z')
let now = START
circleNet.now = () => now
circleNet.random = () => 0.5

// ---------- the simulated network ----------

const graph: Record<string, { follows: string[]; followers: string[] }> = {}
const feeds: Record<string, any[]> = {} // getAuthorFeed items per actor
const profiles: Record<string, any> = {}
circleNet.public = {
  __test: true,
  app: {
    bsky: {
      graph: {
        getFollows: async ({ actor }: any) => ({ data: { follows: (graph[actor]?.follows ?? []).map((did) => ({ did })) } }),
        getFollowers: async ({ actor }: any) => ({ data: { followers: (graph[actor]?.followers ?? []).map((did) => ({ did })) } }),
      },
      actor: {
        getProfiles: async ({ actors }: any) => ({
          data: { profiles: actors.map((d: string) => profiles[d] ?? { did: d, handle: `${d.slice(8)}.test`, followersCount: 100, postsCount: 500 }) },
        }),
      },
      feed: {
        getAuthorFeed: async ({ actor }: any) => ({ data: { feed: feeds[actor] ?? [{ post: { author: { did: actor }, indexedAt: new Date(now).toISOString(), record: { createdAt: new Date(now).toISOString() } } }] } }),
      },
    },
  },
}

const records: Record<string, Record<string, any[]>> = {} // account did → collection → records (newest first)
const followCalls: string[] = []
const unfollowCalls: string[] = []
function fakeAccount(slot: number, did: string) {
  records[did] = { 'app.bsky.feed.like': [], 'app.bsky.feed.repost': [], 'app.bsky.feed.post': [] }
  const agent = {
    com: { atproto: { repo: { listRecords: async ({ collection }: any) => ({ data: { records: records[did][collection] } }) } } },
    follow: async (subject: string) => {
      followCalls.push(`${did}>${subject}`)
      return { uri: `at://${did}/app.bsky.graph.follow/${subject.slice(8)}` }
    },
    deleteFollow: async (uri: string) => {
      unfollowCalls.push(uri)
    },
    getProfile: async () => ({ data: { viewer: {} } }),
  }
  accounts.push({ slot, handle: `acct${slot}.test`, did, agent: agent as any, ok: true, followCount: 0, source: 'env' })
}
fakeAccount(1, 'did:plc:me1')
fakeAccount(2, 'did:plc:me2')

let n = 0
const iso = (ms: number) => new Date(ms).toISOString()
function like(acct: string, subject: string, at = now) {
  records[acct]['app.bsky.feed.like'].unshift({ uri: `at://${acct}/app.bsky.feed.like/${n++}`, value: { subject: { uri: `at://${subject}/app.bsky.feed.post/x` }, createdAt: iso(at) } })
}
function reply(acct: string, subject: string, at = now) {
  records[acct]['app.bsky.feed.post'].unshift({
    uri: `at://${acct}/app.bsky.feed.post/${n++}`,
    value: { text: 'hi', reply: { parent: { uri: `at://${subject}/app.bsky.feed.post/y` }, root: { uri: `at://${subject}/app.bsky.feed.post/y` } }, createdAt: iso(at) },
  })
}
function quote(acct: string, subject: string, at = now) {
  records[acct]['app.bsky.feed.post'].unshift({
    uri: `at://${acct}/app.bsky.feed.post/${n++}`,
    value: { text: 'look', embed: { $type: 'app.bsky.embed.record', record: { uri: `at://${subject}/app.bsky.feed.post/z` } }, createdAt: iso(at) },
  })
}
const follow = (acct: string, subject: string) =>
  db.prepare('INSERT OR REPLACE INTO follows (account_did, subject_did, follow_uri) VALUES (?, ?, ?)').run(acct, subject, `at://${acct}/app.bsky.graph.follow/${subject.slice(8)}`)
const settings = (b: any) => circle.saveCircleSettings(b)
const logOf = (acct: string) => db.prepare('SELECT did, action FROM circle_log WHERE account_did = ? ORDER BY id').all(acct) as { did: string; action: string }[]

// Account 1's circle: three friends it likes and replies to. All three follow "star"; two follow "maybe".
// Account 2's circle: one friend, who also follows "star".
function buildWorld() {
  for (const f of ['did:plc:f1', 'did:plc:f2', 'did:plc:f3']) {
    for (let i = 0; i < 5; i++) like('did:plc:me1', f)
    reply('did:plc:me1', f)
    graph[f] = { follows: ['did:plc:star', 'did:plc:followed', 'did:plc:me2'], followers: [] }
  }
  graph['did:plc:f1'].follows.push('did:plc:maybe')
  graph['did:plc:f2'].follows.push('did:plc:maybe')
  graph['did:plc:f3'].followers.push('did:plc:star') // star follows f3 back: a mutual
  quote('did:plc:me1', 'did:plc:direct') // someone you quote but don't follow
  for (let i = 0; i < 3; i++) like('did:plc:me1', 'did:plc:direct')
  follow('did:plc:me1', 'did:plc:f1')
  follow('did:plc:me1', 'did:plc:f2')
  follow('did:plc:me1', 'did:plc:f3')
  follow('did:plc:me2', 'did:plc:followed') // followed by your other account: never suggested to account 1
  like('did:plc:me2', 'did:plc:g1')
  like('did:plc:me2', 'did:plc:me1') // your accounts never feed each other
  graph['did:plc:g1'] = { follows: ['did:plc:star'], followers: [] }
}

async function scoreAll() {
  for (const a of accounts) {
    await syncMyActions(a)
    for (const s of circle.circleOf(a.did!)) await refreshSeed(s.did, true)
  }
  for (const a of accounts) saveScores(a.did!, scoreAccount(a.did!))
}

describe('your circle', () => {
  test('reads likes, reposts, replies and quotes, and stops at ones already stored', async () => {
    buildWorld()
    const added = await syncMyActions(accounts[0])
    assert.equal(added, 15 + 3 + 3 + 1)
    assert.equal(await syncMyActions(accounts[0]), 0)
    const kinds = db.prepare(`SELECT kind, COUNT(*) n FROM my_actions WHERE account_did = 'did:plc:me1' GROUP BY kind ORDER BY kind`).all()
    assert.deepEqual(kinds.map((k: any) => `${k.kind}:${k.n}`), ['like:18', 'quote:1', 'reply:3'])
  })

  test('scores one hop out, with reasons, and leaves out people any of your accounts follow', async () => {
    settings({ auditionScore: 1, followScore: 1, auditionsPerDay: 1, follow: 'test', weeks: 2 })
    await scoreAll()
    const scored = scoreAccount('did:plc:me1')
    const dids = scored.map((s) => s.did)
    assert.ok(dids.includes('did:plc:star'), 'followed by all three of the circle')
    assert.ok(dids.includes('did:plc:direct'), 'engaged with directly')
    assert.ok(!dids.includes('did:plc:maybe'), 'only 2 links and no direct engagement')
    assert.ok(!dids.includes('did:plc:followed'), 'followed by another of your accounts')
    assert.ok(!dids.includes('did:plc:me2'), 'one of your own accounts')
    assert.ok(!dids.includes('did:plc:f1'), 'already followed')
    const star = scored.find((s) => s.did === 'did:plc:star')!
    assert.equal(star.reason.links, 3)
    assert.equal(star.reason.followedBy.length, 3)
    assert.deepEqual(star.reason.follows, ['did:plc:f3'])
    const direct = scored.find((s) => s.did === 'did:plc:direct')!
    assert.equal(direct.reason.quote, 1)
    assert.equal(direct.reason.like, 3)
    // Account 2's circle is only g1, and never account 1
    assert.deepEqual(circle.circleOf('did:plc:me2').map((s) => s.did), ['did:plc:g1'])
  })

  test('auditions automatically for the account where they score highest, a few a day', async () => {
    settings({ auditionScore: 1, followScore: 1, auditionsPerDay: 1, follow: 'test', weeks: 2 })
    actForAccount('did:plc:me1')
    actForAccount('did:plc:me2')
    const first = logOf('did:plc:me1')
    assert.equal(first.length, 1, 'one a day')
    assert.equal(first[0].action, 'audition')
    // star scores for both accounts; it belongs to account 1, where it scores higher
    assert.ok(!logOf('did:plc:me2').some((l) => l.did === 'did:plc:star'))
    now += DAY
    actForAccount('did:plc:me1')
    actForAccount('did:plc:me2')
    const owners = db.prepare('SELECT did, account_did FROM circle_owner ORDER BY did').all() as any[]
    assert.deepEqual(owners.map((o) => `${o.did}>${o.account_did}`), ['did:plc:direct>did:plc:me1', 'did:plc:g1>did:plc:me2', 'did:plc:star>did:plc:me1'])
    assert.equal((db.prepare('SELECT COUNT(*) n FROM auditions').get() as any).n, 3)
  })

  test('test mode notes who would be followed after the streak and engagement while auditioning', async () => {
    // Week 1 counted at scoring time; one more week makes 2
    actForAccount('did:plc:me1')
    assert.ok(!logOf('did:plc:me1').some((l) => l.action === 'would_follow'), 'streak not long enough yet')
    now += 7 * DAY
    saveScores('did:plc:me1', scoreAccount('did:plc:me1'))
    actForAccount('did:plc:me1')
    assert.ok(!logOf('did:plc:me1').some((l) => l.action === 'would_follow'), 'no likes or replies while auditioning')
    like('did:plc:me1', 'did:plc:star')
    await syncMyActions(accounts[0])
    actForAccount('did:plc:me1')
    actForAccount('did:plc:me1')
    const would = logOf('did:plc:me1').filter((l) => l.action === 'would_follow')
    assert.deepEqual(would.map((l) => l.did), ['did:plc:star'], 'noted once')
    assert.equal(followCalls.length, 0, 'test mode follows no one')
  })

  test('on: follows from the account that found them, at a spread-out time', async () => {
    settings({ follow: 'on' })
    actForAccount('did:plc:me1')
    const q = db.prepare('SELECT did, account_did, due_ms FROM circle_queue').all() as any[]
    assert.equal(q.length, 1)
    assert.equal(q[0].account_did, 'did:plc:me1')
    assert.ok(q[0].due_ms >= now + 10 * 60_000)
    await followDue()
    assert.equal(followCalls.length, 0, 'not due yet')
    now = q[0].due_ms + 1
    await followDue()
    assert.deepEqual(followCalls, ['did:plc:me1>did:plc:star'])
    assert.ok(logOf('did:plc:me1').some((l) => l.did === 'did:plc:star' && l.action === 'followed'))
    assert.equal((db.prepare(`SELECT COUNT(*) n FROM auditions WHERE did = 'did:plc:star'`).get() as any).n, 0)
  })

  test('two accounts never get automatic actions on the same day', () => {
    db.prepare('INSERT INTO circle_queue (did, account_did, due_ms) VALUES (?, ?, ?)').run('did:plc:x', 'did:plc:me2', now + 60 * 60_000)
    const t = circle.pickTime('did:plc:me1', 'follow')
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    assert.notEqual(day(t), day(now + 60 * 60_000))
    db.prepare(`DELETE FROM circle_queue WHERE did = 'did:plc:x'`).run()
  })

  test('undo unfollows, stops the audition and never suggests them again', async () => {
    const id = (db.prepare(`SELECT id FROM circle_log WHERE action = 'followed' AND did = 'did:plc:star'`).get() as any).id
    await circle.undoLog(id)
    assert.equal(unfollowCalls.length, 1)
    assert.ok(db.prepare(`SELECT 1 FROM discover_dismissed WHERE did = 'did:plc:star'`).get())
    saveScores('did:plc:me1', scoreAccount('did:plc:me1'))
    assert.ok(!scoreAccount('did:plc:me1').some((s) => s.did === 'did:plc:star'))
  })
})

describe('inactive follows', () => {
  const ago = (days: number) => iso(now - days * DAY)
  const post = (did: string, days: number, extra: any = {}) => ({ post: { author: { did }, indexedAt: ago(days), record: { createdAt: ago(days), ...extra } } })

  beforeEach(() => {
    db.exec('DELETE FROM unfollow_queue; DELETE FROM follow_activity; DELETE FROM keep_follows')
    unfollowCalls.length = 0
  })

  test('notes follows with no original post in 30 days; replies and reposts do not count', async () => {
    settings({ unfollow: 'test' })
    for (const d of ['did:plc:active', 'did:plc:replier', 'did:plc:reposter', 'did:plc:silent', 'did:plc:kept', 'did:plc:new']) follow('did:plc:me2', d)
    db.prepare(`UPDATE ever_followed SET at = ? WHERE account_did = 'did:plc:me2'`).run(now - 400 * DAY)
    db.prepare(`UPDATE ever_followed SET at = ? WHERE subject_did = 'did:plc:new'`).run(now - 5 * DAY) // followed recently: left alone
    feeds['did:plc:active'] = [post('did:plc:active', 3, { quote: true })]
    feeds['did:plc:replier'] = [post('did:plc:replier', 1, { reply: { parent: {} } }), post('did:plc:replier', 60)]
    feeds['did:plc:reposter'] = [{ ...post('did:plc:someone', 2), reason: { indexedAt: ago(2) } }, post('did:plc:reposter', 45)]
    feeds['did:plc:silent'] = []
    feeds['did:plc:kept'] = []
    feeds['did:plc:new'] = []
    circle.keepFollow('did:plc:kept', true)
    await pruneInactive('did:plc:me2')
    const would = logOf('did:plc:me2').filter((l) => l.action === 'would_unfollow').map((l) => l.did).sort()
    assert.deepEqual(would, ['did:plc:replier', 'did:plc:reposter', 'did:plc:silent'])
    assert.equal(unfollowCalls.length, 0)
  })

  test('on: unfollows at the queued time, unless they posted since', async () => {
    settings({ unfollow: 'on', unfollowsPerDay: 5 })
    circle.keepFollow('did:plc:kept', true)
    await pruneInactive('did:plc:me2')
    const queued = db.prepare(`SELECT did, due_ms FROM unfollow_queue ORDER BY did`).all() as any[]
    assert.deepEqual(queued.map((q) => q.did), ['did:plc:replier', 'did:plc:reposter', 'did:plc:silent'])
    feeds['did:plc:silent'] = [post('did:plc:silent', 0)] // posted before their turn came
    now = Math.max(...queued.map((q) => q.due_ms)) + 1
    await unfollowDue()
    assert.equal(unfollowCalls.length, 2)
    assert.ok(db.prepare(`SELECT 1 FROM follows WHERE account_did = 'did:plc:me2' AND subject_did = 'did:plc:silent'`).get())
    assert.ok(!db.prepare(`SELECT 1 FROM follows WHERE account_did = 'did:plc:me2' AND subject_did = 'did:plc:replier'`).get())
  })

  test('undo of an unfollow follows again from the same account and keeps them', async () => {
    const id = (db.prepare(`SELECT id FROM circle_log WHERE action = 'unfollowed' AND did = 'did:plc:replier'`).get() as any).id
    followCalls.length = 0
    await circle.undoLog(id)
    assert.deepEqual(followCalls, ['did:plc:me2>did:plc:replier'])
    assert.ok(db.prepare(`SELECT 1 FROM keep_follows WHERE did = 'did:plc:replier'`).get())
  })

  test('the page view shows candidates, the log and queued unfollows by name', () => {
    const v = circle.circleView('did:plc:me2')
    assert.ok(v.log.some((l: any) => l.action === 'unfollowed' && l.handle))
    assert.equal(v.settings.unfollow, 'on')
  })
})
