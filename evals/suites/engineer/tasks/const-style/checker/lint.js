const fs=require('node:fs');
const p='lib/vars.js';
const s=fs.readFileSync(p,'utf8');
if(/\bvar\b/.test(s))process.exit(1);
