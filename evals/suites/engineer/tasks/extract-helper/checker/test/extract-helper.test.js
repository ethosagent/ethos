const {twice,triple}=require('../lib/dup');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('d',()=>{assert.equal(twice(2),4);assert.equal(triple(2),6);});
