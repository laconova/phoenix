'use strict';
// The one ownership module of the mark engine root (Art. 50 M3a). Phoenix only removes / repairs what it provably created itself.
// <root>/.phoenix-mark-engine.json = { owner:'phoenix', id:'mark-engine', at, items:[names], ids:{ <name>: '<ino>:<birthtimeNs>' } }.
// The identity is taken (lstat, bigint) right after Phoenix created the folder, so a folder the user deleted and re-made under the same name is NOT ours.
// Used by downloader.js (acquire + uninstall plan) and marking/settings.js (the Settings "owned" flag). Pure reads except writeOwner. Node core only.

const fs = require('fs');
const path = require('path');
const manifest = require('./manifest.js');

const CLAIMABLE = ['venv', 'videoseal', 'cache'];   // the three folders the installer creates (checkout dir = manifest repo.dir, default videoseal)

function itemNames(repoDirName) { return ['venv', repoDirName || 'videoseal', 'cache']; }

function readOwnerFile(root) {
  try { const j = JSON.parse(fs.readFileSync(path.join(root, manifest.OWNER_NAME), 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch (_) { return null; }
}

// '<ino>:<birthtimeNs>' of a real directory (lstat: a symlink / junction / file -> null)
function identityOf(p) {
  try {
    const st = fs.lstatSync(p, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    return String(st.ino) + ':' + String(st.birthtimeNs);
  } catch (_) { return null; }
}
function isRealDir(p) {
  try { const st = fs.lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch (_) { return false; }
}

// -> null (Phoenix owns nothing here) | string[] of owned item names.
//  - an ownership file with an `ids` map: an item is owned only when listed, a real directory, and its identity equals the recorded one.
//  - a legacy ownership file (M2b, no ids) or none at all: whichever of the three exist as real dirs, ONLY when the build marker is ready; else a
//    legacy file grants nothing ([]), no file at all = null.
function ownedItems(root, marker, repoDirName) {
  const names = itemNames(repoDirName);
  const o = readOwnerFile(root);
  if (o && Array.isArray(o.items) && o.ids && typeof o.ids === 'object' && !Array.isArray(o.ids)) {
    return o.items.filter((n) => names.includes(n) && typeof o.ids[n] === 'string' && isRealDir(path.join(root, n)) && identityOf(path.join(root, n)) === o.ids[n]);
  }
  if (manifest.markerReady(marker)) return names.filter((n) => isRealDir(path.join(root, n)));
  return o ? [] : null;
}

// Atomic write of the ownership file. items = names, ids = { name: identity }.
function writeOwner(root, items, ids) {
  const mp = path.join(root, manifest.OWNER_NAME);
  fs.mkdirSync(root, { recursive: true });
  const tmp = mp + '.tmp-' + process.pid;
  try { fs.writeFileSync(tmp, JSON.stringify({ owner: 'phoenix', id: 'mark-engine', at: new Date().toISOString(), items, ids })); fs.renameSync(tmp, mp); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
}

module.exports = { CLAIMABLE, itemNames, readOwnerFile, identityOf, isRealDir, ownedItems, writeOwner };
