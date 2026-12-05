// gen-1165
// pad-1165-0
// pad-1165-1
// pad-1165-2
// pad-1165-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
