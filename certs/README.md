# Local HTTPS certificates

Operations Hub can serve **HTTP and HTTPS together**. HTTPS needs a server cert signed by a local CA that you install once on each PC/phone.

## Generate

From the project root (include every LAN IP / hostname clients will type):

```bash
python tools/gen_local_ca.py --host 192.168.29.193 --host localhost --host 127.0.0.1
```

Creates:

| File | Purpose |
|------|---------|
| `ca.crt` / `ca.key` | Local CA (install **`ca.crt`** on devices; keep `ca.key` private) |
| `cert.pem` / `key.pem` | Server cert used by `run.py` |

Re-run with new `--host` values when the LAN IP changes (reuses the CA unless `--force-ca`).

## Run with HTTPS

With `cert.pem` and `key.pem` present, `python run.py` serves:

- HTTP on `APP_PORT` (default Waitress)
- HTTPS on `APP_SSL_PORT` (default `5443`)

Optional `.env`:

```env
APP_SSL_CERT=certs/cert.pem
APP_SSL_KEY=certs/key.pem
APP_SSL_PORT=5443
PUBLIC_BASE_URL=https://192.168.29.193:5443
```

## Install CA — Windows

1. Open `ca.crt`
2. Install Certificate → **Local Machine**
3. Place in **Trusted Root Certification Authorities**
4. Restart Chrome, open `https://<host>:5443`

## Install CA from the app (recommended)

1. On the phone, open HTTP login (not HTTPS), e.g. `http://<LAN-IP>:5000/trust`
2. Tap **Download CA certificate** (or use the link on the login page)
3. Install it as a **CA certificate** when Android prompts (or via Settings → Security → …)
4. In **Chrome**, open `https://<LAN-IP>:5443` → confirm lock icon → **Install app**

Routes: `/trust` (instructions) and `/ca.crt` (file download). Use HTTP for the download so a cert warning doesn’t block you.

## Install CA — Android (Chrome PWA) manual

1. Copy `ca.crt` to the phone
2. Settings → Security → Encryption & credentials → **Install a certificate** → **CA certificate**
3. Select `ca.crt` (screen lock usually required; “Network may be monitored” is expected)
4. In **Chrome**, open `https://<LAN-IP>:5443` (must match a `--host` SAN)
5. Confirm a normal lock icon (no warning)
6. Remove any old HTTP home-screen shortcut, then **Install app**

Use Chrome. Some browsers ignore user-installed CAs.

## Security

Do not commit `*.pem`, `*.key`, or `*.crt` (gitignored). Treat `ca.key` like a password: anyone with it can mint trusted certs for your LAN.
