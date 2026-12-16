# VoteVeil

Live voting with a big reveal: a self-hosted site where people vote through a shared link and the results screen keeps every item hidden until you unveil the winners.

- Organizers create a poll of **2 to 10 items**, each with a **picture and a name**.
- Anyone with the **voting link** (`/v/<id>`) can vote. No account is needed.
- A separate **live results screen** (`/live/<id>`) shows votes ticking up in real time on covered tiles. The **top three tiles are bigger**. Items stay hidden until the organizer clicks **Reveal results**, which flips the tiles from last place up to first.

There are no npm dependencies. It needs Node 22.13 or newer (it uses the built-in `node:sqlite`) and stores everything in one SQLite file.

## Run it

```bash
ADMIN_PASSWORD='choose-a-long-password' node server.js
# open http://localhost:3000 and sign in as the organizer
```

On Windows PowerShell:

```powershell
$env:ADMIN_PASSWORD = 'choose-a-long-password'; node server.js
```

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_PASSWORD` | required, 8+ characters | Organizer password |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Where to listen |
| `DATA_DIR` | `./data` | Holds `votes.db`. **Back this up.** |
| `TRUST_PROXY` | off | Set `1` behind a reverse proxy so rate limits use `X-Forwarded-For` |
| `COOKIE_SECURE` | off | Set `1` when served over HTTPS |

## Host it

**Docker**

```bash
echo "ADMIN_PASSWORD=choose-a-long-password" > .env
docker compose up -d --build
```

Data lives in the `vote-data` volume.

**Fly.io** (config in `fly.toml`)

```bash
fly auth login
fly launch --no-deploy --copy-config      # change the app name if "voteveil" is taken
fly secrets set ADMIN_PASSWORD='choose-a-long-password'
fly deploy --ha=false                      # exactly one machine: votes live in one SQLite file
```

The 1 GB data volume is created on first deploy. Pause and resume without losing votes:

```bash
fly machine list
fly machine stop <machine-id>
fly machine start <machine-id>
```

Never scale past one machine, and do not run `fly apps destroy` unless you want the votes deleted.

**Any VPS or other PaaS (Render, Railway, a VM)**
Run `node server.js` with the variables above and mount persistent storage at `DATA_DIR`. The Docker image fixes volume ownership at startup, so root-owned platform volumes work.

**Put it behind HTTPS** (Caddy, nginx, or your platform's TLS) and set `TRUST_PROXY=1` and `COOKIE_SECURE=1`. Live results use Server-Sent Events, so if your proxy buffers responses, turn that off for `/api/polls/*/stream` (the server already sends `X-Accel-Buffering: no`).

## How it works

- **Sharing**: sign in at `/`, create a poll, and copy the **Voting link** and **Live results** link from its card. Put the live link on the big screen, signed in as organizer, so the Reveal button shows.
- **Winner spotlight**: when the #1 tile finishes flipping, the winner glides to the center of the screen, enlarged, with its name, vote count, and a confetti burst. A tie for first shows every tied item. Click anywhere (or press Esc) to return to the board, and use **Show winner** to replay it. It plays only when the reveal happens on screen, not when someone opens the page afterward, and for people who have reduced motion turned on it appears without the glide or confetti.
- **Hidden until reveal**: this is enforced on the server. Before the reveal, the live endpoint sends only vote counts per rank, never which item holds a position, so nothing leaks through the browser's dev tools. (Item names and pictures are on the voting page, since voters need them.)
- **One vote per browser** (default for phones): a random cookie identifies each voter, and re-voting changes their vote instead of adding one. This stops casual double-voting but not someone who clears cookies or uses another browser. For strict one-person-one-vote, add a sign-in or one-time codes.
- **Shared-device mode** (per poll, on by default for new polls): for a tablet or phone that several people pass around. Every submission counts as a new vote, the voter sees "Thank you!", and the ballot resets after a few seconds (or tap **Next voter**) so the next person starts fresh. Toggle it per poll on the organizer dashboard. Because one device can vote repeatedly, a short pause between submissions slows down scripted stuffing, but it can't stop a person determined to tap again. Use it only where someone supervises the device, or accept that trade-off. Turn it off if people vote on their own phones.
- **Closing and revealing**: results can only be revealed after voting is closed, so nothing is shown while votes are still coming in. This is enforced on the server. The Reveal button stays disabled until you press "Close voting". Reopening voting covers the results again. "Hide again" re-covers the tiles after a reveal, which is handy for rehearsals.
- **Safety**: organizer routes need the signed-in cookie. Login and voting are rate limited. Only JPEG pictures up to 600 KB are accepted (the browser resizes and converts uploads). Responses carry a strict Content-Security-Policy.

## Test

```bash
npm test
```

This starts the server on a temporary database and checks permissions, vote counting, vote changes, hidden-until-reveal, closing, and deletion.

## Layout

```
server.js        HTTP server, API, SQLite, live updates (SSE)
public/          index.html, app.js, style.css (no build step)
test/smoke.mjs   end-to-end test
Dockerfile, docker-compose.yml
```
