// gen-1150
// pad-1150-0
// pad-1150-1
// pad-1150-2
// pad-1150-3
// pad-1150-4
// pad-1150-5
// pad-1150-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
