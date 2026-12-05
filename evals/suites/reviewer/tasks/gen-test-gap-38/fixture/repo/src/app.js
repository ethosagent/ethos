// gen-1124
// pad-1124-0
// pad-1124-1
// pad-1124-2
// pad-1124-3
// pad-1124-4
// pad-1124-5
// pad-1124-6
// pad-1124-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
