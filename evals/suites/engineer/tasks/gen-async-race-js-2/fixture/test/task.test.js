const m=require('../lib/hits');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('reset',()=>{m.bump();m.bump();m.reset();assert.equal(m.read(),0);});
