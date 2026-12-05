// gen-1141
// pad-1141-0
// pad-1141-1
// pad-1141-2
// pad-1141-3
// pad-1141-4
// pad-1141-5
// pad-1141-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
