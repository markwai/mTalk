# Multi-Mac Fleet & iOS Setup Runbook

End-to-end guide to install Velo across multiple Macs (including mixed work/personal networks) and connect your iPhone with **zero hosted Velo server**, **zero Clerk**, and **no VPN toggling**.

The app was called mTalk until 2026-12-18. A Mac set up before then moves across once with [Part 0](#part-0--a-mac-that-still-has-mtalk-once-per-mac); everyone else starts at Part 1. [docs/mtalk/brand/RENAME.md](../brand/RENAME.md) lists every name that changed and what still accepts the old one.

---

## Part 0 — A Mac that still has mTalk (once per Mac)

Applies to a Mac with `/Applications/mTalk.app`, or with a `Velo.app` installed before 2026-12-18. Those have the bundle identifier `com.markwai.mtalk`, and macOS treats today's Velo (`com.markwai.velo`) as a different app, so their updaters show **no update** for new releases. Move each one across from Terminal.app:

```sh
curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/migrate-to-velo.sh | bash
```

What it does, in order:

1. Downloads and verifies the new `Velo.app` and checks it can open your database. Nothing is touched if this fails.
2. Quits the app and stops its background service. A failure from here until Velo starts puts everything back.
3. Swaps in the new bundle, re-registers the background service as `com.markwai.velo.service`, and installs the `velo` command (`mtalk` keeps working).
4. Starts Velo. The old app, its launchers and its launch agent are kept in `<data folder>/stage/retired.noindex/<timestamp>/`, never deleted.

Afterwards macOS asks for things again, because it is a new app to it:

- **Keychain:** if a prompt asks to let Velo use **"mtalk Safe Storage"**, enter your login password and choose **Always Allow**. That key unlocks your saved secrets; denying it makes them unreadable until you allow it.
- **Privacy & Security:** grant again whatever you had granted: Screen & System Audio Recording, Accessibility, Microphone, Full Disk Access. Local Network, Automation and folder access ask on first use.
- **iPhone:** the App Store build is a new app too (`com.markwai.velo`). Install it, pair it once, then delete the old mTalk app.

Your threads, settings, worktrees, peer links and paired devices carry over. The data folder stays at `~/.mtalk`. To rename it to `~/.velo` as well, add `--move-home`:

```sh
curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/migrate-to-velo.sh | bash -s -- --move-home
```

That renames the folder while nothing runs and leaves a link at `~/.mtalk`, so paths recorded there (Git worktrees, your own scripts) still work. One likely cost, not yet tried on a real Mac: Claude Code files a session under the real path of the folder it runs in, so a Claude thread that lives in a worktree under the data folder may be unable to resume its provider session after the move. Skip `--move-home` if that matters more than the folder's name; it can be run later.

Mixed fleets work while you migrate one Mac at a time. One gap: an unmigrated Mac does not recognise a migrated Mac's link session by name, so if you remove a Mac from the fleet during that window, revoke its session by hand in the unmigrated Mac's **Settings → Sharing & access**.

---

## Part 1 — One-Time Account Setup (~3 minutes)

### 1. Create your private config repo (`velo-config`)

Open `https://github.com/new?name=velo-config&visibility=private` and create the empty private repository. A fleet that already syncs through a repo named `mtalk-config` keeps using it; nothing needs renaming.

- This repo holds only non-secret metadata (`profile.json`, `environments/<envId>.json`, `removed/<envId>.json`, `usage-host.json`, `search-host.json`, `repos.json`).
- Tunnel tokens, Cloudflare API tokens, and DPoP session keys **never** leave the local data folder (`~/.velo/`).
- Fleet auth exchanges verify `X-OAuth-Client-Id` on GitHub `/user` so only tokens issued by your fleet's GitHub App are trusted (PATs, `gh` CLI tokens, and other apps are rejected with HTTP 403).

### 2. Create one free GitHub App (Device Flow)

Open `https://github.com/settings/apps/new` and configure:

- **GitHub App name:** any unique name (e.g. `<yourhandle>-velo-fleet`)
- **Homepage URL:** `https://github.com/markwai/mTalk`
- **Webhook:** **Uncheck Active** (no webhook server needed)
- **Enable Device Flow:** **Check**
- **Repository permissions → Contents:** **Read and write**
- **Where can this GitHub App be installed?** _Only on this account_ (or _Any account_ if sharing)

After creating the app:

1. Copy its public **Client ID** (`Iv23...`) — this is public, not a secret.
2. Install the app on your GitHub account selecting **Only select repositories → `velo-config`**.

### 3. Create one scoped Cloudflare API Token

In Cloudflare Dashboard → **My Profile → API Tokens → Create Custom Token**:

- **Account → Cloudflare Tunnel → Edit**
- **Zone → DNS → Edit** (scoped to your domain)

Keep this token in your password manager (used once per Mac when provisioning its tunnel).

---

## Part 2 — Install `/Applications/Velo.app` on All Macs

### Fast path (build once on your fastest Mac, 5-second install on every other Mac)

1. On your primary/fastest Mac:

   ```sh
   cd ~/Documents/mTalk
   vp run update:mac          # updates this Mac's /Applications/Velo.app
   vp run release:mac         # uploads Velo-macos-arm64.tar.gz + SHA256SUMS to a GitHub Release
   ```

   _(If `release/mac-arm64/Velo.app` was just built by `update:mac`, skip rebuilding with `scripts/mtalk/publish-mac-release.sh --skip-build`.)_

2. For the first install on every other Mac (no Vite+/Node build tools needed):
   ```sh
   curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/install-mac-release.sh | sh
   ```

Both `update:mac` and the installer refuse on a Mac that still has the old bundle and print the Part 0 command instead.

### Alternative: source build on each Mac

```sh
gh repo clone markwai/mTalk ~/Documents/mTalk
cd ~/Documents/mTalk
vp i && vp run update:mac
```

_(Optional)_ If a Mac has unsettled T3 Code threads you want to bring over without touching `~/.t3`:

```sh
vp run migrate:t3
```

---

## Part 3 — Enroll Each Mac (2 steps per Mac)

Open **Velo → Settings → Environments** on each Mac:

1. **Personal Cloudflare Tunnel:**
   - Choose **Auto-provision via Cloudflare API**.
   - Enter your **Cloudflare API token**, your **base domain** (e.g. `example.com`), and a unique **machine slug** (e.g. `studio`, `laptop`, `mini`).
   - Click **Enable Cloudflare Tunnel**. Velo creates a single-level subdomain `https://velo-<slug>.<domain>` (covered by Cloudflare's free Universal SSL), configures ingress to `http://127.0.0.1:4773`, saves the tunnel token strictly in the data folder's `userdata/secrets/`, and starts `cloudflared`. A tunnel provisioned before the rename keeps its `mtalk-<slug>` hostname; provisioning the same slug again would create a second tunnel under the new name.
   - _(CLI equivalent: `velo tunnel setup --api-token <CF_TOKEN> --domain <domain> --slug <slug>`)_

2. **GitHub Fleet Profile (`velo-config`):**
   - Enter your public **GitHub App Client ID** (`Iv23...`) and click **Sign in with GitHub**.
   - Enter the 8-character device code in the browser.
   - Velo auto-discovers `<username>/velo-config` (or an existing `mtalk-config`), publishes `environments/<envId>.json` (with `cloudflare`, `tailscale`, and `lan` endpoints), and syncs every 5 minutes.
   - _(CLI equivalent: `velo profile login --client-id <Iv23...>`)_

_(Optional)_ On a headless or always-on Mac where you want Velo running even when the Desktop GUI is closed:

```sh
velo service install
```

---

## Part 4 — Automatic Fleet Links, Search Host, and Connecting Your App

### Automatic peer links & fleet search (zero clicks on Macs)

Once two or more Macs are signed into the same GitHub App and config repo:

- **Automatic peer links:** Every fleet Mac automatically links out (full access) to every other reachable fleet Mac on server start, when a new Mac joins the fleet, and on every periodic sync (~5 min). Existing hand-made fenced links keep their access level, offline Macs are skipped and retried, and links revoked on the receiving side heal at the next sync.
- **Per-Mac switch:** Toggle **Fleet links on this Mac** in **Settings → Environments** to turn fleet linking on or off for that Mac.
- **Automatic search host:** When no search host is set, a fleet Mac automatically writes the lowest eligible `environmentId` (new-build Mac with a credential-safe Tailscale or Cloudflare endpoint) to `search-host.json`, flagged automatic. You can override it explicitly or switch back with **Use automatic**.

### Connect the desktop/web app to your other Macs

Open **Settings → Environments → Your Velo Fleet** and click **Connect all** (or **Connect** on individual Macs):

- Registers every published route per Mac (`LAN` → `Tailscale` → `Cloudflare HTTPS`) in this client app, so traffic stays local at home and automatically switches to Cloudflare HTTPS away from home.
- Peer links are handled automatically in the background and appear as **Linked via fleet** in Linked environments and the Environments map.

### Removing a Mac (or handling a lost/stolen Mac)

- **Remove a Mac:** Click **Remove this Mac from fleet** or **Remove** on any Mac's row in **Settings → Environments** (desktop/web or iPhone), or run `velo profile remove [--environment-id <id>]`. Signing out (`Sign out` / `velo profile logout`) also removes this Mac from the fleet.
- Removal writes `removed/<envId>.json` first, deletes `environments/<envId>.json`, unlinks outbound fleet links, and causes every remaining Mac to revoke inbound fleet link sessions and feed tokens at its next sync (live Macs relink within one sync). Click **Join fleet** (or sign in again / `velo profile join`) to clear the marker and rejoin.
- **Lost or stolen Mac:** Remove it from any device (including your iPhone), then revoke your GitHub App authorization on GitHub and sign in again on your remaining Macs and phone.

### On your iPhone

The iOS app is `com.markwai.velo` (extensions `.widgets` and `.sharing`, app group `group.com.markwai.velo`). It answers `velo://` links and still answers `mtalk://`, so a pairing code or link from a desktop that has not been migrated yet opens it. A desktop on today's build shows `velo://` pairing codes, which the old mTalk iPhone app cannot open: install the new app, or on the old app type the host and pairing code by hand. Sessions the old app already has keep working.

#### Local install (USB or home Wi-Fi)

1. Build/install Velo onto your paired iPhone (from a Mac on the same Wi-Fi or over USB):
   ```sh
   vp run update:ios
   ```
   _(Put `VELO_GITHUB_CLIENT_ID=Iv23...` in gitignored `.env.velo.local` to hide the Client ID input by default. An existing `.env.mtalk.local` with `MTALK_*` names is still read.)_
2. Open **Velo → Add environment → Sign in with GitHub** → enter the 8-character code → tap **Connect all Macs**.
3. Works on home Wi-Fi (LAN) and on 5G with VPN off (Cloudflare HTTPS). You can also remove any Mac from your fleet directly from your phone using its GitHub sign-in.

#### Over-the-air updates via TestFlight

Requires a paid Apple Developer Program membership and the one-time setup in [Part 6](#part-6--app-store-connect-one-time-checklist-for-velo).

```sh
git pull --ff-only origin main && vp run update:ios:testflight
```

- Pass `-- --clean` (`vp run update:ios:testflight -- --clean`) if native iOS pods, entitlements, or `apps/mobile/app.config.ts` changed. The script does this by itself when the generated Xcode project is for another bundle identifier, which is the case on the first run after the rename.
- Uploads can be added to **external** TestFlight groups by default. Pass `-- --internal-only` (or set `VELO_IOS_INTERNAL_ONLY=1`) to upload a build only your own team can ever install; such a build cannot be added to an external group later.
- `scripts/update-mtalk-ios.sh --testflight` reads the bundle identifier and the Xcode workspace, scheme and `.app` names from `scripts/mtalk/mobile-identity.ts`, increments a local build counter, stamps the same version and build on the app and every extension, embeds the git commit SHA, archives Release, and uploads.
- The counter is kept per bundle identifier, at `<data folder>/ios-build-number.com.markwai.velo`, so the new App Store Connect record starts its own numbering and the old app's counter (`ios-build-number`) is left alone. Set `VELO_IOS_BUILD_NUMBER` for a one-off higher number or `VELO_IOS_BUILD_STATE_FILE` to move the counter. Keep that file, or pass a higher explicit number, when uploading from another Mac: a fresh checkout cannot discover App Store Connect's latest build on its own.
- Because `ITSAppUsesNonExemptEncryption: false` is set in `app.config.ts`, builds clear processing in about 5 minutes with no export-compliance prompt. The config also declares the app's privacy manifest (`PrivacyInfo.xcprivacy`): the required-reason APIs React Native and Expo use, no tracking, no collected data.

---

## Part 5 — Ongoing Fleet Updates

1. **Primary Mac:** `vp run update:mac && scripts/mtalk/publish-mac-release.sh --skip-build`
2. **Connected Macs:** click the **Update** button at the bottom of the sidebar in the desktop app or a browser. Confirm the release tags: providers update first, then remote Macs, then **This Mac** last if every earlier step succeeded. App updates restart the app and any installed background service, interrupting running turns and terminals. Keep the `curl` installer above for first installs or manual recovery.
   - Locally built Macs can update to a published release too. **Settings → General → Update** updates this Mac alone.
   - **Settings → General** also shows the current tag and provides **Check for updates**. Only one updater runs at a time in this window.
3. **iPhone:** `vp run update:ios:testflight` (OTA via TestFlight from anywhere) or `vp run update:ios` (direct install over USB / home Wi-Fi)

---

## Part 6 — App Store Connect: one-time checklist for Velo

Everything here happens in [App Store Connect](https://appstoreconnect.apple.com) or the Apple Developer site. No script does any of it.

### A. Identifiers (Apple Developer → Certificates, Identifiers & Profiles)

`xcodebuild -allowProvisioningUpdates` with an Admin API key registers these on the first archive. If you create them by hand, they are:

- App IDs `com.markwai.velo`, `com.markwai.velo.widgets`, `com.markwai.velo.sharing`, each with **App Groups** enabled; the app also needs **Push Notifications**.
- App Group `group.com.markwai.velo`, assigned to all three.

### B. The app record

1. **Apps → + → New App**: platform iOS, bundle ID `com.markwai.velo`, SKU of your choice (e.g. `velo-ios`).
2. **Name:** the listing name must be unique across the App Store, and "Velo" is taken. Use something like **Velo Code**. The name under the icon on the phone stays **Velo**; it comes from the build, not the listing.
3. The old record for `com.markwai.mtalk` stays as it is. Stop uploading to it; expire its builds once your phone is on the new app.

### C. API key for headless uploads

In **Users and Access → Integrations → App Store Connect API → Team Keys → +**, create an **Admin** key (needed so `xcodebuild -allowProvisioningUpdates` can manage signing headlessly), save the `.p8` file with `chmod 600` at `~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8`, and add its IDs to gitignored `.env.velo.local` (`chmod 600`):

```sh
VELO_ASC_KEY_ID=<KEY_ID>
VELO_ASC_ISSUER_ID=<ISSUER_ID>
```

An existing key and `.env.mtalk.local` (`MTALK_ASC_KEY_ID`, `MTALK_ASC_ISSUER_ID`) keep working: the key belongs to the team, not to an app. Set `VELO_ASC_KEY_PATH` if the `.p8` lives somewhere else.

### D. First upload and internal testing

1. Run `vp run update:ios:testflight`.
2. **TestFlight → Internal Testing → +**: create a group with **Enable automatic distribution** checked (it can only be set when the group is created) and add your Apple ID.
3. Install the new app from the TestFlight app on your iPhone, pair it once (**Settings → Sharing & access** on a Mac shows a pairing code), then delete the old mTalk app.

### E. Test Information (TestFlight → Test Information)

Required before any external tester can be added.

- **Beta App Description:** what a tester should know, for example: "Velo is the companion to the Velo desktop app for coding agents. It connects to a Velo server running on your own Mac or Linux machine, over your local network, Tailscale or a tunnel you set up, so you can follow, steer and start agent threads from your phone. It needs a Velo server to connect to; it has no account and no hosted backend."
- **Feedback Email**, and a **Privacy Policy URL** if the form asks for one (the README's privacy section works).
- **Beta App Review Information → Sign-in required:** No. There is no account. Put the way in under **Review Notes**.
- **Review Notes**, covering the three things a reviewer will ask about:
  - _What it is:_ "A self-hosted companion client. The app only talks to a server the user runs themselves; nothing is sent to us or to any third party, and there is no analytics."
  - _How to try it without a server of your own:_ give the reviewer a working environment. Start a throwaway Velo server you control (a spare Mac or VM with a demo project and no personal data), expose it with the Cloudflare tunnel from Part 3, create a pairing code that lasts through the review (`velo auth pairing create`), and paste the pairing link in the notes with the steps: "Open the app → Add environment → paste this link → open the demo thread and send a message." Leave that server running until the build is approved.
  - _Why these are declared:_ "`UIBackgroundModes: audio` — the app reads agent replies aloud and plays in-thread video picture in picture; both must keep playing when the app is in the background or the phone is locked. `NSAllowsArbitraryLoads` — users connect to their own servers by LAN IP address or `.local` name, which cannot have a public TLS certificate; connections to public hosts use HTTPS."

### F. External testers

1. **TestFlight → External Testing → +**: create a group.
2. Add the build. The first build of a version goes through **Beta App Review** (usually about a day).
3. Invite testers by email, or turn on a **Public Link** (set a tester limit) and share it.
4. Keep the version (`CFBundleShortVersionString`, `0.0.1` unless `VELO_MOBILE_VERSION` is set) the same from build to build. A new build of an already-approved version usually skips the full review; raising the version sends the next build through it again.

### G. GitHub sign-in for outside testers

Fleet sign-in is optional: pairing by code or QR needs no GitHub account. If you bake a Client ID into the build (`VELO_GITHUB_CLIENT_ID`), it is **your** GitHub App, and an outside tester can only use it if that app is installable by **Any account** (GitHub → Settings → Developer settings → GitHub Apps → Advanced → Make public). Its name is shown on GitHub's authorization page, so rename it if it still says mTalk. Otherwise leave the Client ID out of beta builds; a tester who wants a fleet then follows Part 1 with their own app and types its Client ID in.
