/**
 * server/hub.js — SSE 连接池
 * 单一职责：登记连接、按角色广播、心跳保活、优雅关闭。
 */

// 心跳必须"看得见"：SSE 的注释帧（:hb）会被浏览器丢弃，客户端无法据此判断链路是否还活着。
// 所以这里改成命名事件 beat，客户端收到即刷新存活时间；3000ms 一次，64 连接也只有 ~21 帧/秒。
const HEARTBEAT_MS = 3000;
const STALE_MS = 30000;
const BUFFER_LIMIT = 256 * 1024;

class Hub {
  constructor() {
    this.clients = new Set();
    this._hb = setInterval(() => this.heartbeat(), HEARTBEAT_MS);
    this._hb.unref();
  }

  add(req, res, meta) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.flushHeaders && res.flushHeaders();
    res.write('retry: 1500\n\n'); // 断线后浏览器多久重连
    if (req.socket) {
      req.socket.setNoDelay(true);
      req.socket.setKeepAlive(true, 30000);
      req.socket.setTimeout(0);
    }

    const client = {
      id: 'c' + Math.random().toString(36).slice(2, 9),
      role: meta.role || 'student',
      sid: meta.sid || null,
      res,
      alive: true,
      lastWrite: Date.now(),
    };
    this.clients.add(client);

    req.on('close', () => {
      client.alive = false;
      this.clients.delete(client);
    });
    res.on('error', () => {
      client.alive = false;
      this.clients.delete(client);
    });

    this.send(client, 'hello', meta.hello || {});
    return client;
  }

  send(client, event, data) {
    if (!client.alive) return false;
    try {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      client.res.write(`event: ${event}\ndata: ${payload}\n\n`);
      client.lastWrite = Date.now();
      return true;
    } catch (e) {
      client.alive = false;
      this.clients.delete(client);
      return false;
    }
  }

  /** roles 为空表示广播给所有连接 */
  broadcast(event, data, roles) {
    const allow = roles ? new Set(roles) : null;
    let n = 0;
    for (const c of this.clients) {
      if (allow && !allow.has(c.role)) continue;
      if (this.send(c, event, data)) n++;
    }
    return n;
  }

  /** 只在"该学生自己的"连接上补发个性化字段 */
  sendToSid(sid, event, data) {
    let n = 0;
    for (const c of this.clients) {
      if (c.sid === sid && this.send(c, event, data)) n++;
    }
    return n;
  }

  count(role) {
    let n = 0;
    for (const c of this.clients) if (!role || c.role === role) n++;
    return n;
  }

  heartbeat() {
    const now = Date.now();
    for (const c of this.clients) {
      if (now - c.lastWrite > STALE_MS) {
        this._drop(c);
        continue;
      }
      // 对端已经不读了（拔网线后 TCP 半开），缓冲区会一直涨；宁可断开让他重连
      if (c.res.writableLength > BUFFER_LIMIT) {
        this._drop(c);
        continue;
      }
      try {
        c.res.write(`event: beat\ndata: ${now}\n\n`);
        c.lastWrite = now;
      } catch (e) {
        this._drop(c);
      }
    }
  }

  _drop(c) {
    try {
      c.res.end();
    } catch (e) {}
    c.alive = false;
    this.clients.delete(c);
  }

  close() {
    clearInterval(this._hb);
    for (const c of this.clients) {
      try {
        c.res.end();
      } catch (e) {}
    }
    this.clients.clear();
  }
}

module.exports = { Hub };
