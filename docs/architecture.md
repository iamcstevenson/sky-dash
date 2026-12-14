# Architecture

## Overview

One Node.js process (`src/server.ts`) on a private server (Christian's, since November 2026) or on the user's own Mac (see [Hosting](#hosting-november-2026)). It signs in to both accounts, collects posts into a local SQLite database, and serves a plain HTML/JavaScript page. There's no build step: Node 23.6+ runs the TypeScript files directly, and the page is vanilla JavaScript.

```
Bluesky Jetstream (live) ──┐
Bluesky public AppView ────┤   collectors   ┌──> data/skydash.db (SQLite)
Each account's PDS ────────┘                │
                                            ▼
              Browser / Tailscale  <── dashboard :4747 (private)
              Bluesky app          <── feed server :4748 (public, optional)
              Hub iPhone app       <── Hub Agent on the Mac reads /api/sync/* and pushes to iCloud
```

## Components

| File | Job |
| --- | --- |
| `server.ts` | HTTP server, static files, host and cross-site checks, startup and timers. |
| `config.ts` | Settings from `.env`. |
| `db.ts` | SQLite schema and shared read/write helpers. |
| `accounts.ts` | Sign-in with app passwords, stored sessions, follow lists. |
| `jetstream.ts` | Live stream of posts, reposts and follows by followed accounts and your own. |
| `backfill.ts` | On startup, reads what was missed while off (14 days on first run). |
| `hydrate.ts` | Turns stored post URIs into full post views, with each account's like/repost state. |
| `api.ts` | All `/api/*` routes the page uses. |
| `videos.ts` | Videos tab. People I follow: stored posts with a video embed (`video_kind()` SQL function), searched locally. Everyone: `app.bsky.feed.searchPostsV2` with `hasVideo` (its lexicon is added at runtime, as the installed `@atproto/api` predates it; called through the signed-in agent with an `atproto-proxy` header to the AppView). That endpoint refuses `since` without a query, so the word-less view cuts off by time itself. Word cloud from Trending's `extract()`, name-like terms only, adult-labeled posts dropped; Everyone's is cached 5 minutes. |
| `search.ts` | The search box: people as you type (`app.bsky.actor.searchActorsTypeahead` as the acting account, blocked accounts dropped, Bluesky's verified state passed on) and post search (`searchPostsV2` from `videos.ts`, Top or Latest, all time, adult-labeled posts dropped), hydrated like any feed. |
| `keywords.ts`, `rules.ts`, `groups.ts` | Keyword search every 2 minutes (multi-word text quoted as a phrase), per-keyword context rules, keyword groups as saved sets. |
| `similar.ts` | Near-duplicate keyword matches: a key from a post's words and link card title, ignoring links, case and punctuation. |
| `follows.ts`, `notifications.ts` | Follow stats and follow-graph actions; interaction history from notifications. |
| `lists.ts` | Curated lists: list, create, rename, delete, copy, members, list feeds, and which of your lists each account is on (read from the accounts' own records). |
| `analyze.ts` | Another account's follows, or a group of up to 10 accounts' together, with 14-day stats read from the public AppView and kept 24 hours in `ext_analyses` / `ext_stats` / `ext_groups`. An account read by one analysis is reused by others within the day (decisions #23, #24). |
| `notifs.ts` | Notifications tab and Send via chat. |
| `trending.ts` | Topic extraction and rising/popular/shared scoring. |
| `discover.ts` | Suggestions and Audition. |
| `circle.ts` | Your circle: each account's own likes, reposts, replies and quotes (`com.atproto.repo.listRecords` on its PDS, daily), its 60 most-engaged accounts, their follows and newest followers from the public AppView (weekly, 4 requests a second), per-account scores, and the daily automation: auditions, follow streaks, queued follows and unfollows at random times in each account's active hours (a 5-minute timer runs the due ones). |
| `drafts.ts`, `video.ts` | Drafts (shared with Hub) and video upload. |
| `feedgen.ts` | Optional public custom-feed server. |
| `sync.ts`, `profileDetails.ts` | Read-only data for the Hub iPhone app. |
| `lang.ts` | English detection. |
| `public/` | The dashboard page: `index.html`, `app.js`, `style.css`. |


**Tests:** `npm test` runs `tests/*.test.ts` with Node's built-in test runner, on a throwaway database (`DB_PATH` in a temp folder) and a simulated signed-in account, so nothing reaches Bluesky. They cover `videos.ts` (word matching, #tag searches, the word cloud and both scopes of `videoPage`), near-duplicate keyword matches, the search box's people and post search, and Your circle (reading actions, scoring, ownership across accounts, test and live follows, spreading out, inactive unfollows, Undo and Keep) against a simulated public API.

## Data

Everything lives in `data/skydash.db` (ignored by git). Main tables:

- `posts`, `reposts`: raw records from follows and keyword matches, kept about 15 days.
- `follows`, `profiles`, `profile_details`, `author_activity`, `interactions`: follow stats.
- `keywords`, `keyword_hits`, `keyword_groups`, `keyword_group_members`, `keyword_authors`, `group_authors`: keywords and rules.
- `auditions`, `discover_dismissed`, `expert_follows`: Discover.
- `my_actions`, `circle_edges`, `circle_seeds_fetched`, `circle_profiles`, `circle_scores`, `circle_owner`, `circle_auditions`, `circle_queue`, `circle_log`: Your circle. `ever_followed` (filled by a trigger on `follows`, with when it was first seen), `follow_activity`, `keep_follows` and `unfollow_queue`: inactive unfollows.
- `ext_analyses`, `ext_stats`, `ext_groups`: other accounts' follows (single or grouped) and their 14-day stats, kept 24 hours.
- `drafts`: drafts; their media files live in `data/drafts/<id>/`.
- `sessions`, `kv`: sign-in sessions, stream cursor and other state.

## Outside services and risks

| Service | Used for | Risk |
| --- | --- | --- |
| Jetstream (`jetstream*.bsky.network`) | Live posts from up to 10,000 followed accounts. | Free and unofficial in SLA terms; may change or go down. The collector rotates between 4 hosts and resumes from a saved cursor. |
| Public AppView (`public.api.bsky.app`) | Backfill, profiles. | Rate limit of about 3,000 requests per 5 minutes per IP; backfill is throttled to 8 per second. |
| Each account's PDS | Sign-in, posting, likes, notifications, search, video tokens. | Login limits per day, so sessions are stored and reused. |
| Bluesky video service | Video uploads. | Daily upload limits and email verification per account. |
| Tailscale (optional) | Private phone access; Funnel for the public feed. | Third-party account needed. |

## Hosting (current since November 2026)

Skydash runs on one small DigitalOcean server ("droplet"), not the Mac. The code didn't change: the same process runs under systemd instead of launchd. The Mac's LaunchAgent is retired; the launchd setup stays in the README for anyone running it locally. See decisions #15–#20, the requirements' Cloud hosting section, issues #14–#18 for the steps, and the README's "Running on a server" for setting one up.

```
                    DigitalOcean droplet (Ubuntu 24.04, 1 GB, NYC3)  
                    ┌───────────────────────────────────────────────┐
Bluesky services ◄──┤ skydash.service (Node LTS, user "skydash")    │
                    │   dashboard 127.0.0.1:4747                    │
                    │   feed server 127.0.0.1:4748                  │
                    │   /var/lib/skydash/skydash.db (+ drafts/)     │
                    │ tailscaled                                    │
                    │   serve  :443 → 4747  (tailnet only)          │
                    │   funnel :443 → 4748  (public, custom feed)   │
                    │ nightly backup timer ─────────────────────────┼──► Cloudflare R2 (encrypted)
                    └───────────────────────────────────────────────┘
                       ▲ Tailscale only            DigitalOcean weekly backups
   Mac, iPhone, Hub Agent ─┘                        (whole server)
```

| Piece | Choice |
| --- | --- |
| Server | Droplet `skydash-nyc` (Tailscale name `skydash`): DigitalOcean Basic, 1 vCPU / 1 GB / 25 GB disk plus 1 GB swap, Ubuntu 24.04, New York (NYC3). Built November 2026 (#27), replacing the first server in San Francisco (SFO2, #14), because Bluesky's services are in the eastern US. Skydash uses about 100 MB of memory and a 550 MB database. Since November 2026 it also runs Tubedash (about 115 MB, served on the tailnet at `:8443`; see Tubedash's architecture doc), leaving about 400 MB free. Resize to 2 GB when the next project moves onto it. |
| Runtime | Node LTS (24 or newer) from the official Node.js packages. |
| Process | `deploy/skydash.service` (installed by `deploy/setup.sh`, which rebuilds a server from scratch) runs `node --env-file-if-exists=.env src/server.ts` as user `skydash` from `/opt/skydash`, with `Restart=always`, matching the launchd agent. |
| Data | `DB_PATH=/var/lib/skydash/skydash.db`. Drafts sit beside it in `drafts/`, as they do now. |
| Updates | Automatic: `skydash-update.timer` runs `deploy/auto-update.sh` every 5 minutes as root; when GitHub's `main` has new commits it runs `deploy/deploy.sh` (pull, `npm ci`, install changed units, restart), so a merged pull request is live within about 5 minutes with nothing run from the Mac (November 2026). `deploy.sh` can still be run by hand. |
| Accounts | Added and removed in the dashboard (⚙ → Accounts, November 2026): the app password is checked with Bluesky, kept in the `account_creds` table of the database (next to the sign-in sessions, so only in the encrypted backups), and Skydash restarts itself so the new account starts collecting. Accounts in `.env` still work; a dashboard entry for the same slot wins. Up to 4 (badges A–D). |
| Settings | `/opt/skydash/.env`, readable only by `skydash`. Adds `ALLOWED_HOSTS=<droplet's Tailscale name>` and the new `FEEDGEN_HOSTNAME`. |
| Private access | `tailscale serve` publishes the dashboard on the tailnet only. SSH uses a dedicated key (`~/.ssh/skydash_ed25519` on the Mac) and works only over Tailscale. Its Tailscale key expiry must be off (admin console → Machines → skydash → Disable key expiry), or it drops off the tailnet after 180 days. |
| Public access | None, apart from `tailscale funnel` for the custom feed. The DigitalOcean Cloud Firewall `skydash-fw` has no inbound rules, so it drops all public traffic, and `ufw` on the droplet allows only the `tailscale0` interface and Tailscale's UDP port. Tailscale connects outbound, so it needs no open ports. |
| Backups | DigitalOcean weekly backups of the whole droplet. Every night at about 10:30 UTC, `skydash-backup.timer` runs `deploy/backup.sh`. It copies the database with `sqlite3 .backup`, checks the copy, packs it with `drafts/`, and uploads it with `rclone` through the encrypted remote `skydash-crypt` (file contents and names) to the private R2 bucket `skydash-backups`, keeping 14 days. The database holds sign-in sessions, so it is never uploaded unencrypted. The `r2` remote uses an R2 token limited to that bucket. The encryption password and salt are in `/root/skydash-secrets/` and in Christian's password manager; without them the backups can't be read. `deploy/restore.sh` downloads the newest backup (or a named one) into a root-only folder and checks it, without touching the live database. Its header lists the steps to put a restore live. Tested November 2026 (#16). |
| System updates | Ubuntu unattended security upgrades. A deploy can also be run by hand with `ssh skydash /opt/skydash/deploy/deploy.sh`: it pulls `main`, runs `npm ci`, updates the units if they changed, restarts and shows the log if the start fails. The 5-minute self-update replaced the planned GitHub Actions deploy (#19), so no Tailscale key is stored in GitHub. |
| Monitoring | DigitalOcean's free monitoring with email alerts for disk over 80% and memory over 90% for 10 minutes; systemd restarts the process if it stops. The alerts name the droplet by ID, so a rebuilt server needs them pointed at it (`doctl monitoring alert update`). |

**Moving the data (done November 19, 2026, #17):** the Mac's LaunchAgent was stopped (`launchctl bootout`), the database copied with `sqlite3 .backup` (which folds in the WAL) and packed with `drafts/`, then unpacked into `/var/lib/skydash` and given to user `skydash`. The live stream resumed from the Mac's saved cursor, so nothing was missed. To roll back, stop the service and start the Mac's LaunchAgent again; its data on Lacie is as it was at the cutover.

**Move to New York (November 22, 2026, #27):** the new droplet was built with `deploy/setup.sh` and Tubedash's own setup script, with no DigitalOcean tag until it was on the tailnet (the tag applies `skydash-fw`, which blocks public SSH). Settings (`.env`), Tubedash's deploy key, the rclone config and the backup secrets were copied server to server. Both services were stopped and disabled on the old server, the databases copied with `sqlite3 .backup` and checked, then the old machine renamed `skydash-sfo` on the tailnet and the new one given the name `skydash`, so every address (dashboards, Hub Agent, `ssh skydash`) stayed the same. Round trip from the Mac went from about 100 ms to about 55 ms. A backup was taken from the new server and test-restored, then the San Francisco droplet and its DigitalOcean backups were deleted the same day. Recovery from here on is from the R2 backups (`deploy/restore.sh`).

**Custom feed:** off, by choice (November 2026). It was never published from the Mac either, so no address needs to be kept. Turning it on later means setting `FEEDGEN_HOSTNAME=skydash.tail4cef1e.ts.net`, running `tailscale funnel --bg 4748` (the server's only public route) and publishing the feed from the dashboard. Its address is `did:web:<FEEDGEN_HOSTNAME>`.

**Hub Agent:** still runs on the Mac and reads `/api/sync/*` from the droplet. Its address is the `skydashURL` setting (`defaults write com.crstevenson.hub.agent skydashURL https://skydash.tail4cef1e.ts.net`, then restart HubAgent); without it, the agent uses `http://127.0.0.1:4747`. Collection no longer depends on the Mac; only syncing to iCloud does.

**Outside services added:** DigitalOcean (hosting, billed monthly; an outage stops collection until it returns, and backfill fills the gap) and Cloudflare R2 (backups, free under 10 GB).

## Security

- Listens on `127.0.0.1` only. Requests whose `Host` isn't in the allowed list are refused (stops DNS rebinding).
- `POST` requests must be JSON and same-origin (stops other websites from posting as you).
- The public feed server is a separate port with three read-only routes.
- `.env`, `data/` and screenshots are ignored by git.
