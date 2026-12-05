// gen-1060
// pad-1060-0
// pad-1060-1
// pad-1060-2
// pad-1060-3
// pad-1060-4
// pad-1060-5
// pad-1060-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
