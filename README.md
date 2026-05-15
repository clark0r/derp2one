# derp2one
sync tailscale derp servers to your cloudflare one exclusion list

# Set secrets (one-time)
wrangler secret put CF_API_TOKEN
wrangler secret put CF_ACCOUNT_ID
# wrangler secret put CF_POLICY_ID  # only if using a custom policy

# Deploy
wrangler deploy
