function run(u){
  const q = "SELECT * FROM users WHERE name='" + u + "'"; // line 10
  return q;
}
function idx(a,i){return a[i+1];}
module.exports={run,idx};
