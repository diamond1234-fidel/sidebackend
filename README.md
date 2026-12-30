# Side by Side race server

Keeps the rooms, the clock, the places and the scoreboard. The game page stays on Vercel.

## Put it online with Render

1. **Put the files on GitHub.** Go to github.com, make a new repository called `side-by-side-server`, choose "uploading an existing file", and drag in `server.js`, `package.json`, `package-lock.json` and `render.yaml`. Upload the files themselves, not the folder or the zip. Commit.
2. **Make the server.** Go to render.com, sign in with GitHub, then New > Web Service, and pick that repository.
3. **Fill in the settings:**
   - Language: Node
   - Region: the one closest to the players
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: Free
4. Press the deploy button and wait until it says Live.
5. **Check it.** Open the address Render shows at the top, like `https://side-by-side-server.onrender.com`. You should see `{"ok":true,"name":"Side by Side race server","rooms":0,"people":0}`.

That address goes in the game's `config.js` as `SERVER`.

## If it runs on Vercel

- `vercel.json` sets the region. `lhr1` is London. Pick the one closest to the players.
- Vercel closes every connection after a few minutes. The game moves to a new connection before that happens.
- When it's busy, Vercel may run a second copy of the server. The game keeps trying until it reaches the copy with your room, but a very busy night can still cause drops. Render or another always-on host doesn't have this problem.

## Good to know

- Run one copy only. Rooms live in that copy's memory, so two copies would split them.
- Updating the server restarts it. Players reconnect by themselves, and their game brings the room back.
- Any host that keeps a Node program running works too: `npm install`, then `npm start`. It uses the port in `PORT`, or 8080.
- Optional: set `ORIGIN` to your game's address, like `https://sidetoside-pi.vercel.app`, so other websites can't use your server. Leave it out until everything works.

## Try it on your computer

With Node 20 or newer: `npm install`, `npm start`, then open http://localhost:8080
