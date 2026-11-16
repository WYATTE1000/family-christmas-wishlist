# Family Christmas Wishlist

One link for the whole family. Everyone taps their name, adds wishes by pasting a
link, snapping a photo or typing an idea, and marks what they're buying so nobody
doubles up. No email or accounts: each person just picks a 4-digit PIN. It is built for iPhones first.

## What's in the box

| | |
|---|---|
| **First screen** | Tap your name and enter your 4-digit PIN (you choose it the first time). The phone stays signed in. |
| **Paste a link** | The server fetches the page and fills in the name, picture and price. |
| **Photo or screenshot** | Claude reads the image and fills in the product name, price and any visible link. You confirm or fix it before saving. |
| **Type an idea** | Name, plus optional price, link and notes (size, color). |
| **Everyone's lists** | One page, grouped by person, with a **Claim this gift** button. Others see only that a gift is claimed, not who claimed it. |
| **I'm buying** | Each person's claimed gifts, with the same price search the organizer has. Only the buyer sees it. |
| **Surprise rule** | You never see claims on your own list. The server doesn't send them to you at all. |
| **Organizer view** | `your-link/#admin`, behind a passcode. Every wish in one table, CSV export, and a price search per wish. |
| **Storage** | Each family's tree has its own folder with one JSON file and its photos. Survives reloads, restarts and redeploys. |
| **Many families** | One site, a separate tree per family at its own link (`/Witkowski`, `/Smith`). Created from the host page at `/host`. |

## Run it on your computer

Needs [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
cp .env.example .env      # then edit .env: set ADMIN_PASSCODE and ANTHROPIC_API_KEY
npm start
```

Open http://localhost:3000. The organizer view is at http://localhost:3000/#admin.

`npm test` runs the automated checks (no API key or internet needed).

## Put it online (the single link)

It is one small Node server. Any host that runs a Node app or a Docker container
works, with **one requirement: a persistent disk** for the data folder. Without
one, most hosts wipe the files on every deploy or restart and the lists vanish.

1. Put this folder in a GitHub repository (private is fine).
2. Create a web service from that repository on your host. A `Dockerfile` is
   included; hosts that build Node apps directly can use `npm install` to build
   and `npm start` to run.
3. Add a persistent disk or volume:
   - **Using the Dockerfile:** mount it at `/data`.
   - **Not using Docker:** mount it anywhere and set `DATA_DIR` to that path.
4. Set the environment variables `ADMIN_PASSCODE` and `ANTHROPIC_API_KEY`
   (see `.env.example` for the optional ones, like `FAMILY_NAMES`).
5. Deploy, open the address the host gives you, and text it to the family.

Host notes, checked November 2026:

- **Render:** disks are a paid feature and attach to paid web services. Add one
  under the service's Disk page with mount path `/data`.
  [Render disk docs](https://render.com/docs/disks)
- **Railway:** right-click the project canvas, create a volume, attach it to the
  service, mount path `/data`. Volumes are mounted as root, which this
  Dockerfile already allows for. [Railway volume docs](https://docs.railway.com/volumes)
- **Your own always-on machine:** `npm start` behind any HTTPS tunnel or reverse
  proxy also works; the data folder is then just `./data`.

Tip for iPhones: open the link in Safari, tap Share, then **Add to Home Screen**.
It gets an ornament icon and opens like an app.

## Settings

| Variable | What it does |
|---|---|
| `ADMIN_PASSCODE` | Organizer passcode for the first tree (separate from the family's PINs). Other trees get theirs on the host page. |
| `HOST_PASSCODE` | Passcode for the host page at `/host`. Falls back to `ADMIN_PASSCODE` if unset. |
| `DEFAULT_TREE` | Name and link of the first tree. Default `Witkowski`. The bare site address opens it. |
| `TREE_MONTHLY_LOOKUP_LIMIT`, `TREE_MONTHLY_SEARCH_LIMIT` | Monthly Claude allowance a new tree starts with. Defaults 150 and 40. Editable per tree on the host page. |
| `ANTHROPIC_API_KEY` | Enables photo reading and price search. Get one at [platform.claude.com](https://platform.claude.com). |
| `FAMILY_NAMES` | Comma-separated names to pre-load on the first screen. |
| `DATA_DIR` | Where every tree's folder lives (`trees/<name>/wishlist.json` and `uploads/`). Default `./data` (`/data` in Docker). |
| `ANTHROPIC_MODEL` | Default `claude-sonnet-5-5`. |
| `ANTHROPIC_WORKSPACE_ID` | Only needed if the API key was created without choosing a workspace. |
| `AI_DAILY_LIMIT` | Daily cap on photo and link lookups by the family. Default 300. |
| `PRICE_SEARCH_DAILY_LIMIT` | Daily cap on price searches started by gift buyers. Default 40. `0` keeps price search organizer-only. |
| `SHOPPING_COUNTRY` | Two-letter country for price searches. Default `US`. |

## More than one family

One deployment can hold a separate tree for each family.

- **Links.** Each tree is the same page at its own address: `yoursite/Witkowski`,
  `yoursite/Smith`. Capitals don't matter. The bare address opens the first tree.
- **Host page.** Open `yoursite/host` and enter `HOST_PASSCODE`. Type a family
  name and an organizer passcode to create a tree, then send that family their
  link and passcode. You can edit a tree's title, passcode and monthly allowance,
  or delete it (you have to type its name).
- **Separation.** Every tree has its own folder, names, PINs, sign-ins, photos
  and organizer passcode. A sign-in or organizer pass from one tree is refused on
  every other. The host page shows counts and usage, never what anyone wished for.
- **Allowances.** Photo reading and price searches run on your Anthropic key, so
  each new tree gets a monthly allowance (150 lookups, 40 price searches). When
  it runs out, that family types names in by hand until the 1st. Your first tree
  has no monthly cap unless you set one.
- **Upgrading.** The first start after upgrading moves the existing
  `wishlist.json` and `uploads/` into `trees/<DEFAULT_TREE>/` and leaves a copy
  as `wishlist.before-trees.json`. Names, PINs, wishes, claims and signed-in
  devices all carry over.

Tree names are plain and guessable on purpose. Someone who guesses a link sees
that family's first names on the tree; everything else is behind the PINs.

## How the clever parts work

**Links.** The server downloads the page and reads the product data shops publish
for previews (schema.org `Product`, Open Graph tags). Some big shops refuse
automated visitors. When that happens the app asks Claude to identify the product
with a web search, and failing that makes a readable guess from the link text.
Either way the person sees an editable card before anything is saved.

**Photos.** The phone shrinks the photo, the server sends it to Claude with
instructions to report only what is visible (name, price, link, size or color),
and the result lands in the same editable card. If reading fails, the photo is
still attached and the person types the name.

**Price search (organizer view, and “I'm buying” for gifts you claimed).**
- *Check price* (wishes with a link): reads the current price from the linked
  page; if the shop hides it, falls back to a web search for that shop.
- *Compare shops* / *Find best price*: Claude searches the web for the same
  product at reputable retailers and for similar items that cost less or are
  nicer. Results are shown side by side with links. Each link is checked against
  what the search actually returned, and anything else is labeled "not confirmed."

Prices are a snapshot. Confirm on the shop's site before buying.

**What Claude costs.** Photo reading and price search are billed to your
Anthropic account. With the default model a photo read is roughly a cent. Web
search is billed at $10 per 1,000 searches plus tokens, and a shop comparison
uses up to 8 searches, so expect on the order of 10 to 30 cents per comparison.
([model pricing](https://platform.claude.com/docs/en/models/overview),
[web search pricing](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool))
Web search must be enabled for your organization in the Claude Console
(it is by default).

## Things worth knowing

- **PINs stop peeking.** Each name has a 4-digit PIN its owner chooses on their
  first visit. The server works out who you are from your signed-in device, so
  tapping someone else's name gets you a PIN prompt, not their view. A name locks
  for 15 minutes after 5 wrong tries. PINs are stored hashed; nobody, including
  the organizer, can read them.
- **Forgotten PIN.** In the organizer view, under "Names and PINs", click
  **Reset PIN**. That person is signed out everywhere and chooses a new PIN the
  next time they tap their name.
- **What a PIN can't do.** It won't stop someone using a relative's unlocked
  phone, or grabbing a name before its owner has set a PIN (reset it if that
  happens). Share the link only with family.
- **The organizer is family too.** In the organizer view, claims on the list of
  whoever is selected on that device are hidden, in the table and in the CSV.
- **Removing a wish someone already claimed** hides it from its owner but keeps
  it visible (marked as removed) for the shoppers, so the buyer finds out.
- **Spending guards.** Lookups are rate-limited per visitor and capped per day
  (`AI_DAILY_LIMIT`) so a stray link can't run up the Claude bill. Price searches
  by gift buyers have their own cap (`PRICE_SEARCH_DAILY_LIMIT`), and a result is
  reused for six hours instead of searching again.
- **Backups.** Copy the data folder; each tree is one subfolder of `trees/`. `wishlist.json` is plain, readable JSON, and
  the previous version is kept beside it as `wishlist.json.bak`.

## Project layout

```
server.js            routes: lists, claims, link + photo helpers, organizer
lib/trees.js         one folder per family: create, open, delete, upgrade old data
lib/store.js         one tree's JSON-file storage with atomic writes and a backup copy
lib/safeFetch.js     fetches pasted links safely (public websites only)
lib/linkPreview.js   reads title, picture and price out of a product page
lib/ai.js            the Claude calls: photo reading, link lookup, price search
public/              the web app: index.html, styles.css, app.js, fonts, icons
test/                automated end-to-end checks (npm test)
Dockerfile           container build for hosting
```

Fonts: Grandstander and Nunito, both under the SIL Open Font
License (license texts in `public/fonts`).
