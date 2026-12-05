// gen-1138
// pad-1138-0
// pad-1138-1
// pad-1138-2
// pad-1138-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
