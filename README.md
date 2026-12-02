# Survive or Die – relay server

A small Node.js server for online games. The GameMaker game is the host. Players join on their phones at this server's web address with a 4-letter room code.

## Deploy on Render

1. Put this folder in a GitHub repository. Upload `package.json`, `server.js`, `README.md` and the `public` folder.
2. In Render, choose **New → Web Service** and pick that repository.
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance type:** Free
3. After it deploys, open `https://<your-service>.onrender.com/health`. It should say `ok`.

Players join at `https://<your-service>.onrender.com`.

## Voice chat relay (needed for phones on mobile data)

Voice goes phone to phone. Some networks (most mobile data) block that, so those phones need a relay.
Free option: Cloudflare Realtime TURN (first 1,000 GB a month free).

1. In the Cloudflare dashboard: Realtime > TURN Server > Create. Name it, then copy the TURN key's **ID** and its **secret** (the secret is shown only once; it is not a Cloudflare API token).
2. In Render: the service > Environment > add `CF_TURN_KEY_ID` (the key ID, 32 letters and numbers) and `CF_TURN_TOKEN` (the key's secret). Save; Render restarts.
3. The log shows `Voice relay: Cloudflare logins ready` when it works.

Any other TURN relay works with `TURN_URLS` plus `TURN_USER` / `TURN_PASS` (or `TURN_SECRET`).
