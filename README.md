# Skydash

A free, self-hosted dashboard for one to four Bluesky accounts. It runs on your own computer or your own small private server, and your data stays there.

**What it does**

- **Following:** one feed for all your accounts, with replies shown in context.
- **Notifications:** grouped notifications, modeled on Bluesky's new notifications beta.
- **Keywords:** feeds of public posts from anyone, with rules that pin down what a keyword means ("cardinals" = the St. Louis Cardinals).
- **Follows:** 14-day stats for everyone you follow, with bulk unfollow, mute and move-to-list.
- **Videos:** the newest videos from people you follow or all of Bluesky, a cloud of the words they use to filter by, and search.
- **Trending:** what's rising among the people you follow, with a summary of each topic.
- **Discover:** people you don't follow who regularly post about your topics, with a side panel that sums up anyone from their last 100 posts.
- **Your circle:** follow suggestions from what each account likes, replies to and reposts and the people around them, with optional automatic auditions, follows and unfollows of inactive accounts.
- **Posting:** like, repost, reply and quote from any of your accounts, with images, video and alt text. Posts wait 2 minutes so you can fix typos, or schedule them for later. Share any post the way bsky.app does.
- **Videos** play right in the feed, with a large viewer.

See [CHANGELOG.md](CHANGELOG.md) for what's new.

Developed on macOS and run on an Ubuntu server. It should work anywhere Node.js runs. There are two ways to keep it running: a [background service on a Mac](#run-it-in-the-background-macos), or [a Linux server](#running-on-a-server) that collects around the clock without your computer on.

## Setup

1. Install [Node.js](https://nodejs.org) 23.6 or newer (`node --version` to check).
2. Download this repository, and in its folder run:

   ```bash
   npm install
   ```

3. Create your settings file:

   ```bash
   cp .env.example .env
   ```

4. Edit `.env` and fill in each account's handle and an **app password**. Create one in Bluesky under Settings → Privacy and Security → App Passwords. Never use your real password. Turn on "Allow access to your direct messages" if you want Send via chat to work. With one account, leave the second account's lines as they are. You can also leave them all empty and add accounts later in the dashboard (⚙ → Accounts, up to 4); that needs Skydash running in the background (launchd or systemd), because it restarts itself after an add or remove.
5. Start it:

   ```bash
   npm start
   ```

6. Open http://127.0.0.1:4747

The first start reads the last 14 days of posts from everyone you follow, which takes 5 to 10 minutes for several hundred follows. The dashboard works while that runs, and the numbers fill in. After that, it follows a live stream and catches up on anything it missed while it was off.

## Privacy and security

- **Your data stays on your machine** (your computer or your server). Posts, stats and sign-in sessions are stored in `data/skydash.db` (on a server, `/var/lib/skydash/skydash.db`). Skydash only talks to Bluesky's own services, and there's no analytics or outside server. The one exception is a video link you press play on: your browser then loads that site's player (YouTube, Dailymotion and so on).
- **App passwords are stored unencrypted** in `.env` (or, for accounts added in the dashboard, in the database), and sign-in sessions in the database. Keep both private; `.gitignore` keeps them out of git. You can revoke an app password in Bluesky at any time.
- **The dashboard has no login, and anyone who can reach it can post as you.** It only listens on its own machine (`127.0.0.1`) and refuses requests addressed to any other host name. Don't put it on the public internet. For phone access, use the private Tailscale setup below.
- **The optional custom feed is public** by design, on its own port, and can't reach the dashboard.

## Run it in the background (macOS)

This has macOS start Skydash when you log in and restart it within about 10 seconds if it stops, so no Terminal window needs to stay open.

Keep Skydash on your internal disk: external drives can power down while the Mac sleeps, which stops it. Then, from the Skydash folder:

```bash
sed -e "s#__NODE__#$(command -v node)#" -e "s#__SKYDASH_DIR__#$PWD#" -e "s#__HOME__#$HOME#g" launchd/com.skydash.dashboard.plist.example > ~/Library/LaunchAgents/com.skydash.dashboard.plist
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.skydash.dashboard.plist
```

Its log is `~/Library/Logs/Skydash.log`. Don't also run `npm start` while the service is running, because both would use port 4747.

Restart it, for example after changing `.env` or updating the code:

```bash
launchctl kickstart -k gui/$(id -u)/com.skydash.dashboard
```

Stop it until the next login:

```bash
launchctl bootout gui/$(id -u)/com.skydash.dashboard
```

To remove it completely, run the stop command, then delete `~/Library/LaunchAgents/com.skydash.dashboard.plist`.

## Running on a server

A Mac only collects posts while it's awake. To keep Skydash collecting all the time, run it on a small Linux server of your own (1 GB of memory is enough; it uses about 100 MB). The scripts in `deploy/` set up Ubuntu 24.04 with systemd, keep it private with Tailscale, update it from GitHub and back it up every night. Nothing in Skydash itself changes.

**Set it up.** On a fresh Ubuntu 24.04 server, as root:

```bash
git clone https://github.com/iamcstevenson/sky-dash.git /tmp/sky-dash
REPO=https://github.com/<you>/sky-dash.git /tmp/sky-dash/deploy/setup.sh
```

Leave `REPO` out to follow this repository; set it to your own fork to control what the server runs. `setup.sh` installs Node 24, sqlite3 and rclone, creates a `skydash` user, checks the code out to `/opt/skydash`, and installs these systemd units:

| Unit | Job |
| --- | --- |
| `skydash.service` | Runs the dashboard as `skydash`, starts at boot and restarts within 10 seconds if it stops. Its database is `/var/lib/skydash/skydash.db`. |
| `skydash-update.timer` | Every 5 minutes, checks GitHub's `main` and, when there's something new, runs `deploy/deploy.sh` (pull, `npm ci`, restart). A merged change is live within about 5 minutes. |
| `skydash-backup.timer` | Every night, runs `deploy/backup.sh`: a checked copy of the database and drafts, uploaded encrypted with rclone, keeping 14 days. |

Then create `/opt/skydash/.env` from `.env.example` (owner `skydash`, mode 600), add these two lines, and start it:

```bash
DB_PATH=/var/lib/skydash/skydash.db
ALLOWED_HOSTS=<server's Tailscale name>.ts.net
```

```bash
systemctl start skydash
journalctl -u skydash -f    # its log
```

You can also leave the accounts out of `.env` and add them in the dashboard (⚙ → Accounts).

**Keep it private.** Skydash still listens only on `127.0.0.1`, and anyone who can reach it can post as you, so don't open any port for it. Install [Tailscale](https://tailscale.com) on the server, then:

```bash
tailscale up
tailscale serve --bg 4747
```

The dashboard is then at `https://<server's Tailscale name>.ts.net` from your own devices only. In Tailscale's admin console, turn off key expiry for the server, or it drops off your tailnet after 180 days. With SSH also reached over Tailscale, the server's public firewall can block all incoming traffic (on DigitalOcean, a Cloud Firewall with no inbound rules; on the server, `ufw` allowing only `tailscale0`).

**Backups.** `backup.sh` needs an rclone remote called `skydash-crypt` in `/root/.config/rclone/rclone.conf`: an [encrypted remote](https://rclone.org/crypt/) over any storage rclone supports (Cloudflare R2's free tier works). Keep the encryption password somewhere other than the server: the database holds your sign-in sessions, so it's only ever uploaded encrypted, and without the password the backups can't be read. `deploy/restore.sh` downloads the newest backup into a root-only folder and checks it without touching the live database; its header lists the steps to put it live.

**Update by hand** (the timer normally does this): `/opt/skydash/deploy/deploy.sh` as root. If the new version fails to start, it prints the log and exits with an error.

### Moving from a Mac to a server

1. Set up the server as above, but don't start `skydash` yet.
2. On the Mac, stop the background service: `launchctl bootout gui/$(id -u)/com.skydash.dashboard`
3. Copy the database with `sqlite3 data/skydash.db ".backup /tmp/skydash.db"` (this folds in the WAL), and copy it and `data/drafts/` to `/var/lib/skydash/` on the server. Then `chown -R skydash:skydash /var/lib/skydash` and `systemctl start skydash`. It picks the live stream up from the Mac's saved position, so nothing is missed.
4. Point anything that read the Mac's address (bookmarks, a phone, Hub Agent) at the server's Tailscale name.
5. Once the server has run cleanly for a while, retire the Mac's copy:

   ```bash
   launchctl bootout gui/$(id -u)/com.skydash.dashboard 2>/dev/null
   rm ~/Library/LaunchAgents/com.skydash.dashboard.plist
   tailscale serve reset    # only if the Mac was serving the dashboard
   ```

   Keep the Mac's Skydash folder until you've seen a backup restore from the server; after that it's safe to archive or delete. Its `.env` holds app passwords, so delete rather than leave stray copies.

## Using it

The **Act as** buttons at the top choose which account likes, reposts, replies, quotes and posts. **⚙** at the top right adds or removes accounts (up to 4, badges A–D) with an app password; Skydash checks it with Bluesky and restarts itself to pick the account up. The theme button cycles Auto, Light and Dark.

### On every post

- **Like as…:** when more than one of your accounts follows the author, the ♥ opens a menu to pick which account likes it (or remove a like), showing which accounts already have.
- **Double-action warning:** if your other account already liked or reposted a post, Skydash asks before doing it again.
- **Profile cards:** hover over a name or avatar on any tab, or tap it on a phone, to see their bio, follower counts, your 14-day stats on them, and whether they follow you: **Follows you** with the accounts they follow, or **Doesn't follow you**. From the card you can **Unfollow** or **Follow** from either account (with Undo), **Mute**, open **Their posts** in a side panel (for anyone, not only people you follow), or open them in Bluesky. On your own name the card says **This is you** and offers **Your posts**.
- **Search:** the box at the top (or **/**) works like Bluesky's. As you type, matching accounts appear with their picture, name, verified check and handle; pick one to open **Their posts** in the side panel (**←** / **→** step through the accounts found). The first row, or Enter, searches posts on all of Bluesky, **Top** or **Latest**, with the matching people above the results.
- **Your own profiles:** **⚙** → **Profile** next to each of your accounts opens the same side panel for that account: your profile, a snapshot of your last 100 posts and your recent posts. **←** / **→** step between your accounts.
- **Share:** the arrow opens the same menu as bsky.app: **Copy link to post**, **Send via chat** (pick a recent chat or search for someone, and add a message if you like), and **Embed post** on wide screens, with a System, Light or Dark option. Posts whose authors hide them from logged-out viewers only offer Send via chat, with a note explaining why.
- **Videos** play in place when you click them; **⤢** opens a large viewer. Only one plays at a time.
- **Video links** (YouTube, Dailymotion, Vimeo, Streamable, Twitch clips, TikTok) show as a full-width preview that plays in the post too; the caption under it opens the site. The site's player only loads when you press play, from your browser, so nothing reaches YouTube or the others until then. Reply context and previews keep the small link card.
- **Follow pills:** the A / B / C badges that show you follow someone (on posts, in the Follows table, in the Discover panel) are buttons: click one to unfollow from that account, or click a faded one to follow again. Both have Undo.
- **Muted words:** the 🔇 box (on the left on wide screens, a bar above the feed on phones; click its title to fold it away) hides posts containing a word, phrase or #tag from Following, Keywords, Lists and Trending. Matching is by whole word and ignores capitals; a plain word also hides it as a hashtag ("trump" hides "#Trump"), while "#tag" hides only the hashtag. Link cards and quoted posts count. Each entry shows how many posts from the last day it hides. The list is shared with the muted words in Bluesky's own settings for every account: adding or removing a word in Skydash does the same in Bluesky, and words added or removed in the Bluesky app show up here within 10 minutes (Bluesky's "for 7 days"-style mutes keep their end date).
- **English only** (on by default) hides posts in other languages in Following, Keywords and Trending. Posts go by their language label. For those with no label, Skydash looks at the text and keeps the post when unsure.

### Posting

- **Images:** up to 4 per post. Click **Add images**, paste one into the text box, or drag files onto the compose box. Each has its own **alt text** box, and Skydash asks before posting an image without one. Images are resized to fit Bluesky's 2 MB limit, and hidden photo metadata like GPS location is removed before upload. GIFs post as a still image.
- **Video:** one per post, in MP4, MOV, WebM or MPEG, up to 3 minutes and 100 MB. It uploads as soon as you pick it, and **Post** turns on when Bluesky has finished processing it. Add alt text beside the preview. A post can have images or a video, not both. The "Posting as" account is locked while a video is attached, because the upload belongs to that account. Bluesky limits daily video uploads per account and requires a verified email.
- **Post waits 2 minutes:** **Post** closes the box at once, and the post goes to Bluesky 2 minutes later, so you can still fix a typo (**Edit** on the message, or Drafts → Waiting to post). Replies and quotes work the same way. The server does the posting, so it goes out even if you close the page.
- **Schedule:** **🕒 Schedule…** picks a date and time instead. **Drafts** shows ⏳ and how many posts are waiting; each can be edited, posted now, or cancelled (it stays a draft). A post that fails stays in Drafts with the reason.
- **Drafts:** **Save draft** in the compose box keeps a post or reply, with its images or video, for later. **Drafts** next to **New post** lists them to edit, post or delete. Drafts are shared with the Hub iPhone app through Hub Agent. If both change the same draft before syncing, the newest edit wins, and the draft notes which version it replaced so you can still see it. Posted and deleted drafts stay listed for a week, so each side can see what happened to them.

### Following

One feed of posts and replies from the last 72 hours, filtered by type and by which account follows the author. It opens on **Posts** only (so does Videos); **All** adds replies. Each tab remembers its own All / Posts / Replies choice until the page is reloaded. Each reply shows the post it answers, and **Thread** opens the whole conversation. A banner appears when new posts arrive.

### Notifications

- **All, People I follow, Replies, Follows and Post alerts** tabs, using the same grouped notifications as Bluesky's beta.
- **Grouped rows:** "Alex and 24 others liked your post" expands to list everyone. Replies, quotes and mentions show the post, what it replied to, and the usual buttons.
- **Today and Earlier** sections, with unread notifications tinted. Follows is a list of people with Follow buttons.
- **Unread counts** on the tab and on each account's button, and a **Load new notifications** button when more arrive.

The tab shows one account at a time, following whichever account you're acting as. As on Bluesky, opening **All** marks that account's notifications as seen on Bluesky itself; the other tabs don't. **Mark all as read** clears the tint and counts straight away, from any tab, here and in the Bluesky app. Notifications stay in the list afterwards, as they do on Bluesky.

### Keywords

- Add keywords, #hashtags or phrases. Each is searched across all of Bluesky every 2 minutes, and the last 48 hours of matches are shown.
- Words with spaces are searched as an exact phrase: `Big Blue Nation` is saved as `"Big Blue Nation"` (without quotes, Bluesky finds the words anywhere in a post). Anything using search syntax is kept as typed.
- Double-click a keyword to change what it searches for (Enter saves, Esc cancels), or use the **Search for** field in its ⚙ on a phone. Its old matches are cleared and the last 48 hours are searched again; its rules, groups, pause and 📡 stay.
- Bluesky search syntax works too: `lang:en`, `-word` to exclude, `from:handle`.
- Click a keyword to show only its posts. ❚❚ pauses it, ✕ removes it, and 📡 controls whether it's in your custom Bluesky feed.
- **Hide people I follow** shows only accounts you don't follow yet.
- When several accounts post the same text and link card (often spam, each linking a different site), it shows once, the newest, with “+2 similar posts from @a, @b” under the keyword. Short posts with no link card are never folded together.
- Very common words are capped at the newest 2,000 matches per check (shown as "2,000+").

Click **Your keywords and groups** under the box to fold the list away and bring the posts up; while it's folded, the heading says which keyword or group you're viewing.

**Groups** are named, saved sets of keywords, like "UK Athletics":

- Add several keywords at once, separated by commas, and pick a group in **Save to** (or **New group…**) before clicking Add. Keywords you already have are just added to the group.
- Or click several loose keywords to select them, then **Save as group…**. Typing an existing group's name adds them to it.
- ⚙ on a group renames it and lists every saved keyword to tick or untick (with a search box, and notes on which are paused or in other groups), plus a box for new ones, which are searched straight away. Unticking one takes it out of the group, and deletes it only if it was made for that group and is in no other group.
- Click a group's name to see posts from all its keywords, with each post listed once. Clicking a keyword inside the group narrows that view.
- ❚❚/▶ pauses or resumes the whole group, and 📡 puts all of it in or out of your custom Bluesky feed. Discover and Trending can be filtered by group.
- Groups have no rules of their own: each keyword's ⚙ rules decide what it shows. Removing a group never deletes its keywords; − on a keyword takes it out of one group.

**Context rules** say what a keyword should mean. Click **⚙** on a keyword:

- **Must mention one of:** a post only shows if it also mentions one of these (Kentucky, BBN, Rupp, ...). Leave it empty to show every match.
- **Hide if it mentions:** posts mentioning any of these are hidden (Arizona, Villanova, ...).
- **Always show / Never show accounts:** override the word rules for specific people. Skydash suggests accounts whose posts keep passing the rules.

Words match whole words and ignore case, except words in ALL CAPS (UK, SEC, STL), which must match exactly. Rules check a post's text, link card, image descriptions and hashtags.

Ready-made rules fill in the first time you add **cardinals** (St. Louis Cardinals), **wildcats**, **cats** or **uk** (Kentucky), or **sec** (Southeastern Conference). You can edit them freely.

Each keyword shows how many matches are shown and hidden. **Show hidden posts** lists what the rules hid and why, with an **Always show** button on each. Shown posts have a **Never show** button for the occasional off-topic account.

**Read your keyword feed in the Bluesky app (optional).** Bluesky's servers have to reach your computer for this, so it needs a public address. Tailscale Funnel is free and keeps the same address, while a free Cloudflare quick tunnel changes on every restart, which would break the feed.

1. Install Tailscale, then run `tailscale funnel --bg 4748`.
2. Put the name it prints in `.env` as `FEEDGEN_HOSTNAME=your-mac.tail1234.ts.net`, then restart Skydash.
3. In the Keywords tab, open **Read this feed in the Bluesky app** and click **Publish feed**.

Only the feed server on port 4748 is public, and it answers just the three requests Bluesky makes. The feed follows your context rules, and it only updates while Skydash is running.

**Videos only** (next to Hide people I follow) narrows any keyword or group to posts with a Bluesky video.

### Videos

The newest videos, with a cloud of the words they use, and search.

- **People I follow** (the default) shows videos from everyone your accounts follow, newest first. It reads the posts Skydash already keeps, so it's instant. With **3 hours** picked it always shows at least the last 50 videos, reaching further back if needed.
- **Everyone** shows the newest videos on all of Bluesky, using the same search as bsky.app's Filters → "Only posts with videos". Posts Bluesky labels as adult, or tagged like it (#nsfw and so on), are left out. **Latest** or **Top** order the results.
- **How far back:** 3 hours (the default), a day, 3 days, a week, a month or any time. Skydash keeps 15 days of posts, so for People I follow "any time" means those 15 days.
- **Word cloud:** up to 20 names, phrases and #tags used by the most videos in view (at least 2 each), bigger when more use them. Words are only picked when they're written like names (Kentucky, NFL, LeBron James), not everyday words like "game". For Everyone it comes from the newest 500 videos. Click a word to show only videos using it; click it again for all.
- **Search** for anything with the box: `Kentucky Louisville`, `"exact phrase"`, `-word`, `#tag`. For People I follow, words match whole words in the post, its link card and the video's description; `#tag` matches only the hashtag, while a plain word also matches it as a hashtag.
- **Include video links** (People I follow only) also counts posts linking to YouTube, Streamable, Twitch, TikTok, Vimeo or Dailymotion. Bluesky's video search only knows videos uploaded to Bluesky.
- Under the cloud, **Recent searches, your keywords and tips** folds open with your last searches and your keywords as small links. To follow a team over time, add it as a keyword and tick **Videos only** on the Keywords tab.
- Posts (the default), All, Replies and English only work as on other tabs, and muted words apply. Posts from accounts you block or mute are left out too; when that thins a page, Skydash reads further so the page isn't empty.

### Follows

One row for each account you follow:

- **By:** which of your accounts follows them, with filters for Both, A only and B only.
- **Posts, Replies, Reposts** in the last 14 days, and **Repost %**.
- **Last active:** days since their last post or repost.
- **Follows you:** whether they follow each of your accounts back.
- **Interacted:** how many times they've liked, replied to, reposted, quoted or mentioned you, from your notification history. Collecting this doesn't mark anything as read.
- **Followers** count.

Click a column to sort. Quick filters can be combined: Quiet 14+ days, At most N posts + replies, Doesn't follow back, Never interacted, Mostly reposts, Muted. **Posts** opens the same side panel as Discover's **Their posts**: their profile, a snapshot and their recent posts, which you can act on right there; **←** / **→** step through the table rows on screen. For accounts you follow, **In Following ›** in the panel still shows their last 14 days in your feed. Rows in another account's follows have a **Posts** button too.

Select rows to act on them. Each action shows who's affected and from which account, and waits for you to confirm:

- **Unfollow** from any or all of your accounts, with Undo for 10 seconds.
- **Move to list:** add them to one of your lists or a new one, and optionally unfollow.
- **Mute** from either account, with Undo. They aren't told.
- **Follow from…** to copy follows between your accounts.

### Trending

Topics from posts by people you follow, counted by how many **different people** used them, so one prolific poster can't make something trend. Three sections show their top 5, with **Show all** for the rest:

- **Rising:** used by noticeably more people than usual, meaning the average for a window of the same length over the week before. **new** means it wasn't used at all that week.
- **Most talked about:** the biggest topics, rising or not.
- **Most shared:** posts that 2 or more people you follow reposted or quoted.

Choose 6 hours, 24 hours or 3 days, and Everyone, A follows, B follows or Both. Click a topic to see every post behind it, with the topic highlighted.

Each topic has a one-line summary picked from the posts behind it, with no AI involved: the headline of an article several of them link to (marked **Headline**), otherwise the sentence that best represents what people are saying. "Also" lists other names that come up alongside it. A topic that's really two stories can get an odd summary.

Topics are hashtags, shared links, mentioned accounts, and names: words and two-word phrases written capitalized mid-sentence (Michigan, World Series, NASA). Ordinary words like "game" only appear as part of a phrase. Words and phrases come only from English or unlabeled posts. The 6- and 24-hour windows work best; a week holds only two earlier 3-day windows, so "usual" is rougher for 3 days.

### Discover

People you don't follow who **regularly** post or reply about your keywords, ranked over the last 14 days by:

- **On-topic days and posts:** how many different days they posted matches that pass your context rules. At least 2 days are needed, or 1 day with 3 or more of your experts following them.
- **Focus:** what share of everything they post is on-topic, so specialists beat big accounts that mention a topic once.
- **Reshared by people you follow:** your follows reposted or quoted their on-topic posts.
- **Followed by your experts:** your "Always show" accounts and your most on-topic follows follow them.

Filter by group or keyword (paused ones included, since their history still counts) and by Mostly posts or Mostly replies. Accounts posting dozens of matches a day are marked **high volume**, and ones calling themselves bots or feeds are marked **automated**; both rank lower. Every suggestion shows why it's there.

- **Their posts** opens a side panel without losing your place: their profile, Follow / Audition / Not interested, and a snapshot from their last 100 posts: topics (bigger = more often), how much they post vs reply vs repost, posts per day and when (in your time zone), average likes and replies, the sites they link and who they talk with, then their recent posts, which you can like, repost, reply to and quote right there. **←** / **→** step through the list; **Esc** closes it.
- The number at the right of each suggestion is its **ranking score**: 3 points per on-topic day, a few more for the number of on-topic posts, 2 per follow of yours who reshared them and 2 per expert who follows them (up to 5 each), reduced when only a small share of their posts are on-topic or they post dozens a day.
- **Audition** collects their posts live without following them, and they aren't notified. The Auditioning list shows how many were on-topic, so you can **Follow** or **Drop** them later.
- **Follow** from either account, or **Not interested** to stop suggesting them. Both have Undo.

Network signals refresh a minute after startup and every 6 hours, or with **Refresh signals**. Rankings need history, so they firm up after a week or more of keyword matches.

### Your circle

**Discover → Your circle** suggests people one account doesn't follow, from that account's own activity:

1. **Your actions.** Every like, repost, reply and quote the account makes, read from its own records once a day.
2. **Its circle.** The 60 accounts it engages with most. A like counts 1; a reply, repost or quote counts 3; older actions fade with a 6-month half-life.
3. **One hop out.** Who each circle member follows (up to 500) and who follows them (their 300 newest followers), refreshed weekly from the public API.
4. **Score.** Being followed by a circle member counts most, following one less, and a mutual follow more; each link is scaled by how much you engage with that member, and the total is discounted for very large accounts. People the account already likes or replies to get a boost. At least 3 links are needed otherwise.

Left out: anyone any of your accounts follows or has followed, anyone marked **Not interested**, your own accounts, accounts that call themselves bots or feeds, and anyone without an original post in 90 days. Every suggestion says why it's there ("You gave them 18 likes · followed by @a, @b and 4 more in your circle").

Each account is scored only from its own activity, your accounts never count toward each other's circles, and a person is only ever suggested to one of your accounts (the one where they score highest), so your accounts' public follows don't line up.

Automation, for every account, set at the top of the tab:

- **Automatic auditions** (on by default): people at the audition score (20) or more are auditioned, up to 5 a day per account. Auditions are private to Skydash.
- **Automatic follows** (Off / **Test** / On; Test by default): someone auditioned for an account is followed from that account once they've stayed at the follow score (25) for 3 weekly refreshes in a row and, optionally, you liked or replied to them while they were auditioning. In Test it's only noted as **Would follow**. Follows go out at a random time in the account's usual hours, at most 2 a day per account, and never on the same day as another account's automatic follow or unfollow. An automatic audition whose score drops ends after 30 days.
- **Unfollow inactive** (Off / **Test** / On; Test by default): follows with no original post (replies and reposts don't count; quotes do) in 30 days are unfollowed, a few a day per account, spread out the same way, and checked again just before. Follows Skydash first saw less than 30 days ago are left alone, and **Keep** protects anyone for good.

**Done for you** lists everything that happened, newest first. **Undo** on a follow unfollows and stops suggesting them; on an unfollow it follows again from the same account and keeps them. **Coming up** lists queued follows and unfollows. Scores, limits and the number of days are under **Scores and limits**. The first run is 10 minutes after Skydash starts, then daily, or **Run now**.

## Phone access with Tailscale (free)

Keep `HOST=127.0.0.1`, install Tailscale on your computer and your phone, then run:

```bash
tailscale serve --bg 4747
```

Add your computer's Tailscale name to `.env`, for example `ALLOWED_HOSTS=my-mac.tailnet-name.ts.net`, and restart Skydash.

## Troubleshooting

- **The page won't load:** check that Skydash is running. With the Mac background service, look in `~/Library/Logs/Skydash.log`; on a server, `systemctl status skydash` and `journalctl -u skydash -n 50`.
- **"Sign-in problem" on the page:** for an account added in the dashboard, remove it under ⚙ → Accounts and add it again with a new app password; for one in `.env`, fix it there and restart.
- **`EADDRINUSE` in the log:** the port is taken, usually by another copy of Skydash. Stop it first, or change `PORT` in `.env`.
- **Send via chat says the password can't access messages:** create a new app password with direct messages allowed, and update `.env`.

## License

MIT. See [LICENSE](LICENSE). This is an independent project, not affiliated with Bluesky.
