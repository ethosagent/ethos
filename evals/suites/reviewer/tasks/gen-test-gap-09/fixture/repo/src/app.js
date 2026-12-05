// gen-1095
// pad-1095-0
// pad-1095-1
// pad-1095-2
// pad-1095-3
// pad-1095-4
// pad-1095-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
