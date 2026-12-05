// gen-1131
// pad-1131-0
// pad-1131-1
// pad-1131-2
// pad-1131-3
// pad-1131-4
// pad-1131-5
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
