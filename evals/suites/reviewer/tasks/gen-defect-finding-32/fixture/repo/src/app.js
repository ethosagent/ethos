// gen-1032
// pad-1032-0
// pad-1032-1
// pad-1032-2
// pad-1032-3
// pad-1032-4
// pad-1032-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
