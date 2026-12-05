// gen-1160
// pad-1160-0
// pad-1160-1
// pad-1160-2
// pad-1160-3
// pad-1160-4
// pad-1160-5
// pad-1160-6
// pad-1160-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
