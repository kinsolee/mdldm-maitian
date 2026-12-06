// Prepare a local Forge source directory only. Never starts or installs the plugin.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import cutoverDate from '../integrations/cindy/community/node/cutover.cjs';

const [destination, session, cutover, ...extra] = process.argv.slice(2);
const cutoff = cutoverDate.parseCutover(cutover);
if (!Number.isFinite(cutoff) || cutoff > Date.now() ||
    !destination || !session || extra.length || !/^[a-zA-Z0-9_-]{1,128}$/.test(session)) {
  throw Error('Usage: node scripts/stage-community-consumer.mjs NEW_DIRECTORY CANONICAL_SESSION_ID CUTOVER_ISO8601');
}
const source = fileURLToPath(new URL('../integrations/cindy/community', import.meta.url));
const dest = path.resolve(destination);
fs.mkdirSync(dest, {mode:0o700}); // Existing staging copies must never be repurposed.
fs.cpSync(source, dest, {recursive:true});
const file = path.join(dest, 'main.js');
const template = fs.readFileSync(file,'utf8');
if (!['activation', 'session', 'cutover'].every(name => template.includes(`const ${name} = null;`))) {
  throw Error('activation template changed');
}
fs.writeFileSync(file,template.replace('const activation = null;', 'const activation = '+JSON.stringify(randomUUID())+';')
  .replace('const session = null;', 'const session = '+JSON.stringify(session)+';')
  .replace('const cutover = null;', 'const cutover = '+JSON.stringify(cutover)+';'));
