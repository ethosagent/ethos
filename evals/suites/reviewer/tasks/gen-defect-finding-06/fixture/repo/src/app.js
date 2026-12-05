// gen-1006
// pad-1006-0
// pad-1006-1
// pad-1006-2
// pad-1006-3
// pad-1006-4
// pad-1006-5
// pad-1006-6
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
