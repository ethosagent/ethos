// gen-1042
// pad-1042-0
// pad-1042-1
// pad-1042-2
// pad-1042-3
// pad-1042-4
// pad-1042-5
// pad-1042-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
