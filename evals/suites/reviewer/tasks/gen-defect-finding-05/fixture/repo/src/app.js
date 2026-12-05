// gen-1005
// pad-1005-0
// pad-1005-1
// pad-1005-2
// pad-1005-3
// pad-1005-4
// pad-1005-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
