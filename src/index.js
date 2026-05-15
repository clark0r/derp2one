/**
 * Tailscale DERP → Cloudflare WARP Split Tunnel Sync
 *
 * Runs on a cron schedule. Fetches the Tailscale DERP map, builds an
 * updated exclusion list, and pushes it to the WARP default device policy.
 *
 * Required Worker secrets (set via wrangler secret put or the dashboard):
 *   CF_API_TOKEN   - Cloudflare API token with Zero Trust: Edit permission
 *   CF_ACCOUNT_ID  - Cloudflare account ID
 *
 * Optional secret:
 *   CF_POLICY_ID   - Custom device policy ID. Omit to target the default policy.
 */

const DERP_MAP_URL = "https://controlplane.tailscale.com/derpmap/default";
const DERP_TAG = "tailscale-derp";

// Static Tailscale ranges — always kept in the exclusion list alongside
// the dynamic DERP node IPs.
const STATIC_ENTRIES = [
  { address: "100.64.0.0/10",       description: `${DERP_TAG}: Tailscale CGNAT range` },
  { address: "199.165.136.0/24",    description: `${DERP_TAG}: Tailscale control plane` },
  { address: "192.200.0.0/24",      description: `${DERP_TAG}: Tailscale control plane` },
  { address: "2606:B740:49::/48",   description: `${DERP_TAG}: Tailscale control plane v6` },
  { address: "2606:B740:1::/48",    description: `${DERP_TAG}: Tailscale control plane v6` },
  { address: "fd7a:115c:a1e0::/48", description: `${DERP_TAG}: Tailscale network v6` },
];

// ── Helpers ──────────────────────────────────────────────────────────────────

function cfBase(accountId, policyId) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/devices/policy`;
  return policyId ? `${base}/${policyId}/exclude` : `${base}/exclude`;
}

async function cfFetch(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });

  const body = await res.json();

  if (!res.ok || !body.success) {
    const errors = JSON.stringify(body.errors ?? body);
    throw new Error(`API error ${res.status} at ${url}: ${errors}`);
  }

  return body;
}

// ── Core sync logic ───────────────────────────────────────────────────────────

async function sync(env) {
  const { CF_API_TOKEN, CF_ACCOUNT_ID, CF_POLICY_ID } = env;

  if (!CF_API_TOKEN) throw new Error("CF_API_TOKEN secret is not set");
  if (!CF_ACCOUNT_ID) throw new Error("CF_ACCOUNT_ID secret is not set");

  const excludeUrl = cfBase(CF_ACCOUNT_ID, CF_POLICY_ID ?? null);
  console.log(`Targeting: ${excludeUrl}`);

  // 1. Fetch DERP map
  console.log("Fetching Tailscale DERP map...");
  const derpRes = await fetch(DERP_MAP_URL);
  if (!derpRes.ok) throw new Error(`Failed to fetch DERP map: ${derpRes.status}`);
  const derpMap = await derpRes.json();

  const dynamicEntries = [];
  for (const region of Object.values(derpMap.Regions ?? {})) {
    for (const node of region.Nodes ?? []) {
      if (node.IPv4 && node.IPv4 !== "none") {
        dynamicEntries.push({
          address: `${node.IPv4}/32`,
          description: `${DERP_TAG}: DERP relay node (${region.RegionCode})`,
        });
      }
      if (node.IPv6 && node.IPv6 !== "none") {
        dynamicEntries.push({
          address: `${node.IPv6}/128`,
          description: `${DERP_TAG}: DERP relay node v6 (${region.RegionCode})`,
        });
      }
    }
  }
  console.log(`Found ${dynamicEntries.length} DERP node addresses`);

  // 2. Fetch current exclusion list
  console.log("Fetching current WARP exclusion list...");
  const current = await cfFetch(excludeUrl, CF_API_TOKEN);
  const existingEntries = current.result ?? [];

  // 3. Strip previously managed entries, preserve everything else
  const preserved = existingEntries.filter(
    (e) => !(e.description ?? "").toLowerCase().includes(DERP_TAG)
  );
  console.log(`Preserving ${preserved.length} existing non-DERP entries`);

  // 4. Merge and push
  const payload = [...preserved, ...STATIC_ENTRIES, ...dynamicEntries];
  console.log(`Pushing ${payload.length} total entries (${STATIC_ENTRIES.length + dynamicEntries.length} Tailscale-managed)...`);

  await cfFetch(excludeUrl, CF_API_TOKEN, {
    method: "PUT",
    body: JSON.stringify(payload),
  });

  console.log("Done. Split tunnel exclusions updated successfully.");
  return { preserved: preserved.length, managed: STATIC_ENTRIES.length + dynamicEntries.length };
}

// ── Entry points ──────────────────────────────────────────────────────────────

export default {
  // Cron trigger
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sync(env));
  },

  // HTTP trigger — lets you kick it manually via a GET request
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== "/sync") {
      return new Response("Send a GET to /sync to trigger manually", { status: 200 });
    }
    try {
      const result = await sync(env);
      return new Response(JSON.stringify({ ok: true, ...result }), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      console.error(err);
      return new Response(JSON.stringify({ ok: false, error: err.message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  },
};
