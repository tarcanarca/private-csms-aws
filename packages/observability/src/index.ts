import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger };

/** Structured logger. Secrets (passwords, auth headers, RFID tokens) are redacted. */
export function createLogger(
  service: string,
  level = process.env['LOG_LEVEL'] ?? 'info',
  destination?: DestinationStream,
): Logger {
  const options = {
    level,
    base: { service },
    redact: {
      paths: [
        'password',
        '*.password',
        'authorization',
        '*.authorization',
        'req.headers.authorization',
        'idTag',
        '*.idTag',
        '*.*.idTag',
        'payload.idTag',
        'req.body.idTag',
      ],
      censor: '[redacted]',
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
