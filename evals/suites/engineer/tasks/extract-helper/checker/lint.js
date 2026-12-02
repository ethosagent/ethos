const fs=require('node:fs');
const p='lib/dup.js';
const s=fs.readFileSync(p,'utf8');
if(!/function scale/.test(s))process.exit(1);
