const {mapDouble}=require('../lib/map');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('m',()=>assert.deepEqual(mapDouble([1,2]),[2,4]));
