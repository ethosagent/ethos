// gen-1111
// pad-1111-0
// pad-1111-1
// pad-1111-2
// pad-1111-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
