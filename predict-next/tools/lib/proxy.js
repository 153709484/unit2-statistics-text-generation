/**
 * tools/lib/proxy.js — 测试用 TCP 代理
 * 在客户端与服务端之间插一层，用来制造真实网络故障：
 *   hold()   扣住数据包（模拟网线松了：数据在链路上等着，等价于 TCP 重传）
 *   release() 补发并恢复转发
 *   killAll() 把当前连接变黑洞（模拟 AP 重启 / NAT 老化：旧连接永远收不到数据，新连接正常）
 */
const net = require('net');

function createProxy(upstreamPort, listenPort, host) {
  const upHost = host || '127.0.0.1';
  const pairs = new Set();
  const state = { hold: false, holdBuf: [], blackhole: new Set() };

  const srv = net.createServer((cli) => {
    const up = net.connect(upstreamPort, upHost);
    const pair = { cli, up };
    pairs.add(pair);

    up.on('data', (buf) => {
      if (state.blackhole.has(pair)) return; // 静默丢弃
      if (state.hold) return state.holdBuf.push({ pair, dir: 'down', buf });
      try {
        cli.write(buf);
      } catch (e) {}
    });
    cli.on('data', (buf) => {
      if (state.blackhole.has(pair)) return;
      if (state.hold) return state.holdBuf.push({ pair, dir: 'up', buf });
      try {
        up.write(buf);
      } catch (e) {}
    });

    const kill = () => {
      pairs.delete(pair);
      try {
        cli.destroy();
      } catch (e) {}
      try {
        up.destroy();
      } catch (e) {}
    };
    cli.on('error', kill);
    up.on('error', kill);
    cli.on('close', kill);
    up.on('close', kill);
  });

  return {
    srv,
    pairs,
    listen: () => new Promise((r) => srv.listen(listenPort, '127.0.0.1', r)),
    close: () => new Promise((r) => srv.close(r)),
    hold() {
      state.hold = true;
    },
    release() {
      state.hold = false;
      const buf = state.holdBuf;
      state.holdBuf = [];
      for (const item of buf) {
        try {
          if (item.dir === 'up') item.pair.up.write(item.buf);
          else item.pair.cli.write(item.buf);
        } catch (e) {}
      }
      return buf.length;
    },
    killAll() {
      for (const p of pairs) state.blackhole.add(p);
      return pairs.size;
    },
  };
}

module.exports = { createProxy };
