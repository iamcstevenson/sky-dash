// Near-duplicate posts: spam and aggregator accounts often post the same text and link card, each with its
// own link to a different site. The Keywords tab shows one of them and says how many others there were.

// A post is only matched when it has this much to compare: short posts with no link card ("lol", "Go Cats!")
// are often the same by chance
const MIN_TEXT = 25 // characters of words in the post
const MIN_TITLE = 15 // characters of words in its link card's title

// Lower case, no links, and only letters, digits and #, so punctuation, emoji and spacing don't count
function words(s: unknown): string {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\bhttps?:\/\/\S+/g, ' ')
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S*/g, ' ') // links Bluesky shortened, like site.com/p/…
    .replace(/[^\p{L}\p{N}#]+/gu, ' ')
    .trim()
}

// What near-duplicates have in common: the post's words plus its link card's title. Null when the post is
// too short to tell a copy from two people saying the same thing.
export function similarKey(recordJson: string | null): string | null {
  let r: any = {}
  try {
    r = JSON.parse(recordJson ?? '{}')
  } catch {}
  const text = words(r.text)
  const title = words((r.embed?.external ?? r.embed?.media?.external)?.title)
  return text.length >= MIN_TEXT || title.length >= MIN_TITLE ? `${text}|${title}` : null
}

type Similar = { dupKey?: string; similar?: string[] }

// Reads rows newest first and keeps the first of each set of near-duplicates, noting the authors of the
// rest on it. The function returned takes each row and returns the row to show, or null when it repeats one already kept.
export function similarFilter() {
  const seen = new Map<string, Similar>()
  return <T extends { author_did: string; record?: string | null }>(row: T): (T & Similar) | null => {
    const key = similarKey(row.record ?? null)
    if (!key) return row
    const first = seen.get(key)
    if (first) {
      first.similar!.push(row.author_did)
      return null
    }
    const kept = { ...row, dupKey: key, similar: [] as string[] }
    seen.set(key, kept)
    return kept
  }
}
