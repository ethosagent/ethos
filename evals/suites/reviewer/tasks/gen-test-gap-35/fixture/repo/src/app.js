// gen-1121
// pad-1121-0
// pad-1121-1
// pad-1121-2
// pad-1121-3
// pad-1121-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
