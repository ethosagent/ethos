// gen-1112
// pad-1112-0
// pad-1112-1
// pad-1112-2
// pad-1112-3
// pad-1112-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
