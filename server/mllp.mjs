/**
 * Minimal MLLP (HL7 "Lower Layer Protocol") server.
 *
 * Framing: <VT 0x0B> payload <FS 0x1C> <CR 0x0D>. One connection can carry many messages.
 * The listener is deliberately strict: a message over the size cap is rejected and the
 * connection closed, and an idle connection is dropped so half-open sockets cannot pile up.
 */

import net from 'node:net';

export const VT = 0x0b;
export const FS = 0x1c;
export const CR = 0x0d;

export function frame(payload) {
  return Buffer.concat([Buffer.from([VT]), Buffer.from(String(payload), 'utf8'), Buffer.from([FS, CR])]);
}

/** Extract complete messages from a buffer; returns [messages, remainder]. */
export function extract(buffer) {
  const messages = [];
  let rest = buffer;
  for (;;) {
    const start = rest.indexOf(VT);
    if (start < 0) {
      // discard leading noise before any VT
      rest = rest.length ? rest.subarray(rest.length - 1) : rest;
      break;
    }
    if (start > 0) rest = rest.subarray(start);
    const end = rest.indexOf(Buffer.from([FS, CR]));
    if (end < 0) break;
    messages.push(rest.subarray(1, end).toString('utf8'));
    rest = rest.subarray(end + 2);
  }
  return [messages, rest];
}

export function createMllpServer({ onMessage, port = 2575, host = '127.0.0.1', maxBytes = 1024 * 1024, idleMs = 30_000, log = null }) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let closed = false;
    const remote = `${socket.remoteAddress}:${socket.remotePort}`;
    log?.info?.('mllp.connection', { remote });

    socket.setTimeout(idleMs, () => {
      log?.warn?.('mllp.idle_timeout', { remote });
      socket.destroy();
    });

    socket.on('data', async (chunk) => {
      if (closed) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > maxBytes) {
        log?.warn?.('mllp.oversize', { remote, bytes: buffer.length });
        const nack = 'MSH|^~\\&|VH|ED|||' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '||ACK|MLLP-OVERSIZE|P|2.5\rMSA|AR||message exceeds limit';
        socket.write(frame(nack));
        closed = true;
        socket.end();
        return;
      }

      const [messages, remainder] = extract(buffer);
      buffer = remainder;

      for (const raw of messages) {
        try {
          const ack = await onMessage(raw, { remote });
          if (ack) socket.write(frame(ack));
        } catch (err) {
          log?.error?.('mllp.handler_error', { remote, message: err.message });
          const nack = 'MSH|^~\\&|VH|ED|||' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '||ACK|MLLP-ERROR|P|2.5\rMSA|AE||' + String(err.message).replace(/[|\r\n]/g, ' ').slice(0, 120);
          socket.write(frame(nack));
        }
      }
    });

    socket.on('error', (err) => {
      log?.warn?.('mllp.socket_error', { remote, message: err.message });
    });
    socket.on('close', () => {
      closed = true;
      log?.debug?.('mllp.close', { remote });
    });
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve(server.address()));
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
