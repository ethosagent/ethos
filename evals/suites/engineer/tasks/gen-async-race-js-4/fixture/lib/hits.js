let hits=0;
function bump(){hits+=1;return hits;}
function read(){return hits;}
module.exports={bump,read};
