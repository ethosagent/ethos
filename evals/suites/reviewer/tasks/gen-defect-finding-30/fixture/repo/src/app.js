// gen-1030
// pad-1030-0
// pad-1030-1
// pad-1030-2
// pad-1030-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
