// gen-1130
// pad-1130-0
// pad-1130-1
// pad-1130-2
// pad-1130-3
// pad-1130-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
