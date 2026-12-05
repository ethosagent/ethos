const {neg}=require('../lib/sign');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('neg',()=>assert.equal(neg(4),-4));
