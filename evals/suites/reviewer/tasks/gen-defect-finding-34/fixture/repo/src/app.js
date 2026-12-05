// gen-1034
// pad-1034-0
// pad-1034-1
// pad-1034-2
// pad-1034-3
// pad-1034-4
// pad-1034-5
// pad-1034-6
// pad-1034-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
