// gen-1068
// pad-1068-0
// pad-1068-1
// pad-1068-2
// pad-1068-3
// pad-1068-4
// pad-1068-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
