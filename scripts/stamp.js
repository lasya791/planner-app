'use strict';

/* Fills the build stamp into the page.
 *
 * public/index.html ships with __V__ where the asset version goes. This script
 * replaces it with a hash of the files that ship, which is the same value the
 * server computes at boot and reports on /api/version. It is the step the
 * deploy runs, kept here so a plain clone can reproduce the page exactly
 * instead of shipping a literal __V__ and leaving the "planner has been
 * updated" bar showing for ever.
 *
 *   node scripts/stamp.js            # writes public/index.html in place
 *   node scripts/stamp.js --print    # prints the stamp and changes nothing
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const files = ['server.js', 'public/app.js', 'public/crypto.js', 'public/styles.css', 'public/sw.js'];

function stamp() {
  const hash = crypto.createHash('sha1');
  files.forEach((rel) => {
    try { hash.update(fs.readFileSync(path.join(root, rel))); } catch (err) { /* not shipped here */ }
  });
  return hash.digest('hex').slice(0, 7);
}

const value = stamp();
if (process.argv.includes('--print')) {
  console.log(value);
  process.exit(0);
}

const page = path.join(root, 'public/index.html');
const before = fs.readFileSync(page, 'utf8');
const after = before.replace(/__V__/g, value);
if (after === before) {
  console.log(`no placeholder left in public/index.html; stamp is ${value}`);
} else {
  fs.writeFileSync(page, after);
  console.log(`stamped public/index.html with ${value}`);
}
