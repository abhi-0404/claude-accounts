// One "window": asks for the same account's status the way extension.js does. The fake Claude below renews the
// login with a one-use key and, when its key was used already, signs the account out (as Claude does).
const fs = require('fs');
const path = require('path');
const { once } = require('../../once');
const [, , dir, account, mode] = process.argv;
const file = path.join(account, 'login.json');
const server = path.join(account, 'server-key');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Without the lock ("open") five windows read and write these files at once: each write replaces the file in one
// step (as Claude does), so no window reads half a file; on Windows a read or a rename can be refused for a moment.
const again = (fn) => {
  for (let i = 0; ; i += 1) {
    try {
      return fn();
    } catch (e) {
      if (i >= 50 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      const until = Date.now() + 10;
      while (Date.now() < until);
    }
  }
};
const read = (f) => again(() => fs.readFileSync(f, 'utf8'));
const write = (f, text) => {
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  again(() => fs.renameSync(tmp, f));
};
async function fakeClaude() {
  const login = JSON.parse(read(file));
  if (!login.key) return { loggedIn: false };
  if (login.fresh) return { loggedIn: true };
  await sleep(200); // the renewal request
  let next = { key: '' };
  if (read(server) === login.key) {
    next = { key: `k-${process.pid}`, fresh: true };
    write(server, next.key);
  }
  await sleep(100);
  write(file, JSON.stringify(next));
  fs.appendFileSync(path.join(account, 'runs'), 'x');
  return { loggedIn: Boolean(next.key) };
}
const start = Number(process.argv[5]);
(async () => {
  await sleep(Math.max(0, start - Date.now()));
  const r = mode === 'locked' ? await once({ dir, configDir: account, kind: 'status', maxAgeMs: 60000, job: fakeClaude, lock: { dir: path.join(dir, 'locks') } }) : await fakeClaude();
  process.stdout.write(JSON.stringify(r));
})();
