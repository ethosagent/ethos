const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const m=require(path.join(process.cwd(),'lib','div.js'));
test('rejects zero divisor',()=>assert.throws(()=>m.div(1,0)));
