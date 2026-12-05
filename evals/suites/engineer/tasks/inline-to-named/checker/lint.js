const fs=require('node:fs');
const p='lib/map.js';
const s=fs.readFileSync(p,'utf8');
if(/=>/.test(s))process.exit(1);
