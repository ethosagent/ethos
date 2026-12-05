// gen-1031
// pad-1031-0
// pad-1031-1
// pad-1031-2
// pad-1031-3
// pad-1031-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
