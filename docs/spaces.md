# Spaces

A **space** is a small web app someone makes on openvibe.space that uses the visitor's OpenVibe account. The owner asked
for it on 2026-10-08: "a system where people can make spaces that interact with your openvibe account and the network
and interconnected with sdk and such, compete with openai chatgpt spaces type of product but better". This is plan T20
step 2.

## Making one

- **Describe it:** `/spaces/new` sends the description to OpenVibe.AI's `space.app.build`. The run is on behalf of the
  person building, who gets 20 builds a day by default. The editor waits for the run and loads the result: name,
  description, the instructions its AI follows, the SDK features it uses, and its files.
- **Start from a template:** guestbook, AI buddy, quick poll, reaction game, private to-dos, or blank
  (`templates/spaces/`). Each is one self-contained `index.html` and an example of the SDK.
- **Fork** any space you can open; the copy is your own draft.

The editor (`/spaces/:slug/edit`) has the files in tabs, a live preview, "Ask AI to change it", settings and Publish.
On a phone the preview and the code take turns, with the preview first and the AI box above both.

The preview runs the space in a sandboxed frame (`srcdoc`, an opaque origin with no `allow-same-origin`), so the
space's code never acts as openvibe.space. Its SDK calls are postMessages to the editor, which runs them as the
signed-in maker (`POST /spaces/:slug/preview`).

## Official examples

Three published spaces show what a space can be, owned by the official OpenVibe account: a link page
(`ov-links.openvibe.website`), a portfolio (`ov-portfolio.openvibe.website`) and a monthly community night with a
live RSVP list (`ov-night.openvibe.website`). They are adaptations of the kit's `site-links`, `site-portfolio` and
`site-event` templates, kept in `seeds/official-spaces/` with the list of what to create in `spaces.json`.

They are created through the service's own modules, never by inserting rows:

```bash
node scripts/seed-official-spaces.js            # create what is missing, publish what is not published
node scripts/seed-official-spaces.js --revise   # also rewrite files and settings that differ from the seed
```

The run is idempotent, uses the service's environment (`DATABASE_URL`, `SPACE_STORAGE_DIR`, …) and writes as
`SPACE_OFFICIAL_SUBJECT` (default: the owner's account, `SPACE_OFFICIAL_USERNAME` its @name). A slug that belongs to
someone else is reported and left alone. `server/spaces/official.js` holds the logic; the seed test is
`test/official-spaces.test.js`.

## Publishing

Publishing deploys the files to a site named after the space's slug, in its maker's **Spaces** project. The space is
then served at `https://<slug>.openvibe.website` by the hosting engine, with immutable deploys and staff takedowns.
Publishing follows hosting's launch switch: until `SPACE_PUBLIC_HOSTING=on`, only OpenVibe staff publish; everyone
else makes, edits and previews.

A published space is served with its own policy: inline scripts, pinned CDN scripts, styles and fonts, and
`connect-src` to its own origin and openvibe.space. It runs on its own registrable domain, apart from every network
site, and openvibe.space may embed it on the space's page.

## The SDK

Load it before your own script:

```html
<script src="/_openvibe/sdk.js"></script>
```

| Call | What it does |
| --- | --- |
| `await OV.ready` | Resolves once the SDK knows whether the visitor is signed in. |
| `OV.user` | `null`, or `{ username, display_name, avatar_url }` (for a public OpenVibe profile the picture goes by the account id, so it survives a rename; a profile its owner hid is pictured by username, and the space is not told its id). `OV.on('user', fn)` hears changes. |
| `OV.signIn()`, `OV.signOut()` | Sends the visitor to openvibe.space to approve the space and back; forgets them here. |
| `OV.items.list(collection, { limit, before })` | The shared list, newest first, readable by anyone: `[{ id, value, author, created_at, mine }]`. |
| `OV.items.add(collection, value)` | Adds the signed-in visitor's item (any JSON up to 8 KB). |
| `OV.items.set(collection, value)` | The visitor's one item in that list (a vote, a best score), replaced each time. |
| `OV.items.remove(collection, id)` | Removes the visitor's own item (the space's maker may remove any). |
| `OV.kv.get(key)`, `OV.kv.set(key, value)`, `OV.kv.remove(key)` | The visitor's private storage in this space (up to 16 KB a value, 200 keys). |
| `OV.ai.ask(text \| { messages })` | An answer from OpenVibe AI that follows the space's instructions, on behalf of the visitor. |
| `OV.fn(name[, body][, { method, query }])` | Runs the space's `functions/<name>.js` on the server (POST when there is a body) and resolves with what it answered: JSON parsed, anything else as text. |

Every call returns a Promise. A failure is an `Error` with `.code`: `auth.required` (call `OV.signIn()`), `quota`
(try later), `space.capability` (the space did not ask for it), and so on. Collection names and keys are 1-64
characters of letters, digits, `.`, `-` and `_`.

## Functions (server code)

A space may keep code that runs on the server instead of in the visitor's browser: answers nobody should see, a
counter every visitor shares, a check before something is saved, a page put together per request. Each file
`functions/<name>.js` (a name of 1-40 characters: `a-z`, `0-9`, `-`) defines one handler:

```js
// functions/hello.js
async function handle(request, ov) {
  const visits = ((await ov.store.get('visits')) || 0) + 1;
  await ov.store.set('visits', visits);
  return { hello: ov.user ? ov.user.display_name : 'stranger', visits };
}
```

- **How to write it:** a plain script. `export function handle`, `export default function (…)` and
  `module.exports = { handle }` work too; there is no `import` or `require`. An error answers 500 with its message and
  line number.
- **Where it runs:** on a published space at `https://<slug>.openvibe.website/api/<name>` (GET, HEAD and POST; it is
  the published copy that runs, so a saved change waits for the next publish). The page calls it with
  `OV.fn('hello')`, and a link or form may point at `/api/hello` directly. In the editor, the preview runs the copy in
  the editor (unsaved changes too) as the maker, and each call's status and console lines show in **Function log**
  under the preview. The files under `functions/` are never served as files, so their source stays private.
- **`request`:** `{ method, path, query, headers, body }`. `headers` carries only `content-type`, `accept`,
  `accept-language` and `user-agent`; `body` is parsed JSON, a form as an object, or text (64 KB at most). The
  visitor's address and cookies never reach a function.
- **`ov`:** `ov.user` (the visitor signed in through the SDK, or `null`), `ov.space` (`{ id, slug, name }`),
  `ov.items.list/add/set/remove` (the shared lists: an add or set is the visitor's when they approved "data", otherwise
  the space's own; a function may remove any item), `ov.store.get/set/remove` (the space's own storage on the server,
  which no visitor reads directly), `ov.ai.ask` (for a signed-in visitor who approved "ai") and
  `console.log/warn/error`.
- **What it returns** becomes the answer: a string (HTML when it starts with `<`, text otherwise), any other value as
  JSON, nothing as 204, or `{ status, headers, body }` (only `content-type` and `cache-control` headers are kept). An
  answer to a signed-in visitor or to a POST is never cached.
- **Versions:** every change to a space's files is a version: making it, each save that changes something, an AI
  build, the person's agent, a restore. The editor lists the last 20 under **Versions** with who or what made each and
  which files it added, changed or removed; **Restore** undoes to one, as a new version, so the undo can be undone
  (`POST /spaces/:slug/versions/:n/restore`).
- **Time travel:** **View** on an older version shows the space as it was then in the preview, and nothing changes; the
  bar over the preview steps to older (‹) and newer (›) versions, goes back to **Now**, or makes the one shown the
  space's files (**Restore this**) (`POST /spaces/:slug/versions/:n/view` answers that version's files).
- **Your agent's changes can wait for your OK:** Settings → Your agent → **Its changes wait for my OK**. Then what the
  person's agent writes (`PUT /api/v1/builder/spaces/:id/files`, answered with `pending: true`) is kept as a proposal and
  nothing changes; the editor shows **Waiting for your OK** with what it would add, change and remove, and Apply makes
  it the space's files (a version, "approved") or Discard drops it. The last five proposals are kept.
- **Spaces that talk:** a space says something by keeping `out.<topic>` in its own store
  (`ov.store.set("out.price", { usd: 12 })`); another space listens in its `events.json` with
  `{ "function": "onprice", "on": "space:<slug>/price" }` and its function runs with type `space:<slug>/<topic>`, subject
  `{ type: "space", id: <slug> }` and the value's plain values as the payload. A space hears its own maker's spaces and
  public ones, never another maker's unlisted space and never itself; a space says at most 30 things a minute.
- **A space from a page:** `openvibe.space/spaces/new?page=<an OpenVibe address>` arrives with the new space's
  description written from what the page is: a channel on OpenVibe.Live (it follows the streams through `events.json`),
  a Rundown topic, a comparison on OpenVibe.Compare, or any other OpenVibe page. Only https addresses on OpenVibe's
  own sites; anything else writes nothing.
- **Memory you can see:** what a function keeps with `ov.store` is listed in the editor under **Memory**, newest first,
  with when each fact changed; the maker can forget one fact or everything (`POST /spaces/:slug/memory/forget` with
  `{ key }` or `{ all: true }`). A visitor's own keys are theirs and never show there.
- **Install it as an app:** a published space serves its own web app manifest (`/_openvibe/manifest.webmanifest`:
  its name, its home, standalone, a colour from its id) and icons (`/_openvibe/icon.svg`, `icon-192.png`,
  `icon-512.png`: a tile in that colour with its first letter), and the space SDK links them on a page that links no
  manifest of its own, so any space can be added to a phone's home screen. The editor's preview never gets them.
- **Embed it on any site:** Settings → Other sites → **Let any site embed it** (off by default) lets any https page
  frame the published space (`frame-ancestors 'self' https:`); the editor shows the `<iframe>` snippet to paste, with
  Copy. Off, only the space itself and openvibe.space may frame it.
- **The sandbox:** each call runs in a fresh QuickJS runtime compiled to WebAssembly, on a worker thread: no network,
  no files, no timers, no Node. It has 32 MB of memory, 1 s of its own computing and 5 s in all (time spent waiting on
  `ov` is not computing), and at most 100 `ov` calls. A call that overstays answers 504; a thrown error answers 500
  with its message.

Starting from the **Trivia** template gives a working example: its answers live in `functions/check.js`.

### Schedules: a space that keeps working

A published space may run its functions on a clock. List them in `schedules.json` at the space's root:

```json
[{ "function": "refresh", "every": "1h" }, { "function": "digest", "every": "1d" }]
```

- **`every`:** `15m` to `7d` (`<n>m`, `<n>h` or `<n>d`); at most five schedules.
- **How it runs:** the published copy of `functions/<function>.js`, as the space itself: `ov.user` is `null`, the
  request is a `POST` with the header `x-ov-trigger: schedule` and the body `{ "trigger": "schedule", "at": "<time>" }`.
  It has the same sandbox and limits as any call, and runs one at a time with the other spaces' schedules.
- **What is kept:** the last run of each schedule (when, whether it answered under 400, how long it took, and the
  error), so a space can show that it is alive. A draft or an unpublished change never runs; publishing starts it.
- **The other triggers:** a webhook is `POST /api/<name>` on the published space, and a person is the page calling
  `OV.fn`; schedules add the clock and events (below) the rest of the network (plan §AD.15).

### Events: a space that reacts

`events.json` at the root names public OpenVibe events, and the function each one runs:

```json
[{ "function": "onlive", "on": "live.stream.started" }]
```

- **Which events:** the public ones only: `live.stream.started`, `live.stream.ended`, `blog.post.published`,
  `wiki.page.published`, `community.paste.created`, `community.thread.created`, `coupons.coupon.created`,
  `deals.offer.created`, `deals.offer.updated`, `games.world.published`, `services.app.published`,
  `reviews.signal.added`, `trade.observation.created`. Anything else is refused in the file and never delivered.
- **How it runs:** the published copy, as the space (`ov.user` is `null`), a `POST` with `x-ov-trigger: event` and the
  body `{ "trigger": "event", "type", "at", "event": { "id", "at", "subject": { "type", "id" }, "payload" } }`. The
  payload carries only its plain values (text, numbers, true or false), 2 KB at most. Events are handled after
  OpenVibe.Events has its answer, one at a time; the editor shows the last run of each under **Schedules and events**.

## Sign-in, step by step

1. `OV.signIn()` makes a PKCE verifier and state, keeps them in `sessionStorage`, and goes to
   `https://openvibe.space/spaces/:slug/connect?challenge=…&state=…&return=…`.
2. The visitor, signed in to openvibe.space, sees the space's name, maker and what it may do (its capabilities:
   profile, data, kv, ai). Approving stores the grant. The next sign-in skips the page unless the space asks for more.
3. openvibe.space redirects to the space's own address with `#ov_code=…&ov_state=…`. The return path is always a path
   on that host.
4. The SDK posts the code and verifier to `POST /api/v1/apps/:id/token` from the space's origin. CORS answers that one
   origin; a request naming another origin, or none, is refused. The code works once, within two minutes.
5. The token is a day-long Bearer token for that space only, kept in the space's `sessionStorage`. Space stores only
   its hash, and `DELETE /api/v1/apps/:id/token` signs the visitor out.

## Guest drafts (openvibe.website, plan 5.9)

A visitor who is **not signed in** can make a draft on openvibe.space. It has no owner and a random edit secret;
of the secret only its sha256 is kept (as OpenVibe.Design keeps `guest_hash` for its guest designs). The answer is
the secret link `/spaces/<id>/edit?key=…`; a cookie scoped to that one draft (host-only, HttpOnly, SameSite=Lax,
`Path=/spaces/<id>`) remembers it, and the link alone works too.

- `GET /spaces/guest` — the start page: a website template, or a sentence for the AI.
- `POST /spaces/guest` — make the draft. The answer is a 303 to the secret edit link.
- `GET /spaces/<id>/edit?key=…` — the editor, exactly as for a maker: the files, the sandboxed preview, the AI.
- `POST /spaces/<id>/claim` — a signed-in person who holds the secret keeps the draft (`key` and the form token).
  The draft becomes theirs, with an address from its name, the secret is cleared, and it follows every rule a
  signed-in person's space does. The claim is logged as `space.app.claimed`.

A guest draft is **static**: it is never published, it keeps no visitor's data (no lists, no private storage) and it
runs no server functions. In the preview the SDK answers "sign in to use this" where a visitor's account would be
needed, and `OV.me()` is nobody.

The limits (the abuse screen's first half, `server/hosting-config.js`):

| Limit | Default | Environment |
| --- | --- | --- |
| Drafts per address a day | 3 | `SPACE_GUEST_DRAFTS_PER_IP_PER_DAY` |
| AI builds per address a day | 2 | `SPACE_GUEST_AI_BUILDS_PER_IP_PER_DAY` |
| AI changes per draft | 20 | `SPACE_GUEST_AI_EDITS_PER_DRAFT` |
| Drafts the service makes a day | 500 | `SPACE_GUEST_DRAFTS_PER_DAY` |
| A draft lives after its last edit | 7 days | `SPACE_GUEST_TTL_DAYS` |
| The job that removes the drafts whose time is up | hourly | `SPACE_GUEST_CLEANUP_INTERVAL_MS` |

`SPACE_GUEST_DRAFTS=off` turns the whole thing off. Every AI prompt and every AI answer passes the same abuse
screen (`server/spaces/content-check.js`): a brand name next to credential words, or one of the sentences a fake
login page uses, is refused; and **no form in a guest draft may post to another origin** (a relative action, or one
on the site's own address, is fine). The off-site form rule is a guest rule — an owner may post to their own payment
provider.

## Limits

These are per person or per space, set in `server/hosting-config.js`:

- 25 spaces per person, 20 files and 1 MB per space.
- 20,000 list items per space, 30 writes a minute per person and space.
- 20 AI builds per person a day, 6 AI questions a minute per person and space, 500 AI answers per space a day.
- Functions: 240 calls a minute per space and 60 per caller (a signed-in visitor, or an address), two worker threads
  (`SPACE_FN_WORKERS`), and 300 writes a minute for the space's own writes (ten times a person's).
- Each OpenVibe AI run also counts against the person's own daily allowance in OpenVibe.AI.

## Code

| Path | What it is |
| --- | --- |
| `server/spaces/spaces.js` | The spaces, their files, builds, forks and publishing. |
| `server/spaces/data.js` | Lists, storage, the AI call and the sign-in codes and tokens; `run()` is the one entry point. |
| `server/spaces/api.js` | The API a space's page calls. |
| `server/spaces/pages.js` and `render.js` | The pages, the editor's calls and the connect flow. |
| `server/spaces/sdk.js` | The SDK. |
| `server/spaces/functions.js`, `functions-worker.js` | Space functions: the worker pool, the `ov` calls and limits, and the QuickJS sandbox. |
| `server/spaces/ai.js` | The OpenVibe.AI client. |
| `server/spaces/templates.js` | The templates. |
| `server/spaces/guest.js`, `guest-cleanup.js` | The guest drafts: the secret, the expiry and the job. |
| `server/spaces/content-check.js` | The abuse screen: phishing and off-site form actions. |
| `public/js/space-editor.js`, `public/css/spaces.css` | The editor and the styles. |
| `test/spaces.test.js`, `test/spaces-guest.test.js`, `test/space-functions.test.js` | The tests. |
