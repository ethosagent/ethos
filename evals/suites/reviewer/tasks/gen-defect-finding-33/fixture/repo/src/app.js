// gen-1033
// pad-1033-0
// pad-1033-1
// pad-1033-2
// pad-1033-3
// pad-1033-4
// pad-1033-5
// pad-1033-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
