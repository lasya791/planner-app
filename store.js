'use strict';

// Picks the storage backend: Postgres when DATABASE_URL is set, otherwise a
// local folder (development).

const backend = process.env.DATABASE_URL ? 'postgres' : 'local';

module.exports = backend === 'postgres' ? require('./store-pg') : require('./store-local');
