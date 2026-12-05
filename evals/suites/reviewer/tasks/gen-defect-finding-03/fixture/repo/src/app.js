// gen-1003
// pad-1003-0
// pad-1003-1
// pad-1003-2
// pad-1003-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
