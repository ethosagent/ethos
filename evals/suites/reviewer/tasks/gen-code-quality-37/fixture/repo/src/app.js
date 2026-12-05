// gen-1166
// pad-1166-0
// pad-1166-1
// pad-1166-2
// pad-1166-3
// pad-1166-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
