// gen-1076
// pad-1076-0
// pad-1076-1
// pad-1076-2
// pad-1076-3
// pad-1076-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
