require('dotenv').config();
const http = require('http');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const { Server } = require('socket.io');
const { pool, initialize, dbOptions } = require('./src/db');
const { api } = require('./src/routes');

const app = express();
const server = http.createServer(app);
const origin = process.env.APP_ORIGIN || 'http://localhost:3000';
if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) throw new Error('SESSION_SECRET must be set in production.');
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
const io = new Server(server, { cors: { origin, credentials: true } });
app.set('io', io);
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

const sessionMiddleware = session({
  key: 'taskora.sid', secret: process.env.SESSION_SECRET || 'development-only-change-this-secret',
  store: new MySQLStore({ ...dbOptions, createDatabaseTable: false, schema: { tableName: 'taskora_sessions_v1' }, clearExpired: true, checkExpirationInterval: 900000 }),
  resave: false, saveUninitialized: false, cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 1000 * 60 * 60 * 24 * 7 }
});
app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);
io.use((socket, next) => socket.request.session?.userId ? next() : next(new Error('Authentication required')));
io.on('connection', socket => {
  socket.join(`user:${socket.request.session.userId}`);
  socket.on('project:join', async projectId => {
    if (!Number.isInteger(Number(projectId))) return;
    try {
      const [rows] = await pool.execute('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?', [projectId, socket.request.session.userId]);
      if (rows.length) socket.join(`project:${projectId}`);
    } catch (error) { console.error('Socket project membership check failed:', error.message); }
  });
});
app.use('/api', api);
app.use('/api', (req, res) => res.status(404).json({ error: 'API endpoint not found.' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((err, req, res, next) => { console.error(err); res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong.' }); });

initialize().then(() => {
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => console.log(`TASKORA listening on http://localhost:${port}`));
}).catch(error => { console.error('Database initialization failed:', error.message); process.exit(1); });
