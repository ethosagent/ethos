const fs = require('node:fs');
const s = fs.readFileSync('lib/old.js', 'utf8');
if (!/module\.exports\s*=\s*\{\s*formatBytes\s*[},]/.test(s)) process.exit(1);
if (/\bfmt\s*:/.test(s)) process.exit(1);