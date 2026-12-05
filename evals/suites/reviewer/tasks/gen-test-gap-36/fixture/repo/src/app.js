// gen-1122
// pad-1122-0
// pad-1122-1
// pad-1122-2
// pad-1122-3
// pad-1122-4
// pad-1122-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
