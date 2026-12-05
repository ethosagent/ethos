// gen-1168
// pad-1168-0
// pad-1168-1
// pad-1168-2
// pad-1168-3
// pad-1168-4
// pad-1168-5
// pad-1168-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
