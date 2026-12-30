const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { pool } = require('./db');
const api = express.Router();
const statuses = ['To Do', 'In Progress', 'Review', 'Completed'];
const priorities = ['Low', 'Medium', 'High', 'Urgent'];
const clean = value => typeof value === 'string' ? value.trim() : '';
const userShape = row => ({ id: row.id, name: row.name ?? row.display_name, email: row.email, color: row.avatar_color || '#6558d3' });
const statusToDb = value => ({ 'To Do': 'todo', 'In Progress': 'progress', Review: 'review', Completed: 'done' })[value];
const statusFromDb = value => ({ todo: 'To Do', progress: 'In Progress', review: 'Review', done: 'Completed' })[value] || value;
const priorityToDb = value => String(value || 'Medium').toLowerCase();
const priorityFromDb = value => String(value || 'medium').replace(/^./, letter => letter.toUpperCase());
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const signedIn = (req, res, next) => req.session.userId ? next() : res.status(401).json({ error: 'Please sign in to continue.' });
const projectAccess = async (projectId, userId) => {
  const [rows] = await pool.execute('SELECT UPPER(pm.role) role,p.name,p.status FROM project_members pm JOIN projects p ON p.id=pm.project_id WHERE pm.project_id=? AND pm.user_id=?', [projectId, userId]);
  return rows[0] || null;
};
const mustProject = async (req, res, roles) => {
  const member = await projectAccess(req.params.projectId || req.params.id, req.session.userId);
  if (!member) { res.status(404).json({ error: 'Project not found.' }); return null; }
  if (roles && !roles.includes(member.role)) { res.status(403).json({ error: 'You do not have permission to do that.' }); return null; }
  return member;
};
const log = (projectId, userId, action, details) => pool.execute('INSERT INTO activity_logs(project_id,user_id,action,detail) VALUES(?,?,?,?)', [projectId, userId, action, details.slice(0, 300)]);
const notify = async (userId, projectId, taskId, message, io) => {
  if (!userId) return;
  const kind = taskId ? 'task_update' : 'project_update';
  const [result] = await pool.execute('INSERT INTO notifications(user_id,project_id,task_id,kind,message) VALUES(?,?,?,?,?)', [userId, projectId, taskId, kind, message]);
  io.to(`user:${userId}`).emit('notification:new', { id: result.insertId, message, projectId, taskId });
};

api.post('/auth/register', asyncRoute(async (req, res) => {
  const name = clean(req.body.name), email = clean(req.body.email).toLowerCase(), password = req.body.password;
  if (name.length < 2 || name.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof password !== 'string' || password.length < 8 || password.length > 128) return res.status(400).json({ error: 'Enter a name (2–100 characters), valid email, and password with at least 8 characters.' });
  const hash = await bcrypt.hash(password, 12);
  try {
    const username = `taskora_${crypto.randomBytes(8).toString('hex')}`;
    const [result] = await pool.execute('INSERT INTO users(email,username,display_name,password_hash,bio) VALUES(?,?,?,?,?)', [email, username, name, hash, '']);
    req.session.userId = result.insertId;
    req.session.save(error => error ? res.status(500).json({ error: 'Could not start your session.' }) : res.status(201).json({ user: { id: result.insertId, name, email } }));
  } catch (error) { if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'An account with that email already exists.' }); throw error; }
}));
api.post('/auth/login', asyncRoute(async (req, res) => {
  const email = clean(req.body.email).toLowerCase(), password = req.body.password;
  const [rows] = await pool.execute('SELECT * FROM users WHERE email=?', [email]);
  if (!rows[0] || typeof password !== 'string' || !await bcrypt.compare(password, rows[0].password_hash)) return res.status(401).json({ error: 'Email or password is incorrect.' });
  req.session.regenerate(error => { if (error) return res.status(500).json({ error: 'Could not start your session.' }); req.session.userId = rows[0].id; req.session.save(e => e ? res.status(500).json({ error: 'Could not save your session.' }) : res.json({ user: userShape(rows[0]) })); });
}));
api.post('/auth/logout', signedIn, (req, res) => req.session.destroy(() => { res.clearCookie('taskora.sid'); res.json({ ok: true }); }));
api.get('/auth/me', signedIn, asyncRoute(async (req, res) => { const [rows] = await pool.execute('SELECT id,display_name AS name,email,avatar_url FROM users WHERE id=?', [req.session.userId]); if (!rows[0]) return res.status(401).json({ error: 'Account not found.' }); res.json({ user: userShape(rows[0]) }); }));
api.patch('/profile', signedIn, asyncRoute(async (req, res) => { const name = clean(req.body.name); if (name.length < 2 || name.length > 100) return res.status(400).json({ error: 'Name must be 2 to 100 characters.' }); await pool.execute('UPDATE users SET display_name=? WHERE id=?', [name, req.session.userId]); res.json({ name }); }));
api.post('/auth/forgot-password', asyncRoute(async (req, res) => {
  if (!process.env.SMTP_HOST) return res.status(503).json({ error: 'Password reset email is not configured on this server.' });
  const email=clean(req.body.email).toLowerCase();
  const [users]=await pool.execute('SELECT id,email FROM users WHERE email=?',[email]);
  if(users[0]){
    const token=crypto.randomBytes(32).toString('hex'),tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    await pool.execute('INSERT INTO password_reset_tokens(user_id,token_hash,expires_at) VALUES(?,?,DATE_ADD(NOW(),INTERVAL 1 HOUR))',[users[0].id,tokenHash]);
    const transporter=nodemailer.createTransport({host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT||587),secure:process.env.SMTP_SECURE==='true',auth:process.env.SMTP_USER?{user:process.env.SMTP_USER,pass:process.env.SMTP_PASSWORD}:undefined});
    const link=`${process.env.APP_ORIGIN||'http://localhost:3000'}/?reset=${token}`;
    await transporter.sendMail({from:process.env.MAIL_FROM||process.env.SMTP_USER,to:users[0].email,subject:'Reset your TASKORA password',text:`Use this link within one hour to reset your password: ${link}`});
  }
  res.json({message:'If that account exists, password reset instructions will be sent.'});
}));
api.post('/auth/reset-password',asyncRoute(async(req,res)=>{
  const token=clean(req.body.token),password=req.body.password;
  if(!/^[a-f0-9]{64}$/.test(token)||typeof password!=='string'||password.length<8||password.length>128)return res.status(400).json({error:'Enter a valid reset link and a password with at least 8 characters.'});
  const tokenHash=crypto.createHash('sha256').update(token).digest('hex'),conn=await pool.getConnection();
  try{await conn.beginTransaction();const [rows]=await conn.execute('SELECT id,user_id FROM password_reset_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>NOW() FOR UPDATE',[tokenHash]);if(!rows[0]){await conn.rollback();return res.status(400).json({error:'This reset link is invalid or expired.'});}await conn.execute('UPDATE users SET password_hash=? WHERE id=?',[await bcrypt.hash(password,12),rows[0].user_id]);await conn.execute('UPDATE password_reset_tokens SET used_at=NOW() WHERE id=?',[rows[0].id]);await conn.commit();res.json({message:'Password updated. You can sign in now.'});}catch(e){await conn.rollback();throw e;}finally{conn.release();}
}));

api.use(signedIn);
api.get('/dashboard', asyncRoute(async (req, res) => {
  const uid = req.session.userId;
  const [[counts]] = await pool.execute(`SELECT COUNT(DISTINCT p.id) projects, COUNT(DISTINCT IF(t.assignee_id=?,t.id,NULL)) assigned, SUM(t.assignee_id=? AND t.status='todo') pending, SUM(t.assignee_id=? AND t.status='progress') in_progress, SUM(t.assignee_id=? AND t.status='done') completed, SUM(t.assignee_id=? AND t.due_date<CURDATE() AND t.status<>'done') overdue FROM project_members pm JOIN projects p ON p.id=pm.project_id LEFT JOIN tasks t ON t.project_id=p.id WHERE pm.user_id=?`, [uid,uid,uid,uid,uid,uid]);
  const [projects] = await pool.execute('SELECT p.*,p.due_date AS deadline,p.created_by AS owner_id,UPPER(pm.role) AS role,(SELECT COUNT(*) FROM tasks t WHERE t.project_id=p.id) task_count,(SELECT COUNT(*) FROM tasks t WHERE t.project_id=p.id AND t.status="done") done_count FROM projects p JOIN project_members pm ON pm.project_id=p.id WHERE pm.user_id=? ORDER BY p.updated_at DESC LIMIT 8', [uid]);
  const [upcoming] = await pool.execute('SELECT t.*,CASE t.status WHEN "todo" THEN "To Do" WHEN "progress" THEN "In Progress" WHEN "review" THEN "Review" WHEN "done" THEN "Completed" END AS status,UPPER(t.priority) AS priority,p.name project_name,u.display_name assignee_name FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=t.assignee_id JOIN project_members pm ON pm.project_id=p.id WHERE pm.user_id=? AND t.status<>"done" AND t.due_date IS NOT NULL ORDER BY t.due_date LIMIT 6', [uid]);
  const [activities] = await pool.execute('SELECT a.id,a.action,a.detail AS details,a.created_at,u.display_name AS user_name,p.name project_name FROM activity_logs a JOIN users u ON u.id=a.user_id JOIN projects p ON p.id=a.project_id JOIN project_members pm ON pm.project_id=p.id WHERE pm.user_id=? ORDER BY a.created_at DESC LIMIT 8', [uid]);
  const [notifications] = await pool.execute('SELECT id,user_id,project_id,task_id,message,(read_at IS NOT NULL) AS is_read,created_at FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 6', [uid]);
  res.json({ counts: Object.fromEntries(Object.entries(counts).map(([k,v])=>[k,Number(v)||0])), projects, upcoming, activities, notifications });
}));
api.get('/users', asyncRoute(async (req,res)=>{ const term=`%${clean(req.query.q).slice(0,80)}%`; const [rows]=await pool.execute('SELECT id,display_name AS name,email,avatar_url FROM users WHERE display_name LIKE ? OR email LIKE ? ORDER BY display_name LIMIT 30',[term,term]); res.json({users:rows.map(userShape)}); }));
api.get('/my-tasks', asyncRoute(async (req,res)=>{ const [tasks]=await pool.execute('SELECT t.*,CASE t.status WHEN "todo" THEN "To Do" WHEN "progress" THEN "In Progress" WHEN "review" THEN "Review" WHEN "done" THEN "Completed" END AS status,UPPER(t.priority) AS priority,p.name project_name FROM tasks t JOIN projects p ON p.id=t.project_id JOIN project_members pm ON pm.project_id=p.id WHERE pm.user_id=? AND t.assignee_id=? ORDER BY (t.status="done"),t.due_date IS NULL,t.due_date,t.updated_at DESC',[req.session.userId,req.session.userId]);res.json({tasks}); }));
api.get('/projects', asyncRoute(async (req,res)=>{ const [rows]=await pool.execute('SELECT p.*,p.due_date AS deadline,p.created_by AS owner_id,UPPER(pm.role) AS role,(SELECT COUNT(*) FROM tasks t WHERE t.project_id=p.id) task_count,(SELECT COUNT(*) FROM tasks t WHERE t.project_id=p.id AND t.status="done") done_count FROM projects p JOIN project_members pm ON pm.project_id=p.id WHERE pm.user_id=? ORDER BY p.updated_at DESC',[req.session.userId]); res.json({projects:rows}); }));
api.post('/projects', asyncRoute(async (req,res)=>{
  const name=clean(req.body.name), description=clean(req.body.description), status=req.body.status || 'Active';
  if(name.length<2||name.length>140||!['Planning','Active','On Hold','Completed'].includes(status)) return res.status(400).json({error:'Project name must be 2 to 140 characters and status must be valid.'});
  const conn=await pool.getConnection(); try { await conn.beginTransaction(); const [r]=await conn.execute('INSERT INTO projects(name,description,status,start_date,due_date,created_by) VALUES(?,?,?,?,?,?)',[name,description||null, status, req.body.startDate||null,req.body.deadline||null,req.session.userId]); await conn.execute('INSERT INTO project_members(project_id,user_id,role) VALUES(?,? ,"owner")',[r.insertId,req.session.userId]); await conn.execute('INSERT INTO activity_logs(project_id,user_id,action,detail) VALUES(?,?,?,?)',[r.insertId,req.session.userId,'project_created',`Created ${name}`]); await conn.commit(); res.status(201).json({id:r.insertId,name,status}); } catch(e){await conn.rollback();throw e;} finally{conn.release();}
}));
api.get('/projects/:id', asyncRoute(async(req,res)=>{ const member=await mustProject({params:{projectId:req.params.id},session:req.session},res); if(!member)return; const [projects]=await pool.execute('SELECT p.*,p.due_date AS deadline,p.created_by AS owner_id,UPPER(pm.role) AS role FROM projects p JOIN project_members pm ON pm.project_id=p.id WHERE p.id=? AND pm.user_id=?',[req.params.id,req.session.userId]); const [tasks]=await pool.execute('SELECT t.*,CASE t.status WHEN "todo" THEN "To Do" WHEN "progress" THEN "In Progress" WHEN "review" THEN "Review" WHEN "done" THEN "Completed" END AS status,UPPER(t.priority) AS priority,u.display_name assignee_name,u.avatar_url assignee_color,(SELECT COUNT(*) FROM task_comments c WHERE c.task_id=t.id) comment_count FROM tasks t LEFT JOIN users u ON u.id=t.assignee_id WHERE t.project_id=? ORDER BY t.created_at DESC',[req.params.id]); const [members]=await pool.execute('SELECT u.id,u.display_name AS name,u.email,u.avatar_url,UPPER(pm.role) AS role FROM project_members pm JOIN users u ON u.id=pm.user_id WHERE pm.project_id=? ORDER BY FIELD(UPPER(pm.role),"OWNER","ADMIN","MEMBER","VIEWER"),u.display_name',[req.params.id]); res.json({project:projects[0],tasks,members}); }));
api.patch('/projects/:id', asyncRoute(async(req,res)=>{ const member=await mustProject({params:{id:req.params.id},session:req.session},res,['OWNER','ADMIN']);if(!member)return;const name=clean(req.body.name);if(name.length<2||name.length>140)return res.status(400).json({error:'Project name must be 2 to 140 characters.'});const status=req.body.status||'Active';if(!['Planning','Active','On Hold','Completed'].includes(status))return res.status(400).json({error:'Invalid status.'});await pool.execute('UPDATE projects SET name=?,description=?,status=?,start_date=?,due_date=? WHERE id=?',[name,clean(req.body.description)||null,status,req.body.startDate||null,req.body.deadline||null,req.params.id]);res.json({ok:true});}));
api.delete('/projects/:id',asyncRoute(async(req,res)=>{const member=await mustProject({params:{id:req.params.id},session:req.session},res,['OWNER']);if(!member)return;await pool.execute('DELETE FROM projects WHERE id=?',[req.params.id]);res.json({ok:true});}));
api.post('/projects/:id/members',asyncRoute(async(req,res)=>{const member=await mustProject({params:{id:req.params.id},session:req.session},res,['OWNER','ADMIN']);if(!member)return;const email=clean(req.body.email).toLowerCase(),role=req.body.role||'Member';if(!['Admin','Member'].includes(role))return res.status(400).json({error:'Choose Admin or Member.'});const [users]=await pool.execute('SELECT id,display_name AS name FROM users WHERE email=?',[email]);if(!users[0])return res.status(404).json({error:'No registered account has that email.'});try{await pool.execute('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)',[req.params.id,users[0].id,role.toLowerCase()]);}catch(e){if(e.code==='ER_DUP_ENTRY')return res.status(409).json({error:'That person is already a project member.'});throw e;}await log(req.params.id,req.session.userId,'member_added',`Added ${users[0].name} to the project`);await notify(users[0].id,req.params.id,null,`You were added to ${member.name}`,req.app.get('io'));req.app.get('io').to(`project:${req.params.id}`).emit('project:activity',{details:`${users[0].name} joined the project`});res.status(201).json({ok:true});}));
api.delete('/projects/:projectId/members/:userId',asyncRoute(async(req,res)=>{const member=await mustProject(req,res,['OWNER','ADMIN']);if(!member)return;if(Number(req.params.userId)===Number(req.session.userId))return res.status(400).json({error:'You cannot remove yourself here.'});const [result]=await pool.execute('DELETE FROM project_members WHERE project_id=? AND user_id=? AND role<>"owner"',[req.params.projectId,req.params.userId]);if(!result.affectedRows)return res.status(404).json({error:'Project member not found.'});await log(req.params.projectId,req.session.userId,'member_removed','Removed a project member');const io=req.app.get('io');io.in(`user:${req.params.userId}`).socketsLeave(`project:${req.params.projectId}`);await notify(Number(req.params.userId),req.params.projectId,null,`You were removed from ${member.name}`,io);io.to(`project:${req.params.projectId}`).emit('project:activity',{details:'A project member was removed'});res.json({ok:true});}));

api.post('/projects/:projectId/tasks', asyncRoute(async (req, res) => {
  const member = await mustProject(req, res, ['OWNER', 'ADMIN', 'MEMBER']);
  if (!member) return;
  const title = clean(req.body.title), priority = req.body.priority || 'Medium', status = req.body.status || 'To Do';
  if (title.length < 2 || title.length > 200 || !priorities.includes(priority) || !statuses.includes(status)) return res.status(400).json({ error: 'Enter a title (2 to 200 characters) and valid status and priority.' });
  const assignee = req.body.assigneeId || null;
  if (assignee) {
    const [allowed] = await pool.execute('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?', [req.params.projectId, assignee]);
    if (!allowed.length) return res.status(400).json({ error: 'Assignee must be a member of this project.' });
  }
  const [result] = await pool.execute('INSERT INTO tasks(project_id,title,description,assignee_id,priority,status,start_date,due_date,created_by) VALUES(?,?,?,?,?,?,?,?,?)', [req.params.projectId, title, clean(req.body.description) || null, assignee, priorityToDb(priority), statusToDb(status), req.body.startDate || null, req.body.dueDate || null, req.session.userId]);
  await log(req.params.projectId, req.session.userId, 'task_created', `Created ${title}`);
  if (assignee && Number(assignee) !== Number(req.session.userId)) await notify(assignee, req.params.projectId, result.insertId, `You were assigned ${title}`, req.app.get('io'));
  const task = { id: result.insertId, project_id: Number(req.params.projectId), title, description: req.body.description || '', assignee_id: assignee, priority, status, due_date: req.body.dueDate || null, assignee_name: null };
  req.app.get('io').to(`project:${req.params.projectId}`).emit('task:created', task);
  res.status(201).json({ task });
}));
api.patch('/tasks/:id', asyncRoute(async (req, res) => {
  const [rows] = await pool.execute('SELECT * FROM tasks WHERE id=?', [req.params.id]);
  const task = rows[0];
  if (!task) return res.status(404).json({ error: 'Task not found.' });
  const member = await projectAccess(task.project_id, req.session.userId);
  if (!member) return res.status(404).json({ error: 'Task not found.' });
  if (member.role === 'VIEWER') return res.status(403).json({ error: 'Viewers cannot edit tasks.' });
  const currentStatus = statusFromDb(task.status), currentPriority = priorityFromDb(task.priority);
  const status = req.body.status ?? currentStatus, priority = req.body.priority ?? currentPriority;
  const title = req.body.title === undefined ? task.title : clean(req.body.title);
  const assignee = req.body.assigneeId === undefined ? task.assignee_id : (req.body.assigneeId || null);
  if (!statuses.includes(status) || !priorities.includes(priority) || title.length < 2 || title.length > 200) return res.status(400).json({ error: 'Invalid task details.' });
  if (assignee) {
    const [allowed] = await pool.execute('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?', [task.project_id, assignee]);
    if (!allowed.length) return res.status(400).json({ error: 'Assignee must be a project member.' });
  }
  await pool.execute('UPDATE tasks SET title=?,description=?,status=?,priority=?,assignee_id=?,start_date=?,due_date=? WHERE id=?', [title, req.body.description === undefined ? task.description : (clean(req.body.description) || null), statusToDb(status), priorityToDb(priority), assignee, req.body.startDate === undefined ? task.start_date : (req.body.startDate || null), req.body.dueDate === undefined ? task.due_date : (req.body.dueDate || null), task.id]);
  if (status !== currentStatus) {
    await log(task.project_id, req.session.userId, 'task_status', `Moved ${title} to ${status}`);
    const [members] = await pool.execute('SELECT user_id FROM project_members WHERE project_id=? AND user_id<>?', [task.project_id, req.session.userId]);
    for (const projectMember of members) await notify(projectMember.user_id, task.project_id, task.id, `${title} moved to ${status}`, req.app.get('io'));
  }
  if (assignee && Number(assignee) !== Number(task.assignee_id)) {
    await log(task.project_id, req.session.userId, 'task_assigned', `Assigned ${title}`);
    await notify(assignee, task.project_id, task.id, `You were assigned ${title}`, req.app.get('io'));
  }
  const updated = { ...task, title, description: req.body.description ?? task.description, status, priority, assignee_id: assignee, start_date: req.body.startDate ?? task.start_date, due_date: req.body.dueDate ?? task.due_date };
  req.app.get('io').to(`project:${task.project_id}`).emit('task:updated', updated);
  res.json({ task: updated });
}));
api.delete('/tasks/:id',asyncRoute(async(req,res)=>{const [rows]=await pool.execute('SELECT * FROM tasks WHERE id=?',[req.params.id]);if(!rows[0])return res.status(404).json({error:'Task not found.'});const member=await projectAccess(rows[0].project_id,req.session.userId);if(!member)return res.status(404).json({error:'Task not found.'});if(!['OWNER','ADMIN'].includes(member.role)&&Number(rows[0].created_by)!==Number(req.session.userId))return res.status(403).json({error:'You cannot delete this task.'});await pool.execute('DELETE FROM tasks WHERE id=?',[req.params.id]);req.app.get('io').to(`project:${rows[0].project_id}`).emit('task:deleted',{id:Number(req.params.id)});res.json({ok:true});}));
api.get('/tasks/:id/comments',asyncRoute(async(req,res)=>{const [rows]=await pool.execute('SELECT c.*,c.author_id AS user_id,u.display_name AS author_name,u.avatar_url FROM task_comments c JOIN users u ON u.id=c.author_id JOIN tasks t ON t.id=c.task_id JOIN project_members pm ON pm.project_id=t.project_id WHERE c.task_id=? AND pm.user_id=? ORDER BY c.created_at',[req.params.id,req.session.userId]);res.json({comments:rows});}));
api.post('/tasks/:id/comments',asyncRoute(async(req,res)=>{const body=clean(req.body.body);if(!body||body.length>5000)return res.status(400).json({error:'Comment must contain 1 to 5000 characters.'});const [tasks]=await pool.execute('SELECT * FROM tasks WHERE id=?',[req.params.id]);const task=tasks[0];if(!task)return res.status(404).json({error:'Task not found.'});const member=await projectAccess(task.project_id,req.session.userId);if(!member)return res.status(404).json({error:'Task not found.'});if(member.role==='VIEWER')return res.status(403).json({error:'Viewers cannot comment.'});const [r]=await pool.execute('INSERT INTO task_comments(task_id,author_id,body) VALUES(?,?,?)',[task.id,req.session.userId,body]);await log(task.project_id,req.session.userId,'comment',`Commented on “${task.title}”`,task.id);if(task.assignee_id&&Number(task.assignee_id)!==Number(req.session.userId))await notify(task.assignee_id,task.project_id,task.id,`New comment on “${task.title}”`,req.app.get('io'));const [comments]=await pool.execute('SELECT c.*,c.author_id AS user_id,u.display_name AS author_name,u.avatar_url FROM task_comments c JOIN users u ON u.id=c.author_id WHERE c.id=?',[r.insertId]);req.app.get('io').to(`project:${task.project_id}`).emit('comment:created',{taskId:task.id,comment:comments[0]});res.status(201).json({comment:comments[0]});}));
api.patch('/comments/:id',asyncRoute(async(req,res)=>{const body=clean(req.body.body);if(!body||body.length>5000)return res.status(400).json({error:'Comment must contain 1 to 5000 characters.'});const [rows]=await pool.execute('SELECT c.author_id AS user_id FROM task_comments c JOIN tasks t ON t.id=c.task_id JOIN project_members pm ON pm.project_id=t.project_id WHERE c.id=? AND pm.user_id=?',[req.params.id,req.session.userId]);if(!rows[0])return res.status(404).json({error:'Comment not found.'});if(Number(rows[0].user_id)!==Number(req.session.userId))return res.status(403).json({error:'You can edit your own comments only.'});await pool.execute('UPDATE task_comments SET body=? WHERE id=?',[body,req.params.id]);res.json({ok:true});}));
api.delete('/comments/:id',asyncRoute(async(req,res)=>{const [rows]=await pool.execute('SELECT c.author_id AS user_id FROM task_comments c JOIN tasks t ON t.id=c.task_id JOIN project_members pm ON pm.project_id=t.project_id WHERE c.id=? AND pm.user_id=?',[req.params.id,req.session.userId]);if(!rows[0])return res.status(404).json({error:'Comment not found.'});if(Number(rows[0].user_id)!==Number(req.session.userId))return res.status(403).json({error:'You can delete your own comments only.'});await pool.execute('DELETE FROM task_comments WHERE id=?',[req.params.id]);res.json({ok:true});}));
api.get('/notifications',asyncRoute(async(req,res)=>{const [rows]=await pool.execute('SELECT id,user_id,project_id,task_id,message,(read_at IS NOT NULL) AS is_read,created_at FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 100',[req.session.userId]);res.json({notifications:rows});}));
api.patch('/notifications/read-all',asyncRoute(async(req,res)=>{await pool.execute('UPDATE notifications SET read_at=NOW() WHERE user_id=?',[req.session.userId]);res.json({ok:true});}));
api.patch('/notifications/:id/read',asyncRoute(async(req,res)=>{await pool.execute('UPDATE notifications SET read_at=NOW() WHERE id=? AND user_id=?',[req.params.id,req.session.userId]);res.json({ok:true});}));
module.exports = { api };
