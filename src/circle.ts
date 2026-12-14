// Your circle: follow suggestions from each account's own activity and the people around it.
//   1. Your actions: every like, repost, reply and quote an account makes, read from its own records.
//   2. Its circle: the 60 people it engages with most (a like counts 1; a reply, repost or quote 3; older
//      actions fade with a 6-month half-life).
//   3. One hop out: who each circle member follows and who follows them, refreshed weekly.
//   4. Score: links from the circle (followed by a member counts most, a mutual follow more), scaled by how
//      much you engage with that member, discounted for size; plus a boost for people you already engage with.
// Then, once a day: people above the audition score are auditioned automatically, and people who stay above
// the follow score for 3 weekly refreshes can be followed for you (off, test or on).
// Each account is scored only from its own activity, a person is only ever suggested to one of your accounts,
// and automatic follows are spread out (random times, at most 2 a day, never two accounts on the same day),
// so the accounts' public follows don't line up.
import { AtpAgent } from '@atproto/api'
import { config } from './config.ts'
import { db, kvGet, kvSet, saveProfile } from './db.ts'
import { accounts, ownDids, type Account } from './accounts.ts'
import { refreshWanted } from './jetstream.ts'
import { backfillNewFollow } from './backfill.ts'

db.exec(`
  -- Likes, reposts, replies and quotes made by your own accounts (uri = the like/repost/post record)
  CREATE TABLE IF NOT EXISTS my_actions (
    uri TEXT PRIMARY KEY,
    account_did TEXT NOT NULL,
    subject_did TEXT NOT NULL,
    kind TEXT NOT NULL, -- like | repost | reply | quote
    at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS my_actions_account ON my_actions(account_did, subject_did);
  -- Who each circle member follows ('follows') and who follows them ('follower'), refreshed weekly
  CREATE TABLE IF NOT EXISTS circle_edges (
    seed_did TEXT NOT NULL,
    subject_did TEXT NOT NULL,
    rel TEXT NOT NULL,
    PRIMARY KEY (seed_did, subject_did, rel)
  );
  CREATE INDEX IF NOT EXISTS circle_edges_subject ON circle_edges(subject_did);
  CREATE TABLE IF NOT EXISTS circle_seeds_fetched (seed_did TEXT PRIMARY KEY, fetched_at INTEGER NOT NULL);
  -- Size, posting and bot signals for candidates
  CREATE TABLE IF NOT EXISTS circle_profiles (
    did TEXT PRIMARY KEY,
    followers INTEGER,
    posts INTEGER,
    last_post_ms INTEGER,
    automated INTEGER NOT NULL DEFAULT 0,
    gone INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL
  );
  -- The latest score per account and person, and how many weekly refreshes in a row it was at or above the follow score
  CREATE TABLE IF NOT EXISTS circle_scores (
    account_did TEXT NOT NULL,
    did TEXT NOT NULL,
    score REAL NOT NULL,
    reason TEXT NOT NULL, -- JSON: the signals behind the score
    streak INTEGER NOT NULL DEFAULT 0,
    streak_week TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_did, did)
  );
  -- Which of your accounts a person belongs to, set the first time they're auditioned for one; the others skip them for good
  CREATE TABLE IF NOT EXISTS circle_owner (did TEXT PRIMARY KEY, account_did TEXT NOT NULL, at INTEGER NOT NULL);
  -- Auditions started for an account (automatically or by hand from Your circle)
  CREATE TABLE IF NOT EXISTS circle_auditions (
    did TEXT PRIMARY KEY,
    account_did TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    auto INTEGER NOT NULL
  );
  -- Automatic follows waiting for their time
  CREATE TABLE IF NOT EXISTS circle_queue (did TEXT PRIMARY KEY, account_did TEXT NOT NULL, due_ms INTEGER NOT NULL);
  -- What was done for you: audition | ended | would_follow | followed | undone
  CREATE TABLE IF NOT EXISTS circle_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_did TEXT NOT NULL,
    did TEXT NOT NULL,
    action TEXT NOT NULL,
    at INTEGER NOT NULL,
    score REAL,
    reason TEXT
  );
  CREATE INDEX IF NOT EXISTS circle_log_did ON circle_log(account_did, did);
  -- Everyone each account has followed while Skydash was watching, so someone you unfollowed isn't followed again
  -- at: when Skydash first saw the follow (0 for follows older than this feature)
  CREATE TABLE IF NOT EXISTS ever_followed (
    account_did TEXT NOT NULL,
    subject_did TEXT NOT NULL,
    at INTEGER NOT NULL DEFAULT (CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    PRIMARY KEY (account_did, subject_did)
  );
  INSERT OR IGNORE INTO ever_followed (account_did, subject_did, at) SELECT account_did, subject_did, 0 FROM follows;
  CREATE TRIGGER IF NOT EXISTS follows_ever AFTER INSERT ON follows BEGIN
    INSERT OR IGNORE INTO ever_followed (account_did, subject_did) VALUES (NEW.account_did, NEW.subject_did);
  END;
  -- Inactive follows: when each followed account last made an original post (not a reply or repost; quotes count)
  CREATE TABLE IF NOT EXISTS follow_activity (did TEXT PRIMARY KEY, last_original_ms INTEGER, checked_at INTEGER NOT NULL);
  -- Accounts you never want unfollowed automatically
  CREATE TABLE IF NOT EXISTS keep_follows (did TEXT PRIMARY KEY, at INTEGER NOT NULL);
  -- Automatic unfollows waiting for their time
  CREATE TABLE IF NOT EXISTS unfollow_queue (
    account_did TEXT NOT NULL,
    did TEXT NOT NULL,
    due_ms INTEGER NOT NULL,
    PRIMARY KEY (account_did, did)
  );
`)

const DAY = 86_400_000
const HALF_LIFE_DAYS = 180
const CIRCLE_SIZE = 60
const SEED_FOLLOWS = 500 // who a circle member follows, up to this many
const SEED_FOLLOWERS = 300 // their newest followers
const QUIET_DAYS = 90 // people who haven't posted in this long aren't suggested
const ACTION_DAYS = 730 // own actions older than this aren't read
export const AUTOMATED = /(^|[^a-z])(bot|bots|rss|feed|feeds|do not follow|automated|autopost)([^a-z]|$)/i

// ---------- settings ----------

export type CircleSettings = {
  autoAudition: boolean
  follow: 'off' | 'test' | 'on'
  auditionScore: number
  followScore: number
  weeks: number // weekly refreshes in a row at or above followScore
  needEngagement: boolean // you liked or replied to them at least once while auditioning
  auditionsPerDay: number
  followsPerDay: number
  endAfterDays: number // an automatic audition whose score dropped ends after this long
  unfollow: 'off' | 'test' | 'on' // unfollow people with no original post in quietDays
  quietDays: number
  unfollowsPerDay: number
}
const DEFAULTS: CircleSettings = {
  autoAudition: true,
  follow: 'test',
  auditionScore: 20,
  followScore: 25,
  weeks: 3,
  needEngagement: true,
  auditionsPerDay: 5,
  followsPerDay: 2,
  endAfterDays: 30,
  unfollow: 'test',
  quietDays: 30,
  unfollowsPerDay: 5,
}
export function circleSettings(): CircleSettings {
  try {
    return { ...DEFAULTS, ...JSON.parse(kvGet('circle_settings') ?? '{}') }
  } catch {
    return { ...DEFAULTS }
  }
}
export function saveCircleSettings(b: any): CircleSettings {
  const cur = circleSettings()
  const num = (v: any, lo: number, hi: number, d: number) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d)
  const next: CircleSettings = {
    autoAudition: b.autoAudition === undefined ? cur.autoAudition : !!b.autoAudition,
    follow: ['off', 'test', 'on'].includes(b.follow) ? b.follow : cur.follow,
    auditionScore: num(b.auditionScore ?? cur.auditionScore, 1, 1000, cur.auditionScore),
    followScore: num(b.followScore ?? cur.followScore, 1, 1000, cur.followScore),
    weeks: num(b.weeks ?? cur.weeks, 1, 12, cur.weeks),
    needEngagement: b.needEngagement === undefined ? cur.needEngagement : !!b.needEngagement,
    auditionsPerDay: num(b.auditionsPerDay ?? cur.auditionsPerDay, 0, 20, cur.auditionsPerDay),
    followsPerDay: num(b.followsPerDay ?? cur.followsPerDay, 0, 5, cur.followsPerDay),
    endAfterDays: num(b.endAfterDays ?? cur.endAfterDays, 7, 120, cur.endAfterDays),
    unfollow: ['off', 'test', 'on'].includes(b.unfollow) ? b.unfollow : cur.unfollow,
    quietDays: num(b.quietDays ?? cur.quietDays, 14, 365, cur.quietDays),
    unfollowsPerDay: num(b.unfollowsPerDay ?? cur.unfollowsPerDay, 0, 20, cur.unfollowsPerDay),
  }
  if (next.unfollow !== 'on') db.prepare('DELETE FROM unfollow_queue').run()
  if (next.follow !== 'on') db.prepare('DELETE FROM circle_queue').run()
  kvSet('circle_settings', JSON.stringify(next))
  // Switching follows on: people already waiting in test mode are queued at the next daily run
  return next
}

// The network, replaceable in tests
export const circleNet = {
  public: new AtpAgent({ service: config.publicAppView }) as any,
  now: () => Date.now(),
  random: () => Math.random(),
}
let nextSlot = 0
async function throttle(perSecond = 4) {
  if (circleNet.public.__test) return
  const now = Date.now()
  const wait = Math.max(0, nextSlot - now)
  nextSlot = Math.max(now, nextSlot) + 1000 / perSecond
  if (wait) await new Promise((r) => setTimeout(r, wait))
}

// ---------- 1. your actions ----------

const didOf = (uri: string | undefined) => (uri?.startsWith('at://') ? uri.split('/')[2] : undefined)

// Reads an account's newest likes, reposts and posts until it reaches ones already stored (or ACTION_DAYS back)
export async function syncMyActions(a: Account) {
  if (!a.did) return 0
  const insert = db.prepare('INSERT OR IGNORE INTO my_actions (uri, account_did, subject_did, kind, at_ms) VALUES (?, ?, ?, ?, ?)')
  const known = db.prepare('SELECT 1 FROM my_actions WHERE uri = ?')
  const oldest = circleNet.now() - ACTION_DAYS * DAY
  let added = 0
  for (const collection of ['app.bsky.feed.like', 'app.bsky.feed.repost', 'app.bsky.feed.post']) {
    let cursor: string | undefined
    for (let page = 0; page < 40; page++) {
      const res = await a.agent.com.atproto.repo.listRecords({ repo: a.did, collection, limit: 100, cursor })
      const records = res.data.records ?? []
      let seen = 0
      for (const r of records as any[]) {
        const v = r.value ?? {}
        const at = Date.parse(v.createdAt) || 0
        if (known.get(r.uri) || at < oldest) {
          seen++
          continue
        }
        const rows: [string, string][] = []
        if (collection === 'app.bsky.feed.like') rows.push(['like', didOf(v.subject?.uri)!])
        else if (collection === 'app.bsky.feed.repost') rows.push(['repost', didOf(v.subject?.uri)!])
        else {
          if (v.reply?.parent?.uri) rows.push(['reply', didOf(v.reply.parent.uri)!])
          const q = v.embed?.record?.uri ?? v.embed?.record?.record?.uri
          if (q?.includes('/app.bsky.feed.post/')) rows.push(['quote', didOf(q)!])
          if (!rows.length) rows.push(['post', a.did])
        }
        // One row per record (a reply that quotes counts as a reply), so the uri stays the key
        const [kind, subject] = rows[0]
        if (subject) {
          insert.run(r.uri, a.did, subject, kind, at)
          added++
        }
      }
      cursor = res.data.cursor
      if (!cursor || !records.length || seen === records.length) break
    }
  }
  return added
}

// ---------- 2. the circle ----------

type Seed = { did: string; weight: number; like: number; repost: number; reply: number; quote: number; lastMs: number }

export function circleOf(accountDid: string): Seed[] {
  const own = new Set(ownDids())
  const now = circleNet.now()
  const rows = db
    .prepare(`SELECT subject_did, kind, at_ms FROM my_actions WHERE account_did = ? AND kind != 'post'`)
    .all(accountDid) as { subject_did: string; kind: string; at_ms: number }[]
  const by = new Map<string, Seed>()
  for (const r of rows) {
    if (own.has(r.subject_did)) continue // your accounts never feed each other's suggestions
    let s = by.get(r.subject_did)
    if (!s) by.set(r.subject_did, (s = { did: r.subject_did, weight: 0, like: 0, repost: 0, reply: 0, quote: 0, lastMs: 0 }))
    ;(s as any)[r.kind]++
    const fade = Math.pow(0.5, Math.max(0, now - r.at_ms) / DAY / HALF_LIFE_DAYS)
    s.weight += (r.kind === 'like' ? 1 : 3) * fade
    s.lastMs = Math.max(s.lastMs, r.at_ms)
  }
  return [...by.values()].sort((a, b) => b.weight - a.weight)
}

async function fetchAll(method: (p: any) => Promise<any>, actor: string, key: string, max: number): Promise<string[]> {
  const out: string[] = []
  let cursor: string | undefined
  while (out.length < max) {
    await throttle()
    const res = await method({ actor, limit: 100, cursor })
    const list = res.data[key] ?? []
    for (const p of list) {
      out.push(p.did)
      if (p.handle) saveProfile(p)
    }
    cursor = res.data.cursor
    if (!cursor || !list.length) break
  }
  return out
}

// Who a circle member follows and who follows them; skipped when read in the last week
export async function refreshSeed(seed: string, force = false) {
  const row = db.prepare('SELECT fetched_at FROM circle_seeds_fetched WHERE seed_did = ?').get(seed) as { fetched_at: number } | undefined
  if (!force && row && circleNet.now() - row.fetched_at < 7 * DAY) return false
  const g = circleNet.public.app.bsky.graph
  let follows: string[] = []
  let followers: string[] = []
  try {
    follows = await fetchAll((p) => g.getFollows(p), seed, 'follows', SEED_FOLLOWS)
  } catch {}
  try {
    followers = await fetchAll((p) => g.getFollowers(p), seed, 'followers', SEED_FOLLOWERS)
  } catch {}
  const insert = db.prepare('INSERT OR IGNORE INTO circle_edges (seed_did, subject_did, rel) VALUES (?, ?, ?)')
  db.exec('BEGIN')
  db.prepare('DELETE FROM circle_edges WHERE seed_did = ?').run(seed)
  for (const d of follows) insert.run(seed, d, 'follows')
  for (const d of followers) insert.run(seed, d, 'follower')
  db.prepare('INSERT OR REPLACE INTO circle_seeds_fetched (seed_did, fetched_at) VALUES (?, ?)').run(seed, circleNet.now())
  db.exec('COMMIT')
  return true
}

// ---------- 3. scoring ----------

export type Reason = {
  like: number
  repost: number
  reply: number
  quote: number
  followedBy: string[] // circle members who follow them, most engaged first
  follows: string[] // circle members they follow
  links: number // distinct circle members connected to them
}

// Everyone this account shouldn't be offered: followed by any of your accounts, unfollowed before by any of them,
// marked Not interested, one of your accounts, or already belonging to another of your accounts
function excluded(accountDid: string) {
  const own = new Set(ownDids())
  const set = new Set<string>(own)
  for (const r of db.prepare('SELECT subject_did FROM ever_followed UNION SELECT subject_did FROM follows').all() as { subject_did: string }[])
    set.add(r.subject_did)
  for (const r of db.prepare('SELECT did FROM discover_dismissed').all() as { did: string }[]) set.add(r.did)
  for (const r of db.prepare('SELECT did FROM circle_owner WHERE account_did != ?').all(accountDid) as { did: string }[]) set.add(r.did)
  return set
}

export function scoreAccount(accountDid: string) {
  const circle = circleOf(accountDid).slice(0, CIRCLE_SIZE)
  const seedW = new Map(circle.map((s) => [s.did, Math.sqrt(s.weight)]))
  const skip = excluded(accountDid)
  const c = new Map<string, { hop: number; links: Set<string>; followedBy: string[]; follows: string[] }>()
  if (circle.length) {
    const edges = db
      .prepare(`SELECT seed_did, subject_did, rel FROM circle_edges WHERE seed_did IN (${circle.map(() => '?').join(',')})`)
      .all(...circle.map((s) => s.did)) as { seed_did: string; subject_did: string; rel: string }[]
    const pairs = new Map<string, { a: boolean; b: boolean }>() // a: seed follows them, b: they follow seed
    for (const e of edges) {
      if (e.subject_did === e.seed_did) continue
      const k = `${e.seed_did} ${e.subject_did}`
      const p = pairs.get(k) ?? { a: false, b: false }
      if (e.rel === 'follows') p.a = true
      else p.b = true
      pairs.set(k, p)
    }
    for (const [k, p] of pairs) {
      const [seed, did] = k.split(' ')
      if (skip.has(did)) continue
      let x = c.get(did)
      if (!x) c.set(did, (x = { hop: 0, links: new Set(), followedBy: [], follows: [] }))
      x.hop += seedW.get(seed)! * ((p.a ? 1 : 0) + (p.b ? 0.4 : 0) + (p.a && p.b ? 0.6 : 0))
      x.links.add(seed)
      if (p.a) x.followedBy.push(seed)
      if (p.b) x.follows.push(seed)
    }
  }
  // People you already engage with directly (in the circle or not)
  const direct = new Map(circleOf(accountDid).map((s) => [s.did, s]))
  const order = new Map(circle.map((s, i) => [s.did, i]))
  const byEngagement = (a: string, b: string) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9)
  const profiles = db.prepare('SELECT followers, last_post_ms, automated, gone FROM circle_profiles WHERE did = ?')
  const now = circleNet.now()
  const out: { did: string; score: number; reason: Reason; needsProfile: boolean }[] = []
  for (const did of new Set([...c.keys(), ...[...direct.keys()].filter((d) => !skip.has(d))])) {
    const x = c.get(did)
    const d = direct.get(did)
    if ((x?.links.size ?? 0) < 3 && !d) continue
    const p = profiles.get(did) as { followers: number | null; last_post_ms: number | null; automated: number; gone: number } | undefined
    if (p && (p.automated || p.gone)) continue
    if (p?.last_post_ms && now - p.last_post_ms > QUIET_DAYS * DAY) continue
    const followers = p?.followers ?? 0
    const fade = d ? Math.pow(0.5, Math.max(0, now - d.lastMs) / DAY / HALF_LIFE_DAYS) : 0
    const directW = d ? d.weight : 0
    const score = (x?.hop ?? 0) / Math.pow(Math.log10(followers + 10), 0.6) + 2.5 * directW
    void fade
    out.push({
      did,
      score: Math.round(score * 10) / 10,
      needsProfile: !p,
      reason: {
        like: d?.like ?? 0,
        repost: d?.repost ?? 0,
        reply: d?.reply ?? 0,
        quote: d?.quote ?? 0,
        followedBy: (x?.followedBy ?? []).sort(byEngagement),
        follows: (x?.follows ?? []).sort(byEngagement),
        links: x?.links.size ?? 0,
      },
    })
  }
  return out.sort((a, b) => b.score - a.score)
}

// Size and activity for candidates that need it: followers (for the size discount), last post (quiet accounts
// drop out) and whether they say they're a bot
export async function fillProfiles(dids: string[]) {
  const now = circleNet.now()
  const stale = dids.filter((d) => {
    const r = db.prepare('SELECT fetched_at FROM circle_profiles WHERE did = ?').get(d) as { fetched_at: number } | undefined
    return !r || now - r.fetched_at > 7 * DAY
  })
  const save = db.prepare(
    `INSERT OR REPLACE INTO circle_profiles (did, followers, posts, last_post_ms, automated, gone, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  for (let i = 0; i < stale.length; i += 25) {
    const batch = stale.slice(i, i + 25)
    let profiles: any[] = []
    try {
      await throttle()
      profiles = (await circleNet.public.app.bsky.actor.getProfiles({ actors: batch })).data.profiles ?? []
    } catch {
      continue
    }
    const found = new Set(profiles.map((p) => p.did))
    for (const d of batch) if (!found.has(d)) save.run(d, null, null, null, 0, 1, now)
    for (const p of profiles) {
      saveProfile(p)
      const automated =
        AUTOMATED.test(`${p.handle} ${p.displayName ?? ''} ${p.description ?? ''}`) || (p.labels ?? []).some((l: any) => l.val === 'bot')
      let last: number | null = null
      try {
        await throttle()
        const feed = (await circleNet.public.app.bsky.feed.getAuthorFeed({ actor: p.did, limit: 5, filter: 'posts_with_replies' })).data.feed ?? []
        last = Math.max(0, ...feed.map((f: any) => Date.parse(f.reason?.indexedAt ?? f.post?.indexedAt) || 0)) || null
      } catch {}
      save.run(p.did, p.followersCount ?? 0, p.postsCount ?? 0, last, automated ? 1 : 0, (p.postsCount ?? 0) < 20 ? 1 : 0, now)
    }
  }
}

// ISO week, e.g. 2026-W51: streaks move at most once a week, after the weekly graph refresh
export function weekOf(ms: number) {
  const d = new Date(ms)
  const day = (d.getUTCDay() + 6) % 7
  d.setUTCDate(d.getUTCDate() - day + 3)
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4))
  const week = 1 + Math.round(((d.getTime() - firstThursday.getTime()) / DAY - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7)
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

// Stores this account's scores; once per week each person's streak goes up (at or above the follow score) or back to 0
export function saveScores(accountDid: string, scored: ReturnType<typeof scoreAccount>) {
  const s = circleSettings()
  const now = circleNet.now()
  const week = weekOf(now)
  const prev = new Map(
    (db.prepare('SELECT did, streak, streak_week FROM circle_scores WHERE account_did = ?').all(accountDid) as {
      did: string
      streak: number
      streak_week: string | null
    }[]).map((r) => [r.did, r]),
  )
  const upsert = db.prepare(
    `INSERT OR REPLACE INTO circle_scores (account_did, did, score, reason, streak, streak_week, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  db.exec('BEGIN')
  db.prepare('DELETE FROM circle_scores WHERE account_did = ?').run(accountDid)
  for (const r of scored.slice(0, 500)) {
    const p = prev.get(r.did)
    let streak = p?.streak ?? 0
    let streakWeek = p?.streak_week ?? null
    if (streakWeek !== week) {
      streak = r.score >= s.followScore ? streak + 1 : 0
      streakWeek = week
    } else if (r.score < s.followScore) {
      // A drop within the week doesn't reset yet; it's judged at the next weekly step
    }
    upsert.run(accountDid, r.did, r.score, JSON.stringify(r.reason), streak, streakWeek, now)
  }
  db.exec('COMMIT')
}

// ---------- 4. the daily run ----------

function log(accountDid: string, did: string, action: string, score: number | null, reason: string | null) {
  db.prepare('INSERT INTO circle_log (account_did, did, action, at, score, reason) VALUES (?, ?, ?, ?, ?, ?)').run(
    accountDid,
    did,
    action,
    circleNet.now(),
    score,
    reason,
  )
}

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)

function countToday(accountDid: string, action: string) {
  const start = Date.parse(dayKey(circleNet.now()))
  return (db.prepare('SELECT COUNT(*) n FROM circle_log WHERE account_did = ? AND action = ? AND at >= ?').get(accountDid, action, start) as {
    n: number
  }).n
}

// Hours (UTC) this account is usually active, from its own actions; follows go out only then
export function activeHours(accountDid: string): number[] {
  const rows = db.prepare('SELECT at_ms FROM my_actions WHERE account_did = ? AND at_ms > ?').all(accountDid, circleNet.now() - 180 * DAY) as {
    at_ms: number
  }[]
  if (rows.length < 30) return [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2] // daytime in US time zones
  const n = Array(24).fill(0)
  for (const r of rows) n[new Date(r.at_ms).getUTCHours()]++
  const ranked = n.map((c, h) => [c, h]).sort((a, b) => b[0] - a[0])
  const hours: number[] = []
  let covered = 0
  for (const [c, h] of ranked) {
    if (covered >= rows.length * 0.7) break
    hours.push(h)
    covered += c
  }
  return hours.sort((a, b) => a - b)
}

// The first day from today that this account has room on (per kind) and no other account has an automatic
// follow or unfollow, at a random minute in one of its active hours
export function pickTime(accountDid: string, kind: 'follow' | 'unfollow' = 'follow'): number {
  const s = circleSettings()
  const perDay = kind === 'follow' ? s.followsPerDay : s.unfollowsPerDay
  const hours = activeHours(accountDid)
  const now = circleNet.now()
  const taken = db
    .prepare(
      `SELECT account_did, due_ms, 'follow' kind FROM circle_queue
       UNION ALL SELECT account_did, due_ms, 'unfollow' FROM unfollow_queue
       UNION ALL SELECT account_did, at, CASE action WHEN 'followed' THEN 'follow' ELSE 'unfollow' END FROM circle_log
         WHERE action IN ('followed', 'unfollowed') AND at > ?`,
    )
    .all(now - 2 * DAY) as { account_did: string; due_ms: number; kind: string }[]
  for (let i = 0; i < 120; i++) {
    const day = dayKey(now + i * DAY)
    const onDay = taken.filter((t) => dayKey(t.due_ms) === day)
    if (onDay.some((t) => t.account_did !== accountDid)) continue
    if (onDay.filter((t) => t.kind === kind).length >= perDay) continue
    const options = hours
      .map((h) => Date.parse(day) + h * 3_600_000)
      .filter((t) => t + 3_600_000 > now + 10 * 60_000) // at least 10 minutes from now
    if (!options.length) continue
    const hourStart = options[Math.floor(circleNet.random() * options.length)]
    return Math.max(now + 10 * 60_000, hourStart + Math.floor(circleNet.random() * 3_600_000))
  }
  return now + 120 * DAY
}

function engagedSince(accountDid: string, did: string, since: number) {
  return !!db.prepare(`SELECT 1 FROM my_actions WHERE account_did = ? AND subject_did = ? AND kind != 'post' AND at_ms > ?`).get(accountDid, did, since)
}

export const circleStatus = { running: false, lastRunMs: Number(kvGet('circle_ran') ?? 0), error: '' }

// One account's daily step after scoring: auditions, ending stale ones, and follows (test or real)
export function actForAccount(accountDid: string) {
  const s = circleSettings()
  const now = circleNet.now()
  const scores = db
    .prepare('SELECT did, score, reason, streak FROM circle_scores WHERE account_did = ? ORDER BY score DESC')
    .all(accountDid) as { did: string; score: number; reason: string; streak: number }[]
  const byDid = new Map(scores.map((r) => [r.did, r]))
  const followedAny = new Set((db.prepare('SELECT DISTINCT subject_did FROM follows').all() as { subject_did: string }[]).map((r) => r.subject_did))
  const dismissed = new Set((db.prepare('SELECT did FROM discover_dismissed').all() as { did: string }[]).map((r) => r.did))
  const auditioning = new Set((db.prepare('SELECT did FROM auditions').all() as { did: string }[]).map((r) => r.did))
  const owner = db.prepare('SELECT account_did FROM circle_owner WHERE did = ?')

  // Auditions: the highest scores first, a few a day
  if (s.autoAudition) {
    let room = s.auditionsPerDay - countToday(accountDid, 'audition')
    for (const r of scores) {
      if (room <= 0 || r.score < s.auditionScore) break
      if (auditioning.has(r.did) || followedAny.has(r.did) || dismissed.has(r.did)) continue
      const o = owner.get(r.did) as { account_did: string } | undefined
      if (o && o.account_did !== accountDid) continue
      // Someone who scores for several of your accounts goes to the one where they score highest
      const best = db.prepare('SELECT account_did FROM circle_scores WHERE did = ? ORDER BY score DESC LIMIT 1').get(r.did) as { account_did: string }
      if (best.account_did !== accountDid) continue
      startCircleAudition(accountDid, r.did, true, r.score, r.reason)
      auditioning.add(r.did)
      room--
    }
  }

  // Each audition of this account: end it, follow, or note it would have been followed
  const mine = db.prepare('SELECT did, started_at, auto FROM circle_auditions WHERE account_did = ?').all(accountDid) as {
    did: string
    started_at: number
    auto: number
  }[]
  for (const a of mine) {
    const r = byDid.get(a.did)
    if (followedAny.has(a.did) || dismissed.has(a.did)) continue
    if (!auditioning.has(a.did)) {
      // Dropped by hand in Discover
      db.prepare('DELETE FROM circle_auditions WHERE did = ?').run(a.did)
      continue
    }
    const qualifies = !!r && r.streak >= s.weeks && r.score >= s.followScore && (!s.needEngagement || engagedSince(accountDid, a.did, a.started_at))
    if (qualifies) {
      const already = db.prepare('SELECT 1 FROM circle_queue WHERE did = ?').get(a.did)
      if (s.follow === 'on' && !already) {
        db.prepare('INSERT INTO circle_queue (did, account_did, due_ms) VALUES (?, ?, ?)').run(a.did, accountDid, pickTime(accountDid, 'follow'))
      } else if (s.follow === 'test' && !db.prepare(`SELECT 1 FROM circle_log WHERE did = ? AND action = 'would_follow'`).get(a.did)) {
        log(accountDid, a.did, 'would_follow', r!.score, r!.reason)
      }
      continue
    }
    if (a.auto && now - a.started_at > s.endAfterDays * DAY && (!r || r.score < s.followScore)) {
      db.prepare('DELETE FROM auditions WHERE did = ?').run(a.did)
      db.prepare('DELETE FROM circle_auditions WHERE did = ?').run(a.did)
      db.prepare('DELETE FROM circle_queue WHERE did = ?').run(a.did)
      log(accountDid, a.did, 'ended', r?.score ?? null, r?.reason ?? null)
      refreshWanted()
    }
  }
}

export function startCircleAudition(accountDid: string, did: string, auto: boolean, score: number | null = null, reason: string | null = null) {
  const now = circleNet.now()
  db.prepare('INSERT OR IGNORE INTO auditions (did, started_at) VALUES (?, ?)').run(did, now)
  db.prepare('INSERT OR REPLACE INTO circle_auditions (did, account_did, started_at, auto) VALUES (?, ?, ?, ?)').run(did, accountDid, now, auto ? 1 : 0)
  db.prepare('INSERT OR IGNORE INTO circle_owner (did, account_did, at) VALUES (?, ?, ?)').run(did, accountDid, now)
  if (auto) log(accountDid, did, 'audition', score, reason)
  backfillNewFollow(did)
  refreshWanted()
}

// Follows whose time has come; each is checked again first
export async function followDue() {
  const s = circleSettings()
  const now = circleNet.now()
  const due = db.prepare('SELECT did, account_did FROM circle_queue WHERE due_ms <= ?').all(now) as { did: string; account_did: string }[]
  for (const q of due) {
    db.prepare('DELETE FROM circle_queue WHERE did = ?').run(q.did)
    if (s.follow !== 'on') continue
    const a = accounts.find((x) => x.did === q.account_did && x.ok)
    if (!a) continue
    const blocked =
      db.prepare('SELECT 1 FROM follows WHERE subject_did = ?').get(q.did) ||
      db.prepare('SELECT 1 FROM ever_followed WHERE subject_did = ?').get(q.did) ||
      db.prepare('SELECT 1 FROM discover_dismissed WHERE did = ?').get(q.did) ||
      !db.prepare('SELECT 1 FROM circle_auditions WHERE did = ? AND account_did = ?').get(q.did, q.account_did)
    if (blocked) continue
    try {
      const res = await a.agent.follow(q.did)
      db.prepare('INSERT OR REPLACE INTO follows (account_did, subject_did, follow_uri) VALUES (?, ?, ?)').run(a.did!, q.did, res.uri)
      const r = db.prepare('SELECT score, reason FROM circle_scores WHERE account_did = ? AND did = ?').get(a.did!, q.did) as
        | { score: number; reason: string }
        | undefined
      log(a.did!, q.did, 'followed', r?.score ?? null, r?.reason ?? null)
      db.prepare('DELETE FROM auditions WHERE did = ?').run(q.did)
      db.prepare('DELETE FROM circle_auditions WHERE did = ?').run(q.did)
      refreshWanted()
    } catch (err: any) {
      circleStatus.error = `Couldn't follow for you: ${err.message}`
    }
  }
}

// Undo from the log. For a follow or audition: unfollow if followed, stop auditioning, never suggest them again.
// For an unfollow: follow them again from the same account and never unfollow them automatically.
export async function undoLog(id: number) {
  const entry = db.prepare('SELECT account_did, did, action FROM circle_log WHERE id = ?').get(id) as
    | { account_did: string; did: string; action: string }
    | undefined
  if (!entry) throw Object.assign(new Error('Not in the log'), { status: 404 })
  const { account_did: accountDid, did } = entry
  const a = accounts.find((x) => x.did === accountDid && x.ok)
  if (entry.action === 'unfollowed' || entry.action === 'would_unfollow') {
    if (entry.action === 'unfollowed') {
      if (!a) throw Object.assign(new Error('That account is not signed in'), { status: 503 })
      if (!db.prepare('SELECT 1 FROM follows WHERE account_did = ? AND subject_did = ?').get(accountDid, did)) {
        const res = await a.agent.follow(did)
        db.prepare('INSERT OR REPLACE INTO follows (account_did, subject_did, follow_uri) VALUES (?, ?, ?)').run(accountDid, did, res.uri)
      }
    }
    keepFollow(did, true)
    log(accountDid, did, 'kept', null, null)
    refreshWanted()
    return { refollowed: entry.action === 'unfollowed' }
  }
  const row = db.prepare('SELECT follow_uri FROM follows WHERE account_did = ? AND subject_did = ?').get(accountDid, did) as
    | { follow_uri: string | null }
    | undefined
  if (a && row?.follow_uri) {
    await a.agent.deleteFollow(row.follow_uri)
    db.prepare('DELETE FROM follows WHERE account_did = ? AND subject_did = ?').run(accountDid, did)
  }
  db.prepare('DELETE FROM auditions WHERE did = ?').run(did)
  db.prepare('DELETE FROM circle_auditions WHERE did = ?').run(did)
  db.prepare('DELETE FROM circle_queue WHERE did = ?').run(did)
  db.prepare('INSERT OR REPLACE INTO discover_dismissed (did, at) VALUES (?, ?)').run(did, circleNet.now())
  log(accountDid, did, 'undone', null, null)
  refreshWanted()
  return { unfollowed: !!row?.follow_uri }
}

// ---------- inactive follows ----------

export function keepFollow(did: string, keep: boolean) {
  if (keep) {
    db.prepare('INSERT OR REPLACE INTO keep_follows (did, at) VALUES (?, ?)').run(did, circleNet.now())
    db.prepare('DELETE FROM unfollow_queue WHERE did = ?').run(did)
  } else db.prepare('DELETE FROM keep_follows WHERE did = ?').run(did)
}

// When someone last made an original post: a post that isn't a reply (quotes count; reposts don't).
// Posts Skydash collected answer it when recent enough; otherwise their profile feed is read (cached a day).
export async function lastOriginalPost(did: string, quietDays: number, fresh = false): Promise<number | null> {
  const now = circleNet.now()
  const local = (db.prepare('SELECT MAX(sort_at) m FROM posts WHERE author_did = ? AND reply_parent IS NULL').get(did) as { m: number | null }).m
  if (local && now - local < quietDays * DAY) return local
  const cached = db.prepare('SELECT last_original_ms, checked_at FROM follow_activity WHERE did = ?').get(did) as
    | { last_original_ms: number | null; checked_at: number }
    | undefined
  if (!fresh && cached && now - cached.checked_at < DAY) return Math.max(cached.last_original_ms ?? 0, local ?? 0) || null
  let last: number | null = null
  let cursor: string | undefined
  for (let page = 0; page < 3; page++) {
    await throttle()
    const res = await circleNet.public.app.bsky.feed.getAuthorFeed({ actor: did, limit: 50, filter: 'posts_no_replies', cursor })
    const feed = (res.data.feed ?? []) as any[]
    let oldest = Infinity
    for (const f of feed) {
      const at = Math.min(Date.parse(f.post?.record?.createdAt) || Infinity, Date.parse(f.post?.indexedAt) || Infinity)
      oldest = Math.min(oldest, Date.parse(f.reason?.indexedAt) || at)
      if (f.reason || f.post?.author?.did !== did || f.post?.record?.reply) continue
      if (Number.isFinite(at)) last = Math.max(last ?? 0, at)
    }
    cursor = res.data.cursor
    // Stop once an original post turns up, or the feed goes back past the window
    if (last || !cursor || !feed.length || now - oldest > quietDays * DAY) break
  }
  last = Math.max(last ?? 0, local ?? 0) || null
  db.prepare('INSERT OR REPLACE INTO follow_activity (did, last_original_ms, checked_at) VALUES (?, ?, ?)').run(did, last, now)
  return last
}

// One account's follows with no original post in quietDays: noted (test) or queued (on). Follows Skydash first saw
// less than quietDays ago, your own accounts and Keep accounts are left alone.
export async function pruneInactive(accountDid: string) {
  const s = circleSettings()
  if (s.unfollow === 'off') return 0
  const now = circleNet.now()
  const own = new Set(ownDids())
  const rows = db
    .prepare(
      `SELECT f.subject_did did, e.at FROM follows f LEFT JOIN ever_followed e ON e.account_did = f.account_did AND e.subject_did = f.subject_did
       WHERE f.account_did = ? AND f.subject_did NOT IN (SELECT did FROM keep_follows)
         AND f.subject_did NOT IN (SELECT did FROM unfollow_queue WHERE account_did = ?)`,
    )
    .all(accountDid, accountDid) as { did: string; at: number | null }[]
  let n = 0
  for (const r of rows) {
    if (own.has(r.did) || (r.at && now - r.at < s.quietDays * DAY)) continue
    let last: number | null
    try {
      last = await lastOriginalPost(r.did, s.quietDays)
    } catch {
      continue // couldn't read their feed; try again tomorrow
    }
    if (last && now - last < s.quietDays * DAY) continue
    const reason = JSON.stringify({ lastOriginalMs: last })
    if (s.unfollow === 'on') {
      db.prepare('INSERT OR IGNORE INTO unfollow_queue (account_did, did, due_ms) VALUES (?, ?, ?)').run(accountDid, r.did, pickTime(accountDid, 'unfollow'))
    } else if (
      !db.prepare(`SELECT 1 FROM circle_log WHERE account_did = ? AND did = ? AND action = 'would_unfollow' AND at > ?`).get(accountDid, r.did, now - 30 * DAY)
    ) {
      log(accountDid, r.did, 'would_unfollow', null, reason)
    }
    n++
  }
  return n
}

// Unfollows whose time has come; each is checked again first with a fresh read of their feed
export async function unfollowDue() {
  const s = circleSettings()
  const now = circleNet.now()
  const due = db.prepare('SELECT account_did, did FROM unfollow_queue WHERE due_ms <= ?').all(now) as { account_did: string; did: string }[]
  for (const q of due) {
    db.prepare('DELETE FROM unfollow_queue WHERE account_did = ? AND did = ?').run(q.account_did, q.did)
    if (s.unfollow !== 'on' || db.prepare('SELECT 1 FROM keep_follows WHERE did = ?').get(q.did)) continue
    const a = accounts.find((x) => x.did === q.account_did && x.ok)
    const row = db.prepare('SELECT follow_uri FROM follows WHERE account_did = ? AND subject_did = ?').get(q.account_did, q.did) as
      | { follow_uri: string | null }
      | undefined
    if (!a || !row) continue
    try {
      const last = await lastOriginalPost(q.did, s.quietDays, true)
      if (last && now - last < s.quietDays * DAY) continue // they posted since
      let uri = row.follow_uri
      if (!uri) uri = (await a.agent.getProfile({ actor: q.did })).data.viewer?.following ?? null
      if (uri) await a.agent.deleteFollow(uri)
      db.prepare('DELETE FROM follows WHERE account_did = ? AND subject_did = ?').run(q.account_did, q.did)
      log(q.account_did, q.did, 'unfollowed', null, JSON.stringify({ lastOriginalMs: last }))
      refreshWanted()
    } catch (err: any) {
      circleStatus.error = `Couldn't unfollow for you: ${err.message}`
    }
  }
}

// The whole daily run for every signed-in account
export async function runCircle() {
  if (circleStatus.running) return
  circleStatus.running = true
  circleStatus.error = ''
  try {
    const signed = accounts.filter((a) => a.ok && a.did)
    for (const a of signed) {
      try {
        await syncMyActions(a)
      } catch (err: any) {
        circleStatus.error = `Couldn't read @${a.handle}'s likes and posts: ${err.message}`
      }
      for (const seed of circleOf(a.did!).slice(0, CIRCLE_SIZE)) await refreshSeed(seed.did)
      // Size and activity for the likely candidates, then the final scores
      const first = scoreAccount(a.did!)
      await fillProfiles(first.slice(0, 150).map((r) => r.did))
    }
    // Score every account before acting, so each person goes to the account where they score highest
    for (const a of signed) saveScores(a.did!, scoreAccount(a.did!))
    for (const a of signed) actForAccount(a.did!)
    for (const a of signed) {
      try {
        await pruneInactive(a.did!)
      } catch (err: any) {
        circleStatus.error = `Couldn't check @${a.handle}'s follows for activity: ${err.message}`
      }
    }
    circleStatus.lastRunMs = circleNet.now()
    kvSet('circle_ran', String(circleStatus.lastRunMs))
  } finally {
    circleStatus.running = false
  }
}

export function startCircle() {
  // First run 10 minutes after startup (sign-in, follow sync and Discover go first), then daily; due follows every 5 minutes
  setTimeout(() => runCircle().catch((e) => (circleStatus.error = e.message)), 10 * 60_000)
  setInterval(() => {
    if (Date.now() - circleStatus.lastRunMs > DAY - 30 * 60_000) runCircle().catch((e) => (circleStatus.error = e.message))
  }, 60 * 60_000)
  setInterval(() => {
    followDue().catch(() => {})
    unfollowDue().catch(() => {})
  }, 5 * 60_000)
}

// ---------- what the page shows ----------

// Which of your accounts (slot) each audition from Your circle is for
export function auditionOwners() {
  const slotOf = new Map(accounts.filter((a) => a.did).map((a) => [a.did!, a.slot]))
  return new Map(
    (db.prepare('SELECT did, account_did FROM circle_auditions').all() as { did: string; account_did: string }[]).map((r) => [
      r.did,
      slotOf.get(r.account_did) ?? null,
    ]),
  )
}

function names(dids: string[]) {
  if (!dids.length) return new Map<string, any>()
  return new Map(
    (db.prepare(`SELECT did, handle, display_name, avatar FROM profiles WHERE did IN (${dids.map(() => '?').join(',')})`).all(...dids) as any[]).map((p) => [
      p.did,
      p,
    ]),
  )
}

export function circleView(accountDid: string) {
  const s = circleSettings()
  const scores = db
    .prepare('SELECT did, score, reason, streak FROM circle_scores WHERE account_did = ? ORDER BY score DESC LIMIT 100')
    .all(accountDid) as { did: string; score: number; reason: string; streak: number }[]
  const auditioning = new Map(
    (db.prepare('SELECT did, account_did, auto, started_at FROM circle_auditions').all() as any[]).map((r) => [r.did, r]),
  )
  const queued = new Map((db.prepare('SELECT did, due_ms FROM circle_queue WHERE account_did = ?').all(accountDid) as any[]).map((r) => [r.did, r.due_ms]))
  const logRows = db
    .prepare(`SELECT id, did, action, at, score, reason FROM circle_log WHERE account_did = ? ORDER BY at DESC, id DESC LIMIT 100`)
    .all(accountDid) as any[]
  const dismissed = new Set((db.prepare('SELECT did FROM discover_dismissed').all() as { did: string }[]).map((r) => r.did))
  const followedAny = new Set((db.prepare('SELECT DISTINCT subject_did FROM follows').all() as { subject_did: string }[]).map((r) => r.subject_did))
  const reasonDids = new Set<string>()
  const parsed = (j: string | null) => {
    try {
      const r = JSON.parse(j ?? 'null')
      if (r?.followedBy) for (const d of [...r.followedBy.slice(0, 3), ...r.follows.slice(0, 3)]) reasonDids.add(d)
      return r
    } catch {
      return null
    }
  }
  const candidates = scores
    .filter((r) => !dismissed.has(r.did) && !followedAny.has(r.did))
    .map((r) => {
      const a = auditioning.get(r.did)
      return {
        did: r.did,
        score: r.score,
        streak: r.streak,
        reason: parsed(r.reason),
        auditioning: a ? { auto: !!a.auto, startedAt: a.started_at, mine: a.account_did === accountDid } : null,
        followAt: queued.get(r.did) ?? null,
      }
    })
  const log = logRows.map((r) => ({ ...r, reason: parsed(r.reason), following: followedAny.has(r.did), dismissed: dismissed.has(r.did) }))
  const unfollowing = db.prepare('SELECT did, due_ms FROM unfollow_queue WHERE account_did = ? ORDER BY due_ms').all(accountDid) as {
    did: string
    due_ms: number
  }[]
  const kept = (db.prepare('SELECT did FROM keep_follows ORDER BY at DESC').all() as { did: string }[]).map((r) => r.did)
  const people = names([...new Set([...candidates.map((c) => c.did), ...log.map((l) => l.did), ...reasonDids, ...unfollowing.map((u) => u.did), ...kept])])
  const who = (d: string) => {
    const p = people.get(d)
    return { did: d, handle: p?.handle ?? d, displayName: p?.display_name ?? null, avatar: p?.avatar ?? null }
  }
  const withNames = (r: any) => r?.followedBy && { ...r, followedBy: r.followedBy.slice(0, 3).map((d: string) => who(d).handle), follows: r.follows.slice(0, 3).map((d: string) => who(d).handle) }
  return {
    settings: s,
    running: circleStatus.running,
    lastRunMs: circleStatus.lastRunMs,
    error: circleStatus.error,
    circleSize: Math.min(CIRCLE_SIZE, circleOf(accountDid).length),
    actions: (db.prepare('SELECT COUNT(*) n FROM my_actions WHERE account_did = ?').get(accountDid) as { n: number }).n,
    candidates: candidates.map((c) => ({ ...who(c.did), ...c, reason: withNames(c.reason) })),
    log: log.map((l) => ({ ...who(l.did), ...l, reason: l.action.includes('unfollow') ? l.reason : withNames(l.reason) })),
    unfollowing: unfollowing.map((u) => ({ ...who(u.did), dueMs: u.due_ms })),
    kept: kept.map(who),
  }
}
