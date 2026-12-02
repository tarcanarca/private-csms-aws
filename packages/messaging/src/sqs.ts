import { SQSClient } from '@aws-sdk/client-sqs';

export interface SqsClientOptions {
  region: string;
  /** Set only for a local emulator (ElasticMQ). Unset in AWS. */
  endpoint?: string;
}

/** On ECS the task role supplies credentials through the default provider chain. */
export function createSqsClient(opts: SqsClientOptions): SQSClient {
  return new SQSClient({
    region: opts.region,
    ...(opts.endpoint && {
      endpoint: opts.endpoint,
      // ElasticMQ accepts any credentials; avoid probing the host's credential chain locally.
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }),
    maxAttempts: 2,
  });
}
