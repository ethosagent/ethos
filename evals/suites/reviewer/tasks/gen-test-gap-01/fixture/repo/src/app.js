// gen-1087
// pad-1087-0
// pad-1087-1
// pad-1087-2
// pad-1087-3
// pad-1087-4
// pad-1087-5
// pad-1087-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
