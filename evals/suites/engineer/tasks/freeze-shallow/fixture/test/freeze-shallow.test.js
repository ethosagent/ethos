'use strict';
const {deepFreeze}=require('../lib/freeze');
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('ok',()=>{const o=deepFreeze({a:{b:1}});assert.throws(()=>{o.a.b=2;});});
