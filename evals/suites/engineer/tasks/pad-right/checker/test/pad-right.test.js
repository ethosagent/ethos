const {padLeft}=require('../lib/pad');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.equal(padLeft('7',3,'0'),'007'));
