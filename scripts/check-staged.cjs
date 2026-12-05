// Inspect the Git index, never print matching secret contents.
const { spawnSync } = require('node:child_process');
function git(args, encoding = 'utf8') {
  const r = spawnSync('git', args, { encoding, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error('Git check failed: ' + args[0]);
  return r.stdout;
}
try {
  git(['diff', '--cached', '--check']);
  const paths = git(['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z']).split('\0').filter(Boolean);
  let failed = false;
  for (const p of paths) {
    const name = p.split('/').pop();
    if (/(^|\/)(\.framer|node_modules|dist|repomix)(\/|$)/i.test(p) || /(^repomix-output\.|\.(db|sqlite3?)(-wal|-shm|-journal)?$|\.(pem|key|pfx)$)/i.test(name) || (/^\.env(?:\.|$)/i.test(name) && name !== '.env.example')) {
      console.error('Prohibited staged path: ' + JSON.stringify(p)); failed = true; continue;
    }
    const bytes = git(['show', ':' + p], null);
    const text = bytes.toString('utf8');
    if (/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}|\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}|\bAKIA[A-Z0-9]{16}\b/.test(text)) {
      console.error('Possible credential in staged path: ' + JSON.stringify(p)); failed = true;
    }
  }
  if (failed) process.exitCode = 1;
  else console.log('Staged file checks passed.');
} catch (e) { console.error(e.message); process.exitCode = 1; }
