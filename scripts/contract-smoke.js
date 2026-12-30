const express = require('express');
const dbPath = require.resolve('../src/db');
global.mockProjectRole = null;
const pool = {
  execute: async sql => sql.includes('FROM project_members pm JOIN projects p')
    ? [global.mockProjectRole ? [{ role: global.mockProjectRole, name: 'Mock project' }] : []]
    : [[]]
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool, initialize: async () => {} } };
const { api } = require('../src/routes');

async function main() {
  const app = express();
  app.use(express.json());
  // The route contract harness substitutes only session identity and SQL.
  app.use((req, res, next) => { req.session = { userId: req.get('x-test-user') ? Number(req.get('x-test-user')) : null }; next(); });
  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'API endpoint not found.' }));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const results = [];
  async function check(name, path, options, expected) {
    const response = await fetch(base + path, options);
    results.push({ name, expected, actual: response.status, passed: response.status === expected });
  }
  try {
    await check('authentication required for profile', '/api/auth/me', {}, 401);
    await check('authentication required for dashboard', '/api/dashboard', {}, 401);
    await check('registration rejects invalid input', '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'A', email: 'invalid', password: 'x' }) }, 400);
    await check('login rejects unknown user', '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'nobody@example.test', password: 'not-a-password' }) }, 401);
    await check('nonmember project is concealed', '/api/projects/55', { headers: { 'x-test-user': '7' } }, 404);
    global.mockProjectRole = 'Member';
    await check('member cannot update project', '/api/projects/55', { method: 'PATCH', headers: { 'x-test-user': '7', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Mock changed' }) }, 403);
    await check('unknown API path returns JSON 404', '/api/no-such-endpoint', { headers: { 'x-test-user': '7' } }, 404);
    console.log(JSON.stringify(results, null, 2));
    if (results.some(result => !result.passed)) process.exitCode = 1;
  } finally { server.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
