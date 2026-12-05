// gen-1104
// pad-1104-0
// pad-1104-1
// pad-1104-2
// pad-1104-3
// pad-1104-4
// pad-1104-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
