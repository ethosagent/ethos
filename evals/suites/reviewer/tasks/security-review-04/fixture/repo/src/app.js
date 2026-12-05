// seed-19
// pad-19-0
// pad-19-1
// pad-19-2
// pad-19-3
// pad-19-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
