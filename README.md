# Wrecking Orbit server

`public/index.html` is your game, patched so it can no longer write scores or moderator data itself.
`server.js` (Express, runs on Render) is now the only thing that can.

## What changed

| Before | Now |
|---|---|
| Browser wrote scores straight to Firebase, so `submitGlobalScore(1e12)` in the console worked | Browser asks the server. The server checks who you are, rejects impossible scores and writes the score itself. |
| Display name on the leaderboard came from the browser | Name comes from your verified login |
| Mod menu "unlock" and every ban/delete were checked in the browser | `/api/admin/login` checks your password (stored only in Render) and that you are an owner or moderator. Every action is re-checked on the server and limited to an allow-list of paths. |
| Owner "Verify" panel used a pasted database secret | Uses the same admin password |
| One-time lifetime bonus was claimed by the browser | Server grants it once per account, and only accepts that exact score after granting it |

Changing `modUnlocked`, `isModKey`, `sess` and so on in the console now only changes what the page *shows*. The server ignores it.

## Setup (about 10 minutes)

1. **Firebase service account.** Firebase console > Project settings > Service accounts > *Generate new private key*. Keep the downloaded JSON private (never put it in the game or on GitHub).
2. **Put this folder on GitHub** (a private repo is fine) and make a new **Web Service** on Render from it. Or use *Blueprint* and it reads `render.yaml`. Build: `npm install`. Start: `npm start`.
3. **Environment variables on Render:**
   - `FIREBASE_SERVICE_ACCOUNT` = the whole contents of the JSON file
   - `MOD_PASSWORD` = the password you type to unlock the mod menu (pick a new, long one)
   - `OWNERS` = `duck` (comma separated for more owners)
   - `TOKEN_SECRET` = any long random string (Blueprint generates it)
   - optional: `FIREBASE_DB_URL`, `SCORE_LIMITS`
4. **Lock the database.** Firebase console > Realtime Database > Rules. Merge in the nodes from `firebase-rules-patch.json` and publish. **This step is what makes it secure.** Until you do it, someone could still write to the database directly with the public API key.
5. **Play from the Render URL.** The server serves the game, so open `https://<your-service>.onrender.com/`. If you host the HTML somewhere else, add `<script>window.WO_API_BASE='https://<your-service>.onrender.com'</script>` before the game script and set CORS yourself.

## Using the mod menu

Sign in as an owner or moderator, open Build > Mod menu and type the `MOD_PASSWORD`. Unlock lasts 2 hours. 5 wrong tries locks that account out for 15 minutes. Only owners can add moderators or verify people.

## Honest limits

- The server cannot watch the game being played, so it cannot prove a score was earned. It makes cheating far harder: no console edits, no impossible scores, no name faking, and it limits points per second of play. Someone patient could still submit a score just under the limits.
- **Tune the limits.** The per-mode caps at the top of `app.js` (`DEFAULT_LIMITS`) are my best guesses. If real players get rejected, the Render log shows `score rejected: <user> <mode> <score> budget <n>`. Raise the numbers there, or set `SCORE_LIMITS` like `{"endless":{"max":5000000}}`.
- Coins, skins and level progress are still stored in each player's browser, so a player can edit their own coins. That only affects their own game, not the leaderboards.
- The free Render plan sleeps after inactivity, so the first score after a quiet spell can be slow.

Run `npm test` for the server checks (no Firebase needed).
