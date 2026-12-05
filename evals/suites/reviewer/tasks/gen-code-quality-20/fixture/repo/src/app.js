// gen-1149
// pad-1149-0
// pad-1149-1
// pad-1149-2
// pad-1149-3
// pad-1149-4
// pad-1149-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
