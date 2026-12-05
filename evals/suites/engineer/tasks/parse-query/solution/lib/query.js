function parseQuery(q){const out={};for(const part of q.split('&')){const [k,v]=part.split('=');if(k)out[k]=v??'';}return out;}
module.exports={parseQuery};