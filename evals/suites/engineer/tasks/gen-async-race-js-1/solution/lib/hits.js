let hits=0;
function bump(){hits+=1;return hits;}
function read(){return hits;}
function reset(){hits=0;}
module.exports={bump,read,reset};
