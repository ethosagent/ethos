const {avg}=require('../lib/avg');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('empty',()=>assert.equal(avg([]),0));
