// gen-1158
// pad-1158-0
// pad-1158-1
// pad-1158-2
// pad-1158-3
// pad-1158-4
// pad-1158-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
