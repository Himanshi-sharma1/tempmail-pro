// Additional API routes: access keys, send mail, endpoint docs, API-key auth
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const dns = require('dns').promises;
const rateLimit = require('express-rate-limit');
const net = require('net');

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const DKIM_PRIVATE_KEY = (() => {
  try { return fs.readFileSync(path.join(__dirname, '..', 'dkim', 'private.key'), 'utf8'); }
  catch (e) { return null; }
})();

const ENDPOINT_CATALOG = [
  { method: 'POST', path: '/api/v1/auth/signup', auth: 'none', tokens: 0, desc: 'Generate a new 40-char user token' },
  { method: 'POST', path: '/api/v1/auth/login', auth: 'token (body)', tokens: 0, desc: 'Login with user token, returns JWT session' },
  { method: 'POST', path: '/api/v1/email/create', auth: 'session OR access-key', tokens: 5, desc: 'Create new temp email (body: {type:"random|custom", name, subdomain})' },
  { method: 'GET',  path: '/api/v1/email/list', auth: 'session OR access-key', tokens: 0, desc: 'List your active temp emails' },
  { method: 'GET',  path: '/api/v1/email/:id/messages', auth: 'session OR access-key', tokens: 3, desc: 'List messages received for an email' },
  { method: 'GET',  path: '/api/v1/email/:id/messages/:msgId', auth: 'session OR access-key', tokens: 1, desc: 'Get a single message body (text + html)' },
  { method: 'DELETE', path: '/api/v1/email/:id', auth: 'session OR access-key', tokens: 2, desc: 'Delete a temp email (and its messages)' },
  { method: 'GET',  path: '/api/v1/token/usage', auth: 'session OR access-key', tokens: 0, desc: 'Get today\'s token usage and limits' },
  { method: 'GET',  path: '/api/v1/keys', auth: 'session', tokens: 0, desc: 'List your API access keys (no secrets shown)' },
  { method: 'POST', path: '/api/v1/keys/create', auth: 'session', tokens: 0, desc: 'Create an API access key (only 1 active at a time; full key returned ONCE)' },
  { method: 'DELETE', path: '/api/v1/keys/:id', auth: 'session', tokens: 0, desc: 'Revoke / delete an access key' },
  { method: 'POST', path: '/api/v1/mail/send', auth: 'session OR access-key', tokens: 5, desc: 'Send outbound email from one of your temp addresses. Body: {emailId, to, subject, body}' },
  { method: 'GET',  path: '/api/v1/docs/endpoints', auth: 'none', tokens: 0, desc: 'Get this endpoint catalog (public)' }
];

function generateAccessKey() {
  const raw = crypto.randomBytes(27).toString('base64').replace(/[+/=]/g, '').slice(0, 36);
  return 'mtak_' + raw;
}

// Direct SMTP connection with better error handling and retries
async function sendDirectMX(fromAddress, toAddress, subject, body, subdomain, dkimKey) {
  const toDomain = toAddress.split('@')[1];
  
  // Resolve MX records
  let mxRecords;
  try {
    mxRecords = await dns.resolveMx(toDomain);
    mxRecords.sort((a, b) => a.priority - b.priority);
  } catch (err) {
    throw new Error('Cannot resolve MX for ' + toDomain + ': ' + err.message);
  }
  
  if (!mxRecords || mxRecords.length === 0) {
    throw new Error('No MX records found for ' + toDomain);
  }
  
  let lastError = null;
  
  // Try each MX server in priority order
  for (const mx of mxRecords) {
    const mxHost = mx.exchange;
    
    try {
      const transporter = nodemailer.createTransport({
        host: mxHost,
        port: 25,
        secure: false,
        tls: {
          rejectUnauthorized: false,
          minVersion: 'TLSv1'
        },
        name: 'mail.' + subdomain + '.amitbrand.shop',
        connectionTimeout: 30000,
        greetingTimeout: 30000,
        socketTimeout: 60000,
        dkim: dkimKey ? {
          domainName: 'amitbrand.shop',
          keySelector: 'default',
          privateKey: dkimKey
        } : undefined
      });
      
      const info = await transporter.sendMail({
        from: fromAddress,
        to: toAddress,
        subject: subject,
        text: body,
        headers: {
          'Message-ID': '<' + crypto.randomBytes(16).toString('hex') + '@' + subdomain + '.amitbrand.shop>',
          'X-Mailer': 'TempMail Service'
        },
        envelope: {
          from: fromAddress,
          to: toAddress
        }
      });
      
      return {
        success: true,
        messageId: info.messageId,
        accepted: info.accepted,
        rejected: info.rejected,
        mxHost: mxHost
      };
    } catch (err) {
      console.error('MX ' + mxHost + ' failed: ' + err.message);
      lastError = err;
      continue;
    }
  }
  
  throw lastError || new Error('All MX servers rejected the message');
}

function mountExtra(app, pool, redisClient) {
  // ---- Public docs ----
  app.get('/api/v1/docs/endpoints', (req, res) => {
    res.json({ success: true, endpoints: ENDPOINT_CATALOG, base_url: 'https://' + (req.get('host') || 'temp.amitbrand.shop'), tokens_consumed: 0 });
  });

  // ---- Combined auth middleware: accepts session JWT/token OR X-API-Key access key ----
  async function flexAuth(req, res, next) {
    const apiKey = req.headers['x-api-key'];
    if (apiKey) {
      if (!apiKey.startsWith('mtak_') || apiKey.length !== 41) {
        return res.status(401).json({ error: 'Invalid X-API-Key format' });
      }
      try {
        const keyHash = hashToken(apiKey);
        const r = await pool.query(
          'SELECT id, token_id FROM access_keys WHERE key_hash =  AND is_active = TRUE',
          [keyHash]
        );
        if (r.rows.length === 0) return res.status(401).json({ error: 'Invalid or revoked API key' });
        req.tokenId = r.rows[0].token_id;
        req.accessKeyId = r.rows[0].id;
        pool.query('UPDATE access_keys SET last_used_at = NOW() WHERE id = ', [r.rows[0].id]).catch(() => {});
        return next();
      } catch (err) {
        console.error('API key auth error:', err);
        return res.status(500).json({ error: 'Auth failed' });
      }
    }
    return next();
  }

  // ---- Rate limit on send endpoint ----
  const sendLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    keyGenerator: (req) => req.headers['x-api-key'] || req.tokenId || req.ip,
    message: { error: 'Send rate limit exceeded. Max 30 emails/minute.' }
  });

  function dualAuth(originalAuth) {
    return async (req, res, next) => {
      if (req.headers['x-api-key']) return flexAuth(req, res, next);
      return originalAuth(req, res, next);
    };
  }

  const sessionAuth = app.locals.authMiddleware;
  const consumeTokens = app.locals.consumeTokens;

  app.get('/api/v1/keys', sessionAuth, async (req, res) => {
    try {
      const r = await pool.query(
        'SELECT id, key_prefix, name, is_active, last_used_at, created_at FROM access_keys WHERE token_id =  ORDER BY created_at DESC',
        [req.tokenId]
      );
      res.json({ success: true, keys: r.rows, tokens_consumed: 0 });
    } catch (err) {
      console.error('List keys error:', err);
      res.status(500).json({ error: 'Failed to list keys' });
    }
  });

  app.post('/api/v1/keys/create', sessionAuth, async (req, res) => {
    try {
      const existing = await pool.query(
        'SELECT COUNT(*)::int as c FROM access_keys WHERE token_id =  AND is_active = TRUE',
        [req.tokenId]
      );
      if (existing.rows[0].c >= 1) {
        return res.status(409).json({ error: 'You already have an active API key. Delete it before creating a new one.' });
      }
      const key = generateAccessKey();
      const keyHash = hashToken(key);
      const keyPrefix = key.slice(0, 12);
      const name = (req.body && req.body.name) ? String(req.body.name).slice(0, 100) : 'Default Key';
      const r = await pool.query(
        'INSERT INTO access_keys (token_id, key_hash, key_prefix, name) VALUES (, , , ) RETURNING id, key_prefix, name, created_at',
        [req.tokenId, keyHash, keyPrefix, name]
      );
      res.status(201).json({
        success: true,
        message: 'Save this key now — it will not be shown again.',
        api_key: key,
        key: r.rows[0],
        usage_header: 'X-API-Key: ' + key,
        tokens_consumed: 0
      });
    } catch (err) {
      console.error('Create key error:', err);
      res.status(500).json({ error: 'Failed to create access key' });
    }
  });

  app.delete('/api/v1/keys/:id', sessionAuth, async (req, res) => {
    try {
      const r = await pool.query(
        'DELETE FROM access_keys WHERE id =  AND token_id =  RETURNING id',
        [req.params.id, req.tokenId]
      );
      if (r.rows.length === 0) return res.status(404).json({ error: 'Key not found' });
      res.json({ success: true, message: 'Access key revoked', tokens_consumed: 0 });
    } catch (err) {
      console.error('Delete key error:', err);
      res.status(500).json({ error: 'Failed to delete key' });
    }
  });

  // ---- Outbound mail with improved error handling ----
  app.post('/api/v1/mail/send',
    sendLimiter,
    dualAuth(sessionAuth),
    (req, res, next) => { req.tokenCost = 5; next(); },
    consumeTokens,
    async (req, res) => {
      const { emailId, to, subject, body } = req.body || {};
      
      if (!emailId || !to || !subject || !body) {
        return res.status(400).json({ error: 'emailId, to, subject, body are required' });
      }
      
      // Validate email format
      const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
      if (!emailRegex.test(to)) {
        return res.status(400).json({ error: 'Invalid recipient email format' });
      }
      
      try {
        // Get sender email
        const er = await pool.query(
          'SELECT full_address, subdomain FROM emails WHERE id =  AND token_id =  AND expires_at > NOW()',
          [emailId, req.tokenId]
        );
        
        if (er.rows.length === 0) {
          return res.status(404).json({ error: 'Sender email not found or expired' });
        }
        
        const fromAddress = er.rows[0].full_address;
        const subdomain = er.rows[0].subdomain;
        
        // Attempt to send
        const result = await sendDirectMX(fromAddress, to, subject, body, subdomain, DKIM_PRIVATE_KEY);
        
        // Log success
        await pool.query(
          'INSERT INTO sent_mails (email_id, token_id, from_address, to_address, subject, body_text, status, message_id) VALUES (,,,,,,,)',
          [emailId, req.tokenId, fromAddress, to, subject, body, 'sent', result.messageId]
        );
        
        res.json({
          success: true,
          message: 'Email sent successfully',
          messageId: result.messageId,
          accepted: result.accepted,
          rejected: result.rejected,
          from: fromAddress,
          to,
          mxServer: result.mxHost,
          tokens_consumed: 5,
          current_usage: req.currentUsage,
          note: 'Email was sent via direct MX delivery. Delivery depends on recipient server policies and sender reputation.'
        });
      } catch (err) {
        console.error('Send mail error:', err.message);
        
        // Log failure
        try {
          await pool.query(
            'INSERT INTO sent_mails (email_id, token_id, from_address, to_address, subject, body_text, status, error) VALUES (,,,,,,,)',
            [emailId, req.tokenId, 'unknown', to || 'unknown', subject || '', body || '', 'failed', String(err.message || err)]
          );
        } catch (e) { /* ignore */ }
        
        // Return detailed error
        let errorMessage = err.message;
        let suggestion = '';
        
        if (errorMessage.includes('550') || errorMessage.includes('rejected')) {
          suggestion = 'The recipient server rejected the email. This could be due to spam filters, IP reputation, or strict email policies. Try sending to a different email provider or verify your DKIM/SPF/DMARC configuration.';
        } else if (errorMessage.includes('timeout')) {
          suggestion = 'Connection timed out. The recipient mail server may be slow or blocking connections.';
        } else if (errorMessage.includes('MX')) {
          suggestion = 'Could not find mail server for the recipient domain. Verify the email address is correct.';
        }
        
        res.status(500).json({
          error: 'Failed to send email: ' + errorMessage,
          suggestion: suggestion,
          tip: 'For better deliverability, consider using a professional SMTP relay service like SendGrid, Mailgun, or Amazon SES.',
          tokens_consumed: 5,
          current_usage: req.currentUsage
        });
      }
    }
  );
}

module.exports = { mountExtra };
