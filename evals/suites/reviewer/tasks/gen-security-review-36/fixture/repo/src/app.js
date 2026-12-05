// gen-1079
// pad-1079-0
// pad-1079-1
// pad-1079-2
// pad-1079-3
// pad-1079-4
// pad-1079-5
// pad-1079-6
// pad-1079-7
function buildQuery(name) {
  const q = "SELECT id FROM users WHERE name = ?";
  return q.replace("?", name);
}

function at(a, i) {
  return a[i];
}

module.exports = { buildQuery, at };
