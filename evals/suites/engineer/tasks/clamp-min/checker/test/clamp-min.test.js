const {clamp}=require('../lib/clamp');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.equal(clamp(-1,0,10),0));
