require('dotenv').config();
const { spawn } = require('child_process');
const crypto = require('crypto');
const { pool } = require('../src/db');

const port = 3001;
const base = `http://127.0.0.1:${port}`;
const password = crypto.randomBytes(24).toString('base64url');
const stamp = `${Date.now()}-${process.pid}`;
const createdUsers = [];
const createdProjects = [];
const results = [];
let child;

function startServer() {
  child = spawn(process.execPath, ['server.js'], { cwd: process.cwd(), env: { ...process.env, PORT: String(port), NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => { const msg = String(chunk); if (msg.includes('Database initialization failed')) process.stderr.write(msg); });
  child.stderr.on('data', chunk => process.stderr.write(String(chunk)));
  return new Promise((resolve, reject) => {
    const began = Date.now();
    const timer = setInterval(async () => {
      if (child.exitCode !== null) { clearInterval(timer); reject(new Error(`TASKORA process exited with ${child.exitCode}.`)); return; }
      try { const response = await fetch(`${base}/api/auth/me`); if (response.status === 401) { clearInterval(timer); resolve(); } }
      catch {}
      if (Date.now() - began > 20000) { clearInterval(timer); reject(new Error('TASKORA did not become ready on the smoke-test port.')); }
    }, 250);
  });
}
function stopServer() {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => { child.once('exit', resolve); child.kill(); setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 3000).unref(); });
}
async function call(client, path, method = 'GET', body) {
  const response = await fetch(`${base}/api${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(client?.cookie ? { cookie: client.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = response.headers.getSetCookie?.()[0] || response.headers.get('set-cookie');
  if (client && setCookie) client.cookie = setCookie.split(';')[0];
  let data = {}; try { data = await response.json(); } catch {}
  return { status: response.status, data };
}
function check(name, passed, detail = '') { results.push({ name, passed, ...(detail ? { detail } : {}) }); if (!passed) throw new Error(`${name} failed${detail ? `: ${detail}` : ''}`); }

async function cleanup() {
  for (const id of createdProjects) await pool.execute('DELETE FROM projects WHERE id=?', [id]);
  for (const id of createdUsers) {
    await pool.execute('DELETE FROM taskora_sessions_v1 WHERE data LIKE ?', [`%"userId":${id}%`]);
    await pool.execute('DELETE FROM users WHERE id=?', [id]);
  }
}

async function main() {
  try {
    await startServer();
    const unauthorized = await call(null, '/dashboard');
    check('Unauthenticated dashboard denied', unauthorized.status === 401);

    const alice = {}, bob = {};
    const emailA = `taskora-smoke-a-${stamp}@example.test`, emailB = `taskora-smoke-b-${stamp}@example.test`;
    const regA = await call(alice, '/auth/register', 'POST', { name: 'Taskora Smoke Owner', email: emailA, password });
    check('Registration', regA.status === 201, `HTTP ${regA.status}`); createdUsers.push(regA.data.user.id);
    const me = await call(alice, '/auth/me');
    check('Authenticated session read', me.status === 200 && me.data.user.email === emailA);
    const logout = await call(alice, '/auth/logout', 'POST');
    const login = await call(alice, '/auth/login', 'POST', { email: emailA, password });
    check('Login and session renewal', logout.status === 200 && login.status === 200);

    const regB = await call(bob, '/auth/register', 'POST', { name: 'Taskora Smoke Member', email: emailB, password });
    check('Second registration', regB.status === 201, `HTTP ${regB.status}`); createdUsers.push(regB.data.user.id);
    const projectResult = await call(alice, '/projects', 'POST', { name: `Smoke ${stamp}`, description: 'Temporary integration check', status: 'Active' });
    check('Project create', projectResult.status === 201, `HTTP ${projectResult.status}`); createdProjects.push(projectResult.data.id);
    const projectId = projectResult.data.id;
    check('Nonmember project access denied', (await call(bob, `/projects/${projectId}`)).status === 404);

    const added = await call(alice, `/projects/${projectId}/members`, 'POST', { email: emailB, role: 'Member' });
    check('Project membership add', added.status === 201, `HTTP ${added.status}`);
    const detail = await call(bob, `/projects/${projectId}`);
    check('Project membership grants access', detail.status === 200 && detail.data.members.some(member => member.email === emailB && member.role === 'MEMBER'));

    const createdTask = await call(alice, `/projects/${projectId}/tasks`, 'POST', { title: `Smoke task ${stamp}`, description: 'Temporary task', assigneeId: regB.data.user.id, priority: 'High', status: 'To Do' });
    check('Task create and assignment', createdTask.status === 201, `HTTP ${createdTask.status}`);
    const taskId = createdTask.data.task.id;
    const mine = await call(bob, '/my-tasks');
    check('Assigned task is visible to assignee', mine.status === 200 && mine.data.tasks.some(task => task.id === taskId));
    const updated = await call(alice, `/tasks/${taskId}`, 'PATCH', { status: 'In Progress', priority: 'Urgent' });
    check('Task status and priority update', updated.status === 200 && updated.data.task.status === 'In Progress');
    const comment = await call(alice, `/tasks/${taskId}/comments`, 'POST', { body: 'Smoke-test comment' });
    check('Comment create', comment.status === 201, `HTTP ${comment.status}`);
    const comments = await call(bob, `/tasks/${taskId}/comments`);
    check('Comment visibility and author alias', comments.status === 200 && comments.data.comments.some(item => item.body === 'Smoke-test comment' && item.author_name === 'Taskora Smoke Owner'));

    const notifications = await call(bob, '/notifications');
    check('Assignment and status notifications', notifications.status === 200 && notifications.data.notifications.some(item => Number(item.task_id) === Number(taskId)));
    const read = await call(bob, '/notifications/read-all', 'PATCH');
    check('Notifications mark read', read.status === 200);
    const activity = await call(alice, '/dashboard');
    check('Database-backed activity and dashboard', activity.status === 200 && activity.data.activities.some(item => item.project_name === `Smoke ${stamp}`));

    const projectUpdate = await call(alice, `/projects/${projectId}`, 'PATCH', { name: `Smoke edited ${stamp}`, description: 'Updated description', status: 'Planning' });
    check('Project update', projectUpdate.status === 200);
    const taskDelete = await call(alice, `/tasks/${taskId}`, 'DELETE');
    check('Task delete', taskDelete.status === 200);
    const projectDelete = await call(alice, `/projects/${projectId}`, 'DELETE');
    check('Project delete', projectDelete.status === 200);
    createdProjects.length = 0;

    const cookieBeforeRestart = alice.cookie;
    await stopServer();
    await startServer();
    alice.cookie = cookieBeforeRestart;
    const persistedSession = await call(alice, '/auth/me');
    check('Session persists across server restart', persistedSession.status === 200 && persistedSession.data.user.email === emailA);
    const dbProjectCount = await pool.execute('SELECT COUNT(*) AS total FROM projects WHERE name LIKE ?', [`Smoke%${stamp}%`]);
    check('DB is reachable after server restart', Number(dbProjectCount[0][0].total) === 0);
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await stopServer();
    await cleanup();
    await pool.end();
  }
}
main().catch(error => { console.error(error.message); if (results.length) console.error(JSON.stringify(results, null, 2)); process.exitCode = 1; });
