const {parseQuery}=require('../lib/query');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('q',()=>assert.deepEqual(parseQuery('a=1&b=2'),{a:'1',b:'2'}));
