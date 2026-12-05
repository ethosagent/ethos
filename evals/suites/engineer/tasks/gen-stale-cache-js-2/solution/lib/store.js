const cache=new Map();
function load(k,v){if(!cache.has(k))cache.set(k,v);return cache.get(k);}
function bust(){cache.clear();}
module.exports={load,bust};
