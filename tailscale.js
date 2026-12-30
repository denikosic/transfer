import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { promisify } from 'node:util';

const run = promisify(execFile);
const CACHE_MS = 60_000;

async function runTailscale(args) {
  const { stdout } = await run('tailscale', args, { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function ownerOf(info) {
  const login = info?.UserProfile?.LoginName;
  const id = info?.UserProfile?.ID;
  if (!login || !id || info.Node?.Tags?.length) return null;
  return `${id}:${login}`;
}

export function createTailscale(query = runTailscale) {
  const allowed = new Map();
  let self = null;

  async function whois(address) {
    return ownerOf(await query(['whois', '--json', address]));
  }

  return {
    async refresh() {
      let status;
      try {
        status = await query(['status', '--json']);
      } catch (error) {
        if (error.code === 'ENOENT') self = null;
        return self;
      }
      const address = status.Self?.TailscaleIPs?.find((ip) => isIPv4(ip));
      if (status.BackendState !== 'Running' || !address) {
        self = null;
        return self;
      }
      const dnsName = (status.Self.DNSName ?? '').replace(/\.$/, '').toLowerCase();
      const hosts = [address];
      if (dnsName) hosts.push(dnsName, dnsName.split('.')[0]);
      self = { address, hosts };
      return self;
    },

    async isOwnDevice(address) {
      if (!self) return false;
      const key = `${self.address} ${address}`;
      if (allowed.get(key) > Date.now()) return true;
      allowed.delete(key);
      try {
        const [owner, peer] = await Promise.all([whois(self.address), whois(address)]);
        if (!owner || owner !== peer) return false;
      } catch {
        return false;
      }
      allowed.set(key, Date.now() + CACHE_MS);
      return true;
    },
  };
}
