// gen-1066
// pad-1066-0
// pad-1066-1
// pad-1066-2
// pad-1066-3
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
