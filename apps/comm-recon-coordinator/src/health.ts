import { createServer, type Server } from 'node:http';
/** /healthz is always 200. /readyz is 200 while the coordinator runs and is not draining. */
export class HealthServer {
  ready = false;
  draining = false;
  private server: Server | undefined;
  handle(url: string | undefined): number {
    if (url === '/healthz') return 200;
    if (url === '/readyz') return this.ready && !this.draining ? 200 : 503;
    return 404;
  }
  listen(port: number): Promise<number> {
    this.server = createServer((req, res) => {
      res.statusCode = this.handle(req.url);
      res.end();
    });
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, () => {
        const addr = this.server!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      });
    });
  }
  close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}
