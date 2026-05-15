# derp-sync

A Cloudflare Worker that keeps your WARP split tunnel exclusion list in sync with Tailscale's DERP relay infrastructure.

## Background

Cloudflare WARP and Tailscale do not coexist well by default. When WARP is active, it intercepts traffic destined for Tailscale's DERP relay servers, preventing Tailscale from establishing fallback relay connections. This manifests as DERP servers being reported as unreachable in `tailscale netcheck`, degrading peer connectivity over time.

The fix is to add Tailscale's DERP node IPs to WARP's split tunnel exclusion list so that traffic to those addresses bypasses WARP entirely. The problem is that Tailscale's DERP infrastructure spans many cloud providers and the IP list changes periodically — maintaining it by hand is not sustainable.

This Worker solves that by running on a daily cron schedule, fetching the current DERP map directly from Tailscale, and atomically updating the WARP exclusion list via the Cloudflare API. It preserves any existing exclusions you have configured and only manages entries it owns (tagged `tailscale-derp` in the description).

It also exposes an HTTP endpoint so you can trigger a sync manually at any time.

---

## Prerequisites

- [Node.js](https://nodejs.org) (v18 or later)
- A Cloudflare account with Zero Trust / WARP configured
- Two Cloudflare API tokens (see below)

---

## API Tokens

Create both tokens at **Cloudflare Dashboard → My Profile → API Tokens → Create Token → Create Custom Token**.

### 1. Wrangler token (deploy-time)

Used locally by Wrangler to deploy the Worker. Set this as the `CLOUDFLARE_API_TOKEN` environment variable or let `wrangler login` handle authentication via browser.

| Permission | Level |
|---|---|
| Workers Scripts: Edit | Account |
| Account Settings: Read | Account |

### 2. Runtime token (used by the Worker itself)

Stored as a Worker secret. Used at runtime to read and update the WARP split tunnel exclusion list.

| Permission | Level |
|---|---|
| Zero Trust: Edit | Account |

---

## Deployment

### 1. Install Wrangler

```bash
brew install node        # skip if Node is already installed
npm install -g wrangler
wrangler login           # opens browser to authenticate
```

### 2. Clone the repo and install dependencies

```bash
git clone <your-repo-url>
cd derp-sync
```

### 3. Set Worker secrets

```bash
wrangler secret put CF_API_TOKEN    # paste your runtime token
wrangler secret put CF_ACCOUNT_ID   # your Cloudflare account ID
```

Your account ID can be found in the Cloudflare dashboard URL, or by running:

```bash
curl -s -H "Authorization: Bearer $CF_API_TOKEN" \
  https://api.cloudflare.com/client/v4/accounts | jq -r '.result[].id'
```

If you want to target a specific WARP device policy rather than the default one, also set:

```bash
wrangler secret put CF_POLICY_ID
```

### 4. Deploy

```bash
wrangler deploy
```

Wrangler will deploy the Worker and register the cron trigger. You should see it appear under **Workers & Pages** in the Cloudflare dashboard.

---

## Usage

### Cron

The Worker runs automatically every day at **02:00 UTC**. You can adjust the schedule in `wrangler.toml`:

```toml
[triggers]
crons = ["0 2 * * *"]
```

### Manual trigger

```bash
curl https://derp-sync.<your-subdomain>.workers.dev/sync
```

Returns JSON confirming how many entries were preserved and how many are Tailscale-managed:

```json
{
  "ok": true,
  "preserved": 18,
  "managed": 182
}
```

---

## How it works

1. Fetches the Tailscale DERP map from `https://controlplane.tailscale.com/derpmap/default`
2. Extracts all IPv4 (`/32`) and IPv6 (`/128`) node addresses
3. Fetches the current WARP split tunnel exclusion list
4. Strips any entries previously written by this Worker (identified by the `tailscale-derp` description prefix)
5. Rebuilds the list: preserved entries + static Tailscale ranges + fresh DERP node IPs
6. Pushes the updated list back via a single `PUT` to the Cloudflare API
