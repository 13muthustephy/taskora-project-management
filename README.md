# TASKORA

TASKORA is an Express, MySQL, and Socket.IO project workspace with a responsive browser UI.

## Requirements

- Node.js 20 or newer
- MySQL 8
- A MySQL database named `taskora_db` and a user with permission to create tables and indexes

## Install and run

```powershell
npm.cmd install
Copy-Item .env.example .env
```

Edit `.env` with the local MySQL account and a long random `SESSION_SECRET`. Configure the `SMTP_*` values to enable password reset email. When MySQL requires encrypted authentication, set `DB_SSL=true` and provide a trusted CA file using `DB_SSL_CA_PATH`. For a server that requires `caching_sha2_password` without TLS, configure a trusted `DB_SERVER_PUBLIC_KEY_PATH`; TASKORA does not enable automatic public key retrieval. Start the app:

```powershell
npm.cmd run dev
```

Open `http://localhost:3000`. For a normal start, use `npm.cmd start`.

The app creates missing application tables at startup with `CREATE TABLE IF NOT EXISTS`. It does not drop or reset tables. The session store uses a separate `taskora_sessions_v1` table so it will not assume the shape of an existing `sessions` table. If `taskora_db` itself does not exist, create it first:

```sql
CREATE DATABASE taskora_db CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
```

## Implemented features

- Registration, login, logout, bcrypt password hashes, MySQL backed cookie sessions, and email password reset (requires SMTP configuration)
- Project creation, project listing, member add/remove, and Owner/Admin/Member authorization
- Task create/edit/delete, status and priority, assignment, due dates, filtering/search, and drag/drop Kanban
- Task comments, project activity history, dashboard counts, project progress, notifications, and authenticated Socket.IO project rooms
- Profile name editing and responsive dashboard, projects, team, tasks, and notifications views

## Manual smoke check

1. Register two accounts in separate browsers. Create a project with the first account.
2. Open the project, add the second account by email, and verify it appears in the team list.
3. Create a task, assign it to the second account, set its priority and deadline, then drag it between board columns.
4. Sign in as the second account and verify the assignment and notification. Add a comment and confirm it appears in the task discussion.
5. Refresh the browser and confirm session persistence and database-backed project/task state.
6. Try opening a project as a non-member (the API returns 404) and try membership management as a Member (the API returns 403).

No live MySQL service or browser session was available during implementation, so database persistence and end-to-end browser flows still need this smoke check in an environment with MySQL configured. Password reset email delivery needs SMTP configuration. Automatic deadline reminder scheduling is not implemented yet.
