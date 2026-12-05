// gen-1114
// pad-1114-0
// pad-1114-1
// pad-1114-2
// pad-1114-3
// pad-1114-4
// pad-1114-5
// pad-1114-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
