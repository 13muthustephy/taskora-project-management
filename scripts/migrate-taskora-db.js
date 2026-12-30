require('dotenv').config();
const { pool, initialize } = require('../src/db');

if ((process.env.DB_NAME || 'taskora_db') !== 'taskora_db') {
  console.error('Refusing to migrate: DB_NAME must be taskora_db.');
  process.exit(1);
}

initialize()
  .then(() => console.log('taskora_db compatibility check passed; safe additive migration is applied.'))
  .catch(error => { console.error(`Migration stopped: ${error.message}`); process.exitCode = 1; })
  .finally(() => pool.end());
