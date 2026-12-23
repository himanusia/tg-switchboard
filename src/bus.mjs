import http from 'node:http';

export class LocalBus {
  constructor({ host = '127.0.0.1', port = 18790, getStatus, sendToTelegram, log = console.log }) {
    this.host = host;
    this.port = port;
    this.getStatus = getStatus;
    this.sendToTelegram = sendToTelegram;
    this.log = log;
    this.subscribers = new Set();
    this.server = null;
  }

  publish(eventType, payload) {
    const frame = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sub of this.subscribers) {
      if (sub.threadId && payload.threadId && Number(sub.threadId) !== Number(payload.threadId)) {
        continue;
      }
      try {
        sub.res.write(frame);
      } catch {
        this.subscribers.delete(sub);
      }
    }
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 1024 * 1024) reject(new Error('Body too large'));
      });
      req.on('end', () => resolve(body));
      req.on('error', reject);
    });
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', `http://${this.host}:${this.port}`);

        if (req.method === 'GET' && url.pathname === '/health') {
          const data = this.getStatus();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...data }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/routes') {
          const data = this.getStatus();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, routes: data.routes }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/events') {
          const threadId = url.searchParams.get('threadId');
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
          const sub = { res, threadId: threadId ? Number(threadId) : null };
          this.subscribers.add(sub);
          req.on('close', () => this.subscribers.delete(sub));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/send') {
          try {
            const raw = await this.readBody(req);
            const payload = JSON.parse(raw || '{}');
            if (!payload.text) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'Missing text' }));
              return;
            }
            const out = await this.sendToTelegram(payload);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: out }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      });

      this.server.on('error', reject);
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        this.port = addr.port;
        this.log(`Local bus listening on http://${this.host}:${this.port}`);
        resolve(addr);
      });
    });
  }

  stop() {
    for (const sub of this.subscribers) {
      try {
        sub.res.end();
      } catch {}
    }
    this.subscribers.clear();
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }
}
