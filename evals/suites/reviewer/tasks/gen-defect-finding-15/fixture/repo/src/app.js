// gen-1015
// pad-1015-0
// pad-1015-1
// pad-1015-2
// pad-1015-3
// pad-1015-4
// pad-1015-5
// pad-1015-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
