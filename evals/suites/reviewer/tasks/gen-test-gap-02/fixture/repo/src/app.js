// gen-1088
// pad-1088-0
// pad-1088-1
// pad-1088-2
// pad-1088-3
// pad-1088-4
// pad-1088-5
// pad-1088-6
// pad-1088-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
