// One "window": asks for the same account's status the way extension.js does. The fake Claude below renews the
// login with a one-use key and, when its key was used already, signs the account out (as Claude does).
const fs = require('fs');
const path = require('path');
const { once } = require('../../once');
const [, , dir, account, mode] = process.argv;
const file = path.join(account, 'login.json');
const server = path.join(account, 'server-key');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fakeClaude() {
  const login = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!login.key) return { loggedIn: false };
  if (login.fresh) return { loggedIn: true };
  await sleep(200); // the renewal request
  let next = { key: '' };
  if (fs.readFileSync(server, 'utf8') === login.key) {
    next = { key: `k-${process.pid}`, fresh: true };
    fs.writeFileSync(server, next.key);
  }
  await sleep(100);
  fs.writeFileSync(file, JSON.stringify(next));
  fs.appendFileSync(path.join(account, 'runs'), 'x');
  return { loggedIn: Boolean(next.key) };
}
const start = Number(process.argv[5]);
(async () => {
  await sleep(Math.max(0, start - Date.now()));
  const r = mode === 'locked' ? await once({ dir, configDir: account, kind: 'status', maxAgeMs: 60000, job: fakeClaude, lock: { dir: path.join(dir, 'locks') } }) : await fakeClaude();
  process.stdout.write(JSON.stringify(r));
})();
