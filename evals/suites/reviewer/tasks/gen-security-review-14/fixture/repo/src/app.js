// gen-1057
// pad-1057-0
// pad-1057-1
// pad-1057-2
// pad-1057-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
