// gen-1022
// pad-1022-0
// pad-1022-1
// pad-1022-2
// pad-1022-3
// pad-1022-4
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
