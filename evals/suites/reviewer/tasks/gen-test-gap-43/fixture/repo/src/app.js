// gen-1129
// pad-1129-0
// pad-1129-1
// pad-1129-2
// pad-1129-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
