// gen-1105
// pad-1105-0
// pad-1105-1
// pad-1105-2
// pad-1105-3
// pad-1105-4
// pad-1105-5
// pad-1105-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
