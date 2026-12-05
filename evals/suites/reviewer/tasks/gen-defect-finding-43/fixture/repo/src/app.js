// gen-1043
// pad-1043-0
// pad-1043-1
// pad-1043-2
// pad-1043-3
// pad-1043-4
// pad-1043-5
// pad-1043-6
// pad-1043-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
