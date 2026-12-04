import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const CAN_BIND_LOOPBACK: boolean = await new Promise<boolean>((resolve) => {
  const srv = net.createServer();
  srv.once('error', () => resolve(false));
  srv.listen(0, '127.0.0.1', () => srv.close(() => resolve(true)));
});

export const CAN_BIND_UNIX_SOCKET: boolean = await new Promise<boolean>((resolve) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-sock-probe-'));
  const sock = path.join(dir, 'p.sock');
  const srv = net.createServer();
  const done = (ok: boolean) => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    resolve(ok);
  };
  srv.once('error', () => done(false));
  srv.listen(sock, () => srv.close(() => done(true)));
});
