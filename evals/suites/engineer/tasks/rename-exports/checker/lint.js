const fs=require('node:fs');
const p='lib/old.js';
const s=fs.readFileSync(p,'utf8');
if(!/formatBytes/.test(s))process.exit(1);
