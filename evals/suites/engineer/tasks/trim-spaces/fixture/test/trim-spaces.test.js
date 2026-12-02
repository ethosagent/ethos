const {trimEdges}=require('../lib/trim');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>assert.equal(trimEdges('  x  '),'x'));
