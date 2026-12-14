// Posting: a mention whose handle doesn't resolve is posted as plain text instead of an empty DID,
// which Bluesky refuses ("Invalid DID (got "")"). A simulated account answers handle lookups; nothing reaches the network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'skydash-test-')), 'test.db')
const { richText } = await import('../src/api.ts')

const known: Record<string, string> = { 'friend.bsky.social': 'did:plc:friend' }
const agent = {
  com: { atproto: { identity: { resolveHandle: async ({ handle }: { handle: string }) => {
    if (!known[handle]) throw new Error('Unable to resolve handle')
    return { data: { did: known[handle] } }
  } } } },
}
const MENTION = 'app.bsky.richtext.facet#mention'

test('an unresolvable mention is left as plain text', async () => {
  const rt = await richText('Thanks @ashponders.bsk.social!', agent)
  assert.equal(rt.text, 'Thanks @ashponders.bsk.social!')
  assert.equal(rt.facets, undefined)
})

test('resolvable mentions, links and tags keep their facets', async () => {
  const rt = await richText('Hi @friend.bsky.social and @typo.bsk.social, see https://example.com #news', agent)
  const features = (rt.facets ?? []).flatMap((f) => f.features)
  const mentions = features.filter((x: any) => x.$type === MENTION)
  assert.deepEqual(mentions.map((x: any) => x.did), ['did:plc:friend'])
  assert.ok(features.some((x: any) => x.$type === 'app.bsky.richtext.facet#link'))
  assert.ok(features.some((x: any) => x.$type === 'app.bsky.richtext.facet#tag'))
  assert.ok(features.every((x: any) => x.$type !== MENTION || x.did))
})
