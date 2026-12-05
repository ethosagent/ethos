// gen-1151
// pad-1151-0
// pad-1151-1
// pad-1151-2
// pad-1151-3
// pad-1151-4
// pad-1151-5
// pad-1151-6
// pad-1151-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
