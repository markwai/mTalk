# Multi-Mac Fleet & iOS Setup Runbook

End-to-end guide to install mTalk across multiple Macs (including mixed work/personal networks) and connect your iPhone with **zero hosted mTalk server**, **zero Clerk**, and **no VPN toggling**.

---

## Part 1 — One-Time Account Setup (~3 minutes)

### 1. Create your private config repo (`mtalk-config`)

Open `https://github.com/new?name=mtalk-config&visibility=private` and create the empty private repository.

- This repo holds only non-secret metadata (`profile.json`, `environments/<envId>.json`, `removed/<envId>.json`, `usage-host.json`, `search-host.json`, `repos.json`).
- Tunnel tokens, Cloudflare API tokens, and DPoP session keys **never** leave local `~/.mtalk/` storage.
- Fleet auth exchanges verify `X-OAuth-Client-Id` on GitHub `/user` so only tokens issued by your fleet's GitHub App are trusted (PATs, `gh` CLI tokens, and other apps are rejected with HTTP 403).

### 2. Create one free GitHub App (Device Flow)

Open `https://github.com/settings/apps/new` and configure:

- **GitHub App name:** any unique name (e.g. `<yourhandle>-mtalk-fleet`)
- **Homepage URL:** `https://github.com/markwai/mTalk`
- **Webhook:** **Uncheck Active** (no webhook server needed)
- **Enable Device Flow:** **Check**
- **Repository permissions → Contents:** **Read and write**
- **Where can this GitHub App be installed?** _Only on this account_ (or _Any account_ if sharing)

After creating the app:

1. Copy its public **Client ID** (`Iv23...`) — this is public, not a secret.
2. Install the app on your GitHub account selecting **Only select repositories → `mtalk-config`**.

### 3. Create one scoped Cloudflare API Token

In Cloudflare Dashboard → **My Profile → API Tokens → Create Custom Token**:

- **Account → Cloudflare Tunnel → Edit**
- **Zone → DNS → Edit** (scoped to your domain)

Keep this token in your password manager (used once per Mac when provisioning its tunnel).

---

## Part 2 — Install `/Applications/mTalk.app` on All Macs

### Fast path (build once on your fastest Mac, 5-second install on every other Mac)

1. On your primary/fastest Mac:

   ```sh
   cd ~/Documents/mTalk
   vp run update:mac          # updates this Mac's /Applications/mTalk.app
   vp run release:mac         # uploads mTalk-darwin-arm64.tar.gz + SHA256SUMS to a GitHub Release
   ```

   _(If `release/mac-arm64/mTalk.app` was just built by `update:mac`, skip rebuilding with `scripts/mtalk/publish-mac-release.sh --skip-build`.)_

2. For the first install on every other Mac (no Vite+/Node build tools needed):
   ```sh
   curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/install-mac-release.sh | sh
   ```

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

Open **mTalk → Settings → Environments** on each Mac:

1. **Personal Cloudflare Tunnel:**
   - Choose **Auto-provision via Cloudflare API**.
   - Enter your **Cloudflare API token**, your **base domain** (e.g. `example.com`), and a unique **machine slug** (e.g. `studio`, `laptop`, `mini`).
   - Click **Enable Cloudflare Tunnel**. mTalk creates a single-level subdomain `https://mtalk-<slug>.<domain>` (covered by Cloudflare's free Universal SSL), configures ingress to `http://127.0.0.1:4773`, saves the tunnel token strictly in `~/.mtalk/userdata/secrets/`, and starts `cloudflared`.
   - _(CLI equivalent: `mtalk tunnel setup --api-token <CF_TOKEN> --domain <domain> --slug <slug>`)_

2. **GitHub Fleet Profile (`mtalk-config`):**
   - Enter your public **GitHub App Client ID** (`Iv23...`) and click **Sign in with GitHub**.
   - Enter the 8-character device code in the browser.
   - mTalk auto-discovers `<username>/mtalk-config`, publishes `environments/<envId>.json` (with `cloudflare`, `tailscale`, and `lan` endpoints), and syncs every 5 minutes.
   - _(CLI equivalent: `mtalk profile login --client-id <Iv23...>`)_

_(Optional)_ On a headless or always-on Mac where you want mTalk running even when the Desktop GUI is closed:

```sh
mtalk service install
```

---

## Part 4 — Automatic Fleet Links, Search Host, and Connecting Your App

### Automatic peer links & fleet search (zero clicks on Macs)

Once two or more Macs are signed into the same GitHub App and `mtalk-config` repo:

- **Automatic peer links:** Every fleet Mac automatically links out (full access) to every other reachable fleet Mac on server start, when a new Mac joins the fleet, and on every periodic sync (~5 min). Existing hand-made fenced links keep their access level, offline Macs are skipped and retried, and links revoked on the receiving side heal at the next sync.
- **Per-Mac switch:** Toggle **Fleet links on this Mac** in **Settings → Environments** to turn fleet linking on or off for that Mac.
- **Automatic search host:** When no search host is set, a fleet Mac automatically writes the lowest eligible `environmentId` (new-build Mac with a credential-safe Tailscale or Cloudflare endpoint) to `search-host.json`, flagged automatic. You can override it explicitly or switch back with **Use automatic**.

### Connect the desktop/web app to your other Macs

Open **Settings → Environments → Your mTalk Fleet** and click **Connect all** (or **Connect** on individual Macs):

- Registers every published route per Mac (`LAN` → `Tailscale` → `Cloudflare HTTPS`) in this client app, so traffic stays local at home and automatically switches to Cloudflare HTTPS away from home.
- Peer links are handled automatically in the background and appear as **Linked via fleet** in Linked environments and the Environments map.

### Removing a Mac (or handling a lost/stolen Mac)

- **Remove a Mac:** Click **Remove this Mac from fleet** or **Remove** on any Mac's row in **Settings → Environments** (desktop/web or iPhone), or run `mtalk profile remove [--environment-id <id>]`. Signing out (`Sign out` / `mtalk profile logout`) also removes this Mac from the fleet.
- Removal writes `removed/<envId>.json` first, deletes `environments/<envId>.json`, unlinks outbound fleet links, and causes every remaining Mac to revoke inbound fleet link sessions and feed tokens at its next sync (live Macs relink within one sync). Click **Join fleet** (or sign in again / `mtalk profile join`) to clear the marker and rejoin.
- **Lost or stolen Mac:** Remove it from any device (including your iPhone), then revoke your mTalk GitHub App authorization on GitHub and sign in again on your remaining Macs and phone.

### On your iPhone

#### Local install (USB or home Wi-Fi)

1. Build/install mTalk onto your paired iPhone (from a Mac on the same Wi-Fi or over USB):
   ```sh
   vp run update:ios
   ```
   _(Pass `EXPO_PUBLIC_MTALK_GITHUB_CLIENT_ID=Iv23...` or put it in gitignored `.env.mtalk.local` to hide the Client ID input by default.)_
2. Open **mTalk → Add environment → Sign in with GitHub** → enter the 8-character code → tap **Connect all Macs**.
3. Works on home Wi-Fi (LAN) and on 5G with VPN off (Cloudflare HTTPS). You can also remove any Mac from your fleet directly from your phone using its GitHub sign-in.

#### Over-the-air updates via TestFlight (works off home Wi-Fi, no Apple review)

Requires a paid Apple Developer Program membership.

**One-time setup:**

1. In [App Store Connect](https://appstoreconnect.apple.com) → **Apps → + → New App**, create an iOS app linked to `com.markwai.mtalk` (the App Store Connect listing name must be globally unique; the home-screen label on your iPhone stays **mTalk**).
2. In that app's **TestFlight** tab → **Internal Testing → +**, create a group with **Enable automatic distribution** checked (can only be set at group creation) and add your Apple ID.
3. In **Users and Access → Integrations → App Store Connect API → Team Keys → +**, create an **Admin** key (needed so `xcodebuild -allowProvisioningUpdates` can manage signing headlessly), save the `.p8` file with `chmod 600` at:
   ```sh
   ~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8
   ```
   and add its IDs to gitignored `.env.mtalk.local` (`chmod 600`):
   ```sh
   MTALK_ASC_KEY_ID=<KEY_ID>
   MTALK_ASC_ISSUER_ID=<ISSUER_ID>
   ```
   _(Optional: set `MTALK_ASC_KEY_PATH` if the `.p8` lives somewhere else. To upload from another Mac in your fleet, copy the `.p8` file and those two lines in `.env.mtalk.local`.)_
4. Run `vp run update:ios:testflight` once, install Apple's **TestFlight** app on your iPhone, accept the invite email when Apple finishes processing (~5–15 min on the first build), install **mTalk**, and enable **Automatic Updates** for it inside TestFlight.

**Pushing future updates (100% CLI, headless):**

```sh
git pull --ff-only origin main && vp run update:ios:testflight
```

- Pass `-- --clean` (`vp run update:ios:testflight -- --clean`) if native iOS pods, entitlements, or `apps/mobile/app.config.ts` changed.
- `scripts/update-mtalk-ios.sh --testflight` increments a local build counter across `mTalk` and its extensions, embeds the git commit SHA, archives Release, and uploads with `testFlightInternalTestingOnly=true`. The counter lives at `~/.mtalk/ios-build-number`, seeds itself from the existing local app build when first used, and survives `--clean` prebuilds. When this Mac has the existing generated iOS project, the first counter value continues above its existing TestFlight build. Set `MTALK_IOS_BUILD_NUMBER` for a one-off higher number or `MTALK_IOS_BUILD_STATE_FILE` to move the counter. Keep that state file or pass a higher explicit number when uploading from another Mac, since a fresh checkout cannot discover App Store Connect's latest build on its own. Because `ITSAppUsesNonExemptEncryption: false` is set in `app.config.ts`, builds clear processing in ~5 minutes with no manual prompts and install automatically over cellular or any Wi-Fi.

---

## Part 5 — Ongoing Fleet Updates

1. **Primary Mac:** `vp run update:mac && scripts/mtalk/publish-mac-release.sh --skip-build`
2. **Connected Macs:** click the **Update** button at the bottom of the sidebar in the desktop app or a browser. Confirm the release tags: providers update first, then remote Macs, then **This Mac** last if every earlier step succeeded. App updates restart the app and any installed background service, interrupting running turns and terminals. Keep the `curl` installer above for first installs or manual recovery.
   - Locally built Macs can update to a published release too. **Settings → General → Update** updates this Mac alone.
   - **Settings → General** also shows the current tag and provides **Check for updates**. Only one updater runs at a time in this window.
3. **iPhone:** `vp run update:ios:testflight` (OTA via TestFlight from anywhere) or `vp run update:ios` (direct install over USB / home Wi-Fi)
