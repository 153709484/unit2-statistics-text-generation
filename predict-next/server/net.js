/**
 * server/net.js — 网络环境探测
 * 网卡枚举与优先级 / 端口探测 / 防火墙规则检查与放行
 */

const os = require('os');
const net = require('net');
const { execSync } = require('child_process');

const RULE_NAME = 'PredictNextChar';

/** 按"机房常见程度"给局域网地址排序 */
function lanIPs() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const it of ifaces[name] || []) {
      if (it.family !== 'IPv4' && it.family !== 4) continue;
      if (it.internal) continue;
      const ip = it.address;
      if (ip.startsWith('169.254.')) continue; // APIPA，没拿到 DHCP
      let score = 0;
      if (ip.startsWith('192.168.')) score = 100;
      else if (ip.startsWith('10.')) score = 80;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) score = 60;
      else score = 40;
      if (/^198\.1[89]\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) score -= 30; // 运营商级 NAT / 虚拟网卡
      if (/virtual|vmware|vbox|docker|hyper-v|loopback|tap|tun/i.test(name)) score -= 25;
      out.push({ ip, name, score });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function tryListen(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    try {
      srv.listen(port, host || '0.0.0.0');
    } catch (e) {
      resolve(false);
    }
  });
}

async function findPort(start, end) {
  for (let p = start; p <= end; p++) {
    // eslint-disable-next-line no-await-in-loop
    if (await tryListen(p)) return p;
  }
  return null;
}

function firewallStatus(port) {
  if (process.platform !== 'win32') return { ok: true, supported: false, msg: '非 Windows，无需处理' };
  try {
    // 先看端口级规则
    const out = execSync(
      `netsh advfirewall firewall show rule name="${RULE_NAME}" verbose`,
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    if (/LocalPort:\s*(\S+)/i.test(out)) {
      const m = out.match(/LocalPort:\s*(\S+)/i);
      const ports = m[1];
      const parts = ports.split(',').map((s) => s.trim());
      const covers = parts.some((p) => {
        if (p === 'Any' || p === String(port)) return true;
        const rm = p.match(/^(\d+)-(\d+)$/);
        return rm && Number(port) >= Number(rm[1]) && Number(port) <= Number(rm[2]);
      });
      if (covers) return { ok: true, supported: true, msg: `规则 ${RULE_NAME} 已放行 ${ports}` };
    }
    return { ok: false, supported: true, msg: `规则存在但端口不匹配（当前 ${port}）` };
  } catch (e) {
    return { ok: false, supported: true, msg: '尚未放行（首次运行需允许）' };
  }
}

function addFirewallRule(port) {
  if (process.platform !== 'win32') return { ok: true, msg: '非 Windows' };
  try {
    execSync(
      `netsh advfirewall firewall delete rule name="${RULE_NAME}"`,
      { timeout: 5000, stdio: 'ignore' }
    );
  } catch (e) {}
  try {
    execSync(
      `netsh advfirewall firewall add rule name="${RULE_NAME}" dir=in action=allow protocol=TCP localport=${port}`,
      { timeout: 8000, stdio: 'ignore' }
    );
    return { ok: true, msg: `已放行 TCP ${port}` };
  } catch (e) {
    return { ok: false, msg: '放行失败（可能未以管理员身份运行）' };
  }
}

function isAdmin() {
  if (process.platform !== 'win32') return true;
  try {
    execSync('net session', { timeout: 3000, stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { lanIPs, findPort, firewallStatus, addFirewallRule, isAdmin, RULE_NAME };
