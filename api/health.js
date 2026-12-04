// Vercel serverless function: GET /health
'use strict';

module.exports = (req, res) => {
  res.status(200).json({ status: 'ok' });
};
