// gen-1048
// pad-1048-0
// pad-1048-1
// pad-1048-2
// pad-1048-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
