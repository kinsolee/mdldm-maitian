// Prepare a local Forge source directory only. Never starts or installs the plugin.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const [destination, session, ...extra] = process.argv.slice(2);
if (!destination || !session || extra.length || !/^[a-zA-Z0-9_-]{1,128}$/.test(session)) {
  throw Error('Usage: node scripts/stage-community-consumer.mjs NEW_DIRECTORY CANONICAL_SESSION_ID');
}
const source = fileURLToPath(new URL('../integrations/cindy/community', import.meta.url));
const dest = path.resolve(destination);
fs.mkdirSync(dest, {mode:0o700}); // Existing staging copies must never be repurposed.
fs.cpSync(source, dest, {recursive:true});
const file = path.join(dest, 'main.js');
const template = fs.readFileSync(file,'utf8');
if (!template.includes('const activation = null;') || !template.includes('const session = null;')) {
  throw Error('activation template changed');
}
fs.writeFileSync(file,template.replace('const activation = null;', 'const activation = '+JSON.stringify(randomUUID())+';')
  .replace('const session = null;', 'const session = '+JSON.stringify(session)+';'));
