'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.SCMATH_DATA_DIR || path.join(ROOT, 'data');
const DB_DIR = process.env.SCMATH_DB_DIR || path.join(DATA_DIR, 'stalzone-database');
const TOKEN_PATH = process.env.SCMATH_TOKEN_PATH || path.join(ROOT, '.token');
module.exports = { ROOT, DATA_DIR, DB_DIR, TOKEN_PATH };
