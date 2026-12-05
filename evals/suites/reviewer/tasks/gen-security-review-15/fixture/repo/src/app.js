// gen-1058
// pad-1058-0
// pad-1058-1
// pad-1058-2
// pad-1058-3
// pad-1058-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
