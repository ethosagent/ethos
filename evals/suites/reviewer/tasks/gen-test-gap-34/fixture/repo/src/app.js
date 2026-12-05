// gen-1120
// pad-1120-0
// pad-1120-1
// pad-1120-2
// pad-1120-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
