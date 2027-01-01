'use strict';

// Vercel entry point: the same Express app the long-running server uses, handed
// over as a function. All routes and files go through it (see vercel.json).
module.exports = require('../server');
