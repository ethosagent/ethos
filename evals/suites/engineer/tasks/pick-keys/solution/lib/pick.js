function pick(o,keys){const out={};for(const k of keys)if(k in o)out[k]=o[k];return out;}
module.exports={pick};