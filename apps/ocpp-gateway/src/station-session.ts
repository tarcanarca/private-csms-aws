import type { InboundPublisher } from '@csms/messaging';
import type { Logger } from '@csms/observability';
import type { ControlPort } from './control-client.js';

/** One protocol adapter per connection, chosen by the negotiated subprotocol (ADR 0007 T3). */
export interface StationSession {
  /** Input is one raw frame; output is the raw reply frame, or null when no reply is due. */
  handleMessage(raw: string): Promise<string | null>;
}

export interface SessionOptions {
  stationId: string;
  connectionId: string;
  control: ControlPort;
  /** Durable queue for async messages (enqueue-before-ack). */
  publisher: InboundPublisher;
  logger: Logger;
  clock?: () => Date;
  /**
   * Called when a BootNotification was Accepted. The reply is not written yet: the server runs the real action only after
   * the CALLRESULT was written (ADR 0009 D9).
   */
  onBootAccepted?: () => void;
}
