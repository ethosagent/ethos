// gen-1157
// pad-1157-0
// pad-1157-1
// pad-1157-2
// pad-1157-3
// pad-1157-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
