// gen-1093
// pad-1093-0
// pad-1093-1
// pad-1093-2
// pad-1093-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
