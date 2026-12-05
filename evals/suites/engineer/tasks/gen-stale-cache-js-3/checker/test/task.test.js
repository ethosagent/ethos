const {load,bust}=require('../lib/store');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('bust',()=>{assert.equal(load('k',3),3);bust();assert.equal(load('k',4),4);});
