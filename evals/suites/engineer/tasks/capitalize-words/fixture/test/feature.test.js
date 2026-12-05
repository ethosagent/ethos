const {capitalizeWords}=require('../lib/cap');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('cap',()=>assert.equal(capitalizeWords('hello world'),'Hello World'));
