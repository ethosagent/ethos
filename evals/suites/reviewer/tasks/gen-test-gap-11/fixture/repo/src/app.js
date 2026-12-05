// gen-1097
// pad-1097-0
// pad-1097-1
// pad-1097-2
// pad-1097-3
// pad-1097-4
// pad-1097-5
// pad-1097-6
// pad-1097-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
