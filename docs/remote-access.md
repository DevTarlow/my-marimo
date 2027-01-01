# Remote Access (Tailscale Serve or Cloudflare Tunnel)

My Marimo stays local-first by default (`http://127.0.0.1:3456`). To use it away from home without opening router ports, put **your own** private HTTPS proxy in front of the loopback server:

- **Tailscale Serve** — simplest private setup (no domain required; only devices on your tailnet can reach it).
- **Cloudflare Tunnel + Access** — great if you already use a domain on Cloudflare.

No tunnel daemons or credentials are bundled inside My Marimo.

## How security works

When My Marimo sees proxy headers (`X-Forwarded-For`, `CF-Connecting-IP`, `Tailscale-User-Login`, `X-Real-IP`, or `Forwarded`), it automatically treats the request as remote:

1. **Origin check:** Add your `https://...` hostname to `MARIMO_ALLOWED_ORIGINS` so browser requests are allowed.
2. **Device pairing:** Remote clients must pair with a single-use 6-digit code generated on the host machine under **Settings → Phone Access**. Paired devices receive an `HttpOnly; Secure; SameSite=Lax` cookie hashed in `data/lan-devices.json` and can be revoked anytime.
3. **Host-only admin routes:** Runtime controls, LAN toggle, raw MCP config editing, voice uploads, and pairing management remain loopback-only.

Keep `HOST` on `127.0.0.1` so the unauthenticated loopback port is never exposed directly to your network or the internet.

---

## Option A: Tailscale Serve

1. Start My Marimo with your Tailscale HTTPS origin allowed:

   ```bash
   MARIMO_ALLOWED_ORIGINS="https://<machine>.<tailnet>.ts.net" npm start
   ```

2. Proxy your tailnet HTTPS URL to the local server (leave self-signed LAN HTTPS **off** in Settings — Tailscale provides valid TLS):

   ```bash
   tailscale serve --bg http://127.0.0.1:3456
   ```

   *(Exact `tailscale serve` flags can vary slightly across Tailscale versions; the goal is forwarding `https://<machine>.<tailnet>.ts.net` to `http://127.0.0.1:3456`.)*

3. On the **host computer** (`http://127.0.0.1:3456`), open **Settings → Phone Access → Start pairing** to generate a 6-digit code.
4. Open `https://<machine>.<tailnet>.ts.net` on your phone or laptop and enter the code.

To stop exposing it later: `tailscale serve --https=443 off` (or `tailscale serve reset`).

---

## Option B: Cloudflare Tunnel + Access

1. Create a tunnel in Cloudflare Zero Trust (or with `cloudflared`) pointing your chosen hostname (for example, `https://marimo.yourdomain.com`) to:

   ```text
   http://127.0.0.1:3456
   ```

   Cloudflare Tunnel forwards WebSockets (`/ws/omni`) over HTTPS automatically.

2. Add a **Cloudflare Access** application protecting that hostname (for example, allow only your own email address). Treat Access as your outer gate and My Marimo's 6-digit pairing code as your inner device token.

3. Start My Marimo with that origin allowed:

   ```bash
   MARIMO_ALLOWED_ORIGINS="https://marimo.yourdomain.com" npm start
   ```

   If you run multiple remote hostnames (for instance, both Tailscale and Cloudflare), separate them with commas:

   ```bash
   MARIMO_ALLOWED_ORIGINS="https://marimo.yourdomain.com,https://<machine>.<tailnet>.ts.net" npm start
   ```

4. On the **host computer** (`http://127.0.0.1:3456`), open **Settings → Phone Access → Start pairing** to generate a 6-digit code.
5. Open `https://marimo.yourdomain.com` on your phone, sign in through Cloudflare Access, and enter the 6-digit code.

---

## Quick checklist

- Always use the `https://` URL on mobile — browsers block microphone and camera access on plain HTTP.
- You do **not** need to enable same-Wi-Fi self-signed LAN HTTPS (`:9530`) when using Tailscale Serve or Cloudflare Tunnel.
- If API calls return `403 Origin not allowed`, double-check that `MARIMO_ALLOWED_ORIGINS` matches the exact `https://hostname` in your browser address bar (no trailing slash).
- If voice/video connects to the page but fails to start a call, confirm your proxy forwards WebSocket upgrades on `/ws/omni`.
- Revoke any lost device anytime under **Settings → Phone Access → Paired Devices** on the host computer.
