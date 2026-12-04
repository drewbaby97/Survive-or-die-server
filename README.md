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

## Show the host's screen on the phones (live stream)

The host's screen can play live at the top of every phone's game page.

1. Host an online game. In the game press **ESC > SOUND > STREAM TO PHONES**. Chrome or Edge opens this server's
   `/stream` page with the room's code and secret key (they are after the `#`, so they never reach the server log).
2. Click **START SHARING**. For the game's sound too, pick **Entire screen** and switch on **Also share system
   audio** (Windows only sends sound for the entire screen; Firefox and Safari send no sound).
3. Go back to the game and keep that tab open. **SEND A TEST PICTURE** checks the phones without the game.

On the phones the video is on by default; the TV button in the header hides it. It starts muted (**TAP FOR SOUND**),
shrinks to a strip on the player's turn and fills the screen when the phone is turned sideways.

The video goes straight from the host PC to each phone (WebRTC, one copy per phone, so more phones use more
upload; pick **Low** quality if phones stutter). Phones that can't connect directly use the same relay as voice
chat (`CF_TURN_KEY_ID` / `CF_TURN_TOKEN` above), so set that up for players on mobile data.
