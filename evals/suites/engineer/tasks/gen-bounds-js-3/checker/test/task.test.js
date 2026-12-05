const {at}=require('../lib/bounds');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('at',()=>assert.equal(at([9,8,7],0),9));
